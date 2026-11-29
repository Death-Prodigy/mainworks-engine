import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server/index.js';
import { listen } from './helpers/http-server.js';
import { imageLock, takeLock } from '../src/host-lock.js';
import { controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, writeControlPlaneRecord } from '../src/deploy-watch.js';
import { trialImageKey } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { assertDispatchable } from '../src/master/dispatch.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Work } from '../src/model.js';
import { repairKinds, repairCommand, parseRepairArgs, faultFingerprintFor } from '../src/model/lead-repair.js';
import { leadRepairStep, leadRepairAttention } from '../src/daemon/lead-repair.js';
import { leadFeed, ledgerKinds, type LedgerRow } from '../web/lead-feed.js';

const leadOpToken = 'lead-op-token-0123456789abcdef0123456789';
const credentials = [
  { id: 'admin-1', role: 'admin' as const, token: 'admin-1-token' },
  { id: 'loop-coord', role: 'coordinator' as const, token: 'loop-coord-token' },
  { id: 'worker-1', role: 'worker' as const, token: 'worker-1-token' },
  { id: 'reader-1', role: 'reader' as const, token: 'reader-1-token' },
];

async function withServer(label: string, body: (baseUrl: string) => Promise<void>) {
  const store = await withDatabase(label);
  await store.init();
  const engine = new Engine(store, 300, 'owner/repo');
  const { url, close } = await listen(server(engine, credentials));
  try {
    const setup = await api(url, 'operator-agents', 'admin-1-token', {
      id: 'lead-op', displayName: 'Lead', capabilities: [],
      scope: { repositories: ['owner/repo'], workItems: ['*'] },
      token: leadOpToken, reason: 'test operator-agent for GY-4152',
    });
    assert.equal(setup.status, 200, `operator-agent setup failed: ${JSON.stringify(setup.body)}`);
    await body(url);
  } finally {
    await close();
    await store.close();
  }
}

