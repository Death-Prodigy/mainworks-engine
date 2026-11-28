import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeQueue } from '../src/merge-writer/executor.js';
import type { Work } from '../src/model.js';

// GY-4179: among heads at the same effective priority, order by how long the current head has waited (submittedAt), oldest first; drop the item-creation tiebreak.

const start = Date.parse('2030-04-01T12:00:00Z');
const hour = 60 * 60_000;
const iso = (at: number) => new Date(at).toISOString();
const candidate = (n: number, at: number) => ({ sha: `${n}`.padStart(40, 'a'), baseSha: 'b'.repeat(40), pr: n, branch: `graphyard/gy-${n}-1`, author: 'worker', createdAt: iso(at) });
const head = (n: number, { priority = 1, createdAt, submittedAt, title = `Feature ${n}`, criteria = [] }: {
  priority?: number; createdAt: number; submittedAt: number; title?: string; criteria?: Work['criteria'];
}) => ({
  id: `w${n}`, key: `GY-${n}`, title, priority, criteria, stage: 'build',
  createdAt: iso(createdAt), stageEnteredAt: iso(submittedAt), updatedAt: iso(submittedAt),
  pipeline: { attempts: [], submittedAt: iso(createdAt), resubmittedAt: iso(submittedAt), reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } },
  submission: { epoch: 1, pr: n }, candidate: candidate(n, submittedAt), reworkRequested: false,
  observation: { source: 'control-plane', candidate: candidate(n, submittedAt), merged: false },
  gates: [{ name: 'build', passed: true, reasons: [] }, { name: 'review', passed: true, reasons: [] }],
}) as unknown as Work;

test('integration:merge-queue-oldest-wait-first — among equal effective priorities the longest-waiting head merges first regardless of item creation time, while hotfixes and gate repairs still go first', () => {
  const oldResubmitted = head(1, { priority: 1, createdAt: start - 10 * hour, submittedAt: start });
  const newerWaited = head(2, { priority: 1, createdAt: start - 3 * hour, submittedAt: start - 2 * hour });

  const result = mergeQueue([oldResubmitted, newerWaited], {}, start);
  assert.equal(result.next?.key, 'GY-2', 'the newer item whose head waited two hours goes before the old item submitted just now');
  assert.deepEqual(result.queue.map(entry => entry.key), ['GY-2', 'GY-1']);

  const hotfix = head(3, { priority: 1, createdAt: start, submittedAt: start, title: 'Hotfix: urgent' });
  const gateRepair = head(4, {
    priority: 1, createdAt: start, submittedAt: start - 60_000, title: 'Repair batch gate',
    criteria: [{ id: 'AC-1', text: 'Batch gate is repaired', proofs: ['unit:batch-gate-repaired'] }],
  });
  const withFirst = mergeQueue([oldResubmitted, newerWaited, hotfix, gateRepair], {}, start);
  assert.deepEqual(withFirst.queue.map(entry => entry.key), ['GY-4', 'GY-3', 'GY-2', 'GY-1'], 'hotfixes and gate repairs still go first, ordered by wait time among themselves');
});
