import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { proofPreview } from '../src/coordination.js';
import { neededRework } from '../src/daemon/rework.js';
import { mergeQueue } from '../src/merge-writer/executor.js';
import { trialAheadOfReviewReason } from '../src/model/merge-queue.js';
import { evaluate } from '../src/model-boundary/gates.js';
import { dueHumanProofs, humanProofRows, physicalCheckRefusal } from '../src/model/human-proof.js';
import type { HumanRequestRow } from '../src/model/human-request.js';
import { actionAccount, nextAction } from '../src/model-boundary/next-action.js';
import { lockedWork } from '../src/store/locked-read.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { api } from './helpers/api.js';

// Every filed fixture owes an E2E proof and the serve declaration its trial needs.
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-2986: a human: proof holds a head until a person's answer on Needs you proves it for that
// exact commit. Driven over a real control plane: the loop's request, the person's answer.

const H = 'a'.repeat(40), B = 'b'.repeat(40), H2 = 'd'.repeat(40), B2 = 'c'.repeat(40);
const proof = 'human:receipt-prints';
const text = 'A receipt prints on the shop printer';
const human: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const agentAdmin: Principal = { id: 'agent-admin', role: 'admin', sessionKind: 'ai' };
const loop: Principal = { id: 'graphyard-master', role: 'coordinator' };
const credentials = [human, agentAdmin, loop].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string;
useTestStore('human-proof', { credentials: credentials }, ctx => { ({ store, url } = ctx); });

const post = (principal: Principal, path: string, body: unknown, key?: string) => api(url, tokenOf(principal), path, { method: 'POST', body, key });
const rows = async (id: string) => ((await api(url, tokenOf(human), 'human-requests')).body.requests as HumanRequestRow[]).filter(row => row.id === id);
const stored = async (id: string) => {
  const work = (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
  return work;
};
const head = (sha: string) => ({ sha, baseSha: B, pr: 0, branch: 'graphyard/gy-1-1', author: 'worker-1' });
const observation = (sha: string) => observationFixture(head(sha), { source: 'control-plane', protected: false, mergeBase: B,
  files: ['docs/notes.md'], scopeFiles: [{ path: 'docs/notes.md', status: 'modified', sha: 'e'.repeat(40), additions: 1, deletions: 0, binary: false }] });
/** A submitted, observed head whose only owed thing is the person's check. */
async function submitted(key: string): Promise<Work> {
  const now = new Date().toISOString();
  const work = workFixture({ id: randomUUID(), key, title: `Item ${key}`, description: 'No user-facing change: a test item.', type: 'chore', priority: 1,
    criteria: [{ id: 'AC-1', text, proofs: [proof] }], stage: 'review', revision: 3, createdAt: now, updatedAt: now, stageEnteredAt: now, epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: 'graphyard/gy-1-1', epoch: 1, owner: 'worker-1' }], candidate: head(H), submission: { epoch: 1, pr: 0 },
    gates: [], implementers: ['worker-1'], observation: observation(H) as Work['observation'] });
  Object.assign(work, evaluate(work, [work], new Date()));
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  return work;
}
const reasons = (work: Work) => work.gates.find(gate => gate.name === 'review')!.reasons;

test('unit:human-proof-request-and-answer — create refuses a human: proof whose criterion names nothing physical', async () => {
  assert.match(physicalCheckRefusal([{ id: 'AC-1', text: 'The wording feels right', proofs: [proof] }])!, /^AC-1 names a human: proof but nothing physical/);
  assert.equal(physicalCheckRefusal([{ id: 'AC-1', text, proofs: [proof] }]), null);
  const refused = await post(human, 'work', { why: 'w', simplest: 's', title: 'Check', type: 'chore', criteria: [{ id: 'AC-1', text: 'Should we ship this', proofs: [proof, 'e2e:fixture'] }], policy: { checks: ['test'], review: true } });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /nothing physical/);
  const filed = await post(human, 'work', { why: 'w', simplest: 's', title: 'Check', type: 'chore', criteria: [{ id: 'AC-1', text, proofs: [proof, 'e2e:fixture'] }], policy: { checks: ['test'], review: true } });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  assert.deepEqual(filed.body.proofGaps, ['e2e:fixture'], 'only the E2E proof owes a producer; the person\'s check does not');
});

