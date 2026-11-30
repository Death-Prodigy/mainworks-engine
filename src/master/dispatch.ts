// Concern: dispatching a worker — dispatchability, the worker launch, its prompt and environment.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { ChildProcessError, defaultChildRun } from '../child-runner.js';
import { discover, assertRepository } from '../onboarding.js';
import { concurrentOverlap, plannedTestFileConflicts, resourceConflicts } from '../coordination.js';
import { type SandboxExec, environmentBlocker, WorkerSandboxError, verifyWorkerSandbox, workerPaths, writablePaths, grantWorkerPaths } from '../worker-sandbox.js';
import { assertNoApprovalOptOut } from '../harness.js';
import { parkedOnHuman, humanDecisionLabel, answerCommand, dispatchHumanWait } from '../model/human-request.js';
import { supersededByObservation } from '../model/park-withdrawal.js';
import { hostCauseRefusal, loopOwnedRefusal } from '../model/loop-owned.js';
import { workerPreference } from '../model-boundary/worker-preference.js';
import { loopObservation, loopObservationProofs, observationWindowHold, servingReleaseProof, type Work } from '../model.js';
import type { MasterConfig, WorkerProfile } from './profiles.js';
import { runtimeLoginHomes } from './profiles.js';
import { loadMasterConfig, readWorkerCredential } from './config.js';
import { atomicPrivateWrite, readCredentialFile } from '../private-file.js';
import { CredentialMaskError, type MaskProbe } from './confinement.js';
import { agentLaunchPlan, NoHealthyAccountError, onSelectedSession, recordObservedExhaustion, selectAccount, sharedGitDirectory } from './environments.js';
import { workerSessionLaunch } from '../runner/pi-launch.js';
import type { FleetProbe } from '../fleet.js';
import { repinPath, type CanaryOffer } from '../model/registry.js';
import { criteriaListing, featureCaseRule, reviewStandards } from '../review-prompt.js';
import { launcherCoordinatorRoot, preservePartialWork, prepareConfinedGitPaths, sessionConfinement } from './launch.js';
import { continuable, defaultHeadlessExec, HeadlessConfigurationError, liveSessionHosts, runSessionId, startHeadlessWorker, type HeadlessExec, type HeadlessWorker } from '../headless-session.js';
import { clearContainedStepFailure, postContainedStepFailure } from '../contained-failure-client.js';
import { attachContainedStep, containedStepOf, type ContainedStepInput } from '../model/contained-step.js';
import { remoteSessionHost } from '../remote-session.js';
import { readAttemptLaunch } from './session-resume.js';
import { liveRun } from '../runner/registry.js';
import { releaseOfPath, resolvedLauncher } from '../install/cli-release.js';
import { runTranscript } from '../model/sessions.js';
import { detectHeadlessExhaustion } from './runtime-prompt.js';
import { detectLoggedOut } from './logged-out.js';
import { cycleBaseTip, dependencyDirectories, failureText, preservedWorkNote, shareDependencies, type SharedDependencies } from './worktrees.js';
import { installWorkerHarness, prepareSessionHarness, sandboxFailureRule, sessionSlotsGrant, submissionPolicyRule } from './harness.js';
import { withVerificationPath } from './verification-slots.js';
import { holdRepeatedLimitAccount, repeatedLimitAccount } from './launch-account.js';
import { dispatchedFile, DispatchReservedError } from './dispatch-reservation.js';
import { projectMemoryDigest, type ProjectMemory } from '../model/project-memory.js';
import { readProjectMemory } from '../project-memory.js';
import { readVerificationMaps, verificationMapDigest, type VerificationMap } from '../verification-maps.js';
import { namedPaths } from '../model/documentation-glob.js';
import { appliedReworkBrief, reworkBriefSection, type AppliedRework } from './rework-brief.js';
import { workerFastGatesPresent, workerFastGatesSentence } from './worker-fast-gates.js';
import { attemptBoundMs, attemptCeilingMs } from './attempt-bound.js';
import { stateDirectory } from '../install/layout.js';
import { loopAuthorEnvironment, sessionAuthorEnvironment, workerCommitterEnvironment } from '../check-in-author.js';

/** The launcher's own runner: the CLI as a child, and git. */
type WorkerCommand = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: ('ignore' | 'pipe' | 'inherit')[] }) => string | Buffer | Promise<string | Buffer>;
export type PreparedWorker = { epoch: number; path: string; base: string; branch?: string; dependencies?: SharedDependencies; reclaimed?: string[]; work?: Work };
type WorkerPreparer = (root: string, key: string, profileName: string, run?: WorkerCommand, claimBy?: number, onClaimed?: ClaimedHook, cycle?: string) => Promise<PreparedWorker>;
type ClaimedHook = (epoch: number) => (() => Promise<void>) | void;

