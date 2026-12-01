import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyFiles, refused, completeContext as context, rerunWorktree, reruns } from './helpers/rerun-worktree.js';
import { importAt } from './helpers/base-tree.js';
import { completeCommand, completionRerun } from '../src/cli/complete.js';

// GY-2979: since GY-2960 the trial's refusal labels each failure `FILE: case title`, and since
// GY-2974 complete re-runs the refusal's entries as runner paths — so `complete GY-101 10 --head
// 37467d0447d8` on the Open City install was refused with "Could not find 'tests/touch-controls.
// test.ts: integration:touch-controls-drive-input touch stick walks, …'" while the file itself
// passed. The rerun must pass the files, not the labels; against the base commit the label is
// still passed whole and node's own "Could not find" refusal comes back.

// GY-2979's base: the tip this hotfix branches from, where the rerun still takes the labels whole.
const baseCommit = '14887ec67a3ba0fb9eaa7e8f6c86a7e768242136';
const refusal = 'trial failed: tests tests/a.test.ts: integration:case-one title, tests/a.test.ts: integration:case-two title';

/** A worktree holding tests/a.test.ts whose stub runner fails node's way, `Could not find '<argument>'`, for each argument that does not exist. */
const worktree = () => rerunWorktree('complete-labels', `
const missing = files.filter(file => !existsSync(file));
if (missing.length) { for (const file of missing) console.error("Could not find '" + file + "'. "); process.exit(1); }
`, emptyFiles(['tests/a.test.ts']));

const work = { id: 'id-1', key: 'GY-1', mergeLedger: refused(refusal) } as never;

test('unit:complete-rerun-parses-refusal-labels-to-files — a GY-2960 trial refusal labelled FILE: case title re-runs the file once and submits when it passes, while the base passes the labels and is refused Could not find', async () => {
  const root = await worktree();
  const calls: { path: string; body: unknown }[] = [];
  // The head: both labels name the one file, so the rerun invokes the runner with exactly that
  // path and, it passing, the submission proceeds.
  const result = await completionRerun(root, work);
  assert.deepEqual(result, { flaked: [], baseFailures: [] }, 'the passing rerun did not submit');
  // The base commit: the labels go to the runner whole and the refusal is node's Could not find.
  const base = await importAt(baseCommit, 'src/cli/complete.js');
  await assert.rejects(
    (base.completeCommand as typeof completeCommand).run(context(root, calls), work),
    (error: Error) => {
      assert.match(error.message, /complete refused: the merge trial's failing tests still fail on this head/);
      assert.match(error.message, /Could not find 'tests\/a\.test\.ts: integration:case-one title'/);
      return true;
    });
  assert.deepEqual(result, { flaked: [], baseFailures: [] }, 'the refused base complete submitted anyway');
  assert.deepEqual(await reruns(root), [
    ['tests/a.test.ts'],
    ['tests/a.test.ts: integration:case-one title', 'tests/a.test.ts: integration:case-two title'],
  ], 'the head ran the file, the base ran the labels');
});
