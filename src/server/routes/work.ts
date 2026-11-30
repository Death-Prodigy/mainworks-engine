import { restartWorkerVerifications, takeWorkerVerifications, finishWorkerVerification, progressWorkerVerification, workerVerificationLines } from '../worker-verification-queue.js';
import { workerVerification } from '../worker-verification.js';
import { workerVerificationTimeoutMs } from '../../merge-writer/worker-verification.js';
import { once } from '../../store/mutations.js';
import { demand, type Principal } from '../../model.js';
import { whyAndSimplestRefusal } from '../../model-boundary/work.js';
import { RenewalFault, type Command } from '../../engine.js';
import { leaseCommands } from '../../store/pools.js';
import { producerIndependenceRefusal, recordEvidenceRefusal, recordLeadViolation } from '../../delegation.js';
import { defineRoutes, parseJson, Sent, type RouteContext } from '../routes.js';
import { answerHumanDecision, answerHumanProof, listHumanRequests, requestHumanProof, recordCapacity, requestHumanDecision } from '../waits.js';
import { judgeClosedQuestion } from '../closed-question.js';
import { closeWork } from '../close.js';
import { unownedFamilySql } from '../../store/tables/work.js';
import { productScreenshotBodyLimit, readProductScreenshot, recordProductReviewByHand, recordReviewLaunch, recordReviewVerdict, renewReviewRequest } from '../review-verdict.js';
import { readTrialScreenshot } from '../trial-screenshots.js';
import { mergeRecordInput, recordMergeEvent } from '../merge-record.js';
import { save } from '../../store.js';
import { workIdByRef } from '../../store/locked-read.js';
import { itemDocument } from '../../store/bounded-snapshot.js';
import { applyPreviewRecord, previewRecordBodySchema, previewSiteByteLimit, previewSiteFileLimit } from '../../project-previews.js';
import type { Services } from '../routes.js';
import { recordInvestigatorNote } from '../investigator-note.js';
import { dispatchInvestigatorAsk, finishInvestigatorAsk, restartInvestigatorAsks, takeInvestigatorAsks } from '../investigator-ask-queue.js';
import { clearContainedFailureRecord, recordContainedFailure } from '../contained-failure.js';

/** GY-3415: the address the owner opens this install at — the address Tailscale serves it at once the host reported one (routes/team-access.ts), else the address this request reached. */
async function installAddress(context: RouteContext) {
  const report = (await context.services.engine.store.pool.query(`SELECT payload FROM events WHERE ${unownedFamilySql('team-access.')} AND kind = 'team-access.host' ORDER BY seq DESC LIMIT 1`)).rows[0]?.payload;
  return report?.url ?? `http://${context.req.headers.host}`;
}
import { hostRunLog } from '../terminal.js';
import { readTaskDiff, readTaskTimings } from '../task-evidence.js';
import { runTranscript } from '../../model/sessions.js';

/** Whether a request is a lease command (store/pools.ts `leaseCommands`), which authenticates and runs on the lease pool (GY-558). */
export const leaseCommandRequest = (method: string | undefined, pathname: string) => {
  const command = method === 'POST' ? /^\/api\/work\/[^/]+\/([a-z]+)$/.exec(pathname)?.[1] : undefined;
  return !!command && leaseCommands.has(command);
};

// Every mutating work route refuses a slice lead the same way and leaves the same
// ledger entry. Routing order decides which handler matches first; it must never
// decide whether the attempt is recorded.
const refuseLead = async ({ actor, services }: RouteContext, id: string | null, attemptedAction: string) => {
  if (actor.role !== 'slice-lead') return;
  await recordLeadViolation(services.engine.store, actor, id, attemptedAction);
  demand(false, 'Slice leads cannot perform lifecycle mutations', 403);
};

