import { appendEvidence } from '../model-boundary/append-evidence.js';
import { recordDispatch } from '../engine/evaluate.js';
import { once } from '../store/mutations.js';
import { createCipheriv, publicEncrypt, randomBytes, randomUUID, constants as cryptoConstants } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { activeLease, demand, operatorScopeIncludes, type Principal, type Work } from '../model.js';
import { capacityEventSchema } from '../model-boundary/capacity.js';
import { capacityRetryAt, capacitySignature, retainedExhaustions, type CapacityState, type ExhaustionRecord } from '../model/capacity.js';
import { describeHumanRequest, humanDecisionLabel, humanOnlyRefusal, humanOnlyRows, humanProofRule, humanRequestBlocker, parkRefusal, parkRule, recommendationIssues, retainedHumanRequests, type HumanOnlySubject, type HumanRequest } from '../model/human-request.js';
import { loopRegistry } from '../model/loop-presence.js';
import { humanRequestSchema } from '../model-boundary/human-request.js';
import { humanAnswerSchema } from '../model-boundary/human-answer.js';
import { resolveHumanAnswer } from '../model/human-answer.js';
import { answerableHumanProof, requestFor } from '../model/human-proof.js';
import { proofSchema } from '../model-boundary/proof.js';
import { productScreenshotBytesMax, screenshotUpload } from './review-verdict.js';
import { endAttempt, recordIntervention } from '../pipeline-speed.js';
import { save } from '../store.js';
import { eventWorkSql } from '../store/snapshot-delta.js';
import type { Services } from './routes.js';
import { decisionWork } from '../store/decision-read.js';
import { recordLimitNoticeCheck } from '../agent-registry.js';

/**
 * The two waits that must stall nothing but the item that has them (GY-89): a session whose
 * provider account ran out mid-work, and a decision only a human may make. Each is one
 * transaction under the coordination lock that ends the attempt's lease, writes typed state on
 * the item and appends history, exactly as the engine's own commands do; what follows — another
 * account, or the human's answer and the dispatch after it — is the loop's, not a master's.
 */

type Db = pg.PoolClient;
const findWork = async (db: Db, id: string): Promise<{ work: Work | undefined; all: Work[] }> => {
  const all = await decisionWork(db, [id]);
  return { work: all.find(item => item.id === id || item.key === id), all };
};
/** Re-evaluate, append the evaluation's dispatch transitions, save with history. */
async function commit(services: Services, db: Db, now: Date, work: Work, all: Work[], actor: Principal, kind: string, details: unknown) {
  services.engine.evaluate(work, all, now);
  // The engine's auto-dispatch ledger entries for this evaluation; the method is internal to the
  // engine's own transactions, and this is one of them.
  await recordDispatch(db, work, now);
  await save(db, work, actor.id, kind, now, details);
  return work;
}
/** An attempt that stops without finishing ends on the record as released, never as a silent lapse. */
async function endLease(services: Services, db: Db, work: Work, all: Work[], epoch: number, now: Date, by: string) {
  endAttempt(work, epoch, 'released', now);
  work.lease = null;
}

/** Whether the item's latest `blocked` report was written by `owner` during attempt `epoch`. */
async function blockerRecordedBy(db: Db, workId: string, epoch: number, owner: string) {
  const row = (await db.query(`SELECT actor, ${eventWorkSql()}->'epoch' AS work_epoch FROM events WHERE work_id=$1 AND kind='blocked' ORDER BY seq DESC LIMIT 1`, [workId])).rows[0];
  return !!row && row.actor === owner && Number(row.work_epoch) === epoch;
}

/**
 * A worker records the human-only decision its item needs. The same transaction ends the
 * worker's lease and parks the item, so the session exits owning nothing and no supervisor keeps
 * an item that cannot move.
 */
