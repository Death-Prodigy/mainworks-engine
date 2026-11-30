import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gateRecordPath, readGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { Launcher, runCycle, tickWaitMs } from '../src/daemon/cycle.js';
import { diskHeadroomKey, reclaimWaitMs } from '../src/daemon/disk-headroom.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { daemonEffects, type DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';
import { mainworksRepository } from '../src/scenarios.js';
import { gateFixture } from './helpers/publish-tag-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3397: removing an ended attempt's worktree (its dependency install included) can outlast the
// close step's timeout; the removal runs beside the cycle, so the close step settles at once.

const config = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
  repository: 'owner/project', baseBranch: 'main', hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [] });

test('unit:loop-step-bounded — a slow worktree removal runs beside the cycle: the close step settles, the removal is not started twice, and its outcome is recorded when it ends', async () => {
  const now = Date.parse('2030-04-02T12:00:00Z');
  const path = '/repo/.graphyard/worktrees/GY-1-1';
  const work = [{ id: 'GY-1', key: 'GY-1', stage: 'build', lease: null, sessions: [], updatedAt: new Date(now - 60_000).toISOString(),
    workspaces: [{ host: 'machine-a', epoch: 1, path, owner: 'worker', branch: 'graphyard/gy-1-1' }] }] as unknown as Work[];
  let finish!: () => void;
  const removals: string[] = [];
  const effects: DaemonEffects = {
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    agents: () => [], credentials: async () => ({}), closeSession: () => {}, dispatch: async () => {}, persist: async () => {}, dispatchTick: async () => {},
    removeWorktree: target => { removals.push(target); return new Promise<boolean>(resolve => { finish = () => resolve(true); }); },
  };
  const state = emptyDaemonState(config), launcher = new Launcher(), lines: string[] = [];
  const cycle = () => Promise.race([runCycle(config, state, effects, () => now, launcher, line => lines.push(line)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the cycle waited on the worktree removal')), 2_000).unref())]);
  await cycle();
  assert.deepEqual(removals, [path], 'the removal started');
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  await cycle();
  assert.equal(removals.length, 1, 'a removal still running is not started again');
  finish();
  await launcher.idle();
  assert.equal(state.actions['worktree:GY-1:1']?.state, 'done');
  const next = await cycle();
  assert.ok(next.actions.some(action => action.kind === 'reclaim' && action.detail.includes(path)), 'the settled removal is reported with the next cycle');
  assert.equal(removals.length, 1, 'a removed worktree is not removed again');
});

// GY-3410: the dispatch step read the agent-registry document twice in a row — once for the worker
// pool, again for the checkout-trust check — each under the 30 s registry bound, so a registry that
// did not answer took the step past its 60 s timeout. It now reads the document once per cycle.
test('unit:loop-step-bounded — an unanswering agent registry costs the dispatch step one bounded read, not two', async () => {
  const { root } = await gitRepo({ label: 'gy3410-root-' }), outside = await temporaryDirectory('gy3410-cred-');
  const credentialFile = join(outside, 'coordinator.token');
  await writeFile(credentialFile, 't'.repeat(40) + '\n', { mode: 0o600 });
  const registryConfig = masterConfigSchema.parse({ version: 1, url: 'https://plane.invalid', credentialFile, cliPath: '/bin/graphyard', repository: 'o/r', baseBranch: 'main', githubAppId: 1,
    hostId: 'm', masterAgentName: 'graphyard-master-project', workers: [] });
  const delayMs = 400;
  let reads = 0;
  const original = globalThis.fetch;
  // The registry read that never answers in time: each one waits out its bound (shortened here) and aborts.
  globalThis.fetch = (async (url: string | URL) => {
    if (String(url).endsWith('/api/agent-registry/document')) reads++;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }) as typeof fetch;
  try {
    const production = daemonEffects(root, registryConfig, { snapshot: async () => ({ work: [], now: '' }), mutate: async () => ({}), run: (async () => '') as never });
    const effects: DaemonEffects = {
      snapshot: async () => ({ work: [], now: new Date().toISOString() }),
      agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}),
      dispatch: async () => {}, closeSession: () => {}, persist: async () => {},
      registry: production.registry, checkoutTrust: production.checkoutTrust,
    };
    const lines: string[] = [];
    const started = performance.now();
    await runCycle(registryConfig, emptyDaemonState(registryConfig), effects, Date.now, undefined, line => lines.push(line));
    const elapsed = performance.now() - started;
    assert.equal(reads, 1, 'the dispatch step reads the registry document once a cycle');
    assert.ok(elapsed < 2 * delayMs, `the cycle waits on one registry bound, not two (${Math.round(elapsed)} ms)`);
    assert.ok(!lines.some(line => line.includes('the dispatch step failed')), lines.join('\n'));
  } finally { globalThis.fetch = original; }
});

// GY-3605: the dispatch step awaited the dispatcher's tick, whose session launches each have the
// launch bound — minutes, when a product review builds and serves its head before its session
// starts — so one such launch took the step past its 60 s timeout. The step now waits a tick out
// for tickWaitMs only; a slower tick runs on beside the cycle.
test('unit:loop-step-bounded — a dispatcher tick still launching a session runs beside the cycle: the dispatch step settles and the rest of the cycle goes on', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ticks = 0, persisted = 0;
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [], now: '2030-04-02T12:00:00.000Z' }),
    agents: () => [], credentials: async () => ({}), closeSession: () => {}, dispatch: async () => {}, persist: async () => { persisted++; },
    dispatchTick: () => { ticks++; return new Promise(() => {}); },
  };
  const lines: string[] = [];
  let done = false;
  const cycle = runCycle(config, emptyDaemonState(config), effects, () => Date.parse('2030-04-02T12:00:00Z'), undefined, line => lines.push(line)).finally(() => { done = true; });
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  assert.equal(ticks, 1, 'the tick started');
  t.mock.timers.tick(tickWaitMs);
  await settle();
  assert.ok(done, 'the cycle ended once the tick had its wait, long before the step timeout');
  await cycle;
  assert.ok(!lines.some(line => line.includes('the dispatch step failed')), lines.join('\n'));
  assert.ok(persisted > 0, 'the cycle persisted');
});

