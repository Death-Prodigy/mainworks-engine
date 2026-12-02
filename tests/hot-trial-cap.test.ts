import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyDaemonState } from '../src/daemon/state.js';
import { mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { trialHalfCelsius } from '../src/daemon/cpu-pressure.js';
import type { TrialRunHandle } from '../src/merge-writer/trial-run.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { DaemonState } from '../src/daemon/state.js';
import { CycleWorld, TrialRun, cycleConfig, iso, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { until } from './helpers/until.js';

// GY-3401: on vishrog (24 cores, 99C) the GY-3373 guard stopped new launches but trials and
// sessions already running kept the host at its limit. Now, while the CPU temperature the guard
// reads sits at the trial halving limit (GY-3416: 5C under the 85C heat limit), trials already
// running finish, the merge writer starts no trial beyond half its cap, and the full cap returns
// once the reading drops below it. Driven through the merge writer's own step over detached trial
// runs (the fixture of merge-writer-refills-slots).

const proof = 'integration:hot-trial-cap';

const start = Date.parse('2030-09-01T00:00:00Z');
const config = cycleConfig();
const pass: MergeTrialRun = { build: 'pass', tests: { passed: 3, failed: [], files: 3 }, durationMs: 1000, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };

/** Main's chain, the ledger, and the detached runs; `submitted` items are the ones a worker has handed in so far. */
class World extends CycleWorld {
  runs = new Map<string, TrialRun>();
  launches: string[] = [];
  /** The most trials running at once across the whole test. */
  peak = 0;
  /** GY-3401: whether the CPU reads hot, and the most trials running at once after a start while it did. */
  hot = false;
  hotPeak = 0;
  constructor(submitted: number) { super(submitted, start); }
  live() { return [...this.runs.values()].filter(run => !run.finished).length; }
  reads(adopt: boolean): MergeWriterReads {
    const world = this;
    const handle = (run: TrialRun): TrialRunHandle => ({ directory: run.directory, mergeSha: run.spec.mergeSha, trial: () => run.watch(), detach: () => {}, cancel: () => { world.runs.delete(run.spec.key); } });
    return mergeWriterReadsFixture({
      ...this.ports(),
      parallel: 4, cores: 24,
      launchTrialRun: spec => {
        const run = new TrialRun(spec, `/runs/${spec.key}-${spec.head.slice(0, 8)}`);
        world.runs.set(spec.key, run); world.launches.push(spec.key);
        world.peak = Math.max(world.peak, world.live());
        if (world.hot) world.hotPeak = Math.max(world.hotPeak, world.live());
        return handle(run);
      },
      ...(adopt ? { adoptTrialRun: async (ref: { key: string; head: string; mergeSha: string; directory: string }) => {
        const run = world.runs.get(ref.key);
        return run && run.spec.mergeSha === ref.mergeSha && run.directory === ref.directory ? handle(run) : null;
      } } : {}),
      stopTrialRun: ref => { for (const run of world.runs.values()) if (run.directory === ref.directory) world.runs.delete(run.spec.key); },
    });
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


/** The CPU reading the loop's close step leaves on the state before the merge writer runs. */
function reading(state: DaemonState, world: World, celsius: number) {
  world.hot = celsius >= trialHalfCelsius;
  state.cpuPressure = { at: iso(start), avg60: 20, steal: null, stat: null, celsius, samples: [], testBudget: null, trialCap: state.cpuPressure?.trialCap ?? null };
}

test(`${proof} — at the halving limit running trials finish, no trial starts beyond half the cap of 4, and the full cap returns once it cools`, { timeout: 60_000 }, async () => {
  const world = new World(0), state = emptyDaemonState(config), cycle = loop(world, state, false, start);
  reading(state, world, trialHalfCelsius - 1);
  // One head comes due a cycle, so each trial is its own flight and settles on its own.
  for (let n = 1; n <= 3; n++) { world.submitted = n; await cycle(); await until(() => world.launches.length === n, `GY-${n} trial launches`, 5_000, 5); }
  assert.deepEqual(world.launches, ['GY-1', 'GY-2', 'GY-3'], 'cool: three due heads start under the cap of 4');
  assert.deepEqual(state.cpuPressure?.trialCap, { now: 4, full: 4 });

  // The sensor reaches the halving limit (GY-3416: 5C under the 85C heat limit) and three more heads are due.
  reading(state, world, trialHalfCelsius);
  world.submitted = 6;
  await cycle();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(state.cpuPressure?.trialCap, { now: 2, full: 4 }, 'hot: the cap is halved, and the state carries both numbers');
  assert.deepEqual(world.launches, ['GY-1', 'GY-2', 'GY-3'], 'three trials already run: none starts beyond half the cap');
  assert.equal(world.live(), 3, 'the trials already running are not stopped');

  // Two of them finish and land; one slot under the halved cap frees, and only one head starts.
  world.finish('GY-1'); world.finish('GY-2');
  await until(() => world.snapshot().filter(item => item.stage === 'done').length === 2, 'GY-1 and GY-2 finish and land', 5_000, 5);
  for (let round = 0; round < 3; round++) { await cycle(); await new Promise(resolve => setTimeout(resolve, 20)); }
  await until(() => world.launches.length === 4, 'GY-4 launches in the freed halved-cap slot', 5_000, 5);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(world.launches, ['GY-1', 'GY-2', 'GY-3', 'GY-4'], 'hot: one head fills the halved cap beside GY-3');
  assert.equal(world.hotPeak, 2, 'while hot, never more than 2 trials ran after a start');
  assert.ok(world.snapshot().slice(0, 2).every(item => item.stage === 'done'), 'the trials that ran on while hot finished and landed');

  // It cools below the halving limit: the full cap returns at the next cycle.
  reading(state, world, trialHalfCelsius - 1);
  await cycle();
  await until(() => world.launches.length === 6, 'GY-5 and GY-6 launch once cooled', 5_000, 5);
  assert.deepEqual(world.launches, ['GY-1', 'GY-2', 'GY-3', 'GY-4', 'GY-5', 'GY-6'], 'cool again: the two waiting heads start beside the two running');
  assert.equal(world.live(), 4);
  assert.deepEqual(state.cpuPressure?.trialCap, { now: 4, full: 4 }, 'the full cap is back');
  for (const key of ['GY-3', 'GY-4', 'GY-5', 'GY-6']) world.finish(key);
});
