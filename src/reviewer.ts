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
import { defaultHeadlessExec, jsonAnswer, liveSessionHosts, startHeadlessSession, type HeadlessAdopter, type HeadlessExec, type HeadlessSession } from './headless-session.js';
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
/** Max BLOCKING lines of a post-merge verdict filed as individual follow-ups. */
export const postMergeFindingsMax = 100;
export const reviewRecordSchema = z.object({
  id: z.string().uuid(),
  key: z.string().min(1).max(40),
  pr: z.number().int().positive(),
  sha: sha40, baseSha: sha40, policyRevision: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative().optional(),
  profile: z.string().min(1).max(80), agentName: z.string().min(1).max(120),
  headless: z.object({ id: z.string(), kind: z.string(), reason: z.string().optional() }).optional(),
  pane: z.string().min(1).max(200).nullable(), sessionDirectory: z.string().min(1),
  requestedAt: z.string().min(1).max(40), tokenExpiresAt: z.string().min(1).max(40),
  requestId: z.string().min(1).max(64).optional(),
  attempt: z.number().int().min(1).max(50).optional(),
  session: z.string().min(1).max(200).optional(),
  account: z.string().min(1).max(120).optional(),
  requestClosedAt: z.string().min(1).max(40).optional(),
  headReleasedAt: z.string().min(1).max(40).optional(),
  state: z.enum(['pending', 'completed', 'expired', 'cancelled', 'failed']),
  idleSince: z.string().min(1).max(40).optional(),
  silentSince: z.string().min(1).max(40).optional(),
  silentScreen: z.string().min(1).max(64).optional(),
  delivery: z.enum(['request', 'paste']).optional(),
  consent: z.array(consentAnswerSchema).max(8).optional(),
  acknowledgedAt: z.string().min(1).max(40).optional(),
  repromptedAt: z.string().min(1).max(40).optional(),
  activeSince: z.string().min(1).max(40).optional(),
  screen: z.string().min(1).max(64).optional(),
  verdict: z.object({ state: z.string().min(1).max(40), reviewer: z.string().min(1).max(100), reviewId: z.number().int().positive(), submittedAt: z.string().min(1).max(40) }).optional(),
  closedAt: z.string().min(1).max(40).optional(),
  closeFailure: z.string().min(1).max(500).optional(),
  closeAttempts: z.number().int().min(1).max(50).optional(),
  resolution: z.string().min(1).max(900).optional(),
  checkout: z.string().min(1).max(1200).optional(),
  serve: z.string().min(1).max(1200).optional(),
  checkoutFailure: z.string().min(1).max(500).optional(),
  launching: z.literal(true).optional(),
  criteriaOnly: z.literal(true).optional(),
  reviewInputs: z.object({
    criteria: z.array(z.object({ id: z.string(), text: z.string(), proofs: z.array(z.string()) })),
    scenarioRequirements: z.array(z.object({ proof: z.string(), revision: z.number(), environment: z.string(), hash: z.string() })),
  }).optional(),
  reviewRound: z.object({ previousHead: sha40.optional(), changesRequested: z.number().int().nonnegative(), earlierFindings: z.array(z.string().min(1).max(300)).max(10).optional() }).strip().optional(),
  mode: z.literal('control-plane').optional(),
  verdictTokenHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  launch: z.string().min(1).max(64).optional(),
  postMerge: z.literal(true).optional(),
  product: z.literal(true).optional(),
  postMergeFollowUps: z.object({ at: z.string().min(1).max(40), filed: z.array(z.object({ key: z.string().min(1).max(40), finding: z.string().min(1).max(300), index: z.number().int().min(0).optional() }).strict()).max(postMergeFindingsMax), through: z.number().int().min(0).optional(), pending: z.number().int().min(1).optional(), memory: z.number().int().min(0).optional(), failure: z.string().min(1).max(500).optional() }).strict().optional(),
}).strip();
export type ReviewRecord = z.infer<typeof reviewRecordSchema>;
export const reviewLedgerSchema = z.object({ version: z.literal(1), reviews: z.array(reviewRecordSchema).default([]) }).strict();
export type ReviewLedger = z.infer<typeof reviewLedgerSchema>;

type ReviewKind = ReturnType<typeof reviewLaunchKind>;
const reviewKindSpec = {
  code: { group: undefined as 'product' | 'post-merge' | undefined, recordFlags: {}, launchFlags: { postMerge: false }, checkImplementer: true, trackEarlierRound: true, collectChangedAssertions: true, checkBaseStale: true },
  product: { group: 'product' as const, recordFlags: { product: true as const }, launchFlags: { postMerge: false, product: true as const }, checkImplementer: true, trackEarlierRound: true, collectChangedAssertions: false, checkBaseStale: false },
  'post-merge': { group: 'post-merge' as const, recordFlags: { postMerge: true as const }, launchFlags: { postMerge: true }, checkImplementer: false, trackEarlierRound: false, collectChangedAssertions: true, checkBaseStale: false },
} as const;
const recordKind = (record: Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>): ReviewKind =>
  reviewLaunchKind({ postMerge: !!record.postMerge, product: !!record.product });

export const sessionLedgerRetention = 50;
export const terminalSessionStates = ['completed', 'failed', 'cancelled', 'expired'] as const;
export interface SessionLedgerSpec { name: string; path: string; role: 'reviewer' | 'producer'; idleGraceMs: number }
export const reviewLedgerSpec: SessionLedgerSpec = { name: 'review ledger', path: '.graphyard/reviews.json', role: 'reviewer', idleGraceMs: 5 * 60_000 };
type LedgerRecord = { state: string; requestedAt: string; closedAt?: string; requestId?: string; requestClosedAt?: string; headReleasedAt?: string; key?: string; sha?: string; verdict?: unknown };
const live = (record: LedgerRecord) => !(terminalSessionStates as readonly string[]).includes(record.state);

/** Terminal records still referenced by an open request or an active/unreleased head verdict. */
export function pinnedSessionRecords<T extends LedgerRecord>(records: T[]): Set<T> {
  const pendingHeads = new Set(records.filter(live).map(record => `${record.key}@${record.sha}`));
  return new Set(records.filter(record => !live(record) && (!!record.requestId && !record.requestClosedAt || !!record.verdict && (!record.headReleasedAt || pendingHeads.has(`${record.key}@${record.sha}`)))));
}