export interface DispatchOptions {
  probe?: FleetProbe; sandbox?: SandboxExec;
  allWork?: Work[]; observedAt?: string;
  prepare?: WorkerPreparer; release?: (root: string, key: string, epoch: number, profileName: string, blocker?: string) => Promise<void>;
  headless?: HeadlessExec; startupMs?: HeadlessWorker['startupMs'];
  capacity?: (event: Record<string, unknown>) => Promise<unknown>;
  onRun?: (run: WorkerRun) => Promise<unknown>;
  maskProbe?: MaskProbe;
  diagnosis?: string;
  claimBy?: number;
  coordinatorRoot?: string;
  renew?: LeaseRenewer;
  renewIntervalMs?: number;
  canaries?: CanaryOffer[];
  exclude?: string[];
  onRuntime?: (kind: string) => void;
  verificationMaps?: (root: string, baseBranch: string) => Promise<VerificationMap[]>;
  remoteHost?: (kind: string) => Promise<string | null>;
}
export type LeaseRenewer = (root: string, key: string, epoch: number, profileName: string) => Promise<unknown>;
export const launchRenewalMs = 30_000;
/** Renews the claimed lease while the launch prepares until the supervisor takes over (GY-1287). */
export function launchLeaseKeepAlive(renew: (() => Promise<unknown>) | null, intervalMs = launchRenewalMs) {
  if (!renew) return { stop: async () => {} };
  let pending: Promise<unknown> | null = null, stopped = false;
  const beat = () => { if (!pending && !stopped) pending = renew().catch(() => {}).finally(() => { pending = null; }); };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  return { stop: async () => { stopped = true; clearInterval(timer); await pending; } };
}
export function assertClaimDeadline(key: string, claimBy: number | undefined, now = Date.now()) {
  if (claimBy !== undefined && now >= claimBy)
    throw new Error(`${key}: the hand launch did not reach its lease claim before the item's backed-off dispatch action is offered to the executor again, so it claims nothing; the loop's dispatcher launches the item`);
}
export const describeOverlap = (overlap: ReturnType<typeof concurrentOverlap>) => overlap.map(ahead => `${ahead.key} (${ahead.state}, ${ahead.stage}) on ${ahead.paths.join(', ')}`).join('; ');
export function assertDispatchable(work: Work, allWork: Work[], observedAt: string) {
  const now = Date.parse(observedAt);
  if (!Number.isFinite(now)) throw new Error('Dispatch requires a valid Mainworks snapshot clock');
  if (parkedOnHuman(work)) throw new Error(`${dispatchHumanWait} (${humanDecisionLabel[work.humanRequest!.kind]}); ${answerCommand(work.key, work.humanRequest!)} resumes it`);
  if (!work.criteria.length) throw new Error('Waiting on the master: writing the criteria');
  if (!work.ready || work.blocker) throw new Error('Dispatch requires released work without a blocker');
  if (work.finishedBlockerHead) throw new Error(`Dispatch waits for the loop to resubmit the finished head ${work.finishedBlockerHead.head.slice(0, 12)} ${work.key}'s blocker named`);
  if (work.hold) throw new Error(`Dispatch skips ${work.key}: held by ${work.heldBy}: ${work.holdReason}`);
  const loopOwned = loopOwnedRefusal(work) ?? hostCauseRefusal(work);
  if (loopOwned) throw new Error(loopOwned);
  const unfinished = work.dependencies.map(id => allWork.find(item => item.id === id)).filter(dependency => !dependency || dependency.stage !== 'done');
  if (unfinished.length) throw new Error(`Dispatch blocked by unfinished dependencies: ${unfinished.map(dependency => dependency?.key ?? 'unknown').join(', ')}`);
  if (work.lease && Date.parse(work.lease.expiresAt) > now) throw new Error(`Dispatch blocked by active owner ${work.lease.owner}`);
  if (work.submission && !work.reworkRequested) throw new Error('Dispatch requires operator-authorized rework for a submitted item');
  const conflicts = resourceConflicts(work, allWork, now);
  if (conflicts.length) throw new Error(`Dispatch blocked by exclusive resources: ${conflicts.map(conflict => `${conflict.resource} held by ${conflict.key}`).join(', ')}`);
  const testFileConflicts = plannedTestFileConflicts(work, allWork, now);
  if (testFileConflicts.length) throw new Error(`Dispatch blocked by planned test file: ${testFileConflicts.map(conflict => `${conflict.file} held by ${conflict.key}`).join(', ')}`);
  const window = observationWindowHold(work, new Date(now));
  if (window) throw new Error(`Dispatch waits for its observation window: the reading it owes can first exist at ${window.notBefore} (${window.detail})`);
  const observing = loopObservation(work, new Date(now), allWork);
  if (observing) throw new Error(`Dispatch waits for the loop's observation: ${observing.waitingFor}`);
  if (loopObservationProofs(work)) throw new Error('Dispatch refused: the loop records this item\'s reading itself and no code worker can finish it');
}