export async function requestHumanDecision(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  const data = humanRequestSchema.parse(body);
  const misdirected = parkRefusal(data);
  demand(!misdirected, misdirected!, 422);
  const receiptInput = { id, park: data };
  return services.engine.store.transaction(async (db, now) => once(db, actor, key, receiptInput, async () => {
    demand(actor.role === 'worker' || actor.role === 'admin', 'Worker permission required', 403);
    const { work, all } = await findWork(db, id); demand(work, 'Work item not found', 404);
    demand(work!.stage !== 'done', 'Delivered work is immutable');
    activeLease(work!, actor, data.epoch, now);
    demand(!work!.humanRequest, `${work!.key} already waits on human request ${work!.humanRequest?.id}; answer it before recording another`);
    // GY-1410: the human is told what the requester recommends, and why, first; a request without both is refused, naming the field.
    const unadvised = recommendationIssues(data);
    demand(!unadvised.length, unadvised.join('; '), 422);
    // The requester's choices are kept as they chose them; a request without any offers its kind's defaults (`requestChoices`).
    const request: HumanRequest = { id: randomUUID(), kind: data.kind, reason: data.reason, needed: data.needed, requestedBy: actor.id, epoch: data.epoch, at: now.toISOString(),
      ...(data.ask ? { ask: data.ask } : {}), ...(data.steps ? { steps: data.steps } : {}), ...(data.why ? { why: data.why } : {}), recommendation: data.recommendation,
      ...(data.choices ? { choices: data.choices } : {}), ...(data.sealTo ? { sealTo: data.sealTo } : {}) };
    work!.humanRequest = request;
    work!.blocker = describeHumanRequest(request);
    work!.blockedAt = now.toISOString();
    recordIntervention(work!, 'blocked');
    await endLease(services, db, work!, all, data.epoch, now, 'human.requested');
    return commit(services, db, now, work!, all, actor, 'human.requested', { request, decision: humanDecisionLabel[request.kind], leaseEnded: { owner: actor.id, epoch: data.epoch } });
  }));
}

/**
 * The human's answer. It is the whole resumption: a provided answer clears the request and its
 * blocker in one transaction, which leaves the item claimable, and the loop dispatches claimable
 * work on its next cycle. A decline keeps the item blocked on the owner's words. An operator
 * agent may relay those words; the owner can reverse that answer, appending history.
 */
export async function answerHumanDecision(services: Services, actor: Principal, id: string, body: unknown, key: string, install = '') {
  const data = humanAnswerSchema.parse(body);
  // The receipt's fingerprint never covers the secret, so not even its digest is stored.
  const receiptInput = { id, answer: { ...data, secret: data.secret ? 'sealed' : undefined } };
  return services.engine.store.transaction(async (db, now) => once(db, actor, key, receiptInput, async () => {
    // The rule the human surface lists this request under is the rule that refuses the answer,
    // so neither can drift from the other (model/human-request.ts `parkRule`).
    const refusal = humanOnlyRefusal(parkRule.kind, actor, undefined, data.ownerSaid);
    const { work, all } = await findWork(db, id);
    // Without a relay, the owner can still answer directly on the dashboard.
    demand(!refusal, work ? `${refusal}. The owner answers it signed in on the dashboard: ${install}/#${work.key}` : refusal!, 403);
    demand(work, 'Work item not found', 404);
    const previous = work!.humanRequests?.findLast(entry => entry.id === data.request);
    const reversing = data.reverses && previous?.answer?.ownerSaid && previous.answer.at === data.reverses;
    if (data.reverses) demand(reversing && actor.role === 'admin' && actor.sessionKind === 'human' && !work!.humanRequest, 'Only the owner can reverse the latest relayed answer; reload before answering', 409);
    const request = data.reverses && reversing ? previous : work!.humanRequest;
    demand(request, `${work!.key} has no open human-only request`, 404);
    demand(request!.id === data.request, `${work!.key}'s open request is ${request!.id}, not ${data.request}; reload before answering`);
    const resolved = resolveHumanAnswer(request!, data);
    const sealed = resolved.secret ? sealToHost(request!.sealTo!, data.secret!) : null;
    const answered: HumanRequest = { ...request!, answer: { by: actor.id, at: now.toISOString(), outcome: resolved.outcome, text: resolved.text, waitedMs: Math.max(0, now.getTime() - Date.parse(request!.at)),
      ...(data.ownerSaid ? { ownerSaid: data.ownerSaid } : {}), ...(resolved.choice ? { choice: resolved.choice, note: resolved.note } : {}), ...(sealed ? { sealed } : {}) } };
    work!.humanRequests = [...(work!.humanRequests ?? []), answered].slice(-retainedHumanRequests);
    work!.humanRequest = null;
    if (work!.blocker?.startsWith(humanRequestBlocker) || reversing) { work!.blocker = resolved.outcome === 'provided' ? null : `A human declined ${humanDecisionLabel[answered.kind]} for this item: ${resolved.text}`.slice(0, 2000); work!.blockedAt = work!.blocker ? now.toISOString() : null; }
    return commit(services, db, now, work!, all, actor, 'human.answered', { request: answered, resumed: resolved.outcome === 'provided' });
  }));
}

