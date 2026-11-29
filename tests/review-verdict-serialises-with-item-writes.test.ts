import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { api } from './helpers/api.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { save, type Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { tokenHashOf } from '../src/server/review-verdict.js';

setRepositoryPolicy({
  ...repositoryPolicy(),
  e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } },
});

const repository = 'owner/project';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const worker: Principal = { id: 'graphyard-claude-1', role: 'worker' };
const principals = [operator, coordinator, worker];
const credentials = principals.map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;

let store: Store;
let engine: Engine;
let url: string;

useTestStore('review-verdict-serialises-with-item-writes', { repository, credentials }, ctx => {
  ({ store, engine, url } = ctx);
  engine.gitRunner = null;
});

const shaOf = (seed: string) => createHash('sha1').update(seed).digest('hex');
const BASE = shaOf('base-tip');
const freshToken = () => randomBytes(32).toString('hex');

const post = (credential: string, path: string, body: unknown, key = randomUUID()) =>
  api(url, credential, path, { method: 'POST', body, key });

function planeObservation(head: string, branch: string, pr: number) {
  const candidate = { sha: head, baseSha: BASE, pr, branch, author: worker.id };
  return observationFixture(candidate, {
    source: 'control-plane',
    protected: false,
    baseTip: BASE,
    mergeBase: BASE,
    baseTipContained: true,
    files: ['src/store/pools.ts'],
    scopeFiles: [{ path: 'src/store/pools.ts', status: 'modified', sha: shaOf(`scope:${head}`), additions: 3, deletions: 1, binary: false }],
  });
}

function hold(options: Parameters<Store['transaction']>[1], beforeRelease?: (db: Parameters<Parameters<Store['transaction']>[0]>[0], now: Date) => Promise<void>) {
  let release!: () => void;
  let held!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const taken = new Promise<void>(resolve => { held = resolve; });
  const done = store.transaction(async (db, now) => {
    held();
    await released;
    if (beforeRelease) await beforeRelease(db, now);
  }, options);
  return { taken, release, done };
}

const within = async <T>(promise: Promise<T>, ms: number) => {
  let timer!: NodeJS.Timeout;
  const pending = new Promise<'pending'>(resolve => { timer = setTimeout(() => resolve('pending'), ms); });
  try {
    return await Promise.race([promise.then(() => 'settled' as const), pending]);
  } finally {
    clearTimeout(timer);
  }
};

