import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { mergeCandidateHoldCause, mergeOne, reconcileIntents, type MergePorts, type MergeRecordEvent } from '../src/merge-writer/executor.js';
import { foldMergeLedger } from '../src/model-boundary/merge-ledger.js';
import { awaitsMerge, mergeQueue, trialRefusalHeld } from '../src/model/merge-queue.js';
import { trialFailedGround } from '../src/model/rework-ground.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { MergeLedgerState } from '../src/model/merge-ledger.js';
import type { Observation, Work } from '../src/model/work.js';
import './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

const start = Date.parse('2030-06-01T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

const config = masterConfigSchema.parse({
  version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
  repository: 'owner/project', baseBranch: 'main', hostId: 'machine-a', masterAgentName: 'graphyard-master-project',
  workers: [], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } },
});

const item = (id: string, key: string, head: string, base: string, extra: Partial<Work> = {}): Work => workFixture({
  id, key, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }], stage: 'test', epoch: 1,
  submission: { epoch: 1, pr: 7 },
  candidate: { sha: head, baseSha: base, pr: 7, branch: `graphyard/${key.toLowerCase()}-1`, author: 'worker' },
  observation: { source: 'control-plane', candidate: { sha: head, baseSha: base }, checks: [], reviews: [], merged: false, mergeSha: null, at: iso(start), baseTip: base } as unknown as Observation,
  gates: ['ready', 'build', 'review'].map(name => ({ name, passed: true, reasons: [] })),
  createdAt: iso(start - 60_000), updatedAt: iso(start), stageEnteredAt: iso(start - 60_000),
  ...extra,
} as Partial<Work>);

const refusedLedger = (key: string, head: string, base: string, reason: string, cause: string): MergeLedgerState => {
  const folded = foldMergeLedger([
    { kind: 'merge.intent', work: key, payload: { key, head, baseTip: base, mergeSha: sha(`merge:${key}`), risk: 'normal', at: iso(start - 3_600_000) } },
    { kind: 'merge.refused', work: key, payload: { head, reason, kind: 'merge', cause } },
  ]);
  return folded[key]!;
};

test('integration:merge-refusal-typed-cause host-fault refusal starting like a trial failure stays queued with no rework, and differently-worded conflict still returns for sync', async () => {
  const base = sha('base-tip'), hostFaultHead = sha('host-fault-head'), conflictHead = sha('conflict-head');
  const hostFaultLedger = refusedLedger('GY-1', hostFaultHead, base, 'trial failed: docker daemon restarted mid-run', 'host-fault');
  const conflictLedger = refusedLedger('GY-2', conflictHead, base, 'merge collided in src/app.ts', 'conflict');
  assert.equal(hostFaultLedger.state, 'refused');
  assert.equal(hostFaultLedger.refusal?.cause, 'host-fault');
  assert.equal(conflictLedger.state, 'refused');
  assert.equal(conflictLedger.refusal?.cause, 'conflict');

  const hostFaultWork = item('w1', 'GY-1', hostFaultHead, base, { mergeLedger: hostFaultLedger });
  const conflictWork = item('w2', 'GY-2', conflictHead, base, { mergeLedger: conflictLedger });

  // Host-fault refusal whose sentence starts with "trial failed" is NOT a trial failure: head stays queued, no rework ground.
  assert.equal(trialRefusalHeld(hostFaultWork.candidate, hostFaultWork.mergeLedger), null, 'host-fault refusal is not held as a trial failure');
  assert.equal(trialFailedGround(hostFaultWork), null, 'host-fault refusal grounds no rework');
  assert.equal(awaitsMerge(hostFaultWork, { 'GY-1': hostFaultLedger }, start), true, 'host-fault head stays queued');

  // Differently-worded conflict refusal IS held for rework and dropped from the queue.
  assert.ok(trialRefusalHeld(conflictWork.candidate, conflictWork.mergeLedger), 'conflict refusal is held for rework');
  assert.equal(awaitsMerge(conflictWork, { 'GY-2': conflictLedger }, start), false, 'conflict head leaves the queue for sync');

  const queue = mergeQueue([hostFaultWork, conflictWork], { 'GY-1': hostFaultLedger, 'GY-2': conflictLedger }, start);
  assert.deepEqual(queue.due.map(entry => entry.key), ['GY-1'], 'only the host-fault head stays queued');

  // Run a mergeWriterStep: GY-1 stays queued with no rework, GY-2 is re-checked for conflict and returned for sync.
  const state = emptyDaemonState(config);
  const reworked: { key: string; reason: string }[] = [];
  const performed: any[] = [];
  const reads: MergePorts & { admit: () => boolean } = {
    baseBranch: 'main',
    now: () => start,
    admit: () => false,
    fetch: async () => base,
    merge: async () => ({ conflict: ['src/app.ts'] }),
    trial: async () => { throw new Error('trial should not run when admit is false'); },
    push: async () => 'pushed',
    holds: async () => false,
    record: async () => ({}),
  };

  await mergeWriterStep({
    state,
    effects: {
      mergeWriter: reads,
      persist: async () => {},
      rework: async (target: Work, reason: string) => { reworked.push({ key: target.key, reason }); },
    },
    now: () => start,
    snapshot: { work: [hostFaultWork, conflictWork] },
    performed,
  } as unknown as Cycle);

  assert.deepEqual(reworked.map(entry => entry.key), ['GY-2'], 'only the conflict head is returned for rework; host-fault gets no rework');
  assert.match(reworked[0]!.reason, /The base moved: run sync GY-2/, 'differently-worded conflict still returns for sync');
  assert.equal(state.mergeWriter.reworks.length, 0, 'no pending rework remains');
  assert.deepEqual(state.mergeWriter.queue.map(entry => entry.key), ['GY-1'], 'host-fault head remains in the queue');
});