const humanProofRequestSchema = z.object({ proof: proofSchema, sha: z.string().regex(/^[0-9a-f]{40}$/), baseSha: z.string().regex(/^[0-9a-f]{40}$/), url: z.url({ protocol: /^https?$/ }).max(2000).optional() }).strict();
const humanProofAnswerSchema = z.object({ request: z.string().uuid(), outcome: z.enum(['pass', 'fail']), note: z.string().trim().min(1).max(1000), ownerSaid: z.string().trim().min(1).max(4000).optional(), reverses: z.string().optional(), photo: screenshotUpload.optional() }).strict();

/** Records one real-world check for an exact commit (GY-2986); the same check asked again changes nothing. */
export async function requestHumanProof(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  const data = humanProofRequestSchema.parse(body);
  const receiptInput = { id, data };
  return services.engine.store.transaction(async (db, now) => once(db, actor, key, receiptInput, async () => {
    demand(actor.role === 'admin' || actor.role === 'coordinator', 'Only the loop or an admin asks for a real-world check', 403);
    const { work, all } = await findWork(db, id); demand(work, 'Work item not found', 404);
    demand(work!.stage !== 'done', 'Delivered work is immutable');
    const criterion = work!.criteria.find(entry => !entry.bootstrap && entry.proofs.includes(data.proof));
    demand(criterion && data.proof.startsWith('human:'), `No criterion of ${work!.key} names the real-world check ${data.proof}`, 409);
    if (work!.candidate) demand(work!.candidate.sha === data.sha, `${work!.key}'s head is ${work!.candidate.sha.slice(0, 12)}, not ${data.sha.slice(0, 12)}`, 409);
    if (!requestFor(work!, data.proof, data.sha)) work!.humanProofs = [...(work!.humanProofs ?? []), { id: randomUUID(), proof: data.proof, criterion: criterion!.id, sha: data.sha, baseSha: data.baseSha, policyRevision: work!.policyRevision,
      ask: criterion!.text, steps: [...(data.url ? [`Open ${data.url}`] : []), `Make this check on commit ${data.sha.slice(0, 12)}`, 'Record pass or fail with a note saying what you saw'], at: now.toISOString(), requestedBy: actor.id, answer: null }];
    return commit(services, db, now, work!, all, actor, 'human-proof.requested', { proof: data.proof, sha: data.sha });
  }));
}

