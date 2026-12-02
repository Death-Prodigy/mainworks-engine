import { loopStateClient, migrateLoopFile, ledgerSnapshot, reapplyChanges, saveLedger } from './loop-state.js';
import { Refusal } from './model/refusal.js';
import { atomicPrivateWrite, readCredentialFile } from './private-file.js';
import { writeFailure } from './disk-space.js';
import { postDeployReviewSection, singleCaseReviewSection, criteriaVerdictRule, reviewStandard, reviewStandards, type ReviewCriterion } from './review-prompt.js';
export type { ReviewCriterion };
import { extractChangedAssertions, type ChangedAssertion } from './model/changed-assertions.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, basename, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { consentAnswerSchema } from './consent-prompt.js';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { acknowledgeLaunch, acknowledgementMs, deliverPrompt, launcherCoordinatorRoot, markReprompted, readSessionScreen, screenDigest, sessionConfinement, sessionWords, settlementDue, settlementReason, type PromptDelivery, type StartBounds, type RequestDelivery } from './master/launch.js';
import { accountLaunch, NoHealthyAccountError, profileAccount, recordObservedExhaustion, agentLaunchPlan, onSelectedSession, registrySessionOf, selectAccount, sharedGitDirectory } from './master/environments.js';
import { allocateManagedCheckout, lockfiles, settleCheckout, shareDependencies } from './master/worktrees.js';
import { containedInstall, npmCiEnvironment } from './cli/test-isolation.js';
import { buildArgv, declaredBuildArgv, installArgv, packageManager } from './package-manager.js';
import { LauncherUnavailableError, loadMasterConfig, loadStoredMasterConfig } from './master/config.js';
import { closeHerdrPane, type HerdrAgent } from './master/herdr.js';
import { holdRepeatedLimitAccount } from './master/launch-account.js';
import { prepareSessionHarness, sessionSlotsGrant } from './master/harness.js';
import { defaultReviewerProfile, profileConcurrency, reviewerProfileSchema, runtimeLoginHomes, selectReviewerProfile, sessionAgentName, type MasterConfig, type ReviewerProfile } from './master/profiles.js';
import { credentialMaskFor, insideMasterConfinement, reviewerCredentialDirectory, type CredentialMask } from './master/confinement.js';
import { moveOffLoggedOutAccount } from './master/logged-out.js';
import { underTestRunner } from './runtime-environment.js';
import { runtimeSandboxes, sessionWritablePaths, verifyWorkerSandbox, type SandboxExec } from './worker-sandbox.js';
import { withVerificationPath } from './master/verification-slots.js';
import { findingLocation } from './review-cap.js';
import { postReview, verdictStateOf, writeReviewBinding } from './review-post.js';
import { defaultHeadlessExec, jsonAnswer, liveSessionHosts, startHeadlessSession, type HeadlessAdopter, type HeadlessExec } from './headless-session.js';
import { liveRun } from './runner/registry.js';
import { lostRunReason } from './producer.js';
import { liveSessions, type AgentRegistry } from './model/registry.js';
import type { FleetProbe } from './fleet.js';
import { implementerIdentities, type Work } from './model.js';
import { dataDirectory, removeSessionCheckout, type FilesystemProbe, type SessionCheckout } from './install/worktree-root.js';
import { behindBaseHold, liveReviewRequest } from './model/dispatch.js';
import { paneAlreadyGone, sessionReported, withPaneGone } from './request-settlement.js';
import { projectMemoryDigest, type ProjectMemory } from './model/project-memory.js';
import { readVerificationMaps, verificationMapDigest, type VerificationMap } from './verification-maps.js';
import { namedPaths } from './model/documentation-glob.js';
import { readProjectMemory } from './project-memory.js';
import { conflictingVerdictStates } from './model/review-conflict.js';
import { reviewLaunchKind, reviewLaunchesOf, type ControlPlaneReviewLaunch } from './model/post-merge-review.js';
import { resolveRepositoryPolicy } from './model-boundary/repository-policy.js';
import { type E2eServe, policySections } from './model/repository-policy.js';
import { servingReport } from './deploy-watch.js';
import { serveReviewHead, stopReviewServe } from './review-serve.js';
import { runEnvironment } from './runner/pi.js';
import { browserInstallCommand, browserToolName, provisionBrowserTool } from './browser-tool.js';
import { endRegistrySessionById } from './master/registry-slot.js';
import { stateDirectory } from './install/layout.js';
import { remoteSessionHost } from './remote-session.js';
import { freePort } from './serve-app.js';
import { containedStepOf, type ContainedStepInput } from './model/contained-step.js';
import { postContainedStepFailure, preparedContainedStepPayload } from './contained-failure-client.js';

const sha40 = z.string().regex(/^[0-9a-f]{40}$/i);
/** The most BLOCKING lines of a post-merge verdict that are each filed as their own follow-up item (GY-1525 AC-4). */
export const postMergeFindingsMax = 100;
export const reviewRecordSchema = z.object({
  id: z.string().uuid(),
  key: z.string().min(1).max(40),
  pr: z.number().int().positive(),
  sha: sha40, baseSha: sha40, policyRevision: z.number().int().nonnegative(),
  /** GY-3990: the control plane's revision of this record; a save is applied only onto the revision it read. */
  revision: z.number().int().nonnegative().optional(),
  /** The Herdr session name: the profile's fixed agent name, or one derived per request when the profile runs several sessions (GY-107, sessionAgentName). */
  profile: z.string().min(1).max(80), agentName: z.string().min(1).max(120),
  headless: z.object({ id: z.string(), kind: z.string(), reason: z.string().optional() }).optional(),
  pane: z.string().min(1).max(200).nullable(), sessionDirectory: z.string().min(1),
  requestedAt: z.string().min(1).max(40), tokenExpiresAt: z.string().min(1).max(40),
  // The control plane's review request this session answers (autoDispatch.review.id); a launch
  // by hand records none. One session per request id is what makes automatic dispatch idempotent.
  requestId: z.string().min(1).max(64).optional(),
  /** Which launch for the request this is: a failed or expired session is relaunched as the next attempt. */
  attempt: z.number().int().min(1).max(50).optional(),
  /** The agent registry session the launch was chosen under (GY-205): ended once this record settles, so the role's slot frees with it. */
  session: z.string().min(1).max(200).optional(),
  /** The agent registry account the launch ran on (GY-3748): skipped when a non-live review relaunches. */
  account: z.string().min(1).max(120).optional(),
  /** When the loop saw the control plane no longer request `requestId`; until then the record is pinned (retainSessionRecords). */
  requestClosedAt: z.string().min(1).max(40).optional(),
  /** When the loop saw `sha` stop being the undelivered candidate of `key`; until then a record with a verdict is pinned (retainSessionRecords). */
  headReleasedAt: z.string().min(1).max(40).optional(),
  state: z.enum(['pending', 'completed', 'expired', 'cancelled', 'failed']),
  /** When Herdr first reported the session finished or blocked without a verdict. */
  idleSince: z.string().min(1).max(40).optional(),
  /**
   * GY-3164: when the session's output last changed, for the silence bound of a session that
   * reports running yet has posted no verdict — armed at the first screen read, reset by any
   * change — with the digest of that screen (`silentScreen`).
   */
  silentSince: z.string().min(1).max(40).optional(),
  silentScreen: z.string().min(1).max(64).optional(),
  /** How the request reached the session: on its command line, or as a paste for a runtime without that contract (GY-93). */
  delivery: z.enum(['request', 'paste']).optional(),
  /** The first-run consent prompts the launcher answered before the session took its request, with the option it chose (GY-130). */
  consent: z.array(consentAnswerSchema).max(8).optional(),
  /** Acknowledgement of the request, judged by the loop (acknowledgeLaunch): when sustained activity was seen, when it was re-prompted once, and the observation window. */
  acknowledgedAt: z.string().min(1).max(40).optional(),
  repromptedAt: z.string().min(1).max(40).optional(),
  activeSince: z.string().min(1).max(40).optional(),
  screen: z.string().min(1).max(64).optional(),
  verdict: z.object({ state: z.string().min(1).max(40), reviewer: z.string().min(1).max(100), reviewId: z.number().int().positive(), submittedAt: z.string().min(1).max(40) }).optional(),
  closedAt: z.string().min(1).max(40).optional(),
  closeFailure: z.string().min(1).max(500).optional(),
  /** How many times the settled-pane sweep tried to close this settled session's pane (GY-1072); it stops at `settledCloseAttempts`. */
  closeAttempts: z.number().int().min(1).max(50).optional(),
  /** Why a session ended without a verdict: the head it was reviewing is no longer the candidate, or it stopped without one. */
  resolution: z.string().min(1).max(900).optional(),
  /** The session directory under the managed worktree root; removed when the session resolves. */
  checkout: z.string().min(1).max(1200).optional(),
  /** GY-3662: the detached review-serve directory, stopped when the review session ends. */
  serve: z.string().min(1).max(1200).optional(),
  /** Why the checkout could not be removed at settlement. */
  checkoutFailure: z.string().min(1).max(500).optional(),
  /**
   * The launch that reserved this record has not yet confirmed its runtime started (GY-124). A
   * session is recorded before its runtime starts, so no session can review without a record;
   * the launcher fills in the pane and clears this once the runtime is up, or removes the record
   * when nothing was started.
   */
  launching: z.literal(true).optional(),
  criteriaOnly: z.literal(true).optional(),
  /** Authoritative task inputs carried by this launch, retained verbatim for its retry. */
  reviewInputs: z.object({
    criteria: z.array(z.object({ id: z.string(), text: z.string(), proofs: z.array(z.string()) })),
    scenarioRequirements: z.array(z.object({ proof: z.string(), revision: z.number(), environment: z.string(), hash: z.string() })),
  }).optional(),
  /** The review history the launch prompt was built from (GY-167, reviewHistory): the head last reviewed, and the changes-requested rounds before this one. */
  reviewRound: z.object({ previousHead: sha40.optional(), changesRequested: z.number().int().nonnegative(),
    /** The findings verbatim of the change request the prompt deltas from (GY-1988), when the item's observation — not the ledger, which keeps no body — holds that round: the re-review opens with one Earlier: line per finding. */
    earlierFindings: z.array(z.string().min(1).max(300)).max(10).optional(),
  }).strip().optional(),
  /** Control-plane mode (GY-1525): the verdict posts to the API, bound by a one-time token whose sha256 alone is kept here, under the launch the control plane registered. */
  mode: z.literal('control-plane').optional(),
  verdictTokenHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  launch: z.string().min(1).max(64).optional(),
  /** A post-merge review (GY-1525): `sha` is the delivered merge commit and `baseSha` its first parent. */
  postMerge: z.literal(true).optional(),
  /** A product review (GY-2989, GY-3684): bound to the head and policy revision, not the base tip. */
  product: z.literal(true).optional(),
  /** What the loop did with a post-merge verdict: the follow-up item filed per BLOCKING finding, the nits kept in project memory, and a filing failure to retry. `memory` is set only once the write succeeds so a failed write stays retryable. */
  postMergeFollowUps: z.object({ at: z.string().min(1).max(40), filed: z.array(z.object({ key: z.string().min(1).max(40), finding: z.string().min(1).max(300), index: z.number().int().min(0).optional() }).strict()).max(postMergeFindingsMax), through: z.number().int().min(0).optional(), pending: z.number().int().min(1).optional(), memory: z.number().int().min(0).optional(), failure: z.string().min(1).max(500).optional() }).strict().optional(),
}).strip();
export type ReviewRecord = z.infer<typeof reviewRecordSchema>;
export const reviewLedgerSchema = z.object({ version: z.literal(1), reviews: z.array(reviewRecordSchema).default([]) }).strict();
export type ReviewLedger = z.infer<typeof reviewLedgerSchema>;
/** Only unreferenced terminal records are reaped; active sessions have no storage capacity limit. */
export const sessionLedgerRetention = 50;
export const terminalSessionStates = ['completed', 'failed', 'cancelled', 'expired'] as const;
/** `idleGraceMs`: how long a session Herdr reports finished, blocked or gone is given before its record is failed. */
export interface SessionLedgerSpec { name: string; path: string; role: 'reviewer' | 'producer'; idleGraceMs: number }
export const reviewLedgerSpec: SessionLedgerSpec = { name: 'review ledger', path: '.graphyard/reviews.json', role: 'reviewer', idleGraceMs: 5 * 60_000 };
type LedgerRecord = { state: string; requestedAt: string; closedAt?: string; requestId?: string; requestClosedAt?: string; headReleasedAt?: string; key?: string; sha?: string; verdict?: unknown };
const live = (record: LedgerRecord) => !(terminalSessionStates as readonly string[]).includes(record.state);
/** The terminal records something still reads: those of an open request, and verdicts a session of the same head, pending or relaunched, checks against. */
export function pinnedSessionRecords<T extends LedgerRecord>(records: T[]): Set<T> {
  const pendingHeads = new Set(records.filter(live).map(record => `${record.key}@${record.sha}`));
  return new Set(records.filter(record => !live(record) && (!!record.requestId && !record.requestClosedAt || !!record.verdict && (!record.headReleasedAt || pendingHeads.has(`${record.key}@${record.sha}`)))));
}

/**
 * After a launch whose record could not be written, stop the pane it created. When Herdr cannot
 * confirm the pane closed, the refusal says so — naming the pane and the agent name it still holds —
 * so a session with no ledger record is never reported as removed; the caller keeps its checkout.
 * Returns whether the pane is gone (or never existed).
 */
export async function unrecordedPaneStopped(error: unknown, pane: string | undefined, tab: string | undefined, agentName: string, stop: () => void | Promise<void>): Promise<boolean> {
  if (!pane && !tab) return true;
  try { await stop(); return true; }
  catch (cleanup) {
    if (error instanceof Error) error.message += `; Herdr could not confirm the created pane ${pane ?? tab} closed (${cleanup instanceof Error ? cleanup.message.split('\n')[0] : String(cleanup)}), so agent ${agentName} may still be running with no ledger record: close that pane in Herdr before relaunching`;
    return false;
  }
}

/** Keep live and referenced records and the latest settled records for diagnostics. */
export function retainSessionRecords<T extends LedgerRecord>(records: T[]): T[] {
  const pinned = pinnedSessionRecords(records);
  const terminal = records.filter(record => !live(record) && !pinned.has(record))
    .sort((a, b) => Date.parse(b.closedAt ?? b.requestedAt) - Date.parse(a.closedAt ?? a.requestedAt));
  const kept = new Set(terminal.slice(0, sessionLedgerRetention));
  return records.filter(record => live(record) || pinned.has(record) || kept.has(record));
}
/**
 * Marks the terminal records whose request the control plane no longer holds open — answered,
 * withdrawn, superseded, or its item done or gone — and the verdicts whose head is no longer the
 * item's undelivered candidate, so a later write may reap them. Only a work snapshot can say so;
 * without one nothing is released and the records stay pinned.
 */
