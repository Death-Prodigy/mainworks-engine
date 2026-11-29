import { listen } from './helpers/http-server.js';
// GY-3785 AC-2: the quiet-update wait counts running builder sessions as work in flight with the
// same 4-hour upper bound, and a stub builder session under `watch` survives a control-plane
// restart mid-item and submits without a new attempt.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { workerRunsDirectory } from '../src/headless-session.js';
import { processIdentity, runFiles } from '../src/runner/pi.js';
import { supervise } from '../src/session-watch.js';
import { installInFlight } from '../src/cli/upgrade.js';
import { controlPlaneRecordPath, controlPlaneSummary, deployOnce, deployRecordPath, readControlPlaneRecord, writeControlPlaneRecord } from '../src/deploy-watch.js';
import { loopStateContext } from '../src/loop-state.js';
import { mainworksRepository } from '../src/scenarios.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { deployPorts } from './helpers/deploy-ports.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
let store: Store;
useTestStore('builder-survives-update', {}, ctx => { store = ctx.store; });

test('e2e:builder-survives-update — quiet-update wait counts running builder sessions as in flight with a 4-hour upper bound', async t => {
  const root = await temporaryDirectory('quiet-builder-wait');
  const slots = await temporaryDirectory('quiet-builder-slots');
  const runId = randomUUID();
  const runDir = join(workerRunsDirectory(root), runId);
  mkdirSync(runDir, { recursive: true });

  // Spawn a real stub process so runAlive(meta) sees a live builder session.
  const stub = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { stub.kill('SIGKILL'); } catch {} });

  writeFileSync(join(runDir, 'session.json'), JSON.stringify({
    id: runId, name: 'builder-1', work: 'GY-1', epoch: 1, principal: 'worker-1',
    account: null, kind: 'codex', subject: 'GY-1: stub builder', startedAt: new Date().toISOString(),
  }));
  writeFileSync(runFiles(runDir).meta, JSON.stringify({
    version: 1, id: runId, command: process.execPath, pid: stub.pid,
    identity: processIdentity(stub.pid!), containment: 'setsid', unit: null,
    startedAt: new Date().toISOString(), timeoutMs: 60_000, exitGraceMs: 0,
  }));

  await loopStateContext.run(() => ({ read: async () => [], write: async () => {} }), async () => {
    const busy = await installInFlight(root, 'owner/consumer', slots);
    assert.equal(busy, 'a builder is running', 'running builder session counts as in flight');

    // Verify 4-hour upper bound via deployOnce with mocked Date.
    const a = 'a'.repeat(40), b = 'b'.repeat(40);
    const start = Date.parse('2026-11-24T12:00:00.000Z');
    mock.timers.enable({ apis: ['Date'], now: start });
    t.after(() => mock.timers.reset());

    const file = deployRecordPath(root);
    await writeControlPlaneRecord(controlPlaneRecordPath(root), {
      commit: a, updatedAt: new Date(start - 2 * 3_600_000).toISOString(),
      checkedAt: null, verified: a, verifiedSeenAt: null, failedStep: null, failedReason: null, failedAt: null,
    });
    const restarts: string[] = [];
    const ports = deployPorts(a, a, {
      verifiedUpstream: async () => b,
      busy: () => installInFlight(root, 'owner/consumer', slots), hotfix: async () => false,
      restart: async commit => { restarts.push(commit); },
    });

    assert.equal(await deployOnce(file, ports, () => {}, mainworksRepository), 'unchanged');
    assert.deepEqual(restarts, [], 'update waits while builder is running');
    assert.match(controlPlaneSummary(readControlPlaneRecord(controlPlaneRecordPath(root)), Date.now())?.waiting ?? '', /a builder is running/);

    mock.timers.tick(119 * 60_000);
    assert.equal(await deployOnce(file, ports, () => {}, mainworksRepository), 'unchanged', 'still waits just before 4 hours since the last update');
    mock.timers.tick(1 * 60_000);
    assert.equal(await deployOnce(file, ports, () => {}, mainworksRepository), 'deployed', 'updates at the 4-hour upper bound from the last update');
    assert.deepEqual(restarts, [b]);

    // Once the builder exits, installInFlight is quiet.
    writeFileSync(runFiles(runDir).exit, '0');
    assert.equal(await installInFlight(root, 'owner/consumer', slots), null, 'exited builder is no longer in flight');
  });
});

