import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Principal } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { evaluateLandability } from '../src/model-boundary/landability.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { foldMergeLedger } from '../src/model-boundary/merge-ledger.js';
import { mergeTrialKind } from '../src/model/merge-ledger.js';
import type { Observation, Work } from '../src/model/work.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { lifecycle } from './helpers/work-lifecycle.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-1528: mode parity. One fixture item runs through evaluate (the landability verdict, and the
// engine's own submit operation below) and dispatch (the auto-dispatch reconciliation). Under the github merger its
// outputs equal the snapshot recorded on this head, so the old gates stay exactly as they were
// until their code is deleted; under the control-plane merger each switched behaviour is named.

const at = Date.parse('2030-06-01T00:00:00Z');
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const head = sha('parity-head'), base = sha('parity-base');

function fixture(source: 'control-plane' | null): Work {
  const candidate = { sha: head, baseSha: base, pr: 7, branch: 'graphyard/gy-1-1', author: 'worker' };
  const scoped = (path: string) => ({ path, status: 'modified' as const, sha: sha(path), baseSha: sha(`base:${path}`), additions: 1, deletions: 1, binary: false });
  const observation = { ...(source ? { source } : {}), candidate, checks: [{ name: 'test', result: 'success', appId: 15368 }], reviews: [], merged: false, mergeSha: null,
    mergeable: true, protected: true, files: ['src/app.ts', 'src/other.ts'], at: new Date(at).toISOString(), baseTip: base, scopeFiles: ['src/app.ts', 'src/other.ts'].map(scoped) } as unknown as Observation;
  const ledger = foldMergeLedger([
    { kind: 'merge.intent', payload: { key: 'GY-1', head, baseTip: base, mergeSha: sha('parity-merge'), risk: 'normal', at: new Date(at).toISOString() } },
    { kind: mergeTrialKind, payload: { head, baseTip: base, mergeSha: sha('parity-merge'), proofs: { 'unit:item-works': { executed: 3, failed: 0 }, 'integration:item-holds': { executed: 1, failed: 0 } } } },
  ])['GY-1'];
  return workFixture({ id: 'parity', key: 'GY-1', title: 'parity fixture', priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works', 'integration:item-holds', 'manual:item-looks', 'e2e:item-ships'] }], stage: 'build', revision: 3, epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: 'graphyard/gy-1-1', epoch: 1, owner: 'worker' }], submission: { epoch: 1, pr: 7 }, candidate,
    gates: [], createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(), stageEnteredAt: new Date(at).toISOString(),
    evidence: [{ id: 'e1', proof: 'unit:item-works', result: 'fail', trusted: true, executed: 3, skipped: 0, failed: 1, producer: 'producer-a', sha: head, baseSha: base, policyRevision: 1, at: new Date(at).toISOString() }] as never,
    autoDispatch: { review: null, history: [], producers: [{ id: 'p1', kind: 'producer', group: 'unit', proofs: ['integration:item-holds'], sha: head, baseSha: base, policyRevision: 1, requestedAt: new Date(at).toISOString(), state: 'requested', reason: 'prove it' }] } as never, observation, mergeLedger: ledger });
}

/** The fixture through evaluate and dispatch, as plain data. */
function run(source: 'control-plane' | null) {
  const work = fixture(source), now = new Date(at);
  const verdict = evaluateLandability(work, [work], now);
  const evaluate = verdict.verdict === 'refused' ? verdict.reasons : [];
  const dispatched = structuredClone(work);
  const dispatch = reconcileAutoDispatch(dispatched, [dispatched], now).map(entry => ({ event: entry.event, kind: entry.request.kind, resolution: entry.request.resolution ?? null }));
  return { evaluate, dispatch, producers: dispatched.autoDispatch!.producers.length };
}

/** The github-mode outputs, recorded on this head (GY-1528). */
const recorded = {
  evaluate: [
    { gate: 'build', reason: `AC-1: unit:item-works failed on ${head.slice(0, 12)} (trusted evidence from producer-a); the head returns to its worker before review` },
    { gate: 'acceptance', reason: 'AC-1: unit:item-works needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy' },
    { gate: 'acceptance', reason: 'AC-1: integration:item-holds needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy' },
    { gate: 'acceptance', reason: 'AC-1: manual:item-looks needs trusted passing evidence, with skipped = 0, for this candidate and policy' },
    { gate: 'acceptance', reason: 'AC-1: e2e:item-ships needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy' },
  ],
  dispatch: [
    { event: 'dispatch.requested', kind: 'review', resolution: null },
    { event: 'dispatch.satisfied', kind: 'producer', resolution: 'trusted evidence failed for unit:item-works (producer-a); the next head is requested afresh' },
  ],
  producers: 0,
};

test('unit:mode-parity-github-snapshot — under the github merger the fixture\'s evaluate and dispatch outputs equal the snapshot recorded on this head; under the control-plane merger each switched behaviour is named', () => {
  assert.deepEqual(run(null), recorded);
  const switched = run('control-plane');
  const named: Record<string, boolean> = {
    'producer evidence: the stray producer failure refuses no build': !switched.evaluate.some(entry => /trusted evidence from/.test(entry.reason)),
    'acceptance from the merge ledger trial: unit and integration proofs pass on its counts': !switched.evaluate.some(entry => /unit:|integration:/.test(entry.reason)),
    'declared manual attestations remain required at every risk level': switched.evaluate.some(entry => /manual:item-looks needs trusted passing evidence/.test(entry.reason)),
    'producer sessions: the standing request is withdrawn and none is opened': switched.producers === 0 && switched.dispatch.filter(entry => entry.kind === 'producer').every(entry => entry.event === 'dispatch.cancelled'),
  };
  for (const [behaviour, holds] of Object.entries(named)) assert.ok(holds, `control-plane behaviour ${behaviour}: ${JSON.stringify(switched)}`);
});

// ---- The engine's own submit, in both modes -------------------------------------------------------

const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'implementer', role: 'worker' };
let store: Store | undefined, fixtureRoot: string | undefined;
after(async () => { if (store) await store.close(); });

