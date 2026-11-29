import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server/index.js';
import { listen } from './helpers/http-server.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { assertDispatchable } from '../src/master/dispatch.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Work } from '../src/model.js';
import type { ContainedStepFailure } from '../src/model/contained-step.js';
import {
  repairKinds,
  parseRepairArgs,
  parseToolchainDeclarations,
  isRepairStepFor,
} from '../src/model/lead-repair.js';
import { leadRepairStep, leadRepairAttention } from '../src/daemon/lead-repair.js';
import { leadFeed, ledgerKinds, type LedgerRow } from '../web/lead-feed.js';

const leadOpToken = 'lead-op-token-0123456789abcdef0123456789';
const credentials = [
  { id: 'admin-1', role: 'admin' as const, token: 'admin-1-token' },
  { id: 'loop-coord', role: 'coordinator' as const, token: 'loop-coord-token' },
  { id: 'worker-1', role: 'worker' as const, token: 'worker-1-token' },
];

async function api(baseUrl: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

async function withServer(label: string, body: (baseUrl: string, engine: Engine) => Promise<void>) {
  const store = await withDatabase(label);
  await store.init();
  const engine = new Engine(store, 300, 'owner/repo');
  const { url, close } = await listen(server(engine, credentials));
  try {
    const setup = await api(url, 'operator-agents', 'admin-1-token', {
      id: 'lead-op', displayName: 'Lead', capabilities: [],
      scope: { repositories: ['owner/repo'], workItems: ['*'] },
      token: leadOpToken, reason: 'test operator-agent for GY-4153',
    });
    assert.equal(setup.status, 200, `operator-agent setup failed: ${JSON.stringify(setup.body)}`);
    await body(url, engine);
  } finally {
    await close();
    await store.close();
  }
}

test('e2e:lead-repair-toolchain — AC-1: parses main tool versions, installs via mise only, reruns GY-4120 confined step, clears on pass, escalates GY-4121 way on fail, refuses missing mise or undeclared versions', async () => {
  // 1. Model & CLI validation: toolchain is a supported repair kind; Lead passes STEP REASON, never a version.
  assert.ok(repairKinds.includes('toolchain'), 'toolchain must be in repairKinds');
  assert.equal(isRepairStepFor('toolchain', 'review'), true);
  assert.equal(isRepairStepFor('toolchain', 'review:GY-1'), true);
  assert.equal(isRepairStepFor('toolchain', 'deploy-restart'), false);
  assert.equal(isRepairStepFor('docker-builder-prune', 'review'), false);

  const parsed = parseRepairArgs(['toolchain', 'review', 'npm', 'ci', 'missing', 'node', '22']);
  assert.deepEqual(parsed, { kind: 'toolchain', step: 'review', reason: 'npm ci missing node 22' });
  assert.throws(
    () => parseRepairArgs(['toolchain', 'deploy-restart', 'wrong step']),
    error => error instanceof Error && /review/.test(error.message),
    'toolchain must refuse non-contained steps naming supported steps',
  );

  // 2. Main toolchain declaration parsing across .node-version, .tool-versions, and mise.toml.
  assert.deepEqual(
    parseToolchainDeclarations({ nodeVersion: 'v22.14.0\n' }).map(s => s.spec),
    ['node@22.14.0'],
  );
  assert.deepEqual(
    parseToolchainDeclarations({ toolVersions: '# comment\nnodejs 22.14.0\npython 3.12.2\n' }).map(s => s.spec),
    ['node@22.14.0', 'python@3.12.2'],
  );
  assert.deepEqual(
    parseToolchainDeclarations({
      miseToml: [
        '[env]',
        'FOO = "bar"',
        '[tools]',
        'node = "22.14.0"',
        'pnpm = { version = "9.15.0" }',
        'python = ["3.12.2", "3.11.9"]',
      ].join('\n'),
    }).map(s => s.spec),
    ['node@22.14.0', 'pnpm@9.15.0', 'python@3.12.2', 'python@3.11.9'],
  );
  // Precedence: mise.toml wins over .tool-versions and .node-version for the same tool, while non-overlapping tools combine.
  assert.deepEqual(
    parseToolchainDeclarations({
      miseToml: '[tools]\nnode = "22.14.0"\n',
      toolVersions: 'nodejs 20.0.0\npython 3.12.2\n',
      nodeVersion: '18.0.0\n',
    }).map(s => s.spec),
    ['node@22.14.0', 'python@3.12.2'],
  );
  assert.deepEqual(parseToolchainDeclarations({}), []);

  const dir = await temporaryDirectory('lead-repair-toolchain-e2e');
  const lockRoot = join(dir, 'locks');

  await withEnv({ MAINWORKS_LOCK_ROOT: lockRoot }, async () => {
    await withServer('lead-repair-toolchain-e2e', async (baseUrl, engine) => {
      // Create a work item and record a GY-4120 failed contained review step on it.
      const workId = randomUUID();
      const workKey = 'GY-42';
      const headSha = 'c'.repeat(40);
      const seededWork = workFixture({
        id: workId,
        key: workKey,
        title: 'Product review fails on missing node',
        stage: 'review',
        ready: true,
        candidate: { sha: headSha, baseSha: 'b'.repeat(40), branch: 'graphyard/gy-42-1', submittedAt: new Date().toISOString() },
      } as never) as Work;
      await engine.store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [seededWork.id, JSON.stringify(seededWork)]);

      const recordedArgv = [
        'systemd-run', '--user', '--scope', '--',
        'bwrap', '--unshare-user', '--ro-bind', '/usr', '/usr', '--setenv', 'NODE_ENV', 'test', '--',
        'npm', 'ci',
      ];
      const recordedEnv = { PATH: '/usr/local/bin:/usr/bin', MISE_DATA_DIR: '/home/op/.local/share/mise' };
      const recordRes = await api(baseUrl, `work/${workId}/contained-failure`, 'loop-coord-token', {
        step: 'review',
        label: 'product review install',
        argv: recordedArgv,
        cwd: dir,
        env: recordedEnv,
        error: 'mise ERROR No version is set for tool node (before)',
      });
      assert.equal(recordRes.status, 200, `contained-failure record failed: ${JSON.stringify(recordRes.body)}`);

      const getWork = async () => (await api(baseUrl, `work/${workId}`, 'admin-1-token')).body as Work;
      assert.equal((await getWork()).containedFailures?.length, 1);

      const state = emptyDaemonState({ url: baseUrl, repository: 'owner/repo', hostId: 'test-host' } as any);
      const alerts: string[] = [];
      const createdWork: any[] = [];
      const commandsRun: { bin: string; args: string[] }[] = [];
      const reruns: ContainedStepFailure[] = [];

      const runToolchainRepair = async (opts: {
        mainFiles?: Record<string, string | null>;
        misePath?: string | null;
        rerun?: (failure: ContainedStepFailure) => Promise<string>;
      }) => {
        const snapshotWork = [await getWork()];
        await leadRepairStep({
          config: { repository: 'owner/repo', baseBranch: 'main' } as any,
          state,
          clock: Date.now(),
          log: () => {},
          snapshot: { work: snapshotWork, now: new Date().toISOString() },
          effects: {
            alertWebhook: async (text: string) => { alerts.push(text); },
            mergeWriter: {
              gate: { root: dir },
              createWork: async (item: any) => {
                const key = `GY-${950 + createdWork.length}`;
                createdWork.push({ ...item, key });
                return { key };
              },
            } as any,
            leadRepairs: {
              pending: async () => (await api(baseUrl, 'lead/repairs?state=pending', 'loop-coord-token')).body.repairs,
              complete: async (id: string, payload: any) => (await api(baseUrl, `lead/repairs/${id}/complete`, 'loop-coord-token', payload)).body,
              runCommand: async (bin: string, args: readonly string[]) => {
                commandsRun.push({ bin, args: [...args] });
                return `mise installed ${args.slice(1).join(' ')}\n`;
              },
              rerunDeployRestart: async () => {},
              rerunTrialImage: async () => {},
              readMainFile: async (file: string) => opts.mainFiles?.[file] ?? null,
              findMise: async () => (opts.misePath === undefined ? '/usr/local/bin/mise' : opts.misePath),
              rerunContainedStep: async (failure: ContainedStepFailure) => {
                reruns.push(failure);
                if (opts.rerun) return opts.rerun(failure);
                return 'added 120 packages in 2s\n';
              },
              clearContainedFailure: async (id: string, step: string) =>
                (await api(baseUrl, `work/${id}/contained-failure/clear`, 'loop-coord-token', { step })).body,
            },
          } as any,
        });
      };

      // 3. Passing toolchain repair: reads .node-version & mise.toml from main, installs via mise, reruns exact GY-4120 argv, clears fault.
      const qPass = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'toolchain', step: 'review', reason: 'Install declared toolchain for failed contained review step',
      });
      assert.equal(qPass.status, 200);

      await runToolchainRepair({
        mainFiles: { 'mise.toml': '[tools]\nnode = "22.14.0"\npnpm = "9.15.0"\n' },
      });

      assert.equal(commandsRun.length, 1, 'mise install ran once');
      assert.equal(commandsRun[0]!.bin, '/usr/local/bin/mise');
      assert.deepEqual(commandsRun[0]!.args, ['install', 'node@22.14.0', 'pnpm@9.15.0']);
      for (const cmd of commandsRun) {
        assert.doesNotMatch(cmd.bin, /\b(sudo|apt|apt-get|dnf|yum|pacman|brew)\b/);
      }
      assert.equal(reruns.length, 1, 'contained step rerun executed once');
      assert.deepEqual(reruns[0]!.argv, recordedArgv, 'rerun uses exact GY-4120 recorded confinement argv');
      assert.equal(reruns[0]!.cwd, dir);

      // Pass cleared the contained failure on the work item!
      const afterPassWork = await getWork();
      assert.equal(afterPassWork.containedFailures, undefined, 'passing toolchain rerun clears containedFailures fault');

      // 4. Failing rerun: re-record fault, rerun fails -> keeps fault and escalates the GY-4121 way with before and after output.
      await api(baseUrl, `work/${workId}/contained-failure`, 'loop-coord-token', {
        step: 'review',
        label: 'product review install',
        argv: recordedArgv,
        cwd: dir,
        env: recordedEnv,
        error: 'mise ERROR No version is set for tool node (before-fail)',
      });
      const qFail = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'toolchain', step: `review:${workKey}`, reason: 'Retry toolchain install after host update',
      });
      assert.equal(qFail.status, 200);

      await runToolchainRepair({
        mainFiles: { '.node-version': '22.14.0\n' },
        rerun: async () => { throw new Error('bwrap: execvp npm failed (after-fail)'); },
      });

      // Fault is KEPT, not cleared!
      const afterFailWork = await getWork();
      assert.equal(afterFailWork.containedFailures?.length, 1, 'failing rerun keeps containedFailures fault');

      // Escalated the GY-4121 way with before and after output.
      assert.equal(alerts.length, 1);
      assert.match(alerts[0]!, /next: operator/i);
      assert.ok(alerts[0]!.includes('before-fail'), 'escalation alert includes before output');
      assert.ok(alerts[0]!.includes('after-fail'), 'escalation alert includes after output');

      assert.equal(createdWork.length, 1);
      assert.match(createdWork[0]!.faultKey, /^host-cause:/);
      assert.match(createdWork[0]!.description, /^next: operator\b/m);
      assert.ok(createdWork[0]!.description.includes('before-fail'));
      assert.ok(createdWork[0]!.description.includes('after-fail'));
      const escalatedWork = workFixture({
        id: 'work-esc-toolchain-1', key: createdWork[0]!.key, title: createdWork[0]!.title, description: createdWork[0]!.description,
        faultKey: createdWork[0]!.faultKey, criteria: createdWork[0]!.criteria, stage: 'backlog', ready: true, revision: 1, epoch: 0,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stageEnteredAt: new Date().toISOString(),
      } as never) as Work;
      assert.throws(() => assertDispatchable(escalatedWork, [escalatedWork], new Date().toISOString()), /next: operator|host fault/i);
      assert.equal(leadRepairAttention(state).length, 1);

      // 5. Refusal when host has no mise: names mise as missing, runs no install/sudo/rerun, keeps fault.
      const commandsBeforeNoMise = commandsRun.length;
      const rerunsBeforeNoMise = reruns.length;
      const qNoMise = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'toolchain', step: 'review', reason: 'Attempt toolchain repair on host without mise',
        faultFingerprint: 'distinct-fault-no-mise',
      });
      assert.equal(qNoMise.status, 200);
      await runToolchainRepair({
        mainFiles: { '.node-version': '22.14.0\n' },
        misePath: null,
      });
      assert.equal(commandsRun.length, commandsBeforeNoMise, 'no command runs when mise is missing');
      assert.equal(reruns.length, rerunsBeforeNoMise, 'no rerun runs when mise is missing');
      assert.equal((await getWork()).containedFailures?.length, 1, 'fault stays when mise is missing');

      // 6. Refusal when repo declares no version in .node-version, .tool-versions, or mise.toml: names what is missing.
      const commandsBeforeNoDecl = commandsRun.length;
      const rerunsBeforeNoDecl = reruns.length;
      const qNoDecl = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'toolchain', step: 'review', reason: 'Attempt toolchain repair on repo with no version file',
        faultFingerprint: 'distinct-fault-no-decl',
      });
      assert.equal(qNoDecl.status, 200);
      await runToolchainRepair({
        mainFiles: {},
      });
      assert.equal(commandsRun.length, commandsBeforeNoDecl, 'no command runs when main declares no version');
      assert.equal(reruns.length, rerunsBeforeNoDecl, 'no rerun runs when main declares no version');

      // 7. Verify ledger events record all 4 repairs with exact details, refusals naming what is missing, and Lead page feed lists them.
      const eventsRes = await api(baseUrl, `events?kind=${ledgerKinds.join(',')}&payload=details&order=desc&limit=60&view=rows`, 'admin-1-token');
      assert.equal(eventsRes.status, 200);
      const rows = eventsRes.body as LedgerRow[];
      const repairRows = rows.filter(r => r.kind === 'lead.repair');
      assert.equal(repairRows.length, 4, 'one lead.repair event appended per completed toolchain repair');

      const byId = new Map(repairRows.map(r => [String((r.details as any)?.id), r.details as Record<string, unknown>]));
      assert.equal(byId.get(qPass.body.id)?.verdict, 'passed');
      assert.equal(byId.get(qPass.body.id)?.command, 'mise install node@22.14.0 pnpm@9.15.0');

      assert.equal(byId.get(qFail.body.id)?.verdict, 'failed');
      assert.equal(byId.get(qFail.body.id)?.command, 'mise install node@22.14.0');

      const noMiseDetails = byId.get(qNoMise.body.id);
      assert.equal(noMiseDetails?.verdict, 'failed');
      assert.match(String(noMiseDetails?.afterOutput ?? noMiseDetails?.outputTail), /mise/i, 'missing mise refusal names mise');

      const noDeclDetails = byId.get(qNoDecl.body.id);
      assert.equal(noDeclDetails?.verdict, 'failed');
      assert.match(String(noDeclDetails?.afterOutput ?? noDeclDetails?.outputTail), /\.node-version|\.tool-versions|mise\.toml/i, 'undeclared repo refusal names version files');

      const feed = leadFeed({ typed: [], requests: [], ledger: rows, work: [] });
      assert.equal(feed.filter(e => e.kind === 'repair').length, 4, 'Lead page feed lists all toolchain repairs');
    });
  });
});
