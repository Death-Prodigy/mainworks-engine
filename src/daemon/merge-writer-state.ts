import { z } from 'zod';
import { batchLimit, maxMergeWriterParallel } from '../master/merge-writer-settings.js';
import { mergeRefusalCauseSchema } from '../model-boundary/merge-ledger.js';
import { boundDetail } from './text.js';
/** How many queued heads, how many refusals, how many pending rework requests and how many trial-timeout records `state.mergeWriter` keeps. */
export const mergeWriterKeptQueue = 50, mergeWriterKeptRefusals = 20, mergeWriterKeptReworks = 50, mergeWriterKeptTimeouts = 50;
/** GY-2079: the trial timeouts a head is refused to rework after, counted only on trials where another queued head passed since the head's previous timeout (a timeout alone measures the host, not the merge). */
export const mergeWriterTrialTimeoutRefusals = 2;
/** How many record writes whose reply was lost `state.mergeWriter` keeps, and how many cycles one is replayed before the ledger is adopted instead (GY-1852). */
export const mergeWriterKeptUnconfirmed = 20, mergeWriterUnconfirmedReplays = 10;
const shaField = z.string().max(64), instant = z.string().max(64);
/**
 * A rework a failed trial grounds that the server has not yet confirmed (AC-3): kept until the
 * decision request succeeds or the snapshot shows the item reworked, moved to a new head or done,
 * and requested again every cycle until then. A refused head leaves the queue, so nothing but this
 * record would ask again.
 */
const pendingReworkSchema = z.object({ key: z.string().max(100), id: z.string().max(100), head: shaField, reason: z.string().max(2000), cause: mergeRefusalCauseSchema.optional(), refusedAt: instant, attempts: z.number().int().min(0).max(100_000), lastError: z.string().max(2000).nullable() }).strict();
export type PendingRework = z.infer<typeof pendingReworkSchema>;
/**
 * GY-1852: a merge record write whose reply the loop never saw (a transport failure or a 5xx): the
 * attempt and write it was sent under and its exact input, replayed next cycle under the same key.
 */
const unconfirmedRecordSchema = z.object({ key: z.string().max(100), id: z.string().max(100), attempt: z.string().max(100), write: z.number().int().min(0).max(1000),
  event: z.record(z.string(), z.unknown()), sentAt: instant, replays: z.number().int().min(0).max(100_000), lastError: z.string().max(2000) }).strict();
export type UnconfirmedRecord = z.infer<typeof unconfirmedRecordSchema>;
/** GY-2053: the newest attempt progress the writer's own summary keeps, so a multi-attempt flight keeps showing movement. */
const attemptProgressSchema = z.object({ at: instant, what: z.string().max(2000) }).strict();
/**
 * GY-2990: what a serve revert in flight is answering, persisted before its trial so a restart after
 * the push still settles it: the failing serve, the reverted merge, the revert commit and the tip it
 * was made on.
 */
const revertFlightSchema = z.object({ serve: shaField, mergeSha: shaField, revertSha: shaField, baseTip: shaField,
  failingCase: z.string().max(500), failingStep: z.string().max(2000).nullable(), failingReason: z.string().max(2000).nullable() }).strict();