export async function dispatchWork(root: string, work: Work, profile: WorkerProfile, options: DispatchOptions = {}) {
  const { allWork = [work], observedAt = new Date().toISOString(), prepare = prepareWorkerLaunch, release = releaseWorkerLaunch } = options;
  assertDispatchable(work, allWork, observedAt);
  const config = await loadMasterConfig(root);
  const coordinatorRoot = options.coordinatorRoot ?? (prepare === prepareWorkerLaunch ? root : undefined);
  let selected: Awaited<ReturnType<typeof selectAccount>> | undefined, launched: Awaited<ReturnType<typeof workerSessionLaunch>> | undefined;
  let prefer: 'fast' | 'strong' | null = null;
  let result: Awaited<ReturnType<typeof launchWorker>> | undefined;
  const startFailures: AccountStartFailure[] = [];
  let canary: { runtime: string; failed: string | null } | null = null;
  const repositoryRoot = dirname(await sharedGitDirectory(root) ?? root);
  if (profile.mode === 'existing') throw new Error('Existing sessions are observable but cannot be safely adopted for new work; use a launch profile so Mainworks supervises the agent process');
  await readCredentialFile(profile.credentialFile!);
  if (liveRun(profile.agentName)) throw new DispatchReservedError('profile', profile.name, `Launch profile agent name ${profile.agentName} is already running a worker; pick another profile`);
  assertNoApprovalOptOut(profile.kind ?? 'unnamed', profile.approvals);
  const rework = appliedReworkBrief(work);
  const builder = rework ? await lastBuilder(root, work.key) : null;
  let continuing = builder && 'session' in builder ? builder : null, fresh = builder && 'fresh' in builder ? builder.fresh : null;
  const holdAt = options.probe?.now?.() ?? Date.parse(observedAt), clock = { now: () => holdAt };
  await holdRepeatedLimitAccount(config, work, holdAt, { registry: options.probe?.registry, smoke: options.probe?.smoke }).catch((error: unknown) => {
    throw new Error(`${work.key}'s last worker launches each ended on ${repeatedLimitAccount(work, holdAt)?.account ?? 'one account'}'s limit notice, and the hold that keeps the next launch off it could not be placed: ${failureText(error).slice(0, 300)}; nothing was claimed`, { cause: error });
  });
  let startError: unknown = null, lastContainedStep: ContainedStepInput | null = null;
  const failWorker = async <T>(error: T): Promise<T> => {
    const step = containedStepOf(error) ?? lastContainedStep;
    if (step) {
      if (error && typeof error === 'object' && !containedStepOf(error)) attachContainedStep(error, step);
      await postContainedStepFailure(config, work, { ...step, step: 'worker', sha: work.candidate?.sha ?? null }).catch(() => {});
    }
    return error;
  };
  const exhaustFallback = (detail: string, cause: unknown = startError) =>
    failWorker(new Error(`${describeStartFailures(startFailures, null)}; ${detail}`, { cause }));
  for (;;) {
    const accounts = profile.accounts?.length ? profile.accounts.filter(name => !startFailures.some(failure => failure.account === name)) : undefined;
    if (accounts && !accounts.length) throw await exhaustFallback(`no further account of profile ${profile.name} to fall back to`);
    try {
      prefer = workerPreference(work, startFailures.length);
      selected = await selectAccount(config, 'worker', accounts && accounts.length < (profile.accounts?.length ?? 0) ? { ...profile, accounts } : profile, { ...clock, ...options.probe, work: work.key, prefer, exclude: [...options.exclude ?? [], ...startFailures.map(failure => failure.account)], ...(continuing ? { only: continuing.account } : {}) });
    } catch (error) {
      if (continuing && error instanceof NoHealthyAccountError) { fresh = `${continuing.account} is not available: ${failureText(error).slice(0, 300)}`; continuing = null; continue; }
      if (!startFailures.length || !(error instanceof NoHealthyAccountError)) throw error;
      throw await exhaustFallback(`no further account of profile ${profile.name} could be launched: ${failureText(error).slice(0, 300)}`, error);
    }
    const again = selected.account && startFailures.find(failure => failure.account === selected!.account!.name);
    if (again) {
      await selected.release?.(`worker launch for ${work.key}: ${again.account} already failed to start under this dispatch`);
      throw await exhaustFallback(`the agent registry chose ${again.account} again, so no further account of the worker role to fall back to`);
    }
    const chosen = selected;
    let launch = await onSelectedSession(chosen, `worker launch for ${work.key} failed`, async () => workerSessionLaunch(config, profile, chosen.account, { repositoryRoot }));
    const offer: CanaryOffer | undefined = !canary && chosen.account && 'fleet' in chosen.account ? options.canaries?.find(entry => entry.runtime === (chosen.account as { fleet: { runtime: string } }).fleet.runtime) : undefined;
    if (offer) {
      launch = { ...launch, environment: { ...launch.environment, PATH: repinPath(launch.environment.PATH ?? '', offer.entry) } };
      canary = { runtime: offer.runtime, failed: null };
    }
    launched = launch;
    options.onRuntime?.(launch.kind ?? profile.kind ?? 'unknown');
    try {
      assertClaimDeadline(work.key, options.claimBy);
      result = await launchWorker(root, config, work, profile, launch, prepare, release, { probe: options.probe, settleReservation: async reason => chosen.release?.(reason), onRun: options.onRun, sandboxProbe: options.sandbox ?? (prepare === prepareWorkerLaunch ? 'host' : null), claimBy: options.claimBy, coordinatorRoot,
        renew: options.renew ?? (prepare === prepareWorkerLaunch ? renewWorkerLaunch : null), renewIntervalMs: options.renewIntervalMs, verificationMaps: options.verificationMaps ?? readVerificationMaps, rework, cycle: observedAt,
        diagnosis: options.diagnosis ?? '', maskProbe: options.maskProbe, headless: options.headless ?? defaultHeadlessExec(), startupMs: options.startupMs, capacity: options.capacity, continuing: chosen.account?.name === continuing?.account ? continuing : null, remoteHost: options.remoteHost });
      fresh = result.fresh ?? (continuing && !result.resumedFrom ? `${chosen.account?.name ?? 'the chosen account'} is not ${continuing.account}` : fresh);
    } catch (error) {
      const step = containedStepOf(error);
      if (step) lastContainedStep = step;
      await chosen.release?.(`worker launch for ${work.key} failed: ${failureText(error).slice(0, 300)}`);
      if (!chosen.account || !(error instanceof HeadlessWorkerExit && error.moveOn || error instanceof HeadlessConfigurationError)) throw await failWorker(error);
      startError = error;
      const failure: AccountStartFailure = { account: chosen.account.name, kind: launch.kind ?? 'unknown', reason: failureText(error).slice(0, 500), at: new Date().toISOString() };
      if (offer && canary) canary.failed = failure.reason;
      await recordAccountStartFailure(config, failure.account, failure.kind, failure.reason).catch(() => {});
      startFailures.push(failure);
      if (continuing) { fresh = `${continuing.account} failed to start: ${failure.reason}`; continuing = null; }
      continue;
    }
    const at = new Date().toISOString();
    await mkdir(resolve(stateDirectory(root), 'dispatch'), { recursive: true }).catch(() => {});
    await writeFile(dispatchedFile(root, work.key), JSON.stringify({ epoch: result.epoch, at, runtime: launch.kind ?? null, account: chosen.account?.name ?? null, run: result.run, path: result.path,
      ...(result.resumedFrom ? { resumedFrom: result.resumedFrom } : {}), ...(fresh ? { fresh } : {}) }), { mode: 0o600 }).catch(() => {});
    if (chosen.account) await clearAccountStartFailures(config, chosen.account.name).catch(() => {});
    if (work.containedFailures?.some(entry => entry.step === 'worker') || lastContainedStep) {
      await clearContainedStepFailure(config, work, 'worker').catch(() => {});
    }
    break;
  }
  const concurrent = concurrentOverlap(work, allWork, Date.parse(observedAt));
  return { work: work.key, epoch: result.epoch, run: result.run, runtime: launched?.kind ?? null,
    continued: result.resumedFrom && continuing ? { from: result.resumedFrom, session: continuing.session, account: continuing.account, path: result.path } : null, fresh, initialHead: result.initialHead, runtimeStartedAt: result.runtimeStartedAt, canary, profile: profile.name, principal: profile.principal, agentName: profile.agentName, approvals: profile.approvals,
    launch: launched?.plan ?? agentLaunchPlan(profile.kind, profile.approvals, profile.agentArgs, profile.environment), ownership: 'worker launcher claimed and is supervising the agent process', harness: result.harness, dependencies: result.dependencies, sandbox: result.sandbox, mergeWriter: result.mergeWriter, pushCredential: result.pushCredential, ...(result.reclaimed.length ? { reclaimed: result.reclaimed } : {}),
    account: selected?.account ? { environment: selected.account.name, kind: selected.account.kind, quota: selected.health?.quota ?? null, skipped: selected.skipped, prefer } : null,
    fallback: selected && startFailures.length ? { failed: startFailures, note: describeStartFailures(startFailures, selected.account?.name ?? null) } : null,
    overlap: concurrent.length ? { concurrent, note: `Dispatched beside ${describeOverlap(concurrent)}; the merge queue orders them and whichever lands second is re-integrated by base refresh, or sent back for a sync on a real conflict` } : null };
}

