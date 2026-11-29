import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { renewalFaultEvent } from '../src/engine/leases.js';
import { operatorAgentRoutes } from '../src/server/routes/operator-agents.js';
import { matchRoute } from '../src/server/routes.js';
import { allocateChangeNumber } from '../src/merge-writer/change-numbers.js';
import { absentHeadRefusal, gitRunnerFor, observeHead, type GitRunner } from '../src/merge-writer/local-observation.js';
import { evaluate } from '../src/model-boundary/gates.js';
import { mergeLedgerRefusals, pushRefusal, trialRefusal, type Observation, type Principal, type Work } from '../src/model.js';
import { completeCommand, completionBody } from '../src/cli/complete.js';
import { syncWork } from '../src/cli/workspace.js';
import type { CliContext } from '../src/cli/context.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { lifecycle } from './helpers/work-lifecycle.js';
// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// Time-bomb allowance (GY-1694): the 2026-10-08 observation at and the 12:30 evaluate now are past and handed explicitly to observeHead/evaluate; new Date() only stamps a GitHub observation of a live DB item.

/**
 * GY-1523: `complete GY-N EPOCH --head SHA` while the control plane is the merge writer. The engine
 * accepts `{epoch, head}` only in that mode (and `{epoch, pr}` only in github mode), allocates one
 * change number per (item, head) into `candidate.pr`, observes the head from the coordinator's own
 * object store with no GitHub, ends the lease in the same transaction, and the gates read the merge
 * ledger where they read GitHub's checks and mergeability for a github-mode observation.
 */
const repository = 'owner/project';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'implementer', role: 'worker' };
let store: Store, engine: Engine;
/** A checkout laid out like the coordinator's: an origin, the clone whose refs/remotes/origin/main is the base tip, and a worker's commit in the shared object store. */
let checkout: string, baseTip: string, head: string, staleHead: string, fixtureRoot: string;

async function commit(cwd: string, path: string, text: string, message: string) {
  await mkdir(join(cwd, path, '..'), { recursive: true });
  await writeFile(join(cwd, path), text); git(cwd, 'add', '--', path); git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}
before(async () => {
  fixtureRoot = await realpath(await temporaryDirectory('submit-head'));
  checkout = join(fixtureRoot, 'checkout');
  const { head: first } = await gitRepo({ root: checkout, origin: true, files: { 'README.md': '# Fixture\n' } });
  await commit(checkout, 'src/app.ts', 'export const app = 1;\n', 'app');
  git(checkout, 'push', '-q', 'origin', 'main');
  baseTip = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
  // The worker's branch is a linked worktree of the checkout: its commits land in the shared object store, nothing is pushed.
  const worktree = join(checkout, '.graphyard', 'worktrees', 'GY-1-1');
  git(checkout, 'worktree', 'add', '-q', '-b', 'graphyard/gy-1-1', worktree);
  head = await commit(worktree, 'src/app.ts', 'export const app = 2;\n', 'change');
  // A head branched before the base tip moved: it does not contain the tip.
  const stale = join(checkout, '.graphyard', 'worktrees', 'GY-2-1');
  git(checkout, 'worktree', 'add', '-q', '-b', 'graphyard/gy-2-1', stale, first);
  staleHead = await commit(stale, 'src/other.ts', 'export const other = 1;\n', 'stale');

  store = await withDatabase('submit-head'); await store.init();
  engine = new Engine(store, 120, repository);
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
});
after(async () => { if (store) await store.close(); });

