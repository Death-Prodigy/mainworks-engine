import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { emptyDaemonState, writeDaemonState, readDaemonState } from '../src/daemon/state.js';
import { mergeWriterIdle, mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { maxMergeWriterParallel } from '../src/master/merge-writer-settings.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { CycleWorld, cycleConfig, iso, mergeWriterReadsFixture, sha, submittedWork } from './helpers/merge-writer-cycle.js';
import { until } from './helpers/until.js';

// GY-3672: with every trial slot taken by a batch of compatible heads (GY-3625), the merge writer holds
// more in-flight heads than the parallel limit; its state must still save on every cycle, one entry per head.

const start = Date.parse('2030-09-01T00:00:00Z');
const pass: MergeTrialRun = { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };

test('integration:merge-writer-batched-inflights-save — parallel limit full of batched trials: the state saves every cycle with one in-flight entry per head, and every head merges', { timeout: 60_000 }, async () => {
  const directory = await temporaryDirectory('batched-inflights-save');
  const config = cycleConfig({ credentialFile: join(directory, 'coordinator.token') });
  const count = maxMergeWriterParallel * 4, world = new CycleWorld(count, start);
  const held: (() => void)[] = [];
  const snapshot = () => submittedWork(count, world.ledgerEvents, start, world.main[0]!, n => [`item-${n}.txt`]);
  const reads = mergeWriterReadsFixture({
    ...world.ports(), parallel: maxMergeWriterParallel, cores: 64, memory: async () => null,
    merge: async (head, tip) => ({ mergeSha: sha(`merge:${head}:${tip}`), files: ['item.txt'] }),
    // Every batch's trial waits until released, so all slots are full at once.
    trial: () => new Promise(resolve => held.push(() => resolve(pass))),
  });
  const state = emptyDaemonState(config), saves: Promise<void>[] = [], failures: unknown[] = [];
  const persist = () => { const saved = writeDaemonState(config, state).catch(error => { failures.push(error); throw error; }); saves.push(saved.catch(() => {})); return saved; };
  let clock = start;
  const cycle = async () => { clock += 60_000; await mergeWriterStep({ state, effects: { mergeWriter: reads, persist, rework: async () => {} }, now: () => clock, snapshot: { work: snapshot(), now: iso(clock) }, performed: [] } as unknown as Cycle); await persist(); };

  await cycle();
  await until(() => held.length >= maxMergeWriterParallel, 'every trial slot runs one batch', 5_000, 5);
  assert.equal(held.length, maxMergeWriterParallel, 'every trial slot runs one batch');
  const inFlights = state.mergeWriter.inFlights ?? [];
  assert.ok(inFlights.length > maxMergeWriterParallel, `${inFlights.length} heads in flight`);
  assert.deepEqual(inFlights.map(entry => entry.key), Array.from({ length: count }, (_, index) => `GY-${index + 1}`), 'each head keeps its own in-flight entry');
  await cycle();
  await Promise.all(saves);
  assert.deepEqual(failures.map(String), [], 'no save failed');
  assert.equal((await readDaemonState(process.cwd(), config)).mergeWriter.inFlights?.length, count, 'the saved state carries every head in flight');

  for (let round = 0; round < 6 && snapshot().some(item => item.stage !== 'done'); round++) {
    for (const release of held.splice(0)) release();
    await mergeWriterIdle(state);
    await cycle();
  }
  await Promise.all(saves);
  assert.deepEqual(failures.map(String), [], 'no save failed');
  assert.ok(snapshot().every(item => item.stage === 'done'), 'every head merged');
});