export const herdrAttach = (pane: string, workspace?: string | null) => `herdr pane attach ${pane}${workspace ? ` --workspace ${workspace}` : ''}`;

export interface AccountStartFailure { account: string; kind: string; reason: string; at: string }
const accountStartFailureSchema = z.object({ kind: z.string().min(1).max(40), failures: z.number().int().min(1), reason: z.string().min(1).max(500), at: z.string() }).strict();
const accountStartFailureLogSchema = z.object({ version: z.literal(1), accounts: z.record(z.string(), accountStartFailureSchema).default({}) }).strict();
export type AccountStartFailures = z.infer<typeof accountStartFailureLogSchema>['accounts'];
export const accountStartFailurePath = (config: Pick<MasterConfig, 'credentialFile'>) =>
  resolve(dirname(config.credentialFile), `${basename(config.credentialFile).replace(/\.token$/, '')}.start-failures.json`);
export async function readAccountStartFailures(config: Pick<MasterConfig, 'credentialFile'>): Promise<AccountStartFailures> {
  try { return accountStartFailureLogSchema.parse(JSON.parse(await readFile(accountStartFailurePath(config), 'utf8'))).accounts; }
  catch { return {}; }
}
export async function recordAccountStartFailure(config: Pick<MasterConfig, 'credentialFile'>, account: string, kind: string, reason: string, now = Date.now()) {
  const log = await readAccountStartFailures(config);
  log[account] = { kind: kind.slice(0, 40), failures: (log[account]?.failures ?? 0) + 1, reason: reason.slice(0, 500), at: new Date(now).toISOString() };
  await atomicPrivateWrite(accountStartFailurePath(config), { version: 1, accounts: log });
  return log[account];
}
export async function clearAccountStartFailures(config: Pick<MasterConfig, 'credentialFile'>, account: string) {
  const log = await readAccountStartFailures(config);
  if (!log[account]) return;
  delete log[account];
  await atomicPrivateWrite(accountStartFailurePath(config), { version: 1, accounts: log });
}
export const describeStartFailures = (failures: readonly AccountStartFailure[], launchedOn: string | null) =>
  `${failures.map(failure => `${failure.account} failed to start: ${failure.reason}`).join('; ')}; launched on ${launchedOn ?? 'no named account'}`;


