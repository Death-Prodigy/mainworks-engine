import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeWriterIdle, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { DaemonState } from '../src/daemon/state.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { TrialRunHandle } from '../src/merge-writer/trial-run.js';
import type { Work } from '../src/model.js';
import { CycleWorld, TrialRun, cycleConfig, iso, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { loopState } from './helpers/loop-fixture.js';
import { until } from './helpers/until.js';

// GY-4569: holding an item whose merge trial was adopted after a loop restart ends that trial
// within one cycle, frees the lane for the next head, and does not trial the held head again
// until it is released.

const start = Date.parse('2030-09-01T00:00:00Z');
const config = cycleConfig();
const pass: MergeTrialRun = {
  build: 'pass',
  tests: { passed: 3, failed: [], files: 3 },
  durationMs: 1000,
  logTail: '',
  files: ['tests/item.test.ts'],
  proofs: { 'unit:item-works': { executed: 1, failed: 0 } },
};

class RestartHoldWorld extends CycleWorld {
  runs = new Map<string, TrialRun>();
  launched: { run: TrialRun; cancelledReason?: string }[] = [];
  held = new Set<string>();
  reworks: Work[] = [];
  constructor(count: number) { super(count, start); }
  override snapshot(): Work[] {
    return super.snapshot().map(item => this.held.has(item.key)
      ? { ...item, hold: true, holdReason: 'owner paused it', heldBy: 'operator' }
      : item);
  }
  reads(options: { adopt?: boolean } = {}): MergeWriterReads {
    const world = this;
    // Intentionally matches the TrialRunHandle contract where cancel() stops the detached run
    // even if trial() itself does not register its own AbortSignal listener.
    const handle = (run: TrialRun): TrialRunHandle => {
      const record = world.launched.find(entry => entry.run === run)!;
      return {
        directory: run.directory,
        mergeSha: run.spec.mergeSha,
        trial: () => run.watch(),
        detach: () => {},
        cancel: reason => {
          record.cancelledReason = reason;
          run.stopped = true;
          world.runs.delete(run.spec.key);
        },
      };
    };
    return mergeWriterReadsFixture({
      ...this.ports(), parallel: 1, cores: 8, memory: async () => null,
      launchTrialRun: spec => {
        const index = world.launched.length + 1;
        const run = new TrialRun(spec, `/runs/${spec.key}-${index}`);
        world.runs.set(spec.key, run);
        world.launched.push({ run });
        return handle(run);
      },
      ...(options.adopt ? {
        adoptTrialRun: async (ref: { key: string; head: string; mergeSha: string; directory: string }) => {
          const run = world.runs.get(ref.key);
          return run && run.spec.head === ref.head && run.spec.mergeSha === ref.mergeSha && run.directory === ref.directory ? handle(run) : null;
        },
      } : {}),
      stopTrialRun: ref => {
        for (const entry of world.launched) {
          if (entry.run.directory === ref.directory) {
            entry.run.stopped = true;
            world.runs.delete(entry.run.spec.key);
          }
        }
      },
    });
  }
}

function makeLoop(world: RestartHoldWorld, state: DaemonState, adopt: boolean, clockRef: { now: number }) {
  const reads = world.reads({ adopt });
  const effects = {
    mergeWriter: reads,
    persist: async () => {},
    rework: async (work: Work) => { world.reworks.push(work); work.reworkRequested = true; },
  };
  return async () => {
    clockRef.now += 1000;
    await mergeWriterStep({
      state,
      effects,
      now: () => clockRef.now,
      snapshot: { work: world.snapshot(), now: iso(clockRef.now) },
      performed: [],
    } as unknown as Cycle);
  };
}

const inFlight = (state: DaemonState) =>
  (state.mergeWriter.inFlights ?? (state.mergeWriter.inFlight ? [state.mergeWriter.inFlight] : [])).map(entry => entry.key);

test('integration:hold-cancels-adopted-trial — holding an item whose trial was adopted after a loop restart ends that trial within one cycle, frees the lane for the next head, and does not trial the held head again until released', { timeout: 30_000 }, async () => {
  const world = new RestartHoldWorld(2);
  const clockRef = { now: start };

  // Loop 1: GY-1 starts its detached trial in the single lane; GY-2 waits.
  const first = loopState(config);
  const stepOne = makeLoop(world, first, false, clockRef);
  await stepOne();
  await until(() => world.runs.has('GY-1'), 'GY-1 detached trial launches', 5_000, 5);
  assert.deepEqual([...world.runs.keys()], ['GY-1'], 'one lane trials GY-1 while GY-2 waits');

  // Loop restarts: Loop 2 adopts GY-1's detached trial.
  for (const run of world.runs.values()) run.die();
  const next = structuredClone(first);
  clockRef.now += 60_000;
  const stepTwo = makeLoop(world, next, true, clockRef);
  await stepTwo();
  assert.match(next.actions['merge-writer-trial-adoption']?.detail ?? '', /Adopted the merge trial\(s\) of GY-1/);
  assert.deepEqual(inFlight(next), ['GY-1'], 'GY-1 is adopted and in flight');

  // Hold GY-1 while its adopted trial is running: one cycle must end the adopted trial.
  world.held.add('GY-1');
  await stepTwo();
  assert.equal(world.launched[0]!.run.stopped, true, 'the cycle that sees the hold ends the adopted trial run');
  assert.match(world.launched[0]!.cancelledReason ?? '', /GY-1 was held/, 'cancellation names the hold');
  assert.equal(world.runs.has('GY-1'), false, 'the adopted run is removed from live runs');

  // Settle and let GY-2 take the freed lane and deliver.
  await mergeWriterIdle(next);
  for (let cycle = 0; cycle < 6 && !world.runs.has('GY-2'); cycle++) {
    await stepTwo();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(!inFlight(next).includes('GY-1'), 'master status shows no trial in flight for held GY-1');
  assert.ok(world.runs.has('GY-2'), 'GY-2 takes the freed lane');
  world.runs.get('GY-2')!.finish(pass);
  await mergeWriterIdle(next);
  await stepTwo();

  assert.deepEqual(world.snapshot().map(item => item.stage), ['build', 'done'], 'GY-2 delivers while held GY-1 stays in build');
  assert.deepEqual(world.launched.map(entry => entry.run.spec.key), ['GY-1', 'GY-2'], 'held GY-1 is not trialled again');
  assert.equal(next.mergeWriter.reworks.length, 0, 'holding an adopted trial requests no rework');
  assert.equal(world.reworks.length, 0);

  // Release GY-1: it is queued and trialled again.
  world.held.delete('GY-1');
  for (let cycle = 0; cycle < 4 && !world.runs.has('GY-1'); cycle++) {
    await stepTwo();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(world.runs.has('GY-1'), 'released GY-1 is queued and trialled again');
});
