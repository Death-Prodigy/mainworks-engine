import { once, record } from '../store/mutations.js';
import { recordDispatch } from '../engine/evaluate.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { demand, implementerIdentities, operatorScopeIncludes, type Principal } from '../model.js';
import { dispatchHistoryLimit, liveReviewRequest } from '../model/dispatch.js';
import { reviewLaunchKind, reviewLaunchesOf, type ControlPlaneReviewLaunch, type ControlPlaneVerdict } from '../model/post-merge-review.js';
import { reviewEvents, verdictStateOf } from '../review-post.js';
import { blockingFindings, verdictRefusal } from '../review-cap.js';
import { validateAssertionRulings } from '../model/changed-assertions.js';
import { productVerdicts, type ProductReview } from '../model/product-review.js';
import { clearContainedFailures, sanitizeContainedStep, upsertContainedFailure, type ContainedStepInput } from '../model/contained-step.js';
import { containedStepBodySchema } from './contained-failure.js';
import { save } from '../store.js';
import { decisionWork } from '../store/decision-read.js';
import { sessionView } from '../model/session-state.js';
import { recordSession } from '../model/sessions.js';
import type { Services } from './routes.js';

/**
 * GY-1525. Review verdicts through the API, for control-plane mode, where no pull request exists
 * for a GitHub review to land on.
 *
 * `POST /api/work/:id/review-launch` — the loop's coordinator identity registers the reviewer
 * session it is about to start: the reviewer principal, the head and base tip the session judges,
 * and the sha256 of the one-time verdict token the launcher wrote into the session's binding
 * (review-post.ts). The hash is kept on the item as `work.reviewLaunch`; the token itself is seen
 * only by the session. The token is also what authenticates the session's one call: the launch
 * registers it as a bearer credential for the reviewer principal, with the `reader` role, until the
 * verdict lands, the launch is refused, or it expires — so `review post` needs no Mainworks
 * credential of its own, exactly as the GitHub-mode session needs none.
 *
 * `POST /api/work/:id/review-verdict` — the session's verdict. The route verifies the token's hash,
 * binds the verdict's sha to the registered head, refuses a reviewer who implemented the item or
 * who requested the launch (recorded as `review.independence-refused`, in its own committed
 * transaction, as evidence refusals are), appends `{ reviewer, sha, state, body, submittedAt,
 * source: 'control-plane' }` to `observation.reviews` so `exactApproval` and the review gate read it
 * unchanged, re-evaluates the item, and refuses a second verdict for the same launch. A post-merge
 * launch's verdict marks the delivered item `reviewed`; the item is never reopened, and the loop
 * files its findings (dispatch/post-merge.ts). Bearer authorization reads only committed launch facts:
 * a save that fails leaves the token usable for the session's retry.
 */
const sha = z.string().regex(/^[0-9a-f]{40}$/i).transform(value => value.toLowerCase());
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
// Reviewer principal names, which may carry a bot suffix.
const identifier = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]*(?:\[bot\])?$/);
const instant = z.string().max(64).refine(value => Number.isFinite(Date.parse(value)), 'an ISO 8601 instant');
const changedAssertionSchema = z.object({ path: z.string().min(1).max(1000), line: z.number().int().positive(), before: z.string().max(1000), after: z.string().max(1000).optional() }).strict();
export const reviewLaunchBodySchema = z.object({ reviewer: identifier, head: sha, baseTip: sha, tokenHash: hex64, expiresAt: instant, postMerge: z.boolean().default(false), product: z.boolean().default(false), changedAssertions: z.array(changedAssertionSchema).max(200).optional() }).strict();
/**
 * A screenshot a product reviewer captured (GY-2989), uploaded with the verdict: the name its body's
 * `Screenshot:` line gives it and the image itself, kept by the control plane and served on the item
 * (`GET /api/work/:id/product-review/screenshots/:name`), so the panel shows what the reviewer saw.
 */