test('unit:human-proof-request-and-answer — the head waits at its gate with one Needs you request naming the steps and commit; a pass proves it for that commit and the item merges', async () => {
  const work = await submitted('GY-9101');
  assert.deepEqual(reasons(work), [`${proof} waits for a person's pass on Needs you for commit ${H.slice(0, 12)}`]);
  assert.equal(actionAccount(work, [work], new Date()).wait?.kind, 'human', 'the wait is a person\'s, not a review to request');
  // GY-3164: the head trials beside the person's check — the pass still gates the landing, so a
  // trial that already passed (kept on the ledger with the settle's marker) is owed nothing while
  // the review gate holds for the person.
  assert.deepEqual(mergeQueue([work], {}, Date.now()).due.map(item => item.key), ['GY-9101'], 'the head is owed its trial beside the person\'s check');
  const kept = { key: 'GY-9101', state: 'refused' as const, head: H, baseTip: B, mergeSha: H, risk: 'normal', intentAt: new Date(0).toISOString(), pushedAt: null, observedTip: null,
    refusal: { kind: 'merge' as const, reason: trialAheadOfReviewReason('GY-9101'), cause: 'ahead-of-review' as const }, trial: { head: H, mergeSha: H, proofs: {} }, events: 3 };
  assert.deepEqual(mergeQueue([work], { 'GY-9101': kept }, Date.now()).due, [], 'the person\'s pass still gates the landing');
  assert.deepEqual(dueHumanProofs(work), [proof], 'the loop owes the request');

  const body = { proof, sha: H, baseSha: B, url: 'https://preview.example/GY-9101/' };
  assert.equal((await post(loop, `work/${work.id}/human-proof-request`, body)).status, 200);
  assert.equal((await post(loop, `work/${work.id}/human-proof-request`, body)).status, 200);
  const [row, ...others] = await rows(work.id);
  assert.equal(others.length, 0, 'the same check asked again is one request');
  assert.equal(row.request.ask, text);
  assert.deepEqual(row.request.steps, [`Open ${body.url}`, `Make this check on commit ${H.slice(0, 12)}`, 'Record pass or fail with a note saying what you saw']);
  assert.match(row.request.needed, new RegExp(H));
  assert.deepEqual(dueHumanProofs(await stored(work.id)), [], 'once asked, nothing more is owed');

  const answer = { request: row.request.id, outcome: 'pass', note: 'Printed clean on the shop printer' };
  assert.equal((await post(agentAdmin, `work/${work.id}/human-proof`, answer)).status, 403, 'an agent holding an admin credential touched no device');
  const passed = await post(human, `work/${work.id}/human-proof`, answer);
  assert.equal(passed.status, 200, JSON.stringify(passed.body));
  const proven = await stored(work.id);
  assert.deepEqual(reasons(proven), [], 'the gate passes');
  assert.equal(proofPreview(proven, [], new Date()).find(entry => entry.proof === proof)?.status, 'passed');
  const [evidence] = proven.evidence;
  assert.deepEqual([evidence.sha, evidence.trusted, evidence.result, evidence.producer], [H, true, 'pass', human.id]);
  assert.equal(proven.humanProofs![0].answer!.note, answer.note);
  assert.deepEqual(mergeQueue([proven], {}, Date.now()).due.map(item => item.key), ['GY-9101'], 'the item merges');
  assert.deepEqual(await rows(work.id), [], 'the request is answered');

  // Another item merges: the same head is observed against the new base tip, and the pass still stands.
  const moved = { sha: H, baseSha: B2, pr: 0, branch: 'graphyard/gy-1-1', author: 'worker-1' };
  await store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [work.id, JSON.stringify({ ...proven, candidate: moved, observation: { ...proven.observation, candidate: moved, baseTip: B2, mergeBase: B2 } })]);
  const locked = (await store.transaction(db => lockedWork(db, [work.id]))).find(item => item.id === work.id)!;
  const snapshot = (await store.coordinationSnapshot()).work.find((item: Work) => item.id === work.id)!;
  for (const read of [await stored(work.id), locked, snapshot]) {
    const judged = { ...read, ...evaluate(read, [read], new Date()) } as Work;
    assert.deepEqual(reasons(judged), [], 'the pass binds the commit, not the base tip');
    assert.equal(proofPreview(read, [], new Date()).find(entry => entry.proof === proof)?.status, 'passed');
  }
});

test('unit:human-proof-request-and-answer — a fail returns the item to rework with the note; a new head asks again', async () => {
  const work = await submitted('GY-9102');
  await post(loop, `work/${work.id}/human-proof-request`, { proof, sha: H, baseSha: B });
  const [row] = await rows(work.id);
  const previewed = { ...await stored(work.id), preview: { state: 'running', sha: H, path: '/preview/GY-9102' } } as unknown as Work;
  assert.equal(humanProofRows(previewed, 'refused', Date.now())[0].request.steps![0], 'Open /preview/GY-9102/', 'a preview that came up after the ask is linked');
  assert.equal((await post(human, `work/${work.id}/human-proof`, { request: row.request.id, outcome: 'fail', note: 'The receipt came out blank' })).status, 200);
  const failed = await stored(work.id);
  assert.match(reasons(failed)[0], /failed a person's check.*The receipt came out blank/);
  assert.equal(nextAction(failed, [failed], new Date())?.kind, 'request-rework');
  assert.match(neededRework(failed)!.reason, /The receipt came out blank/);
  // GY-3164: the rework the failed check grounds returns the head to a worker, and the queue drops a returned head.
  assert.deepEqual(mergeQueue([{ ...failed, reworkRequested: true } as Work], {}, Date.now()).due, []);
  assert.deepEqual(dueHumanProofs(failed), [], 'the failed head is not asked again');

  const fresh = { ...failed, candidate: head(H2), observation: observation(H2) } as unknown as Work;
  Object.assign(fresh, evaluate(fresh, [fresh], new Date()));
  assert.deepEqual(reasons(fresh), [`${proof} waits for a person's pass on Needs you for commit ${H2.slice(0, 12)}`], 'the pass or fail of the old head binds no new one');
  assert.deepEqual(dueHumanProofs(fresh), [proof]);
  assert.equal(neededRework(fresh), null);
});