/** Work mutations: the human-only waits, the merge writer's record and every engine command. */
export const workRoutes = defineRoutes('work', [
  { method: 'POST', path: '/api/worker-verifications/restart', async handle(context) {
    return restartWorkerVerifications(context.services, context.actor, await parseJson(context));
  } },
  { method: 'POST', path: '/api/worker-verifications/take', async handle(context) {
    return takeWorkerVerifications(context.services, context.actor, await parseJson(context));
  } },
  { method: 'POST', path: '/api/worker-verifications/finish', async handle(context) {
    return finishWorkerVerification(context.services, context.actor, await parseJson(context));
  } },
  { method: 'POST', path: '/api/worker-verifications/progress', async handle(context) {
    return progressWorkerVerification(context.services, context.actor, await parseJson(context));
  } },
  { method: 'POST', path: '/api/investigator-asks/restart', async handle(context) {
    return restartInvestigatorAsks(context.services, context.actor, await parseJson(context));
  } },
  { method: 'POST', path: '/api/investigator-asks/take', async handle(context) {
    return takeInvestigatorAsks(context.services, context.actor, await parseJson(context));
  } },
  { method: 'POST', path: '/api/investigator-asks/finish', async handle(context) {
    return finishInvestigatorAsk(context.services, context.actor, await parseJson(context));
  } },
  // GY-3332: what the host's launcher has said so far about this item's verification, for `complete` to print while it waits.
  { method: 'GET', path: /^\/api\/work\/([^/]+)\/worker-verification$/, handle: async ({ actor, services }, [id]) => ({ lines: workerVerificationLines(services, actor, decodeURIComponent(id!)) }) },
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/worker-verification$/,
    async handle(context, [id]) {
      const input = await parseJson(context);
      // Upload/header limits stay unchanged. Only this reply waits for the host's
      // trial; leave a minute beyond its deadline to send the result or refusal.
      context.res.setTimeout(workerVerificationTimeoutMs + 60_000);
      return workerVerification(context.services, context.actor, decodeURIComponent(id), input);
    },
  },
  // The two waits that stall only their own item (GY-89): a human-only decision a worker records
  // (`park`) and the human answers (`answer`), and the provider capacity the loop observes
  // (`capacity`). They precede the generic route, which would read them as commands.
  { method: 'GET', path: '/api/human-requests', handle: ({ actor, services }) => listHumanRequests(services, actor) },
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/(park|answer|capacity)$/,
    async handle(context, [id, action]) {
      await refuseLead(context, id, action);
      const data = await parseJson(context), key = context.idempotencyKey(), target = decodeURIComponent(id);
      return action === 'park' ? requestHumanDecision(context.services, context.actor, target, data, key)
        : action === 'answer' ? answerHumanDecision(context.services, context.actor, target, data, key, await installAddress(context))
        : recordCapacity(context.services, context.actor, target, data, key);
    },
  },
  // Closing an item that will never be delivered: the master's or an admin's, never a worker's.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/close$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'close');
      return closeWork(context.services, context.actor, decodeURIComponent(id), await parseJson(context), context.idempotencyKey());
    },
  },
  // A closed-question proof (GY-109): the control plane asks the configured responder against the
  // bound candidate state and records the answer as evidence, never as an approval.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/closed-question$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'closed-question');
      return judgeClosedQuestion(context.services, context.actor, decodeURIComponent(id), await parseJson(context), context.idempotencyKey());
    },
  },
  // Review by risk in control-plane mode (GY-1525): the coordinator registers each reviewer launch
  // with its token hash, and the launched session posts its one verdict as that token.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/(review-launch|review-verdict)$/,
    async handle(context, [id, action]) {
      await refuseLead(context, id, action);
      const data = await parseJson(context, action === 'review-verdict' ? productScreenshotBodyLimit : undefined), key = context.idempotencyKey(), target = decodeURIComponent(id);
      return action === 'review-launch' ? recordReviewLaunch(context.services, context.actor, target, data, key) : recordReviewVerdict(context.services, context.actor, target, data, key);
    },
  },
  // GY-3428: `master review` renews a review request the loop has stopped relaunching.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/review-request$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'review-request');
      return renewReviewRequest(context.services, context.actor, decodeURIComponent(id), context.idempotencyKey());
    },
  },
  // A product review recorded by hand (GY-2989): the operator's or the loop's own verdict on a
  // user-facing feature, judged on the preview, without a launched session.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/product-review$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'product-review');
      return recordProductReviewByHand(context.services, context.actor, decodeURIComponent(id), await parseJson(context, productScreenshotBodyLimit), context.idempotencyKey());
    },
  },
  // A real-world check (GY-2986): the loop asks for it on Needs you and a person answers it with a note and any photo.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/(human-proof-request|human-proof)$/,
    async handle(context, [id, action]) {
      await refuseLead(context, id, action);
      const data = await parseJson(context, productScreenshotBodyLimit), key = context.idempotencyKey(), target = decodeURIComponent(id);
      return action === 'human-proof' ? answerHumanProof(context.services, context.actor, target, data, key) : requestHumanProof(context.services, context.actor, target, data, key);
    },
  },
  // The screenshots a product review uploaded, served to any reader of the item (its panel fetches them).
  {
    method: 'GET', path: /^\/api\/work\/([^/]+)\/product-review\/screenshots\/([^/]+)$/,
    async handle({ res, services }, [id, name]) {
      const shot = await readProductScreenshot(services, decodeURIComponent(id), decodeURIComponent(name));
      res.writeHead(200, { 'Content-Type': shot.mediaType, 'Content-Length': shot.bytes.length, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' });
      res.end(shot.bytes);
      return Sent;
    },
  },
  // The screenshots a merge trial kept of its browser cases (GY-3267), served to any reader of the item (its panel fetches them).
  {
    method: 'GET', path: /^\/api\/work\/([^/]+)\/trial-screenshots\/([^/]+)\/(before|after)$/,
    async handle({ res, services }, [id, name, side]) {
      const bytes = await readTrialScreenshot(services, decodeURIComponent(id), decodeURIComponent(name), side as 'before' | 'after');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' });
      res.end(bytes);
      return Sent;
    },
  },
  // A headless worker run's log (GY-3259): any reader of the item reads a bounded chunk from `cursor`,
  // fetched from the host that runs it through the loop's bridge, for a run one of the item's sessions names.
  {
    method: 'GET', path: /^\/api\/work\/([^/]+)\/runs\/([0-9a-f-]{36})\/log$/,
    async handle({ services, url }, [id, run]) {
      const named = await services.engine.store.pool.query(`SELECT 1 FROM work_items WHERE id = ${workIdByRef('$1')} AND document->'sessions' @> $2::jsonb`, [decodeURIComponent(id), JSON.stringify([{ transcript: runTranscript(run) }])]);
      demand(named.rowCount, 'No such run on this item', 404);
      const log = await hostRunLog(run, Math.max(0, Number(url.searchParams.get('cursor')) || 0)).catch((error: Error & { status?: number }) => demand(false, error.message, error.status ?? 503));
      demand(log, 'The host no longer holds this run', 404);
      return log;
    },
  },
  // GY-3599: the Task page's evidence, open to any reader of the item — where the trial's time went, and the change's files and diffs.
  { method: 'GET', path: /^\/api\/work\/([^/]+)\/timings$/, handle: ({ services }, [id]) => readTaskTimings(services, decodeURIComponent(id!)) },
  { method: 'GET', path: /^\/api\/work\/([^/]+)\/diff$/, handle: ({ services, url }, [id]) => readTaskDiff(services, decodeURIComponent(id!), url.searchParams.get('path')) },
  // GY-3530: a read-only investigator's answer (`ask GY-N QUESTION`), noted on the item's history; it moves no state.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/ask$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'ask');
      const input = await parseJson(context) as { boundSeconds?: number };
      const boundSeconds = typeof input?.boundSeconds === 'number' && Number.isFinite(input.boundSeconds) ? input.boundSeconds : 600;
      context.res.setTimeout((Math.min(1800, Math.max(1, boundSeconds)) + 60) * 1000);
      return dispatchInvestigatorAsk(context.services, context.actor, decodeURIComponent(id!), input);
    },
  },
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/note$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'note');
      return recordInvestigatorNote(context.services, context.actor, decodeURIComponent(id!), await parseJson(context));
    },
  },
  // GY-4120: a failed or could-not-run contained step's exact bwrap/systemd-run command and masked env.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/contained-failure$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'contained-failure');
      return recordContainedFailure(context.services, context.actor, decodeURIComponent(id!), await parseJson(context));
    },
  },
  // GY-4153: clears a recorded contained-step failure once a repair rerun passes.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/contained-failure\/clear$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'contained-failure/clear');
      return clearContainedFailureRecord(context.services, context.actor, decodeURIComponent(id!), await parseJson(context));
    },
  },
  // The merge writer's ledger (GY-1524): intent, trial, pushed, reconciled and refused, recorded by the
  // loop's coordinator identity only; a reconciliation delivers the item in the same transaction.
  {
    method: 'POST', path: /^\/api\/work\/([^/]+)\/merge-record$/,
    async handle(context, [id]) {
      await refuseLead(context, id, 'merge-record');
      // GY-1902: a running preview's record carries its built site, so the coordinator's body may be as large as a site.
      const data = await parseJson(context, context.actor.role === 'coordinator' ? previewRecordBodyLimit : undefined), target = decodeURIComponent(id);
      // GY-1902: an item preview's record rides the same coordinator route; it moves no merge state.
      if ((data as { kind?: unknown } | null)?.kind === 'preview') return recordItemPreview(context.services, context.actor, target, data, context.idempotencyKey());
      return recordMergeEvent(context.services, context.actor, target, data, context.idempotencyKey());
    },
  },
  {
    method: 'POST', path: /^\/api\/work(?:\/([^/]+)\/([a-z]+))?$/,
    async handle(context, [id, command]) {
      const { actor, services: { engine } } = context;
      const attempted = command ?? 'create';
      // Creating work names no existing item, so the refusal is recorded
      // unscoped rather than dropped for want of a ledger to append to.
      await refuseLead(context, id ?? null, attempted);
      const raw = await context.body();
      if (attempted === 'evidence' && id && actor.role !== 'worker') {
        const item = await engine.store.workDocument(id);
        const dependent = item ? producerIndependenceRefusal(actor as Principal, item, engine.principals) : null;
        if (item && dependent) {
          // An unparsable body is still a recorded refusal; the engine repeats this decision.
          let proof: unknown = null;
          try { proof = JSON.parse(raw.toString() || '{}')?.proof; } catch { proof = null; }
          await recordEvidenceRefusal(engine.store, actor, item.id, proof, dependent);
          demand(false, dependent, 403);
        }
      }
      const input = JSON.parse(raw.toString() || '{}');
      // GY-3382: every creator — master, loop, dashboard, reporter — files through this route, and each new item states why and simplest.
      const unstated = id ? null : whyAndSimplestRefusal(input);
      demand(!unstated, unstated!, 400);
      demand(attempted !== 'submit' || input?.pr === undefined, 'A submission names a commit, never a pull request number: complete GY-N EPOCH --head [SHA]');
      try { return await engine.execute(actor, attempted as Command, id ?? null, input, context.idempotencyKey()); }
      catch (error) {
        // A renewal that failed server-side says what grace its recorded fault earned (GY-558), so the supervisor keeps retrying through it.
        if (error instanceof RenewalFault) return context.send(503, { error: error.message, renewalFault: error.grace });
        throw error;
      }
    },
  },
]);