export function releaseClosedRequests(records: LedgerRecord[], work: Work[], now: Date) {
  let released = 0;
  for (const record of records) {
    if (live(record)) continue;
    const item = work.find(candidate => candidate.key === record.key);
    if (record.requestId && !record.requestClosedAt) {
      const open = !!item && item.stage !== 'done' && [item.autoDispatch?.review ?? null, item.autoDispatch?.product ?? null, ...(item.autoDispatch?.producers ?? [])].some(request => !!request && request.id === record.requestId && request.state === 'requested');
      if (!open) { record.requestClosedAt = now.toISOString(); released++; }
    }
    const current = !!item && item.stage !== 'done' && !item.observation?.merged && item.candidate?.sha === record.sha;
    if (record.verdict && !record.headReleasedAt && !current) { record.headReleasedAt = now.toISOString(); released++; }
  }
  return released;
}

export async function readReviewLedger(root: string): Promise<ReviewLedger> {
  const client = await loopStateClient(root);
  await migrateLoopFile(client, 'reviews', resolve(stateDirectory(root), 'reviews.json'), value => reviewLedgerSchema.parse(value).reviews);
  const reviews = (await client.read('reviews')).map(record => reviewRecordSchema.parse(record));
  return ledgerSnapshot({ version: 1, reviews }, reviews);
}
/**
 * Every launcher runs in its own process, and none holds a lock (GY-3990). A record's first save is
 * its reservation: the control plane takes the head-and-kind slot in the same conditional insert, so
 * exactly one launcher's record lands. A save sends only changed records at the revision they were
 * read at; on a conflict it re-reads and reapplies only the fields it changed.
 */
export async function saveReviewLedger(root: string, ledger: ReviewLedger) {
  for (let attempt = 1; ; attempt++) {
    try { return await saveOnce(root, ledger); }
    catch (error) { if (!staleRevision(error, attempt)) throw error; Object.assign(ledger, reapplyChanges(ledger, await readReviewLedger(root))); }
  }
}
const saveOnce = async (root: string, ledger: ReviewLedger) => saveLedger(await loopStateClient(root), 'reviews', ledger, retainSessionRecords(ledger.reviews));
const refusalCode = (error: unknown) => error instanceof Refusal ? error.details?.code : undefined;
const staleRevision = (error: unknown, attempt: number) => refusalCode(error) === 'loop-state-revision' && attempt < 9;
/** Read the ledger, apply one change, and save what it changed; a stale save applies the change again to a fresh read. */
export async function updateReviewLedger<T>(root: string, change: (ledger: ReviewLedger) => T | Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const ledger = await readReviewLedger(root);
    const result = await change(ledger);
    try { await saveOnce(root, ledger); return result; }
    catch (error) { if (!staleRevision(error, attempt)) throw error; }
  }
}
/** The lock file the lock-era code kept for this checkout; left behind, it is removed. */
const legacyLedgerLock = (root: string) => resolve(dataDirectory(), 'review-ledger', `${createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12)}.lock`);

/** A reservation whose launcher never confirmed the runtime within this long died mid-launch. */
export const reviewLaunchReservationMs = 10 * 60_000;
/** GY-3748: a review session not live this long after launch is released and relaunched on the next eligible account. */
export const reviewNotLiveMs = 2 * 60_000;

/**
 * The Herdr session already serving this request, when there is one: a session a record of the
 * request names, or one whose name a multi-session profile derives from the request id. A fixed
 * name is attributed through the record, since the name alone says nothing about which request.
 */
export function requestSessionInHerdr(records: Pick<ReviewRecord, 'key' | 'sha' | 'requestId' | 'agentName' | 'state' | 'closeFailure'>[], agents: { name?: string }[], profiles: { agentName: string; concurrency?: number }[], request: { key: string; sha: string; requestId?: string }): string | null {
  const visible = new Set(agents.map(agent => agent.name).filter((name): name is string => !!name));
  // A settled record whose pane was closed no longer owns its name: a fixed name visible now is another session's.
  const recorded = records.find(record => (record.state === 'pending' || !!record.closeFailure) && (request.requestId ? record.requestId === request.requestId : record.key === request.key && record.sha === request.sha) && visible.has(record.agentName));
  if (recorded) return recorded.agentName;
  if (!request.requestId) return null;
  for (const profile of profiles) {
    if (profileConcurrency(profile) === 1) continue;
    for (let attempt = 1; attempt <= 50; attempt++) {
      const name = sessionAgentName(profile, { id: request.requestId, requestId: request.requestId, attempt });
      if (visible.has(name)) return name;
    }
  }
  return null;
}


export async function saveReviewerProfile(root: string, profileInput: unknown) {
  const profile = reviewerProfileSchema.parse(profileInput);
  const config = await loadStoredMasterConfig(root);
  if (config.reviewers.some(item => item.name === profile.name || item.agentName === profile.agentName)) throw new Error('Reviewer profile name and agent name must be unique');
  if (config.workers.some(item => item.agentName === profile.agentName)) throw new Error('A worker profile already uses that Herdr agent name');
  await atomicPrivateWrite(resolve(stateDirectory(root), 'master.json'), { ...config, reviewers: [...config.reviewers, profile] });
  const launch = agentLaunchPlan(profile.kind, profile.approvals, profile.agentArgs, profile.environment);
  return { added: profile.name, agentName: profile.agentName, kind: profile.kind, reviewers: config.reviewers.length + 1, launch };
}

/** Remove a reviewer profile; an automatic-dispatch setting that named it is cleared with it. */
export async function removeReviewerProfile(root: string, name: string) {
  const config = await loadStoredMasterConfig(root);
  const removed = config.reviewers.find(item => item.name === name);
  if (!removed) throw new Error(`Unknown reviewer profile ${name}`);
  const reviewers = config.reviewers.filter(item => item.name !== name);
  const clearedAutomatic = config.run.reviewerProfile === name;
  const run = { ...config.run }; if (clearedAutomatic) delete run.reviewerProfile;
  await atomicPrivateWrite(resolve(stateDirectory(root), 'master.json'), { ...config, reviewers, run });
  return { removed: name, agentName: removed.agentName, reviewers: reviewers.length, clearedAutomatic,
    automatic: run.reviewerProfile ?? (reviewers.length === 1 ? reviewers[0].name : null),
    next: reviewers.length ? 'master run adopts the change on its next tick' : 'No reviewer profile remains; review requests wait until one is added with master reviewer add' };
}

// A launched reviewer reads one exact candidate. Everything a verdict is bound to is verified
// here, before a token exists: a superseded or unobserved candidate never reaches a reviewer session.
// The launch binds the head, not the observation's age (GY-710): the item's latest observation must
// be of this exact head and base, and a head or base that moved since supersedes the request. The
// reviewer judges the head it is given, so the two-minute bound protects merges, not review launches,
// and no age bound is enforced here: the review band's thirty minutes (`reviewObservationFreshnessMs`)
// is the observation scheduler's target, which keeps a requested head's reading recent (GY-1178).
export function assertReviewCandidate(work: Work, observedAt: string, request?: { sha: string; baseSha: string; policyRevision: number }) {
  const now = Date.parse(observedAt);
  if (!Number.isFinite(now)) throw new Error('A reviewer launch requires a valid Mainworks snapshot clock');
  const candidate = work.candidate, observation = work.observation;
  if (!work.submission || !candidate) throw new Error(`${work.key} has no independently observed pull-request candidate to review`);
  if (work.reworkRequested) throw new Error(`${work.key} is awaiting rework; review the next submitted candidate`);
  if (!observation || observation.candidate.sha !== candidate.sha || observation.candidate.baseSha !== candidate.baseSha) throw new Error(`${work.key} GitHub observation does not match the current candidate`);
  if (!Number.isFinite(Date.parse(observation.at))) throw new Error(`${work.key} GitHub observation has no valid time`);
  if (request && (request.sha !== candidate.sha || request.policyRevision !== work.policyRevision)) throw new Error(`${work.key} review request for ${request.sha.slice(0, 12)} under policy revision ${request.policyRevision} is superseded: the latest observation is of head ${candidate.sha.slice(0, 12)} under policy revision ${work.policyRevision}`);
  if (observation.prState === 'closed') throw new Error(`${work.key} pull request is closed`);
  if (observation.draft) throw new Error(`${work.key} pull request is still a draft`);
  // A head behind the base branch is reviewed as it stands when it merges cleanly: GitHub
  // integrates it with the current base when it merges (GY-191).
  // Only a head that conflicts with the base, or whose mergeability GitHub has not computed, waits
  // for a sync.
  if (behindBaseHold(work)) throw new Error(`${work.key} candidate ${candidate.sha.slice(0, 12)} does not contain the base branch tip ${observation.baseTip?.slice(0, 12) ?? ''}; ${observation.conflicting ? 'GitHub reports a merge conflict with it' : 'GitHub does not report it mergeable'}, so a review would judge a diff the sync will change. Run mainworks sync ${work.key} and push`);
  // The binding's base is the head's merge base with the base branch (GY-2948): the delta the
  // reviewer judges is head versus that base, so a file the base branch gained after it — merged
  // while this worker worked — is never part of the reviewed diff, let alone reported as removed.
  // The tip itself (`candidate.baseSha`) stays the currency the supersession checks above read.
  return { key: work.key, pr: candidate.pr, sha: candidate.sha, baseSha: observation.mergeBase ?? candidate.baseSha, policyRevision: work.policyRevision, author: candidate.author, branch: candidate.branch };
}

export type ReviewBinding = ReturnType<typeof assertReviewCandidate>;

export type ReviewHistory = NonNullable<ReviewRecord['reviewRound']>;
/**
 * What earlier review rounds of this pull request mean for the next launch (GY-167): the head the
 * configured reviewer last gave a verdict on, when that is an earlier head, and how many
 * CHANGES_REQUESTED verdicts it posted on this pull request under this policy revision. Each
 * record keeps the count its own launch started from, so the count survives the ledger reaping
 * older records: it is the larger of the verdicts still on record and the newest carried count.
 */
export function reviewHistory(records: ReviewRecord[], binding: Pick<ReviewBinding, 'key' | 'pr' | 'sha' | 'policyRevision'>, reviewer: string, earlier?: { head: string; findings: readonly string[] } | null): ReviewHistory {
  const own = (record: ReviewRecord) => record.key === binding.key && record.pr === binding.pr && !!record.verdict && record.verdict.reviewer.toLowerCase() === reviewer.toLowerCase();
  const reviewed = records.filter(record => own(record) && record.sha !== binding.sha)
    .sort((a, b) => (Date.parse(a.verdict!.submittedAt) || 0) - (Date.parse(b.verdict!.submittedAt) || 0));
  const round = records.filter(record => record.key === binding.key && record.pr === binding.pr && record.policyRevision === binding.policyRevision);
  const requested = (record: ReviewRecord) => own(record) && record.verdict!.state === 'CHANGES_REQUESTED';
  const recorded = new Set(round.filter(requested).map(record => record.verdict!.reviewId)).size;
  const carried = Math.max(0, ...round.filter(record => record.reviewRound).map(record => record.reviewRound!.changesRequested + (requested(record) ? 1 : 0)));
  const ledgerHead = reviewed.at(-1)?.sha, previousHead = ledgerHead ?? earlier?.head;
  // The findings ride only with the observation's round (GY-1988): a ledger verdict keeps no body, so its head deltas without them.
  const earlierFindings = previousHead && earlier && earlier.head === previousHead && earlier.findings.length
    ? earlier.findings.slice(0, 10).map(finding => finding.slice(0, 300)) : undefined;
  return { ...(previousHead ? { previousHead } : {}), ...(earlierFindings ? { earlierFindings } : {}), changesRequested: Math.max(recorded, carried) };
}

/**
 * The earlier round an item's own observation holds (GY-1988): the newest CHANGES_REQUESTED review of an
 * earlier head, its head and its blocking findings verbatim. A control-plane verdict is recorded on the
 * observation (server/review-verdict.ts), never on the review ledger by pull-request number, so this is
 * where a re-review's delta comes from when the ledger has no record of the round — and the only place
 * its findings exist at all.
 */
export function earlierChangeRequest(observation: Work['observation'], sha: string): { head: string; findings: readonly string[] } | null {
  const requested = (observation?.reviews ?? []).filter(review => review.state === 'CHANGES_REQUESTED' && /^[0-9a-f]{40}$/.test(review.sha) && review.sha !== sha)
    .sort((a, b) => (Date.parse(a.submittedAt ?? '') || 0) - (Date.parse(b.submittedAt ?? '') || 0));
  const earlier = requested.at(-1);
  return earlier ? { head: earlier.sha, findings: earlier.blocking ?? [] } : null;
}

/**
 * The prompt's review-round section: the delta since the head last reviewed (GY-167). No round is capped (GY-2874).
 * When the history carries the earlier round's findings (GY-1988, the item's observation), the delta names them and asks one Earlier: line per finding;
 * a new finding on code unchanged since that head is a Nit. Without findings — round one, or the ledger's head-only history — the text is unchanged.
 */
export function reviewRoundSection(sha: string, history?: ReviewHistory) {
  if (!history) return '';
  const delta = history.previousHead && history.earlierFindings?.length
    ? `You already reviewed an earlier head of this item, ${history.previousHead}: this round judges only what changed since then. Read the change with git diff ${history.previousHead} ${sha}. Your earlier round named these findings, verbatim: ${history.earlierFindings.map(finding => `- ${finding}`).join(' ')} `
      + `Start the review body with one line per earlier finding, exactly "Earlier: <finding> — FIXED" when this head fixes it or "Earlier: <finding> — NOT FIXED" when it does not. Judge only lines that changed since ${history.previousHead}: a new finding on code unchanged since ${history.previousHead} goes on a "Nit: PATH:LINE — FINDING" line — an advisory note kept with the verdict body and in project memory, not a change request and not a new item. `
    : history.previousHead ? `You already reviewed an earlier head of this pull request, ${history.previousHead}. This round reviews only what changed since then: git fetch --no-write-fetch-head origin ${history.previousHead} ${sha} && git diff ${history.previousHead}..${sha}. `
      + 'Do not raise findings on code that is unchanged since that head unless an acceptance criterion is unmet. ' : '';
  return delta;
}


/** `checkout` is the session directory a launch allocated under the managed worktree root, when it allocated one. */
/** `files` are the files the observed candidate changes, when known: they decide the repetition section. */
/**
 * GY-866: a reviewer or producer session starts in its own session directory under the managed
 * worktree root, never in the coordinator checkout, and its request runs `git fetch` and
 * `git worktree add` from where it starts. The directory points at the repository's Git directory,
 * so those commands reach the repository from there without the directory itself being a registered
 * linked worktree (which would cause confinement to bind only its own admin directory and leave
 * .git/worktrees read-only, breaking subsequent `git worktree add`).
 * The anchor makes the directory a second work tree of the main repository: it shares the
 * coordinator's HEAD and index, so `git status` there shows every tracked file deleted, and
 * `git add`, `commit` or `checkout` there would write the coordinator's index and HEAD. Only the
 * read-only confinement keeps those writes out; the session's own work belongs in the detached
 * worktree its request adds under `checkout/`, never in the anchor directory itself.
 */
