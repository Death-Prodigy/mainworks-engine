import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git, gitRepo } from './helpers/git-repo.js';
import { runChild, type ChildRun } from '../src/child-runner.js';
import { releaseHeldBranch } from '../src/master/branch-release.js';

// GY-4552: a new worktree's branch release probed every session worktree of the coordinator root
// (~7 git calls each) before asking whether it held the branch, so N items' launches cost O(N²)
// git forks. A session worktree on another branch is now skipped before any probe, while the one
// that holds the branch is still recorded and released.

function attemptWorktree(root: string, key: string, epoch: number) {
  const path = join(root, '.graphyard', 'worktrees', `${key}-${epoch}`), branch = `graphyard/${key.toLowerCase()}-${epoch}`;
  git(root, 'worktree', 'add', '-q', '-b', branch, path, 'main');
  return { path, branch };
}
function counting() {
  const calls: string[][] = [];
  const run: ChildRun = (command, args, options) => { calls.push([command, ...args]); return runChild(command, args, options); };
  return { calls, run };
}

test('unit:branch-release-skips-other-holders — the git calls of a release do not grow with other items\' session worktrees, and the holder of the branch is still preserved and released', async () => {
  const { root } = await gitRepo({ label: 'skip-other-holders', files: { 'source.ts': 'export const value = 1;\n' } });
  for (let index = 0; index < 8; index++) attemptWorktree(root, `GY-97${index}0`, 1);
  const target = join(root, '.graphyard', 'worktrees', 'GY-9799-2');

  const free = counting();
  git(root, 'branch', 'graphyard/gy-9799-2', 'main');
  assert.equal(await releaseHeldBranch(root, 'graphyard/gy-9799-2', target, free.run), null, 'no session worktree holds the branch');
  assert.ok(free.calls.length <= 3, `eight session worktrees on other branches cost no probe each: ${free.calls.map(call => call.join(' ')).join('; ')}`);

  // The inverse: the earlier attempt's worktree on this branch is recorded with its work and let go.
  const old = attemptWorktree(root, 'GY-9798', 1);
  await writeFile(join(old.path, 'source.ts'), 'export const value = 2;\n');
  const held = counting();
  const released = await releaseHeldBranch(root, old.branch, join(root, '.graphyard', 'worktrees', 'GY-9798-2'), held.run);
  assert.equal(released?.reused, false);
  assert.equal(released!.preserved.path, old.path);
  assert.match(released!.preserved.diff, /\+export const value = 2;/);
  assert.equal(git(old.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'the holder is detached, so the branch is free for the new attempt');
  assert.ok(!held.calls.some(call => call.includes(join(root, '.graphyard', 'worktrees', 'GY-9700-1'))), 'the other items\' worktrees are never probed');
});
