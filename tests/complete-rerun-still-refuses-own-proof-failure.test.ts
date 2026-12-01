import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyFiles, refused, rerunWorktree, reruns } from './helpers/rerun-worktree.js';
import { completionRerun } from '../src/cli/complete.js';

// GY-2980 AC-2: the one refusal the pre-submit rerun still makes is a failing case of the item's
// own proofs. A rerun that ran to completion and names such a case refuses, naming that case, its
// file and line — exactly as GY-2968 left it; only the rerun's own faults stopped refusing.

const ownCase = { case: 'unit:own-proof — the behaviour', file: 'tests/own.test.ts', line: 12, durationMs: 5 };
const work = { id: 'id-1', key: 'GY-1', criteria: [{ id: 'AC-1', text: 'the item\'s own behaviour', proofs: ['unit:own-proof'] }], mergeLedger: refused('trial failed: tests tests/own.test.ts') } as never;

/** A worktree whose suite runner (tests/helpers/run-tests.ts) fails the item's own proof case, in node's own failing shape. */
const worktree = () => rerunWorktree('complete-own-proof', `fail([${JSON.stringify(ownCase)}]);\n`, emptyFiles(['tests/own.test.ts']));

test('unit:complete-rerun-still-refuses-own-proof-failure — a rerun that ran and reports one of the item\'s own proof cases failing refuses, naming that case', async () => {
  const root = await worktree();
  await assert.rejects(
    completionRerun(root, work),
    /complete refused: the merge trial's failing tests still fail on this head: unit:own-proof — the behaviour at tests\/own\.test\.ts:12/);
  assert.deepEqual(await reruns(root), [['tests/own.test.ts']], 'the own-proof refusal took no retry');
});