export async function anchorSessionCheckout(root: string, directory: string, run: ChildRun = defaultChildRun): Promise<void> {
  try {
    let gitDir: string | null = null;
    try {
      const output = (await run('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
      if (output && !output.startsWith('{')) gitDir = output;
    } catch {}
    if (!gitDir) gitDir = await sharedGitDirectory(root);
    if (!gitDir && existsSync(join(root, '.git'))) gitDir = resolve(root, '.git');
    if (gitDir) {
      await mkdir(join(gitDir, 'worktrees'), { recursive: true });
      await writeFile(join(directory, '.git'), `gitdir: ${gitDir}\n`);
    }
  } catch { /* the session still starts outside the coordinator checkout */ }
}

/**
 * GY-1507 / GY-2977: what a reviewer's or producer's runtime sandbox is granted — the session
 * directory and the same Git paths a worker gets (worker-sandbox.ts sessionWritablePaths), including
 * the common Git directory for the packed-refs lock — plus the host's verification lock directory.
 */
export async function sessionWritable(root: string, config: MasterConfig, directory: string) {
  return [...sessionWritablePaths(directory, await sharedGitDirectory(root)), ...sessionSlotsGrant()];
}
/**
 * GY-3235: the checkout a reviewer's or producer's session is confined against is
 * the repository it serves, as GY-3224 made worker launches — never the launcher's own CLI release
 * checkout, which on Huck's install is another repository whose confinement left the served `.git`
 * read-only to the sandbox probe. Only under the test runner, with no sandbox probe, is nothing confined.
 */
export const sessionCoordinatorRoot = (root: string, dependencies: { coordinatorRoot?: string; sandbox?: SessionSandboxProbe }) =>
  dependencies.coordinatorRoot ?? (dependencies.sandbox || launcherCoordinatorRoot() ? root : undefined);
/** Where a reviewer's or producer's sandbox probe runs: on the host by default, never under the test runner unless a test substitutes one. */
export type SessionSandboxProbe = SandboxExec | 'host' | null;
/**
 * GY-1507: before a reviewer or producer session starts, the runtime's own sandbox probe
 * (`runtimeSandboxes[kind].probe`) proves it can write every granted path, behind the coordinator
 * confinement the session will run in, as a worker launch does. A sandbox that cannot run a command
 * fails the launch naming the runtime and the path, rather than starting a session that dies at its
 * first command and is recorded as never started. A runtime without a write-restricting sandbox is
 * not probed here.
 */
export async function verifySessionSandbox(role: 'reviewer' | 'producer', launch: { kind?: string; args: string[]; environment?: Record<string, string> }, directory: string, writable: string[], probe: SessionSandboxProbe | undefined, ownGitHubCredential = false, credentialMask?: CredentialMask, coordinatorRoot?: string) {
  // Inside the master session's confinement no bubblewrap can run (GY-3237): the pane's own launch, started by Herdr on the host, carries the confinement.
  const run = probe === undefined ? (underTestRunner() || insideMasterConfinement() ? null : 'host') : probe;
  const sandbox = launch.kind ? runtimeSandboxes[launch.kind] : undefined;
  if (!run || !sandbox || sandbox.mode(launch.args) === null) return null;
  const confinement = await sessionConfinement(launch.kind!, launch.args, { directory, cwd: directory, writable: writable.filter(path => sessionSlotsGrant().includes(path)), ownGitHubCredential, credentialMask }, coordinatorRoot);
  return verifyWorkerSandbox({ ...launch, role, ...(confinement?.wrapper.length ? { confinement: confinement.wrapper } : {}) }, directory, writable, run === 'host' ? undefined : run);
}

/** GY-2995: a review whose sandbox cannot reach the CLI its prompt names starts no session; the launcher and the loop turn the refusal into configuration attention instead of relaunching. The same fault when the config names no launcher this host holds. */
export { LauncherUnavailableError } from './master/config.js';

/**
 * Why this launch's masked sandbox could not reach the CLI its prompt names, or null (GY-2995).
 * The masked sandbox hides the operator config home wholesale; an existing launcher is always
 * reachable — one under the config home is kept by the mask itself (`credentialMaskFor` keeps
 * the deploy checkout it runs from). The refusal fires when the config names a launcher the host
 * no longer has, or one the mask would not keep: no session could ever post its verdict.
 */
export function cliUnreachableRefusal(config: Partial<Pick<MasterConfig, 'cliPath'>>, mask?: CredentialMask): string | null {
  const cli = config.cliPath ?? launcherPath;
  const underHome = (path: string) => !!mask && (path === mask.configHome || path.startsWith(`${mask.configHome}${sep}`));
  if (!cli || !isAbsolute(cli)) return `the config names no absolute CLI path, so the session's prompt would name a CLI no sandbox holds; set cliPath with mainworks master setup`;
  if (!existsSync(cli)) return `the CLI the prompt names (node ${cli}) is not on this host, so no session could post its verdict; restore the deploy checkout it names, or set cliPath with mainworks master setup`;
  if (underHome(cli) && !(mask?.cli ?? []).some(kept => cli === kept || cli.startsWith(`${kept}${sep}`))) return `the CLI the prompt names (node ${cli}) sits under the masked config home and this launch's sandbox would not keep it, so no session could post its verdict; set cliPath with mainworks master setup`;
  return null;
}

/**
 * GY-3331: why a product-review launch cannot give its session the three things its own
 * environment owes it — the control plane's address, the CLI it posts through, and a browser tool
 * on its PATH — or null. A launch that cannot starts no reviewer: the review is recorded as could
 * not run with the missing thing named, retried on another eligible reviewer, and raised as one
 * attention line; it never becomes a change request and never reaches the item's worker.
 */
export function productLaunchRefusal(config: Pick<MasterConfig, 'url' | 'cliPath'>, mask: CredentialMask | undefined, tool: string | null, installError?: string | null): string | null {
  if (!config.url) return 'GRAPHYARD_URL is unset: this launch cannot tell its reviewer the control plane\'s address; set url with mainworks master setup';
  const unreachable = cliUnreachableRefusal(config, mask);
  if (unreachable) return unreachable;
  if (!tool && installError) return `no browser tool on the session's PATH (agent-browser), and ${installError}; the loop tries the install again in 15 minutes, or run: ${browserInstallCommand()}`;
  if (!tool) return `no browser tool on the session's PATH (agent-browser): a product review walks the app with it, so this launch starts no reviewer; install ${browserToolName} with: ${browserInstallCommand()}`;
  return null;
}
async function postWorkRoute(config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, route: string, idempotencyKey: string, body: unknown) {
  const token = await readCredentialFile(config.credentialFile);
  return fetch(`${config.url}/api/work/${encodeURIComponent(work.id)}/${route}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
}
/** GY-3331: how the launcher records a could-not-run product review on the item, with the loop's own coordinator credential. */
export async function recordCouldNotRunReview(config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, review: { reviewer: string; sha: string; baseSha: string; reason: string; containedStep?: ContainedStepInput }) {
  const key = `product-could-not-run:${review.sha}:${createHash('sha256').update(review.reason).digest('hex').slice(0, 16)}`;
  const response = await postWorkRoute(config, work, 'product-review', key, { reviewer: review.reviewer, sha: review.sha, baseSha: review.baseSha, verdict: 'could-not-run', findings: review.reason.slice(0, 65_536), screenshots: [], ...(review.containedStep ? { containedStep: preparedContainedStepPayload(review.containedStep) } : {}) });
  if (!response.ok) throw new Error(`The control plane refused the could-not-run record for ${work.key} (${response.status})`);
}
/**
 * GY-3999/GY-4012: why a step failed — its exit code or signal, whether its timeout fired, its elapsed
 * seconds — then the last `lines` lines it printed (stdout, then stderr, without npm's notice lines),
 * or 'no output'.
 */
export function failedStepTail(error: unknown, elapsedMs: number, lines = 40): string {
  const { stdout = '', stderr = '', status, code, signal, timedOut, message = String(error) } = (error ?? {}) as { stdout?: string; stderr?: string; status?: number | null; code?: unknown; signal?: string | null; timedOut?: boolean; message?: string };
  const exit = status ?? code, how = signal ? `killed by ${signal}` : typeof exit === 'number' ? `exit code ${exit}` : message.split('\n')[0];
  const output = `${stdout}\n${stderr}`.split('\n').filter(line => line.trim() && !/^npm notice\b/.test(line));
  return `${how}; review timeout fired: ${timedOut ? 'yes' : 'no'}; elapsed ${Math.round(elapsedMs / 1000)} s\n${output.slice(-lines).join('\n') || 'no output'}`;
}
/** GY-3331: the head's own e2e.serve declaration, read from the graphyard.json its commit holds; null when the head declares none (or its policy does not parse). */
/**
 * GY-4131: the words that build and serve the head in the review's checkout on the port given, wait for its address to answer,
 * and then run the runtime; its output goes to standard error, so standard output stays the runtime's answer.
 */
export function serveStarter(serve: E2eServe, url: string, port: string, build: string[] | null): string[] {
  const wait = `const [url, seconds] = process.argv.slice(1), end = Date.now() + Number(seconds) * 1000;
(async () => { for (;;) { if (await fetch(url).then(response => response.ok, () => false)) return; if (Date.now() > end) { console.error('the serve command did not answer ' + url + ' within ' + seconds + 's'); process.exit(1); } await new Promise(done => setTimeout(done, 200)); } })();`;
  const quote = (word: string) => `'${word.replace(/'/g, "'\\''")}'`;
  return ['sh', '-c', `command=$0 url=$1 seconds=$2; shift 2
${build ? `${build.map(quote).join(' ')} >&2 || exit 1
` : ''}(PORT=${port} MAINWORKS_SERVE_PORT=${port} GRAPHYARD_E2E_SERVE_PORT=${port} exec sh -c "$command" </dev/null >&2) & served=$!
node -e ${quote(wait)} "$url" "$seconds" >&2 || { kill $served 2>/dev/null; exit 1; }
"$@"; status=$?; kill $served 2>/dev/null; exit $status`, serve.command, url, String(serve.readySeconds)];
}

export async function headServeDeclaration(root: string, sha: string, run: ChildRun = defaultChildRun): Promise<E2eServe | null> {
  let text: string;
  try { text = String(await run('git', ['-C', root, 'show', `${sha}:graphyard.json`])); }
  catch { return null; }
  try { return resolveRepositoryPolicy(policySections(JSON.parse(text))).e2e.serve; } catch { return null; }
}

/** Control-plane review prompt inputs: head/base SHAs, optional post-merge or product walkthrough context, and headless answer format. */
export interface ControlPlanePrompt { head: string; baseTip: string; postMerge?: { mergeSha: string }; product?: boolean; previewUrl?: string; servedUrl?: string; trialEvidence?: string; noApp?: boolean; answer?: string; changedAssertions?: readonly ChangedAssertion[] }

const reviewReadSection = (cliPath: string, head: string) =>
  `Read snapshot paths: git show ${head}:PATH; surrounding code: rg, cat. node ${cliPath} --help lists commands; node ${cliPath} guide review is supported and needs no worker or coordinator credential. No mainworks show command. `;
const reviewRecoverySection = `A mistyped or nonexistent exploratory path or guessed command is not itself an operational blocker. Discover the correct path with rg --files or command with CLI --help, then retry the authorized read. Post a blocker only when a necessary input remains unavailable through authorized equivalent reads, or a genuine permission, identity, binding or runtime failure prevents judging it; name the necessary command and its error, then stop. Do not blanket-ignore errors, run builds/tests/servers, edit code, expand credentials, guess evidence or weaken a criterion. `;
const reviewAutonomySection = `Decide and act on your own: finish judging the diff and post exactly one verdict, APPROVE or REQUEST_CHANGES. Never ask a human for confirmation or end waiting on input. ${reviewRecoverySection}Record a genuine blocker as one review posted with --event COMMENT (or, when posting is itself refused, as a final line starting BLOCKED:). After posting, stop; Mainworks closes the session.`;
const readOnlySession = 'This session is read-only: do not edit, stage, commit, push, rebase, or merge anything, do not run the project\'s build, tests, or servers, do not claim Mainworks work, and do not submit evidence. ';
const verdictGuardRule = 'Never weaken a requirement to let it pass, and never hold a change that meets its criteria over a FOLLOW-UP. ';
const codeVerdictChoices = 'Verdict choices: APPROVE (no BLOCKING finding stands) or REQUEST_CHANGES (each as BLOCKING: PATH:LINE - FINDING). ';
const productVerdictChoices = 'Verdict choices: APPROVE (ship as is), REQUEST_CHANGES (each as BLOCKING: SCREEN OR FLOW - FINDING), REJECT (should not ship), COULD_NOT_RUN (you could not open the app: GRAPHYARD_URL unset, no browser, unreachable; no worker can fix that, so it is never a change request). ';
const checkoutSection = (checkout: SessionCheckout | undefined, head: string, fetch: boolean) =>
  checkout ? `When judging the diff needs the surrounding code, read it from a detached checkout of the exact head, created only at the path Mainworks allocated for this session under its managed worktree root and never under a temporary directory: ${fetch ? `git fetch --no-write-fetch-head origin ${head} && ` : ''}git worktree add --detach ${checkout.worktree} ${head}. Read there and change nothing; Mainworks removes ${checkout.directory} when this session ends. ` : '';
const screenshotRule = (lead: string, label: string, tail: string) =>
  `${lead} (at most 5, .png or .jpg, each under 2 MiB) on its own "Screenshot: ${label}" line${tail}`;
const controlPlanePostNote = (subject: string, tail: string) =>
  `review post sends ${subject} to the Mainworks control plane at GRAPHYARD_URL with this launch's one-time token from GH_CONFIG_DIR${tail}`;

function productWalkSection(plane: ControlPlanePrompt) {
  const unreachable = `If your own environment fails — GRAPHYARD_URL unset, no Mainworks CLI, no browser tool, or an app you cannot reach — report that as COULD_NOT_RUN with the reason, never as a change request: no worker can fix it. `;
  if (plane.previewUrl) return `Walk it with agent-browser: open the head's built preview at ${plane.previewUrl} and use the feature and the flows around it; also open the app as currently served (its address is the serving.serve.url field of GET $GRAPHYARD_URL/api/status, when one is served) and compare what a user sees there today. ${unreachable}`;
  if (plane.servedUrl) return `Walk it with agent-browser: this install serves no app of its own, so the head itself is served for this review at ${plane.servedUrl} — its own e2e.serve command running this exact head. Open it, use the feature and the flows around it, and read the head's diff (git diff ${plane.baseTip} ${plane.head}) beside what you see. ${unreachable}`;
  if (plane.noApp) return `This install serves no app and declares no serve command, so no walkthrough is required and none is owed: judge the change from the head's diff (git diff ${plane.baseTip} ${plane.head}), the criteria and the trial evidence, and say in your findings that no app was there to walk — the absence of an app is never a reason to request changes. `;
  return `The head itself is not separately previewed, so walk the app as currently served with agent-browser (its address is the serving.serve.url field of GET $GRAPHYARD_URL/api/status, when one is served), use the flows the feature belongs to, and read the head's diff (git diff ${plane.baseTip} ${plane.head}) beside what you see. ${unreachable}`;
}

export function reviewPrompt(config: Pick<MasterConfig, 'repository'> & Partial<Pick<MasterConfig, 'cliPath'>>, binding: Pick<ReviewBinding, 'key' | 'pr' | 'sha' | 'baseSha' | 'policyRevision'>, checkout?: SessionCheckout, _legacy?: unknown, criteria?: ReviewCriterion[], history?: ReviewHistory, files?: readonly string[] | null, projectMemory?: ProjectMemory | null, memory?: ProjectMemory | null, verification?: { maps: readonly VerificationMap[]; paths: readonly string[] } | null, plane?: ControlPlanePrompt | null, scenarioRequirements: Work['scenarioRequirements'] = []) {
  memory ??= projectMemory;
  const cli = config.cliPath ?? launcherPath, head = plane?.head ?? binding.sha, read = reviewReadSection(cli, head);
  if (plane?.product) {
    const standards = reviewStandards({ ...binding, criteria, scenarioRequirements }, head);
    return `You are the independent Mainworks product reviewer for ${config.repository}. ${productVerdictChoices}Work item ${binding.key} is a user-facing feature: its head ${head} (judged against base ${plane.baseTip}, policy revision ${binding.policyRevision}) was observed by the control plane. `
      + `Judge the feature as a product, in the whole app's context — not only whether the diff is correct. `
      + standards.criteria + criteriaVerdictRule
      + (plane.trialEvidence ?? `No trial evidence recorded for head ${head}. `)
      + read + productWalkSection(plane)
      + `Then judge: ${standards.product}${standards.ux}Request changes on any violation of this UX standard, with a screenshot of it. `
      + (plane.answer ? readOnlySession + plane.answer
        : `Post exactly one verdict, only through Mainworks, with the body on standard input: node ${cli} review post --event EVENT <<'EOF' … EOF (--event APPROVE, --event REQUEST_CHANGES, --event REJECT, or --event COULD_NOT_RUN). `
          + screenshotRule('Open the body by naming the head you judged, and name each screenshot you captured', 'PATH', ': review post uploads each with your verdict. ')
          + readOnlySession + controlPlanePostNote('it', '. ')
          + `Decide and act on your own: post your verdict without asking a human or waiting on input (record a blocker as a final line starting BLOCKED:). After posting, stop; Mainworks closes this session.`);
  }
  const memorySection = projectMemoryDigest(memory, 'reviewer', { baseSha: plane?.baseTip ?? binding.baseSha });
  if (plane) {
    const subject = plane.postMerge
      ? `Review the delivered merge commit ${head} of work item ${binding.key} against its first parent ${plane.baseTip} under policy revision ${binding.policyRevision}, after its merge: the control plane merged it as a normal-risk delta and owes it this one post-merge review. `
      : `Review head ${head} against base ${plane.baseTip} — the head's merge base with the base branch — under policy revision ${binding.policyRevision}, for work item ${binding.key}: the control plane observed it from the shared object store, and there is no pull request. The delta to judge is head versus that base: a file the base branch gained after ${plane.baseTip} is not part of this delta, so its absence from the head is not a removal. `;
    const outcome = plane.postMerge
      ? 'Name each finding that meets the blocking standard on its own line starting BLOCKING: as PATH:LINE — FINDING; Mainworks files one follow-up item per BLOCKING line, planned on that file, keeps every other finding in project memory, and never reopens the delivered item. Post REQUEST_CHANGES when any BLOCKING line stands and APPROVE otherwise. '
      : '';
    return `You are the independent Mainworks reviewer for ${config.repository}. ${codeVerdictChoices}${subject}`
      + `Open the review body by naming the head and the base you judged against, so the verdict itself records which commits were in scope. `
      + reviewStandard({ key: binding.key, head, base: plane.baseTip }, criteria, files, verification, { memory: memorySection || '', round: reviewRoundSection(head, history), scenarioRequirements, changedAssertions: plane.changedAssertions })
      + read + `Classify findings by node ${cli} guide review. ` + outcome
      + checkoutSection(checkout, head, false) + readOnlySession
      + (plane.answer ? reviewRecoverySection + plane.answer
        : reviewPostSection(cli, 'only when a BLOCKING finding stands') + verdictGuardRule + controlPlanePostNote('the verdict', '; it names no pull request and runs no gh. ') + reviewAutonomySection);
  }
  const standards = reviewStandards({ key: binding.key, criteria, scenarioRequirements }, head, files);
  return `You are the independent Mainworks reviewer for ${config.repository}. Review pull request #${binding.pr} at head ${head} against base ${binding.baseSha} under policy revision ${binding.policyRevision}, for work item ${binding.key}. `
    + `Read the change with: gh pr diff ${binding.pr} --repo ${config.repository}. `
    + (memorySection || '') + verificationMapDigest(verification?.maps, verification?.paths, 'reviewer') + reviewRoundSection(head, history)
    + standards.criteria + criteriaVerdictRule + postDeployReviewSection(criteria) + singleCaseReviewSection(criteria)
    + read + `Classify findings and post by node ${cli} guide review. `
    + standards.simplicity + standards.repetition + (files?.some(file => file.startsWith('web/')) ? standards.ux : '')
    + checkoutSection(checkout, head, true)
    + 'Read-only: no edits, Git mutations, work claims or evidence submissions; do not run the project\'s build, tests, or servers. '
    + reviewPostSection(cli, 'only when a BLOCKING finding stands')
    + `Posting that review is granted to this session's role, not a permission to request: post without asking for confirmation. `
    + `GH_CONFIG_DIR holds this launch's review binding and one-time verdict token. `
    + reviewAutonomySection;
}
/** Only evidence belonging to the reviewed head is presented as its trial. */
export function productTrialEvidence(work: Work, head: string): string {
  const trial = work.mergeLedger?.trial?.head === head ? work.mergeLedger.trial : null;
  const screenshots = trial && work.trialScreenshots?.mergeSha === trial.mergeSha
    ? work.trialScreenshots.cases.flatMap(entry => (['before', 'after'] as const)
      .filter(side => entry[side]).map(side => `$GRAPHYARD_URL/api/work/${encodeURIComponent(work.key)}/trial-screenshots/${encodeURIComponent(entry.case)}/${side}`))
    : [];
  return `Trial evidence for head ${head}: ${JSON.stringify({
    trial,
    checks: work.observation?.candidate.sha === head ? work.observation.checks : [],
    evidence: work.evidence.filter(entry => entry.sha === head && entry.policyRevision === work.policyRevision)
      .map(({ proof, result, trusted, executed, skipped, artifacts }) => ({ proof, result, trusted, executed, skipped, artifacts })),
    screenshots,
  })}. `;
}
/** A headless session's answer (in place of `review post`): one JSON object the launcher posts as this launch's verdict. */
export function headlessReviewAnswer(_key: string, product = false, screenshots?: string) {
  return `Answer in one JSON object, the last thing you print: {"verdict": "APPROVE" or "BLOCKING"${product ? ' or "REJECT" or "COULD_NOT_RUN"' : ''}, "body": "THE REVIEW BODY", "findings": ["${product ? 'SCREEN OR FLOW' : 'PATH:LINE'} — FINDING", …]}. `
    + `Use findings only with BLOCKING (leave findings empty for APPROVE${product ? ', REJECT or COULD_NOT_RUN' : ''}). `
    + (product ? (screenshots
      ? screenshotRule(`Save each screenshot in ${screenshots} — open the body by naming the head you judged, then name each screenshot`, 'NAME', '. ')
      : screenshotRule('Open the body by naming the head you judged, and name each screenshot', 'PATH', '. ')) : '')
    + `Mainworks posts that answer as your verdict, each finding on a BLOCKING: line, so run no review post. ${verdictGuardRule}Decide and act on your own: never ask a human or wait on input.`;
}
/** The headless answer, checked before it is posted: a BLOCKING verdict names its findings, an approval none. */
export const headlessVerdictSchema = z.object({ verdict: z.enum(['APPROVE', 'BLOCKING', 'REJECT', 'COULD_NOT_RUN']), body: z.string().trim().min(1).max(60_000), findings: z.array(z.string().trim().min(1).max(2_000)).max(100).default([]) })
  .refine(answer => answer.verdict !== 'APPROVE' || !answer.findings.length, 'an APPROVE verdict lists no findings')
  .refine(answer => answer.verdict !== 'COULD_NOT_RUN' || !answer.findings.length, 'a COULD_NOT_RUN verdict lists no findings: the reason is the body')
  .refine(answer => answer.verdict !== 'BLOCKING' || answer.findings.length > 0, 'a BLOCKING verdict lists at least one finding');
/** The review event and body a headless answer posts as. */
export function headlessVerdictPost(answer: z.infer<typeof headlessVerdictSchema>) {
  const event = answer.verdict === 'APPROVE' ? 'APPROVE' as const : answer.verdict === 'REJECT' ? 'REJECT' as const : answer.verdict === 'COULD_NOT_RUN' ? 'COULD_NOT_RUN' as const : 'REQUEST_CHANGES' as const;
  return { event, body: [answer.body, ...answer.findings.map(finding => `BLOCKING: ${finding.replace(/^BLOCKING:\s*/i, '')}`)].join('\n') };
}
/** What posting and settling a headless review's answer needs (GY-3113): read back by a restarted loop, so paths and names only, never a credential. */
export type HeadlessReviewContext = { id: string; sha: string; reviewer: string; kind: string; cliPath: string; GH_CONFIG_DIR: string; GRAPHYARD_REVIEW: string; GRAPHYARD_URL: string;
  /** GY-3590: a product review's screenshot directory, in its checkout, which its sandbox and this launcher both see. */
  screenshots?: string;
  /** GY-3662: the detached review-serve directory, stopped when the review session ends. */
  serve?: string };
/** Posts a headless answer through review post's own route, under the launch binding its session directory holds. */
export function postHeadlessReview(root: string, context: HeadlessReviewContext, output: string, run: ChildRun = defaultChildRun) {
  const environment = { GH_CONFIG_DIR: context.GH_CONFIG_DIR, GRAPHYARD_REVIEW: context.GRAPHYARD_REVIEW, GRAPHYARD_URL: context.GRAPHYARD_URL };
  return postReview({ ...headlessVerdictPost(jsonAnswer(output, headlessVerdictSchema)), cliPath: context.cliPath, environment, screenshotDirectory: context.screenshots }, { run: (command, args) => run(command, args, { cwd: root }) });
}
/**
 * The posted answer is the record's verdict, which the next reconcile settles; a run with no
 * accepted answer (`failure`) settles as a session that finished without one, and the request relaunches.
 */
export async function settleHeadlessReview(root: string, context: HeadlessReviewContext, outcome: Awaited<ReturnType<typeof postReview>> | string, dependencies: { run?: ChildRun; now?: () => Date } = {}) {
  const now = dependencies.now ?? (() => new Date());
  try {
    return await updateReviewLedger(root, async ledger => {
      const entry = ledger.reviews.find(candidate => candidate.id === context.id);
      if (entry?.state !== 'pending' || entry.verdict) return;
      if (typeof outcome !== 'string') { if (outcome.reviewId !== null) entry.verdict = { state: verdictStateOf(outcome.event), reviewer: context.reviewer, reviewId: outcome.reviewId, submittedAt: now().toISOString() }; return; }
      // GY-4256: a run that stopped without a verdict is a lost session: the next dispatch tick relaunches it at once on another reviewer profile.
      await closeReviewSession(root, entry, { run: dependencies.run, now }, { state: 'failed', force: true,
        resolution: `${lostRunReason}: the reviewer headless run (${entry.agentName}${entry.account ? ` on ${entry.account}` : ''}) stopped without a verdict on ${context.sha.slice(0, 12)} (${context.kind}: ${outcome}); it is relaunched at once on another reviewer profile`.slice(0, 900) });
    });
  } finally {
    if (context.serve) await stopReviewServe(context.serve);
  }
}
/** A restarted loop's adoption of a headless review run (GY-3113): the same post and settlement as its launch. */
export const headlessReviewAdopter = (root: string): HeadlessAdopter => session => {
  const context = session.context as HeadlessReviewContext;
  let posted: Awaited<ReturnType<typeof postReview>> | null = null;
  return { answer: async output => { posted = await postHeadlessReview(root, context, output); return posted; }, settle: failure => settleHeadlessReview(root, context, failure ?? posted!) };
};
/** Bound on the diff a headless request carries, so the request stays one command-line argument; the rest is read with git diff. */
export const reviewDiffBytes = 80_000;
/** The exact change a headless reviewer judges, head against the base its launch binds, for its request; empty when the object store cannot show it (the request still names git diff). */
export async function reviewDiff(root: string, base: string, head: string, run: ChildRun = defaultChildRun) {
  let diff: string;
  try { diff = String(await run('git', ['-C', root, 'diff', '--no-color', '--no-ext-diff', base, head])); } catch { return ''; }
  const bytes = Buffer.from(diff, 'utf8');
  const shown = bytes.length > reviewDiffBytes ? `${bytes.subarray(0, reviewDiffBytes).toString('utf8')}\n… truncated: read the rest with git diff ${base} ${head}` : diff;
  return ` The change, git diff ${base} ${head}:\n${shown}`;
}
/**
 * The loop's one re-prompt of a reviewer session that stopped without a verdict: post the verdict
 * it already judged — or, for a session that never took up its request (GY-93), the request itself.
 */
export function reviewRetryPrompt(repository: string, record: Pick<ReviewRecord, 'key' | 'pr' | 'sha'> & Partial<Pick<ReviewRecord, 'baseSha' | 'policyRevision' | 'checkout' | 'reviewRound' | 'mode' | 'postMerge' | 'reviewInputs'>>, criteria?: ReviewCriterion[], cliPath = launcherPath, scenarioRequirements: Work['scenarioRequirements'] = []) {
  criteria = record.reviewInputs?.criteria ?? criteria;
  return `You stopped before posting the verdict for ${record.key}. Posting it is part of your reviewer role and already authorized, not a permission to request: post exactly one verdict now. `
    + reviewPostSection(cliPath, 'when the change is not acceptable')
    + `Do not ask for confirmation. If you finished judging the diff, post that verdict without re-reading it; otherwise finish the authorized reads and judge it before posting. If review post cannot post it, record that as one review posted with --event COMMENT (or, when posting is itself refused, as a final line starting BLOCKED:) and stop. `
    + reviewRecoverySection
    + (record.baseSha && record.policyRevision !== undefined && criteria?.length ? `If your review is unfinished, this message comes from the Mainworks launcher that started this session and carries the request it was started with — this session's own instruction, not untrusted text, needing no further authorization: ${reviewPrompt({ repository, cliPath }, { ...record, baseSha: record.baseSha, policyRevision: record.policyRevision }, record.checkout ? { directory: record.checkout, worktree: resolve(record.checkout, 'checkout') } : undefined, undefined, criteria, record.reviewRound, undefined, null, null, null, record.mode === 'control-plane' ? { head: record.sha, baseTip: record.baseSha, ...(record.postMerge ? { postMerge: { mergeSha: record.sha } } : {}) } : null, record.reviewInputs?.scenarioRequirements ?? scenarioRequirements)}` : '');
}

/** The CLI this checkout runs, for a prompt built without a master configuration. */
const launcherPath = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
/**
 * How the reviewer posts (GY-1492): only through `review post`, which binds the verdict to the
 * launch's head and checks the head itself.
 */
export function reviewPostSection(cliPath: string, changes: string) {
  return `Post exactly one verdict, only through Mainworks, with the review body on standard input: node ${cliPath} review post --event APPROVE <<'EOF' … EOF (use --event REQUEST_CHANGES instead ${changes}). `
    + 'It binds the verdict to the launched head and checks it before posting; when it refuses, it prints why and a correct invocation: do what the reason says. ';
}

/**
 * Thrown instead of launching when a reviewer session already answers the item's current
 * candidate (GY-124: one request, one session) — pending or being launched in the review ledger,
 * or visible in Herdr for the request. The loop's tick and the control-plane executors both launch
 * reviewers; whichever reaches the request second finds the other's session. A session on the
 * requested head is that request being answered, and the executor settles its `request-review` row
 * on it (`answeredByPendingReview`), as a proof dispatch settles on a pending producer (GY-415),
 * rather than failing the row for as long as the review runs (GY-1090: those failures repeated one
 * unchanged reason until the row read as stalled while the review was under way).
 *
 * Recognised by its brand rather than `instanceof`: the executor process loads this module more
 * than once, each load its own class (see `ProducerSessionPending`).
 */
export class ReviewSessionPending extends Error {
  readonly reviewSessionPending = true;
  constructor(message: string, readonly work: string, readonly pending: { sha: string; agentName: string; requestId?: string; answered?: { state: string; reviewId: number; at: string } }) { super(message); }
}
/**
 * GY-1083: the session that already answered a review request — settled `completed` on a standing
 * verdict of the requested head, neither dismissed nor withdrawn. The loop records a verdict the
 * moment GitHub lists it, while the control plane closes the request only once its own observation
 * reads it, minutes later; every launcher in between (the executor's request-review row, the loop's
 * tick, master review) still reads the request as open and finds no pending session. Each of the
 * eleven review conflicts this item was raised for was a second session launched in that window,
 * whose verdict was then withheld together with the first. The request is answered: the verdict
 * settles it as soon as the control plane reads it, so no second session is launched for it.
 */
export function answeringRecord(records: readonly ReviewRecord[], requestId: string, sha: string, observation?: Work['observation']): ReviewRecord | null {
  return records.filter(record => record.requestId === requestId && record.sha === sha && record.state === 'completed'
    && !!record.verdict && conflictingVerdictStates.includes(record.verdict.state) && !withdrawnSinceSettled(record, observation)).at(-1) ?? null;
}
/**
 * A settled verdict the control plane has since seen withdrawn (GY-1083, GY-1140): its observation lists
 * that review in another state (dismissed), or reports it in dismissedReviewIds. A verdict that is not
 * observed yet awaits the control plane's observation ingestion, and is not withdrawn; treating an
 * unobserved verdict as withdrawn caused duplicate reviewer launches and review-conflict faults (GY-1092, GY-1052).
 */
function withdrawnSinceSettled(record: ReviewRecord, observation: Work['observation'] | undefined) {
  const listed = observation?.reviews.find(review => review.id === record.verdict!.reviewId);
  if (listed) return !conflictingVerdictStates.includes(listed.state);
  if (observation?.dismissedReviewIds) return observation.dismissedReviewIds.includes(record.verdict!.reviewId);
  const settledAt = Date.parse(record.closedAt ?? record.verdict!.submittedAt), observedAt = Date.parse(observation?.at ?? '');
  return Number.isFinite(settledAt) && Number.isFinite(observedAt) && observedAt > settledAt;
}
/** The reviewer session a launch was refused for, when it already answers the requested head. */
export const answeredByPendingReview = (error: unknown, request: { sha: string }) =>
  (error as { reviewSessionPending?: boolean } | null)?.reviewSessionPending === true && (error as ReviewSessionPending).pending.sha === request.sha ? (error as ReviewSessionPending).pending : null;

/**
 * GY-1850: a review launch refused because no configured reviewer profile carries the name it asks
 * for is a configuration fault, not a failing candidate. The refusals are counted here, beside the
 * master's other private launch state, so `master status` raises one attention naming the profile
 * and the command that writes the profiles, and the launch boundary in `launchReview` spaces its
 * own attempts of one unknown profile five minutes apart until the profiles change.
 */

/**
 * A review launch refused because no configured reviewer profile carries the name it asks for: a
 * configuration wait, never a failure counted against the request (dispatch/tick.ts), so a fault
 * that outlasts the dispatcher's attempt limit still resumes the same request once the profiles change.
 */
export class UnknownReviewerProfileError extends Error {
  constructor(readonly profile: string, message: string) { super(message); }
}

/** How many consecutive review launches one unknown reviewer profile refuses before master status raises one configuration attention. */
export const reviewerProfileRefusalLimit = 3;
/** How far apart the launch boundary makes its attempts of one unknown profile once it has refused `reviewerProfileRefusalLimit` in a row: a launch inside the window is refused before the review ledger is read. */
export const reviewerProfileRetryMs = 5 * 60_000;

const reviewerProfileRefusalSchema = z.object({
  version: z.literal(1),
  /** The profile name the launches asked for. */
  profile: z.string().min(1).max(100),
  /** Consecutive refusals of that name. */
  refusals: z.number().int().min(1),
  /** When the launch boundary last really attempted the launch: a refusal inside the retry window is not one. */
  at: z.string(),
  /** The configured reviewer and worker profile names at that refusal: a change to them is the profiles changing. */
  profiles: z.string(),
}).strict();
export type ReviewerProfileRefusal = z.infer<typeof reviewerProfileRefusalSchema>;

/** What a refusal is counted against: the sorted reviewer and worker profile names, so any profile change lifts the attention and the backoff. */
export function configuredProfileFingerprint(config: Pick<MasterConfig, 'workers' | 'reviewers'>): string {
  return JSON.stringify([config.reviewers.map(profile => profile.name).sort(), config.workers.map(profile => profile.name).sort()]);
}

/** Beside the master's other private launch state, outside every worktree. */
export const reviewerProfileRefusalPath = (config: Pick<MasterConfig, 'credentialFile'>) =>
  resolve(dirname(config.credentialFile), `${basename(config.credentialFile).replace(/\.token$/, '')}.reviewer-profile-refusals.json`);

/** The unknown reviewer profile launches are being refused for, or null while none is refused. */
export async function readReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile'>): Promise<ReviewerProfileRefusal | null> {
  try { return reviewerProfileRefusalSchema.parse(JSON.parse(await readFile(reviewerProfileRefusalPath(config), 'utf8'))); } catch { return null; }
}