export const productScreenshotBytesMax = 2 * 1024 * 1024;
const productScreenshotsMax = 5;
export const screenshotUpload = z.object({ name: z.string().trim().min(1).max(1000), mediaType: z.enum(['image/png', 'image/jpeg']), bytes: z.string().min(4).max(Math.ceil(productScreenshotBytesMax / 3) * 4) }).strict();
type ScreenshotUpload = z.infer<typeof screenshotUpload>;
/** The body limit of a route that may carry screenshots: every one at its largest, base64, with room for the rest. */
export const productScreenshotBodyLimit = productScreenshotsMax * Math.ceil(productScreenshotBytesMax / 3) * 4 + 200_000;
const reviewVerdictBodySchema = z.object({ event: z.enum(reviewEvents), body: z.string().trim().min(1).max(65_536), sha, token: hex64, screenshots: z.array(screenshotUpload).max(productScreenshotsMax).optional() }).strict();
/** The hand-recorded product review (GY-2989): the operator or the loop's coordinator records one itself, without a launched session. */
const productReviewBodySchema = z.object({
  reviewer: identifier, sha, baseSha: sha,
  verdict: z.enum(productVerdicts),
  findings: z.string().trim().min(1).max(65_536),
  /** Each an http(s) link to an image hosted elsewhere, or an image uploaded with the verdict. */
  screenshots: z.array(z.union([z.url({ protocol: /^https?$/ }).max(2000), screenshotUpload])).max(productScreenshotsMax).default([]),
  /** GY-4120: exact failed contained step argv and masked env when a product review step failed or could not run. */
  containedStep: containedStepBodySchema.optional(),
}).strict();
/** The events each route appends with its own payload; the document save beside each is `<event>.recorded`. */
const reviewLaunchEvent = 'review.launch';
const reviewVerdictEvent = 'review.verdict';
const independenceRefusedEvent = 'review.independence-refused';
/** The event a product review's verdict is appended with (GY-2989). */
const productReviewVerdictEvent = 'product-review.verdict';
/** The screenshots a product verdict names, one `Screenshot:` line each (product-review.ts shows them on the item). */
const productScreenshots = (body: string) => body.split('\n').map(line => line.trim()).filter(line => /^Screenshot:/i.test(line)).map(line => line.replace(/^Screenshot:\s*/i, '').trim()).filter(Boolean);
const linked = (name: string) => /^https?:\/\//i.test(name);
/**
 * Keep a product verdict's uploaded screenshots in place of the item's earlier ones, and answer the
 * names the review records: each upload, and each `Screenshot:` line or listed link that is an
 * http(s) URL. A line naming a local file not uploaded is dropped — nobody could open it.
 */
async function keepProductScreenshots(db: pg.PoolClient, workId: string, uploads: ScreenshotUpload[], named: string[]): Promise<string[]> {
  await db.query("DELETE FROM product_review_screenshots WHERE work_id=$1 AND name NOT LIKE 'human-check-%'", [workId]);
  for (const upload of uploads) {
    const bytes = Buffer.from(upload.bytes, 'base64');
    demand(bytes.length > 0 && bytes.length <= productScreenshotBytesMax && bytes.toString('base64') === upload.bytes, `Screenshot ${upload.name} must be canonical base64 of at most ${productScreenshotBytesMax} bytes`, 400);
    await db.query('INSERT INTO product_review_screenshots(work_id,name,media_type,bytes) VALUES($1,$2,$3,$4) ON CONFLICT (work_id,name) DO UPDATE SET media_type=EXCLUDED.media_type, bytes=EXCLUDED.bytes', [workId, upload.name, upload.mediaType, bytes]);
  }
  return [...new Set([...uploads.map(upload => upload.name), ...named.filter(linked)])];
}
/** One stored screenshot of an item's product review, for its panel; 404 when none is kept by that name. */
export async function readProductScreenshot(services: Services, id: string, name: string): Promise<{ mediaType: string; bytes: Buffer }> {
  const row = (await services.engine.store.pool.query('SELECT s.media_type, s.bytes FROM product_review_screenshots s JOIN work_items w ON w.id=s.work_id WHERE (w.id::text=$1 OR w.document->>\'key\'=$1) AND s.name=$2', [id, name])).rows[0];
  demand(row, 'No such product review screenshot', 404);
  return { mediaType: row.media_type, bytes: row.bytes };
}
/** How long a registered launch's token stays valid at most, whatever expiry the launcher asks. */
const launchTokenBoundMs = 4 * 3_600_000;