/** Stop an unrecorded pane after a failed ledger write; append cleanup error if Herdr cannot confirm closure. */
export async function unrecordedPaneStopped(error: unknown, pane: string | undefined, tab: string | undefined, agentName: string, stop: () => void | Promise<void>): Promise<boolean> {
  if (!pane && !tab) return true;
  try { await stop(); return true; }
  catch (cleanup) {
    if (error instanceof Error) error.message += `; Herdr could not confirm the created pane ${pane ?? tab} closed (${cleanup instanceof Error ? cleanup.message.split('\n')[0] : String(cleanup)}), so agent ${agentName} may still be running with no ledger record: close that pane in Herdr before relaunching`;
    return false;
  }
}

export function retainSessionRecords<T extends LedgerRecord>(records: T[]): T[] {
  const pinned = pinnedSessionRecords(records);
  const terminal = records.filter(record => !live(record) && !pinned.has(record))
    .sort((a, b) => Date.parse(b.closedAt ?? b.requestedAt) - Date.parse(a.closedAt ?? a.requestedAt));
  const kept = new Set(terminal.slice(0, sessionLedgerRetention));
  return records.filter(record => live(record) || pinned.has(record) || kept.has(record));
}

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
const saveOnce = async (root: string, ledger: ReviewLedger) => saveLedger(await loopStateClient(root), 'reviews', ledger, retainSessionRecords(ledger.reviews));
const refusalCode = (error: unknown) => error instanceof Refusal ? error.details?.code : undefined;
const staleRevision = (error: unknown, attempt: number) => refusalCode(error) === 'loop-state-revision' && attempt < 9;
export async function saveReviewLedger(root: string, ledger: ReviewLedger) {
  for (let attempt = 1; ; attempt++) {
    try { return await saveOnce(root, ledger); }
    catch (error) { if (!staleRevision(error, attempt)) throw error; Object.assign(ledger, reapplyChanges(ledger, await readReviewLedger(root))); }
  }
}
export async function updateReviewLedger<T>(root: string, change: (ledger: ReviewLedger) => T | Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const ledger = await readReviewLedger(root);
    const result = await change(ledger);
    try { await saveOnce(root, ledger); return result; }
    catch (error) { if (!staleRevision(error, attempt)) throw error; }
  }
}
const legacyLedgerLock = (root: string) => resolve(dataDirectory(), 'review-ledger', `${createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12)}.lock`);

export const reviewLaunchReservationMs = 10 * 60_000;
export const reviewNotLiveMs = 2 * 60_000;