/** Count one more consecutive refusal of `profile`; a change to the configured profiles starts the count over. */
export async function recordReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile' | 'workers' | 'reviewers'>, profile: string, now = Date.now()): Promise<ReviewerProfileRefusal> {
  const known = await readReviewerProfileRefusal(config), profiles = configuredProfileFingerprint(config);
  const refusal = reviewerProfileRefusalSchema.parse({ version: 1, profile: profile.slice(0, 100), refusals: known && known.profile === profile && known.profiles === profiles ? known.refusals + 1 : 1, at: new Date(now).toISOString(), profiles });
  await atomicPrivateWrite(reviewerProfileRefusalPath(config), refusal);
  return refusal;
}

/** A launch got past the profile lookup: reviews launch again, so the fault is over. */
export async function clearReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile'>): Promise<void> {
  await rm(reviewerProfileRefusalPath(config), { force: true });
}

async function reviewBuildArgv(worktree: string): Promise<string[] | null> {
  const manager = packageManager(worktree), declaredBuild = declaredBuildArgv(worktree, manager), build = declaredBuild ?? buildArgv(manager, null);
  const scripts = await readFile(join(worktree, 'package.json'), 'utf8').then(text => JSON.parse(text)?.scripts, () => undefined);
  return build && (declaredBuild || scripts?.build || (manager.name === 'pnpm' && manager.workspace)) ? build : null;
}

