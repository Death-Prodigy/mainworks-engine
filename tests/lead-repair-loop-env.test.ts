import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server/index.js';
import { listen } from './helpers/http-server.js';
import { controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, writeControlPlaneRecord } from '../src/deploy-watch.js';
import { trialImageKey } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { assertDispatchable } from '../src/master/dispatch.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Work } from '../src/model.js';
import { installUnitsPath } from '../src/install/units.js';
import {
  repairKinds, loopEnvVars, parseRepairArgs, faultFingerprintFor,
} from '../src/model/lead-repair.js';
import {
  leadRepairStep, leadRepairAttention, loopEnvDropInPath, writeLoopEnvDropIn, resolveLoopEnvValue,
} from '../src/daemon/lead-repair.js';
import { ledgerKinds, type LedgerRow } from '../web/lead-feed.js';

const leadOpToken = 'lead-op-token-loop-env-0123456789abcdef';
const credentials = [
  { id: 'admin-1', role: 'admin' as const, token: 'admin-1-token' },
  { id: 'loop-coord', role: 'coordinator' as const, token: 'loop-coord-token' },
  { id: 'worker-1', role: 'worker' as const, token: 'worker-1-token' },
  { id: 'reader-1', role: 'reader' as const, token: 'reader-1-token' },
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

async function withServer(label: string, body: (baseUrl: string) => Promise<void>) {
  const store = await withDatabase(label);
  await store.init();
  const engine = new Engine(store, 300, 'owner/repo');
  const { url, close } = await listen(server(engine, credentials));
  try {
    const setup = await api(url, 'operator-agents', 'admin-1-token', {
      id: 'lead-op', displayName: 'Lead', capabilities: [],
      scope: { repositories: ['owner/repo'], workItems: ['*'] },
      token: leadOpToken, reason: 'test operator-agent for GY-4154',
    });
    assert.equal(setup.status, 200, `operator-agent setup failed: ${JSON.stringify(setup.body)}`);
    await body(url);
  } finally {
    await close();
    await store.close();
  }
}

test('e2e:lead-repair-loop-env — AC-1: allowlisted PATH/MISE_DATA_DIR from mise, own-unit drop-in, restart/resume, pass keeps + clears fault, fail removes + restarts + GY-4121 escalation, refusals', async () => {
  // 1. Fixed allowlist and CLI argument parsing.
  assert.ok(repairKinds.includes('loop-env'), 'repairKinds must include loop-env');
  assert.deepEqual([...loopEnvVars], ['PATH', 'MISE_DATA_DIR']);

  assert.deepEqual(
    parseRepairArgs(['loop-env', 'PATH', 'node', 'deploy-restart', 'Loop unit missing node in PATH']),
    { kind: 'loop-env', envVar: 'PATH', tool: 'node', step: 'deploy-restart', reason: 'Loop unit missing node in PATH' },
  );
  assert.deepEqual(
    parseRepairArgs(['loop-env', 'MISE_DATA_DIR', 'mise', 'trial-image', 'Loop unit missing MISE_DATA_DIR']),
    { kind: 'loop-env', envVar: 'MISE_DATA_DIR', tool: 'mise', step: 'trial-image', reason: 'Loop unit missing MISE_DATA_DIR' },
  );

  // Any other variable is refused at CLI parse.
  for (const badVar of ['NODE_OPTIONS', 'LD_PRELOAD', 'HOME', 'PATH_EXTRA']) {
    assert.throws(
      () => parseRepairArgs(['loop-env', badVar, 'node', 'deploy-restart', 'try disallowed var']),
      error => error instanceof Error && error.message.includes('PATH') && error.message.includes('MISE_DATA_DIR'),
      `disallowed variable ${badVar} must be refused naming PATH and MISE_DATA_DIR`,
    );
  }
  // Invalid tool flag injection is refused.
  assert.throws(
    () => parseRepairArgs(['loop-env', 'PATH', '--help', 'deploy-restart', 'flag injection']),
    /tool/i,
  );

  const dir = await temporaryDirectory('lead-repair-loop-env');
  const home = join(dir, 'home');
  const unitDir = join(home, '.config', 'systemd', 'user');
  const ownUnit = 'mainworks-master-owner-repo.service';
  const otherUnit = 'mainworks-master-other-install.service';
  await mkdir(unitDir, { recursive: true });
  await mkdir(dirname(installUnitsPath(dir)), { recursive: true });
  await writeFile(installUnitsPath(dir), JSON.stringify({ master: ownUnit, deploy: 'mainworks-deploy-owner-repo.service' }));

  const fakeNodeDir = join(dir, 'mise', 'installs', 'node', '22.0.0');
  const fakeNodeBin = join(fakeNodeDir, 'bin');
  const fakeMiseData = join(dir, 'mise-data');
  await mkdir(fakeNodeBin, { recursive: true });
  await mkdir(fakeMiseData, { recursive: true });

  // 2. Direct unit & mise-value refusal checks.
  await assert.rejects(
    () => writeLoopEnvDropIn({
      unit: otherUnit,
      ownUnit,
      unitDirectory: unitDir,
      envVar: 'PATH',
      value: fakeNodeBin,
      miseReported: fakeNodeDir,
    }),
    /own loop unit/i,
    'another install unit must be refused',
  );
  await assert.rejects(
    () => writeLoopEnvDropIn({
      unit: ownUnit,
      ownUnit,
      unitDirectory: unitDir,
      envVar: 'PATH',
      value: '/tmp/arbitrary-unreported-dir',
      miseReported: fakeNodeDir,
    }),
    /mise/i,
    'a value not reported by mise must be refused',
  );
  await assert.rejects(
    () => resolveLoopEnvValue('PATH', 'missing-tool', async () => { throw new Error('tool not installed'); }),
    /mise/i,
    'unreported tool from mise must be refused',
  );
  await assert.rejects(
    () => resolveLoopEnvValue('PATH', 'node', async () => 'relative/path/not/absolute\n'),
    /mise/i,
    'non-absolute path from mise must be refused',
  );

  await withServer('lead-repair-loop-env', async baseUrl => {
    // 3. API authorization & refusals:
    for (const token of ['worker-1-token', 'loop-coord-token', 'admin-1-token', 'reader-1-token']) {
      const denied = await api(baseUrl, 'lead/repair', token, {
        kind: 'loop-env', envVar: 'PATH', tool: 'node', step: 'deploy-restart', reason: 'auth test',
      });
      assert.equal(denied.status, 403);
    }

    // Disallowed variable refused by API.
    const badVarRes = await api(baseUrl, 'lead/repair', leadOpToken, {
      kind: 'loop-env', envVar: 'LD_PRELOAD', tool: 'node', step: 'deploy-restart', reason: 'bad var',
    });
    assert.equal(badVarRes.status, 400);
    assert.match(String(badVarRes.body.error), /PATH/);

    // Caller-supplied value refused by API (values must come from host mise).
    const callerValueRes = await api(baseUrl, 'lead/repair', leadOpToken, {
      kind: 'loop-env', envVar: 'PATH', tool: 'node', step: 'deploy-restart', reason: 'caller value',
      value: '/evil/bin',
    });
    assert.equal(callerValueRes.status, 400);

    // Caller-supplied unit (targeting another install's unit) refused by API.
    const callerUnitRes = await api(baseUrl, 'lead/repair', leadOpToken, {
      kind: 'loop-env', envVar: 'PATH', tool: 'node', step: 'deploy-restart', reason: 'other unit',
      unit: otherUnit,
    });
    assert.equal(callerUnitRes.status, 400);

    // 4. Passing PATH repair with two-phase restart/resume:
    const commit = 'a'.repeat(40);
    const cpPath = controlPlaneRecordPath(dir);
    const dpPath = deployRecordPath(dir);
    await writeControlPlaneRecord(cpPath, {
      commit: 'b'.repeat(40), checkedAt: new Date().toISOString(), updatedAt: null,
      verified: commit, verifiedSeenAt: new Date().toISOString(),
      failedStep: 'restart', failedReason: 'restart failed: node: command not found', failedAt: new Date().toISOString(),
    });
    await mkdir(dirname(dpPath), { recursive: true });
    await writeFile(dpPath, JSON.stringify({ tip: 'b'.repeat(40), failed: commit, reason: 'restart failed: node: command not found', at: new Date().toISOString() }));

    const queuedPass = await api(baseUrl, 'lead/repair', leadOpToken, {
      kind: 'loop-env', envVar: 'PATH', tool: 'node', step: 'deploy-restart', reason: 'Loop unit missing mise node on PATH',
    });
    assert.equal(queuedPass.status, 200);

    const state = emptyDaemonState({ url: baseUrl, repository: 'owner/repo', hostId: 'test-host' } as any);
    const alerts: string[] = [];
    const createdWork: any[] = [];
    const daemonReloads: string[] = [];
    const restarts: string[] = [];
    let rerunDeployCount = 0;

    const makeCycle = (opts: {
      restartMode?: 'restarting' | 'restarted';
      rerunDeploy?: () => Promise<void>;
      rerunTrialImage?: () => Promise<void>;
      runCommand?: (bin: string, args: readonly string[]) => Promise<string>;
    }) => ({
      config: { repository: 'owner/repo', baseBranch: 'main' } as any,
      state,
      clock: Date.now(),
      log: () => {},
      snapshot: { work: [], now: new Date().toISOString() },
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
          runCommand: opts.runCommand ?? (async (bin: string, args: readonly string[]) => {
            if (bin === 'mise' && args[0] === 'where' && args[1] === 'node') return `${fakeNodeDir}\n`;
            if (bin === 'mise' && args[0] === 'doctor' && args[1] === '--json') return JSON.stringify({ dirs: { data: fakeMiseData } });
            if (bin === 'systemctl' && args.includes('daemon-reload')) { daemonReloads.push(args.join(' ')); return ''; }
            throw new Error(`unexpected command: ${bin} ${args.join(' ')}`);
          }),
          rerunDeployRestart: opts.rerunDeploy ?? (async () => { rerunDeployCount++; }),
          rerunTrialImage: opts.rerunTrialImage ?? (async () => {}),
          loopUnitDirectory: () => unitDir,
          ownLoopUnit: () => ownUnit,
          restartLoopUnit: async (unit: string) => {
            restarts.push(unit);
            return opts.restartMode ?? 'restarted';
          },
        },
      } as any,
    });

    // Phase 1: simulate real systemd restart ('restarting') — drop-in written, daemon-reload + restart called, STEP NOT yet rerun.
    await leadRepairStep(makeCycle({ restartMode: 'restarting' }));
    const dropInPath = loopEnvDropInPath(unitDir, ownUnit);
    assert.equal(existsSync(dropInPath), true, 'drop-in file must be written on own loop unit');
    const dropInText = await readFile(dropInPath, 'utf8');
    assert.match(dropInText, /^\[Service\]$/m);
    assert.ok(dropInText.includes(`Environment="PATH=${fakeNodeBin}`), `drop-in must prepend mise node bin dir to PATH, got:\n${dropInText}`);
    assert.equal(daemonReloads.length, 1, 'daemon-reload must run after writing drop-in');
    assert.deepEqual(restarts, [ownUnit], 'loop unit must be restarted');
    assert.equal(rerunDeployCount, 0, 'pre-restart process must not rerun STEP before systemd restarts it');

    // Phase 2: restarted loop resumes from persisted state and reruns STEP -> pass keeps drop-in and clears fault!
    await leadRepairStep(makeCycle({ restartMode: 'restarted' }));
    assert.equal(rerunDeployCount, 1, 'restarted loop must rerun STEP');
    assert.equal(existsSync(dropInPath), true, 'passing rerun must keep the drop-in');
    assert.equal(readControlPlaneRecord(cpPath)?.failedStep, null, 'passing rerun must clear deploy-restart failedStep');
    assert.equal(readDeployRecord(dpPath)?.failed, null, 'passing rerun must clear deploy.json failed');

    // 5. Failing MISE_DATA_DIR repair: removes drop-in, reloads, restarts again, keeps fault, escalates GY-4121 way with before/after output!
    const beforeFault = 'Trial-host fault: mise shims missing because MISE_DATA_DIR unset (before)';
    const afterFault = 'Trial-host fault: docker build still failed after MISE_DATA_DIR (after)';
    state.actions[trialImageKey] = {
      kind: 'attention', work: null, principal: null, state: 'failed',
      detail: beforeFault,
      attempts: 1, epoch: null, cycle: 1, at: new Date().toISOString(),
    };
    const beforeFp = faultFingerprintFor('trial-image', beforeFault);
    const queuedFail = await api(baseUrl, 'lead/repair', leadOpToken, {
      kind: 'loop-env', envVar: 'MISE_DATA_DIR', tool: 'mise', step: 'trial-image',
      reason: 'Set MISE_DATA_DIR on loop unit for trial-image',
      faultFingerprint: beforeFp,
    });
    assert.equal(queuedFail.status, 200);
    const failId = queuedFail.body.id as string;

    const restartsBeforeFail = restarts.length;
    const reloadsBeforeFail = daemonReloads.length;
    let sawDropInDuringRerun = false;
    await leadRepairStep(makeCycle({
      restartMode: 'restarted',
      rerunTrialImage: async () => {
        const text = await readFile(dropInPath, 'utf8');
        sawDropInDuringRerun = text.includes(`Environment="MISE_DATA_DIR=${fakeMiseData}"`);
        throw new Error(afterFault);
      },
    }));

    assert.equal(sawDropInDuringRerun, true, 'MISE_DATA_DIR drop-in must be in place during rerun');
    assert.equal(existsSync(dropInPath), false, 'failing rerun must remove the drop-in');
    assert.equal(daemonReloads.length - reloadsBeforeFail, 2, 'daemon-reload must run on write and on rollback removal');
    assert.equal(restarts.length - restartsBeforeFail, 2, 'loop must restart after writing drop-in AND restart again after removing drop-in');
    assert.deepEqual(restarts.slice(restartsBeforeFail), [ownUnit, ownUnit]);

    // Fault is KEPT on failure.
    assert.ok(state.actions[trialImageKey], 'failing rerun must keep trial-image fault');

    // GY-4121 escalation with before and after output.
    assert.equal(alerts.length, 1, 'alerts operator once on failed loop-env repair');
    assert.match(alerts[0]!, /next: operator/i);
    assert.ok(alerts[0]!.includes('MISE_DATA_DIR unset (before)'), 'escalation alert includes before output');
    assert.ok(alerts[0]!.includes('still failed after MISE_DATA_DIR (after)'), 'escalation alert includes after output');

    assert.equal(createdWork.length, 1, 'files one host-cause item on failed loop-env repair');
    assert.match(createdWork[0]!.faultKey, /^host-cause:/);
    assert.match(createdWork[0]!.description, /^next: operator\b/m);
    assert.ok(createdWork[0]!.description.includes('MISE_DATA_DIR unset (before)'));
    assert.ok(createdWork[0]!.description.includes('still failed after MISE_DATA_DIR (after)'));
    const escalatedWork = workFixture({
      id: 'work-esc-loop-env', key: createdWork[0]!.key, title: createdWork[0]!.title, description: createdWork[0]!.description,
      faultKey: createdWork[0]!.faultKey, criteria: createdWork[0]!.criteria, stage: 'backlog', ready: true, revision: 1, epoch: 0,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stageEnteredAt: new Date().toISOString(),
    } as never) as Work;
    assert.throws(() => assertDispatchable(escalatedWork, [escalatedWork], new Date().toISOString()), /next: operator|host fault/i);

    const attention = leadRepairAttention(state);
    assert.equal(attention.length, 1);

    // Duplicate request for the same unchanged fault is refused naming the first repair.
    const dupRes = await api(baseUrl, 'lead/repair', leadOpToken, {
      kind: 'loop-env', envVar: 'MISE_DATA_DIR', tool: 'mise', step: 'trial-image',
      reason: 'Second try on unchanged fault',
      faultFingerprint: beforeFp,
    });
    assert.equal(dupRes.status, 409);
    assert.ok(String(dupRes.body.error).includes(failId));

    // Ledger recorded both lead.repair events (1 passed, 1 failed).
    const eventsRes = await api(baseUrl, `events?kind=${ledgerKinds.join(',')}&payload=details&order=desc&limit=20&view=rows`, 'admin-1-token');
    assert.equal(eventsRes.status, 200);
    const repairRows = (eventsRes.body as LedgerRow[]).filter(r => r.kind === 'lead.repair');
    assert.equal(repairRows.length, 2);
    assert.equal(repairRows.filter(r => (r.details as any)?.verdict === 'passed').length, 1);
    assert.equal(repairRows.filter(r => (r.details as any)?.verdict === 'failed').length, 1);
  });
});