export type RevertFlight = z.infer<typeof revertFlightSchema>;
/** `state.mergeWriter`: when the writer last delivered, the heads owed a merge oldest first, the merge in flight, the newest refusals, the reworks still to be confirmed, and the trial timeouts counted toward a refusal. */
export const mergeWriterStateSchema = z.object({
  trials: z.array(z.object({ mergeSha: shaField, startedAt: instant, finishedAt: instant, heads: z.array(z.object({ key: z.string(), head: shaField }).strict()),
    steps: z.array(z.object({ step: z.string(), durationMs: z.number().min(0) }).strict()) }).strict()).max(20).optional(),
  lastMergeAt: instant.nullable().default(null),
  /** GY-3881: landings that took the fast path — onto a tip that moved after their trial, with no second trial. Absent until one does. */
  untrialledLandings: z.number().int().min(0).optional(),
  queue: z.array(z.object({ key: z.string().max(100), id: z.string().max(100), head: shaField, submittedAt: instant, waitingMs: z.number().int().min(0),
    /** GY-3695: the effective priority the queue ordered the head by (absent on state written before it). */ priority: z.number().int().min(0).optional(),
    /** GY-3451: what the head waits for before its trial starts — a green base while main fails — or absent when it is due. */ waiting: z.string().max(500).optional() }).strict()).max(mergeWriterKeptQueue).default([]),
  /** The merge in flight; `attempt` identifies the flight across loop restarts, persisted before its first write. `step` (GY-2963) is where its trial is, with the instant the step began; `revert` (GY-2990) marks a serve revert. */
  inFlight: z.object({ key: z.string().max(100), id: z.string().max(100), head: shaField, startedAt: instant, attempt: z.string().max(100).optional(),
    step: z.string().max(100).optional(), stepStartedAt: instant.optional(), host: z.string().max(200).optional(), revert: revertFlightSchema.optional(),
    /** GY-3159: the head's detached trial run, whose directory the next loop adopts the run from after a restart. */
    run: z.object({ directory: z.string().max(1000), mergeSha: shaField }).strict().optional() }).strict().nullable().default(null),
  /** Every queue position the merge in flight trials at once (GY-3120 `mergeHeads`), in queue order, each with its own trial step; `inFlight` is the first. Absent while nothing merges. Up to `batchLimit` heads per trial slot (GY-3672). */
  inFlights: z.array(z.object({ key: z.string().max(100), id: z.string().max(100), head: shaField, startedAt: instant, attempt: z.string().max(100).optional(), step: z.string().max(100), stepStartedAt: instant, host: z.string().max(200).optional(),
    /** GY-3159: the head's detached trial run, whose directory the next loop adopts the run from after a restart. */
    run: z.object({ directory: z.string().max(1000), mergeSha: shaField }).strict().optional() }).strict()).max(Math.max(maxMergeWriterParallel * batchLimit, 100)).optional(),
  refusals: z.array(z.object({ key: z.string().max(100), head: shaField, reason: z.string().max(2000), cause: mergeRefusalCauseSchema.optional(), at: instant }).strict()).max(mergeWriterKeptRefusals).default([]),
  reworks: z.array(pendingReworkSchema).max(mergeWriterKeptReworks).default([]),
  /** GY-2053: the newest attempt progress — a retrial's intent, a trial verdict, a push, a reconcile — recorded beside every ledger write a flight or reconcile makes, so the movement the summary reports advances inside a long flight. Absent until a write records it. */
  progress: attemptProgressSchema.optional(),
  /** GY-2053: the writer's own motion bound, its worst case for one flight (one trial timeout plus a cycle); the owed-decision readers hold a held head inside it. Absent until the writer step first runs. */
  motionBoundMs: z.number().int().min(0).optional(),
  /** GY-2079: the heads whose merge trial timed out, kept until they leave the queue; absent until one does. `count` is the timeouts counted toward the refusal bound (only where another head passed since the previous one); `reason` is set while the bound refusal it names is still owed. */
  timeouts: z.array(z.object({ key: z.string().max(100), id: z.string().max(100), head: shaField, at: instant, count: z.number().int().min(1).max(100_000), othersPassed: z.boolean(), reason: z.string().max(2000).nullable() }).strict()).max(mergeWriterKeptTimeouts).optional(),
  /** GY-4020: while the batch gate lands a revert, the merge pushes it holds and why; absent otherwise. */
  pushHold: z.object({ reason: z.string().max(500), held: z.array(z.string().max(200)).max(100), since: instant }).strict().optional(),
  /** GY-1852: record writes whose reply was lost, replayed with their exact input before anything new starts; absent until one is. */
  unconfirmed: z.array(unconfirmedRecordSchema).max(mergeWriterKeptUnconfirmed).optional(),
  /**
   * GY-2990: the last served commit whose required cases passed, the reverts a failing serve
   * already caused (each keyed by the serve it answered, so one serve reverts once, and carrying
   * its failing case, so an owed re-land is filed whatever is served later, and never twice; a merge reverts once altogether, so a serve that still fails
   * after its revert never reverts the same merge again), and the revert held when its own
   * trial failed. Absent until the serve-revert step first runs.
   */
  serveRevert: z.object({
    lastVerified: shaField.nullable().default(null),
    /** `recorded` marks ledger-backed cache entries; unmarked legacy receipts stay on disk until migrated. */
    reverts: z.array(z.object({ recorded: z.boolean().optional(), serve: shaField, culprit: z.string().max(100), mergeSha: shaField, revertSha: shaField, reland: z.string().max(100).nullable(),
      failingCase: z.string().max(500), failingStep: z.string().max(2000).nullable(), failingReason: z.string().max(2000).nullable(), at: instant }).strict()).default([]),
    held: z.object({ recorded: z.boolean().optional(), serve: shaField, culprit: z.string().max(100), reason: z.string().max(2000), at: instant }).strict().nullable().default(null),
    /**
     * GY-2990 rework: the last revert attempt that needs another try (a trial failing only
     * where the base fails, a rejected push, a thrown trial): the failing serve, the culprit
     * merge and the tip it was tried on, with when it settled. The next attempt waits
     * `baseFailureHoldMs` like a base-held head (executor.ts GY-1834) unless the tip moves, so
     * retrials never starve the merge queue's base-failure repair.
     */
    retry: z.object({ serve: shaField, culprit: z.string().max(100), mergeSha: shaField, baseTip: shaField, reason: z.string().max(2000), at: instant }).strict().nullable().default(null),
    /**
     * GY-2990 rework: the failing serve the one-merge-reverts-once guard already answered, with
     * the baseline it was answered under — a serve still failing after its revert reads nothing
     * until either moves.
     */
    answered: z.object({ serve: shaField, lastVerified: shaField }).strict().nullable().default(null),
  }).strict().optional(),
}).strict();
export type MergeWriterState = z.infer<typeof mergeWriterStateSchema>;
export const emptyMergeWriterState = (): MergeWriterState => mergeWriterStateSchema.parse({});