test('integration:merge-refusal-typed-cause merge writer sets typed cause on every refusal and cycle-merge-writer uses no refusal text prefixes', async () => {
  const base = sha('base-tip'), head = sha('head-1'), mergeSha = sha('merge-1');
  const work = item('w1', 'GY-1', head, base);

  // 1. Conflict refusal carries cause: 'conflict'
  const conflictEvents: MergeRecordEvent[] = [];
  const conflictOutcome = await mergeOne({
    baseBranch: 'main', now: () => start, fetch: async () => base,
    merge: async () => ({ conflict: ['src/a.ts'] }),
    trial: async () => { throw new Error('unused'); },
    push: async () => 'pushed', holds: async () => false,
    record: async (_item, event) => { conflictEvents.push(event); },
  }, work);
  assert.equal(conflictOutcome.outcome, 'refused');
  assert.equal((conflictOutcome as { cause?: string }).cause, 'conflict');
  assert.equal((conflictEvents.at(-1) as { cause?: string }).cause, 'conflict');

  // 2. Trial failure refusal carries cause: 'trial-failed'
  const failEvents: MergeRecordEvent[] = [];
  const failOutcome = await mergeOne({
    baseBranch: 'main', now: () => start, fetch: async () => base,
    merge: async () => ({ mergeSha, files: ['src/a.ts'] }),
    trial: async () => ({ build: 'fail', tests: { passed: 0, failed: [], files: 0 }, durationMs: 1, logTail: '', files: [], proofs: {} }),
    push: async () => 'pushed', holds: async () => false,
    record: async (_item, event) => { failEvents.push(event); },
  }, work);
  assert.equal(failOutcome.outcome, 'refused');
  assert.equal((failOutcome as { cause?: string }).cause, 'trial-failed');
  assert.equal((failEvents.at(-1) as { cause?: string }).cause, 'trial-failed');

  // 3. Base failure refusal carries cause: 'host-fault'
  const baseFailEvents: MergeRecordEvent[] = [];
  const baseFailOutcome = await mergeOne({
    baseBranch: 'main', now: () => start, fetch: async () => base,
    merge: async () => ({ mergeSha, files: ['src/a.ts'] }),
    trial: async () => ({
      build: 'pass', tests: { passed: 0, failed: ['tests/a.test.ts'], files: 1 }, durationMs: 1, logTail: '', files: ['tests/a.test.ts'],
      proofs: { 'unit:item-works': { executed: 1, failed: 0 } },
      base: { tip: base, files: ['tests/a.test.ts'], tests: ['unit:a'], cases: ['unit:a'] },
    }),
    push: async () => 'pushed', holds: async () => false,
    record: async (_item, event) => { baseFailEvents.push(event); },
  }, work);
  assert.equal(baseFailOutcome.outcome, 'requeued');
  assert.equal((baseFailOutcome as { cause?: string }).cause, 'host-fault');
  assert.equal((baseFailEvents.at(-1) as { cause?: string }).cause, 'host-fault');

  // 4. Ahead-of-review hold carries cause: 'ahead-of-review'
  const unreviewed = item('w1', 'GY-1', head, base, { gates: ['ready', 'build'].map(name => ({ name, passed: true, reasons: [] })) });
  const aheadEvents: MergeRecordEvent[] = [];
  const aheadOutcome = await mergeOne({
    baseBranch: 'main', now: () => start, fetch: async () => base,
    merge: async () => ({ mergeSha, files: ['src/a.ts'] }),
    trial: async () => ({ build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['tests/a.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }),
    push: async () => 'pushed', holds: async () => false,
    holdOpening: async () => null,
    hold: async selected => mergeCandidateHoldCause(unreviewed, selected),
    record: async (_item, event) => { aheadEvents.push(event); },
  }, unreviewed);
  assert.equal(aheadOutcome.outcome, 'requeued');
  assert.equal(aheadOutcome.cause, 'ahead-of-review');
  assert.equal((aheadEvents.at(-1) as { cause?: string }).cause, 'ahead-of-review');

  // 5. Unmoved-tip push rejection carries cause: 'stale'
  const unmovedEvents: MergeRecordEvent[] = [];
  const unmovedOutcome = await mergeOne({
    baseBranch: 'main', now: () => start, fetch: async () => base,
    merge: async () => ({ mergeSha, files: ['src/a.ts'] }),
    trial: async () => ({ build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['tests/a.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }),
    push: async () => 'rejected', holds: async () => false,
    record: async (_item, event) => { unmovedEvents.push(event); },
  }, work);
  assert.equal(unmovedOutcome.outcome, 'requeued');
  assert.equal((unmovedOutcome as { cause?: string }).cause, 'stale');
  assert.equal((unmovedEvents.at(-1) as { cause?: string }).cause, 'stale');

  // 5. Reconcile unpushed intent carries cause: 'stale'
  const staleEvents: MergeRecordEvent[] = [];
  const openLedger: MergeLedgerState = { key: 'GY-1', state: 'intent', head, baseTip: base, mergeSha, risk: 'normal', intentAt: iso(start), pushedAt: null, observedTip: null, refusal: null, events: 1 };
  await reconcileIntents({
    baseBranch: 'main', now: () => start, fetch: async () => base,
    merge: async () => ({ mergeSha, files: [] }),
    trial: async () => { throw new Error('unused'); },
    push: async () => 'pushed', holds: async () => false,
    record: async (_item, event) => { staleEvents.push(event); },
  }, [work], { 'GY-1': openLedger });
  assert.equal((staleEvents.at(-1) as { cause?: string }).cause, 'stale');

  // 6. cycle-merge-writer.ts has no prefix constants and no startsWith/includes on refusal text
  const source = readFileSync('src/daemon/cycle-merge-writer.ts', 'utf8');
  for (const name of ['conflictRefusalPrefix', 'trialFailurePrefix', 'baseFailurePrefix', 'trialAheadOfReviewPrefix']) {
    assert.ok(!source.includes(name), `src/daemon/cycle-merge-writer.ts must not reference ${name}`);
  }
  assert.doesNotMatch(source, /\.(?:reason)\.(?:startsWith|includes)\(/, 'src/daemon/cycle-merge-writer.ts must not match refusal text with startsWith/includes');
  assert.doesNotMatch(source, /\breason\.(?:startsWith|includes)\(/, 'src/daemon/cycle-merge-writer.ts must not match refusal text with startsWith/includes');
});