/** The person's answer: a trusted run bound to the commit, kept with their note and any photo. An operator agent may relay the person’s own words. */
export async function answerHumanProof(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  const data = humanProofAnswerSchema.parse(body);
  const receiptInput = { id, data };
  return services.engine.store.transaction(async (db, now) => once(db, actor, key, receiptInput, async () => {
    const refusal = humanOnlyRefusal(humanProofRule.kind, actor, undefined, data.ownerSaid);
    demand(!refusal, refusal!, 403);
    const { work, all } = await findWork(db, id); demand(work, 'Work item not found', 404);
    const request = work!.humanProofs?.find(entry => entry.id === data.request);
    const reversing = data.reverses && request?.answer?.ownerSaid && request.answer.at === data.reverses && actor.role === 'admin' && actor.sessionKind === 'human';
    demand(request && (!data.reverses || reversing) && answerableHumanProof(work!, reversing ? { ...request, answer: null } : request), `${work!.key} has no open real-world check ${data.request}; reload before answering`, 409);
    let photo: string | null = null;
    if (data.photo) {
      const bytes = Buffer.from(data.photo.bytes, 'base64');
      demand(bytes.length > 0 && bytes.length <= productScreenshotBytesMax && bytes.toString('base64') === data.photo.bytes, `The photo must be canonical base64 of at most ${productScreenshotBytesMax} bytes`, 400);
      photo = `human-check-${request!.id}.${data.photo.mediaType === 'image/png' ? 'png' : 'jpg'}`;
      await db.query('INSERT INTO product_review_screenshots(work_id,name,media_type,bytes) VALUES($1,$2,$3,$4)', [work!.id, photo, data.photo.mediaType, bytes]);
    }
    request!.answer = { by: actor.id, at: now.toISOString(), outcome: data.outcome, note: data.note, photo, ...(data.ownerSaid ? { ownerSaid: data.ownerSaid } : {}) };
    await appendEvidence(work!, { id: randomUUID(), proof: request!.proof, sha: request!.sha, baseSha: work!.candidate?.baseSha ?? request!.baseSha, policyRevision: request!.policyRevision, producer: actor.id, trusted: true, result: data.outcome, executed: 1, skipped: 0, at: now.toISOString() }, db);
    return commit(services, db, now, work!, all, actor, 'human-proof.answered', { proof: request!.proof, sha: request!.sha, answer: request!.answer });
  }));
}

/**
 * Seal a secret to the requesting host (GY-738): a fresh AES-256-GCM key encrypts the value and
 * the host's RSA public key wraps that key (OAEP, SHA-256), so only the host holding the private
 * key reads it (`mainworks unseal`). The value itself is never written anywhere.
 */