// GY-3957: the release tag push was awaited inside the merge writer step, bounded only by the 90 s
// child default, so a slow remote took the step past its 60 s timeout. The push runs beside the cycle.
test('unit:loop-step-bounded — a slow release tag push runs beside the cycle: the merge writer step settles, the push is not started twice, and its tag is recorded when it ends', async () => {
  let pushes = 0, finish!: () => void;
  const f = await gateFixture(mainworksRepository, async () => { pushes++; await new Promise<void>(resolve => { finish = resolve; }); return 'v-slow'; });
  await f.gate();
  const commit = await f.merge(); await f.gate();
  await f.deploy(commit);
  const step = () => Promise.race([batchGateStep(f.cycle()), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the step waited on the tag push')), 2_000).unref())]);
  const first = await step();
  assert.equal(pushes, 1, 'the push started');
  await step();
  assert.equal(pushes, 1, 'a push still running is not started again');
  finish();
  await first!.tag;
  assert.equal(readGateRecord(gateRecordPath(f.coordinator))!.releaseTagged, commit);
  assert.ok(f.lines.some(line => line.includes('Pushed v-slow')), f.lines.join('\n'));
  await step();
  assert.equal(pushes, 1, 'a tagged release is not pushed again');
});

// GY-3980: measuring disk use by kind (walking worktrees, trial runs, CLI releases and running
// `docker system df -v`, whose own timeout is 60 s) was awaited inside diskHeadroomStep in the
// close step, so a slow reading took the close step past its 60 s timeout and started again on the
// next cycle before the first settled. The reading now runs beside the cycle, one at a time.
test('unit:loop-step-bounded — a slow disk-use-by-kind reading runs beside the cycle: the close step settles, the reading is not started twice, and its result is recorded when it ends', async () => {
  const now = Date.parse('2030-04-02T12:00:00Z');
  let finish!: (kinds: { kind: string; bytes: number }[]) => void;
  let reads = 0, persisted = 0;
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [], now: new Date(now).toISOString() }),
    agents: () => [], credentials: async () => ({}), closeSession: () => {}, dispatch: async () => {},
    persist: async () => { persisted++; },
    diskVolumes: async () => [{ path: '/home', freeBytes: 100e9 }],
    diskUseByKind: () => { reads++; return new Promise(resolve => { finish = resolve; }); },
  };
  const state = emptyDaemonState(config), launcher = new Launcher(), lines: string[] = [];
  const cycle = () => Promise.race([runCycle(config, state, effects, () => now, launcher, line => lines.push(line)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the cycle waited on diskUseByKind')), 2_000).unref())]);
  await cycle();
  assert.equal(reads, 1, 'the disk-use reading started');
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  await cycle();
  assert.equal(reads, 1, 'a disk-use reading still running is not started again');
  const beforeFinish = persisted;
  finish([{ kind: 'worktrees', bytes: 4e9 }, { kind: 'build cache', bytes: 9e9 }]);
  await launcher.idle();
  assert.equal(state.diskUse?.freeBytes, 100e9);
  assert.deepEqual(state.diskUse?.top, [{ kind: 'build cache', bytes: 9e9 }, { kind: 'worktrees', bytes: 4e9 }]);
  assert.ok(persisted > beforeFinish, 'the settled disk-use reading is persisted');
  await cycle();
  assert.equal(reads, 1, 'a fresh disk-use reading is not started again within the hour');
});

// GY-4128: the hourly job-leftovers reclaim (trial tree removal, Docker container/network/image
// cleanup and `docker buildx prune`, each with a 60 s timeout) and the hourly CLI release sweep
// (`git worktree remove --force` with a 300 s timeout per old release) were awaited directly inside
// the close step, so a slow cleanup took the close step past its 60 s timeout. Both now run beside
// the cycle, one at a time.
test('unit:loop-step-bounded — slow hourly job-leftovers reclaim and CLI release sweep run beside the cycle: the close step settles, neither starts twice, and both outcomes are recorded when they end', async () => {
  const now = Date.parse('2030-04-02T12:00:00Z');
  let finishLeftovers!: (removed: string[]) => void;
  let finishReleases!: (result: { removed: string[]; bytes: number; left: string[] }) => void;
  let leftoverRuns = 0, releaseRuns = 0;
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [], now: new Date(now).toISOString() }),
    agents: () => [], credentials: async () => ({}), closeSession: () => {}, dispatch: async () => {}, persist: async () => {},
    reclaimJobLeftovers: () => { leftoverRuns++; return new Promise(resolve => { finishLeftovers = resolve; }); },
    sweepCliReleases: () => { releaseRuns++; return new Promise(resolve => { finishReleases = resolve; }); },
  };
  const state = emptyDaemonState(config), launcher = new Launcher(), lines: string[] = [];
  const cycle = () => Promise.race([runCycle(config, state, effects, () => now, launcher, line => lines.push(line)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the cycle waited on hourly close-step cleanup')), 2_000).unref())]);
  await cycle();
  assert.equal(leftoverRuns, 1, 'the job-leftovers reclaim started');
  assert.equal(releaseRuns, 1, 'the CLI release sweep started');
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  await cycle();
  assert.equal(leftoverRuns, 1, 'a job-leftovers reclaim still running is not started again');
  assert.equal(releaseRuns, 1, 'a CLI release sweep still running is not started again');
  finishLeftovers(['container mainworks-trial-1', 'network graphyard-preview-trial-1']);
  finishReleases({ removed: ['/install/cli-releases/old'], bytes: 50_000_000, left: [] });
  await launcher.idle();
  assert.equal(state.leftovers.counts.reclaimed, 1);
  assert.equal(state.leftovers.counts.networks, 1);
  assert.equal(state.leftovers.counts.cliReleases, 1);
  assert.equal(state.leftovers.counts.cliReleaseBytes, 50_000_000);
  const next = await cycle();
  assert.ok(next.actions.some(action => action.kind === 'reclaim' && action.detail.includes('container mainworks-trial-1')), 'the settled job-leftovers reclaim is reported with the next cycle');
  assert.ok(next.actions.some(action => action.kind === 'reclaim' && action.detail.includes('/install/cli-releases/old')), 'the settled CLI release sweep is reported with the next cycle');
});

// GY-4347: low-disk headroom reclaim (`reclaimDisk` -> `reclaimMainworksLeftovers`, which runs
// Docker container/network/image cleanup, `buildx prune`, and waits on the host image lock) was
// awaited unbounded inside diskHeadroomStep in the close step, so a slow reclaim took the close
// step past its 60 s timeout. It now waits out its short bound and finishes beside the cycle,
// one at a time, recording its outcome and clearing the shortage when it ends.
test('unit:loop-step-bounded — a slow disk headroom reclaim runs beside the cycle: the close step settles, the reclaim is not started twice, and its outcome clears the shortage when it ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.parse('2030-04-02T12:00:00Z');
  let freeBytes = 12e9, reclaims = 0, persisted = 0;
  let finish!: (removed: string[]) => void;
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [], now: new Date(now).toISOString() }),
    agents: () => [], credentials: async () => ({}), closeSession: () => {}, dispatch: async () => {},
    persist: async () => { persisted++; },
    diskVolumes: async () => [{ path: '/home', freeBytes }],
    reclaimDisk: () => { reclaims++; return new Promise<string[]>(resolve => { finish = resolve; }); },
  };
  const state = emptyDaemonState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = runCycle(config, state, effects, () => now, launcher, line => lines.push(line)).finally(() => { firstDone = true; });
  await settle();
  assert.equal(reclaims, 1, 'the disk reclaim started');
  assert.equal(firstDone, false, 'the cycle gives a fast reclaim its bounded wait first');
  t.mock.timers.tick(reclaimWaitMs);
  await settle();
  assert.ok(firstDone, 'the cycle settled once the reclaim wait expired, long before the 60 s step timeout');
  await first;
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  assert.ok(state.diskHeadroom, 'the shortage still holds launches while the reclaim runs');

  // A second cycle while the reclaim is still running settles immediately and does not start another.
  let secondDone = false;
  const second = runCycle(config, state, effects, () => now + 30_000, launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while reclaim is already running settles without waiting');
  await second;
  assert.equal(reclaims, 1, 'a disk reclaim still running is not started again');

  // When the background reclaim finishes and frees room above the floor, its outcome is recorded and the shortage clears.
  const beforeFinish = persisted;
  freeBytes = 45e9;
  finish(['image mainworks-trial:old', 'container mainworks-trial-1']);
  await settle();
  assert.equal(state.leftovers.counts.reclaimed, 2);
  assert.equal(state.diskUse?.reclaimed?.bytes, 33e9);
  assert.equal(state.diskHeadroom, null, 'the shortage clears once the settled reclaim restores the floor');
  assert.equal(state.actions[diskHeadroomKey]?.state, 'done');
  assert.ok(Object.values(state.actions).some(action => action.kind === 'reclaim' && action.detail.includes('image mainworks-trial:old')), 'the settled reclaim is recorded');
  assert.ok(persisted > beforeFinish, 'the settled reclaim outcome is persisted');

  await runCycle(config, state, effects, () => now + 60_000, launcher, line => lines.push(line));
  assert.equal(reclaims, 1, 'no further reclaim starts once free space is back above the floor');

  // A background reclaim that fails logs its error and releases the guard so a later cycle retries.
  let fail!: (error: Error) => void;
  freeBytes = 10e9;
  effects.reclaimDisk = () => { reclaims++; return new Promise<string[]>((_, reject) => { fail = reject; }); };
  const third = runCycle(config, state, effects, () => now + 90_000, launcher, line => lines.push(line));
  await settle();
  t.mock.timers.tick(reclaimWaitMs);
  await third;
  assert.equal(reclaims, 2);
  fail(new Error('docker daemon busy'));
  await settle();
  assert.ok(lines.some(line => line.includes('the disk headroom reclaim failed: docker daemon busy')), lines.join('\n'));
  effects.reclaimDisk = async () => { reclaims++; freeBytes = 50e9; return ['image mainworks-trial:retry']; };
  await runCycle(config, state, effects, () => now + 120_000, launcher, line => lines.push(line));
  assert.equal(reclaims, 3, 'a failed background reclaim releases the guard for the next cycle');
  assert.equal(state.diskHeadroom, null);
});