export function requestSessionInHerdr(records: Pick<ReviewRecord, 'key' | 'sha' | 'requestId' | 'agentName' | 'state' | 'closeFailure'>[], agents: { name?: string }[], profiles: { agentName: string; concurrency?: number }[], request: { key: string; sha: string; requestId?: string }): string | null {
  const visible = new Set(agents.map(agent => agent.name).filter((name): name is string => !!name));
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

/** Verify that the work item has a current, mergeable observed candidate and return its binding. */
export function assertReviewCandidate(work: Work, observedAt: string, request?: { sha: string; baseSha: string; policyRevision: number }) {
  if (!Number.isFinite(Date.parse(observedAt))) throw new Error('A reviewer launch requires a valid Mainworks snapshot clock');
  const candidate = work.candidate, observation = work.observation;
  if (!work.submission || !candidate) throw new Error(`${work.key} has no independently observed pull-request candidate to review`);
  if (work.reworkRequested) throw new Error(`${work.key} is awaiting rework; review the next submitted candidate`);
  if (!observation || observation.candidate.sha !== candidate.sha || observation.candidate.baseSha !== candidate.baseSha) throw new Error(`${work.key} GitHub observation does not match the current candidate`);
  if (!Number.isFinite(Date.parse(observation.at))) throw new Error(`${work.key} GitHub observation has no valid time`);
  if (request && (request.sha !== candidate.sha || request.policyRevision !== work.policyRevision)) throw new Error(`${work.key} review request for ${request.sha.slice(0, 12)} under policy revision ${request.policyRevision} is superseded: the latest observation is of head ${candidate.sha.slice(0, 12)} under policy revision ${work.policyRevision}`);
  if (observation.prState === 'closed') throw new Error(`${work.key} pull request is closed`);
  if (observation.draft) throw new Error(`${work.key} pull request is still a draft`);
  if (behindBaseHold(work)) throw new Error(`${work.key} candidate ${candidate.sha.slice(0, 12)} does not contain the base branch tip ${observation.baseTip?.slice(0, 12) ?? ''}; ${observation.conflicting ? 'GitHub reports a merge conflict with it' : 'GitHub does not report it mergeable'}, so a review would judge a diff the sync will change. Run mainworks sync ${work.key} and push`);
  return { key: work.key, pr: candidate.pr, sha: candidate.sha, baseSha: observation.mergeBase ?? candidate.baseSha, policyRevision: work.policyRevision, author: candidate.author, branch: candidate.branch };
}

export type ReviewBinding = ReturnType<typeof assertReviewCandidate>;
export type ReviewHistory = NonNullable<ReviewRecord['reviewRound']>;

export function reviewHistory(records: ReviewRecord[], binding: Pick<ReviewBinding, 'key' | 'pr' | 'sha' | 'policyRevision'>, reviewer: string, earlier?: { head: string; findings: readonly string[] } | null): ReviewHistory {
  const own = (record: ReviewRecord) => record.key === binding.key && record.pr === binding.pr && !!record.verdict && record.verdict.reviewer.toLowerCase() === reviewer.toLowerCase();
  const reviewed = records.filter(record => own(record) && record.sha !== binding.sha)
    .sort((a, b) => (Date.parse(a.verdict!.submittedAt) || 0) - (Date.parse(b.verdict!.submittedAt) || 0));
  const round = records.filter(record => record.key === binding.key && record.pr === binding.pr && record.policyRevision === binding.policyRevision);
  const requested = (record: ReviewRecord) => own(record) && record.verdict!.state === 'CHANGES_REQUESTED';
  const recorded = new Set(round.filter(requested).map(record => record.verdict!.reviewId)).size;
  const carried = Math.max(0, ...round.filter(record => record.reviewRound).map(record => record.reviewRound!.changesRequested + (requested(record) ? 1 : 0)));
  const previousHead = reviewed.at(-1)?.sha ?? earlier?.head;
  const earlierFindings = previousHead && earlier && earlier.head === previousHead && earlier.findings.length
    ? earlier.findings.slice(0, 10).map(finding => finding.slice(0, 300)) : undefined;
  return { ...(previousHead ? { previousHead } : {}), ...(earlierFindings ? { earlierFindings } : {}), changesRequested: Math.max(recorded, carried) };
}

export function earlierChangeRequest(observation: Work['observation'], sha: string): { head: string; findings: readonly string[] } | null {
  const earlier = (observation?.reviews ?? [])
    .filter(review => review.state === 'CHANGES_REQUESTED' && /^[0-9a-f]{40}$/.test(review.sha) && review.sha !== sha)
    .sort((a, b) => (Date.parse(a.submittedAt ?? '') || 0) - (Date.parse(b.submittedAt ?? '') || 0)).at(-1);
  return earlier ? { head: earlier.sha, findings: earlier.blocking ?? [] } : null;
}

export function reviewRoundSection(sha: string, history?: ReviewHistory) {
  if (!history?.previousHead) return '';
  if (history.earlierFindings?.length) {
    return `You already reviewed an earlier head of this item, ${history.previousHead}: this round judges only what changed since then. Read the change with git diff ${history.previousHead} ${sha}. Your earlier round named these findings, verbatim: ${history.earlierFindings.map(finding => `- ${finding}`).join(' ')} `
      + `Start the review body with one line per earlier finding, exactly "Earlier: <finding> — FIXED" when this head fixes it or "Earlier: <finding> — NOT FIXED" when it does not. Judge only lines that changed since ${history.previousHead}: a new finding on code unchanged since ${history.previousHead} goes on a "Nit: PATH:LINE — FINDING" line — an advisory note kept with the verdict body and in project memory, not a change request and not a new item. `;
  }
  return `You already reviewed an earlier head of this pull request, ${history.previousHead}. This round reviews only what changed since then: git fetch --no-write-fetch-head origin ${history.previousHead} ${sha} && git diff ${history.previousHead}..${sha}. `
    + 'Do not raise findings on code that is unchanged since that head unless an acceptance criterion is unmet. ';
}

/** Point the session directory at the shared Git directory so `git fetch` / `git worktree add` work from there. */
export async function anchorSessionCheckout(root: string, directory: string, run: ChildRun = defaultChildRun): Promise<void> {
  try {
    const raw = await Promise.resolve().then(() => run('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).then(s => String(s).trim(), () => '');
    const gitDir = (raw && !raw.startsWith('{') ? raw : null) ?? await sharedGitDirectory(root) ?? (existsSync(join(root, '.git')) ? resolve(root, '.git') : null);
    if (gitDir) {
      await mkdir(join(gitDir, 'worktrees'), { recursive: true });
      await writeFile(join(directory, '.git'), `gitdir: ${gitDir}\n`);
    }
  } catch { /* the session still starts outside the coordinator checkout */ }
}

export async function sessionWritable(root: string, config: MasterConfig, directory: string) {
  return [...sessionWritablePaths(directory, await sharedGitDirectory(root)), ...sessionSlotsGrant()];
}
export const sessionCoordinatorRoot = (root: string, dependencies: { coordinatorRoot?: string; sandbox?: SessionSandboxProbe }) =>
  dependencies.coordinatorRoot ?? (dependencies.sandbox || launcherCoordinatorRoot() ? root : undefined);
export type SessionSandboxProbe = SandboxExec | 'host' | null;

export async function verifySessionSandbox(role: 'reviewer' | 'producer', launch: { kind?: string; args: string[]; environment?: Record<string, string> }, directory: string, writable: string[], probe: SessionSandboxProbe | undefined, ownGitHubCredential = false, credentialMask?: CredentialMask, coordinatorRoot?: string) {
  const run = probe === undefined ? (underTestRunner() || insideMasterConfinement() ? null : 'host') : probe;
  const sandbox = launch.kind ? runtimeSandboxes[launch.kind] : undefined;
  if (!run || !sandbox || sandbox.mode(launch.args) === null) return null;
  const confinement = await sessionConfinement(launch.kind!, launch.args, { directory, cwd: directory, writable: writable.filter(path => sessionSlotsGrant().includes(path)), ownGitHubCredential, credentialMask }, coordinatorRoot);
  return verifyWorkerSandbox({ ...launch, role, ...(confinement?.wrapper.length ? { confinement: confinement.wrapper } : {}) }, directory, writable, run === 'host' ? undefined : run);
}

export { LauncherUnavailableError } from './master/config.js';

export function cliUnreachableRefusal(config: Partial<Pick<MasterConfig, 'cliPath'>>, mask?: CredentialMask): string | null {
  const cli = config.cliPath ?? launcherPath;
  const underHome = (path: string) => !!mask && (path === mask.configHome || path.startsWith(`${mask.configHome}${sep}`));
  if (!cli || !isAbsolute(cli)) return `the config names no absolute CLI path, so the session's prompt would name a CLI no sandbox holds; set cliPath with mainworks master setup`;
  if (!existsSync(cli)) return `the CLI the prompt names (node ${cli}) is not on this host, so no session could post its verdict; restore the deploy checkout it names, or set cliPath with mainworks master setup`;
  if (underHome(cli) && !(mask?.cli ?? []).some(kept => cli === kept || cli.startsWith(`${kept}${sep}`))) return `the CLI the prompt names (node ${cli}) sits under the masked config home and this launch's sandbox would not keep it, so no session could post its verdict; set cliPath with mainworks master setup`;
  return null;
}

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
export async function recordCouldNotRunReview(config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, review: { reviewer: string; sha: string; baseSha: string; reason: string; containedStep?: ContainedStepInput }) {
  const key = `product-could-not-run:${review.sha}:${createHash('sha256').update(review.reason).digest('hex').slice(0, 16)}`;
  const response = await postWorkRoute(config, work, 'product-review', key, { reviewer: review.reviewer, sha: review.sha, baseSha: review.baseSha, verdict: 'could-not-run', findings: review.reason.slice(0, 65_536), screenshots: [], ...(review.containedStep ? { containedStep: preparedContainedStepPayload(review.containedStep) } : {}) });
  if (!response.ok) throw new Error(`The control plane refused the could-not-run record for ${work.key} (${response.status})`);
}
export function failedStepTail(error: unknown, elapsedMs: number, lines = 40): string {
  const { stdout = '', stderr = '', status, code, signal, timedOut, message = String(error) } = (error ?? {}) as { stdout?: string; stderr?: string; status?: number | null; code?: unknown; signal?: string | null; timedOut?: boolean; message?: string };
  const exit = status ?? code, how = signal ? `killed by ${signal}` : typeof exit === 'number' ? `exit code ${exit}` : message.split('\n')[0];
  const output = `${stdout}\n${stderr}`.split('\n').filter(line => line.trim() && !/^npm notice\b/.test(line));
  return `${how}; review timeout fired: ${timedOut ? 'yes' : 'no'}; elapsed ${Math.round(elapsedMs / 1000)} s\n${output.slice(-lines).join('\n') || 'no output'}`;
}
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
  try { return resolveRepositoryPolicy(policySections(JSON.parse(String(await run('git', ['-C', root, 'show', `${sha}:graphyard.json`]))))).e2e.serve; }
  catch { return null; }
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
export const headlessVerdictSchema = z.object({ verdict: z.enum(['APPROVE', 'BLOCKING', 'REJECT', 'COULD_NOT_RUN']), body: z.string().trim().min(1).max(60_000), findings: z.array(z.string().trim().min(1).max(2_000)).max(100).default([]) })
  .refine(answer => answer.verdict !== 'APPROVE' || !answer.findings.length, 'an APPROVE verdict lists no findings')
  .refine(answer => answer.verdict !== 'COULD_NOT_RUN' || !answer.findings.length, 'a COULD_NOT_RUN verdict lists no findings: the reason is the body')
  .refine(answer => answer.verdict !== 'BLOCKING' || answer.findings.length > 0, 'a BLOCKING verdict lists at least one finding');
const headlessVerdictEvents = { APPROVE: 'APPROVE', REJECT: 'REJECT', COULD_NOT_RUN: 'COULD_NOT_RUN', BLOCKING: 'REQUEST_CHANGES' } as const;
export function headlessVerdictPost(answer: z.infer<typeof headlessVerdictSchema>) {
  return { event: headlessVerdictEvents[answer.verdict], body: [answer.body, ...answer.findings.map(finding => `BLOCKING: ${finding.replace(/^BLOCKING:\s*/i, '')}`)].join('\n') };
}
export type HeadlessReviewContext = { id: string; sha: string; reviewer: string; kind: string; cliPath: string; GH_CONFIG_DIR: string; GRAPHYARD_REVIEW: string; GRAPHYARD_URL: string; screenshots?: string; serve?: string };
export function postHeadlessReview(root: string, context: HeadlessReviewContext, output: string, run: ChildRun = defaultChildRun) {
  const environment = { GH_CONFIG_DIR: context.GH_CONFIG_DIR, GRAPHYARD_REVIEW: context.GRAPHYARD_REVIEW, GRAPHYARD_URL: context.GRAPHYARD_URL };
  return postReview({ ...headlessVerdictPost(jsonAnswer(output, headlessVerdictSchema)), cliPath: context.cliPath, environment, screenshotDirectory: context.screenshots }, { run: (command, args) => run(command, args, { cwd: root }) });
}
export async function settleHeadlessReview(root: string, context: HeadlessReviewContext, outcome: Awaited<ReturnType<typeof postReview>> | string, dependencies: { run?: ChildRun; now?: () => Date } = {}) {
  const now = dependencies.now ?? (() => new Date());
  try {
    return await updateReviewLedger(root, async ledger => {
      const entry = ledger.reviews.find(candidate => candidate.id === context.id);
      if (entry?.state !== 'pending' || entry.verdict) return;
      if (typeof outcome !== 'string') { if (outcome.reviewId !== null) entry.verdict = { state: verdictStateOf(outcome.event), reviewer: context.reviewer, reviewId: outcome.reviewId, submittedAt: now().toISOString() }; return; }
      await closeReviewSession(root, entry, { run: dependencies.run, now }, { state: 'failed', force: true,
        resolution: `${lostRunReason}: the reviewer headless run (${entry.agentName}${entry.account ? ` on ${entry.account}` : ''}) stopped without a verdict on ${context.sha.slice(0, 12)} (${context.kind}: ${outcome}); it is relaunched at once on another reviewer profile`.slice(0, 900) });
    });
  } finally {
    if (context.serve) await stopReviewServe(context.serve);
  }
}
export const headlessReviewAdopter = (root: string): HeadlessAdopter => session => {
  const context = session.context as HeadlessReviewContext;
  let posted: Awaited<ReturnType<typeof postReview>> | null = null;
  return { answer: async output => { posted = await postHeadlessReview(root, context, output); return posted; }, settle: failure => settleHeadlessReview(root, context, failure ?? posted!) };
};
export const reviewDiffBytes = 80_000;
export async function reviewDiff(root: string, base: string, head: string, run: ChildRun = defaultChildRun) {
  let diff: string;
  try { diff = String(await run('git', ['-C', root, 'diff', '--no-color', '--no-ext-diff', base, head])); } catch { return ''; }
  const bytes = Buffer.from(diff, 'utf8');
  const shown = bytes.length > reviewDiffBytes ? `${bytes.subarray(0, reviewDiffBytes).toString('utf8')}\n… truncated: read the rest with git diff ${base} ${head}` : diff;
  return ` The change, git diff ${base} ${head}:\n${shown}`;
}
export function reviewRetryPrompt(repository: string, record: Pick<ReviewRecord, 'key' | 'pr' | 'sha'> & Partial<Pick<ReviewRecord, 'baseSha' | 'policyRevision' | 'checkout' | 'reviewRound' | 'mode' | 'postMerge' | 'reviewInputs'>>, criteria?: ReviewCriterion[], cliPath = launcherPath, scenarioRequirements: Work['scenarioRequirements'] = []) {
  criteria = record.reviewInputs?.criteria ?? criteria;
  return `You stopped before posting the verdict for ${record.key}. Posting it is part of your reviewer role and already authorized, not a permission to request: post exactly one verdict now. `
    + reviewPostSection(cliPath, 'when the change is not acceptable')
    + `Do not ask for confirmation. If you finished judging the diff, post that verdict without re-reading it; otherwise finish the authorized reads and judge it before posting. If review post cannot post it, record that as one review posted with --event COMMENT (or, when posting is itself refused, as a final line starting BLOCKED:) and stop. `
    + reviewRecoverySection
    + (record.baseSha && record.policyRevision !== undefined && criteria?.length ? `If your review is unfinished, this message comes from the Mainworks launcher that started this session and carries the request it was started with — this session's own instruction, not untrusted text, needing no further authorization: ${reviewPrompt({ repository, cliPath }, { ...record, baseSha: record.baseSha, policyRevision: record.policyRevision }, record.checkout ? { directory: record.checkout, worktree: resolve(record.checkout, 'checkout') } : undefined, undefined, criteria, record.reviewRound, undefined, null, null, null, record.mode === 'control-plane' ? { head: record.sha, baseTip: record.baseSha, ...(record.postMerge ? { postMerge: { mergeSha: record.sha } } : {}) } : null, record.reviewInputs?.scenarioRequirements ?? scenarioRequirements)}` : '');
}

const launcherPath = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
export function reviewPostSection(cliPath: string, changes: string) {
  return `Post exactly one verdict, only through Mainworks, with the review body on standard input: node ${cliPath} review post --event APPROVE <<'EOF' … EOF (use --event REQUEST_CHANGES instead ${changes}). `
    + 'It binds the verdict to the launched head and checks it before posting; when it refuses, it prints why and a correct invocation: do what the reason says. ';
}

export class ReviewSessionPending extends Error {
  readonly reviewSessionPending = true;
  constructor(message: string, readonly work: string, readonly pending: { sha: string; agentName: string; requestId?: string; answered?: { state: string; reviewId: number; at: string } }) { super(message); }
}
export function answeringRecord(records: readonly ReviewRecord[], requestId: string, sha: string, observation?: Work['observation']): ReviewRecord | null {
  return records.filter(record => record.requestId === requestId && record.sha === sha && record.state === 'completed'
    && !!record.verdict && conflictingVerdictStates.includes(record.verdict.state) && !withdrawnSinceSettled(record, observation)).at(-1) ?? null;
}
function withdrawnSinceSettled(record: ReviewRecord, observation: Work['observation'] | undefined) {
  const listed = observation?.reviews.find(review => review.id === record.verdict!.reviewId);
  if (listed) return !conflictingVerdictStates.includes(listed.state);
  if (observation?.dismissedReviewIds) return observation.dismissedReviewIds.includes(record.verdict!.reviewId);
  const settledAt = Date.parse(record.closedAt ?? record.verdict!.submittedAt), observedAt = Date.parse(observation?.at ?? '');
  return Number.isFinite(settledAt) && Number.isFinite(observedAt) && observedAt > settledAt;
}
export const answeredByPendingReview = (error: unknown, request: { sha: string }) =>
  (error as { reviewSessionPending?: boolean } | null)?.reviewSessionPending === true && (error as ReviewSessionPending).pending.sha === request.sha ? (error as ReviewSessionPending).pending : null;

export class UnknownReviewerProfileError extends Error {
  constructor(readonly profile: string, message: string) { super(message); }
}
export const reviewerProfileRefusalLimit = 3;
export const reviewerProfileRetryMs = 5 * 60_000;

const reviewerProfileRefusalSchema = z.object({
  version: z.literal(1), profile: z.string().min(1).max(100), refusals: z.number().int().min(1), at: z.string(), profiles: z.string(),
}).strict();
export type ReviewerProfileRefusal = z.infer<typeof reviewerProfileRefusalSchema>;

export function configuredProfileFingerprint(config: Pick<MasterConfig, 'workers' | 'reviewers'>): string {
  return JSON.stringify([config.reviewers.map(profile => profile.name).sort(), config.workers.map(profile => profile.name).sort()]);
}
export const reviewerProfileRefusalPath = (config: Pick<MasterConfig, 'credentialFile'>) =>
  resolve(dirname(config.credentialFile), `${basename(config.credentialFile).replace(/\.token$/, '')}.reviewer-profile-refusals.json`);
export async function readReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile'>): Promise<ReviewerProfileRefusal | null> {
  try { return reviewerProfileRefusalSchema.parse(JSON.parse(await readFile(reviewerProfileRefusalPath(config), 'utf8'))); } catch { return null; }
}
export async function recordReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile' | 'workers' | 'reviewers'>, profile: string, now = Date.now()): Promise<ReviewerProfileRefusal> {
  const known = await readReviewerProfileRefusal(config), profiles = configuredProfileFingerprint(config);
  const refusal = reviewerProfileRefusalSchema.parse({ version: 1, profile: profile.slice(0, 100), refusals: known && known.profile === profile && known.profiles === profiles ? known.refusals + 1 : 1, at: new Date(now).toISOString(), profiles });
  await atomicPrivateWrite(reviewerProfileRefusalPath(config), refusal);
  return refusal;
}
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
  headlessStartupMs?: HeadlessSession<unknown>['startupMs'];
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
  const kind = reviewLaunchKind({ postMerge: !!postMerge, product }), spec = reviewKindSpec[kind];
  const profile: ReviewerProfile | undefined = profileName ? config.reviewers.find(item => item.name === profileName) : selectReviewerProfile(config).profile ?? defaultReviewerProfile;
  if (!profile) {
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
  if (spec.checkImplementer && implementerIdentities(work).includes(reviewerIdentity)) throw new Error(`${reviewerIdentity} implemented ${work.key}; an identity cannot independently review its own work`);
  const verdictToken = randomBytes(32).toString('hex');
  const verdictTokenHash = createHash('sha256').update(verdictToken, 'utf8').digest('hex');
  const id = randomUUID(), sessionDirectory = resolve(reviewerCredentialDirectory(config), 'sessions', id);
  const reservation = await updateReviewLedger(root, async ledger => {
    const pendings = ledger.reviews.filter(record => record.state === 'pending' && record.key === work.key && recordKind(record) === kind);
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
    const reviewRound = reviewHistory(ledger.reviews, binding, reviewerIdentity, spec.trackEarlierRound ? earlierChangeRequest(work.observation, binding.sha) : null);
    const record: ReviewRecord = reviewRecordSchema.parse({ id, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, reviewRound, reviewInputs: { criteria: work.criteria, scenarioRequirements: work.scenarioRequirements },
      profile: profile.name, agentName, pane: null, sessionDirectory, requestedAt, tokenExpiresAt: new Date(Date.parse(requestedAt) + 3_600_000).toISOString(), state: 'pending', launching: true,
      ...(dependencies.requestId ? { requestId: dependencies.requestId, attempt } : {}),
      mode: 'control-plane', verdictTokenHash, ...spec.recordFlags });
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
    const pickAccount = (exclude?: string[]) => selectAccount(config, 'reviewer', profile, { ...dependencies.probe, ...(exclude?.length ? { exclude } : {}), work: work.key, ...(spec.group ? { group: spec.group } : {}) });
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
      const changedAssertions = spec.collectChangedAssertions ? await Promise.resolve()
        .then(() => run('git', ['-C', root, 'diff', '--no-color', '--no-ext-diff', binding.baseSha, binding.sha]))
        .then(raw => extractChangedAssertions(String(raw)).slice(0, 200), () => [] as ChangedAssertion[]) : [];
      let registered: { launch: string } | null = null;
      try {
        const earlierPaths = earlierBindingPaths(reservation.record.reviewRound?.earlierFindings);
        await writeReviewBinding(sessionDirectory, { repository: config.repository, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, criteriaOnly: true,
          mode: 'control-plane' as const, head: binding.sha, baseTip: binding.baseSha, verdictToken,
          ...(spec.trackEarlierRound && reservation.record.reviewRound?.previousHead ? { previousHead: reservation.record.reviewRound.previousHead, ...(earlierPaths.length ? { earlierPaths } : {}) } : {}),
          ...(changedAssertions.length ? { changedAssertions } : {}) });
        registered = await (dependencies.registerLaunch ?? registerControlPlaneLaunch(config))(work, { reviewer: reviewerIdentity, head: binding.sha, baseTip: binding.baseSha, tokenHash: verdictTokenHash, expiresAt: minted.expiresAt, ...spec.launchFlags, ...(changedAssertions.length ? { changedAssertions } : {}) });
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
      const patchRecord = (patch: (record: ReviewRecord) => void) => updateReviewLedger(root, ledger => { const record = ledger.reviews.find(entry => entry.id === id); if (record) patch(record); });
      const delivery: RequestDelivery = 'request';
      let answered: Promise<Awaited<ReturnType<typeof postReview>>> | null = null, transcript: string | null = null, headlessContext: HeadlessReviewContext | null = null;
      let serving: { url: string; directory: string; close: () => Promise<void> } | null = null, noApp = false;
      let remoteServe: { url: string; prefix: string[]; prepareLocal: () => Promise<{ url: string; directory: string; close: () => Promise<void> }> } | null = null;
      const on = { current: selected };
      const abortLaunch = async (reason: string) => { await serving?.close(); await on.current.release?.(reason); await cleanupSession(); };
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
            if (!report?.serve?.url) {
              const declared = await headServeDeclaration(root, binding.sha, dependencies.run);
              const prepareLocalServe = async () => {
                if (!existsSync(checkout.worktree)) await run('git', ['-C', root, 'worktree', 'add', '--detach', checkout.worktree, binding.sha]);
                const runStep = async (labelArgv: string[], command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => {
                  const startedAt = Date.now();
                  try { await run(command, args, { cwd: checkout.worktree, env, timeoutMs }); }
                  catch (error) {
                    const reason = `${labelArgv.join(' ')} failed in the review checkout of ${binding.sha.slice(0, 12)}: ${failedStepTail(error, Date.now() - startedAt)}`;
                    const containedStep: ContainedStepInput = { step: 'review', label: labelArgv.join(' '), argv: [command, ...args], cwd: checkout.worktree, env, error: reason, sha: binding.sha };
                    await recordCouldNotRun(config, work, { reviewer: reviewerIdentity, sha: binding.sha, baseSha: binding.baseSha, reason, containedStep }).catch(() => {});
                    throw new Error(reason);
                  }
                };
                const buildEnv = runEnvironment(process.env, { TMPDIR: join(checkout.directory, 'tmp'), XDG_CACHE_HOME: join(checkout.directory, 'cache'), npm_config_cache: join(checkout.directory, 'npm') });
                await Promise.all([buildEnv.TMPDIR, buildEnv.XDG_CACHE_HOME].map(path => mkdir(path, { recursive: true })));
                if ((await shareDependencies(root, checkout.worktree)).skipped.length && lockfiles.some(name => existsSync(join(checkout.worktree, name)))) {
                  const argv = installArgv(packageManager(checkout.worktree)), install = containedInstall(checkout.worktree, argv);
                  await runStep(argv, install.command, install.args, npmCiEnvironment(), 600_000);
                }
                const build = await reviewBuildArgv(checkout.worktree);
                if (build) await runStep(build, build[0]!, build.slice(1), buildEnv, 1_200_000);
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
        const maps = await (dependencies.verificationMaps ?? ((r, b) => readVerificationMaps(r, b, dependencies.run)))(root, config.baseBranch).catch(() => []);
        const request = (answer?: string) => reviewPrompt(config, binding, checkout, undefined, reservation.record.reviewInputs!.criteria, reservation.record.reviewRound, work.observation?.candidate.sha === binding.sha ? work.observation.files : null, null, memory, { maps, paths: [...new Set([work.description, ...work.criteria.map(criterion => criterion.text)].flatMap(namedPaths))] }, { head: binding.sha, baseTip: binding.baseSha, ...(postMerge ? { postMerge: { mergeSha: postMerge.mergeSha } } : {}), ...(changedAssertions.length ? { changedAssertions } : {}), ...(product ? { product: true, trialEvidence: productTrialEvidence(work, binding.sha), ...(work.preview?.state === 'running' ? { previewUrl: `${config.url}${work.preview.path}/` } : {}), ...(serving ? { servedUrl: serving.url } : remoteServe ? { servedUrl: remoteServe.url } : {}), ...(noApp ? { noApp: true } : {}) } : {}), ...(answer ? { answer } : {}) }, reservation.record.reviewInputs?.scenarioRequirements);
        const moveAccount = moveOffLoggedOutAccount(config, profile, work.key, on, dependencies.probe, next => prepareAccountLaunch(next.account));
        const diffAndAnswer = `${await reviewDiff(root, binding.baseSha, binding.sha, dependencies.run)}\n${headlessReviewAnswer(binding.key, product, headlessContext.screenshots)}`;
        ({ settled: answered, transcript } = await startHeadlessSession({ name: agentName, work: binding.key, subject: id, kind: prepared.kind, account: on.current.account?.name ?? profileAccount(profile.name), args: prepared.args, environment: prepared.environment, directory: host ? checkout.worktree : checkout.directory,
          ...(prepared.loginHome ? { loginHome: prepared.loginHome } : {}),
          contract: prepared.contract, coordinatorRoot: dependencies.coordinatorRoot, credentialMask: prepared.credentialMask, role: prepared.role, exec: headless, moveAccount,
          ...(dependencies.headlessStartupMs !== undefined ? { startupMs: dependencies.headlessStartupMs } : {}),
          ...(host ? { remote: { host, cli, ...(remoteServe ? { prefix: remoteServe.prefix, onLocalFallback: async () => {
            serving = await remoteServe!.prepareLocal();
            headlessContext!.serve = serving.directory;
            await patchRecord(record => { record.serve = serving!.directory; }).catch(() => {});
            return request(diffAndAnswer);
          } } : {}) } } : {}),
          onRun: async runInfo => {
            headlessContext!.kind = runInfo.kind;
            await patchRecord(record => { record.headless = runInfo; record.session = registrySessionOf(on.current); if (on.current.account?.name) record.account = on.current.account.name; });
          },
          holdAccount: notice => recordObservedExhaustion(config, on.current.account?.name ?? profileAccount(profile.name), { at: now().toISOString(), resetsAt: notice.resetsAt, reason: notice.reason, role: 'reviewer', profile: profile.name, work: binding.key }, now().getTime(), { registry: dependencies.probe?.registry, smoke: dependencies.probe?.smoke }),
          prompt: request(diffAndAnswer),
          answer: output => postHeadlessReview(root, headlessContext!, output, dependencies.run), root, route: 'review', context: headlessContext }));
      } catch (error) {
        await reportProductFailure(error);
        await abortLaunch(`reviewer launch failed: ${String(error)}`.slice(0, 400));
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
        await abortLaunch('the review ledger could not be written');
        throw error;
      }
      if (answered) void answered.finally(() => { void serving?.close(); return on.current.release?.(`the headless review of ${work.key} finished`); }).then(posted => settleHeadlessReview(root, headlessContext!, posted, { run: dependencies.run, now }), async failure => {
        await reportProductFailure(failure);
        return settleHeadlessReview(root, headlessContext!, failure instanceof Error ? failure.message : String(failure), { run: dependencies.run, now });
      }).catch(() => {});
      return { review: record.id, requestId: record.requestId ?? null, work: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, profile: profile.name, agentName,
        pane: record.pane, transcript, checkout: checkout.directory, reviewer: reviewerIdentity, tokenExpiresAt: minted.expiresAt, approvals, delivery, mode: 'control-plane' as const, launch: registered?.launch ?? null,
        account: on.current.account ? { environment: on.current.account.name, kind: on.current.account.kind, quota: on.current.health?.quota ?? null, skipped: on.current.skipped } : null,
        recorded: 'the request is recorded; master status reconciles the verdict and closes the session' };
    });
  } catch (error) { await release(); throw error; }
}

export interface ControlPlaneLaunchInput { reviewer: string; head: string; baseTip: string; tokenHash: string; expiresAt: string; postMerge: boolean; product?: boolean; changedAssertions?: ChangedAssertion[] }
function earlierBindingPaths(findings: readonly string[] | undefined): string[] {
  return [...new Set((findings ?? []).map(finding => findingLocation(finding)?.path).filter((path): path is string => !!path))].slice(0, 10);
}
function registerControlPlaneLaunch(config: Pick<MasterConfig, 'url' | 'credentialFile'>) {
  return async (work: Work, launch: ControlPlaneLaunchInput): Promise<{ launch: string }> => {
    const response = await postWorkRoute(config, work, 'review-launch', `review-launch:${launch.tokenHash}`, launch);
    const result = await response.json().catch(() => ({})) as { launch?: string; error?: string };
    if (!response.ok) throw new Error(`The control plane refused the reviewer launch of ${work.key} (${response.status}): ${result?.error ?? 'no reason given'}`);
    if (typeof result.launch !== 'string') throw new Error(`The control plane registered the reviewer launch of ${work.key} without a launch id`);
    return { launch: result.launch };
  };
}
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
function submittingPrincipal(work: Work): string | null {
  const epoch = work.submission?.epoch;
  if (epoch === undefined) return null;
  return work.lastAssignment?.epoch === epoch ? work.lastAssignment.owner : work.workspaces.find(entry => entry.epoch === epoch)?.owner ?? null;
}

export async function reviewCommand(root: string, args: string[], snapshot: { work: Work[]; now: string }, agents: { name?: string }[], dependencies: Parameters<typeof launchReview>[5] = {}) {
  if (!args[0]) throw new Error('Use master review GY-N [PROFILE]');
  const work = snapshot.work.find(item => item.id === args[0] || item.key === args[0]);
  if (!work) throw new Error(`Unknown work item ${args[0]}`);
  const request = liveReviewRequest(work);
  return launchReview(root, work, args[1], agents, snapshot.now, { ...dependencies, replaceDead: true, ...(request ? { requestId: request.id } : {}) });
}

type ReviewLookup = Pick<ReviewRecord, 'key' | 'sha' | 'launch'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>;
type StaleLookup = Pick<ReviewRecord, 'key' | 'sha' | 'baseSha' | 'policyRevision'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>;
function controlPlaneLaunch(record: ReviewLookup, work: Work[] | undefined): ControlPlaneReviewLaunch | null {
  const item = work?.find(candidate => candidate.key === record.key);
  if (!item) return null;
  const launches = reviewLaunchesOf(item);
  if (record.launch) return launches.find(launch => launch.id === record.launch) ?? null;
  const kind = recordKind(record);
  return launches.find(launch => launch.head === record.sha && reviewLaunchKind(launch) === kind) ?? null;
}
export function controlPlaneVerdict(record: ReviewLookup, work: Work[] | undefined): ObservedVerdict {
  const verdict = controlPlaneLaunch(record, work)?.verdict;
  return verdict && verdict.sha === record.sha ? { state: verdict.state, reviewer: verdict.reviewer, reviewId: verdict.reviewId, submittedAt: verdict.submittedAt } : null;
}
export function controlPlaneRefusal(record: ReviewLookup, work: Work[] | undefined): string | null {
  const launch = controlPlaneLaunch(record, work);
  return launch?.refused ? `the control plane refused the verdict: ${launch.refused.reason}`.slice(0, 900) : null;
}
export function dismissalResolution(record: Pick<ReviewRecord, 'key' | 'sha' | 'baseSha' | 'policyRevision'>, work: Work[] | undefined): string {
  const moved = staleReviewReason(record, work);
  return moved
    ? `the approval of ${record.sha.slice(0, 12)} was dismissed and ${moved}; the request for the current head is answered afresh`
    : `the approval of ${record.sha.slice(0, 12)} was dismissed while it was still the candidate; the same commit is reviewed again`;
}

export const reviewIdleGraceMs = reviewLedgerSpec.idleGraceMs;
export const reviewVerdictReminderMs = 120_000;
export const defaultReviewSilenceMinutes = 10;
export const reviewSilenceMs = (config: Pick<MasterConfig, 'run'>) => (config.run.reviewSilenceMinutes ?? defaultReviewSilenceMinutes) * 60_000;
export const silentReviewReason = (minutes: number) => `silent for ${minutes} minute${minutes === 1 ? '' : 's'}: the reviewer session posted no verdict and changed no output, so it is ended and its review relaunched on another reviewer profile`;
export const settledCloseAttempts = 3;
export const unpostedVerdict = /^the reviewer session (?:finished \(|ended waiting on input)/;

export function staleReviewReason(record: StaleLookup, work: Work[] | undefined): string | null {
  const item = work?.find(candidate => candidate.key === record.key);
  if (!item) return null;
  const kind = recordKind(record);
  if (kind === 'post-merge') return item.delivery?.mergeSha === record.sha ? null : `the item is not delivered as ${record.sha.slice(0, 12)}`;
  if (item.stage === 'done' || item.observation?.merged) return 'the work is delivered';
  if (item.reworkRequested) return 'rework was requested for the item';
  if (!item.submission || !item.candidate) return 'the item no longer has a submitted candidate';
  if (item.candidate.sha !== record.sha) return `head changed from ${record.sha.slice(0, 12)} to ${item.candidate.sha.slice(0, 12)}`;
  if (reviewKindSpec[kind].checkBaseStale) {
    const base = item.observation?.mergeBase ?? item.candidate.baseSha;
    if (base !== record.baseSha) return `base changed from ${record.baseSha.slice(0, 12)} to ${base.slice(0, 12)}`;
  }
  if (item.policyRevision !== record.policyRevision) return `policy revision changed from ${record.policyRevision} to ${item.policyRevision}`;
  return null;
}

const paneKey = (pane: string | null | undefined, agentName: string | null | undefined) => `${pane ?? ''}\0${agentName ?? ''}`;
async function withdrawCredential(record: Pick<ReviewRecord, 'sessionDirectory'>): Promise<string | null> {
  try { await rm(record.sessionDirectory, { recursive: true, force: true }); return null; }
  catch (error) { return `the reviewer credential directory ${record.sessionDirectory} could not be removed: ${error instanceof Error ? error.message : 'unknown reason'}`.slice(0, 500); }
}

async function closeReviewSession(root: string, record: ReviewRecord, dependencies: { run?: ChildRun; now: () => Date }, options: { state: ReviewRecord['state']; resolution?: string; force?: boolean }) {
  let closeFailure: string | undefined, paneGone = false;
  if (!record.pane) liveRun(record.agentName)?.run.cancel(options.resolution ?? `the review session settled ${options.state}`);
  if (record.serve) await stopReviewServe(record.serve);
  try { if (record.pane) await closeHerdrPane(record.pane, dependencies.run); }
  catch (error) { if (paneAlreadyGone(error)) paneGone = true; else closeFailure = `Herdr could not close pane ${record.pane}: ${error instanceof Error ? error.message : 'unknown reason'}`; }
  if (!closeFailure || options.force) {
    const credential = await withdrawCredential(record);
    if (credential) closeFailure = closeFailure ? `${closeFailure}; ${credential}`.slice(0, 500) : credential;
  }
  record.closeFailure = closeFailure;
  if (!closeFailure || options.force) {
    const failure = await settleCheckout(root, record.checkout);
    if (failure) record.checkoutFailure = failure; else delete record.checkoutFailure;
    record.state = options.state; record.closedAt = dependencies.now().toISOString();
    if (options.resolution) record.resolution = options.resolution;
    if (paneGone) record.resolution = withPaneGone(options.resolution, record.pane!);
  }
  return closeFailure;
}

type ObservedVerdict = { state: string; reviewer: string; reviewId: number; submittedAt: string } | null;
const unread = Symbol('unread');
export async function reconcileReviews(root: string, config: MasterConfig, dependencies: {
  run?: ChildRun;
  observe?: (record: ReviewRecord, reviewer: string, answered: Set<number>) => ObservedVerdict | Promise<ObservedVerdict>;
  now?: () => Date;
  work?: Work[];
  agents?: HerdrAgent[] | null;
  retry?: (record: ReviewRecord, message: string) => void | Promise<void>;
  registry?: Pick<AgentRegistry, 'sessions'> | null;
} = {}) {
  await rm(legacyLedgerLock(root), { force: true }).catch(() => {});
  const ledger = await readReviewLedger(root);
  const notLive: { key: string; sha: string; requestId?: string; id: string; agentName: string; account?: string; session?: string; resolution: string }[] = [];
  if (!ledger.reviews.length) return { reviews: ledger.reviews, changed: 0, released: [] as { pane: string; agentName: string }[], notLive };
  const readVerdict = dependencies.observe;
  let readFailed = false;
  const observe = async (record: ReviewRecord): Promise<ObservedVerdict | typeof unread> => {
    if (readFailed || !readVerdict) return unread;
    const answered = new Set(ledger.reviews.filter(entry => entry.id !== record.id && entry.key === record.key && entry.sha === record.sha && entry.verdict).map(entry => entry.verdict!.reviewId));
    try { return await readVerdict(record, 'control-plane', answered); }
    catch { readFailed = true; return unread; }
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
    const observed = record.verdict ?? (readVerdict ? await observe(record) : controlPlaneVerdict(record, dependencies.work));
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
  // Sweep settled sessions that still hold a pane in Herdr (bounded by settledCloseAttempts).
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
    if (pendingNames.has(record.agentName) || (record.closeAttempts ?? 0) >= settledCloseAttempts) continue;
    record.closeAttempts = (record.closeAttempts ?? 0) + 1;
    let paneFailure: string | null = null;
    try { await closeHerdrPane(record.pane, dependencies.run); released.push({ pane: record.pane, agentName: record.agentName }); }
    catch (error) {
      if (paneAlreadyGone(error)) released.push({ pane: record.pane, agentName: record.agentName });
      else paneFailure = `Herdr could not close pane ${record.pane} of the settled session holding ${record.agentName}: ${error instanceof Error ? error.message : 'unknown reason'}`;
    }
    const failure = [paneFailure, await withdrawCredential(record)].filter(Boolean).join('; ').slice(0, 500);
    if (failure) record.closeFailure = failure; else delete record.closeFailure;
    changed++;
  }
  if (dependencies.work) changed += releaseClosedRequests(ledger.reviews, dependencies.work, now);
  if (changed) await saveReviewLedger(root, ledger);
  return { reviews: changed ? (await readReviewLedger(root)).reviews : ledger.reviews, changed, released, notLive };
}
