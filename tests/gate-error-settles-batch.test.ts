import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readGateRecord } from '../src/batch-gate.js';
import { batchGateStep, noteBatchGateStopping } from '../src/daemon/cycle-batch-gate.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { TrialTimeoutError } from '../src/merge-writer/trial.js';
import { until } from './helpers/until.js';
import { gateWorld, passingTrial as passing } from './helpers/gate-world.js';

// GY-3567: a gate run that threw on a host fault left its batch standing, so every later cycle
// adopted the finished run's directory and replayed the same failure until a human edited the
// record. A thrown gate now settles its batch: the next cycle launches a fresh run on main's tip.

/**
 * A main with a verified base and one merge past it, and a gate whose checks run detached. Each
 * launch answers `verdict(launch number)`; a run directory once launched is adoptable, and an
 * adopted run answers what that run answered (a finished run replays its result).
 */
async function world(label: string, verdict: (launch: number) => Promise<MergeTrialRun>) {
  const yard = await gateWorld(label, { start: Date.parse('2030-06-01T00:00:00Z') });
  const runs = new Map<string, () => Promise<MergeTrialRun>>();
  const launched: string[] = [], adopted: string[] = [];
  const reads = yard.reads({
    trial: async () => { throw new Error('every gate check runs detached'); },
    launchTrialRun: request => {
      const directory = join(yard.base, 'runs', `run-${launched.length + 1}`);
      launched.push(directory);
      const answer = verdict(launched.length);
      answer.catch(() => undefined);
      runs.set(directory, () => answer);
      return { directory, mergeSha: request.mergeSha, trial: () => answer, detach: () => {}, cancel: () => {} };
    },
    adoptTrialRun: async ({ directory }) => {
      const run = runs.get(directory);
      if (!run) return null;
      adopted.push(directory);
      return { directory, mergeSha: '', trial: run, detach: () => {}, cancel: () => {} } as any;
    },
  });
  /** One loop (its own state, as after a restart) running one gate cycle. */
  const loop = () => { const cycle = yard.cycle(reads); return { state: cycle.state, cycle }; };
  return { file: yard.file, tip: yard.tip, launched, adopted, loop };
}

const gateOnce = async (cycle: Parameters<typeof batchGateStep>[0]) => { const flight = (await batchGateStep(cycle))!; await flight.gate; await flight.diagnostics; };

for (const [fault, error] of [['a trial-host fault', () => new Error('the trial container is gone')], ['a TrialTimeoutError', () => new TrialTimeoutError('tests', 1_000, '')]] as const) {
  test(`integration:gate-error-settles-batch — after ${fault}, the gate launches a fresh run on main's tip instead of adopting the finished run`, { timeout: 60_000 }, async () => {
    const yard = await world(`gate-error-${fault.length}`, async launch => { if (launch === 1) throw error(); return passing; });
    await gateOnce(yard.loop().cycle);
    const failed = readGateRecord(yard.file)!;
    // A trial timeout now uses the gate's timeout path, which retries within this cycle (GY-3882).
    assert.equal(failed.lastOutcome?.outcome, error() instanceof TrialTimeoutError ? 'verified' : 'error');
    assert.equal(failed.lastOutcome?.tip, yard.tip);
    assert.equal(failed.inFlight, null, 'the thrown gate settles its batch');
    await gateOnce(yard.loop().cycle);
    assert.deepEqual(yard.adopted, [], 'the finished run is not adopted');
    assert.equal(yard.launched.length, 2, 'a fresh run launches');
    const after = readGateRecord(yard.file)!;
    assert.equal(after.verified, yard.tip, 'the fresh run on main\'s tip verifies');
    assert.equal(after.lastOutcome?.outcome, 'verified');
  });
}

test('integration:gate-error-settles-batch — a live detached gate run is adopted after a loop restart, and a loop stop leaves the record as last checkpointed', { timeout: 60_000 }, async () => {
  let kill!: (error: Error) => void;
  const live = new Promise<MergeTrialRun>((_, reject) => { kill = reject; });
  const yard = await world('gate-error-restart', async launch => (launch === 1 ? live : passing));
  const first = yard.loop();
  const flight = (await batchGateStep(first.cycle))!.gate!;
  await until(() => readGateRecord(yard.file)!.inFlight?.run, 'the gate records its launched run', 10_000);
  const checkpointed = readGateRecord(yard.file)!;
  // The stop kills the gate's children, so its check throws; that is no outcome and no settlement.
  noteBatchGateStopping(first.state);
  kill(new Error('killed by the loop stopping'));
  await flight;
  assert.deepEqual(readGateRecord(yard.file), checkpointed, 'a loop stop leaves the record as last checkpointed');
  assert.equal(checkpointed.inFlight?.run?.directory, yard.launched[0]);

  // The next loop adopts the still-live run; once it answers, the gate verifies with no fresh launch.
  const rejoined = new Promise<MergeTrialRun>(resolve => setTimeout(() => resolve(passing), 50));
  // The run outlived the old loop: the adopted run answers its own verdict.
  yard.launched.length = 0;
  const directory = checkpointed.inFlight!.run!.directory;
  const { adopted } = yard;
  const second = yard.loop();
  (second.cycle.effects.mergeWriter as MergeWriterReads).adoptTrialRun = async request => {
    adopted.push(request.directory);
    return request.directory === directory ? { directory, mergeSha: '', trial: () => rejoined, detach: () => {}, cancel: () => {} } as any : null;
  };
  await gateOnce(second.cycle);
  assert.deepEqual(yard.adopted, [directory], 'the live run is adopted');
  assert.deepEqual(yard.launched, [], 'no fresh run launches beside it');
  assert.equal(readGateRecord(yard.file)!.verified, yard.tip);
});

test('e2e:gate-error-settles-batch — after a gate run fails on a host fault, a fresh gate run reaches a verdict once the fault is gone, with no edit to the record', { timeout: 60_000 }, async () => {
  let faulty = true;
  const yard = await world('gate-error-e2e', async () => { if (faulty) throw new Error('the trial host lost its disk'); return passing; });
  await gateOnce(yard.loop().cycle);
  assert.equal(readGateRecord(yard.file)!.lastOutcome?.outcome, 'error');
  // The fault persists for a cycle: each cycle is a fresh run that fails on its own, never a replay.
  await gateOnce(yard.loop().cycle);
  assert.equal(yard.launched.length, 2);
  faulty = false;
  await gateOnce(yard.loop().cycle);
  assert.deepEqual(yard.adopted, [], 'no finished run is replayed');
  assert.equal(yard.launched.length, 3);
  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.verified, record.lastOutcome?.outcome, record.inFlight], [yard.tip, 'verified', null]);
});
