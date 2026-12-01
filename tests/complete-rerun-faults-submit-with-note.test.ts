import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyFiles, refused as refusal, completeContext as context, rerunWorktree } from './helpers/rerun-worktree.js';
import { importAt } from './helpers/base-tree.js';
import { completeCommand, completionRerun, rerunBound } from '../src/cli/complete.js';

// GY-2980: complete's pre-submit rerun (GY-2517) is an optimization — the merge trial runs the
// whole suite anyway — yet its own faults refused finished heads three times in three hours on
// 2026-10-29: a whole-suite hang past the bound, and a runner error, node's own "Could not find",
// that parses to no failing case (GY-101). A fault of the rerun itself is no refusal: complete
// submits and records `pre-submit rerun could not judge: <reason>` with the run's last 20 lines on
// the item's history, and the merge trial judges the head. On the base commit both faults refuse.

// GY-2980's base: the tip this change branches from, where a rerun fault still refuses.
const baseCommit = '1f25cf7ef9e2453dc92e7730e9495a9ee424a519';
const refused = (files: string) => refusal(`trial failed: tests ${files}`);

/** A worktree holding tests/gone.test.ts, as a worktree the trial failed on holds it, whose stub runner always fails node's way, `Could not find '<file>'. ` for each argument, naming no case. */
const worktree = () => rerunWorktree('complete-rerun-note', `
for (const file of files) console.error("Could not find '" + file + "'. ");
process.exit(1);
`, emptyFiles(['tests/gone.test.ts']));

/** A worktree whose suite runner records its arguments and never exits, so the rerun runs past any bound. */
const hangingWorktree = () => rerunWorktree('complete-rerun-note-hang', `
setInterval(() => {}, 1_000);
await new Promise(() => {});
`, emptyFiles(['tests/hang.test.ts']));

test('unit:complete-rerun-faults-submit-with-note — a rerun whose runner exits non-zero with Could not find and names no case submits, the note carrying the reason and the run\'s lines', async () => {
  const root = await worktree();
  const result = await completionRerun(root, { id: 'id-1', key: 'GY-1', mergeLedger: refused('tests/gone.test.ts') } as never);
  assert.deepEqual(result, {
    flaked: [], baseFailures: [],
    note: {
      note: 'pre-submit rerun could not judge: the rerun of tests/gone.test.ts failed without naming a failing case',
      output: "Could not find 'tests/gone.test.ts'.",
    },
  });
});

test('unit:complete-rerun-faults-submit-with-note — a rerun that exceeds its bound is killed at the bound and submits with the note naming it', async () => {
  const root = await hangingWorktree();
  const bound = rerunBound.ms;
  let result: Awaited<ReturnType<typeof completionRerun>>;
  rerunBound.ms = 3_000;
  try {
    result = await completionRerun(root, { id: 'id-1', key: 'GY-1', mergeLedger: refused('tests/hang.test.ts') } as never);
  } finally { rerunBound.ms = bound; }
  assert.equal(result!.note?.note, 'pre-submit rerun could not judge: the rerun of tests/hang.test.ts exceeded 3 s and was killed');
});

test('unit:complete-rerun-faults-submit-with-note — on the base commit both faults refuse', async () => {
  const base = await importAt(baseCommit, 'src/cli/complete.js');
  const baseComplete = (base.completeCommand as typeof completeCommand).run.bind(base.completeCommand);
  // The runner fault: the base found no parseable case in the Could not find output and refused.
  {
    const root = await worktree();
    const calls: { path: string; body: any }[] = [];
    await assert.rejects(baseComplete(context(root, calls), { id: 'id-1', key: 'GY-1', mergeLedger: refused('tests/gone.test.ts') } as never),
      (error: Error) => {
        assert.match(error.message, /complete refused: the merge trial's failing tests still fail on this head/);
        assert.match(error.message, /Could not find 'tests\/gone\.test\.ts'/);
        return true;
      });
    assert.deepEqual(calls, [], 'the refused base complete submitted anyway');
  }
  // The bound: the base threw the bound refusal, naming it, and submitted nothing.
  {
    const root = await hangingWorktree();
    const calls: { path: string; body: any }[] = [];
    const baseBound = base.rerunBound as typeof rerunBound, bound = baseBound.ms;
    baseBound.ms = 3_000;
    try {
      await assert.rejects(baseComplete(context(root, calls), { id: 'id-1', key: 'GY-1', mergeLedger: refused('tests/hang.test.ts') } as never),
        /complete refused: the rerun of tests\/hang\.test\.ts exceeded 3 s and was killed/);
    } finally { baseBound.ms = bound; }
    assert.deepEqual(calls, [], 'the refused base complete submitted anyway');
  }
});