async function api(baseUrl: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

test('e2e:lead-repair-docker-builder-prune — AC-1 & AC-2: operator-agent only, unknown kind refused with list, prune under imageLock, deploy-restart pass clears fault, trial-image pass clears fault, fail keeps fault + GY-4121 escalation + duplicate refusal, one event listed on Lead page', async () => {
  // Verify fixed list and CLI argument validation.
  assert.ok(repairKinds.includes('docker-builder-prune'), 'docker-builder-prune must be in repairKinds');
  assert.deepEqual(repairCommand('docker-builder-prune'), { bin: 'docker', args: ['builder', 'prune', '--force'], text: 'docker builder prune --force' });
  assert.throws(
    () => parseRepairArgs(['docker-system-prune', 'deploy-restart', 'bad kind']),
    error => error instanceof Error && error.message.includes('docker-builder-prune'),
    'unknown kind must be refused with the fixed list of kinds',
  );

  const dir = await temporaryDirectory('lead-repair-e2e');
  const lockRoot = join(dir, 'locks');

  await withEnv({ MAINWORKS_LOCK_ROOT: lockRoot }, async () => {
    await withServer('lead-repair-e2e', async baseUrl => {
      // 1. Authorization: only operator-agent may queue a repair.
      for (const token of ['worker-1-token', 'loop-coord-token', 'admin-1-token', 'reader-1-token']) {
        const denied = await api(baseUrl, 'lead/repair', token, { kind: 'docker-builder-prune', step: 'deploy-restart', reason: 'test auth' });
        assert.equal(denied.status, 403, `non-operator-agent token must be refused with 403`);
      }

      // 2. Server refuses unknown kind with the fixed list of kinds.
      const badKind = await api(baseUrl, 'lead/repair', leadOpToken, { kind: 'prune-everything', step: 'deploy-restart', reason: 'nope' });
      assert.equal(badKind.status, 400);
      assert.match(String(badKind.body.error), /docker-builder-prune/);

      // 3. Passing deploy-restart repair:
      // Set up a failed deploy-restart in control-plane.json and deploy.json.
      const commit = 'a'.repeat(40);
      const cpPath = controlPlaneRecordPath(dir);
      const dpPath = deployRecordPath(dir);
      await writeControlPlaneRecord(cpPath, {
        commit: 'b'.repeat(40), checkedAt: new Date().toISOString(), updatedAt: null,
        verified: commit, verifiedSeenAt: new Date().toISOString(),
        failedStep: 'restart', failedReason: 'restart failed: lease does not exist', failedAt: new Date().toISOString(),
      });
      await mkdir(dirname(dpPath), { recursive: true });
      await writeFile(dpPath, JSON.stringify({ tip: 'b'.repeat(40), failed: commit, reason: 'restart failed: lease does not exist', at: new Date().toISOString() }));

      const queued1 = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'docker-builder-prune', step: 'deploy-restart', reason: 'BuildKit lease does not exist on deploy restart',
      });
      assert.equal(queued1.status, 200);
      assert.ok(queued1.body.id, 'queued repair returns an id');

      // Verify the loop executes `docker builder prune --force` under the host image lock.
      const commandsRun: { bin: string; args: string[]; lockHeld: boolean }[] = [];
      let rerunDeployCount = 0;
      const state = emptyDaemonState({ url: baseUrl, repository: 'owner/repo', hostId: 'test-host' } as any);
      const alerts: string[] = [];
      const createdWork: any[] = [];

      const runStep = async (opts: { rerunDeploy?: () => Promise<void>; rerunTrialImage?: () => Promise<void> }) => {
        await leadRepairStep({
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
                const key = `GY-${900 + createdWork.length}`;
                createdWork.push({ ...item, key });
                return { key };
              },
            } as any,
            leadRepairs: {
              pending: async () => (await api(baseUrl, 'lead/repairs?state=pending', 'loop-coord-token')).body.repairs,
              complete: async (id: string, payload: any) => (await api(baseUrl, `lead/repairs/${id}/complete`, 'loop-coord-token', payload)).body,
              runCommand: async (bin: string, args: string[]) => {
                // Check that imageLock is held while the prune command runs (taking it must fail).
                const lockFile = join(lockRoot, `${imageLock}.lock`);
                const couldTake = await takeLock(lockFile, 'probe');
                commandsRun.push({ bin, args, lockHeld: !couldTake });
                return 'Total reclaimed space: 1.2GB\n';
              },
              rerunDeployRestart: opts.rerunDeploy ?? (async () => { rerunDeployCount++; }),
              rerunTrialImage: opts.rerunTrialImage ?? (async () => {}),
            },
          } as any,
        });
      };

      await runStep({});
      assert.equal(commandsRun.length, 1);
      assert.equal(commandsRun[0]!.bin, 'docker');
      assert.deepEqual(commandsRun[0]!.args, ['builder', 'prune', '--force']);
      assert.equal(commandsRun[0]!.lockHeld, true, 'prune command must run under host imageLock');
      assert.equal(rerunDeployCount, 1, 'deploy-restart rerun must execute after prune');

      // Passing rerun clears the deploy-restart fault!
      const cpAfterPass = readControlPlaneRecord(cpPath);
      assert.equal(cpAfterPass?.failedStep, null, 'passing deploy-restart rerun clears control-plane failedStep');
      assert.equal(cpAfterPass?.failedReason, null, 'passing deploy-restart rerun clears control-plane failedReason');
      const dpAfterPass = readDeployRecord(dpPath);
      assert.equal(dpAfterPass?.failed, null, 'passing deploy-restart rerun clears deploy.json failed');

      // 4. Passing trial-image repair:
      state.actions[trialImageKey] = {
        kind: 'attention', work: null, principal: null, state: 'failed',
        detail: 'Trial-host fault: the trial image mainworks-trial is missing on this host and could not be provisioned: lease does not exist',
        attempts: 1, epoch: null, cycle: 1, at: new Date().toISOString(),
      };
      const queuedTrial = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'docker-builder-prune', step: 'trial-image', reason: 'Trial image build hit BuildKit lease error',
      });
      assert.equal(queuedTrial.status, 200);
      let rerunTrialCount = 0;
      await runStep({ rerunTrialImage: async () => { rerunTrialCount++; } });
      assert.equal(rerunTrialCount, 1);
      assert.equal(state.actions[trialImageKey], undefined, 'passing trial-image rerun clears trialImageKey fault');

      // 5. Failing rerun: keeps the fault, escalates the GY-4121 way with before & after output, and refuses a second request for the same unchanged fault naming the first.
      // Use a long (>1200 char) fault like a real Docker build failure so CLI and loop fingerprinting must agree on long faults.
      const longPrefix = 'restart failed: #1 [internal] load build definition from Dockerfile\n' + 'x'.repeat(1100) + '\n';
      const beforeFault = `${longPrefix}failed to solve: lease does not exist (before)`;
      const afterFault = `${longPrefix}containerd snapshotter corrupt (after)`;
      await writeControlPlaneRecord(cpPath, {
        commit: 'b'.repeat(40), checkedAt: new Date().toISOString(), updatedAt: null,
        verified: commit, verifiedSeenAt: new Date().toISOString(),
        failedStep: 'restart', failedReason: beforeFault, failedAt: new Date().toISOString(),
      });
      await writeFile(dpPath, JSON.stringify({ tip: 'b'.repeat(40), failed: commit, reason: beforeFault, at: new Date().toISOString() }));

      const beforeCliFingerprint = faultFingerprintFor('deploy-restart', beforeFault, commit);
      const afterCliFingerprint = faultFingerprintFor('deploy-restart', afterFault, commit);
      assert.ok(beforeCliFingerprint && afterCliFingerprint && beforeCliFingerprint !== afterCliFingerprint, 'distinct long faults must produce distinct fingerprints');
      const prefixChangedFingerprint = faultFingerprintFor('deploy-restart', `prefix-changed ${beforeFault}`, commit);
      assert.notEqual(prefixChangedFingerprint, beforeCliFingerprint, 'long faults differing only before the last 1000 chars must produce distinct fingerprints');

      const queuedFail = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'docker-builder-prune', step: 'deploy-restart', reason: 'Try pruning build cache for deploy restart',
        faultFingerprint: beforeCliFingerprint,
      });
      assert.equal(queuedFail.status, 200);
      const firstFailId = queuedFail.body.id as string;

      await runStep({
        rerunDeploy: async () => { throw new Error(afterFault); },
      });

      // Fault is KEPT, not cleared!
      const cpAfterFail = readControlPlaneRecord(cpPath);
      assert.equal(cpAfterFail?.failedStep, 'restart', 'failing rerun keeps failedStep');
      assert.ok(cpAfterFail?.failedReason, 'failing rerun keeps failedReason');

      // Escalated the GY-4121 way: next: operator, before & after output, operator alert, host-cause work item never dispatched to worker, attention line.
      assert.equal(alerts.length, 1, 'alerts operator once');
      assert.match(alerts[0]!, /next: operator/i);
      assert.ok(alerts[0]!.includes('lease does not exist (before)'), 'escalation alert includes before output');
      assert.ok(alerts[0]!.includes('containerd snapshotter corrupt (after)'), 'escalation alert includes after output');

      assert.equal(createdWork.length, 1, 'files one host-cause escalation item');
      assert.match(createdWork[0]!.faultKey, /^host-cause:/);
      assert.match(createdWork[0]!.description, /^next: operator\b/m);
      assert.ok(createdWork[0]!.description.includes('lease does not exist (before)'), 'filed item includes before output');
      assert.ok(createdWork[0]!.description.includes('containerd snapshotter corrupt (after)'), 'filed item includes after output');
      const escalatedWork = workFixture({
        id: 'work-esc-1', key: createdWork[0]!.key, title: createdWork[0]!.title, description: createdWork[0]!.description,
        faultKey: createdWork[0]!.faultKey, criteria: createdWork[0]!.criteria, stage: 'backlog', ready: true, revision: 1, epoch: 0,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stageEnteredAt: new Date().toISOString(),
      } as never) as Work;
      assert.throws(() => assertDispatchable(escalatedWork, [escalatedWork], new Date().toISOString()), /next: operator|host fault/i);

      const attention = leadRepairAttention(state);
      assert.equal(attention.length, 1);
      assert.match(attention[0]!.next, /host-causes clear|operator/i);

      // Second request for the same unchanged long fault (matching either before or after CLI fingerprint) is refused naming the first!
      const dupBefore = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'docker-builder-prune', step: 'deploy-restart', reason: 'Second try on unchanged long before-fault',
        faultFingerprint: beforeCliFingerprint,
      });
      assert.equal(dupBefore.status, 409, 'second request with unchanged long before-fault fingerprint must be refused with 409');
      assert.ok(String(dupBefore.body.error).includes(firstFailId), `refusal must name the first repair (${firstFailId}), got: ${dupBefore.body.error}`);

      const dupAfter = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'docker-builder-prune', step: 'deploy-restart', reason: 'Second try on unchanged long after-fault',
        faultFingerprint: afterCliFingerprint,
      });
      assert.equal(dupAfter.status, 409, 'second request with unchanged long after-fault fingerprint must be refused with 409');
      assert.ok(String(dupAfter.body.error).includes(firstFailId), `refusal must name the first repair (${firstFailId}), got: ${dupAfter.body.error}`);

      // A request with a genuinely new/changed fault fingerprint is accepted.
      const changed = await api(baseUrl, 'lead/repair', leadOpToken, {
        kind: 'docker-builder-prune', step: 'deploy-restart', reason: 'New distinct fault after host change',
        faultFingerprint: faultFingerprintFor('deploy-restart', `${longPrefix}different error altogether`, commit),
      });
      assert.equal(changed.status, 200, 'a genuinely changed fault is allowed');
      // Verify background mode does not block the cycle while a slow deploy rerun is in flight, and a second tick does not double-run it.
      let releaseSlowRerun!: () => void;
      const slowGate = new Promise<void>(resolve => { releaseSlowRerun = resolve; });
      let slowRuns = 0;
      const slowCycle: Parameters<typeof leadRepairStep>[0] = {
        config: { repository: 'owner/repo', baseBranch: 'main' } as any,
        state,
        clock: Date.now(),
        log: () => {},
        snapshot: { work: [], now: new Date().toISOString() },
        effects: {
          alertWebhook: async (text: string) => { alerts.push(text); },
          mergeWriter: { gate: { root: dir } } as any,
          leadRepairs: {
            pending: async () => (await api(baseUrl, 'lead/repairs?state=pending', 'loop-coord-token')).body.repairs,
            complete: async (id: string, payload: any) => (await api(baseUrl, `lead/repairs/${id}/complete`, 'loop-coord-token', payload)).body,
            runCommand: async () => 'Total reclaimed space: 1.2GB\n',
            rerunDeployRestart: async () => { slowRuns++; await slowGate; },
            rerunTrialImage: async () => {},
          },
        } as any,
      };
      await leadRepairStep(slowCycle, { background: true });
      // Returned immediately before slowGate resolved!
      assert.equal(slowRuns, 0, 'background mode returns before slow rerun finishes');
      // Calling again on the next cycle while still in flight must not double-run it.
      await leadRepairStep(slowCycle, { background: true });
      releaseSlowRerun();
      // Wait for the background repair to post complete().
      for (let i = 0; i < 50; i++) {
        const p = (await api(baseUrl, 'lead/repairs?state=pending', 'loop-coord-token')).body.repairs;
        if (p.length === 0) break;
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(slowRuns, 1, 'slow background repair ran exactly once and completed');

      // 6. AC-2: Each repair appends one event naming who requested it, the kind, exact command, output tail and rerun verdict; Lead page lists it.
      const eventsRes = await api(baseUrl, `events?kind=${ledgerKinds.join(',')}&payload=details&order=desc&limit=60&view=rows`, 'admin-1-token');
      assert.equal(eventsRes.status, 200);
      const rows = eventsRes.body as LedgerRow[];
      const repairRows = rows.filter(r => r.kind === 'lead.repair');
      assert.equal(repairRows.length, 4, 'one lead.repair event appended per completed repair');

      for (const row of repairRows) {
        const d = row.details as Record<string, unknown>;
        assert.equal(d.requestedBy, 'lead-op');
        assert.equal(d.kind, 'docker-builder-prune');
        assert.equal(d.command, 'docker builder prune --force');
        assert.ok(typeof d.outputTail === 'string' && d.outputTail.includes('Total reclaimed space: 1.2GB'));
        assert.ok(d.verdict === 'passed' || d.verdict === 'failed');
      }

      // Lead page feed includes all 4 repair cards.
      const feed = leadFeed({ typed: [], requests: [], ledger: rows, work: [] });
      const repairCards = feed.filter(entry => entry.kind === 'repair');
      assert.equal(repairCards.length, 4, 'Lead page feed lists each repair');
      assert.equal(repairCards.filter(c => c.verdict === 'passed').length, 3);
      assert.equal(repairCards.filter(c => c.verdict === 'failed').length, 1);
    });
  });
});