function sealToHost(publicKey: string, secret: string) {
  const key = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  let wrapped: Buffer;
  try { wrapped = publicEncrypt({ key: publicKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key); }
  catch { demand(false, 'The requesting host\'s key cannot seal this value; the request must be raised again', 422); throw new Error('unreachable'); }
  return Buffer.from(JSON.stringify({ alg: 'RSA-OAEP-256+A256GCM', key: wrapped.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') })).toString('base64');
}

/**
 * The items the human-only rule table judges, with the ledger the rules that need it folded in.
 * Delivered work carries nothing anyone must answer, and only the items a rule asks to read cost
 * a ledger query, so the whole surface is one bounded read (GY-102).
 */
export async function humanOnlySubjects(services: Services, work: readonly Work[]): Promise<HumanOnlySubject[]> {
  const open = work.filter(item => item.stage !== 'done');
  return open.map(item => ({ work: item }));
}

/**
 * Every open human-only action the caller may see, longest wait first: the whole surface the
 * page, `mainworks human-requests` and `master status` render — a parked decision only a human
 * may make, and every approval the server will take from the operator's own credential alone.
 */
export async function listHumanRequests(services: Services, actor: Principal) {
  const work = await services.engine.store.observationWork();
  const visible = work.filter(item => operatorScopeIncludes(actor, item));
  const now = new Date();
  return { now: now.toISOString(), requests: humanOnlyRows(await humanOnlySubjects(services, visible), loopRegistry(services.engine).live(now)?.hosts, now.getTime()) };
}

// A document recorded before GY-2874 named its spent roles `escalations`: they are dropped, and the loop records them spent again.
const capacityOf = (work: Work): CapacityState => ({ exhaustions: work.capacity?.exhaustions ?? [], spent: work.capacity?.spent ?? [] });

/**
 * What the master loop observed about provider capacity, recorded by its coordinator identity.
 *
 * `exhausted` is a session that ran out of quota mid-work: the account, the provider's notice,
 * its reset time and how the partial work was kept go into history, and — for a worker — the
 * attempt's lease ends in the same transaction, so the item is claimable on another account the
 * moment its containment settles instead of after a lease nobody renews has lapsed. `escalated`
 * is a role with no account left; `restored` withdraws it. Repeating an observation already on
 * the record changes nothing, so a loop that reports every cycle writes history once.
 */
export async function recordCapacity(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  const data = capacityEventSchema.parse(body);
  const receiptInput = { id, capacity: data };
  return services.engine.store.transaction(async (db, now) => once(db, actor, key, receiptInput, async () => {
    demand(actor.role === 'coordinator' || actor.role === 'admin', 'Coordinator permission required', 403);
    const { work, all } = await findWork(db, id); demand(work, 'Work item not found', 404);
    demand(work!.stage !== 'done', 'Delivered work is immutable');
    const capacity = capacityOf(work!);
    if (data.event === 'exhausted') {
      const { event: _event, ...report } = data;
      const same = (entry: ExhaustionRecord) => entry.role === report.role && entry.profile === report.profile && entry.account === report.account
        && (report.role === 'worker' ? entry.epoch === report.epoch : entry.requestId === report.requestId && entry.resetsAt === report.resetsAt);
      if (capacity.exhaustions.some(same)) return work!;
      let owner: string | null = null, endedBlocker: string | null = null;
      if (report.role === 'worker') {
        demand(work!.epoch === report.epoch, `Attempt ${report.epoch} is not ${work!.key}'s current attempt (${work!.epoch}); reload before reporting`);
        demand(!work!.submission || work!.submission.epoch !== report.epoch, `Attempt ${report.epoch} already submitted; nothing is left to re-queue`);
        owner = work!.lease?.epoch === report.epoch ? work!.lease.owner : work!.lastAssignment?.epoch === report.epoch ? work!.lastAssignment.owner : null;
        // GY-867: a blocker belongs to the attempt that recorded it, as a scope refusal does
        // (GY-597). It ends with that attempt only when the ledger shows this epoch's own worker
        // wrote it; a blocker anyone else set, or a human request, stays for the next attempt.
        if (report.endsBlocker && work!.lease?.epoch === report.epoch && work!.blocker && await blockerRecordedBy(db, work!.id, report.epoch, work!.lease.owner)) {
          endedBlocker = work!.blocker;
          work!.blocker = null;
          work!.blockedAt = null;
        }
        if (work!.lease?.epoch === report.epoch) await endLease(services, db, work!, all, report.epoch, now, report.cause === 'interrupted' ? 'capacity.interrupted' : 'capacity.exhausted');
      }
      const record: ExhaustionRecord = { ...report, at: now.toISOString(), owner, recordedBy: actor.id };
      // A worker that died is not a spent account: the same record, its own history entry.
      const interrupted = report.cause === 'interrupted';
      // GY-3096: a session spent on its provider's limit is held in the registry in this same transaction.
      if (!interrupted) await recordLimitNoticeCheck(db, actor, { role: report.role, work: work!.key, principal: owner, account: report.account, reason: report.reason, resetsAt: report.resetsAt }, now);
      work!.capacity = { ...capacity, exhaustions: [...capacity.exhaustions, record].slice(-retainedExhaustions) };
      return commit(services, db, now, work!, all, actor, interrupted ? 'capacity.interrupted' : 'capacity.exhausted', { exhaustion: record, ...(endedBlocker ? { endedBlocker } : {}), requeued: report.role === 'worker' ? (interrupted ? 'the attempt ended as released with its partial work on the record; the item is claimable again' : 'the attempt ended as released; the item is claimable on another account') : 'the request is launched again on another account' });
    }
    const standing = capacity.spent.find(entry => entry.role === data.role);
    if (data.event === 'spent') {
      if (standing && capacitySignature(standing.role, standing.accounts) === capacitySignature(data.role, data.accounts)) return work!;
      const spent = { role: data.role, at: now.toISOString(), accounts: data.accounts, retryAt: capacityRetryAt(data.accounts) };
      work!.capacity = { ...capacity, spent: [...capacity.spent.filter(entry => entry.role !== data.role), spent] };
      return commit(services, db, now, work!, all, actor, 'capacity.spent', { spent });
    }
    if (!standing) return work!;
    work!.capacity = { ...capacity, spent: capacity.spent.filter(entry => entry.role !== data.role) };
    return commit(services, db, now, work!, all, actor, 'capacity.restored', { role: data.role, reason: data.reason, spent: standing });
  }));
}