export const tokenHashOf = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
/** The refusal when the verdict's token is not the registered launch's. */
export const tokenRefusal = 'The verdict token is not the one this launch registered; post only from the session Mainworks launched';
/** The refusal when the verdict names a commit other than the registered head. */
export const headRefusal = (sha: string, head: string) => `The verdict names ${sha.slice(0, 12)}, not the registered head ${head.slice(0, 12)} this session was launched to review; post nothing for a different commit`;
/** The refusal when a launch already holds its verdict. */
export const secondVerdictRefusal = (key: string, head: string) => `${key}'s launch for ${head.slice(0, 12)} already holds its verdict; one launch yields one verdict`;
/** The refusal recorded when the reviewer is not independent of the item. */
export const independenceRefusal = (reviewer: string, how: 'implemented' | 'requested', key: string) =>
  how === 'implemented' ? `Reviewer ${reviewer} implemented ${key}; an identity cannot independently review its own work` : `Reviewer ${reviewer} requested this review launch of ${key}; the requester of a review is never its reviewer`;

/**
 * Resolve a launch bearer from the current committed work record, including delivered items.
 * Only the original reader identity is recovered; verdict routes still enforce the launch's
 * token, head, policy binding and independence inside their write transaction.
 */
export async function launchTokenActor(services: Services, tokenHash: string): Promise<Principal | null> {
  const rows = await services.engine.store.pool.query(`
    SELECT launch FROM work_items
    CROSS JOIN LATERAL (
      SELECT value AS launch FROM jsonb_each(CASE WHEN jsonb_typeof(document->'reviewLaunches') = 'object' THEN document->'reviewLaunches' ELSE '{}'::jsonb END)
      UNION ALL
      SELECT document->'reviewLaunch'
      WHERE jsonb_typeof(document->'reviewLaunch') = 'object' AND COALESCE(jsonb_typeof(document->'reviewLaunches'), 'null') <> 'object'
    ) AS launches
    WHERE launch->>'tokenHash' = $1
      AND (launch->>'expiresAt')::timestamptz > now()
      AND launch->>'verdict' IS NULL AND launch->>'refused' IS NULL
    LIMIT 1`, [tokenHash]);
  const launch = rows.rows[0]?.launch;
  return launch ? { id: launch.reviewer, role: 'reader' } : null;
}