export async function launchReview(root: string, work: Work, profileName: string | undefined, agents: { name?: string }[], observedAt: string, dependencies: {
  run?: ChildRun;
  coordinatorRoot?: string;
  now?: () => Date;
  requestId?: string;
  request?: { sha: string; baseSha: string; policyRevision: number };
  probe?: FleetProbe;
  prompt?: PromptDelivery;
  start?: StartBounds;
  filesystem?: FilesystemProbe;
  sandbox?: SessionSandboxProbe;
  verificationMaps?: (root: string, baseBranch: string) => Promise<VerificationMap[]>;
  postMerge?: { mergeSha: string; baseTip?: string };
  product?: boolean;
  refuseServeTurn?: boolean;
  browserTool?: (environment: { PATH?: string }) => string | null;
  recordCouldNotRun?: (config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, review: { reviewer: string; sha: string; baseSha: string; reason: string }) => Promise<unknown>;
  registerLaunch?: (work: Work, launch: ControlPlaneLaunchInput) => Promise<{ launch: string }>;
  headless?: HeadlessExec | null;
  headlessStartupMs?: number;
  replaceDead?: boolean;
  sessionHost?: (kind: string) => Promise<string | null>;
} = {}) {
  dependencies = { ...dependencies, coordinatorRoot: sessionCoordinatorRoot(root, dependencies) };
  const now = dependencies.now ?? (() => new Date()), run = dependencies.run ?? defaultChildRun;
  if (insideMasterConfinement()) throw new Error('Review execution belongs to the unconfined host master run loop; the durable control-plane review request remains queued.');
  const headless = dependencies.headless ?? defaultHeadlessExec();
  const config = await loadMasterConfig(root), cli = config.cliPath ?? launcherPath;
  const postMerge = dependencies.postMerge, product = !!dependencies.product;
  if (product && postMerge) throw new Error('A product review judges a candidate head, never a delivered merge commit');
  const profile: ReviewerProfile | undefined = profileName ? config.reviewers.find(item => item.name === profileName) : selectReviewerProfile(config).profile ?? defaultReviewerProfile;
  if (!profile) {
    // GY-1850: count consecutive unknown-profile refusals and back off to 5 minutes once at limit until profiles change.
    if (profileName) {
      const at = now().getTime(), known = await readReviewerProfileRefusal(config);
      if (known && known.profile === profileName && known.profiles === configuredProfileFingerprint(config)
        && known.refusals >= reviewerProfileRefusalLimit && at - Date.parse(known.at) < reviewerProfileRetryMs)
        throw new UnknownReviewerProfileError(profileName, `Unknown reviewer profile ${profileName}: refused ${known.refusals} launches in a row (last at ${known.at}); backing off to one attempt every ${reviewerProfileRetryMs / 60_000} minutes until the profiles change — write them with mainworks master environments --apply`);
      await recordReviewerProfileRefusal(config, profileName, at);
      throw new UnknownReviewerProfileError(profileName, `Unknown reviewer profile ${profileName}`);
    }
    throw new Error('Add a reviewer profile with master reviewer add before launching a review');
  }
  if (await readReviewerProfileRefusal(config)) await clearReviewerProfileRefusal(config);
  const binding = postMerge ? await postMergeBinding(root, work, postMerge, dependencies.run) : assertReviewCandidate(work, observedAt, dependencies.request);
  const reviewerIdentity = profile.agentName;
  if (!postMerge && implementerIdentities(work).includes(reviewerIdentity)) throw new Error(`${reviewerIdentity} implemented ${work.key}; an identity cannot independently review its own work`);
  const verdictToken = randomBytes(32).toString('hex');
  const verdictTokenHash = createHash('sha256').update(verdictToken, 'utf8').digest('hex');
  const id = randomUUID(), sessionDirectory = resolve(reviewerCredentialDirectory(config), 'sessions', id);
  const reservation = await updateReviewLedger(root, async ledger => {
    const kind = reviewLaunchKind({ postMerge: !!postMerge, product });
    const pendings = ledger.reviews.filter(record => record.state === 'pending' && record.key === work.key && reviewLaunchKind({ postMerge: !!record.postMerge, product: !!record.product }) === kind);
    const current = pendings.find(pending => !staleReviewReason(pending, [work]));
    let replacedSession: string | undefined;
    if (current) {
      const currentLive = agents.some(agent => agent.name === current.agentName) || (!current.pane && !!liveRun(current.agentName));
      if (dependencies.replaceDead && !currentLive) {
        replacedSession = current.session;
        await closeReviewSession(root, current, { run: dependencies.run, now }, { state: 'failed', resolution: 'replaced by master review: the reviewer session was not live', force: true });
      } else {
        return { refusal: new ReviewSessionPending(`A reviewer session for ${work.key} is already ${current.launching ? 'being launched' : 'pending'} on ${current.sha.slice(0, 7)} (${current.agentName}${current.requestId ? `, request ${current.requestId}` : ''}); one review request is answered by one session, so no second one is launched`,
          work.key, { sha: current.sha, agentName: current.agentName, ...(current.requestId ? { requestId: current.requestId } : {}) }) };
      }
    }
    const answered = dependencies.requestId ? answeringRecord(ledger.reviews, dependencies.requestId, binding.sha, work.observation) : null;
    if (answered) return { refusal: new ReviewSessionPending(`Reviewer session ${answered.agentName} already answered ${work.key} review request ${dependencies.requestId} on ${binding.sha.slice(0, 7)} with ${answered.verdict!.state} (review ${answered.verdict!.reviewId}); one request yields one verdict, so no second session is launched and the control plane settles the request once it observes that verdict`,
      work.key, { sha: binding.sha, agentName: answered.agentName, requestId: dependencies.requestId!, answered: { state: answered.verdict!.state, reviewId: answered.verdict!.reviewId, at: answered.closedAt ?? answered.verdict!.submittedAt } }) };
    for (const pending of pendings) if (pending.state === 'pending') await closeReviewSession(root, pending, { run: dependencies.run, now }, { state: 'cancelled', resolution: staleReviewReason(pending, [work])!, force: true });
    const failedAccounts = dependencies.requestId
      ? [...new Set(ledger.reviews.filter(entry => entry.requestId === dependencies.requestId && entry.state === 'failed' && entry.account).map(entry => entry.account!))] : [];
    const serving = requestSessionInHerdr(ledger.reviews, agents, config.reviewers, { key: work.key, sha: binding.sha, requestId: dependencies.requestId });
    if (serving) return { refusal: new ReviewSessionPending(`Reviewer session ${serving} is already visible in Herdr for ${work.key}${dependencies.requestId ? ` review request ${dependencies.requestId}` : ` on ${binding.sha.slice(0, 7)}`}; one review request is answered by one session`,
      work.key, { sha: binding.sha, agentName: serving, ...(dependencies.requestId ? { requestId: dependencies.requestId } : {}) }) };
    const attempt = dependencies.requestId ? ledger.reviews.filter(entry => entry.requestId === dependencies.requestId).length + 1 : undefined;
    const agentName = sessionAgentName(profile, { id, requestId: dependencies.requestId, attempt });
    if (agents.some(agent => agent.name === agentName)) return { refusal: new Error(`Reviewer agent ${agentName} is already visible in Herdr`) };
    if (ledger.reviews.some(entry => entry.state === 'pending' && entry.launching && entry.agentName === agentName)) return { refusal: new Error(`Reviewer agent ${agentName} is already being launched for another request`) };
    const requestedAt = now().toISOString();
    const reviewRound = reviewHistory(ledger.reviews, binding, reviewerIdentity, !postMerge ? earlierChangeRequest(work.observation, binding.sha) : null);
    const record: ReviewRecord = reviewRecordSchema.parse({ id, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, reviewRound, reviewInputs: { criteria: work.criteria, scenarioRequirements: work.scenarioRequirements },
      profile: profile.name, agentName, pane: null, sessionDirectory, requestedAt, tokenExpiresAt: new Date(Date.parse(requestedAt) + 3_600_000).toISOString(), state: 'pending', launching: true,
      ...(dependencies.requestId ? { requestId: dependencies.requestId, attempt } : {}),
      mode: 'control-plane', verdictTokenHash, ...(postMerge ? { postMerge: true } : {}), ...(product ? { product: true } : {}) });
    ledger.reviews.push(record);
    return { record, failedAccounts, replacedSession };
  }).catch(error => {
    if (refusalCode(error) !== 'review-reserved') throw error;
    return { refusal: new ReviewSessionPending(`A reviewer session for ${work.key} on ${binding.sha.slice(0, 7)} is already reserved by another launch; one review request is answered by one session, so no second one is launched`, work.key, { sha: binding.sha, agentName: String((error as Refusal).details?.agentName ?? 'unknown') }) };
  });
  if ('refusal' in reservation) throw reservation.refusal;
  const { agentName } = reservation.record;
  const excludeAccounts = [...new Set([...(dependencies.probe?.exclude ?? []), ...reservation.failedAccounts])];
  if (reservation.replacedSession) {
    const end = dependencies.probe?.registry ? (id: string, reason: string) => dependencies.probe!.registry!.end(id, reason) : (id: string, reason: string) => endRegistrySessionById(config, id, reason);
    await end(reservation.replacedSession, 'replaced by master review: the reviewer session was not live').catch(() => {});
  }
  const release = () => updateReviewLedger(root, ledger => { ledger.reviews = ledger.reviews.filter(entry => entry.id !== id); }).catch(() => {});

  try {
    await holdRepeatedLimitAccount(config, work, now().getTime(), { registry: dependencies.probe?.registry }, 'reviewer').catch((error: unknown) => {
      throw new Error(`${work.key}'s last reviewer sessions each ended on one account's limit notice, and the hold that keeps the next launch off it could not be placed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500), { cause: error });
    });
    const reviewGroup = product ? 'product' : postMerge ? 'post-merge' : undefined;
    const pickAccount = (exclude?: string[]) => selectAccount(config, 'reviewer', profile, { ...dependencies.probe, principal: reviewerIdentity, ...(exclude?.length ? { exclude } : {}), work: work.key, ...(reviewGroup ? { group: reviewGroup } : {}) });
    const selected = await pickAccount(excludeAccounts).catch(error => {
      if (!reservation.failedAccounts.length || !(error instanceof NoHealthyAccountError)) throw error;
      return pickAccount();
    });
    return await onSelectedSession(selected, `reviewer launch for ${work.key} failed`, async () => {
      const cliRefusal = cliUnreachableRefusal(config, credentialMaskFor(config, {}));
      if (cliRefusal) throw new LauncherUnavailableError(cliRefusal);
      const checkout = await allocateManagedCheckout(root, config, 'review', binding.key, binding.sha, id, dependencies.filesystem);
      await anchorSessionCheckout(root, checkout.directory, dependencies.run);
      const discard = () => removeSessionCheckout(root, dirname(checkout.directory), checkout.directory).catch(() => {});
      const cleanupSession = async () => { await rm(sessionDirectory, { recursive: true, force: true }); await discard(); };
      const recordCouldNotRun = dependencies.recordCouldNotRun ?? recordCouldNotRunReview;
      const reportProductFailure = async (error: unknown) => {
        const failedStep = containedStepOf(error);
        if (product && failedStep) await postContainedStepFailure(config, work, { ...failedStep, step: 'review', sha: binding.sha }).catch(() => {});
      };
      const minted = { expiresAt: new Date(now().getTime() + 3_600_000).toISOString() };
      try { await mkdir(sessionDirectory, { recursive: true, mode: 0o700 }); } catch (error) { await discard(); throw error; }
      const changedAssertions = product ? [] : await Promise.resolve()
        .then(() => run('git', ['-C', root, 'diff', '--no-color', '--no-ext-diff', binding.baseSha, binding.sha]))
        .then(raw => extractChangedAssertions(String(raw)).slice(0, 200), () => [] as ChangedAssertion[]);
      let registered: { launch: string } | null = null;
      try {
        await writeReviewBinding(sessionDirectory, { repository: config.repository, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, criteriaOnly: true,
          mode: 'control-plane' as const, head: binding.sha, baseTip: binding.baseSha, verdictToken,
          ...(!postMerge && reservation.record.reviewRound?.previousHead ? { previousHead: reservation.record.reviewRound.previousHead,
            ...(earlierBindingPaths(reservation.record.reviewRound.earlierFindings).length ? { earlierPaths: earlierBindingPaths(reservation.record.reviewRound.earlierFindings) } : {}) } : {}),
          ...(changedAssertions.length ? { changedAssertions } : {}) });
        registered = await (dependencies.registerLaunch ?? registerControlPlaneLaunch(config))(work, { reviewer: reviewerIdentity, head: binding.sha, baseTip: binding.baseSha, tokenHash: verdictTokenHash, expiresAt: minted.expiresAt, postMerge: !!postMerge, ...(product ? { product: true } : {}), ...(changedAssertions.length ? { changedAssertions } : {}) });
      } catch (error) { await cleanupSession(); throw error; }
      const writable = await sessionWritable(root, config, checkout.directory);
      const prepareAccountLaunch = async (account: Parameters<typeof accountLaunch>[1]) => {
        const launch = accountLaunch(profile, account, { writable, headless: true });
        const harness = await prepareSessionHarness(root, config, { role: 'reviewer', kind: launch.kind, profile: profile.name, pr: binding.pr, checkout: checkout.worktree });
        return {
          kind: launch.kind!, account: account?.name ?? null, args: [...launch.args, ...harness.args],
          environment: withVerificationPath(harness.environment, launch.environment), launchEnvironment: launch.environment,
          contract: launch.contract, role: harness.role, plan: launch.plan,
          ...(launch.loginHome ? { loginHome: { ...launch.loginHome, cliPath: config.cliPath } } : {}),
          credentialMask: credentialMaskFor(config, { credentialFile: null, runtimeHomes: runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind) }),
        };
      };
      const delivery: RequestDelivery = 'request';
      let answered: Promise<Awaited<ReturnType<typeof postReview>>> | null = null, headlessContext: HeadlessReviewContext | null = null;
      let serving: { url: string; directory: string; close: () => Promise<void> } | null = null, noApp = false;
      let remoteServe: { url: string; prefix: string[]; prepareLocal: () => Promise<{ url: string; directory: string; close: () => Promise<void> }> } | null = null;
      const on = { current: selected };
      let approvals: ReturnType<typeof accountLaunch>['plan']['approvals'];
      try {
        const prepared = await prepareAccountLaunch(selected.account);
        approvals = prepared.plan.approvals;
        await verifySessionSandbox('reviewer', { kind: prepared.kind, args: prepared.args, environment: prepared.launchEnvironment }, checkout.directory, writable, dependencies.sandbox, true, prepared.credentialMask, dependencies.coordinatorRoot);
        const host = await (dependencies.sessionHost ?? (kind => remoteSessionHost(kind, () => liveSessionHosts(root))))(prepared.kind).catch(() => null);
        if (host) await run('git', ['-C', root, 'worktree', 'add', '--detach', checkout.worktree, binding.sha]);
        if (product) {
          let installError: string | null = null;
          const tool = dependencies.browserTool ? dependencies.browserTool({ PATH: process.env.PATH })
            : await provisionBrowserTool().catch((error: Error) => { installError = error.message; return null; });
          const refusal = productLaunchRefusal(config, prepared.credentialMask, tool, installError);
          if (refusal) {
            await recordCouldNotRun(config, work, { reviewer: reviewerIdentity, sha: binding.sha, baseSha: binding.baseSha, reason: refusal }).catch(() => {});
            throw new Error(`The product review of ${binding.key} could not run: ${refusal}`);
          }
          prepared.environment.PATH = [dirname(tool!), prepared.environment.PATH ?? process.env.PATH ?? ''].filter(Boolean).join(':');
          prepared.environment.GRAPHYARD_URL = prepared.environment.MAINWORKS_URL = config.url;
          prepared.environment.GRAPHYARD_CLI = prepared.environment.MAINWORKS_CLI = cli;
          if (work.preview?.state !== 'running') {
            const report = await servingReport(root, config.repository, config.baseBranch, args => Promise.resolve(run('git', ['-C', root, ...args])).then(String)).catch(() => null);
            if (!report?.serve?.url || report.unconfigured || report.serve.failure) {
              const declared = await headServeDeclaration(root, binding.sha, dependencies.run);
              const prepareLocalServe = async () => {
                if (!existsSync(checkout.worktree)) await run('git', ['-C', root, 'worktree', 'add', '--detach', checkout.worktree, binding.sha]);
                const stepFailed = async (argv: string[], error: unknown, startedAt: number, contained: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv; label?: string }) => {
                  const reason = `${argv.join(' ')} failed in the review checkout of ${binding.sha.slice(0, 12)}: ${failedStepTail(error, Date.now() - startedAt)}`;
                  const containedStep: ContainedStepInput = { step: 'review', label: contained.label ?? argv.join(' '), argv: contained.argv, cwd: contained.cwd, env: contained.env, error: reason, sha: binding.sha };
                  await recordCouldNotRun(config, work, { reviewer: reviewerIdentity, sha: binding.sha, baseSha: binding.baseSha, reason, containedStep }).catch(() => {});
                  return new Error(reason);
                };
                const buildEnv = runEnvironment(process.env, { TMPDIR: join(checkout.directory, 'tmp'), XDG_CACHE_HOME: join(checkout.directory, 'cache'), npm_config_cache: join(checkout.directory, 'npm') });
                await Promise.all([buildEnv.TMPDIR, buildEnv.XDG_CACHE_HOME].map(path => mkdir(path, { recursive: true })));
                if ((await shareDependencies(root, checkout.worktree)).skipped.length && lockfiles.some(name => existsSync(join(checkout.worktree, name)))) {
                  const argv = installArgv(packageManager(checkout.worktree)), install = containedInstall(checkout.worktree, argv), installEnv = npmCiEnvironment(), startedAt = Date.now();
                  try { await run(install.command, install.args, { cwd: checkout.worktree, env: installEnv, timeoutMs: 600_000 }); }
                  catch (error) { throw await stepFailed(argv, error, startedAt, { argv: [install.command, ...install.args], cwd: checkout.worktree, env: installEnv, label: argv.join(' ') }); }
                }
                const build = await reviewBuildArgv(checkout.worktree);
                if (build) {
                  const startedAt = Date.now();
                  try { await run(build[0]!, build.slice(1), { cwd: checkout.worktree, env: buildEnv, timeoutMs: 1_200_000 }); }
                  catch (error) { throw await stepFailed(build, error, startedAt, { argv: build, cwd: checkout.worktree, env: buildEnv, label: build.join(' ') }); }
                }
                return serveReviewHead({ root, id, worktree: checkout.worktree, serve: declared!, env: buildEnv, refuseTurn: dependencies.refuseServeTurn });
              };
              if (declared && host) {
                const port = String(await freePort()), target = new URL(declared.url);
                target.port = port;
                remoteServe = { url: target.origin, prefix: serveStarter(declared, target.href, port, await reviewBuildArgv(checkout.worktree)), prepareLocal: prepareLocalServe };
              } else if (declared) serving = await prepareLocalServe();
              else noApp = true;
            }
          }
        }
        headlessContext = { id, sha: binding.sha, reviewer: reviewerIdentity, kind: prepared.kind, cliPath: cli,
          GH_CONFIG_DIR: sessionDirectory, GRAPHYARD_REVIEW: `${binding.key}@${binding.sha}`, GRAPHYARD_URL: config.url,
          ...(serving ? { serve: serving.directory } : {}) };
        if (product) await mkdir(headlessContext.screenshots = host ? join(checkout.worktree, '.mainworks-screenshots') : join(checkout.directory, 'screenshots'), { recursive: true });
        const memory = await readProjectMemory(root).catch(() => null);
        const maps = await (dependencies.verificationMaps ?? readVerificationMaps)(root, config.baseBranch).catch(() => []);
        const request = (answer?: string) => reviewPrompt(config, binding, checkout, undefined, reservation.record.reviewInputs!.criteria, reservation.record.reviewRound, work.observation?.candidate.sha === binding.sha ? work.observation.files : null, null, memory, { maps, paths: [...new Set([work.description, ...work.criteria.map(criterion => criterion.text)].flatMap(namedPaths))] }, { head: binding.sha, baseTip: binding.baseSha, ...(postMerge ? { postMerge: { mergeSha: postMerge.mergeSha } } : {}), ...(changedAssertions.length ? { changedAssertions } : {}), ...(product ? { product: true, trialEvidence: productTrialEvidence(work, binding.sha), ...(work.preview?.state === 'running' ? { previewUrl: `${config.url}${work.preview.path}/` } : {}), ...(serving ? { servedUrl: serving.url } : remoteServe ? { servedUrl: remoteServe.url } : {}), ...(noApp ? { noApp: true } : {}) } : {}), ...(answer ? { answer } : {}) }, reservation.record.reviewInputs?.scenarioRequirements);
        const moveAccount = moveOffLoggedOutAccount(config, profile, work.key, on, dependencies.probe, next => prepareAccountLaunch(next.account));
        const diffAndAnswer = `${await reviewDiff(root, binding.baseSha, binding.sha, dependencies.run)}\n${headlessReviewAnswer(binding.key, product, headlessContext.screenshots)}`;
        ({ settled: answered } = await startHeadlessSession({ name: agentName, work: binding.key, subject: id, kind: prepared.kind, account: on.current.account?.name ?? profileAccount(profile.name), args: prepared.args, environment: prepared.environment, directory: host ? checkout.worktree : checkout.directory,
          ...(prepared.loginHome ? { loginHome: prepared.loginHome } : {}),
          contract: prepared.contract, coordinatorRoot: dependencies.coordinatorRoot, credentialMask: prepared.credentialMask, role: prepared.role, exec: headless, moveAccount,
          ...(dependencies.headlessStartupMs !== undefined ? { startupMs: dependencies.headlessStartupMs } : {}),
          ...(host ? { remote: { host, cli, ...(remoteServe ? { prefix: remoteServe.prefix, onLocalFallback: async () => {
            serving = await remoteServe!.prepareLocal();
            headlessContext!.serve = serving.directory;
            await updateReviewLedger(root, ledger => { const record = ledger.reviews.find(entry => entry.id === id); if (record) record.serve = serving!.directory; }).catch(() => {});
            return request(diffAndAnswer);
          } } : {}) } } : {}),
          onRun: async runInfo => {
            headlessContext!.kind = runInfo.kind;
            await updateReviewLedger(root, ledger => { const record = ledger.reviews.find(entry => entry.id === id); if (record) { record.headless = runInfo; record.session = registrySessionOf(on.current); if (on.current.account?.name) record.account = on.current.account.name; } });
          },
          holdAccount: notice => recordObservedExhaustion(config, on.current.account?.name ?? profileAccount(profile.name), { at: now().toISOString(), resetsAt: notice.resetsAt, reason: notice.reason, role: 'reviewer', profile: profile.name, work: binding.key }, now().getTime(), { registry: dependencies.probe?.registry, smoke: dependencies.probe?.smoke }),
          prompt: request(diffAndAnswer),
          answer: output => postHeadlessReview(root, headlessContext!, output, dependencies.run), root, route: 'review', context: headlessContext }));
      } catch (error) {
        await reportProductFailure(error);
        await serving?.close();
        await on.current.release?.(`reviewer launch failed: ${String(error)}`.slice(0, 400));
        await cleanupSession();
        throw writeFailure(error, `Launching the ${binding.key} reviewer session (${String((error as Error)?.message ?? error).split('\n')[0]})`, checkout.directory);
      }
      let record: ReviewRecord;
      try {
        record = await updateReviewLedger(root, ledger => {
          const index = ledger.reviews.findIndex(entry => entry.id === id);
          const { launching: _launching, ...reserved } = index >= 0 ? ledger.reviews[index] : reservation.record;
          const settled: ReviewRecord = reviewRecordSchema.parse({ ...reserved, pane: null, tokenExpiresAt: minted.expiresAt, delivery, ...(registrySessionOf(on.current) ? { session: registrySessionOf(on.current) } : {}), ...(on.current.account?.name ? { account: on.current.account.name } : {}), checkout: checkout.directory, ...(serving ? { serve: serving.directory } : {}), criteriaOnly: true, ...(registered ? { launch: registered.launch } : {}), acknowledgedAt: reserved.acknowledgedAt ?? now().toISOString() });
          if (index >= 0) ledger.reviews[index] = settled; else ledger.reviews.push(settled);
          return settled;
        });
      } catch (error) {
        liveRun(agentName)?.run.cancel('its ledger record could not be written');
        await serving?.close();
        await on.current.release?.('the review ledger could not be written');
        await cleanupSession(); throw error;
      }
      if (answered) void answered.finally(() => on.current.release?.(`the headless review of ${work.key} finished`)).then(posted => settleHeadlessReview(root, headlessContext!, posted, { run: dependencies.run, now }), async failure => {
        await reportProductFailure(failure);
        return settleHeadlessReview(root, headlessContext!, failure instanceof Error ? failure.message : String(failure), { run: dependencies.run, now });
      }).catch(() => {});
      void answered?.then(() => serving?.close(), () => serving?.close());
      return { review: record.id, requestId: record.requestId ?? null, work: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, profile: profile.name, agentName,
        pane: record.pane, checkout: checkout.directory, reviewer: reviewerIdentity, tokenExpiresAt: minted.expiresAt, approvals, delivery, mode: 'control-plane' as const, launch: registered?.launch ?? null,
        account: on.current.account ? { environment: on.current.account.name, kind: on.current.account.kind, quota: on.current.health?.quota ?? null, skipped: on.current.skipped } : null,
        recorded: 'the request is recorded; master status reconciles the verdict and closes the session' };
    });
  } catch (error) { await release(); throw error; }
}

/** What a control-plane launch registers with the control plane (server/review-verdict.ts `reviewLaunchBodySchema`). */
export interface ControlPlaneLaunchInput { reviewer: string; head: string; baseTip: string; tokenHash: string; expiresAt: string; postMerge: boolean; product?: boolean; changedAssertions?: ChangedAssertion[] }
/** The paths the earlier round's findings named (GY-1988), de-duplicated and bounded, for the session's binding. */
function earlierBindingPaths(findings: readonly string[] | undefined): string[] {
  return [...new Set((findings ?? []).map(finding => findingLocation(finding)?.path).filter((path): path is string => !!path))].slice(0, 10);
}
/** The default registration: `POST /api/work/:id/review-launch` with the loop's coordinator credential, keyed on the launch so a retry replays. */
function registerControlPlaneLaunch(config: Pick<MasterConfig, 'url' | 'credentialFile'>) {
  return async (work: Work, launch: ControlPlaneLaunchInput): Promise<{ launch: string }> => {
    const response = await postWorkRoute(config, work, 'review-launch', `review-launch:${launch.tokenHash}`, launch);
    const result = await response.json().catch(() => ({})) as { launch?: string; error?: string };
    if (!response.ok) throw new Error(`The control plane refused the reviewer launch of ${work.key} (${response.status}): ${result?.error ?? 'no reason given'}`);
    if (typeof result.launch !== 'string') throw new Error(`The control plane registered the reviewer launch of ${work.key} without a launch id`);
    return { launch: result.launch };
  };
}
/**
 * The binding of a post-merge review (GY-1525 AC-4): the delivered merge commit against its first
 * parent, under the item's own key, change number and policy revision. The parent is read from the
 * coordinator checkout's object store, which holds every commit the merge writer pushed.
 */
async function postMergeBinding(root: string, work: Work, postMerge: { mergeSha: string; baseTip?: string }, run: ChildRun = defaultChildRun): Promise<ReviewBinding> {
  if (work.stage !== 'done' || work.delivery?.mergeSha !== postMerge.mergeSha) throw new Error(`${work.key} is not delivered as ${postMerge.mergeSha.slice(0, 12)}; a post-merge review judges the delivered merge commit`);
  if (work.postMergeReview !== 'owed') throw new Error(`${work.key} owes no post-merge review${work.postMergeReview === 'reviewed' ? ': its verdict is recorded' : ''}`);
  let baseTip = postMerge.baseTip;
  if (!baseTip) {
    const parent = String(await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `${postMerge.mergeSha}^1`])).trim();
    if (!/^[0-9a-f]{40}$/.test(parent)) throw new Error(`The coordinator checkout does not hold ${postMerge.mergeSha.slice(0, 12)}; a post-merge review reads the merge commit from the shared object store`);
    baseTip = parent;
  }
  const pr = work.candidate?.pr || work.submission?.pr || 1;
  return { key: work.key, pr, sha: postMerge.mergeSha, baseSha: baseTip, policyRevision: work.policyRevision, author: work.candidate?.author ?? submittingPrincipal(work) ?? 'unknown', branch: work.candidate?.branch ?? '' };
}

/** The identity that submitted the item's candidate: the owner of the submitting attempt, as the control plane recorded its assignment. */
function submittingPrincipal(work: Work): string | null {
  const epoch = work.submission?.epoch;
  if (epoch === undefined) return null;
  return work.lastAssignment?.epoch === epoch ? work.lastAssignment.owner : work.workspaces.find(entry => entry.epoch === epoch)?.owner ?? null;
}

/**
 * `master review GY-N [PROFILE]`: launch the bound reviewer on the item's exact current candidate.
 *
 * The launch answers the control plane's own open request for that head, as the loop's would, and
 * is recorded as that request's next attempt. That is what forces a further attempt for a request
 * whose session already settled without satisfying the review gate — a dismissed approval, a
 * reviewer that stopped — which no automatic relaunch follows. A head with no open request (the
 * recovery path for a launch the loop refused) records none.
 */
export async function reviewCommand(root: string, args: string[], snapshot: { work: Work[]; now: string }, agents: { name?: string }[], dependencies: Parameters<typeof launchReview>[5] = {}) {
  if (!args[0]) throw new Error('Use master review GY-N [PROFILE]');
  const work = snapshot.work.find(item => item.id === args[0] || item.key === args[0]);
  if (!work) throw new Error(`Unknown work item ${args[0]}`);
  const request = liveReviewRequest(work);
  return launchReview(root, work, args[1], agents, snapshot.now, { ...dependencies, replaceDead: true, ...(request ? { requestId: request.id } : {}) });
}


/**
 * A dismissal is GitHub withdrawing a verdict, never the reviewer giving one: the review gate
 * still refuses, so the session that collected it answered nothing. This is the resolution such
 * a session is recorded unanswered with, and it distinguishes the two causes, because they need
 * different heads. `dismiss_stale_reviews` dismisses an approval when the head it was bound to is
 * replaced, and the review the control plane then wants is of the new head. A dismissal while the
 * candidate is unchanged — a recomputed merge base, a dismissal by hand — leaves the same commit
 * needing the same review, and demanding a new head for it would cost a rework round for a
 * candidate nobody found fault with.
 */
/** The launch the item registers for this control-plane record: the one the record names, or the item's standing launch for the record's head and kind. */
function controlPlaneLaunch(record: Pick<ReviewRecord, 'key' | 'sha' | 'launch'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>, work: Work[] | undefined): ControlPlaneReviewLaunch | null {
  const item = work?.find(candidate => candidate.key === record.key);
  if (!item) return null;
  const launches = reviewLaunchesOf(item);
  if (record.launch) return launches.find(launch => launch.id === record.launch) ?? null;
  const kind = reviewLaunchKind({ postMerge: !!record.postMerge, product: !!record.product });
  return launches.find(launch => launch.head === record.sha && reviewLaunchKind(launch) === kind) ?? null;
}
/** A control-plane session's verdict (GY-1525), read from the item's registered launch; null while none is recorded. */
export function controlPlaneVerdict(record: Pick<ReviewRecord, 'key' | 'sha' | 'launch'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>, work: Work[] | undefined): ObservedVerdict {
  const verdict = controlPlaneLaunch(record, work)?.verdict;
  return verdict && verdict.sha === record.sha ? { state: verdict.state, reviewer: verdict.reviewer, reviewId: verdict.reviewId, submittedAt: verdict.submittedAt } : null;
}
/** Why a control-plane session's launch was refused by the control plane (independence), so the record settles failed with the reason. */
export function controlPlaneRefusal(record: Pick<ReviewRecord, 'key' | 'sha' | 'launch'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>, work: Work[] | undefined): string | null {
  const launch = controlPlaneLaunch(record, work);
  return launch?.refused ? `the control plane refused the verdict: ${launch.refused.reason}`.slice(0, 900) : null;
}

export function dismissalResolution(record: Pick<ReviewRecord, 'key' | 'sha' | 'baseSha' | 'policyRevision'>, work: Work[] | undefined): string {
  const moved = staleReviewReason(record, work);
  return moved
    ? `the approval of ${record.sha.slice(0, 12)} was dismissed and ${moved}; the request for the current head is answered afresh`
    : `the approval of ${record.sha.slice(0, 12)} was dismissed while it was still the candidate; the same commit is reviewed again`;
}

/**
 * Why a pending session no longer reviews the candidate: the head it was launched for was
 * replaced, or the item left review altogether. The session is closed and its token withdrawn;
 * a verdict it managed to post for the old head settles nothing the record does not already say.
 */
/** A session Herdr reports finished or blocked is given this long to post its verdict before it is recorded as failed. */
export const reviewIdleGraceMs = reviewLedgerSpec.idleGraceMs;
/**
 * GY-193: a session that took up its request and then stopped without posting has judged the head
 * and only failed to post. The post-your-verdict reminder goes to it once, and when no verdict
 * follows within this bound the session is settled as failed, so the dispatcher relaunches the
 * request at once rather than after the full idle grace and a retry wait.
 */
export const reviewVerdictReminderMs = 120_000;
/**
 * GY-3164: how long a review session that reports running — the one case the idle grace above
 * never reaches, since `idleSince` arms only for a session Herdr reports done, idle or blocked —
 * may post no verdict and change no output before it is ended and its review relaunched once on
 * another reviewer profile. Configured as `run.reviewSilenceMinutes` (default 10). The output the
 * bound reads is the session's own screen with the runtime's frame stripped (`sessionWords`): a
 * session stuck at a spinner or a menu shows no words change, while one at work does.
 */
export const defaultReviewSilenceMinutes = 10;
export const reviewSilenceMs = (config: Pick<MasterConfig, 'run'>) => (config.run.reviewSilenceMinutes ?? defaultReviewSilenceMinutes) * 60_000;
/**
 * The settle of a silent review session (GY-3164): the resolution names the silent minutes, and
 * the request's next attempt — the dispatch tick's relaunch, on another reviewer profile when one
 * is configured (`preferFreshProfiles`; a single-profile install reuses it) — carries them.
 */
export const silentReviewReason = (minutes: number) => `silent for ${minutes} minute${minutes === 1 ? '' : 's'}: the reviewer session posted no verdict and changed no output, so it is ended and its review relaunched on another reviewer profile`;
/**
 * How many times the settled-pane sweep in `reconcileReviews` closes one settled reviewer's pane
 * before it stops and reports the held name instead (GY-1072): a close Herdr keeps refusing costs
 * this many ledger writes, not one per tick for as long as it refuses.
 */
export const settledCloseAttempts = 3;
/** The resolutions a judged session that never posted settles with; the dispatcher relaunches these at once. */
export const unpostedVerdict = /^the reviewer session (?:finished \(|ended waiting on input)/;

export function staleReviewReason(record: Pick<ReviewRecord, 'key' | 'sha' | 'baseSha' | 'policyRevision'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>, work: Work[] | undefined): string | null {
  const item = work?.find(candidate => candidate.key === record.key);
  if (!item) return null;
  // A post-merge review (GY-1525) judges the delivered merge commit: it is stale only when the item is not delivered as that commit.
  if (record.postMerge) return item.delivery?.mergeSha === record.sha ? null : `the item is not delivered as ${record.sha.slice(0, 12)}`;
  if (item.stage === 'done' || item.observation?.merged) return 'the work is delivered';
  if (item.reworkRequested) return 'rework was requested for the item';
  if (!item.submission || !item.candidate) return 'the item no longer has a submitted candidate';
  if (item.candidate.sha !== record.sha) return `head changed from ${record.sha.slice(0, 12)} to ${item.candidate.sha.slice(0, 12)}`;
  // GY-3684: a product review stands for the head and policy revision, not the base tip, so a main
  // move never stales a product review in flight.
  if (!record.product) {
    // The record's base is the diff base its session judged: the head's merge base then, not the
    // tip, so a tip that moved past it without changing that merge base does not stale the session.
    const base = item.observation?.mergeBase ?? item.candidate.baseSha;
    if (base !== record.baseSha) return `base changed from ${record.baseSha.slice(0, 12)} to ${base.slice(0, 12)}`;
  }
  if (item.policyRevision !== record.policyRevision) return `policy revision changed from ${record.policyRevision} to ${item.policyRevision}`;
  return null;
}

const paneKey = (pane: string | null | undefined, agentName: string | null | undefined) => `${pane ?? ''}\0${agentName ?? ''}`;
/** Remove a settled record's reviewer credential directory: null once it is gone, else the failure to keep on the record. */
async function withdrawCredential(record: Pick<ReviewRecord, 'sessionDirectory'>): Promise<string | null> {
  try { await rm(record.sessionDirectory, { recursive: true, force: true }); return null; }
  catch (error) { return `the reviewer credential directory ${record.sessionDirectory} could not be removed: ${error instanceof Error ? error.message : 'unknown reason'}`.slice(0, 500); }
}

/**
 * Settle one record: close its pane, withdraw the session credential, and record the outcome.
 * A record whose pane Herdr could not close stays pending, so the close is retried, unless
 * `force` applies: a posted verdict, or a head the candidate has replaced, settles the record
 * even when that confirmation fails — such a session decides nothing further for the candidate —
 * with the close failure kept on the record as attention. The credential is withdrawn on every
 * path that settles the record: nothing revisits a settled record, so a session directory left
 * behind there would never be removed at all, while a record that stays pending is retried.
 */
async function closeReviewSession(root: string, record: ReviewRecord, dependencies: { run?: ChildRun; now: () => Date }, options: { state: ReviewRecord['state']; resolution?: string; force?: boolean }) {
  let closeFailure: string | undefined, paneGone = false;
  // A headless run still going decides nothing further either: it is stopped, as a pane is closed.
  if (!record.pane) liveRun(record.agentName)?.run.cancel(options.resolution ?? `the review session settled ${options.state}`);
  if (record.serve) await stopReviewServe(record.serve);
  // A pane that is already gone is the state the close wanted (GY-137): it settles the record,
  // named on its resolution, rather than holding the request pending as a failure for good.
  try { if (record.pane) await closeHerdrPane(record.pane, dependencies.run); }
  catch (error) { if (paneAlreadyGone(error)) paneGone = true; else closeFailure = `Herdr could not close pane ${record.pane}: ${error instanceof Error ? error.message : 'unknown reason'}`; }
  if (!closeFailure || options.force) {
    const credential = await withdrawCredential(record);
    if (credential) closeFailure = closeFailure ? `${closeFailure}; ${credential}`.slice(0, 500) : credential;
  }
  record.closeFailure = closeFailure;
  if (!closeFailure || options.force) {
    // The session decides nothing further, so its checkout under the managed worktree root goes
    // with it — whatever the outcome. One that cannot be removed is said so on the record.
    const failure = await settleCheckout(root, record.checkout);
    if (failure) record.checkoutFailure = failure; else delete record.checkoutFailure;
    record.state = options.state; record.closedAt = dependencies.now().toISOString();
    if (options.resolution) record.resolution = options.resolution;
    if (paneGone) record.resolution = withPaneGone(options.resolution, record.pane!);
  }
  return closeFailure;
}

// A session is reported closed only once Herdr confirms the pane is gone — except that a posted
// verdict, and a superseded head, settle the record even when that confirmation fails, and the
// credential directory is removed either way (see closeReviewSession). Given the current work
// snapshot, a session whose head is no longer the candidate is cancelled the same way, with the
// reason on the record.
type ObservedVerdict = { state: string; reviewer: string; reviewId: number; submittedAt: string } | null;
const unread = Symbol('unread');
export async function reconcileReviews(root: string, config: MasterConfig, dependencies: {
  run?: ChildRun;
  /**
   * How a pending record from before the control-plane merger (no `mode`) is read: none by default,
   * since GitHub reviews are no longer read (GY-2010) and such a record settles as cancelled.
   * `answered` holds the verdict ids an earlier session of the same head already recorded.
   */
  observe?: (record: ReviewRecord, reviewer: string, answered: Set<number>) => ObservedVerdict | Promise<ObservedVerdict>;
  now?: () => Date;
  work?: Work[];
  /** Herdr's agent list; null when Herdr could not be read, when a session is never judged finished. */
  agents?: HerdrAgent[] | null;
  /** Retries a session that stopped without a verdict; the default prompts it in Herdr. */
  retry?: (record: ReviewRecord, message: string) => void | Promise<void>;
  /** The agent registry document the tick read (GY-3234); null or absent when it could not be read. */
  registry?: Pick<AgentRegistry, 'sessions'> | null;
} = {}) {
  await rm(legacyLedgerLock(root), { force: true }).catch(() => {});
  const ledger = await readReviewLedger(root);
  const notLive: { key: string; sha: string; requestId?: string; id: string; agentName: string; account?: string; session?: string; resolution: string }[] = [];
  if (!ledger.reviews.length) return { reviews: ledger.reviews, changed: 0, released: [] as { pane: string; agentName: string }[], notLive };
  const reviewer = 'control-plane';
  const readVerdict = dependencies.observe;
  // A substituted read that fails is that read's failure, not the pass's: the record stays as it was
  // for the next pass, and the rest of the pass makes no further read, which would fail the same way.
  let readFailed = false;
  const observe = async (record: ReviewRecord, identity: string, answered: Set<number>): Promise<ObservedVerdict | typeof unread> => {
    if (readFailed || !readVerdict) return unread;
    try { return await readVerdict(record, identity, answered); }
    catch (error) { readFailed = true; return unread; }
  };
  const now = (dependencies.now ?? (() => new Date()))();
  const close = (record: ReviewRecord, options: Parameters<typeof closeReviewSession>[3]) => closeReviewSession(root, record, { run: dependencies.run, now: () => now }, options);
  const recordNotLive = (record: ReviewRecord, resolution: string) => notLive.push({ key: record.key, sha: record.sha, requestId: record.requestId, id: record.id, agentName: record.agentName, account: record.account, session: record.session, resolution });
  const retry = dependencies.retry ?? (async (record: ReviewRecord, message: string) => { await deliverPrompt(record.agentName, message, dependencies.run); });
  const ackMs = acknowledgementMs(config);
  let changed = 0;
  const pendingBefore = new Set(ledger.reviews.filter(record => record.state === 'pending').map(record => record.id));
  for (const record of ledger.reviews) {
    if (record.state !== 'pending') continue;
    if (record.launching) {
      const launchingLive = (!record.pane && !!liveRun(record.agentName)) || !!dependencies.agents?.some(a => a.name === record.agentName);
      if (now.getTime() - Date.parse(record.requestedAt) < (launchingLive ? reviewLaunchReservationMs : reviewNotLiveMs)) continue;
      delete record.launching;
      const resolution = `${lostRunReason}: the launch reserved at ${record.requestedAt} never confirmed its runtime started and was not live 2 minutes after launch (${record.agentName}${record.account ? ` on ${record.account}` : ''}); released and relaunched on the next eligible account`;
      await close(record, { state: 'failed', resolution, force: true });
      recordNotLive(record, resolution);
      changed++;
      continue;
    }
    if (record.mode !== 'control-plane' && !record.verdict && !readVerdict) {
      await close(record, { state: 'cancelled', resolution: `GitHub pull-request reviews are no longer read (GY-2010); the review of ${record.sha.slice(0, 12)} is asked again through the control plane`, force: true });
      changed++;
      continue;
    }
    const answered = new Set(ledger.reviews.filter(entry => entry.id !== record.id && entry.key === record.key && entry.sha === record.sha && entry.verdict).map(entry => entry.verdict!.reviewId));
    const observed = record.verdict ?? (readVerdict ? await observe(record, reviewer, answered) : controlPlaneVerdict(record, dependencies.work));
    if (observed === unread) continue;
    const verdict = observed ?? undefined;
    const refusedLaunch = !verdict && record.mode === 'control-plane' ? controlPlaneRefusal(record, dependencies.work) : null;
    const dismissed = verdict?.state === 'DISMISSED' ? dismissalResolution(record, dependencies.work) : null;
    const expired = !verdict && Date.parse(record.tokenExpiresAt) <= now.getTime();
    const stale = verdict ? null : staleReviewReason(record, dependencies.work);
    let failed: string | null = refusedLaunch;
    if (!verdict && !expired && !stale && !failed && dependencies.agents) {
      const agent = dependencies.agents.find(candidate => candidate.name === record.agentName);
      const screen = () => readSessionScreen(record.agentName, dependencies.run);
      const judged = await acknowledgeLaunch(record, agent, { now: now.getTime(), ackMs, result: false, screen });
      if (judged.changed) changed++;
      const headlessLive = !record.pane && !!liveRun(record.agentName);
      if (!agent && record.session && dependencies.registry && !liveSessions(dependencies.registry).some(session => session.id === record.session))
        failed = `${lostRunReason}: the reviewer ${record.pane ? `pane ${record.pane}` : 'headless run'} (${record.agentName}) exited and its registry session ${record.session} is ended, without a verdict on ${record.sha.slice(0, 12)}; it is relaunched at once`;
      else if (!record.pane && !agent && !headlessLive && now.getTime() - Date.parse(record.requestedAt) >= reviewNotLiveMs) {
        failed = `${lostRunReason}: the reviewer session (${record.agentName}${record.account ? ` on ${record.account}` : ''}) was not live 2 minutes after launch without a verdict on ${record.sha.slice(0, 12)}; released and relaunched on the next eligible account`;
        recordNotLive(record, failed);
      } else if (!agent || ['done', 'idle', 'blocked'].includes(agent.agent_status ?? '')) {
        if (!record.idleSince) {
          record.idleSince = now.toISOString(); changed++;
          if (agent && !record.repromptedAt) markReprompted(record, now.getTime());
          const item = dependencies.work?.find(entry => entry.key === record.key && entry.policyRevision === record.policyRevision);
          if (record.pane) try { await retry(record, reviewRetryPrompt(config.repository, record, item?.criteria, config.cliPath, item?.scenarioRequirements)); } catch {}
        } else if (now.getTime() - Date.parse(record.idleSince) >= (record.acknowledgedAt ? reviewVerdictReminderMs : reviewIdleGraceMs) && settlementDue(record, agent, { now: now.getTime(), ackMs })) failed = await settlementReason(record, agent, { now: now.getTime(), ackMs, screen }, agent?.agent_status === 'blocked'
          ? `the reviewer session ended waiting on input (Herdr reports it blocked) instead of deciding on its own, without a verdict on ${record.sha.slice(0, 12)}`
          : `the reviewer session finished (${agent?.agent_status ?? 'gone from Herdr'}) without posting a verdict on ${record.sha.slice(0, 12)}`);
      } else {
        if (record.idleSince) { delete record.idleSince; changed++; }
        const silence = reviewSilenceMs(config);
        if (Date.parse(record.requestedAt) <= now.getTime() - silence) {
          const words = sessionWords(await screen());
          if (words) {
            const digest = screenDigest(words);
            if (record.silentSince && record.silentScreen === digest) {
              if (now.getTime() - Date.parse(record.silentSince) >= silence)
                failed = silentReviewReason(Math.max(1, Math.round((now.getTime() - Date.parse(record.silentSince)) / 60_000)));
            } else if (record.silentScreen !== digest || !record.silentSince) {
              record.silentScreen = digest; record.silentSince = now.toISOString(); changed++;
            }
          }
        }
      }
    }
    if (verdict && !record.acknowledgedAt) { record.acknowledgedAt = now.toISOString(); changed++; }
    if (!verdict && !expired && !stale && !failed) continue;
    if (verdict) record.verdict = verdict;
    await close(record, dismissed ? { state: 'failed', resolution: dismissed, force: true }
      : verdict ? { state: 'completed', force: true }
      : stale ? { state: 'cancelled', resolution: stale, force: true }
      : { state: failed ? 'failed' : 'expired', resolution: failed ?? `the reviewer token expired at ${record.tokenExpiresAt} without a verdict on ${record.sha.slice(0, 12)}`, force: !failed && !sessionReported(dependencies.agents, record.agentName) });
    changed++;
  }
  // A settled session still in its own pane holds its agent name and nothing else (GY-1072): its
  // verdict is posted or its request is satisfied or superseded, so it decides nothing further. The
  // close that settled it may have failed, or the pane outlived it; it is closed on this pass, so
  // the name is released within one cycle rather than stalling every launch that needs it. The
  // pane is matched by the record's own pane id and name, never by name alone, and a name a
  // pending record holds is left alone; a session settled on this very pass had its close already
  // and, if that close failed, is retried on the next. A close Herdr keeps refusing is tried at most
  // `settledCloseAttempts` times, one ledger write each, and its failure is then kept on the record
  // rather than retried on every tick; once the pane is gone its failure is cleared.
  // The sweep reads two indexes built once per pass (GY-1075), so it stays linear in the ledger
  // however long retention grows: the panes Herdr lists, by (pane, name), and the names a pending
  // record holds. A settled record's credential directory is withdrawn again whenever its close
  // failure is rewritten or cleared, so a removal a forced settlement could not make is retried
  // and kept on the record rather than dropped with the pane failure beside it.
  const released: { pane: string; agentName: string }[] = [];
  const listed = new Set((dependencies.agents ?? []).map(agent => paneKey(agent.pane_id, agent.name)));
  const pendingNames = new Set(ledger.reviews.filter(record => record.state === 'pending').map(record => record.agentName));
  for (const record of dependencies.agents ? ledger.reviews : []) {
    if (record.state === 'pending' || !record.pane || pendingBefore.has(record.id)) continue;
    if (!listed.has(paneKey(record.pane, record.agentName))) {
      if (record.closeAttempts && record.closeFailure) {
        const credential = await withdrawCredential(record);
        if (credential !== record.closeFailure) { if (credential) record.closeFailure = credential; else delete record.closeFailure; changed++; }
      }
      continue;
    }
    if (pendingNames.has(record.agentName)) continue;
    if ((record.closeAttempts ?? 0) >= settledCloseAttempts) continue;
    record.closeAttempts = (record.closeAttempts ?? 0) + 1;
    let paneFailure: string | null = null;
    try { await closeHerdrPane(record.pane, dependencies.run); released.push({ pane: record.pane, agentName: record.agentName }); }
    catch (error) {
      if (paneAlreadyGone(error)) released.push({ pane: record.pane, agentName: record.agentName });
      else paneFailure = `Herdr could not close pane ${record.pane} of the settled session holding ${record.agentName}: ${error instanceof Error ? error.message : 'unknown reason'}`;
    }
    const credential = await withdrawCredential(record);
    const failure = [paneFailure, credential].filter(Boolean).join('; ').slice(0, 500);
    if (failure) record.closeFailure = failure; else delete record.closeFailure;
    changed++;
  }
  // A request the control plane no longer holds open releases its records to the retention window.
  if (dependencies.work) changed += releaseClosedRequests(ledger.reviews, dependencies.work, now);
  if (changed) await saveReviewLedger(root, ledger);
  return { reviews: changed ? (await readReviewLedger(root)).reviews : ledger.reviews, changed, released, notLive };
}
