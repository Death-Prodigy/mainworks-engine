import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeWriterIdle, mergeWriterStep, mergeWriterSummary, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { DaemonState } from '../src/daemon/state.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { TrialRunHandle } from '../src/merge-writer/trial-run.js';
import type { Work } from '../src/model.js';
import { mergeStallMs } from '../src/model/merge-ledger.js';
import { CycleWorld, TrialRun, cycleConfig, iso, sha } from './helpers/merge-writer-cycle.js';
import { loopState } from './helpers/loop-fixture.js';
import { until } from './helpers/until.js';

// GY-4569: a merge trial whose step is flagged stalled while its build machine reports no running
// work for it is cancelled within one cycle as a host fault naming the machine, is not sent for
// rework, and is trialled again on the current base.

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

type StubHost = DaemonState['hosts'][number];
const stubHost = (overrides: Partial<StubHost> = {}): StubHost => ({
  host: 'gy-compute@omarchypc-compute:2222',
  away: false,
  cores: 32,
  celsius: 52,
  steal: 0,
  runs: 1,
  busy: 2,
  ...overrides,
});

class IdleHostWorld extends CycleWorld {
  launched: { run: TrialRun; onStep?: (step: string) => void; signal?: AbortSignal; cancelledReason?: string }[] = [];
  runs = new Map<string, TrialRun>();
  reworks: Work[] = [];
  constructor(count: number) { super(count, start); }
  reads(options: { adopt?: boolean } = {}): MergeWriterReads {
    const world = this;
    const handle = (run: TrialRun): TrialRunHandle => {
      const record = world.launched.find(entry => entry.run === run)!;
      return {
        directory: run.directory,
        mergeSha: run.spec.mergeSha,
        trial: (onStep, _onTiming, signal) => {
          record.onStep = onStep;
          record.signal = signal;
          return run.watch();
        },
        detach: () => {},
        cancel: reason => {
          record.cancelledReason = reason;
          run.stopped = true;
          world.runs.delete(run.spec.key);
        },
      };
    };
    return {
      ...this.ports(),
      parallel: 1,
      cores: 8,
      memory: async () => null,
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
    };
  }
}

function makeLoop(world: IdleHostWorld, state: DaemonState, adopt: boolean, getClock: () => number) {
  const reads = world.reads({ adopt });
  const effects = {
    mergeWriter: reads,
    persist: async () => {},
    rework: async (work: Work) => { world.reworks.push(work); work.reworkRequested = true; },
  };
  return async () => {
    const now = getClock();
    await mergeWriterStep({
      state,
      effects,
      now: () => now,
      snapshot: { work: world.snapshot(), now: iso(now) },
      performed: [],
    } as unknown as Cycle);
  };
}

