import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyDaemonState } from '../src/daemon/state.js';
import { mergeWriterIdle, mergeWriterInFlight, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { TrialRunHandle } from '../src/merge-writer/trial-run.js';
import type { MergePorts, MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { DaemonState } from '../src/daemon/state.js';
import { CycleWorld, TrialRun, cycleConfig, iso, sha } from './helpers/merge-writer-cycle.js';
import { until } from './helpers/until.js';

// GY-3182: with `parallel` slots, a head that becomes due while another head's trial runs starts
// its own trial on the next cycle — it never waits for the running flight to settle — and no more
// than `parallel` trials ever run at once. Trials started in different cycles are each adopted by
// the loop that follows a restart.

const start = Date.parse('2030-09-01T00:00:00Z');
const config = cycleConfig();
const pass: MergeTrialRun = { build: 'pass', tests: { passed: 3, failed: [], files: 3 }, durationMs: 1000, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };

/** Main's chain, the ledger, and the detached runs; `submitted` items are the ones a worker has handed in so far. */
class World extends CycleWorld {
  runs = new Map<string, TrialRun>();
  launches: string[] = [];
  /** The most trials running at once across the whole test. */
  peak = 0;
  /** How long a merge takes, in ms: a loaded host starts a flight's trial this long after its cycle returned. */
  mergeMs = 0;
  constructor(submitted: number) { super(submitted, start); }
  private live() { return [...this.runs.values()].filter(run => !run.finished).length; }
  reads(adopt: boolean): MergeWriterReads {
    const world = this;
    const ports: MergePorts = { ...super.ports(), merge: async (head, tip) => { await new Promise(resolve => setTimeout(resolve, world.mergeMs)); return { mergeSha: sha(`merge:${head}:${tip}`), files: ['src/item.ts'] }; } };
    const handle = (run: TrialRun): TrialRunHandle => ({ directory: run.directory, mergeSha: run.spec.mergeSha, trial: () => run.watch(), detach: () => {}, cancel: () => { world.runs.delete(run.spec.key); } });
    return {
      ...ports,
      parallel: 3, cores: 8,
      launchTrialRun: spec => {
        const run = new TrialRun(spec, `/runs/${spec.key}-${spec.head.slice(0, 8)}`);
        world.runs.set(spec.key, run); world.launches.push(spec.key);
        world.peak = Math.max(world.peak, world.live());
        return handle(run);
      },
      ...(adopt ? { adoptTrialRun: async (ref: { key: string; head: string; mergeSha: string; directory: string }) => {
        const run = world.runs.get(ref.key);
        return run && run.spec.mergeSha === ref.mergeSha && run.directory === ref.directory ? handle(run) : null;
      } } : {}),
      stopTrialRun: ref => { for (const run of world.runs.values()) if (run.directory === ref.directory) world.runs.delete(run.spec.key); },
    };
  }
  /** A run reaches its verdict and leaves the set of running trials. */
  finish(key: string) { const run = this.runs.get(key)!; run.finish(pass); run.finished = true; }
}

/** One loop process over the world: its own state and reads; each call is one cycle. */
function loop(world: World, state: DaemonState, adopt: boolean, from: number) {
  let clock = from;
  const effects = { mergeWriter: world.reads(adopt), persist: async () => {}, rework: async () => {} };
  return async () => { clock += 60_000; await mergeWriterStep({ state, effects, now: () => clock, snapshot: { work: world.snapshot(), now: iso(clock) }, performed: [] } as unknown as Cycle); };
}
/**
 * Cycles until every head has landed, finishing each trial once it runs. GY-3615: a cycle is followed
 * until its flight has launched its trial or settled, never for a fixed time — a trial that started
 * later than the old 200 ms bound on a loaded host was never finished, and its flight never settled.
 */
async function land(world: World, state: DaemonState, cycle: () => Promise<void>) {
  const running = () => [...world.runs.values()].filter(run => !run.finished);
  for (let round = 0; round < 6 && world.snapshot().some(item => item.stage !== 'done'); round++) {
    await cycle();
    await until(() => running().length > 0 || !mergeWriterInFlight(state), 'trial launches or flight settles', 5_000, 5);
    for (const run of running()) world.finish(run.spec.key);
    await mergeWriterIdle(state);
  }
}

test('unit:tests/merge-writer-refills-slots.test.ts — with parallel 3 and one trial running, a head that becomes due starts its trial on the next cycle, the third fills the last slot, and a fourth waits for a slot: never more than 3 at once', { timeout: 60_000 }, async () => {
  const world = new World(1), state = emptyDaemonState(config), cycle = loop(world, state, false, start);
  await cycle();
  await until(() => world.launches.length === 1, 'first trial launches', 5_000, 5);
  assert.deepEqual(world.launches, ['GY-1'], 'the only due head starts its trial');

  // GY-2 is submitted while GY-1's trial runs: the next cycle starts its trial beside it.
  world.submitted = 2;
  await cycle();
  await until(() => world.launches.length === 2, 'second trial launches', 5_000, 5);
  assert.deepEqual(world.launches, ['GY-1', 'GY-2'], 'GY-2 started without waiting for GY-1 to settle');
  const positions = state.mergeWriter.inFlights ?? [];
  assert.deepEqual(positions.map(entry => entry.key), ['GY-1', 'GY-2'], 'master status shows both heads in flight');
  assert.notEqual(positions[0]!.startedAt, positions[1]!.startedAt, 'each started on its own cycle');

  // Three more are submitted: one fills the last slot, the other two wait.
  world.submitted = 5;
  await cycle();
  await until(() => world.launches.length === 3, 'third trial fills last slot', 5_000, 5);
  await cycle();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(world.launches, ['GY-1', 'GY-2', 'GY-3'], 'the third slot filled; nothing beyond it started');
  assert.equal(state.mergeWriter.inFlights?.length, 3);

  // GY-1 lands: the cycle that settles it starts nothing (the loop upgrades onto the merge), the next fills its slot.
  world.finish('GY-1');
  await until(() => world.snapshot()[0]!.stage === 'done', 'GY-1 lands', 5_000, 5);
  await cycle();
  await cycle();
  await until(() => world.launches.length === 4, 'fourth trial takes freed slot', 5_000, 5);
  assert.deepEqual(world.launches, ['GY-1', 'GY-2', 'GY-3', 'GY-4'], 'the freed slot went to the next due head while GY-2 and GY-3 ran on');
  assert.deepEqual(state.mergeWriter.inFlights?.map(entry => entry.key), ['GY-2', 'GY-3', 'GY-4']);
  assert.equal(world.peak, 3, 'never more than 3 trials ran at once');

  for (const key of ['GY-2', 'GY-3', 'GY-4']) world.finish(key);
  await mergeWriterIdle(state);
  await land(world, state, cycle);
  assert.ok(world.snapshot().every(item => item.stage === 'done'), 'every head landed');
  assert.equal(world.peak, 3);
  for (let n = 1; n <= 5; n++) assert.equal(world.recorded.get(n)!.filter(event => event.kind === 'trial').length, 1, `GY-${n} ran exactly one trial`);
});

test('unit:merge-writer-refills-slots-pinned — a head whose trial starts 400 ms after its cycle, as on a loaded host, is still finished and lands', { timeout: 30_000 }, async () => {
  const world = new World(1), state = emptyDaemonState(config);
  world.mergeMs = 400;
  await land(world, state, loop(world, state, false, start));
  assert.ok(world.snapshot().every(item => item.stage === 'done'), 'the head landed');
  assert.equal(world.recorded.get(1)!.filter(event => event.kind === 'trial').length, 1, 'on exactly one trial');
});

test('unit:tests/merge-writer-refills-slots.test.ts — a loop restart while two independently started trials run adopts both runs', { timeout: 60_000 }, async () => {
  const world = new World(1), first = emptyDaemonState(config), stepOne = loop(world, first, false, start);
  await stepOne();
  await until(() => world.launches.length === 1, 'first trial launches before restart', 5_000, 5);
  world.submitted = 2;
  await stepOne();
  await until(() => world.launches.length === 2, 'second trial launches before restart', 5_000, 5);
  assert.ok(first.mergeWriter.inFlights?.length === 2 && first.mergeWriter.inFlights.every(entry => entry.run), 'both heads carry their run on the persisted state');

  // The loop restarts: its watchers die, the runs live on, and the next loop reads only the persisted state.
  for (const run of world.runs.values()) run.die();
  const next = structuredClone(first), stepTwo = loop(world, next, true, start + 600_000);
  await stepTwo();
  assert.match(next.actions['merge-writer-trial-adoption']?.detail ?? '', /Adopted the merge trial\(s\) of GY-1, GY-2/, 'both runs were adopted');
  assert.deepEqual(next.mergeWriter.inFlights?.map(entry => entry.key), ['GY-1', 'GY-2']);

  world.finish('GY-1'); world.finish('GY-2');
  await mergeWriterIdle(next);
  await stepTwo();
  assert.deepEqual(world.launches, ['GY-1', 'GY-2'], 'no trial ran a second time');
  assert.ok(world.snapshot().every(item => item.stage === 'done'), 'both heads landed on their adopted trials');
  for (const action of Object.values(next.actions)) assert.ok(!/Settled an open intent/.test(action.detail ?? ''), 'no open intent was settled as refused');
});