async function createSubmittedWithLaunch(label: string) {
  const h1 = shaOf(`${label}:h1`);
  let work = await engine.execute(operator, 'create', null, {
    type: 'bug',
    title: `Verdict lock ${label}`,
    criteria: [{ id: 'AC-1', text: 'Serialises with item writes', proofs: ['unit:works', 'e2e:fixture'] }],
  }, randomUUID());
  work = await engine.execute(operator, 'ready', work.id, {}, randomUUID());
  work = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  const branch = `graphyard/${work.key.toLowerCase()}-1`;
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'machine-a', path: `/tmp/${work.key.toLowerCase()}/${work.id}`, branch }, randomUUID());
  work = await engine.execute(worker, 'submit', work.id, { epoch: 1, head: h1 }, randomUUID(), {
    observation: planeObservation(h1, branch, 1),
  });

  const token = freshToken();
  const launched = await post(tokenOf(coordinator), `work/${work.id}/review-launch`, {
    reviewer: 'review-claude-1',
    head: h1,
    baseTip: BASE,
    tokenHash: tokenHashOf(token),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  return { work, h1, token, branch };
}

test('integration:review-verdict-serialises-with-item-writes — recordReviewVerdict waits for the item lock (by key or id) and sees updates committed by the lock holder', { timeout: 60_000 }, async () => {
  // 1. Holding the item lock (as heartbeat / per-item writers do, without the fleet lock) blocks
  //    recordReviewVerdict even when the verdict route is called by display key (GY-N).
  const first = await createSubmittedWithLaunch('lock-wait');
  const lock1 = hold({ fleetLock: false, itemLock: first.work.id });
  await lock1.taken;
  let verdict1!: ReturnType<typeof post>;
  try {
    verdict1 = post(first.token, `work/${first.work.key}/review-verdict`, {
      event: 'APPROVE',
      body: 'AC-1 met.',
      sha: first.h1,
      token: first.token,
    });
    assert.equal(await within(verdict1, 300), 'pending', 'recordReviewVerdict must wait for the item lock');
  } finally {
    lock1.release();
    await lock1.done;
  }
  const res1 = await verdict1;
  assert.equal(res1.status, 200, JSON.stringify(res1.body));
  assert.equal(res1.body.recorded, true);
  assert.equal(res1.body.sha, first.h1);

  const stored1 = (await store.workDocument(first.work.id))!;
  assert.equal(stored1.reviewLaunch?.verdict?.sha, first.h1);
  assert.equal(stored1.observation?.reviews.some(r => r.sha === first.h1 && r.state === 'APPROVED'), true);

  // 2. When the item-lock holder supersedes the candidate head before releasing the lock,
  //    the waiting verdict reads the new head and is refused in one line as stale.
  const second = await createSubmittedWithLaunch('lock-supersede');
  const h2 = shaOf('lock-supersede:h2');
  const lock2 = hold({ fleetLock: false, itemLock: second.work.id }, async (db, now) => {
    const current = (await db.query('SELECT document FROM work_items WHERE id=$1', [second.work.id])).rows[0].document as Work;
    current.candidate = { ...current.candidate!, sha: h2 };
    current.observation = planeObservation(h2, second.branch, current.candidate.pr);
    await save(db, current, worker.id, 'test.head-superseded', now);
  });
  await lock2.taken;
  let verdict2!: ReturnType<typeof post>;
  try {
    verdict2 = post(second.token, `work/${second.work.id}/review-verdict`, {
      event: 'APPROVE',
      body: 'AC-1 met.',
      sha: second.h1,
      token: second.token,
    });
    assert.equal(await within(verdict2, 300), 'pending', 'recordReviewVerdict waits for the in-flight item write');
  } finally {
    lock2.release();
    await lock2.done;
  }
  const res2 = await verdict2;
  assert.equal(res2.status, 409, JSON.stringify(res2.body));
  assert.match(res2.body.error, /Review head or diff base changed since launch; a fresh review is required/);
  assert.equal(res2.body.error.includes('\n'), false, 'stale refusal is one line');

  const stored2 = (await store.workDocument(second.work.id))!;
  assert.equal(stored2.candidate?.sha, h2, 'superseded head stays intact');
  assert.equal(stored2.reviewLaunch?.verdict, null, 'stale verdict is not recorded on the launch');
  assert.deepEqual(stored2.observation?.reviews, [], 'stale verdict is never applied to the new head');
});

test('integration:review-verdict-serialises-with-item-writes — concurrent review verdict and resubmission or rework always end with consistent item state', { timeout: 60_000 }, async () => {
  const runs = 20;
  let recordedBeforeResubmit = 0;
  let refusedAsStale = 0;

  for (let i = 0; i < runs; i++) {
    const { work, h1, token, branch } = await createSubmittedWithLaunch(`race-${i}`);
    const h2 = shaOf(`race-${i}:h2`);

    // Rework, claim epoch 2, register workspace for epoch 2. Candidate is still h1 until submit(h2) commits.
    await engine.execute(operator, 'rework', work.id, { reason: `Resubmission round ${i}`, previousWorkerStopped: true }, randomUUID());
    await engine.execute(worker, 'claim', work.id, {}, randomUUID());
    await engine.execute(worker, 'workspace', work.id, { epoch: 2, host: 'machine-a', path: `/tmp/${work.key.toLowerCase()}/${work.id}-2`, branch }, randomUUID());

    // Fire the verdict for h1 and the resubmission of h2 concurrently.
    const verdictPromise = post(token, `work/${work.id}/review-verdict`, {
      event: 'APPROVE',
      body: 'AC-1 met.',
      sha: h1,
      token,
    });
    const submitPromise = engine.execute(worker, 'submit', work.id, { epoch: 2, head: h2 }, randomUUID(), {
      observation: planeObservation(h2, branch, 2),
    });

    const [verdictRes, submitted] = await Promise.all([verdictPromise, submitPromise]);
    assert.equal(submitted.candidate?.sha, h2, `run ${i}: resubmission committed h2`);

    const final = (await store.workDocument(work.id))!;
    assert.equal(final.candidate?.sha, h2, `run ${i}: final candidate is h2`);
    assert.equal(final.observation?.reviews.some(r => r.sha === h2), false, `run ${i}: verdict for h1 is never applied to h2`);
    assert.equal(final.gates.find(g => g.name === 'review')?.passed, false, `run ${i}: review gate for h2 stays unapproved`);

    if (verdictRes.status === 200) {
      recordedBeforeResubmit++;
      assert.equal(verdictRes.body.recorded, true, `run ${i}: accepted verdict reported recorded`);
      assert.equal(verdictRes.body.sha, h1, `run ${i}: accepted verdict bound to h1`);
      assert.equal(final.reviewLaunch?.verdict?.sha, h1, `run ${i}: launch holds h1 verdict`);
    } else {
      refusedAsStale++;
      assert.equal(verdictRes.status, 409, `run ${i}: unexpected verdict status ${verdictRes.status}: ${JSON.stringify(verdictRes.body)}`);
      assert.match(verdictRes.body.error, /Review head or diff base changed since launch; a fresh review is required/);
      assert.equal(verdictRes.body.error.includes('\n'), false, `run ${i}: stale refusal is one line`);
      assert.equal(final.reviewLaunch?.verdict, null, `run ${i}: refused verdict leaves launch verdict null`);
      assert.deepEqual(final.observation?.reviews, [], `run ${i}: refused verdict leaves observation reviews empty`);
    }
  }

  assert.equal(recordedBeforeResubmit + refusedAsStale, runs, 'every run ended cleanly in one of the two valid serialised outcomes');

  // Concurrent verdict and rework on the same item: neither write is lost.
  const reworkRace = await createSubmittedWithLaunch('rework-race');
  const [verdictRes, reworked] = await Promise.all([
    post(reworkRace.token, `work/${reworkRace.work.id}/review-verdict`, {
      event: 'APPROVE',
      body: 'AC-1 met.',
      sha: reworkRace.h1,
      token: reworkRace.token,
    }),
    engine.execute(operator, 'rework', reworkRace.work.id, { reason: 'Concurrent rework', previousWorkerStopped: true }, randomUUID()),
  ]);
  assert.equal(verdictRes.status, 200, JSON.stringify(verdictRes.body));
  assert.equal(reworked.reworkRequested, true);
  const afterRework = (await store.workDocument(reworkRace.work.id))!;
  assert.equal(afterRework.reworkRequested, true, 'rework write preserved');
  assert.equal(afterRework.reviewLaunch?.verdict?.sha, reworkRace.h1, 'verdict write preserved');
  assert.equal(afterRework.observation?.reviews.some(r => r.sha === reworkRace.h1 && r.state === 'APPROVED'), true, 'observation review preserved');
});