/**
 * GY-1902: the loop's record of an item's preview (project-previews.ts), by the coordinator identity
 * only, idempotent under its key, applied under the item's lock (`applyPreviewRecord`) and saved as
 * `preview.<state>`. A running record's built site is stored with it (item_preview_files), which the
 * link serves; every other preview's files of the item are deleted in the same transaction, so a
 * superseded, cancelled or failed preview serves nothing. It is the control plane's own observation:
 * never evidence, so it satisfies no proof and grants no worker or producer anything.
 */
async function recordItemPreview(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  demand(actor.role === 'coordinator', 'Only the loop\'s coordinator identity records an item\'s preview', 403);
  const { preview, site } = previewRecordBodySchema.parse(body);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  const receiptInput = mergeRecordInput(id, { kind: 'preview', preview, ...(site ? { site } : {}) });
  return services.engine.store.transaction(async (db, now) => once(db, actor, key, receiptInput, async () => {
    const work = await itemDocument(db, id); demand(work, 'Work item not found', 404);
    const refusal = applyPreviewRecord(work!, preview); demand(!refusal, refusal!, 409);
    await save(db, work!, actor.id, `preview.${preview.state}`, now, { preview: { id: preview.id, sha: preview.sha, state: preview.state, endReason: preview.endReason } });
    const serving = work!.preview?.state === 'running' ? work!.preview.id : null;
    await db.query('DELETE FROM item_preview_files WHERE work_id=$1 AND preview_id IS DISTINCT FROM $2', [work!.id, serving]);
    if (site && serving === preview.id) {
      await db.query('DELETE FROM item_preview_files WHERE preview_id=$1', [preview.id]);
      await db.query('INSERT INTO item_preview_files(preview_id,work_id,path,media_type,bytes) SELECT $1,$2,* FROM unnest($3::text[],$4::text[],$5::bytea[])',
        [preview.id, work!.id, site.map(file => file.path), site.map(file => file.mediaType), site.map(file => Buffer.from(file.content, 'base64'))]);
    }
    const result = { recorded: true, key: work!.key, kind: 'preview', preview: work!.preview };
    return result;
  }), { coordinationLock: false, itemLock: id });
}
/** The largest merge-record body the coordinator sends: a running preview's site, base64-encoded, and its record. */
const previewRecordBodyLimit = Math.ceil(previewSiteByteLimit / 3) * 4 + previewSiteFileLimit * 1024 + 64 * 1024;
