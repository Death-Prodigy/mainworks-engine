import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mergeOne, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Work } from '../src/model/work.js';

// GY-3545, GY-3881: a merge trial whose only failures are tests that fail on the base tip too is not
// the candidate's fault: the failures are noted on the candidate as a known red and it lands. Any
// other failure, an open "Flaky check on main" item or not, is refused.

const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const tip = sha('tip'), head = sha('head');
const at = Date.parse('2030-06-01T00:00:00Z');
const candidate = {
  id: 'w1', key: 'GY-1', title: 'A change', type: 'chore', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
  candidate: { sha: head, baseSha: tip, pr: 1, branch: 'graphyard/gy-1-1', author: 'worker' }, submission: { epoch: 1, pr: 1 },
  observation: { source: 'control-plane', candidate: { sha: head, baseSha: tip }, files: ['src/app.ts'] }, mergeLedger: null,
} as unknown as Work;
const flakyItem = { id: 'w9', key: 'GY-9' };

function world(failed: string[], base?: MergeTrialRun['base']) {
  const events: MergeRecordEvent[] = [], notes: { key: string; text: string }[] = [];
  const run: MergeTrialRun = { build: 'pass', tests: { passed: 1, failed, files: 3 }, durationMs: 1, logTail: '', files: ['tests/works.test.ts', ...failed], proofs: { 'unit:works': { executed: 1, failed: 0 } }, ...(base ? { base } : {}) };
  const ports: MergePorts = {
    baseBranch: 'main', now: () => at,
    fetch: async () => tip, holds: async () => false,
    merge: async () => ({ mergeSha: sha('merge'), files: ['src/app.ts'] }),
    trial: async () => run,
    push: async () => 'pushed',
    record: async (_item, event) => { events.push(event); },
    flaky: async check => check === 'test:tests/flaky.test.ts' ? flakyItem : null,
    note: async (item, text) => { notes.push({ key: item.key, text }); },
  };
  return { ports, events, notes };
}

test('integration:trial-known-flaky — a trial failing only on tests red on the base tip too lands and notes them; any other failure is refused, an open flaky item or not', async () => {
  // GY-3881: a test with an open flaky-check item that passes on the base tip is the candidate's failure.
  const flaky = world(['tests/flaky.test.ts']);
  assert.equal((await mergeOne(flaky.ports, candidate)).outcome, 'refused');
  assert.deepEqual(flaky.events.at(-1), { kind: 'refused', head, reason: 'trial failed: tests tests/flaky.test.ts', cause: 'trial-failed' });
  assert.deepEqual(flaky.notes, [], 'the open flaky item excuses nothing');

  // Only tests that fail on the base tip too, case for case: a known red, noted on the candidate, which lands.
  const red = world(['tests/red.test.ts'], { tip, files: ['tests/red.test.ts'], tests: ['red case'], cases: ['red case'] });
  assert.equal((await mergeOne(red.ports, candidate)).outcome, 'merged');
  assert.ok(!red.events.some(event => event.kind === 'refused'));
  assert.deepEqual(red.notes.map(note => note.key), ['GY-1']);
  assert.match(red.notes[0]!.text, /tests\/red\.test\.ts also fail on main/);

  // However many tests are red on the base tip, the note stays within a request's 2000-character reason.
  const many = Array.from({ length: 200 }, (_, index) => `tests/some/deeply/nested/red-${index}.test.ts`);
  const wide = world(many, { tip, files: many, tests: ['red case'], cases: ['red case'] });
  assert.equal((await mergeOne(wide.ports, candidate)).outcome, 'merged');
  assert.ok(wide.notes[0]!.text.length <= 2000, `note is ${wide.notes[0]!.text.length} characters`);
  assert.match(wide.notes[0]!.text, /and 190 more also fail on main/);

  // A flaky failure beside one of the candidate's own is refused naming the tests, as today.
  const mixed = world(['tests/flaky.test.ts', 'tests/mine.test.ts']);
  const refused = await mergeOne(mixed.ports, candidate);
  assert.equal(refused.outcome, 'refused');
  assert.deepEqual(mixed.events.at(-1), { kind: 'refused', head, reason: 'trial failed: tests tests/flaky.test.ts, tests/mine.test.ts', cause: 'trial-failed' });
  assert.deepEqual(mixed.notes, []);
});