test('e2e:builder-survives-update — restarts the control plane mid-item and asserts the builder submits without a new attempt', { timeout: 120_000 }, async () => {
  const worktree = await temporaryDirectory('builder-survives-wt');
  const startedMarker = join(worktree, 'started');
  const submitMarker = join(worktree, 'submit-now');

  const { git } = await gitRepo({ root: worktree, files: {} });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('commit', '--allow-empty', '--quiet', '-m', 'builder work');
  const head = git('rev-parse', 'HEAD');

  type Credential = Principal & { token: string };
  const operator: Credential = { id: 'e2e-operator', role: 'admin', sessionKind: 'human', token: 'e2e-op-'.padEnd(40, 'x') };
  const worker: Credential = { id: 'e2e-builder', role: 'worker', sessionKind: 'ai', token: 'e2e-wk-'.padEnd(40, 'x') };

  let engine = new Engine(store, 3, 'owner/project');
  engine.principals = [operator, worker];
  engine.gitRunner = gitRunnerFor(worktree);
  let stopBeat = await engine.startPlaneBeat(500);
  let http: Server | undefined = server(engine, [operator, worker]);
  let { port, close } = await listen(http);
  const base = `http://127.0.0.1:${port}`;

  let watchChild: ReturnType<typeof spawn> | undefined;
  try {
    let work = await engine.execute(operator, 'create', null, {
      title: 'Builder survives update', type: 'bug',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }],
    }, randomUUID());
    work = await engine.execute(operator, 'ready', work.id, {}, randomUUID());
    work = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
    const epoch = work.epoch;
    work = await engine.execute(worker, 'workspace', work.id, {
      epoch, host: 'e2e-host', path: worktree, branch: `graphyard/${work.key.toLowerCase()}-${epoch}`,
    }, randomUUID());

    // Stub builder runs under `mainworks watch`, signals when started, waits for submitMarker, then submits.
    const builderScript = `
      const fs = require('node:fs');
      const { randomUUID } = require('node:crypto');
      fs.writeFileSync(${JSON.stringify(startedMarker)}, 'started');
      const timer = setInterval(async () => {
        if (!fs.existsSync(${JSON.stringify(submitMarker)})) return;
        clearInterval(timer);
        const res = await fetch(${JSON.stringify(`${base}/api/work/${work.id}/submit`)}, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + process.env.GRAPHYARD_TOKEN, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
          body: JSON.stringify({ epoch: ${epoch}, head: ${JSON.stringify(head)} }),
        });
        if (!res.ok) { console.error(await res.text()); process.exit(2); }
        process.exit(0);
      }, 100);
    `;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GRAPHYARD_URL: base,
      GRAPHYARD_TOKEN: worker.token!,
      GRAPHYARD_HOST_ID: 'e2e-host',
    };
    delete env.GRAPHYARD_TOKEN_FILE;

    let stderr = '';
    watchChild = spawn(process.execPath, [launcher, 'watch', work.key, String(epoch), '--', process.execPath, '-e', builderScript], {
      cwd: worktree, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    watchChild.stderr?.on('data', chunk => { stderr += chunk; });
    let exited: number | null = null;
    const watchDone = new Promise<number>(resolve => watchChild!.on('close', code => { exited = code ?? 1; resolve(exited); }));

    // Wait for the stub builder to start under watch.
    for (const start = Date.now(); exited === null; await delay(50)) {
      try {
        const { existsSync } = await import('node:fs');
        if (existsSync(startedMarker)) break;
      } catch {}
      if (Date.now() - start > 15_000) assert.fail(`stub builder did not start: ${stderr}`);
    }
    assert.equal(exited, null, `watch exited early before restart: ${stderr}`);

    // Restart the control plane: stop it for 5s (longer than the 3s lease!) then bring a fresh Engine + server back up.
    stopBeat();
    await close();
    http = undefined;
    await delay(5_000);
    assert.equal(exited, null, `watch killed builder during control plane restart: ${stderr}`);

    engine = new Engine(store, 3, 'owner/project');
    engine.principals = [operator, worker];
    engine.gitRunner = gitRunnerFor(worktree);
    stopBeat = await engine.startPlaneBeat(500);
    http = server(engine, [operator, worker]);
    ({ close } = await listen(http, port));

    // Run reconcile right after restart — the builder must still keep its item and renew on epoch 1.
    await engine.reconcile();
    await delay(1_500);
    assert.equal(exited, null, `watch killed builder after control plane restarted: ${stderr}`);

    // Signal the stub builder to submit.
    await writeFile(submitMarker, 'go');
    const code = await watchDone;
    assert.equal(code, 0, `watch exited with ${code}: ${stderr}`);

    const finalWork: Work = (await store.list()).find(item => item.id === work.id)!;
    assert.equal(finalWork.submission?.epoch, epoch, 'item submitted by the original builder session on epoch 1');
    assert.equal(finalWork.epoch, epoch, 'no new epoch');
    assert.equal(finalWork.pipeline?.attempts.length, 1, 'submitted without a new attempt');
    assert.equal(finalWork.pipeline?.attempts[0]?.end, 'submitted');
  } finally {
    try { watchChild?.kill('SIGKILL'); } catch {}
    stopBeat();
    if (http) await close();
  }
});