export async function recordReviewLaunch(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  demand(actor.role === 'coordinator', 'Only the loop\'s coordinator identity registers a reviewer launch', 403);
  const data = reviewLaunchBodySchema.parse(body);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  const receiptInput = { id, data };
  const result = await services.engine.store.transaction(async (db: pg.PoolClient, now: Date) => once(db, actor, key, receiptInput, async () => {
    const all = await decisionWork(db, [id]);
    const work = all.find(item => item.id === id || item.key === id); demand(work, 'Work item not found', 404);
    if (data.postMerge) {
      demand(!data.product, 'A product review is of a candidate head, never of a delivered merge commit', 409);
      demand(work!.stage === 'done' && work!.delivery?.mergeSha.toLowerCase() === data.head, `${work!.key} was not delivered as ${data.head.slice(0, 12)}; a post-merge review is launched on the delivered merge commit`, 409);
      demand(work!.postMergeReview === 'owed', `${work!.key} owes no post-merge review${work!.postMergeReview === 'reviewed' ? ': its verdict is recorded' : ''}`, 409);
    } else {
      demand(work!.observation?.source === 'control-plane', `${work!.key} was observed by GitHub, not the control plane; its review posts through gh`, 409);
      demand(work!.candidate?.sha.toLowerCase() === data.head, `${work!.key}'s candidate is ${work!.candidate ? work!.candidate.sha.slice(0, 12) : 'none'}, not ${data.head.slice(0, 12)}; a review is launched on the submitted head`, 409);
      // The launch binds the base the session judges (GY-2948): the candidate's merge base with the
      // base branch, as the observation records it — a file the base gained after it is never part
      // of the reviewed delta, so the tip itself is not what a review is registered against.
      const diffBase = work!.observation!.mergeBase ?? work!.observation!.candidate.baseSha;
      demand(diffBase.toLowerCase() === data.baseTip, `${work!.key}'s candidate is judged against base ${diffBase.slice(0, 12)}, not ${data.baseTip.slice(0, 12)}`, 409);
    }
    // One launch stands per review kind (code, product, post-merge): a relaunch replaces only its own kind's registration and withdraws its token.
    const expiresAt = new Date(Math.min(Date.parse(data.expiresAt), now.getTime() + launchTokenBoundMs)).toISOString();
    const launch: ControlPlaneReviewLaunch = { id: randomUUID(), reviewer: data.reviewer, requester: actor.id, head: data.head, baseTip: data.baseTip, policyRevision: work!.policyRevision, tokenHash: data.tokenHash, at: now.toISOString(), expiresAt, postMerge: data.postMerge, ...(data.product ? { product: true } : {}), ...(data.changedAssertions?.length ? { changedAssertions: data.changedAssertions } : {}), verdict: null };
    work!.reviewLaunches = { ...(work!.reviewLaunch ? { [reviewLaunchKind(work!.reviewLaunch)]: work!.reviewLaunch } : {}), ...work!.reviewLaunches, [reviewLaunchKind(launch)]: launch };
    work!.reviewLaunch = launch;
    await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES($1,$2,$3,$4)', [work!.id, actor.id, reviewLaunchEvent, JSON.stringify({ key: work!.key, ...launch })]);
    await save(db, work!, actor.id, `${reviewLaunchEvent}.recorded`, now, { launch: launch.id, reviewer: launch.reviewer, head: launch.head, postMerge: launch.postMerge });
    return { registered: true, key: work!.key, launch: launch.id, reviewer: launch.reviewer, head: launch.head, baseTip: launch.baseTip, expiresAt, postMerge: launch.postMerge };
  }), { itemLock: id });
  return result;
}

/**
 * `POST /api/work/:id/review-request` (GY-3428): `master review` renews the head's review request.
 * The standing request is cancelled and a fresh one opened for the same head, so the loop — which
 * counts sessions per request and leaves a spent one to the master — launches a reviewer for it on
 * its next cycle. Refused while a reviewer session for the head is running: that one answers it.
 */
export async function renewReviewRequest(services: Services, actor: Principal, id: string, key: string) {
  demand(['admin', 'coordinator', 'operator-agent'].includes(actor.role), 'Only the master (coordinator or operator agent) or an admin may renew a review request', 403);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  return services.engine.store.transaction(async (db: pg.PoolClient, now: Date) => once(db, actor, key, { id, renew: 'review' }, async () => {
    const all = await decisionWork(db, [id]);
    const work = all.find(item => item.id === id || item.key === id); demand(work, 'Work item not found', 404);
    demand(operatorScopeIncludes(actor, work!), 'Work item is outside this operator-agent scope', 403);
    const previous = liveReviewRequest(work!);
    demand(previous, `${work!.key} has no standing review request to renew`, 409);
    const running = (work!.sessions ?? []).filter(handle => handle.kind === 'review' && handle.state === 'running' && handle.head === previous!.sha);
    demand(!running.some(handle => sessionView(handle, now).live), `A reviewer session for ${work!.key} is running on ${previous!.sha.slice(0, 12)}; it answers the request`, 409);
    // GY-3748: a reviewer session that is not live is replaced instead of refusing `master review`.
    for (const dead of running) {
      recordSession(work!, { id: dead.id, kind: dead.kind, runtime: dead.runtime, host: dead.host, subject: dead.subject, state: 'finished',
        outcome: 'replaced by master review: the reviewer session was not live' }, actor.id, now);
    }
    const resolved = { ...previous!, state: 'cancelled' as const, resolvedAt: now.toISOString(), resolution: 'renewed by master review: the request is asked afresh' };
    work!.autoDispatch = { ...work!.autoDispatch!, review: null, history: [...work!.autoDispatch!.history, resolved].slice(-dispatchHistoryLimit) };
    await record(db, work!, actor.id, 'dispatch.cancelled', { details: { ...resolved, at: now.toISOString() } });
    services.engine.evaluate(work!, all, now);
    await recordDispatch(db, work!, now);
    await save(db, work!, actor.id, 'dispatch.renewed', now, { previous: previous!.id, requestId: work!.autoDispatch?.review?.id ?? null });
    return { renewed: true, key: work!.key, previous: previous!.id, requestId: work!.autoDispatch?.review?.id ?? null };
  }), { itemLock: id });
}