/** A coordinator-like checkout whose base holds src/app.ts and src/other.ts, and a worker head in its object store that changes both. */
async function checkoutWithHead(root: string, branch: string) {
  const { root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'src/app.ts': 'export const app = 1;\n', 'src/other.ts': 'export const other = 1;\n' }, origin: true });
  const write = async (cwd: string, files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) { await mkdir(join(cwd, path, '..'), { recursive: true }); await writeFile(join(cwd, path), text); git(cwd, 'add', '--', path); }
    git(cwd, 'commit', '-q', '-m', message);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const worktree = join(checkout, '.graphyard', 'worktrees', 'parity');
  git(checkout, 'worktree', 'add', '-q', '-b', branch, worktree);
  const changed = await write(worktree, { 'src/app.ts': 'export const app = 2;\n', 'src/other.ts': 'export const other = 2;\n' }, 'change');
  return { checkout, head: changed, baseTip: git(checkout, 'rev-parse', 'refs/remotes/origin/main') };
}

test('unit:mode-parity-github-snapshot — the engine\'s own submit of the fixture: under the control-plane merger it accepts the head the shared object store holds', async () => {
  fixtureRoot = await realpath(await temporaryDirectory('mode-parity'));

  store = await withDatabase('mode-parity'); await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  engine.baseBranch = 'main';
  const assigned = (branch: string) => lifecycle(engine, operator, { type: 'chore',  title: 'parity fixture', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works', 'e2e:fixture'] }] }, { claim: worker, pull: true, workspace: { host: 'test', path: `/w/${branch}`, branch } });

  // control-plane: the head, observed from the shared object store, is accepted.
  const branch = 'graphyard/gy-2-1';
  const repo = await checkoutWithHead(fixtureRoot, branch);
  engine.gitRunner = gitRunnerFor(repo.checkout);
  const plane = await assigned(branch);
  const submitted = await engine.execute(worker, 'submit', plane.id, { epoch: 1, head: repo.head }, randomUUID());
  assert.equal(submitted.observation?.source, 'control-plane');
  assert.deepEqual(submitted.observation?.scopeFiles?.map(file => file.path).sort(), ['src/app.ts', 'src/other.ts'], 'the observation reads the files the head changes');
  assert.deepEqual([submitted.candidate?.sha, submitted.candidate?.baseSha, submitted.submission?.epoch], [repo.head, repo.baseTip, 1], 'control-plane: the head is submitted');
});