// GY-4177: reproduce both halves of the control-plane restart race deterministically via supervise's
// clock seam — (1) a renewal tick landing inside the safety margin while the plane is unreachable,
// and (2) a retry waking at deadline - margin whose unreachable rejection takes > 1 ms.
test('unit:builder-survives-update-pinned — watch enters the unreachable retry window instead of killing the builder when renewal lands inside or at the safety margin', async () => {
  const leaseMs = 3_000;
  const freshLease = () => {
    const at = Date.now();
    return { updatedAt: new Date(at).toISOString(), lease: { epoch: 1, expiresAt: new Date(at + leaseMs).toISOString() } };
  };
  const runScenario = async (label: string, intervalMs: number, onRenew: (attempt: number, clock: { setTimeout: (fn: () => void, ms?: number) => unknown }) => Promise<{ updatedAt: string; lease: { epoch: number; expiresAt: string } }>) => {
    const dir = await temporaryDirectory(label);
    const doneMarker = join(dir, 'done');
    let current = 0, nextId = 1;
    const tasks = new Map<number, { at: number; every: number | null; fn: () => void }>();
    const add = (fn: () => void, ms = 0, every: number | null = null) => {
      const id = nextId++;
      tasks.set(id, { at: current + Math.max(0, ms), every, fn });
      return id;
    };
    const remove = (id: unknown) => { tasks.delete(Number(id)); };
    const clock = {
      now: () => current,
      setTimeout: (fn: () => void, ms?: number) => add(fn, ms),
      clearTimeout: remove,
      setInterval: (fn: () => void, ms?: number) => add(fn, ms, Math.max(1, ms ?? 0)),
      clearInterval: remove,
    };

    let calls = 0, settled = false, settledCode: number | undefined;
    const supervising = supervise(
      process.execPath,
      ['-e', `const fs = require('node:fs'); setInterval(() => { if (fs.existsSync(${JSON.stringify(doneMarker)})) process.exit(0); }, 20);`],
      1,
      () => onRenew(++calls, clock),
      { intervalMs, retryMs: 1_000, retryMaxMs: 1_000, graceMs: 50, clock, session: {} },
    );
    void supervising.then(code => { settled = true; settledCode = code; }, () => { settled = true; });

    const pump = async (until: () => boolean) => {
      while (!settled && !until()) {
        for (let i = 0; i < 6; i++) await Promise.resolve();
        if (settled || until()) break;
        let soonest: [number, { at: number; every: number | null; fn: () => void }] | undefined;
        for (const entry of tasks) if (!soonest || entry[1].at < soonest[1].at) soonest = entry;
        if (!soonest) { await delay(1); continue; }
        const [id, task] = soonest;
        current = task.at;
        if (task.every !== null) task.at = current + task.every; else tasks.delete(id);
        task.fn();
      }
    };

    // Wait until the simulated clock passes 8 s (5 s past the 3 s lease expiry).
    await pump(() => current >= 8_000);
    assert.equal(settled, false, `${label}: watch killed builder during control-plane restart (exit code ${settledCode})`);

    // Signal the stub builder to exit cleanly and pump until supervise finishes.
    await writeFile(doneMarker, 'done');
    const finishDeadline = Date.now() + 10_000;
    while (!settled) {
      for (let i = 0; i < 6; i++) await Promise.resolve();
      if (settled) break;
      let soonest: [number, { at: number; every: number | null; fn: () => void }] | undefined;
      for (const entry of tasks) if (!soonest || entry[1].at < soonest[1].at) soonest = entry;
      if (soonest && soonest[1].at <= current + 100) {
        const [id, task] = soonest;
        current = task.at;
        if (task.every !== null) task.at = current + task.every; else tasks.delete(id);
        task.fn();
      } else {
        if (Date.now() > finishDeadline) assert.fail(`${label}: supervise did not finish after builder exited`);
        await delay(5);
      }
    }
    assert.equal(await supervising, 0, `${label}: builder exited cleanly`);
  };

  // Case 1: first renewal tick after launch lands at t = 2_500 ms (inside the 750 ms safety margin
  // of a 3_000 ms lease) while the control plane is unreachable.
  let recovered1 = false;
  await runScenario('margin-entry-unreachable', 2_500, async attempt => {
    if (attempt === 1) return freshLease();
    if (attempt <= 4) throw new TypeError('fetch failed');
    recovered1 = true;
    return freshLease();
  });
  assert.equal(recovered1, true, 'case 1 recovered after control plane came back');

  // Case 2: attempt 0 hangs until attemptBound (750 ms), sleeps until retryUntil (2_250 ms), and
  // attempt 1 fails with ECONNREFUSED after 5 ms — previously masked by a 1 ms attempt bound.
  let recovered2 = false;
  await runScenario('retry-boundary-unreachable', 1_000, async (attempt, clock) => {
    if (attempt === 1) return freshLease();
    if (attempt === 2) return new Promise(() => {}); // hangs past attemptBound (750 ms)
    if (attempt <= 5) {
      return new Promise((_, reject) => { clock.setTimeout(() => reject(new TypeError('fetch failed')), 5); });
    }
    recovered2 = true;
    return freshLease();
  });
  assert.equal(recovered2, true, 'case 2 recovered after control plane came back');
});