type Judged = { refusal: { reason: string; status: number } } | { result: unknown };

export async function recordReviewVerdict(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  const data = reviewVerdictBodySchema.parse(body);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  const receiptInput = { id, data };
  const engine = services.engine;
  const judged: Judged = await engine.store.transaction(async (db: pg.PoolClient, now: Date) => once(db, actor, key, receiptInput, async (): Promise<Judged> => {
    const all = await decisionWork(db, [id]);
    const work = all.find(item => item.id === id || item.key === id); demand(work, 'Work item not found', 404);
    const launches = reviewLaunchesOf(work!);
    demand(launches.length > 0, `${work!.key} has no registered reviewer launch; a control-plane verdict is posted only by the session Mainworks launched`, 409);
    const offered = Buffer.from(tokenHashOf(data.token), 'hex');
    const launch = launches.find(entry => { const registered = Buffer.from(entry.tokenHash, 'hex'); return offered.length === registered.length && timingSafeEqual(offered, registered); });
    demand(launch, tokenRefusal, 403);
    const writeLaunch = (updated: ControlPlaneReviewLaunch) => {
      work!.reviewLaunches = { ...(work!.reviewLaunch ? { [reviewLaunchKind(work!.reviewLaunch)]: work!.reviewLaunch } : {}), ...work!.reviewLaunches, [reviewLaunchKind(updated)]: updated };
      if (!work!.reviewLaunch || work!.reviewLaunch.id === updated.id) work!.reviewLaunch = updated;
    };
    demand(!launch!.verdict, secondVerdictRefusal(work!.key, launch!.head), 409);
    demand(actor.id === launch!.reviewer, `This verdict is posted as ${actor.id}, not as the registered reviewer ${launch!.reviewer}`, 403);
    demand(!launch!.refused, `${work!.key}'s launch was refused: ${launch!.refused?.reason}`, 403);
    demand(Date.parse(launch!.expiresAt) > now.getTime(), `${work!.key}'s review launch expired at ${launch!.expiresAt}; the loop launches the review again`, 403);
    demand(data.sha === launch!.head, headRefusal(data.sha, launch!.head), 409);
    demand(launch!.policyRevision === undefined || launch!.policyRevision === work!.policyRevision, 'Review policy changed since launch; a fresh review is required', 409);
    if (!launch!.postMerge) {
      // GY-3684: a product review stands for the head it judged; main moving on while it is in flight does not discard its verdict.
      if (launch!.product) {
        demand(work!.candidate?.sha === launch!.head, 'Review head changed since launch; a fresh review is required', 409);
      } else {
        demand(work!.candidate?.sha === launch!.head && (work!.observation?.mergeBase ?? work!.candidate?.baseSha) === launch!.baseTip, 'Review head or diff base changed since launch; a fresh review is required', 409);
      }
    }
    // Independence is identity: the reviewer is none of the item's implementers and not the launch's requester.
    const how = implementerIdentities(work!).includes(launch!.reviewer) ? 'implemented' : launch!.reviewer === launch!.requester ? 'requested' : null;
    if (how) {
      const reason = independenceRefusal(launch!.reviewer, how, work!.key);
      writeLaunch({ ...launch!, refused: { at: now.toISOString(), reason } });
      await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES($1,$2,$3,$4)', [work!.id, actor.id, independenceRefusedEvent, JSON.stringify({ key: work!.key, launch: launch!.id, reviewer: launch!.reviewer, requester: launch!.requester, head: launch!.head, how, reason })]);
      await save(db, work!, actor.id, `${independenceRefusedEvent}.recorded`, now, { launch: launch!.id, reviewer: launch!.reviewer, how, reason });
      return { refusal: { reason, status: 403 } };
    }
    const state = verdictStateOf(data.event), submittedAt = now.toISOString();
    // A product launch's verdict is the item's product review (GY-2989): approved, changes requested
    // or rejected, recorded on `work.productReview` — never as a code review on the observation.
    const product = !!launch!.product;
    demand(product || !data.screenshots?.length, 'Only a product review uploads screenshots', 409);
    if (product) demand(data.event !== 'COMMENT', 'A product review is approved, changes requested, rejected or could not run; it posts no COMMENT', 409);
    else if (data.event === 'REJECT' || data.event === 'COULD_NOT_RUN') demand(false, `${data.event} is a product review verdict; a code review posts APPROVE, REQUEST_CHANGES or COMMENT`, 409);
    // GY-3641: a code review rules on every criterion and names where a change request blocks.
    const unruled = product ? null : verdictRefusal(data.event, data.body, (work!.criteria ?? []).map(criterion => criterion.id));
    demand(!unruled, `Verdict not recorded: ${unruled}`, 422);
    if (!product && data.event === 'APPROVE' && launch!.changedAssertions?.length) {
      const assertionRefusal = validateAssertionRulings(data.body, launch!.changedAssertions);
      demand(!assertionRefusal, assertionRefusal ?? '', 422);
    }
    const productVerdict: ProductReview['verdict'] | null = product ? data.event === 'APPROVE' ? 'approved' : data.event === 'REQUEST_CHANGES' ? 'changes-requested' : data.event === 'COULD_NOT_RUN' ? 'could-not-run' : 'rejected' : null;
    // Every verdict carries the base its session judged (GY-2948 AC-2): the launch's baseTip, the
    // head's merge base with the base branch, so the verdict itself — in the ledger event, the
    // observation.reviews entry and the launch's verdict record — says which commits were in scope,
    // even after a relaunch replaces the launch record.
    const baseSha = launch!.baseTip, policyRevision = work!.policyRevision;
    const inserted = await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES($1,$2,$3,$4) RETURNING seq', [work!.id, actor.id, product ? productReviewVerdictEvent : reviewVerdictEvent, JSON.stringify({ key: work!.key, launch: launch!.id, reviewer: launch!.reviewer, sha: data.sha, state, event: data.event, body: data.body, submittedAt, postMerge: launch!.postMerge, product, source: 'control-plane', baseSha, policyRevision })]);
    const reviewId = Number(inserted.rows[0]?.seq);
    const verdict: ControlPlaneVerdict = { reviewer: launch!.reviewer, sha: data.sha, state, body: data.body, submittedAt, source: 'control-plane', reviewId, baseSha, policyRevision };
    // The verdict stands where GitHub's review would: `exactApproval` finds an APPROVED of the exact
    // candidate head by someone other than its author, and the review gate reads a change request.
    // Every verdict carries its body; a change request also carries its BLOCKING findings, as a
    // GitHub change request's observation does (github.ts).
    const observation = work!.observation;
    if (!product && observation) {
      if (work!.formalReviewResetRequired && !work!.formalReviewBaseline && work!.candidate) {
        work!.formalReviewBaseline = {
          pr: work!.candidate.pr,
          policyRevision: work!.policyRevision,
          reviewIds: (observation.reviews ?? []).map(r => r.id).filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
        };
      }
      observation.reviews = [...(observation.reviews ?? []), { reviewer: launch!.reviewer, sha: data.sha, state, id: reviewId, submittedAt, body: data.body, baseSha, policyRevision, ...(state === 'CHANGES_REQUESTED' ? { blocking: blockingFindings(data.body) } : {}), source: 'control-plane' } as (typeof observation.reviews)[number]];
      observation.reviewIds = [...(observation.reviewIds ?? []), reviewId];
    }
    writeLaunch({ ...launch!, verdict });
    if (product) work!.productReview = { sha: launch!.head, baseSha, verdict: productVerdict!, reviewer: launch!.reviewer, findings: data.body, screenshots: await keepProductScreenshots(db, work!.id, data.screenshots ?? [], productScreenshots(data.body)), at: submittedAt };
    if (product && productVerdict !== 'could-not-run') work!.containedFailures = clearContainedFailures(work!.containedFailures, 'review');
    if (launch!.postMerge) work!.postMergeReview = 'reviewed';
    if (work!.stage !== 'done') {
      engine.evaluate(work!, all, now);
      await recordDispatch(db, work!, now);
    }
    await save(db, work!, actor.id, `${product ? productReviewVerdictEvent : reviewVerdictEvent}.recorded`, now, { launch: launch!.id, reviewer: launch!.reviewer, sha: data.sha, state, reviewId, postMerge: launch!.postMerge, product });
    return { result: { recorded: true, key: work!.key, launch: launch!.id, reviewId, state: product ? productVerdict : state, sha: data.sha, reviewer: launch!.reviewer, stage: work!.stage, postMerge: launch!.postMerge, product } };
  }), { itemLock: id });
  if ('refusal' in judged) demand(false, judged.refusal.reason, judged.refusal.status);
  return (judged as { result: unknown }).result;
}