const cut = <T extends string | null | undefined>(value: T, max: number): T => (typeof value === 'string' && value.length > max ? boundDetail(value, max) : value) as T;

/** Clamp every bounded free-text field of `state.mergeWriter` in place with an ellipsis so a long display label never fails a cycle's persist (GY-4212). */
export function boundMergeWriterState(writer: MergeWriterState): MergeWriterState {
  for (const entry of writer.queue) if (entry.waiting !== undefined) entry.waiting = cut(entry.waiting, 500);
  if (writer.inFlight) {
    if (writer.inFlight.step !== undefined) writer.inFlight.step = cut(writer.inFlight.step, 100);
    if (writer.inFlight.host !== undefined) writer.inFlight.host = cut(writer.inFlight.host, 200);
    if (writer.inFlight.revert) {
      writer.inFlight.revert.failingCase = cut(writer.inFlight.revert.failingCase, 500);
      writer.inFlight.revert.failingStep = cut(writer.inFlight.revert.failingStep, 2000);
      writer.inFlight.revert.failingReason = cut(writer.inFlight.revert.failingReason, 2000);
    }
  }
  for (const entry of writer.inFlights ?? []) {
    entry.step = cut(entry.step, 100);
    if (entry.host !== undefined) entry.host = cut(entry.host, 200);
  }
  for (const entry of writer.refusals) entry.reason = cut(entry.reason, 2000);
  for (const entry of writer.reworks) {
    entry.reason = cut(entry.reason, 2000);
    entry.lastError = cut(entry.lastError, 2000);
  }
  if (writer.progress) writer.progress.what = cut(writer.progress.what, 2000);
  for (const entry of writer.timeouts ?? []) entry.reason = cut(entry.reason, 2000);
  if (writer.pushHold) {
    writer.pushHold.reason = cut(writer.pushHold.reason, 500);
    writer.pushHold.held = writer.pushHold.held.slice(0, 100).map(entry => cut(entry, 200));
  }
  for (const entry of writer.unconfirmed ?? []) entry.lastError = cut(entry.lastError, 2000);
  if (writer.serveRevert) {
    for (const entry of writer.serveRevert.reverts) {
      entry.failingCase = cut(entry.failingCase, 500);
      entry.failingStep = cut(entry.failingStep, 2000);
      entry.failingReason = cut(entry.failingReason, 2000);
    }
    if (writer.serveRevert.held) writer.serveRevert.held.reason = cut(writer.serveRevert.held.reason, 2000);
    if (writer.serveRevert.retry) writer.serveRevert.retry.reason = cut(writer.serveRevert.retry.reason, 2000);
  }
  return writer;
}
