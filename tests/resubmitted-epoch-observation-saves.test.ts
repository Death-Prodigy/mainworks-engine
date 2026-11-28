import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { processControlPlaneJob } from '../src/server/control-plane-observation.js';
import { observationFixture } from './helpers/observation-fixture.js';
import type { Principal, Work } from '../src/model.js';

// GY-4167: resubmitting a finished head bumped work.epoch and set work.submission.epoch without
// recording a workspace row at that epoch. Every subsequent control-plane observation job then
// failed engine.observe with "PR branch does not match the assigned workspace" forever, leaving
// the item stuck on an old base tip and untriallable.

const proof = 'e2e:resubmitted-epoch-observation-saves';

async function commit(cwd: string, path: string, text: string, message: string) {
  await mkdir(join(cwd, path, '..'), { recursive: true });
  await writeFile(join(cwd, path), text);
  git(cwd, 'add', '--', path);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

test(`${proof} — resubmission records its epoch workspace, observation jobs save on a moved base, and an already-stuck item recovers without an operator`, { timeout: 120_000 }, async t => {
  const base = await realpath(await temporaryDirectory('resubmitted-epoch-observation-saves'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { root: checkout } = await gitRepo({ root: join(base, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true });

  const store = await withDatabase('resubmitted-epoch-observation-saves');
  await store.init();
  t.after(() => store.close());
  const engine = new Engine(store, 600, 'owner/project');
  engine.gitRunner = gitRunnerFor(checkout);
  engine.baseBranch = 'main';

  const operator: Principal = { id: 'operator', role: 'admin' };
  const worker: Principal = { id: 'worker', role: 'worker' };
  const loop: Principal = { id: 'loop', role: 'coordinator' };
  const run = (actor: Principal, command: string, id: string | null, data: unknown) =>
    engine.execute(actor, command as never, id, data, randomUUID());

  const advanceMain = async (file: string, content: string, message: string) => {
    const tip = await commit(checkout, file, content, message);
    git(checkout, 'push', '-q', 'origin', 'main');
    git(checkout, 'fetch', '-q', 'origin');
    return tip;
  };

  const jobRow = async (workId: string) =>
    (await store.pool.query(
      'SELECT work_id::text, error, available_at > now() AS later, token IS NOT NULL AS held FROM jobs WHERE work_id=$1',
      [workId],
    )).rows[0] as { work_id: string; error: string | null; later: boolean; held: boolean } | undefined;

  // Part 1: newly resubmitted item records a workspace for the new epoch and its observation job saves cleanly.
  const branchA = 'graphyard/gy-1-1';
  const worktreeA = join(checkout, '.graphyard', 'worktrees', 'GY-1-1');
  git(checkout, 'worktree', 'add', '-q', '-b', branchA, worktreeA, 'refs/remotes/origin/main');
  const headA = await commit(worktreeA, 'src/a.ts', 'export const a = 1;\n', 'item A change');

  let itemA: Work = await run(operator, 'create', null, {
    type: 'bug',
    title: 'Resubmitted epoch keeps workspace',
    criteria: [{ id: 'AC-1', text: 'Observation saves after resubmit', proofs: [proof] }],
  });
  itemA = await run(operator, 'ready', itemA.id, {});
  const claimA = await engine.pullAssignment(worker, { work: itemA.id }, randomUUID());
  assert.equal(claimA.assigned?.id, itemA.id, JSON.stringify(claimA.refused));
  itemA = await run(worker, 'workspace', itemA.id, { epoch: 1, host: 'test', path: worktreeA, branch: branchA });
  itemA = await run(worker, 'blocked', itemA.id, { epoch: 1, reason: 'host fault', finishedHead: headA });
  itemA = await run(operator, 'unblock', itemA.id, { reason: 'host fixed' });
  itemA = await run(loop, 'resubmit', itemA.id, { head: headA });

  assert.equal(itemA.submission?.epoch, 2, 'resubmission advances to epoch 2');
  assert.equal(
    itemA.workspaces.some(w => w.epoch === 2 && w.branch === branchA),
    true,
    'workspace record for the new submission epoch exists on the same branch',
  );

  const mainTip1 = await advanceMain('main-1.txt', 'one\n', 'advance main 1');
  await store.pool.query('UPDATE jobs SET available_at=now(), locked_until=NULL, token=NULL WHERE work_id=$1', [itemA.id]);
  assert.equal(await processControlPlaneJob(engine), true, 'observation job for resubmitted item finishes cleanly');

  const jobA = await jobRow(itemA.id);
  assert.equal(jobA?.error, null, 'observation job recorded no error');
  assert.equal(jobA?.later, true, 'observation job rescheduled for next cadence');
  assert.equal(jobA?.held, false, 'observation job released its lock');
  const reloadedA = (await store.workDocument(itemA.id))!;
  assert.equal(reloadedA.observation?.baseTip, mainTip1, 'saved observation reflects the moved base tip');

  // Part 2: an item already stuck like GY-4140 (submission at epoch 6, workspaces only for epochs 1-5)
  // observes and moves on without any operator intervention.
  const branchB = 'graphyard/gy-2-1';
  const worktreeB = join(checkout, '.graphyard', 'worktrees', 'GY-2-1');
  git(checkout, 'worktree', 'add', '-q', '-b', branchB, worktreeB, 'refs/remotes/origin/main');
  const headB = await commit(worktreeB, 'src/b.ts', 'export const b = 1;\n', 'item B change');

  let itemB: Work = await run(operator, 'create', null, {
    type: 'bug',
    title: 'Already stuck like GY-4140',
    criteria: [{ id: 'AC-1', text: 'Stuck item recovers without operator', proofs: [proof] }],
  });
  itemB = await run(operator, 'ready', itemB.id, {});
  const claimB = await engine.pullAssignment(worker, { work: itemB.id }, randomUUID());
  assert.equal(claimB.assigned?.id, itemB.id, JSON.stringify(claimB.refused));
  itemB = await run(worker, 'workspace', itemB.id, { epoch: 1, host: 'test', path: worktreeB, branch: branchB });
  itemB = await run(worker, 'submit', itemB.id, { epoch: 1, head: headB });

  // Simulate GY-4140 persisted document: submission at epoch 6 while workspaces only cover epochs 1-5.
  const stuckDoc: Work = {
    ...itemB,
    epoch: 6,
    submission: { epoch: 6, pr: itemB.submission!.pr },
    workspaces: [1, 2, 3, 4, 5].map(epoch => ({ host: 'test', path: worktreeB, branch: branchB, epoch, owner: worker.id })),
  };
  await store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [itemB.id, stuckDoc]);
  await store.pool.query(
    `UPDATE jobs SET available_at=now(), locked_until=NULL, token=NULL, error='PR branch does not match the assigned workspace' WHERE work_id=$1`,
    [itemB.id],
  );

  const mainTip2 = await advanceMain('main-2.txt', 'two\n', 'advance main 2');
  assert.equal(await processControlPlaneJob(engine), true, 'observation job for already-stuck item finishes cleanly');

  const jobB = await jobRow(itemB.id);
  assert.equal(jobB?.error, null, 'already-stuck item observation job clears its error');
  assert.equal(jobB?.later, true, 'already-stuck item observation job finishes and reschedules');
  const reloadedB = (await store.workDocument(itemB.id))!;
  assert.equal(reloadedB.observation?.baseTip, mainTip2, 'already-stuck item saves the new observation on the moved base');

  // An observation for an unrelated branch not in any of the item's workspaces is still refused.
  const wrongBranch = observationFixture({
    sha: headB,
    baseSha: mainTip2,
    pr: reloadedB.submission!.pr,
    branch: 'graphyard/unrelated-branch',
    author: worker.id,
  });
  await assert.rejects(
    engine.observe(reloadedB.id, reloadedB.revision, wrongBranch),
    /PR branch does not match the assigned workspace/,
  );
});