/**
 * GY-2989: the operator's or the loop's coordinator hand-recorded product review — the same record
 * a launched product reviewer's verdict writes, without a launch, for a review given outside a
 * session. The reviewer must be independent of the item, and a head the item already holds as its
 * candidate is the only head a review may name against it; a fresh item records the named head, the
 * one its preview was walked on. One product review stands per item: the newest verdict replaces the
 * standing one.
 */
export async function recordProductReviewByHand(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  demand(actor.role === 'admin' || actor.role === 'coordinator', 'Only an admin or the loop\'s coordinator records a product review by hand; product review is not waived for a static page', 403);
  const data = productReviewBodySchema.parse(body);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  const receiptInput = { id, data };
  return services.engine.store.transaction(async (db: pg.PoolClient, now: Date) => once(db, actor, key, receiptInput, async () => {
    const all = await decisionWork(db, [id]);
    const work = all.find(item => item.id === id || item.key === id); demand(work, 'Work item not found', 404);
    demand(!implementerIdentities(work!).includes(data.reviewer), independenceRefusal(data.reviewer, 'implemented', work!.key), 403);
    if (work!.candidate) demand(work!.candidate.sha.toLowerCase() === data.sha, `${work!.key}'s candidate is ${work!.candidate.sha.slice(0, 12)}, not ${data.sha.slice(0, 12)}; a product review names the head it judged`, 409);
    const submittedAt = now.toISOString();
    const uploads = data.screenshots.filter((entry): entry is ScreenshotUpload => typeof entry !== 'string');
    const named = [...data.screenshots.filter((entry): entry is string => typeof entry === 'string'), ...productScreenshots(data.findings)];
    const productReview: ProductReview = { sha: data.sha, baseSha: data.baseSha, verdict: data.verdict, reviewer: data.reviewer, findings: data.findings, screenshots: await keepProductScreenshots(db, work!.id, uploads, named), at: submittedAt };
    await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES($1,$2,$3,$4)', [work!.id, actor.id, productReviewVerdictEvent, JSON.stringify({ key: work!.key, reviewer: data.reviewer, sha: data.sha, baseSha: data.baseSha, verdict: data.verdict, by: actor.id })]);
    work!.productReview = productReview;
    if (data.containedStep) {
      work!.containedFailures = upsertContainedFailure(work!.containedFailures, sanitizeContainedStep({ ...data.containedStep, sha: data.containedStep.sha ?? data.sha } as ContainedStepInput, work!.key, submittedAt));
    } else if (data.verdict !== 'could-not-run') {
      work!.containedFailures = clearContainedFailures(work!.containedFailures, 'review');
    }
    if (work!.stage !== 'done') {
      services.engine.evaluate(work!, all, now);
      await recordDispatch(db, work!, now);
    }
    await save(db, work!, actor.id, `${productReviewVerdictEvent}.recorded`, now, { reviewer: data.reviewer, sha: data.sha, verdict: data.verdict });
    return { recorded: true, key: work!.key, verdict: data.verdict, sha: data.sha, reviewer: data.reviewer, stage: work!.stage };
  }), { itemLock: id });
}