/** An item claimed by the worker with its workspace registered on `branch`, ready to submit. */
const assigned = (n: number, branch = `graphyard/gy-${n}-1`) => lifecycle(engine, operator, { type: 'chore',  title: `Head submission ${n}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:claim-safety', 'e2e:fixture'] }] }, { claim: worker, pull: true, workspace: { host: 'test', path: `/tmp/head-${n}`, branch } });
const numbers = async () => (await store.pool.query('SELECT number::int AS number, work_id, head FROM change_numbers ORDER BY number')).rows as { number: number; work_id: string; head: string }[];

test('unit:submit-head — submit takes exactly one of pr or head; the merger is the control plane whatever old `github` history the ledger holds, nothing can set it, and a head is submitted, ending the lease', async () => {
  // An install that once ran the github merger keeps that event on its append-only ledger; nothing reads it.
  await store.pool.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', ['test-fixture', 'policy.merger.set', JSON.stringify({ merger: 'github', reason: 'an old install', previous: null })]);
  assert.ok(!operatorAgentRoutes.routes.some(route => matchRoute(route, 'POST', '/api/merger')), 'no route can set a merger');
  const read = operatorAgentRoutes.routes.find(route => matchRoute(route, 'GET', '/api/merger'))!;
  assert.equal((await read.handle({} as never, []) as { mode: string }).mode, 'control-plane', 'GET /api/merger reads the control plane whatever the ledger holds');
  const w = await assigned(1, 'graphyard/gy-1-1');
  await assert.rejects(engine.execute(worker, 'submit', w.id, { epoch: 1 }, randomUUID()), /exactly one of pr \(a pull request number\) or head \(a 40-hex commit\)/);
  await assert.rejects(engine.execute(worker, 'submit', w.id, { epoch: 1, pr: 7, head }, randomUUID()), /exactly one of pr/);
  await assert.rejects(engine.execute(worker, 'submit', w.id, { epoch: 1, head: 'not-a-sha' }, randomUUID()), /head/);
  const submitted = await engine.execute(worker, 'submit', w.id, { epoch: 1, head }, randomUUID());
  assert.deepEqual(submitted.submission, { epoch: 1, pr: (await numbers())[0].number });
  assert.equal(submitted.observation?.source, 'control-plane');
  assert.equal(submitted.lease, null, 'the head submission ends the lease');
});

test('unit:submit-head — a recorded renewal fault lets complete observe and submit the head during lease grace; an expired lease without a fault is refused', async () => {
  for (const graced of [true, false]) {
    const w = await assigned(graced ? 91 : 92);
    const expiresAt = new Date(Date.now() - 1000).toISOString();
    await store.pool.query(`UPDATE work_items SET document=jsonb_set(document, '{lease,expiresAt}', to_jsonb($2::text)) WHERE id=$1`, [w.id, expiresAt]);
    if (graced) await store.pool.query('INSERT INTO events(work_id,actor,kind,payload) VALUES($1,$2,$3,$4)',
      [w.id, worker.id, renewalFaultEvent, JSON.stringify({ owner: worker.id, epoch: 1, at: new Date(Date.parse(expiresAt) - 1000).toISOString(), error: 'connection terminated' })]);
    const submit = () => engine.execute(worker, 'submit', w.id, { epoch: 1, head }, randomUUID());
    if (graced) {
      const submitted = await submit();
      assert.equal(submitted.candidate?.sha, head);
      assert.equal(submitted.observation?.source, 'control-plane');
      assert.equal(submitted.lease, null);
    } else await assert.rejects(submit(), /Lease missing, expired, or superseded/);
  }
});

test('integration:change-number-allocated-once — a head submission allocates one change number per (work, head), sets candidate and submission from it, ends the lease in the same transaction, replays from its receipt and refuses a head the object store lacks naming the branch ref', async () => {
  const w = await assigned(3, 'graphyard/gy-3-1');
  const before = (await numbers()).length;
  await assert.rejects(engine.execute(worker, 'submit', w.id, { epoch: 1, head: 'f'.repeat(40) }, randomUUID()), (error: any) => {
    assert.equal(error.message, absentHeadRefusal('f'.repeat(40), 'graphyard/gy-3-1'));
    assert.match(error.message, /refs\/heads\/graphyard\/gy-3-1 should hold it/); assert.equal(error.status, 422); return true;
  });
  assert.equal((await numbers()).length, before, 'an absent head allocates nothing');
  const key = randomUUID();
  const submitted = await engine.execute(worker, 'submit', w.id, { epoch: 1, head }, key);
  const rows = await numbers();
  const own = rows.filter(row => row.work_id === w.id);
  assert.equal(own.length, 1); assert.equal(own[0].head, head);
  const number = own[0].number;
  assert.ok(number > 0 && rows.every(row => row.work_id === w.id || row.number !== number), 'the number is the item\'s own, from the shared sequence');
  assert.deepEqual(submitted.candidate, { sha: head, baseSha: baseTip, pr: number, branch: 'graphyard/gy-3-1', author: worker.id });
  assert.deepEqual(submitted.submission, { epoch: 1, pr: number });
  assert.equal(submitted.lease, null, 'the lease ends in the submit transaction');
  assert.equal(submitted.epoch, 1);
  // The replay returns the receipt: no new row, no second observation.
  const replayed = await engine.execute(worker, 'submit', w.id, { epoch: 1, head }, key);
  assert.deepEqual(replayed.candidate, submitted.candidate); assert.deepEqual(replayed.submission, submitted.submission);
  assert.equal((await numbers()).filter(row => row.work_id === w.id).length, 1);
  // The allocation itself is idempotent per (work, head) and sequential across heads.
  assert.equal(await allocateChangeNumber(store.pool, w.id, head), number);
  const next = await allocateChangeNumber(store.pool, w.id, staleHead);
  assert.ok(next > number, `${staleHead.slice(0, 12)} on the same item takes the next number (${next} > ${number})`);
  assert.equal(await allocateChangeNumber(store.pool, w.id, staleHead), next);
  // The heartbeat after complete is refused as the attempt ending, as after a pull-request submission.
  await assert.rejects(engine.execute(worker, 'heartbeat', w.id, { epoch: 1 }, randomUUID()), /ended when GY-\d+ was submitted/);
});

test('unit:local-observation-fields — observeHead builds the control-plane observation from git alone: source, candidate, files and scopeFiles from the raw and numstat diffs against refs/remotes/origin/BASE, baseTip and its containment, and the inert GitHub fields; an absent head refuses naming the branch ref', async () => {
  const runner = gitRunnerFor(checkout);
  const at = new Date('2026-10-08T12:00:00.000Z');
  const observation = await observeHead(runner, { head, base: 'main', branch: 'graphyard/gy-1-1', author: 'implementer', at });
  assert.equal(observation.source, 'control-plane');
  assert.deepEqual(observation.candidate, { sha: head, baseSha: baseTip, pr: 0, branch: 'graphyard/gy-1-1', author: 'implementer' });
  assert.deepEqual(observation.files, ['src/app.ts']);
  assert.equal(observation.scopeFiles!.length, 1);
  const file = observation.scopeFiles![0];
  assert.equal(file.path, 'src/app.ts'); assert.equal(file.status, 'modified'); assert.equal(file.additions, 1); assert.equal(file.deletions, 1); assert.equal(file.binary, false);
  assert.equal(file.sha, git(checkout, 'rev-parse', `${head}:src/app.ts`)); assert.equal(file.baseSha, git(checkout, 'rev-parse', `${baseTip}:src/app.ts`));
  assert.equal(observation.baseTip, baseTip); assert.equal(observation.baseTipContained, true);
  assert.deepEqual([observation.protected, observation.checks, observation.reviews, observation.merged, observation.mergeSha, observation.mergeable, observation.at], [false, [], [], false, null, true, at.toISOString()]);
  assert.equal(observation.prState, undefined); assert.equal(observation.draft, undefined);
  const stale = await observeHead(runner, { head: staleHead, base: 'main', branch: 'graphyard/gy-2-1', author: 'implementer' });
  assert.equal(stale.baseTipContained, false, 'a head branched before the tip moved does not contain it');
  assert.equal(stale.candidate.baseSha, baseTip, 'the candidate is still bound to the base tip the diff was taken against');
  assert.ok(stale.files.includes('src/other.ts'));
  await assert.rejects(observeHead(runner, { head: 'a'.repeat(40), base: 'main', branch: 'graphyard/gy-9-1', author: 'implementer' }), (error: any) => {
    assert.equal(error.message, absentHeadRefusal('a'.repeat(40), 'graphyard/gy-9-1')); assert.match(error.message, /refs\/heads\/graphyard\/gy-9-1/); assert.equal(error.status, 422); return true;
  });
  // A runner whose git answers nothing useful refuses the same way, never with a raw git error.
  const silent: GitRunner = async () => ({ status: 128, stdout: '', stderr: 'fatal: not a git repository' });
  await assert.rejects(observeHead(silent, { head, base: 'main', branch: 'graphyard/gy-1-1', author: 'implementer' }), new RegExp(absentHeadRefusal(head, 'graphyard/gy-1-1').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const noBase: GitRunner = async args => args[0] === 'rev-parse' && args[3] === `${head}^{commit}` ? { status: 0, stdout: `${head}\n`, stderr: '' } : { status: 128, stdout: '', stderr: '' };
  await assert.rejects(observeHead(noBase, { head, base: 'main', branch: 'graphyard/gy-1-1', author: 'implementer' }), /holds no refs\/remotes\/origin\/main/);
  // The checkout's own HEAD is never the base: with neither base ref present, a resolvable HEAD still refuses (GY-1675).
  const onlyHead: GitRunner = async args => args[0] === 'rev-parse' && (args[3] === `${head}^{commit}` || args[3] === 'HEAD') ? { status: 0, stdout: `${head}\n`, stderr: '' } : { status: 128, stdout: '', stderr: '' };
  await assert.rejects(observeHead(onlyHead, { head, base: 'main', branch: 'graphyard/gy-1-1', author: 'implementer' }), (error: any) => /holds no refs\/remotes\/origin\/main or refs\/heads\/main/.test(error.message) && error.status === 503);
});

test('integration:submit-head-observed-locally — the submit transaction stores the control-plane observation as the candidate\'s, bound to the allocated number; the gates then wait on the merge writer, and a GitHub reading of the pull request bearing that number never replaces it', async () => {
  const w = await assigned(4, 'graphyard/gy-4-1');
  const submitted = await engine.execute(worker, 'submit', w.id, { epoch: 1, head }, randomUUID());
  const observation = submitted.observation!;
  assert.equal(observation.source, 'control-plane');
  assert.deepEqual(observation.candidate, submitted.candidate);
  assert.equal(observation.candidate.pr, submitted.submission!.pr);
  assert.deepEqual(observation.files, ['src/app.ts']); assert.equal(observation.scopeFiles?.[0].path, 'src/app.ts');
  assert.equal(observation.baseTip, baseTip); assert.equal(observation.baseTipContained, true);
  assert.deepEqual([observation.protected, observation.checks, observation.reviews, observation.merged, observation.mergeable], [false, [], [], false, true]);
  assert.equal(submitted.headObserved?.sha, head, 'the worker bound reads the head as first observed now');
  const gate = (name: string) => submitted.gates.find(entry => entry.name === name)!;
  assert.deepEqual(gate('test').reasons, [trialRefusal(head, baseTip)]);
  assert.ok(gate('merge').reasons.includes(pushRefusal(head)), JSON.stringify(gate('merge').reasons));
  assert.ok(!gate('merge').reasons.some(reason => /GitHub|Pull request is not mergeable/.test(reason)), 'no GitHub reason stands for a control-plane observation');
  assert.ok(!gate('build').reasons.some(reason => /independently observed|compared against the base/.test(reason)), JSON.stringify(gate('build').reasons));
  // A GitHub observation of pull request #<number> is another pull request: it is not saved over the control plane's reading.
  const github: Observation = { candidate: { ...submitted.candidate!, sha: 'c'.repeat(40) }, checks: [{ name: 'test', result: 'success', appId: 15368 }], reviews: [], protected: true, mergeable: true, merged: false, mergeSha: null, prState: 'open', draft: false, files: ['src/app.ts'], at: new Date().toISOString() };
  const after = await engine.observe(w.id, submitted.revision, github);
  assert.equal(after.observation?.source, 'control-plane'); assert.equal(after.candidate?.sha, head);
});

/** A submitted item as the gates read it, with the observation's `source` deciding which writer's facts they want. */
function submittedWork(source: 'control-plane' | undefined, ledger: Work['mergeLedger'] = undefined, overrides: Partial<Observation> = {}): Work {
  const sha = 'a'.repeat(40), base = 'b'.repeat(40), at = '2026-10-08T12:00:00.000Z';
  const candidate = { sha, baseSha: base, pr: 41, branch: 'graphyard/gy-41-1', author: 'implementer' };
  const observation: Observation = { ...(source ? { source } : {}), candidate, checks: [], reviews: [], protected: source ? false : true, mergeable: source ? true : false, merged: false, mergeSha: null, baseTip: base, baseTipContained: true, files: ['src/a.ts'],
    scopeFiles: [{ path: 'src/a.ts', status: 'modified', sha: 'd'.repeat(40), baseSha: 'e'.repeat(40), additions: 1, deletions: 1, binary: false }], at, ...overrides };
  return workFixture({ key: 'GY-41', title: 'Gates', criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:gates'] }], stage: 'test', revision: 3, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'implementer' }], candidate, submission: { epoch: 1, pr: 41 }, observation,
    gates: [], ...(ledger === undefined ? {} : { mergeLedger: ledger }) });
}
const reasonsOf = (work: Work) => Object.fromEntries(evaluate(work, [work], new Date('2026-10-08T12:30:00.000Z')).gates.map(gate => [gate.name, gate.reasons]));

test('unit:gates-control-plane-ledger — with observation.source control-plane the test gate waits on the merge ledger\'s trial of exactly this head on exactly this base tip and the merge gate on both its pushed event and its reconciled state; no GitHub check or mergeability reason stands', () => {
  const sha = 'a'.repeat(40), base = 'b'.repeat(40);
  const none = reasonsOf(submittedWork('control-plane'));
  assert.deepEqual(none.test, [`merge writer has not trialled ${sha.slice(0, 12)} on ${base.slice(0, 12)}`]);
  assert.ok(none.merge.includes(`merge writer has not pushed ${sha.slice(0, 12)}`), JSON.stringify(none.merge));
  assert.ok(!none.merge.some(reason => /GitHub|mergeable/.test(reason)) && !none.test.some(reason => /CI check/.test(reason)), JSON.stringify(none));
  assert.deepEqual(reasonsOf(submittedWork('control-plane', null)).test, none.test, 'a null ledger is no trial');
  const state = { key: 'GY-41', head: sha, baseTip: base, mergeSha: 'f'.repeat(40), risk: 'routine', intentAt: '2026-10-08T12:10:00.000Z', pushedAt: null, observedTip: null, refusal: null, events: 1 };
  assert.deepEqual(reasonsOf(submittedWork('control-plane', { ...state, state: 'intent' })).test, [], 'a recorded intent is the passing trial of this head on this tip');
  assert.ok(reasonsOf(submittedWork('control-plane', { ...state, state: 'intent' })).merge.includes(pushRefusal(sha)), 'trialled but not pushed');
  assert.deepEqual(reasonsOf(submittedWork('control-plane', { ...state, state: 'intent', baseTip: 'c'.repeat(40) })).test, [trialRefusal(sha, base)], 'a trial on another tip does not count');
  assert.deepEqual(reasonsOf(submittedWork('control-plane', { ...state, state: 'intent', head: 'c'.repeat(40) })).test, [trialRefusal(sha, base)], 'a trial of another head does not count');
  assert.deepEqual(reasonsOf(submittedWork('control-plane', { ...state, state: 'refused', refusal: { kind: 'merge', reason: 'tests failed on the merged tree' } })).test, [trialRefusal(sha, base)], 'a refused merge is no passing trial');
  assert.ok(reasonsOf(submittedWork('control-plane', { ...state, state: 'pushed', pushedAt: '2026-10-08T12:20:00.000Z' })).merge.includes(pushRefusal(sha)), 'pushed but not yet reconciled');
  // The fold reaches `reconciled` from an intent alone when the ledger never saw the push (merge-ledger.ts): without the pushed event's instant the merge gate still waits.
  assert.ok(reasonsOf(submittedWork('control-plane', { ...state, state: 'reconciled', pushedAt: null, observedTip: 'f'.repeat(40) })).merge.includes(pushRefusal(sha)), 'reconciled without a recorded push is no push');
  assert.ok(reasonsOf(submittedWork('control-plane', { ...state, state: 'reconciled', pushedAt: 'never', observedTip: 'f'.repeat(40) })).merge.includes(pushRefusal(sha)), 'a pushed instant that is no instant is no push');
  const reconciled = reasonsOf(submittedWork('control-plane', { ...state, state: 'reconciled', pushedAt: '2026-10-08T12:20:00.000Z', observedTip: 'f'.repeat(40) }));
  assert.deepEqual(reconciled.test, []); assert.ok(!reconciled.merge.includes(pushRefusal(sha)), JSON.stringify(reconciled.merge));
  assert.deepEqual(mergeLedgerRefusals(undefined, { sha, baseSha: base }), { test: [trialRefusal(sha, base)], merge: [pushRefusal(sha)] });
});

test('unit:gates-github-snapshot — with source undefined a pull-request-era observation is judged like any other since GY-2010: the test and merge gates read the merge ledger, and its GitHub checks and mergeability refuse nothing', () => {
  const sha = 'a'.repeat(40), base = 'b'.repeat(40);
  const snapshot = {
    ready: [],
    build: [],
    review: ['Independent approval of the current commit is required'],
    test: [trialRefusal(sha, base)],
    acceptance: ['AC-1: unit:gates needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy'],
    merge: [pushRefusal(sha)],
  };
  assert.deepEqual(reasonsOf(submittedWork(undefined)), snapshot);
  // The writer's delivery of this head opens both gates, whatever GitHub once answered.
  const delivered = { key: 'GY-41', state: 'reconciled' as const, head: sha, baseTip: base, mergeSha: 'f'.repeat(40), risk: 'routine', intentAt: '2026-10-08T12:10:00.000Z', pushedAt: '2026-10-08T12:20:00.000Z', observedTip: 'f'.repeat(40), refusal: null, events: 3 };
  assert.deepEqual(reasonsOf(submittedWork(undefined, delivered)), { ...snapshot, test: [], merge: [] });
  // GitHub's checks and mergeability, stored on an old record, change nothing.
  assert.deepEqual(reasonsOf(submittedWork(undefined, undefined, { mergeable: true, checks: [{ name: 'test', result: 'success', appId: 15368 }] })), snapshot);
  assert.deepEqual(reasonsOf(submittedWork(undefined, undefined, { mergeable: false, checks: [{ name: 'test', result: 'failure', appId: 15368 }] })), snapshot);
});

test('unit:complete-head-cli — complete GY-N EPOCH --head [SHA] sends {epoch, head} with the SHA defaulting to the worktree HEAD, and the command still reports self-verification beside the control plane\'s answer', async () => {
  const headOf = () => head;
  assert.deepEqual(completionBody(['2'], headOf), { epoch: 2, head });
  assert.deepEqual(completionBody(['2', '--head'], headOf), { epoch: 2, head });
  assert.deepEqual(completionBody(['2', '--head', staleHead], headOf), { epoch: 2, head: staleHead });
  assert.deepEqual(completionBody(['2', `--head=${staleHead}`], headOf), { epoch: 2, head: staleHead });
  assert.throws(() => completionBody(['2', '123', '--head'], headOf), /never a pull request number[^]*--head/);
  assert.throws(() => completionBody(['2', '--head', 'abc'], headOf), /40-hex commit/);
  assert.throws(() => completionBody(['2', '123', '--bogus'], headOf), /bogus/);
  // The command: the worktree's HEAD is read from the repository root, the body is posted to submit, and the answer carries selfVerification.
  const calls: { path: string; body: unknown }[] = [], printed: any[] = [];
  const worktree = join(checkout, '.graphyard', 'worktrees', 'GY-1-1');
  const context = { args: ['1', '--head'], api: async (path: string, body: unknown) => {
    if (path !== 'owner') calls.push({ path, body }); return { key: 'GY-1', submission: { epoch: 1, pr: 5 } };
  }, print: (value: unknown) => printed.push(value), repositoryRoot: () => worktree } as unknown as CliContext;
  await completeCommand.run(context, { id: 'id-1', key: 'GY-1' } as any);
  assert.deepEqual(calls, [{ path: 'work/id-1/submit', body: { epoch: 1, head } }]);
  assert.equal(printed[0].submission.pr, 5); assert.equal(printed[0].selfVerification.state, 'not-run', 'complete submits without running optional verification');
});

test('unit:sync-control-plane-no-fetch — sync reads mergeWriter from /api/status: under control-plane it fetches nothing and merges the shared refs/remotes/origin/BASE, judging only the merge (a file outside plannedFiles reports ok), for a clean tree as much as a changed one; under github or an older server without the field it fetches', async () => {
  const root = await realpath(await temporaryDirectory('sync-control-plane'));
  const cwd = process.cwd();
  try {
    const clone = join(root, 'clone'), other = join(root, 'other');
    const { origin } = await gitRepo({ root: clone, origin: true, files: { 'README.md': '# Fixture\n' } });
    const sharedTip = git(clone, 'rev-parse', 'refs/remotes/origin/main');
    git(clone, 'checkout', '-q', '-b', 'graphyard/gy-9-1');
    await commit(clone, 'src/x.ts', 'export const x = 1;\n', 'work');
    await commit(clone, 'README.md', '# Fixture\n\nOut of scope.\n', 'stray');
    // Origin moves on; the clone's refs/remotes/origin/main (the shared ref) still names the old tip.
    git(root, 'clone', '-q', origin, other);
    const moved = await commit(other, 'docs/new.md', 'new\n', 'advance'); git(other, 'push', '-q', 'origin', 'main');
    const work = { id: 'id-9', key: 'GY-9', workspaces: [{ epoch: 1, branch: 'graphyard/gy-9-1', host: 'h', path: clone, owner: 'implementer' }], lease: null };
    const run = async (status: Record<string, unknown>, args: string[] = []) => {
      const printed: any[] = [];
      await syncWork({ api: async (path: string) => { assert.equal(path, 'status'); return status; }, print: (value: unknown) => printed.push(value), base: 'http://graphyard.test', args } as unknown as CliContext, work);
      return printed[0];
    };
    process.chdir(clone);
    const controlPlaneStatus = { baseBranch: 'main', mergeWriter: { merger: 'control-plane', line: 'The control plane is the merge writer' } };
    // A commit changing README.md outside plannedFiles: sync judges only the merge, reports ok, and offers no --restore.
    const stray = await run(controlPlaneStatus);
    assert.equal(stray.fetched, false); assert.equal(stray.merged, true); assert.equal(stray.ok, true); assert.equal(process.exitCode ?? 0, 0); process.exitCode = 0;
    assert.equal(stray.refused, undefined, 'nothing is refused');
    assert.equal(stray.files, undefined, 'no out-of-scope finding is listed');
    assert.ok(!/--restore/.test(stray.next), stray.next);
    assert.match(stray.next, /^Nothing is pushed: complete GY-9 EPOCH --head submits the commit the shared object store already holds\.$/);
    const controlPlane = await run(controlPlaneStatus);
    assert.equal(controlPlane.fetched, false); assert.equal(controlPlane.merged, true); assert.equal(controlPlane.ok, true);
    assert.equal(controlPlane.baseTip, sharedTip, 'the shared ref was merged as it stood');
    assert.equal(git(clone, 'rev-parse', 'refs/remotes/origin/main'), sharedTip, 'nothing was fetched');
    assert.throws(() => git(clone, 'merge-base', '--is-ancestor', moved, 'HEAD'), 'the moved origin tip is not in HEAD');
    assert.match(controlPlane.next, /Nothing is pushed: complete GY-9 EPOCH --head/);
    assert.ok(!/Push, then/.test(controlPlane.next));
    // The control plane is the only merge writer: whatever the status says, nothing is fetched or pushed.
    for (const status of [{ baseBranch: 'main' }, { baseBranch: 'main', mergeWriter: { merger: 'github', line: null } }]) {
      const read = await run(status);
      assert.equal(read.fetched, false); assert.equal(read.baseTip, sharedTip); assert.match(read.next, /complete GY-9 EPOCH --head/);
    }
  } finally { process.chdir(cwd); }
});