test('integration:stalled-idle-host-trial-requeued — a stalled trial whose build machine reports no running work is cancelled within one cycle as a host fault naming the machine, not reworked, and trialled again on the current base', { timeout: 30_000 }, async () => {
  const world = new IdleHostWorld(1);
  const state = loopState(config);
  state.hosts = [stubHost({ runs: 1 })];
  let clock = start;
  const step = makeLoop(world, state, false, () => clock);

  await step();
  await until(() => world.launched.length === 1 && !!world.launched[0]!.onStep, 'GY-1 trial starts', 5_000, 5);
  const firstRun = world.launched[0]!;
  firstRun.onStep!('tests: e2e on omarchypc-compute');
  assert.equal(state.mergeWriter.inFlight?.step, 'tests: e2e on omarchypc-compute');

  // Not stalled yet (under mergeStallMs): even if the host reports runs: 0, do not cancel.
  clock += mergeStallMs - 60_000;
  state.hosts = [stubHost({ runs: 0 })];
  await step();
  assert.equal(firstRun.run.stopped, false, 'a trial below mergeStallMs is not cancelled');
  assert.equal(firstRun.signal?.aborted, false, 'signal is not aborted before the step is stalled');

  // Past mergeStallMs, but the build machine reports running work (runs: 1): do not cancel.
  clock += 120_000;
  assert.equal(mergeWriterSummary(state.mergeWriter, clock).inFlight?.stalled, true, 'the step is now flagged stalled');
  state.hosts = [stubHost({ runs: 1 })];
  await step();
  assert.equal(firstRun.run.stopped, false, 'a stalled trial whose host still reports running work is not cancelled');

  // Past mergeStallMs, but the build machine is away (unreachable, runs: null): do not cancel as idle.
  state.hosts = [stubHost({ away: true, runs: null })];
  await step();
  assert.equal(firstRun.run.stopped, false, 'a stalled trial on an unreachable host did not report idle');

  // Past mergeStallMs and the build machine reports no running work (runs: 0): cancel within one cycle.
  state.hosts = [stubHost({ away: false, runs: 0, cores: 32, busy: 2 })];
  await step();
  assert.ok(firstRun.signal?.aborted, 'the cycle that sees stalled + idle host aborts the trial');
  assert.equal(firstRun.run.stopped, true, 'the detached trial run is stopped within that cycle');
  assert.match(firstRun.cancelledReason ?? '', /omarchypc-compute/, 'cancellation reason names the machine');

  await mergeWriterIdle(state);
  // Main advances before the retrial: GY-1 must be trialled again on the NEW current base.
  const movedBase = sha('base:moved');
  world.main.unshift(movedBase);
  clock += 1000;
  await step();

  // Verify recorded as a host fault naming omarchypc-compute and not sent for rework or counted as a timeout.
  const trialEvents = (world.recorded.get(1) ?? []).filter(event => event.kind === 'trial');
  assert.equal(trialEvents.length, 1, 'the cancelled trial recorded its no-verdict event');
  assert.equal(trialEvents[0]!.kind === 'trial' ? trialEvents[0]!.outcome : null, 'host-failure', 'recorded as a host fault');
  assert.match(trialEvents[0]!.kind === 'trial' && 'reason' in trialEvents[0]! ? trialEvents[0]!.reason : '', /omarchypc-compute/, 'ledger trial event names the machine');
  const head = world.snapshot()[0]!.candidate!.sha.toLowerCase();
  const actionDetail = state.actions[`merge-writer:GY-1:${head}`]?.detail ?? '';
  assert.match(actionDetail, /trial-host fault/i, 'merge-writer action records a host fault');
  assert.match(actionDetail, /omarchypc-compute/, 'merge-writer action names the machine');
  assert.equal(state.mergeWriter.reworks.length, 0, 'the head is not queued for rework');
  assert.equal(world.reworks.length, 0, 'the head is not sent for rework');
  assert.equal(state.mergeWriter.timeouts?.length ?? 0, 0, 'not charged as a trial timeout');

  for (let i = 0; i < 4 && world.launched.length < 2; i++) {
    await new Promise(resolve => setImmediate(resolve));
    if (world.launched.length < 2) { clock += 1000; await step(); }
  }
  assert.equal(world.launched.length, 2, 'GY-1 is trialled again');
  const secondRun = world.launched[1]!;
  assert.equal(secondRun.run.spec.baseTip, movedBase, 'the retrial runs on the current base tip');
  secondRun.run.finish(pass);
  await mergeWriterIdle(state);
  clock += 1000;
  await step();
  assert.equal(world.snapshot()[0]!.stage, 'done', 'GY-1 lands on its retrial');
});

test('integration:stalled-idle-host-trial-requeued — an adopted trial after a loop restart that is stalled on an idle build machine is also cancelled and re-queued', { timeout: 30_000 }, async () => {
  const world = new IdleHostWorld(1);
  const first = loopState(config);
  first.hosts = [stubHost({ runs: 1 })];
  let clock = start;
  const stepOne = makeLoop(world, first, false, () => clock);

  await stepOne();
  await until(() => world.launched.length === 1 && !!world.launched[0]!.onStep, 'GY-1 trial launches before restart', 5_000, 5);
  world.launched[0]!.onStep!('tests: e2e on omarchypc-compute');

  // Loop restarts; the new loop adopts GY-1's running trial.
  for (const run of world.runs.values()) run.die();
  const next = structuredClone(first);
  clock += mergeStallMs + 60_000;
  next.hosts = [stubHost({ runs: 1 })];
  const stepTwo = makeLoop(world, next, true, () => clock);
  await stepTwo();
  await until(() => !!world.launched[0]!.signal, 'adopted trial is watched by the restarted loop', 5_000, 5);

  // Now the build machine reports no running work while the adopted step is stalled.
  next.hosts = [stubHost({ away: false, runs: 0, cores: 32, busy: 2 })];
  clock += 1000;
  await stepTwo();
  assert.equal(world.launched[0]!.run.stopped, true, 'the adopted stalled trial on an idle host is stopped within one cycle');
  assert.match(world.launched[0]!.cancelledReason ?? '', /omarchypc-compute/, 'cancellation names the build machine');

  await mergeWriterIdle(next);
  for (let i = 0; i < 4 && world.launched.length < 2; i++) {
    clock += 1000;
    await stepTwo();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(world.launched.length, 2, 'the adopted stalled trial is re-queued and trialled again');
  assert.equal(world.reworks.length, 0, 'no rework is requested');
});