interface WorkerLaunchOptions { probe?: FleetProbe; settleReservation?: (reason: string) => Promise<unknown>; onRun?: DispatchOptions['onRun']; sandboxProbe: SandboxExec | 'host' | null; claimBy?: number; coordinatorRoot?: string; renew: LeaseRenewer | null; renewIntervalMs?: number; verificationMaps: NonNullable<DispatchOptions['verificationMaps']>; rework: AppliedRework | null; cycle?: string; diagnosis: string; maskProbe?: MaskProbe; headless: HeadlessExec; startupMs?: HeadlessWorker['startupMs']; capacity?: DispatchOptions['capacity']; continuing?: Builder | null; remoteHost?: DispatchOptions['remoteHost'] }
async function launchWorker(root: string, config: MasterConfig, work: Work, profile: WorkerProfile, launch: Awaited<ReturnType<typeof workerSessionLaunch>>, prepare: WorkerPreparer, release: (root: string, key: string, epoch: number, profileName: string, blocker?: string) => Promise<void>, { probe, settleReservation, onRun, sandboxProbe, claimBy, coordinatorRoot, renew, renewIntervalMs, verificationMaps, rework, cycle, diagnosis, maskProbe, headless, startupMs, capacity, continuing, remoteHost }: WorkerLaunchOptions) {
  const mergeWriter = 'control-plane' as const;
  let keepAlive = null as ReturnType<typeof launchLeaseKeepAlive> | null;
  const keep = (epoch: number) => { keepAlive ??= launchLeaseKeepAlive(renew ? () => renew(root, work.key, epoch, profile.name) : null, renewIntervalMs); return () => keepAlive!.stop(); };
  let prepared: PreparedWorker;
  try { prepared = await prepare(root, work.key, profile.name, undefined, claimBy, keep, cycle); }
  catch (error) { await keepAlive?.stop(); throw error; }
  keep(prepared.epoch);
  let limitCheck: ReturnType<typeof checkStoppedLimit> | undefined;
  try {
    const confinementCredential = { ownGitHubCredential: false, secretsBus: null };
    const credentialMask = launch.credentialMask;
    const confinementRoot = coordinatorRoot ?? launcherCoordinatorRoot();
    if (confinementRoot) prepareConfinedGitPaths(confinementRoot);
    const paths = workerPaths(prepared.path);
    const writable = [...writablePaths({ ...paths, commonDir: paths.commonDir ?? await sharedGitDirectory(root) }), ...sessionSlotsGrant()];
    const args = grantWorkerPaths(launch.kind, launch.args, writable, prepared.path);
    const harness = await installWorkerHarness(config, { ...profile, kind: launch.kind as WorkerProfile['kind'] }, work.key, prepared).catch(error => ({ applied: false, reason: error instanceof Error ? error.message : 'Worker rules could not be written' }));
    const memory = await readProjectMemory(root).catch(() => null);
    const maps = await verificationMaps(root, config.baseBranch).catch(() => []);
    const prompt = workerPrompt({ ...config, fastGates: workerFastGatesPresent(root), kind: launch.kind }, prepared.work ?? work, profile, prepared.epoch, prepared.dependencies ?? null, memory, prepared.base, maps, rework, diagnosis + await preservedWorkNote(root, work.key, defaultChildRun));
    const sessionHarness = await prepareSessionHarness(root, config, { role: 'worker', kind: launch.kind, profile: profile.name, branch: prepared.branch ?? `graphyard/${work.key.toLowerCase()}-${prepared.epoch}`, credentialFiles: [profile.credentialFile!] });
    let sandbox: ReturnType<typeof verifyWorkerSandbox> | null = null;
    try {
      if (sandboxProbe || maskProbe) {
        const confinement = await sessionConfinement(launch.kind!, [...args, ...sessionHarness.args], { directory: prepared.path, cwd: prepared.path, environment: withVerificationPath(sessionHarness.environment, launch.environment), ...confinementCredential, credentialMask, ...(maskProbe ? { maskProbe } : {}) }, coordinatorRoot);
        if (sandboxProbe) sandbox = verifyWorkerSandbox({ ...launch, args, ...(confinement?.wrapper.length ? { confinement: confinement.wrapper } : {}) }, prepared.path, writable, sandboxProbe === 'host' ? undefined : sandboxProbe);
      }
      const initialHead = await Promise.resolve().then(() => defaultChildRun('git', ['-C', prepared.path, 'rev-parse', 'HEAD'])).then(value => /^[0-9a-f]{40,64}$/.test(String(value).trim()) ? String(value).trim() : null, () => null);
      const sameTree = !!continuing && resolve(continuing.path) === resolve(prepared.path);
      let resume = continuing && rework && sameTree && continuable(launch.kind, launch.contract) ? continuing : null;
      let fresh = continuing && !resume ? (sameTree ? `the ${launch.kind} launch contract has no continue form` : `the worktree moved from ${continuing.path} to ${prepared.path}`) : null;
      const host = await (remoteHost ? remoteHost(launch.kind!) : remoteSessionHost(launch.kind!, () => liveSessionHosts(root))).catch(() => null);
      const environment = { ...(host ? loopAuthorEnvironment() : sessionAuthorEnvironment()), ...workerCommitterEnvironment(profile.principal), GRAPHYARD_URL: config.url, GRAPHYARD_TOKEN_FILE: profile.credentialFile!, GRAPHYARD_HOST_ID: config.hostId, GRAPHYARD_HERDR_AGENT_KIND: launch.kind!, ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}), ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}), ...withVerificationPath(sessionHarness.environment, launch.environment) };
      const forwarded = [...Object.keys(environment), 'VITEST_MAX_WORKERS', 'PLAYWRIGHT_WORKERS'].filter(name => !['GRAPHYARD_TOKEN_FILE', 'GRAPHYARD_TOKEN', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'PATH'].includes(name));
      // GY-4086: remote login home borrows directly in memory via --login-home-* instead of --home.
      const remoteLoginFlags = host && launch.loginHome
        ? ['--login-home-url', launch.loginHome.url, '--login-home-host', launch.loginHome.host, '--login-home-account', launch.loginHome.account, '--login-home-dir', launch.loginHome.home, '--login-home-token-file', launch.loginHome.tokenFile, '--session-id', launch.loginHome.sessionId, '--holder', launch.loginHome.holder, ...(continuable(launch.kind, launch.contract) ? ['--conversation', `${launch.loginHome.factory ?? launch.loginHome.holder}:${work.key}`] : []), ...(launch.loginHome.factory ? ['--factory', launch.loginHome.factory] : []), ...(launch.loginHome.homeVariable ? ['--login-home-var', launch.loginHome.homeVariable] : [])]
        : runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind).flatMap(home => ['--home', home]);
      const remote = host ? { host, words: [process.execPath, config.cliPath, 'host', 'session', host, ...remoteLoginFlags, ...forwarded.flatMap(name => ['--env', name]), '--cli', config.cliPath, '--'] } : undefined;
      const start = (session: string | null) => startHeadlessWorker({ remote, ...(launch.loginHome ? { loginHome: { ...launch.loginHome, cliPath: config.cliPath } } : {}), name: profile.agentName, work: work.key, subject: `${work.key}: ${work.title}`, epoch: prepared.epoch, principal: profile.principal, account: launch.account ?? null,
        kind: launch.kind!, args: [...args, ...sessionHarness.args], contract: launch.contract, credentialMask, role: sessionHarness.role, directory: prepared.path, prompt: session ? continuedPrompt(config, work, prepared.epoch, rework!) : prompt, session, freshPrompt: prompt, root, exec: headless, coordinatorRoot,
        environment, supervisor: [process.execPath, config.cliPath, 'watch', work.key, String(prepared.epoch), '--'], timeoutMs: attemptCeilingMs(config.run), startupMs,
        settle: outcome => settleHeadless(outcome) });
      let started = await start(resume?.session ?? null);
      if (resume && started.ended && !started.ended.ok && !detectHeadlessExhaustion(started.ended.output, launch.kind!, Date.now(), false) && !detectLoggedOut(started.ended.output)) {
        fresh = `the continue launch failed: ${started.ended.output.trim().slice(-300) || 'no output'}`;
        resume = null;
        started = await start(null);
      }
      const run: WorkerRun = { epoch: prepared.epoch, run: started.id, runtime: launch.kind!, account: launch.account ?? null, outcome: null };
      await onRun?.(run).catch(() => {});
      if (started.ended) await settleHeadless(started.ended, { id: started.id, onError: async error => { await onRun?.({ ...run, outcome: failureText(error) }).catch(() => {}); } });
      return { resumedFrom: resume?.epoch ?? null, fresh, path: prepared.path, harness, dependencies: prepared.dependencies ?? null, sandbox, run: started.id, initialHead, runtimeStartedAt: new Date().toISOString(), epoch: prepared.epoch, reclaimed: prepared.reclaimed ?? [], mergeWriter, pushCredential: 'none' as const };
    } catch (error) {
      await keepAlive?.stop();
      await releaseOrWrap(prepared.epoch, error, () => release(root, work.key, prepared.epoch, profile.name, error instanceof CredentialMaskError ? error.message : error instanceof WorkerSandboxError ? environmentBlocker('sandbox write probe', error.runtime, error) : undefined));
      throw error;
    }
  } finally { await keepAlive?.stop(); }
  async function checkStoppedLimit(output: string, ok: boolean) {
    const notice = detectHeadlessExhaustion(output, launch.kind!, Date.now(), ok);
    if (!notice || !launch.account) return null;
    const checkedAt = Date.now();
    const hold = await recordObservedExhaustion(config, launch.account, { at: new Date(checkedAt).toISOString(), reason: notice.reason, resetsAt: notice.resetsAt,
      role: 'worker', profile: profile.name, work: work.key }, checkedAt, { registry: probe?.registry, smoke: probe?.smoke });
    if (Date.parse(hold.until) <= checkedAt) return null;
    notice.reason = hold.reason;
    notice.resetsAt = hold.resetsAt;
    const partialWork = await preservePartialWork(prepared.path, `${work.key} attempt ${prepared.epoch} stopped on its provider's limit notice`);
    await capacity?.({ event: 'exhausted', role: 'worker', epoch: prepared.epoch, profile: profile.name, account: launch.account ?? null, runtime: launch.kind ?? null,
      reason: `the headless worker stopped on its provider's limit notice: ${notice.reason}`.slice(0, 500), resetsAt: notice.resetsAt ?? null, partialWork });
    return notice;
  }
  async function settleHeadless(
    { output, ok, containedStep }: { output: string; ok: boolean; containedStep?: ContainedStepInput | null },
    early?: { id: string; onError: (error: unknown) => Promise<void> },
  ) {
    if (!early && !ok && containedStep) await postContainedStepFailure(config, work, { ...containedStep, step: 'worker', sha: work.candidate?.sha ?? null }).catch(() => {});
    const check = () => (limitCheck ??= checkStoppedLimit(output, ok));
    if (!early) {
      await check().catch(() => null);
      await settleReservation?.(`the ${launch.kind} worker run ended`);
      return;
    }
    try {
      const exit = (detail: string, moveOn: boolean) => {
        const error = new HeadlessWorkerExit(`the ${launch.kind} worker ${detail}`, moveOn, prepared.epoch);
        return containedStep ? attachContainedStep(error, { ...containedStep, step: 'worker', error: error.message }) : error;
      };
      const notice = await check();
      if (notice) throw exit(`stopped at once on its provider's limit notice: ${notice.reason}`, true);
      if (!ok) {
        const loggedOut = detectLoggedOut(output);
        throw exit(loggedOut ? `exited at once: ${loggedOut}` : `exited at once${output.trim() ? `: ${output.trim().slice(-300)}` : ' without output'}`, Boolean(loggedOut));
      }
    } catch (error) {
      await early.onError(error);
      throw error;
    }
    await settleReservation?.(`the ${launch.kind} worker run ${early.id} finished within its startup observation`);
  }
}
export interface Builder { epoch: number; account: string; session: string; path: string }
export async function lastBuilder(root: string, key: string): Promise<Builder | { fresh: string }> {
  const last = await readAttemptLaunch(root, key);
  if (!last?.account || !last.run || !last.path) return { fresh: 'no earlier launch of this item is recorded' };
  if (!continuable(last.runtime)) return { fresh: `the ${last.runtime ?? 'unknown'} runtime has no continue form` };
  const session = runSessionId(root, last.run);
  return session ? { epoch: last.epoch, account: last.account, session, path: last.path } : { fresh: 'the last session printed no session id' };
}
export function continuedPrompt(config: Pick<MasterConfig, 'cliPath'>, work: Pick<Work, 'key'>, epoch: number, rework: AppliedRework) {
  return `${rework.reason}\n\nYour change was sent back for rework for the reason above. Fix it in this worktree: run node ${config.cliPath} sync ${work.key}, `
    + `then submit with node ${config.cliPath} complete ${work.key} ${epoch} --head as your last action; this is attempt ${epoch}, and the earlier attempt's number no longer holds the lease.`;
}
export interface WorkerRun { epoch: number; run: string; runtime: string; account: string | null; outcome: string | null }
export const workerRunHandle = (item: Pick<Work, 'key' | 'title'>, profile: Pick<WorkerProfile, 'principal' | 'agentName'>, host: string, run: WorkerRun) => ({
  id: `${profile.principal}:${run.epoch}`, kind: 'implementation' as const, principal: profile.principal, runtime: run.runtime, host, agentName: profile.agentName, transcript: runTranscript(run.run),
  subject: `${item.key}: ${item.title}`.slice(0, 300), state: run.outcome ? 'finished' as const : 'running' as const, ...(run.outcome ? { outcome: run.outcome.slice(0, 500) } : {}) });
