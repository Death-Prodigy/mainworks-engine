import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { gateLimitMs } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { heavyTrial } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { declarationSlot, heldSlots } from '../src/master/verification-slots.js';
import { until } from './helpers/until.js';
import { gateWorld } from './helpers/gate-world.js';

// GY-3606: a gate timed out while its failed check was being rerun, and the rerun's heavy-job slot
// was still held an hour later. A gate run that records timeout leaves no holder and no running test.

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const passing = { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: [], e2e: [] } as unknown as MergeTrialRun;
const failing = { ...passing, build: 'fail' } as unknown as MergeTrialRun;

const holders = (directory: string) => heldSlots(directory).filter(entry => entry.slot < declarationSlot).map(entry => entry.owner?.label);

/** One test process per check run, live until its signal or its run's cancel stops it. */
type Check = { call: number; commit: string; signal?: AbortSignal; stopped: boolean };

/**
 * A gate over main's one new merge with one host heavy-job slot. Its checks on main's tip run
 * detached, each after a trial image build (`image`); its probes on the verified commit trial in
 * process under their own hold, as the merge writer's do. `verdict` answers each check, or hangs.
 */
async function world(t: TestContext, label: string, options: { image?: (call: number) => Promise<void>; verdict: (check: Check) => Promise<MergeTrialRun> | null }) {
  const yard = await gateWorld(label, { start: Date.parse('2030-05-01T00:00:00Z'), slots: { t, limit: 1 } });
  let images = 0;
  const checks: Check[] = [];
  const check = (commit: string) => {
    const entry: Check = { call: checks.length + 1, commit, stopped: false };
    checks.push(entry);
    return entry;
  };
  const answer = (entry: Check, signal?: AbortSignal) => {
    entry.signal = signal;
    const verdict = options.verdict(entry);
    if (verdict) return verdict.finally(() => { entry.stopped = true; });
    return new Promise<MergeTrialRun>((_, reject) => {
      const stop = () => { entry.stopped = true; reject(signal?.reason ?? new Error('cancelled')); };
      if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    });
  };
  const reads = yard.reads({
    merge: async () => { throw new Error('the gate merges nothing'); },
    trial: (commit, _files, item, _base, step, _timing, _heads, _share, signal) => heavyTrial(item.key, step, signal, () => answer(check(commit), signal)),
    ensureTrialImage: () => options.image?.(++images) ?? Promise.resolve(),
    launchTrialRun: request => {
      const entry = check(request.mergeSha);
      return { directory: join(yard.base, 'runs', String(entry.call)), mergeSha: request.mergeSha, trial: (_step, _timing, signal) => answer(entry, signal),
        detach: () => {}, cancel: () => { entry.stopped = true; } };
    },
    adoptTrialRun: async () => null,
    gate: { root: yard.coordinator, repository: yard.repository, slots: join(yard.base, 'trial-slots') },
  });
  return { ...yard, cycle: yard.cycle(reads), checks, images: () => images };
}

const failingTest = { ...passing, tests: { passed: 0, failed: ['f1.ts'], files: 1 } } as unknown as MergeTrialRun;
const running = (checks: Check[]) => checks.filter(entry => !entry.stopped).map(entry => entry.call);

test('integration:gate-rerun-releases-slot — a gate that times out while rerunning or probing a failed check leaves no heavy-job holder and no running test of that run, and the next run starts at once', { timeout: 60_000 }, async t => {
  // The build fails, and its rerun runs past the gate's bound; the retry on main passes.
  {
    const yard = await world(t, 'gate-rerun-slot', { verdict: entry => entry.call === 1 ? Promise.resolve(failing) : entry.call === 2 ? null : Promise.resolve(passing) });
    const flight = (await batchGateStep(yard.cycle))!.gate!;
    await until(() => yard.checks.length === 2, 'the gate reruns its failed build', 15_000);
    assert.deepEqual(holders(yard.slots), ['test merge batch-gate'], 'the rerun holds the slot');
    yard.advance(gateLimitMs + 1);
    await until(() => yard.checks.length === 3, 'the next gate run starts its check without waiting on the timed-out rerun', 15_000);
    await flight;
    assert.equal(yard.record().verified, yard.tip, 'the retry verified main');
    assert.deepEqual(running(yard.checks), [], 'the timed-out rerun\'s tests were stopped');
    assert.deepEqual(holders(yard.slots), [], 'no heavy-job holder is left behind');
  }

  // A test fails twice, and its probe on the verified commit runs past the gate's bound.
  {
    const yard = await world(t, 'gate-probe-slot', { verdict: entry => entry.commit === yard.verified ? null : Promise.resolve(entry.call <= 2 ? failingTest : passing) });
    const flight = (await batchGateStep(yard.cycle))!.gate!;
    await until(() => yard.checks.some(entry => entry.commit === yard.verified), 'the gate probes the failed test on the verified commit', 15_000);
    assert.deepEqual(holders(yard.slots), ['test merge batch-gate'], 'the probe holds a slot');
    yard.advance(gateLimitMs + 1);
    await until(() => yard.checks.length === 4, 'the next gate run starts its check without waiting on the timed-out probe', 15_000);
    await flight;
    assert.equal(yard.record().verified, yard.tip, 'the retry verified main');
    assert.deepEqual(running(yard.checks), [], 'the timed-out probe\'s tests were stopped');
    assert.deepEqual(holders(yard.slots), [], 'no heavy-job holder is left behind');
  }

  // The build fails, and the gate times out while its rerun's trial image is still building: once
  // the build settles, the timed-out rerun starts no tests and writes nothing onto the record.
  {
    let finishImage!: () => void;
    const hung = new Promise<void>(resolve => { finishImage = resolve; });
    const yard = await world(t, 'gate-rerun-image', { image: call => call === 2 ? hung : Promise.resolve(), verdict: entry => Promise.resolve(entry.call === 1 ? failing : passing) });
    const flight = (await batchGateStep(yard.cycle))!.gate!;
    await until(() => yard.images() === 2, 'the gate\'s rerun builds the trial image', 15_000);
    assert.deepEqual(holders(yard.slots), ['test merge batch-gate'], 'the rerun holds the slot');
    yard.advance(gateLimitMs + 1);
    await until(() => yard.checks.length === 2, 'the next gate run starts its check without waiting on the timed-out rerun', 15_000);
    await flight;
    assert.equal(yard.record().verified, yard.tip, 'the retry verified main');
    finishImage();
    await sleep(300);
    assert.equal(yard.checks.length, 2, 'the timed-out rerun launched no tests once its image was built');
    assert.equal(yard.record().inFlight, null, 'the settled record carries no run of the timed-out rerun');
    assert.deepEqual(running(yard.checks), []);
    assert.deepEqual(holders(yard.slots), [], 'no heavy-job holder is left behind');
  }
});