export class HeadlessWorkerExit extends Error { constructor(message: string, readonly moveOn: boolean, readonly epoch: number) { super(message); } }
export function autonomousSession(outcome: string, blocker: string, failureException = '') {
  return `Decide and act on your own: ${outcome}. Never stop to ask a human for confirmation, never end your turn with a question, and never offer a menu of options to choose from; choose what the criteria and these instructions support and carry it out. `
    + `If a command you need is refused or cannot succeed${failureException}, ${blocker}, naming the exact command that was blocked and its error, then stop. A session that ends waiting on input is recorded as failed with that reason.`;
}
export const destructivePromptGuidance = 'Never give rm or mv a glob or variable outside your mktemp -d directory; its prompt hangs. A refused cleanup of untracked files is not a blocker: leave them, git add only your own paths and submit; stop only when a refusal blocks the change. ';
export const externalDirectoryPromptGuidance = 'Your launch already granted the repository tree, so an OpenCode external-directory prompt names a path outside it: Reject it and continue in your worktree. ';
export const workerLeadSection = (work: Partial<Pick<Work, 'why' | 'simplest'>>) => work.why || work.simplest
  ? `Read why and simplest first and stay inside them. Why: ${work.why ?? 'not stated'} Simplest: ${work.simplest ?? 'not stated'} ` : '';
export function workerPrompt(
  config: Pick<MasterConfig, 'cliPath'> & Partial<Pick<MasterConfig, 'repository' | 'run'>> & { fastGates?: boolean; kind?: string },
  work: Pick<Work, 'key' | 'title'> & Partial<Pick<Work, 'type' | 'why' | 'simplest' | 'capacity' | 'humanRequests' | 'description' | 'criteria' | 'scenarioRequirements' | 'candidate' | 'submission' | 'pipeline' | 'lastAssignment' | 'policyRevision' | 'messages'>>,
  profile: Pick<WorkerProfile, 'principal'>,
  epoch: number,
  dependencies?: Pick<SharedDependencies, 'shared'> | null,
  memory?: ProjectMemory | null,
  baseSha?: string | null,
  verificationMaps?: readonly VerificationMap[] | null,
  rework?: AppliedRework | null,
  diagnosis = '',
) {
  const installed = dependencies?.shared.length ? `The assigned worktree needs no dependency install: ${dependencies.shared.map(entry => `${entry.name} ${entry.how === 'reachable' ? 'already resolves to' : 'is shared with'} the install at ${entry.source}`).join(', ')}, for this exact lockfile. Do not install dependencies again unless you change the lockfile. ` : '';
  const memoryDigest = projectMemoryDigest(memory, 'worker', { baseSha: baseSha ?? undefined });
  const standards = reviewStandards(work), criteria = criteriaListing(work.criteria, work.scenarioRequirements);
  return `Implement ${work.key}: ${work.title}. ${workerLeadSection(work)}Done when every criterion below holds on a commit on your assigned branch, submitted with node ${config.cliPath} complete ${work.key} ${epoch} --head as your last action; on lease loss, stop (guide complete). `
    + `Run node ${config.cliPath} status ${work.key} before editing, node ${config.cliPath} ask ${work.key} QUESTION to investigate, and never weaken criteria. Write the bound proof first and see it fail without the change. Trace every caller, sibling path, consumer and fallback of what you change; test the real entrypoint. Prove real writes, failures, inverse actions and full workloads—never hand-seeded or happy-path-only fixtures. `
    + attemptBoundSection(config.run, work, epoch)
    + installed
    + (memoryDigest || '')
    + verificationMapDigest(verificationMaps, [...new Set([work.description ?? '', ...(work.criteria ?? []).map(criterion => criterion.text)].flatMap(namedPaths))], 'worker')
    + standards.simplicity
    + (work.type === 'feature' || work.type === 'bug' ? standards.ux : '')
    + (config.kind === 'claude' ? destructivePromptGuidance : config.kind === 'opencode' ? externalDirectoryPromptGuidance : '')
    + reworkBriefSection(work, rework)
    + diagnosis
    + resumedAttempt(work)
    + (work.messages?.some(message => !message.acknowledged) ? `Unread messages from the master (your next sync ${work.key} acknowledges them): ${work.messages.filter(message => !message.acknowledged).map(message => `[${message.at} ${message.by}] ${message.text}`).join(' ')} ` : '')
    + (work.criteria?.some(criterion => criterion.proofs.some(servingReleaseProof)) ? `If the observation this item owes cannot exist yet (its window has not elapsed on the serving release), do not record a blocker: defer it with node ${config.cliPath} defer ${work.key} ${epoch} NOT-BEFORE REASON (NOT-BEFORE is the ISO instant the reading can first exist, at most 30 days away), which ends your lease and holds dispatch until then, then stop. ` : '')
    + `Park human-only decisions with node ${config.cliPath} park ${work.key} ${epoch} (guide park). `
    + (work.criteria?.length ? `Criteria: ${criteria.listed}. ${criteria.proofs ? `Proof bindings: ${criteria.proofs}. ${featureCaseRule}` : ''}` : '')
    + `Before complete: 1. Run node ${config.cliPath} sync ${work.key} and resolve conflicts. 2. ${submissionPolicyRule}${config.fastGates ? workerFastGatesSentence : ''}`
    + `3. Run node ${config.cliPath} review self ${work.key} and fix each BLOCKING finding. 4. ${sandboxFailureRule}`
    + `You decide and act on your own; end with complete or a recorded blocker naming the command and its error (node ${config.cliPath} blocked ${work.key} ${epoch} REASON).`;
}

function attemptBoundSection(run: MasterConfig['run'] | undefined, work: Partial<Pick<Work, 'lastAssignment' | 'pipeline'>>, epoch: number) {
  const claimedAt = (work.lastAssignment?.epoch === epoch ? work.lastAssignment.claimedAt : null) ?? work.pipeline?.attempts?.find(attempt => attempt.epoch === epoch)?.claimedAt ?? null;
  if (!claimedAt || !Number.isFinite(Date.parse(claimedAt))) return '';
  const claimed = Date.parse(claimedAt);
  return `Your session ends at ${new Date(claimed + attemptBoundMs(run)).toISOString()} (extends on worktree edits/commits; nothing runs past ${new Date(claimed + attemptCeilingMs(run)).toISOString()}); commit forward often, and a successor receives your diff. `;
}

function resumedAttempt(work: Partial<Pick<Work, 'capacity' | 'humanRequests'>>) {
  const interrupted = work.capacity?.exhaustions.filter(entry => entry.role === 'worker').at(-1);
  const ended = interrupted?.cause === 'interrupted' ? `${interrupted.reason.replace(/\.\s*$/, '')}` : 'stopped when its provider account ran out of quota';
  const kept = interrupted?.partialWork.commit && interrupted.partialWork.state !== 'discarded'
    ? `The previous attempt (epoch ${interrupted.epoch}) ${ended}; its work is kept as commit ${interrupted.partialWork.commit}${interrupted.partialWork.branch ? ` on local branch ${interrupted.partialWork.branch}` : ''}${interrupted.partialWork.path ? ` (worktree ${interrupted.partialWork.path})` : ''}. Read it with git log and git show, and bring what is sound into your branch with git cherry-pick or git merge instead of redoing it. `
    : interrupted?.partialWork.state === 'discarded' ? `The previous attempt (epoch ${interrupted.epoch}) ${ended}; its uncommitted changes could not be committed and were discarded (${interrupted.partialWork.detail ?? 'no detail recorded'}), so nothing of them is left to read${interrupted.partialWork.branch ? `; its committed work is on local branch ${interrupted.partialWork.branch}` : ''}. ` : '';
  const last = work.humanRequests?.at(-1);
  const answered = last?.answer?.outcome === 'provided' ? `An earlier attempt asked the human for ${last.needed} (${humanDecisionLabel[last.kind]}); the human answered: ${last.answer.text}. Continue from that answer. ` : '';
  const superseded = (work.humanRequests ?? []).filter(request => request.answer?.outcome === supersededByObservation).map(request => `An earlier attempt asked the human for ${request.needed} (${humanDecisionLabel[request.kind]}); the request was closed as superseded by observation, because the asked state already holds: ${request.answer!.text.replace(/^superseded-by-observation: /, '')} (recorded by ${request.answer!.by}). Continue from that observed state; do not park on the same question again. `).join('');
  return kept + answered + superseded;
}

function workerEnvironment(config: MasterConfig, profile: WorkerProfile) {
  const env: NodeJS.ProcessEnv = { ...process.env, GRAPHYARD_URL: config.url, GRAPHYARD_TOKEN_FILE: profile.credentialFile, GRAPHYARD_HOST_ID: config.hostId };
  delete env.GRAPHYARD_TOKEN; delete env.GRAPHYARD_MASTER_TOKEN; delete env.GRAPHYARD_REQUEST_ID;
  for (const name of ['TOKEN', 'MASTER_TOKEN', 'REQUEST_ID', 'URL', 'TOKEN_FILE', 'HOST_ID']) delete env[`MAINWORKS_${name}`];
  return env;
}
export const workerLaunchTimeoutMs = 600_000;
export const workerCommand: WorkerCommand = async (command, args, options = {}) => {
  try { return await defaultChildRun(command, args, { cwd: options.cwd, env: options.env, timeoutMs: workerLaunchTimeoutMs, stdout: options.stdio?.[1] === 'inherit' ? 'inherit' : 'capture', stderr: options.stdio?.[2] === 'inherit' ? 'inherit' : 'capture' }); }
  catch (error) { if (options.stdio?.[2] === 'pipe' && error instanceof ChildProcessError && error.stderr) process.stderr.write(error.stderr); throw error; }
};

export function worktreeFailure(key: string, epoch: number, error: unknown, cliPath: string) {
  const stderr = typeof (error as { stderr?: unknown } | null)?.stderr === 'string' ? (error as { stderr: string }).stderr.trim() : '';
  const cli = resolvedLauncher(cliPath) ?? cliPath;
  return `Worker launch failed: the worktree for ${key} epoch ${epoch} could not be created (CLI ${releaseOfPath(cli)?.slice(0, 12) ?? cli}): ${stderr || failureText(error)}`;
}

async function loadLaunchProfile(root: string, profileName: string, verifyCredential = true) {
  const config = await loadMasterConfig(root);
  const profile = config.workers.find(worker => worker.name === profileName);
  if (!profile || profile.mode !== 'launch' || !profile.credentialFile) throw new Error('A complete launch profile is required');
  if (verifyCredential) await readWorkerCredential(root, profile.credentialFile);
  const env = workerEnvironment(config, profile);
  const cli = (run: WorkerCommand, args: string[], stdio?: ('ignore' | 'pipe' | 'inherit')[]) =>
    run(process.execPath, [config.cliPath, ...args], { cwd: root, env, ...(stdio ? { stdio } : {}) });
  return { config, profile, env, cli };
}

async function releaseOrWrap(epoch: number, error: unknown, release: () => unknown, fallback?: string) {
  try { await release(); }
  catch (releaseError) {
    if (releaseError instanceof Error && /Lease missing, expired, or superseded/.test(releaseError.message)) return;
    throw new Error(`${error instanceof Error ? error.message : fallback ?? failureText(error)}; Mainworks could not release epoch ${epoch}`);
  }
}

export async function renewWorkerLaunch(root: string, key: string, epoch: number, profileName: string, run: WorkerCommand = workerCommand) {
  const { cli } = await loadLaunchProfile(root, profileName, false);
  await cli(run, ['heartbeat', key, String(epoch)]);
}
export async function releaseWorkerLaunch(root: string, key: string, epoch: number, profileName: string, blocker?: string, run: WorkerCommand = workerCommand) {
  const { cli } = await loadLaunchProfile(root, profileName);
  await cli(run, blocker ? ['blocked', key, String(epoch), blocker] : ['unclaim', key, String(epoch)]);
}

export async function prepareWorkerLaunch(root: string, key: string, profileName: string, run: WorkerCommand = workerCommand, claimBy?: number, onClaimed?: ClaimedHook, cycle?: string): Promise<PreparedWorker> {
  const { config, profile, env, cli } = await loadLaunchProfile(root, profileName);
  const detected = await discover(root);
  if (!detected.repository) throw new Error('Worker launcher requires a recognized GitHub origin');
  assertRepository(detected.repository, config.repository);
  const base = await cycleBaseTip(root, config.baseBranch, cycle, run, env);
  assertClaimDeadline(key, claimBy);
  const claim = JSON.parse(String(await cli(run, ['claim', key])));
  const claimedEpoch = Number.isSafeInteger(claim.epoch) && claim.epoch > 0 ? claim.epoch as number : null;
  let stopKeeping: (() => Promise<void>) | void = undefined;
  try {
    if (claim.lease?.owner !== profile.principal || claimedEpoch === null) throw new Error('Worker launcher acquired an unexpected assignment identity');
    stopKeeping = onClaimed?.(claimedEpoch);
    const workspace = JSON.parse(String(await Promise.resolve(cli(run, ['worktree', key, String(claimedEpoch), base], ['ignore', 'pipe', 'pipe']))
      .catch(error => { throw new Error(worktreeFailure(key, claimedEpoch, error, config.cliPath)); })));
    if (!workspace.path || !isAbsolute(workspace.path)) throw new Error('Worker launcher did not receive an assigned workspace');
    const dependencies: SharedDependencies = await shareDependencies(root, workspace.path).catch(error => ({ shared: [], skipped: [{ name: dependencyDirectories[0], reason: failureText(error) }] }));
    const reclaimed = Array.isArray(workspace.reclaimed) ? (workspace.reclaimed as { path?: unknown; action?: unknown }[]).map(entry => `${String(entry.path)}: ${String(entry.action)}`) : [];
    return { epoch: claimedEpoch, path: workspace.path, base, dependencies, work: claim as Work, ...(typeof workspace.branch === 'string' && workspace.branch ? { branch: workspace.branch } : {}), ...(reclaimed.length ? { reclaimed } : {}) };
  } catch (error) {
    if (claimedEpoch !== null) {
      await stopKeeping?.();
      await releaseOrWrap(claimedEpoch, error, () => cli(run, ['unclaim', key, String(claimedEpoch)]), 'Workspace preparation failed');
    }
    throw error;
  }
}
