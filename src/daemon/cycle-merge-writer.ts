import { trialOverloadFault } from '../merge-writer/trial-cpu.js';
import { timedMergePorts, trialStepMedians } from './trial-timings.js';
import type { TrialStepReport } from '../merge-writer/trial.js';
import { mergeWriterKeptQueue, mergeWriterKeptRefusals, mergeWriterKeptReworks, mergeWriterKeptTimeouts, mergeWriterTrialTimeoutRefusals, mergeWriterKeptUnconfirmed, mergeWriterUnconfirmedReplays, type PendingRework, type UnconfirmedRecord, type MergeWriterState, type RevertFlight } from './merge-writer-state.js';
export { type MergeWriterState, type RevertFlight } from './merge-writer-state.js';
// Concern: the control-plane merge executor's cycle step (GY-1524) — reconcile open intents, pick the next head, run one merge beside the cycle and record what it did.
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { readFile } from 'node:fs/promises';
import { batchGateBusySlots, busyTrialSlots } from './trial-slots.js';
import { githubApiUrl, githubCall, isGithubHttps, noteGithubCycle, readGithubRateLimit, type GithubRateLimit, type GithubCallSource } from './github-calls.js';
import { trialHeatFault, trialSlotCount } from '../merge-writer/trial-load.js';
import { trialAffordableFiles } from '../merge-writer/trial.js';
import type { ChildRun } from '../child-runner.js';
import type { MasterConfig } from '../master/profiles.js';
import { exactApproval, carriedApproval, type Work } from '../model.js';
import { isReworkCause, type MergeLedgerState, type MergeRefusalCause } from '../model/merge-ledger.js';
import { mergeWriterTrialGround } from '../model/rework-ground.js';
import { installIdFor } from '../install/types.js';
import { defaultMergeWriterParallel, mergeWriterSettings, trialTimeoutMinutes } from '../master/merge-writer-settings.js';
import { mergeStallMs } from '../model/merge-ledger.js';
import { mergeSubject, trialMerge, TrialCancelledError, TrialTimeoutError, trialHiddenPaths, trialHostFaultHost, trialHostFaultPrefix, trialNetworkPoolFault, trialSandboxFault } from '../merge-writer/trial.js';
import { trialRepositoryImageFault } from '../merge-writer/repository-trial-image.js';
import { trialImageMissingFault } from '../install/trial-image.js';
import { awaitsMerge } from '../model/merge-queue.js';
import { itemPreviewStep, type ItemPreviewPorts, type LivePreview } from '../merge-writer/preview.js';
import type { PreviewCaseRun } from '../merge-writer/served-previews.js';
import { relandItemFor, relandTitle, runServeRevert, type RelandInput } from '../merge-writer/serve-revert.js';
import { remoteTrialSlots, slotsDirectoryVariable, testMergeLabel, waitStep, withHeavyJob, withTrialHeavyJob } from '../master/verification-slots.js';
import { machineName } from '../model/machine-load.js';
import { adoptTrialRun, finishedTrialRun, launchTrialRun, stopTrialRun, trialRunsDirectory, type TrialRunHandle, type TrialRunRequest } from '../merge-writer/trial-run.js';
import { loadProjectDelivery } from '../model-boundary/project-applications.js';
import { standingBaseFailure } from '../merge-writer/base-failure-hold.js';
import { gateFailedNamingNoTest, gateRecordPath, readGateRecord } from '../batch-gate.js';
import { afterGateRevert, gatePushHold, notePushHeld } from './gate-revert-hold.js';
import { baseFailureHoldMs, isBaseRepair, isGateRepair, isHotfix, checkProofsOf, criterionProofs, pushPassedTrial, mergeHeads, mergeBatches, type HeadResult, e2eProofsOf, firstParentHolds, keyReusedRefusal, mergeRecordStatus, mergeQueue, previewRecordEvent, proofTestFiles, pushArgs, pushEnvironment, mergeWriterRemote, pushFailureWithStderr, reconcileIntents, runMergeTrial, staleLeaseRejection, trialRefusalHeld, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../merge-writer/executor.js';
import { mainworksVerifiedRef, publishedVersion } from '../release.js';
import { message, storeAction, type DaemonState } from './state.js';
import { cpuPressureHeld, trialCapNow } from './cpu-pressure.js';
import { standingLimit } from '../master/profiles.js';
import { reportTrialHostFault, reportTrialImageFault, reportTrialNetworkFault, reportTrialSandboxFault } from './control-plane.js';
import { reworkReasonMax } from './rework.js';
import type { Cycle } from './cycle.js';
import { heavyJobsDirectory, readHeavyDrain, type HeavyDrain } from '../master/verification-slots.js';
import { setting } from '../setting.js';
import { formatAge } from '../model/duration.js';

/** The merge writer's ports (merge-writer/executor.ts). */
export interface MergeWriterReads extends MergePorts {
  /**
   * GY-1854: whether a new merge may start now, asked only when one is due. A stalled merge call
   * is admitted once per five-minute window; settling, replays and owed reworks never ask. Absent,
   * every due merge starts.
   */
  admit?(): boolean;
  /** GY-3328: provisions the image trials run when this host lacks it, before a detached trial launches (install/trial-image.ts `ensureTrialImage`); absent, nothing is provisioned. */
  ensureTrialImage?(): Promise<void>;
  /** GY-3304: the host's heavy-work drain (`master drain`), or null; while it stands no new merge or revert trial, nor the diagnostics, starts (GY-3450: the batch gate does). Absent, never drained. */
  drain?(): HeavyDrain | null;
  /** GY-3120: how many queued heads are trialled at once, each alone on the current tip (`run.mergeWriter.parallel`); absent, one. */
  parallel?: number;
  /** Host resources; injectable for trial scheduling tests. */
  cores?: number;
  /** GY-3802: how soon a gate revert's trial must start after taking its slot; absent, serve-revert.ts `revertStartMs`. */
  revertStartMs?: number;
  memory?: Parameters<typeof trialAffordableFiles>[0];
  /** GY-1902: the item previews' ports (merge-writer/preview.ts `itemPreviewStep`); absent, no item is previewed. */
  itemPreviews?: ItemPreviewPorts;
  /** One git call in the coordinator checkout (`git -C <root>` and the child's stdout, with `env` for the author like the trial's own); absent, the serve-revert step reads nothing. */
  git?: (args: string[], env?: Record<string, string>) => Promise<string>;
  /**
   * GY-2990: the served commit and its required cases' verdict, as the serve pass recorded it
   * (serve-app.ts `readServeRecord`); absent, a failing serve reverts nothing. Null when nothing
   * serves or the verdict has not run against the served commit.
   */
  serveRecord?(): Promise<{ commit: string; check: { verified: boolean; case: string | null; step: string | null; reason: string | null } | null } | null>;
  /**
   * GY-2990: files the re-land item (`POST /api/work` as the master's operator-agent identity)
   * under `idempotencyKey`, the same on every retry, so a filing whose reply was lost is never
   * filed twice; answers what the control plane filed. Absent, the pushed revert stands without
   * its re-land until a loop that can file adopts it.
   */
  createWork?(input: RelandInput, idempotencyKey: string): Promise<{ key?: string } | null>;
  /** GY-3443: records `proof` as passing on `work`'s candidate head (`POST work/ID/evidence` as the master's operator-agent identity, as `master attest` does); absent, nothing is attested. */
  attest?(work: Work, proof: string, reason: string, idempotencyKey: string): Promise<unknown>;
  /** GY-3119: the checkout whose .graphyard/main-gate.json the batch gate keeps, and the repository it gates; absent, no batch gate runs. */
  gate?: { root: string; repository: string; /** GY-3296: the app environment lifecycle; absent, the loop's own over the root's state file. */ environments?: ReturnType<typeof import('../app-environments.js').environmentLifecycle>; /** GY-3193: runs the preview cases on the host against the commit; absent, each is reported not covered. */ previews?(commit: string): Promise<PreviewCaseRun[]>; /** GY-3747: times a fresh repository from connect to first merge in a scratch install of the commit. */ onboarding?(commit: string): Promise<import('../onboarding-time.js').OnboardingRun>; /** GY-3444: the machine's trial slot directory the gate reads its waits from; absent, the launcher's own. */ slots?: string; /** GY-3627: build the warm test image once for a verified commit and push it to each ready compute host. */ warmImage?(commit: string): Promise<unknown>; /** GY-4116: runs the project's declared deploy commands for a verified commit. */ deploy?(commit: string): Promise<import('../deploy-commands.js').DeployAttempt>; /** GY-3874: the ready test machines the daily catalog's shards go to, read once, and how to run a shard of cases on one; absent, this machine runs the whole catalog. */ catalogHosts?(commit: string, deadline: number): Promise<{ hosts: import('../merge-writer/remote-shards.js').HostReading[]; run(host: string, index: number, cases: readonly string[]): Promise<import('../merge-writer/e2e-trial.js').TrialE2eCase[]>; close(): Promise<void> }> };
  /**
   * GY-3199: publishes `commit` at `refs/graphyard/verified` on this checkout's origin with the
   * merge writer's deploy key alone, like every other push — the ref every install's deploy watch
   * reads. Absent (a test's reads without the push), the gate verifies without publishing.
   */
  pushVerified?(commit: string): Promise<void>;
  /** Pushes the release tag with the merge writer's deploy key after successful deployment. */
  pushReleaseTag?(commit: string): Promise<string>;
  /** GY-4070: GitHub's rate limit as the response headers of `GET /rate_limit` report it, read with the token these reads' git calls carry; null when GitHub did not answer. Absent, the remaining limit is never read. */
  githubRateLimit?(): Promise<GithubRateLimit | null>;
  /**
   * GY-3159: launches one merge flight's trial as a detached run that survives this loop's restart
   * onto a new release. Absent (a test's substituted trial, or a reads set that never detached),
   * the flight's trials run in this process and a restart discards them.
   */
  launchTrialRun?(request: TrialRunRequest): TrialRunHandle;
  /** GY-3159: the trial run a restart left for `key`'s `head` — alive, or its verdict recorded — watched again; null when its directory holds no such run. */
  adoptTrialRun?(ref: { key: string; head: string; mergeSha: string; directory: string }): Promise<TrialRunHandle | null>;
  /** GY-3159: stops a detached trial run nobody will read; best effort. */
  stopTrialRun?(ref: { directory: string }): void;
}
/** GY-3328: the attention row a trial host missing its trial image raises; master status shows it while it stands. */
export const trialImageKey = 'merge-writer:trial-image';
/** The idempotency key one recorded step keeps across retries. */
export { mergeRecordKey } from '../merge-writer/executor.js';

const output = (error: unknown) => { const failed = error as { stdout?: unknown; stderr?: unknown; message?: string }; return `${typeof failed.stdout === 'string' ? failed.stdout : ''}${typeof failed.stderr === 'string' ? failed.stderr : ''}` || String(failed.message ?? error); };

/**
 * GY-3290: a trial — a merge's, the batch gate's, a diagnostic's, a revert's; in this process or
 * detached — is one heavy job of the host: it waits here for a slot of the budget every Mainworks
 * project on the host shares, naming the holders as its step, before anything of it starts.
 */
export const heavyTrial = <T>(key: string, onStep: ((step: string) => void) | undefined, signal: AbortSignal | undefined, trial: (host?: string) => Promise<T>, until?: AbortSignal, gate?: boolean) =>
  gate
    ? withHeavyJob(testMergeLabel(key), () => trial(undefined), { onWait: () => onStep?.(waitStep(setting(slotsDirectoryVariable)!)), signal, until, reserved: true })
    : withTrialHeavyJob(testMergeLabel(key), trial, { onWait: () => onStep?.(waitStep(setting(slotsDirectoryVariable)!)), signal, until });

/** GY-4070: the loop's cursor, on which these reads count the GitHub API calls they make; `sleep` is how a slowed observation poll waits. */
export interface GithubCallsOptions { state: Pick<DaemonState, 'github'>; sleep?: (ms: number) => Promise<void> }

/**
 * The reads over the coordinator checkout `root` (its object store holds every submitted head,
 * GY-1523, and the trial commits). Git writes are the trial ref and the one leased push to
 * `origin`; a trial checkout under `base` is the only worktree made. The push child's environment
 * is `pushEnvironment`: the deploy key as GIT_SSH_COMMAND and no other credential. The loop wires
 * them in effects.ts; a test hands its own through `effects.mergeWriter`. With `github` the reads
 * count their GitHub API calls on that cursor (GY-4070), and `githubApi` is the API the limit is read from.
 */
export function mergeWriterReads(config: Pick<MasterConfig, 'baseBranch' | 'run' | 'repository'>, root: string, run: ChildRun,
  options: { base: string; record: MergePorts['record']; hold?: MergePorts['hold']; holdOpening?: MergePorts['holdOpening']; trial?: typeof runMergeTrial; environment?: NodeJS.ProcessEnv; now?: () => number;
    itemPreviews?: Partial<ItemPreviewPorts>; github?: GithubCallsOptions; githubApi?: string }): MergeWriterReads {
  const git = async (...args: string[]) => String(await run('git', ['-C', root, ...args]));
  const gitAs = async (args: string[], env?: Record<string, string>) => String(await run('git', ['-C', root, ...args], env ? { env: { ...(options.environment ?? process.env), ...env } } : undefined));
  const settings = mergeWriterSettings(config.run, installIdFor(config.repository));
  // GY-2997: the trial's children run the merge's code, so they never read the deploy key the push uses, nor any coordinator credential.
  const hidden = trialHiddenPaths(settings.tokenFile ?? settings.deployKeyFile, options.environment);
  // GY-3220, GY-3269: with a token or the gh login the merge writer alone fetches and pushes over the repository's https URL; origin stays SSH.
  const remote = mergeWriterRemote(config.repository, settings, options.environment);
  const base = config.baseBranch, ref = `refs/remotes/origin/${base}`;
  const tip = async () => {
    const sha = (await git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`The coordinator checkout holds no ${ref} to merge onto`);
    return sha;
  };
  // GY-4070: a git call spends the host's GitHub API limit when it carries the GitHub token. With a
  // token or the gh login every call to the remote does; with the deploy key alone a push never does
  // (it is SSH, the key alone) and a fetch does only when origin fetches GitHub over https, where the
  // host's credential helper supplies the token.
  const tokenRemote = !!(settings.tokenFile || settings.pushAuth);
  let githubHttpsOrigin: Promise<boolean> | undefined;
  const counted = async (source: GithubCallSource, carriesToken: boolean | Promise<boolean>) => {
    if (options.github && await carriesToken) await githubCall(options.github.state.github, source, { sharePercent: config.run.githubCallSharePercent, now: options.now, sleep: options.github.sleep });
  };
  // The token git sends GitHub: the merge writer's token file, else the gh login's.
  const githubToken = async () => settings.tokenFile
    ? readFile(settings.tokenFile, 'utf8').then(text => text.trim() || null, () => null)
    : Promise.resolve(run('gh', ['auth', 'token'], { timeoutMs: 15_000 })).then(text => text.trim() || null, () => null);
  return {
    baseBranch: base, parallel: settings.parallel, now: options.now ?? Date.now, record: options.record, drain: () => readHeavyDrain(heavyJobsDirectory()), ...(options.hold ? { hold: options.hold } : {}), ...(options.holdOpening ? { holdOpening: options.holdOpening } : {}),
    git: (args, env) => gitAs(args, env),
    fetch: async () => {
      // `git remote get-url` names the URL a fetch of origin uses (its insteadOf rewrites applied) and reaches no remote.
      await counted('observation', tokenRemote || (githubHttpsOrigin ??= git('remote', 'get-url', 'origin').then(url => isGithubHttps(url.trim()), () => false)));
      if (settings.tokenFile || settings.pushAuth) await gitAs(['fetch', '--no-tags', remote, `+refs/heads/${base}:${ref}`], pushEnvironment(settings, options.environment));
      else await git('fetch', '--no-tags', 'origin', base);
      return tip();
    },
    // The head itself when its first-parent chain holds the tip (main fast-forwards), else the merge commit `Merge GY-N: <title>`.
    merge: async (head, baseTip, item) => {
      const merged = await trialMerge(gitAs, { head, baseTip, ...(item ? { subject: mergeSubject(item) } : {}) });
      if ('conflict' in merged) return merged;
      const changes = (await git('diff', '--name-status', '--no-renames', baseTip, merged.mergeSha)).split('\n').filter(line => line.trim()).map(line => line.trim().split('\t') as [string, string]);
      return { mergeSha: merged.mergeSha, files: changes.map(([, path]) => path), addedOrModified: changes.filter(([status]) => status === 'A' || status === 'M').map(([, path]) => path), added: changes.filter(([status]) => status === 'A').map(([, path]) => path) };
    },
    trial: async (mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal, timeoutMs) => {
      const proofs = criterionProofs(item);
      // Discovered inside each retried attempt (GY-1832), so a git grep that fails or times out is timed and retried like the trial's other reads.
      const discoverProofFiles = (runOptions: { timeoutMs?: number }) => proofTestFiles(run, root, mergeSha, proofs, runOptions);
      const selectorApproved = 'observation' in item && (!!exactApproval(item as Work) || !!carriedApproval(item as Work));
      return heavyTrial(item.key, onStep, signal, trialHost => (options.trial ?? runMergeTrial)({ root, base: options.base, caches: true, mergeSha, changedFiles: files, proofs, e2eProofs: e2eProofsOf(item), checkProofs: checkProofsOf(item), proofFiles: [], discoverProofFiles, ...(item.environments ? { e2eOrigins: item.environments } : {}), key: item.key, reproduce: item.type !== 'chore', run, environment: options.environment, hidden, ...(baseTip ? { baseTip } : {}), ...(selectorApproved ? { selectorApproved: true } : {}), ...(trialHost ? { trialHost } : {}), ...(onStep ? { onStep } : {}), ...(onTiming ? { onTiming } : {}), ...(signal ? { signal } : {}),
        ...trialShareAllowance(share, timeoutMs) }));
    },
    // GY-1902: an item citing a case bound to a declared static application is previewed from the coordinator checkout, its record written through the merge-record route.
    itemPreviews: { root, base: options.base, timeoutMs: trialTimeoutMinutes * 60_000, run, hostEnvironment: options.environment, now: options.now,
      delivery: () => loadProjectDelivery(options.environment ?? process.env, root), baseTip: tip, record: (item, preview, site) => options.record(item, previewRecordEvent(preview, site)), ...options.itemPreviews },
    // GY-4170: acquire the host heavy slot before fetching main so each trial starts on main's tip observed at trial start.
    withTrialSlot: (key, job, onStep, _heads, signal) => heavyTrial(key, onStep, signal, job),
    // Only git's own stale-lease wording is a rejection the executor re-reads the tip for; a remote's refusal (a branch rule, a hook) or a transport failure is thrown as it came, with git's stderr in the message (GY-2940).
    push: async (mergeSha, baseTip) => {
      await counted('other', tokenRemote);
      try { await run('git', ['-C', root, ...pushArgs(base, baseTip, mergeSha, remote)], { env: pushEnvironment(settings, options.environment) }); return 'pushed'; }
      catch (error) { if (staleLeaseRejection(output(error))) return 'rejected'; throw pushFailureWithStderr(error); }
    },
    // GY-3199: the batch gate's own publication — the verified commit at refs/graphyard/verified, pushed with the deploy key alone like every other push.
    pushVerified: async commit => {
      await counted('releasePublish', tokenRemote);
      await run('git', ['-C', root, 'push', remote, `${commit}:${mainworksVerifiedRef}`], { env: pushEnvironment(settings, options.environment) });
    },
    pushReleaseTag: async commit => {
      await counted('releasePublish', tokenRemote);
      const date = new Date(Number((await git('show', '-s', '--format=%ct', commit)).trim()) * 1000);
      const tag = `v${publishedVersion(commit, date)}`;
      await run('git', ['-C', root, 'push', remote, `${commit}:refs/tags/${tag}`], { env: pushEnvironment(settings, options.environment) });
      return tag;
    },
    // GY-4070: GitHub's remaining limit, read from its response headers with the token git sends it. Only reads that
    // count their calls read it, and a GitHub login that answers nothing reads as no reading, never as a limit.
    ...(options.github ? { githubRateLimit: async () => { const token = await githubToken(); return token ? readGithubRateLimit(options.githubApi ?? githubApiUrl, token, options.now?.()) : null; } } : {}),
    // The whole first-parent history, not a window of it: an intent older than any bound is still a push (AC-5).
    holds: sha => firstParentHolds(args => git(...args), ref, sha),
    // GY-3159: the merge flights' trials run detached from this process (cycle-merge-writer
    // `mergeFlightTrials`), so the restart onto a newly served release leaves them running for the
    // next loop to adopt instead of killing them mid-verdict. A caller that substituted its own
    // trial keeps the in-process one and no detached machinery.
    ...(options.trial ? {} : {
      launchTrialRun: (request: TrialRunRequest) => launchTrialRun({ runsRoot: trialRunsDirectory(root), spec: { version: 1, ...request, root, base: options.base, hidden, startedAt: new Date((options.now ?? Date.now)()).toISOString() } }),
      adoptTrialRun: (ref: { key: string; head: string; mergeSha: string; directory: string }) => adoptTrialRun(ref),
      stopTrialRun: (ref: { directory: string }) => { void stopTrialRun(ref); },
    }),
  };
}

/**
 * GY-3140, GY-3451, GY-3563: the due heads a recorded base failure holds out of trial, and that
 * failure's reason. While the failure stands (`standingBaseFailure`: until main changes the failing
 * tests or the files they select) only hotfixes and base repairs are trialled, so the trial slots go
 * to what turns main green; every other head waits. Nothing is held when no base failure is
 * recorded, the checkout cannot be read, or the reads carry no git.
 */
async function baseFailureHolds(reads: MergeWriterReads, ledger: Readonly<Record<string, MergeLedgerState>>, due: readonly Work[]): Promise<{ held: Set<string>; reason: string }> {
  const none = { held: new Set<string>(), reason: '' };
  if (!reads.git || !due.length || !Object.values(ledger).some(entry => entry.state === 'refused' && entry.refusal?.cause === 'host-fault')) return none;
  try {
    const git = reads.git, tip = (await reads.fetch()).toLowerCase(), failure = await standingBaseFailure(args => git(args), ledger, tip);
    if (!failure) return none;
    return { held: new Set(due.filter(work => !isHotfix(work) && !isBaseRepair(work)).map(work => work.id)), reason: failure.reason };
  } catch { return none; }
}

/**
 * GY-4159: while the batch gate on main's current tip failed naming no failing test, only hotfixes,
 * items whose criteria name `batch-gate-repaired`, and base repairs are trialled; ordinary items
 * wait for the gate without recording a ledger refusal.
 */
async function gateFailureHolds(reads: MergeWriterReads, due: readonly Work[]): Promise<{ red: boolean; held: Set<string>; reason: string }> {
  const none = { red: false, held: new Set<string>(), reason: '' };
  if (!reads.gate || !due.length) return none;
  const record = readGateRecord(gateRecordPath(reads.gate.root));
  if (!record?.lastOutcome || record.lastOutcome.outcome !== 'error' || !/naming no failing test/i.test(record.lastOutcome.reason ?? '')) return none;
  try {
    const tip = (await reads.fetch()).toLowerCase();
    if (!gateFailedNamingNoTest(record, tip)) return none;
    return {
      red: true,
      held: new Set(due.filter(work => !isHotfix(work) && !isGateRepair(work) && !isBaseRepair(work)).map(work => work.id)),
      reason: record.lastOutcome.reason ?? 'the batch gate failed naming no failing test',
    };
  } catch { return none; }
}

/** What a serve-revert flight (GY-2990) settled as: the pushed revert, a held revert, or one to try again. */
export type RevertSettled = { ok: true } | { ok: false; reason: string; retry?: boolean };
interface Flight { key: string; id: string; head: string; startedAt: string; settled: { results: HeadResult[] } | { error: unknown } | { revert: RevertSettled } | null;
  /** The serve-revert flight's context (GY-2990), as `state.mergeWriter.inFlight.revert` persists it. */
  revert?: RevertFlight;
  /** GY-3099: the trials running now, each with the heads it carries and how to cancel it. */
  trials?: Set<RunningTrial>;
  /** GY-3182: every head this flight carries, and its id for the record keys. */
  keys?: string[]; attempt?: string;
  /** GY-3625: the trial slots the flight takes, one per batch of its heads (`mergeBatches`). */
  slots?: number }
interface RunningTrial { heads: { key: string; head: string }[]; controller: AbortController }
/** GY-3182: every flight running beside the cycle; a free slot starts another without waiting for the rest to settle. */
const flights = new WeakMap<DaemonState, Set<Flight>>();
const flightsOf = (state: DaemonState) => { let live = flights.get(state); if (!live) flights.set(state, live = new Set()); return live; };
const flying = (state: DaemonState) => (flights.get(state)?.size ?? 0) > 0;
/** GY-3625: the trial slots the running flights take — one per batch, however many heads it carries — and the batch gate's. */
const flightSlots = (state: DaemonState) => [...flights.get(state) ?? []].reduce((sum, flight) => sum + (flight.slots ?? flight.keys?.length ?? 1), 0);
/** GY-3182: a serve revert waits for the flights running to settle, and while it waits no new flight starts. */
const revertWaiting = new WeakSet<DaemonState>();
/** GY-3182: the base reads and writes (fetch, merge, push) of every flight take one turn, so two flights never write the checkout's refs at once. */
const turns = new WeakMap<DaemonState, { turn: Promise<unknown> }>();
export function sharedTurns(state: DaemonState, reads: MergeWriterReads): MergeWriterReads {
  let holder = turns.get(state);
  if (!holder) turns.set(state, holder = { turn: Promise.resolve() });
  const held = holder;
  const serial = <A extends unknown[], T>(call: (...args: A) => Promise<T>) => (...args: A): Promise<T> => {
    const next = held.turn.then(() => call(...args));
    held.turn = next.catch(() => {});
    return next;
  };
  // GY-4020: a push waits outside the turn while the batch gate lands a revert, so fetches and merges for trials go on.
  const push = serial(reads.push);
  const waiting: MergeWriterReads['push'] = async (sha, baseTip) => {
    if (gatePushHold(state)) await afterGateRevert(state, (await reads.git?.(['log', '-1', '--format=%s', sha]).catch(() => ''))?.trim() || sha.slice(0, 12));
    return push(sha, baseTip);
  };
  return { ...reads, fetch: serial(reads.fetch), merge: serial(reads.merge), push: waiting, ...(reads.pushVerified ? { pushVerified: serial(reads.pushVerified) } : {}) };
}
/** GY-3182: `inFlight` names the first head in flight, with its flight's attempt; nothing in flight clears both. */
function nameFlight(state: DaemonState) {
  const writer = state.mergeWriter, first = writer.inFlights?.[0];
  if (!first) { writer.inFlight = null; delete writer.inFlights; return; }
  const owner = [...flights.get(state) ?? []].find(flight => flight.keys?.includes(first.key));
  writer.inFlight = { key: first.key, id: first.id, head: first.head, startedAt: first.startedAt, ...(owner?.attempt ? { attempt: owner.attempt } : {}), step: first.step, stepStartedAt: first.stepStartedAt, ...(first.run ? { run: first.run } : {}) };
}

/**
 * GY-3099: the trial ports of a flight whose running trials the cycle can cancel. Each trial is
 * registered with the heads it carries; a cancelled one rejects at once with its
 * `TrialCancelledError`, without waiting for its children to die or its test step to finish, so
 * every head it carried is settled as failed before it was recorded and stays queued.
 */
function cancellableTrials(ports: MergeWriterReads, trials: Set<RunningTrial>): MergeWriterReads {
  const wrap = <T>(heads: { key: string; head: string }[] | undefined, call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const running: RunningTrial = { heads: heads ?? [], controller: new AbortController() }, signal = running.controller.signal;
    trials.add(running);
    const cancelled = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const run = Promise.resolve(call(signal));
    run.catch(() => {});
    return Promise.race([run, cancelled]).finally(() => trials.delete(running));
  };
  return {
    ...ports,
    ...(ports.withTrialSlot ? { withTrialSlot: (key, job, onStep, heads) => wrap(heads, signal => ports.withTrialSlot!(key, job, onStep, heads, signal)) } : {}),
    trial: (mergeSha, files, item, baseTip, onStep, onTiming, heads, share) => wrap(heads, signal => ports.trial(mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal)),
  };
}
/** GY-3099: why a running trial carrying `key`'s `head` no longer counts: the item is gone, was returned for rework, was held, or carries a new head. */
function carriedHeadStale(work: readonly Work[], key: string, head: string): string | null {
  const item = work.find(entry => entry.key === key);
  if (!item) return `${key} is no longer available`;
  const current = item.candidate?.sha.toLowerCase() ?? null;
  if (current !== head) return `${key}'s head ${head.slice(0, 12)} was replaced by ${current ? current.slice(0, 12) : 'no candidate'}`;
  if (item.reworkRequested) return `${key}'s head ${head.slice(0, 12)} was returned for rework`;
  if (item.hold) return `${key} was held`; // GY-3728: a held item cannot merge, so its trial frees its slot
  return null;
}
/** Resolves once the merge in flight for `state` has settled; for the step's tests. */
/** The item previews this loop process serves, by item key (GY-1902). */
const itemPreviews = new WeakMap<DaemonState, Map<string, LivePreview>>();
/** Whether a merge trial is running beside the cycle: the loop's restart waits while one is, since it would cut its landing short. */
export const mergeWriterInFlight = (state: DaemonState) => [...flights.get(state) ?? []].some(flight => !flight.settled);
export const mergeWriterIdle = async (state: DaemonState) => { for (let waited = 0; mergeWriterInFlight(state) && waited < 600_000; waited += 5) await new Promise(resolve => setTimeout(resolve, 5)); };
/** The action key a merge of `key`'s `head` is recorded under. */
const mergeWriterActionKey = (key: string, head: string) => `merge-writer:${key}:${head}`;
/** The ledger states the snapshot carries, by item key: what `mergeQueue` and `reconcileIntents` read. */
export const snapshotLedger = (work: readonly Work[]): Record<string, MergeLedgerState> => Object.fromEntries(work.flatMap(item => item.mergeLedger ? [[item.key, item.mergeLedger] as const] : []));
/** The rework a failed trial grounds (AC-3): its binding names the head and the ground, as every loop rework does, so the server's lane rework finds it. */
export const trialFailureRework = (work: Work, head: string, reason: string, cause: MergeRefusalCause = 'trial-failed') => {
  // GY-3150: the refusal may fill its 2,000 characters with the failing tests and log tail; the rework cuts the tail's oldest lines to fit the engine's bound.
  // GY-3488: the tail names the next action: a conflict syncs, a failed test or e2e trial reproduces the files.
  const lead = `${work.key}: the merge writer's trial of candidate ${head.slice(0, 12)} failed: `, tail = cause === 'conflict'
    ? `. The base moved: run sync ${work.key}, resolve the files above keeping both sides' intent, rerun your bound tests, then complete ${work.key} EPOCH --head NEWSHA.`
    : `. Reproduce with node --import tsx tests/helpers/run-tests.ts FILES (the files named above), fix the cause rather than the test, then complete ${work.key} EPOCH --head NEWSHA.`;
  const room = reworkReasonMax - lead.length - tail.length, marker = '\nlog tail:\n', at = reason.indexOf(marker) + marker.length;
  const fitted = reason.length <= room ? reason : at >= marker.length && at < room ? `${reason.slice(0, at)}${reason.slice(at - room)}` : reason.slice(0, room);
  return { reason: `${lead}${fitted}${tail}`,
    input: { previousWorkerStopped: true as const, binding: `${head}:${mergeWriterTrialGround}` } };
};

// ---- Repeated trial timeouts refuse the head (GY-2079) ------------------------------------------------

/** The test files a timed-out trial's log names: the slow files the runner was reporting when the time budget ran out. */
const timeoutFiles = (error: TrialTimeoutError) => [...new Set(error.logTail.match(/tests\/[\w./-]+\.test\.ts/g) ?? [])];
/**
 * The refusal of a head whose trial timed out `count` times while other heads passed or waited behind it (GY-2079):
 * recorded with cause `trial-failed`, so the queue drops the head and the refusal grounds the
 * rework, naming the slow test files where the runner reported them.
 */
export const trialTimeoutReason = (count: number, files: readonly string[]) =>
  `trial failed: the trial timed out ${count} times while other heads passed or waited${files.length ? `: ${files.slice(0, 10).join(', ')}` : ''}`.slice(0, 2000);
/** One timeout record of `state.mergeWriter.timeouts`. */
type TrialTimeout = NonNullable<MergeWriterState['timeouts']>[number];
/**
 * A trial timeout of `flight` counts on its head's record: one where another head passed since the
 * head's previous timeout, or other heads wait behind it, counts toward the refusal bound, and at the
 * bound names its ground. A timeout with no other head passing or waiting is host noise: its count stands. The head keeps its queue place
 * either way (GY-3353: a head moved behind every newer arrival never came round again).
 */
function countTrialTimeout(writer: MergeWriterState, flight: { key: string; id: string; head: string }, at: string, files: readonly string[], othersWaiting: boolean): TrialTimeout {
  const timeouts = writer.timeouts ??= [];
  const counted = timeouts.find(entry => entry.key === flight.key && entry.head === flight.head);
  if (!counted) {
    const record: TrialTimeout = { key: flight.key, id: flight.id, head: flight.head, at, count: 1, othersPassed: false, reason: null };
    writer.timeouts = [...timeouts, record].slice(-mergeWriterKeptTimeouts);
    return record;
  }
  if (counted.othersPassed || othersWaiting) { counted.count = Math.min(counted.count + 1, 100_000); counted.othersPassed = false; if (counted.count >= mergeWriterTrialTimeoutRefusals) counted.reason = trialTimeoutReason(counted.count, files); }
  counted.at = at;
  return counted;
}

// ---- Record writes that converge (GY-1852) ------------------------------------------------------------

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
/** Whether a failed write's reply is unknown, so the server may hold it: no status, a 5xx, 408 or 429. Any other answer is the server's decision on that input. */
const replyUnknown = (error: unknown) => { const status = mergeRecordStatus(error); return status === null || status >= 500 || status === 408 || status === 429; };

/**
 * Trials running at once divide the host's cores, so their shards never oversubscribe it; a trial
 * given 1/`share` of the cores gets `share` times the deadline (GY-3183), so the suite that passes
 * alone within the limit is not timed out for running beside others. GY-3509: an explicit deadline
 * (the batch gate's) is already a bound and is kept as given; only the default trial deadline scales.
 */
export function trialShareAllowance(share: number | undefined, timeoutMs?: number, cores = availableParallelism()): { timeoutMs: number; cores?: number } {
  const deadline = timeoutMs ?? trialTimeoutMinutes * 60_000;
  if (!share || share <= 1) return { timeoutMs: deadline };
  return { timeoutMs: timeoutMs ?? deadline * share, cores: Math.max(2, Math.floor(cores / share)) };
}

/**
 * GY-2053: the writer's worst case for one flight — one trial timeout (scaled by the most trials that share the host, GY-3183), then a landing that re-merges onto each
 * tip move another head's landing makes (GY-3120), one cycle's allowance per head that can trial at once
 * (`run.mergeWriter.parallel`, plus the diagnostic flight) — the bound a held head's motion is judged inside (owed-report.ts `mergeWriterMotionBound`).
 */
const mergeWriterFlightBoundMs = (run: { intervalSeconds?: number; mergeWriter?: { parallel?: number } }) =>
  ((run.mergeWriter?.parallel ?? defaultMergeWriterParallel) + 1) * (trialTimeoutMinutes * 60_000 + (run.intervalSeconds ?? 20) * 1000);

/**
 * GY-2053: what one recorded write says, as the reader reads it — the attempt step the writer's summary reports as its newest movement.
 * Every ledger write a flight or a reconcile makes is attempt progress: an intent, a trial verdict, a push, a reconcile.
 */
const attemptProgressLine = (item: { key: string }, event: MergeRecordEvent): string => {
  const sha = (value: unknown) => typeof value === 'string' && value ? value.slice(0, 12) : null;
  switch (event.kind) {
    case 'intent': return `${item.key}'s head ${sha(event.head)} recorded its merge intent on base tip ${sha(event.baseTip)} as merge ${sha(event.mergeSha)}`;
    case 'trial': return `${item.key}'s merge ${sha(event.mergeSha)} recorded its trial (${event.outcome})`;
    case 'pushed': return `${item.key}'s merge ${sha(event.mergeSha)} was recorded pushed`;
    case 'reconciled': return `${item.key}'s merge ${sha(event.mergeSha)} was reconciled: the base holds it`;
    case 'refused': return `${item.key}'s head ${sha(event.head)} recorded its refusal: ${event.reason.slice(0, 300)}`;
    case 'trial-step': return `${item.key}'s merge trial is now at ${event.step}`;
    default: return `${item.key} recorded a ${(event as { kind: string }).kind} step`;
  }
};

const unconfirmedWaiters = new WeakMap<MergeWriterState, Map<string, Set<() => void>>>();
const hasUnconfirmed = (writer: MergeWriterState, id: string) => (writer.unconfirmed ?? []).some(entry => entry.id === id);
const waitForConfirmed = (writer: MergeWriterState, id: string) => new Promise<void>(resolve => {
  let byItem = unconfirmedWaiters.get(writer);
  if (!byItem) unconfirmedWaiters.set(writer, byItem = new Map());
  let set = byItem.get(id);
  if (!set) byItem.set(id, set = new Set());
  set.add(resolve);
});
const notifyConfirmed = (writer: MergeWriterState) => {
  const byItem = unconfirmedWaiters.get(writer);
  if (!byItem) return;
  for (const [id, set] of byItem) {
    if (hasUnconfirmed(writer, id)) continue;
    byItem.delete(id);
    for (const resolve of set) resolve();
  }
};

/**
 * The record port of one attempt (GY-1852, GY-3981): every write carries the attempt id and its
 * place in the attempt, so its key (`mergeRecordKey`) is never sent with any other input. Writes
 * for one item run in write-number order and wait while an earlier write for that item is
 * unconfirmed; other items never wait. A write whose reply is unknown is kept on
 * `state.mergeWriter.unconfirmed` with its exact input, for `replayUnconfirmed`. Each write is
 * also the attempt progress the summary reports (GY-2053), recorded before it is sent.
 */
function attemptRecorder(writer: MergeWriterState, record: MergePorts['record'], attempt: string, at: () => string): MergePorts['record'] {
  const nextByItem = new Map<string, number>();
  const inFlightByItem = new Map<string, Set<Promise<unknown>>>();
  return async (item, event) => {
    let active = inFlightByItem.get(item.id);
    if (event.kind !== 'trial-step' && active?.size) await Promise.allSettled([...active]);
    while (hasUnconfirmed(writer, item.id)) await waitForConfirmed(writer, item.id);
    const write = nextByItem.get(item.id) ?? 0;
    nextByItem.set(item.id, write + 1);
    const mergeAttempt = { id: attempt, write };
    writer.progress = { at: at(), what: attemptProgressLine(item, event) };
    if (!active) inFlightByItem.set(item.id, active = new Set());
    const pending = Promise.resolve().then(() => record({ ...item, mergeAttempt }, event)).catch(error => {
      if (!keyReusedRefusal(error) && replyUnknown(error)) {
        writer.unconfirmed = [...writer.unconfirmed ?? [], { key: item.key, id: item.id, attempt, write: mergeAttempt.write, event: { ...event }, sentAt: at(), replays: 0, lastError: errorText(error).slice(0, 2000) }].slice(-mergeWriterKeptUnconfirmed);
      }
      throw error;
    });
    active.add(pending);
    try { return await pending; }
    finally { active.delete(pending); }
  };
}

/**
 * Every write whose reply was lost, replayed at the start of every merge step whether or not
 * trials are running (GY-1852, GY-3981): the identical input under the identical key, so a write
 * the server holds answers its stored receipt without recording anything twice. A key the server
 * refuses as reused with different input, any other answer the server gave, or a write still
 * unanswered after `mergeWriterUnconfirmedReplays` cycles is never sent again: the item's merge
 * ledger, as the snapshot read it, is adopted, and the next merge runs under a new attempt id.
 * Answers whether any write was handled; only the items whose writes were unconfirmed wait.
 */
export async function replayUnconfirmed(cycle: Pick<Cycle, 'state' | 'now' | 'snapshot' | 'performed'>, record: MergePorts['record']): Promise<boolean> {
  const { state, now, snapshot, performed } = cycle;
  const writer = state.mergeWriter;
  if (!writer.unconfirmed?.length) return false;
  const pendingList = writer.unconfirmed;
  const handled = new Set(pendingList);
  const at = () => new Date(now()).toISOString();
  const kept: UnconfirmedRecord[] = [];
  for (const pending of pendingList) {
    if (kept.some(entry => entry.id === pending.id)) { kept.push(pending); continue; }
    const actionKey = `merge-writer-replay:${pending.key}:${pending.attempt}:${pending.write}`, kind = String(pending.event.kind);
    const item = snapshot.work.find(entry => entry.id === pending.id);
    const action = (actionState: 'done' | 'failed', detail: string) => performed.push(storeAction(state, actionKey, { kind: 'merge', work: pending.key, principal: null, state: actionState, detail: detail.slice(0, 1900), attempts: pending.replays + 1, epoch: null, cycle: state.cycle, at: at() }));
    const ledger = item?.mergeLedger ? `${item.mergeLedger.state}${item.mergeLedger.mergeSha ? ` ${item.mergeLedger.mergeSha.slice(0, 12)}` : ''}` : 'empty';
    const adopt = (why: string) => action('done', `The ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) ${why}; it is never sent again: the item's merge ledger (${ledger}) is adopted and the next merge runs under a new attempt id`);
    if (!item) { adopt('names an item the snapshot no longer holds'); continue; }
    // A failed trial's refusal grounds a rework the lost reply never handed the settled flight: it is owed once the server holds the refusal (the replay stored or answered it, or the adopted ledger records it), and asked for by requestPendingReworks.
    const head = String(pending.event.head ?? '').toLowerCase(), reason = String(pending.event.reason ?? '');
    const cause = typeof pending.event.cause === 'string' ? pending.event.cause as MergeRefusalCause : undefined;
    const oweRework = () => {
      if (kind !== 'refused' || !isReworkCause(cause) || writer.reworks.some(entry => entry.key === pending.key && entry.head === head)) return;
      writer.reworks = [...writer.reworks, { key: pending.key, id: pending.id, head, reason: reason.slice(0, 2000), ...(cause ? { cause } : {}), refusedAt: at(), attempts: 0, lastError: null }].slice(-mergeWriterKeptReworks);
    };
    const ledgerHolds = () => item.mergeLedger?.state === 'refused' && item.mergeLedger.head?.toLowerCase() === head && item.mergeLedger.refusal?.reason === reason;
    try {
      await record({ ...item, mergeAttempt: { id: pending.attempt, write: pending.write } }, pending.event as unknown as MergeRecordEvent);
      oweRework();
      action('done', `Replayed the ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) with its exact input; the server answered its receipt and the merge proceeds from the ledger`);
    } catch (error) {
      if (ledgerHolds()) oweRework();
      if (keyReusedRefusal(error)) adopt('was refused as a key reused with different input');
      else if (!replyUnknown(error)) adopt(`was refused: ${errorText(error).slice(0, 500)}`);
      else if (pending.replays + 1 >= mergeWriterUnconfirmedReplays) adopt(`was still unanswered after ${pending.replays + 1} replays: ${errorText(error).slice(0, 500)}`);
      else {
        kept.push({ ...pending, replays: pending.replays + 1, lastError: errorText(error).slice(0, 2000) });
        action('failed', `The ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) is still unanswered (replay ${pending.replays + 1}); it is replayed with its exact input next cycle and ${pending.key}'s next write waits: ${errorText(error)}`);
      }
    }
  }
  const added = (writer.unconfirmed ?? []).filter(entry => !handled.has(entry));
  const remaining = [...kept, ...added].slice(-mergeWriterKeptUnconfirmed);
  if (remaining.length) writer.unconfirmed = remaining; else delete writer.unconfirmed;
  notifyConfirmed(writer);
  return true;
}

/** The action key a pending rework of `key`'s `head` is recorded under. */
export const mergeWriterReworkKey = (key: string, head: string) => `${mergeWriterActionKey(key, head)}:rework`;
/**
 * Every rework the writer still owes (AC-3), asked for again this cycle. One the snapshot shows
 * applied — the item reworked, on a new head, or done — is settled without a request: the server
 * applied it, whatever became of the answer. Otherwise the decision is requested; a request that
 * fails (the plane down, a refusal) keeps the record for the next cycle and is counted, so a
 * transient failure never loses the rework. Without the decision effects the record waits, named
 * for the operator. Answers whether the state changed.
 */
async function requestPendingReworks(cycle: Pick<Cycle, 'state' | 'effects' | 'now' | 'snapshot' | 'performed'>, reads: MergeWriterReads): Promise<boolean> {
  const { state, effects, now, snapshot, performed } = cycle;
  const writer = state.mergeWriter;
  const at = () => new Date(now()).toISOString();
  // GY-2166: the settlement that first owed a trial failure's rework lives only in memory, so the
  // restart an upgrade delivered mid-settlement kept the refusal and lost the request: the head
  // stayed out of the queue (mergeQueue drops a trial-refused head) with its rework unasked, and
  // the item's test gate then refuses `merge writer has not trialled …` to no answerer — three
  // owed-decision faults on 19 October 2026. The record re-derives the debt: every head the ledger
  // still refuses with `trial failed` on its exact candidate is owed its rework here, whatever
  // became of the flight, until the snapshot shows it applied.
  for (const item of snapshot.work) {
    const refused = trialRefusalHeld(item.candidate, item.mergeLedger);
    if (!refused || item.reworkRequested) continue;
    const head = item.candidate!.sha.toLowerCase();
    if (writer.reworks.some(entry => entry.key === item.key && entry.head === head)) continue;
    writer.reworks = [...writer.reworks, { key: item.key, id: item.id, head, reason: refused.reason.slice(0, 2000), cause: refused.cause, refusedAt: at(), attempts: 0, lastError: null }].slice(-mergeWriterKeptReworks);
  }
  if (!writer.reworks.length) return false;
  const kept: PendingRework[] = [];
  for (const pending of writer.reworks) {
    const key = mergeWriterReworkKey(pending.key, pending.head);
    const item = snapshot.work.find(entry => entry.key === pending.key);
    const applied = !item || item.stage === 'done' || item.reworkRequested || item.candidate?.sha.toLowerCase() !== pending.head;
    const action = (actionState: 'done' | 'failed', detail: string) => performed.push(storeAction(state, key, { kind: 'judgement', work: pending.key, principal: null, state: actionState, detail: detail.slice(0, 1900), attempts: pending.attempts + 1, epoch: null, cycle: state.cycle, at: at() }));
    if (applied) { action('done', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds is applied: the snapshot shows the item ${!item || item.stage === 'done' ? 'done' : item.reworkRequested ? 'returned to a worker' : 'on a new head'}`); continue; }
    if (!effects.rework) { kept.push({ ...pending, attempts: pending.attempts + 1, lastError: 'this loop runs without the master identity' }); action('failed', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds waits: this loop runs without the master identity, so apply it with mainworks master rework ${pending.key} REASON`); continue; }
    // GY-4016: a merge conflict is judged again on main as it is now; a head that merges onto it cleanly is queued for its trial there, not returned.
    if (pending.cause === 'conflict') {
      // A write of this item still unconfirmed is replayed later this step; waiting on it here would never end, so the rework waits a cycle.
      if (hasUnconfirmed(writer, item.id)) { kept.push(pending); continue; }
      try {
        const tip = await reads.fetch(), merged = await reads.merge(pending.head, tip, item);
        if (!('conflict' in merged)) {
          // A fresh attempt keys the write, as every merge record is keyed (GY-1852), so it never reuses another refusal's key.
          await attemptRecorder(writer, reads.record, randomUUID(), at)(item, { kind: 'refused', head: pending.head, reason: `${reads.baseBranch} moved to ${tip.slice(0, 12)}, onto which head ${pending.head.slice(0, 12)} merges without conflict, so the head is queued again for its trial there`, cause: 'stale' });
          action('done', `${pending.key} head ${pending.head.slice(0, 12)} now merges cleanly onto ${reads.baseBranch} ${tip.slice(0, 12)}: it is trialled there instead of returned to a worker`);
          continue;
        }
      } catch (error) {
        kept.push({ ...pending, attempts: pending.attempts + 1, lastError: (error instanceof Error ? error.message : String(error)).slice(0, 2000) });
        continue;
      }
    }
    const rework = trialFailureRework(item, pending.head, pending.reason, pending.cause);
    try {
      await effects.rework(item, rework.reason, rework.input.binding);
      action('done', `Returned ${pending.key} to a worker on the merge writer's refusal of head ${pending.head}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      kept.push({ ...pending, attempts: pending.attempts + 1, lastError: message.slice(0, 2000) });
      action('failed', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds was not applied (attempt ${pending.attempts + 1}); it is applied again next cycle: ${message}`);
    }
  }
  writer.reworks = kept;
  return true;
}

// ---- The serve revert: one failing item comes back out (GY-2990) ----------------------------------

type ServeRevertCycle = Pick<Cycle, 'state' | 'effects' | 'now' | 'snapshot' | 'performed'>;

/** The loop's persisted serve-revert state, created on first use. */
const serveRevertState = (state: DaemonState) => state.mergeWriter.serveRevert ??= { lastVerified: null, reverts: [], held: null, retry: null, answered: null };

/** One revert the loop keeps: a pushed revert and the serve it answered (merge-writer-state.ts `serveRevert.reverts`). */
type RevertReceipt = NonNullable<MergeWriterState['serveRevert']>['reverts'][number];

/**
 * GY-4068: a revert the batch gate pushed whose `merge.serve-revert` record the control plane did
 * not take. It rides as an unrecorded receipt, which mergeWriterStep records again, each cycle,
 * until the item's ledger holds it. Without a loop state nothing keeps it.
 */
export function oweServeRevertRecord(state: DaemonState | undefined, owed: Omit<RevertReceipt, 'recorded'>): void {
  if (state) serveRevertState(state).reverts.push({ recorded: false, ...owed });
}

/**
 * Settles a serve-revert flight: the pushed revert is recorded owing its re-land
 * (`fileOwedRelands` files it this same cycle), a held revert is kept with its reason for master
 * status to name, and anything else — a trial that never settled or a push the base move
 * rejected — is tried again.
 */
async function settleServeRevertFlight(cycle: ServeRevertCycle, reads: MergeWriterReads, flight: { key: string; head: string; revert: RevertFlight }, settled: RevertSettled) {
  const { state, performed } = cycle;
  const revert = flight.revert, writer = state.mergeWriter, revertState = serveRevertState(state);
  const at = () => new Date(cycle.now()).toISOString();
  const action = (actionState: 'done' | 'failed', detail: string) => performed.push(storeAction(state, mergeWriterActionKey(flight.key, flight.head),
    { kind: 'merge', work: flight.key, principal: null, state: actionState, detail: detail.slice(0, 1900), attempts: (state.actions[mergeWriterActionKey(flight.key, flight.head)]?.attempts ?? 0) + 1, epoch: null, cycle: state.cycle, at: at() }));
  const short = (sha: string) => sha.slice(0, 12);
  if (!settled.ok && settled.retry) {
    // The attempt is owed, not due: the next one waits the base-failure hold unless the tip
    // moves (serveRevertAttempt), so back-to-back trials never starve the merge queue — and
    // with no flight in flight the queue's repair takes its turn next cycle.
    revertState.retry = { serve: revert.serve, culprit: flight.key, mergeSha: revert.mergeSha, baseTip: revert.baseTip, reason: settled.reason.slice(0, 2000), at: at() };
    action('failed', `The revert of ${flight.key}'s merge ${short(revert.mergeSha)} was not pushed: ${settled.reason}; it is tried again once the base tip moves or the hold elapses`);
    return;
  }
  const culprit = cycle.snapshot.work.find(item => item.key === flight.key);
  if (!culprit) throw new Error(`Missing revert culprit ${flight.key}`);
  await reads.record(culprit, { kind: 'serve-revert', serve: revert.serve, mergeSha: revert.mergeSha,
    outcome: settled.ok ? 'reverted' : 'refused', revertSha: settled.ok ? revert.revertSha : null,
    reason: settled.ok ? null : settled.reason.slice(0, 2000), reland: null,
    failingCase: revert.failingCase, failingStep: revert.failingStep, failingReason: revert.failingReason, at: at() });
  if (revertState.retry?.serve === revert.serve) revertState.retry = null;
  if (!settled.ok) {
    revertState.held = { recorded: true, serve: revert.serve, culprit: flight.key, reason: settled.reason.slice(0, 2000), at: at() };
    action('failed', `Held: ${settled.reason}`);
    return;
  }
  const reverts = [...revertState.reverts.filter(entry => entry.mergeSha !== revert.mergeSha), { recorded: true, serve: revert.serve, culprit: flight.key, mergeSha: revert.mergeSha, revertSha: revert.revertSha, reland: null,
    failingCase: revert.failingCase, failingStep: revert.failingStep, failingReason: revert.failingReason, at: at() }];
  revertState.reverts = reverts;
  if (revertState.held?.serve === revert.serve) revertState.held = null;
  writer.lastMergeAt = at();
  action('done', `Reverted ${flight.key}'s merge ${short(revert.mergeSha)} from ${reads.baseBranch} as ${short(revert.revertSha)} after served ${short(revert.serve)} failed the required case ${revert.failingCase}`);
}

/**
 * A serve revert the persisted in-flight entry names but no flight in this process runs: the loop
 * restarted beside it. The base holding the revert commit settles it as pushed, so its re-land is
 * still owed and it never reverts again; otherwise nothing landed and the attempt starts afresh. An
 * unreachable base keeps the entry, and nothing new starts until it reads. Answers whether the
 * state changed.
 */
async function reconcileServeRevert(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const writer = cycle.state.mergeWriter, inFlight = writer.inFlight;
  if (!inFlight?.revert || flying(cycle.state)) return false;
  let pushed: boolean;
  try { await reads.fetch(); pushed = await reads.holds(inFlight.revert.revertSha); } catch { return false; }
  if (pushed) await settleServeRevertFlight(cycle, reads, { key: inFlight.key, head: inFlight.head, revert: inFlight.revert }, { ok: true });
  writer.inFlight = null;
  return true;
}

/**
 * Files every re-land a pushed revert still owes, from the failing case its record carries — so
 * a filing that failed is retried whatever is served afterwards. An item already titled `Re-land
 * GY-N` is adopted, and the filing's idempotency key names the reverted merge, so a reply lost
 * before the snapshot shows the item still files one. Answers whether the state changed.
 */
async function fileOwedRelands(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const { state, snapshot, performed } = cycle;
  let changed = false;
  for (const done of state.mergeWriter.serveRevert?.reverts ?? []) {
    if (done.reland) continue;
    const culprit = snapshot.work.find(entry => entry.key === done.culprit);
    if (!culprit) continue;
    const key = `serve-revert:${done.serve}`, attempts = (state.actions[key]?.attempts ?? 0) + 1, at = new Date(cycle.now()).toISOString();
    try {
      const expected = relandTitle(culprit);
      const adopted = snapshot.work.find(entry => entry.title === expected || entry.title.startsWith(`${expected}:`));
      const reland = adopted?.key ?? (await reads.createWork?.(relandItemFor(culprit, { ...done, baseBranch: reads.baseBranch }), `serve-reland:${done.mergeSha}`))?.key;
      if (!reland) continue;
      await reads.record(culprit, { kind: 'serve-revert', serve: done.serve, mergeSha: done.mergeSha,
        outcome: 'reverted', revertSha: done.revertSha, reason: null, reland,
        failingCase: done.failingCase, failingStep: done.failingStep, failingReason: done.failingReason, at: done.at });
      done.reland = reland;
      performed.push(storeAction(state, key, { kind: 'merge', work: done.culprit, principal: null, state: 'done',
        detail: `Filed ${reland} for the revert of ${done.culprit}'s merge ${done.mergeSha.slice(0, 12)}`.slice(0, 1900), attempts, epoch: null, cycle: state.cycle, at }));
    } catch (error) {
      performed.push(storeAction(state, key, { kind: 'merge', work: done.culprit, principal: null, state: 'failed',
        detail: `Filing the re-land for the revert of ${done.culprit}'s merge failed and is retried: ${message(error)}`.slice(0, 1900), attempts, epoch: null, cycle: state.cycle, at }));
    }
    changed = true;
  }
  return changed;
}

/**
 * One serve-revert attempt (GY-2990): the serve record's verdict moves the baseline forward
 * while it passes, and when the served commit fails a required case past that baseline, the
 * landings between them (merge commits and fast-forwarded heads) name the culprit — the item whose own `e2e:` proof names the failing
 * case, else the newest when every landing names its item — whose revert commit is trialled and pushed beside the cycle. One
 * serve reverts once; a held revert waits; without the git or serve-record ports nothing reads.
 * Answers whether the state changed.
 */
async function serveRevertAttempt(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const { state, snapshot, performed } = cycle;
  if (!reads.git || !reads.serveRecord || state.mergeWriter.inFlight?.revert) return false;
  const git = reads.git, writer = state.mergeWriter, revertState = serveRevertState(state);
  const at = () => new Date(cycle.now()).toISOString();
  let record: Awaited<ReturnType<NonNullable<MergeWriterReads['serveRecord']>>>;
  try { record = await reads.serveRecord(); } catch { return false; }
  if (!record?.commit || !fullServeSha(record.commit)) return false;
  const serve = record.commit.toLowerCase(), check = record.check;
  if (check?.verified) {
    // The served commit passed its required cases: the new baseline a later failure measures from.
    // A healthy main leaves no held revert standing.
    if (revertState.lastVerified === serve && !revertState.held) return false;
    revertState.lastVerified = serve;
    revertState.held = null;
    return true;
  }
  if (!check || check.verified || !check.case || !revertState.lastVerified || serve === revertState.lastVerified) return false;
  const failing = { serve, failingCase: check.case.slice(0, 500), failingStep: check.step?.slice(0, 2000) ?? null, failingReason: check.reason?.slice(0, 2000) ?? null };
  // One serve reverts once.
  if (revertState.reverts.some(entry => entry.serve === serve)) return false;
  if (snapshot.work.some(item => item.mergeLedger?.serveReverts?.some(entry => entry.serve === serve && entry.outcome === 'refused'))) return false;
  if (revertState.held?.serve === serve) return false;
  if (flying(state)) { revertWaiting.add(state); return false; }
  // GY-3122: below the disk floor no new trial starts — the revert flight's trial is the loop's
  // most disk-heavy one — and an owed retrial keeps its place until room returns. GY-3348: a
  // saturated CPU holds it just the same.
  if (state.diskHeadroom || cpuPressureHeld(state) || reads.drain?.()) return false;
  // A serve the guard already answered reads nothing until the serve or the baseline moves.
  if (revertState.answered?.serve === serve && revertState.answered.lastVerified === revertState.lastVerified) return false;
  // An owed retrial waits the base-failure hold like a base-held head (executor.ts GY-1834)
  // unless the tip moved: while it waits no flight is in flight, so the merge queue — whose
  // base-failure repair would let the revert pass — takes its turn.
  let fetched: string | null = null;
  const owed = revertState.retry?.serve === serve ? revertState.retry : null;
  if (owed) {
    try { fetched = (await reads.fetch()).toLowerCase(); } catch { return false; }
    if (fetched === owed.baseTip && cycle.now() - Date.parse(owed.at) < baseFailureHoldMs) return false;
    revertState.retry = null;
  }
  let baseTip: string;
  try { baseTip = fetched ?? (await reads.fetch()).toLowerCase(); } catch { return false; }
  let onStep: ((step: string) => void) | undefined;
  const timed = timedMergePorts(reads, writer, () => cycle.effects.persist(state));
  try {
    const result = await runServeRevert({
      git,
      trial: (sha, files, item) => timed.trial(sha, files, item, baseTip, onStep, undefined, [{ key: item.key, head: sha }], Math.max(1, busyTrialSlots(state))),
      push: timed.push,
      // The persisted pushed-revert record owns filing and its retries (fileOwedRelands).
      file: async () => null,
    }, {
      ...failing, lastVerified: revertState.lastVerified, baseTip, baseBranch: reads.baseBranch,
      work: snapshot.work, alreadyReverted: revertState.reverts.map(entry => entry.mergeSha),
      schedule: async ({ culprit, mergeSha, revertSha }, run) => {
        const key = culprit.key, id = culprit.id, startedAt = at();
        const context: RevertFlight = { ...failing, mergeSha, revertSha, baseTip };
        const entry: Flight = { key, id, head: revertSha, startedAt, settled: null, revert: context };
        // Publish the flight only after persisting its revert, so restart recovery can
        // recognize a push even when the process dies before it records the result.
        writer.inFlight = { key, id, head: revertSha, startedAt, attempt: randomUUID(), step: 'revert trial', stepStartedAt: startedAt, revert: context };
        try { await cycle.effects.persist(state); } catch (error) { writer.inFlight = null; throw error; }
        flightsOf(state).add(entry);
        onStep = step => {
          if (writer.inFlight?.head !== revertSha) return;
          // GY-3599: the same step sent again carries only its output so far; it keeps its start.
          if (step !== writer.inFlight.step) writer.inFlight = { ...writer.inFlight, step, stepStartedAt: at() };
          void cycle.effects.persist(state).catch(() => {});
        };
        void run().then(decided => {
          if (decided.outcome === 'reverted') entry.settled = { revert: { ok: true } };
          else if (decided.outcome === 'held' || decided.outcome === 'retry')
            entry.settled = { revert: { ok: false, reason: decided.reason, retry: decided.outcome === 'retry' } };
        }).catch(error => { entry.settled = { error }; });
      },
    });
    if (result.outcome === 'already-reverted') {
      revertState.answered = { serve, lastVerified: revertState.lastVerified };
      return true;
    }
    if (result.outcome === 'held') {
      await reads.record(result.culprit, { kind: 'serve-revert', ...failing, mergeSha: result.mergeSha,
        outcome: 'refused', revertSha: null, reason: result.reason.slice(0, 2000), reland: null, at: at() });
      revertState.held = { recorded: true, serve, culprit: result.culprit.key, reason: result.reason.slice(0, 2000), at: at() };
      performed.push(storeAction(state, mergeWriterActionKey(result.culprit.key, result.mergeSha), { kind: 'merge', work: result.culprit.key, principal: null, state: 'failed',
        detail: `Held: ${result.reason}`.slice(0, 1900), attempts: 1, epoch: null, cycle: state.cycle, at: at() }));
      return true;
    }
    return result.outcome === 'scheduled';
  } catch { return false; }
}

/** A full 40-hex sha, the only serve record this step acts on. */
const fullServeSha = (sha: string) => /^[0-9a-f]{40}$/i.test(sha);

/** GY-3564: every detached trial run a flight awaits, by directory, with how to settle it from its files when its completion is lost. */
const awaitedRuns = new WeakMap<DaemonState, Map<string, (finished: { run: MergeTrialRun } | { error: Error }) => void>>();
function awaitRun(state: DaemonState, handle: TrialRunHandle, ...watch: Parameters<TrialRunHandle['trial']>): Promise<MergeTrialRun> {
  let runs = awaitedRuns.get(state);
  if (!runs) awaitedRuns.set(state, runs = new Map());
  let collect!: (finished: { run: MergeTrialRun } | { error: Error }) => void;
  const collected = new Promise<MergeTrialRun>((resolve, reject) => { collect = finished => { handle.detach(); if ('run' in finished) resolve(finished.run); else reject(finished.error); }; });
  runs.set(handle.directory, collect);
  return Promise.race([handle.trial(...watch), collected]).finally(() => runs.delete(handle.directory));
}

/**
 * GY-3159: the merge flights' trial port. A trial whose reads launch detached runs launches one and
 * persists its directory on the head's in-flight entry — before its verdict can land — so the
 * restart onto a newly served release leaves the run alive for the next loop to adopt; a trial a
 * restart left (`adopted`) answers its own run on its original intent in place of a launch.
 * A moved base tip is handled by the normal landing after the trial finishes. Reads without a launcher (a
 * test's substituted trial) trial in this process as before.
 */
function mergeFlightTrials(reads: MergeWriterReads, state: DaemonState, persist: () => Promise<void>, adopted?: Map<string, TrialRunHandle>, log?: (line: string) => void): MergePorts {
  const launch = reads.launchTrialRun;
  const onLog = log ? (line: string) => log(`[mainworks-master] ${line}`) : undefined;
  return { ...reads, adoptedTrial: key => adopted?.has(key) ?? false, trial: (mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal, timeoutMs) => heavyTrial(item.key, onStep, signal, async trialHost => {
    share = Math.max(1, flightSlots(state) + batchGateBusySlots(state));
    // GY-3921: the deadline follows the configured trials at once, never what else happens to run at launch.
    timeoutMs ??= trialShareAllowance(reads.parallel).timeoutMs;
    const handle = adopted?.get(item.key);
    if (handle) {
      if (handle.mergeSha === mergeSha) return awaitRun(state, handle, onStep, onTiming, signal, onLog);
      handle.cancel(`the base tip moved under ${item.key}'s landing, so the adopted trial of ${handle.mergeSha.slice(0, 12)} no longer names its merge commit`);
    }
    if (!launch) return reads.trial(mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal, timeoutMs);
    await reads.ensureTrialImage?.();
    const selectorApproved = 'observation' in item && (!!exactApproval(item as Work) || !!carriedApproval(item as Work));
    const launched = launch({ key: item.key, head: heads?.[0]?.head ?? mergeSha, mergeSha,
      baseTip: baseTip?.toLowerCase() ?? null, changedFiles: [...files], proofs: criterionProofs(item), e2eProofs: e2eProofsOf(item), checkProofs: checkProofsOf(item),
      reproduce: item.type !== 'chore', cores: null, ...(selectorApproved ? { selectorApproved: true } : {}), ...(trialHost ? { trialHost } : {}), ...trialShareAllowance(share, timeoutMs, reads.cores), ...(share === 1 && reads.cores ? { cores: reads.cores } : {}) });
    // The run's directory is persisted on the in-flight entry before its verdict can land, so a restart after it adopts the run.
    const entry = state.mergeWriter.inFlights?.find(candidate => candidate.key === item.key);
    if (entry) { entry.host = trialHost ? machineName(trialHost) : 'this machine'; entry.run = { directory: launched.directory, mergeSha }; await persist().catch(() => {}); }
    return awaitRun(state, launched, onStep, onTiming, signal, onLog);
  }) };
}

/**
 * GY-3120/GY-3159: starts one merge flight beside the cycle for `heads`, in queue order: the
 * persisted in-flight entries first — each carrying its detached trial run's directory (GY-3159),
 * so a restart before the flight settles adopts the run again — then the merge itself, each head
 * trialled alone on the current tip. `adopted` names the trial runs a restart left running, each
 * answered in place of a fresh launch.
 */
async function startMergeFlight(cycle: Pick<Cycle, 'state' | 'effects' | 'now'> & Partial<Pick<Cycle, 'log'>>, reads: MergeWriterReads, heads: readonly Work[], options: { adopted?: Map<string, TrialRunHandle> } = {}) {
  const { state, effects, now } = cycle;
  const writer = state.mergeWriter;
  const live = flightsOf(state);
  const running = new Set([...live].flatMap(flight => flight.keys ?? [flight.key]));
  const runningHeads = new Set([...live].map(flight => flight.head).concat((writer.inFlights ?? []).filter(position => running.has(position.key)).map(position => position.head)));
  // GY-3986: refuse any head that already has a live flight or an open intent in this loop.
  heads = heads.filter(work => !running.has(work.key) && !runningHeads.has(work.candidate!.sha.toLowerCase())
    && (options.adopted?.has(work.key) || (work.mergeLedger?.state !== 'intent' && !(writer.unconfirmed ?? []).some(entry => entry.key === work.key && entry.event.kind === 'intent'))));
  if (!heads.length) return;
  const at = () => new Date(now()).toISOString();
  const first = heads[0]!;
  const carried = new Map((writer.inFlights ?? []).filter(entry => options.adopted?.has(entry.key)).map(entry => [entry.key, entry]));
  const previous = carried.get(first.key);
  // GY-1852: the attempt id is on the persisted state before the attempt's first write; the flight is published only once it is, so a failed persist leaves nothing new in flight and a later cycle starts afresh.
  const attempt = previous?.attempt ?? (previous ? writer.inFlight?.attempt : undefined) ?? randomUUID();
  const entry: Flight = { key: first.key, id: first.id, head: first.candidate!.sha.toLowerCase(), startedAt: previous?.startedAt ?? at(), settled: null, trials: new Set(), keys: heads.map(work => work.key), attempt, slots: mergeBatches(heads).length };
  // Every head in flight, in queue order, its detached trial run with it (GY-3159): the flights already
  // running keep their entries (GY-3182), and this flight's heads join them. GY-2963: each head's first
  // step is its wait — the fetch, the trial merge and the intent record before the trial's checkout
  // begins — so even a slow start is named from the first instant.
  const before = { inFlight: writer.inFlight, inFlights: writer.inFlights };
  writer.inFlights = [...(writer.inFlights ?? []).filter(position => running.has(position.key) || (options.adopted && !heads.some(work => work.key === position.key))),
    ...heads.map(work => { const head = work.candidate!.sha.toLowerCase(); return carried.get(work.key) ?? { key: work.key, id: work.id, head, attempt, startedAt: entry.startedAt, step: 'queue wait', stepStartedAt: entry.startedAt }; })];
  live.add(entry);
  nameFlight(state);
  try { await effects.persist(state); } catch (error) {
    live.delete(entry); writer.inFlight = before.inFlight;
    if (before.inFlights) writer.inFlights = before.inFlights; else delete writer.inFlights;
    throw error;
  }
  // Write receipts belong to this watcher; the trial's attempt identity survives adoption.
  const recorder = attemptRecorder(writer, reads.record, previous ? randomUUID() : attempt, at);
  // Each step a trial reports is where its head is: on the in-flight entries master status reads, persisted at once, and on the item's ledger the pipeline and Work page read.
  // GY-3599: the same step sent again as each test shard ends carries what the trial printed so far and its counts so far, under the step's own start, so the Task page shows a running trial.
  const onStep = (index: number, step: string, report?: TrialStepReport) => {
    // By key, not index: a stale entry may have been dropped from the list (GY-3148).
    const reporting = heads[index]!, place = writer.inFlights?.findIndex(candidate => candidate.key === reporting.key) ?? -1, position = writer.inFlights?.[place];
    if (!live.has(entry) || !position) return;
    // The same step sent again keeps its start; a new step takes now's, and is written even when the clock has not moved since.
    const startedAt = step === position.step && position.stepStartedAt ? position.stepStartedAt : at();
    if (step !== position.step || startedAt !== position.stepStartedAt) {
      writer.inFlights![place] = { ...position, step, stepStartedAt: startedAt };
      if (place === 0) nameFlight(state);
      void effects.persist(state).catch(() => {});
    }
    void recorder(reporting, { kind: 'trial-step', head: position.head, step, at: startedAt, ...(report?.output ? { output: report.output.slice(-4000) } : {}), ...(report?.tests ? { tests: report.tests } : {}) }).catch(() => {});
  };
  // Trials running at once divide the host's cores among every slot, not only this flight's heads (GY-3182).
  void mergeHeads(timedMergePorts({ ...cancellableTrials(mergeFlightTrials(reads, state, () => effects.persist(state), options.adopted, cycle.log), entry.trials!), record: recorder }, writer, () => effects.persist(state)), heads, onStep)
    .then(results => { entry.settled = { results }; }, error => { entry.settled = { error }; });
}

/**
 * GY-3159: the trials a restart left running are adopted before any open intent is settled as
 * refused. Each in-flight entry whose trial run the reads can still watch — alive, or its verdict
 * recorded — becomes a flight again, its adopted trial answering in place of a fresh launch, so
 * the trial reaches its own verdict (merged, or refused for its own failure) and the restart never
 * settles it as refused. An entry whose run is gone falls through to the reconcile, which refuses
 * the intent unpushed and queues the head afresh. Answers whether a flight started.
 */
async function adoptRestartedTrials(cycle: Pick<Cycle, 'state' | 'effects' | 'now' | 'snapshot' | 'performed'>, reads: MergeWriterReads, ledger: Readonly<Record<string, MergeLedgerState>>, held?: (key: string) => boolean): Promise<boolean> {
  const { state, snapshot, performed, now } = cycle;
  const writer = state.mergeWriter;
  const adopt = reads.adoptTrialRun;
  if (!adopt || flying(state) || writer.inFlight?.revert) return false;
  const adopted: { work: Work; handle: TrialRunHandle }[] = [];
  for (const entry of writer.inFlights ?? (writer.inFlight ? [writer.inFlight] : [])) {
    if (held?.(entry.key)) continue;
    // Only an intent still open for this exact head and merge commit names a trial whose verdict has not landed.
    const ledgerState = ledger[entry.key];
    if (!entry.run || !ledgerState || ledgerState.state !== 'intent' || ledgerState.head?.toLowerCase() !== entry.head || ledgerState.mergeSha !== entry.run.mergeSha) continue;
    if (carriedHeadStale(snapshot.work, entry.key, entry.head)) continue;
    const handle = await adopt({ key: entry.key, head: entry.head, mergeSha: entry.run.mergeSha, directory: entry.run.directory });
    if (handle) adopted.push({ work: snapshot.work.find(work => work.key === entry.key)!, handle });
  }
  if (!adopted.length) return false;
  performed.push(storeAction(state, `merge-writer-trial-adoption`, { kind: 'merge', work: null, principal: null, state: 'done', attempts: 1, epoch: null, cycle: state.cycle, at: new Date(now()).toISOString(),
    detail: `Adopted the merge trial(s) of ${adopted.map(({ work }) => work.key).join(', ')} the last loop left running: each keeps its own verdict — merged, or refused for its own failure — and never settles as refused merely because the loop restarted` }));
  for (const { work, handle } of adopted) {
    await startMergeFlight(cycle, reads, [work], { adopted: new Map([[work.key, handle]]) });
  }
  return true;
}

/**
 * GY-4070: once a minute, the remaining limit is read again from GitHub's response headers, so status
 * shows what the token still allows whoever shares it. GitHub is asked at most once a minute whether
 * or not it answers, so a missing login or an outage costs one attempt a minute, never one a cycle; a
 * GitHub that does not answer keeps the last reading.
 */
async function refreshGithubRateLimit(cycle: Pick<Cycle, 'state' | 'now'>, reads: Pick<MergeWriterReads, 'githubRateLimit'>) {
  const calls = cycle.state.github, now = cycle.now();
  if (!reads.githubRateLimit || (calls.limitAskedAt && Date.parse(calls.limitAskedAt) + 60_000 > now)) return;
  calls.limitAskedAt = new Date(now).toISOString();
  const reading = await reads.githubRateLimit().catch(() => null);
  if (reading) calls.rateLimit = reading;
}

/**
 * Cycle step 6b' (right after the merge step). Without `effects.mergeWriter` it does nothing. Each cycle: the merge that settled since the last one is recorded
 * (delivered, refused, re-queued or failed), and every rework a trial failure grounds is requested
 * until the server confirms it (AC-3); then, with nothing in flight, every intent a crash left open is reconciled
 * against the base (AC-5) before anything new; then the queue is read from the snapshot and its
 * first `parallel` heads are merged beside the cycle, each trialled alone on the current tip and landed as soon as it passes (GY-3120). A timed-out head keeps
 * its queue place (GY-3353), and one that times out repeatedly while other heads pass or wait is refused to rework (GY-2079).
 */
export async function mergeWriterStep(cycle: Cycle) {
  const { state, effects, now, snapshot, performed } = cycle;
  if (!effects.mergeWriter) return;
  const reads = sharedTurns(state, effects.mergeWriter);
  noteGithubCycle(state.github);
  await refreshGithubRateLimit(cycle, reads);
  // GY-1902: item previews start, settle and end beside the cycle under any merger; a failure here never holds a merge.
  if (reads.itemPreviews) {
    let live = itemPreviews.get(state);
    if (!live) itemPreviews.set(state, live = new Map());
    try { await itemPreviewStep(live, snapshot.work, reads.itemPreviews); } catch (error) { console.error(`The item preview step failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const writer = state.mergeWriter;
  // Ledger outcomes survive a cursor archive; legacy cursor receipts migrate before becoming a cache.
  const revertCache = serveRevertState(state);
  // Upgrade cursor-only receipts before any cache can be discarded. A failed write leaves
  // the original receipt (including an owed re-land) available for the next process.
  for (const done of revertCache.reverts.filter(entry => !entry.recorded)) {
    const culprit = snapshot.work.find(item => item.key === done.culprit);
    if (!culprit) continue;
    const recorded = culprit.mergeLedger?.serveReverts?.find(entry => entry.serve === done.serve && entry.mergeSha === done.mergeSha && entry.outcome === 'reverted');
    if (!recorded || (done.reland && !recorded.reland)) {
      await reads.record(culprit, { kind: 'serve-revert', serve: done.serve, mergeSha: done.mergeSha,
        revertSha: done.revertSha, reland: done.reland, at: done.at, outcome: 'reverted', reason: null,
        failingCase: done.failingCase, failingStep: done.failingStep, failingReason: done.failingReason });
    }
    done.recorded = true;
  }
  const held = revertCache.held;
  if (held && !held.recorded) {
    const culprit = snapshot.work.find(item => item.key === held.culprit);
    const mergeSha = culprit?.delivery?.mergeSha ?? culprit?.mergeLedger?.mergeSha;
    if (culprit && mergeSha) {
      if (!culprit.mergeLedger?.serveReverts?.some(entry => entry.serve === held.serve && entry.outcome === 'refused')) {
        await reads.record(culprit, { kind: 'serve-revert', serve: held.serve, mergeSha, at: held.at,
          outcome: 'refused', reason: held.reason, revertSha: null, reland: null,
          failingCase: '', failingStep: null, failingReason: null });
      }
      held.recorded = true;
    }
  }
  const cachedReverts = new Map(revertCache.reverts.map(entry => [entry.mergeSha, entry]));
  for (const item of snapshot.work) for (const entry of item.mergeLedger?.serveReverts ?? []) {
    if (entry.outcome === 'reverted' && entry.revertSha) {
      const existing = cachedReverts.get(entry.mergeSha);
      if (!existing) revertCache.reverts.push({ recorded: true, serve: entry.serve, mergeSha: entry.mergeSha, revertSha: entry.revertSha, culprit: item.key, reland: entry.reland, failingCase: entry.failingCase, failingStep: entry.failingStep, failingReason: entry.failingReason, at: entry.at });
      else if (entry.reland) existing.reland = entry.reland;
    } else if (entry.outcome === 'refused') {
      revertCache.held = { recorded: true, serve: entry.serve, culprit: item.key, reason: entry.reason ?? '', at: entry.at };
    }
  }
  writer.refusals = snapshot.work.flatMap(item => item.mergeLedger?.state === 'refused' && item.mergeLedger.head && item.mergeLedger.refusal
    ? [{ key: item.key, head: item.mergeLedger.head, reason: item.mergeLedger.refusal.reason, ...(item.mergeLedger.refusal.cause ? { cause: item.mergeLedger.refusal.cause } : {}), at: item.updatedAt }] : []).slice(-mergeWriterKeptRefusals);
  writer.timeouts ??= []; // GY-2079: the timeouts counted toward the refusal bound, read plainly below and persisted with the rest.
  const at = () => new Date(now()).toISOString();
  let changed = false;
  // GY-2053: the summary names its own motion bound — the worst case for one flight — so the owed-decision readers hold a held head through the whole live flight.
  const motionBoundMs = mergeWriterFlightBoundMs(cycle.config?.run ?? {});
  if (writer.motionBoundMs !== motionBoundMs) { writer.motionBoundMs = motionBoundMs; changed = true; }
  const live = flightsOf(state);
  // GY-3099: a running trial carrying a head that was refused or replaced is cancelled now.
  for (const flight of live) if (!flight.settled) for (const running of flight.trials ?? []) {
    const stale = running.heads.map(({ key, head }) => carriedHeadStale(snapshot.work, key, head)).find(Boolean);
    if (stale && !running.controller.signal.aborted) running.controller.abort(new TrialCancelledError(stale));
  }
  // GY-3564: a trial whose run has finished settles from its files, even when its completion never reached the flight.
  for (const [directory, collect] of awaitedRuns.get(state) ?? []) {
    const finished = await finishedTrialRun(directory);
    if (finished) collect(finished);
  }
  // GY-3182: each flight settles on its own, while the others run on.
  const settled = [...live].filter(flight => flight.settled);
  // GY-3205: the heads whose flight recorded its own last word (kept, refused, merged) after this cycle's snapshot was read: the reconcile below must not settle the intent the snapshot still shows open.
  const settledNow = new Set<string>();
  for (const flight of settled) {
    changed = true;
    const settledAs = flight.settled!;
    if (flight.revert) {
      // GY-2990: a serve-revert flight settles its pushed revert, holds
      // it, or owes its retrial. A trial that threw settles as an owed retrial too — never as a
      // merge of the culprit's key under the revert sha, which would dirty the culprit's records.
      const revert: RevertSettled = 'revert' in settledAs ? settledAs.revert
        : { ok: false, reason: `the revert trial failed before it was recorded: ${message('error' in settledAs ? settledAs.error : 'no verdict')}`, retry: true };
      await settleServeRevertFlight(cycle, reads, { key: flight.key, head: flight.head, revert: flight.revert }, revert);
    } else {
      // Each head of the flight (GY-3120) settles as a merge of its own.
      const results: HeadResult[] = 'error' in settledAs ? [{ work: { key: flight.key, id: flight.id } as Work, error: settledAs.error }] : (settledAs as { results: HeadResult[] }).results;
      for (const result of results) {
        const { key: itemKey, id } = result.work, head = result.work.candidate?.sha.toLowerCase() ?? flight.head;
        const key = mergeWriterActionKey(itemKey, head), attempts = (state.actions[key]?.attempts ?? 0) + 1;
        const action = (actionState: 'done' | 'failed', detail: string) => performed.push(storeAction(state, key, { kind: 'merge', work: itemKey, principal: null, state: actionState, detail: detail.slice(0, 1900), attempts, epoch: null, cycle: state.cycle, at: at() }));
        if ('error' in result) {
          const error = result.error;
          if (error instanceof TrialTimeoutError) {
            // GY-2079: a timeout measures the host, not the merge: the head stays queued in its place, and
            // repeated timeouts where another head's trial passed are a ground, not noise.
            const counted = countTrialTimeout(writer, { key: itemKey, id, head }, at(), timeoutFiles(error), writer.queue.some(entry => entry.key !== itemKey));
            action('failed', counted.reason ? `Merge of ${itemKey} head ${head} timed out its trial ${counted.count} times while other heads passed or waited (${error.message}); the head is refused once this cycle has settled the intent its trial left open, and returns to a worker`
              : `Merge of ${itemKey} head ${head} timed out in its trial (${error.message}); a timeout measures the host, not the merge, so the head stays queued in its place and is tried again`);
          } else if (trialImageMissingFault(error)) {
            // GY-3328: the host lacks the trial image and could not provision it: no verdict on the head, one attention line until a trial runs again.
            action('failed', `Merge of ${itemKey} head ${head} stopped on a trial-host fault (${message(error)}); the head is not refused to rework and stays queued`);
            storeAction(state, trialImageKey, { kind: 'attention', work: null, principal: null, state: 'failed', detail: trialImageMissingFault(error)!.slice(0, 1900), attempts: (state.actions[trialImageKey]?.attempts ?? 0) + 1, epoch: null, cycle: state.cycle, at: at() });
          } else if (trialHeatFault(error)) {
            // GY-3535: heat slowed the trial, not the head: queued again with no rework; the third heat failure (the control plane then holds the head) raises one attention line.
            const heatKey = `trial-heat:${itemKey}:${head}`, heated = (state.actions[heatKey]?.attempts ?? 0) + 1;
            action('failed', `Merge of ${itemKey} head ${head}: trial slowed by heat, retried; no rework (${message(error)})`);
            performed.push(storeAction(state, heatKey, heated < 3 ? { kind: 'merge', work: itemKey, principal: null, state: 'done', detail: `${itemKey}: trial slowed by heat, retried`, attempts: heated, epoch: null, cycle: state.cycle, at: at() }
              : { kind: 'attention', work: itemKey, principal: null, state: 'failed', detail: `${itemKey}: three merge trials failed while the CPU was too hot; cool the host, then unblock ${itemKey}.`, attempts: heated, epoch: null, cycle: state.cycle, at: at() }));
          } else if (trialOverloadFault(error)) {
            action('failed', `Merge of ${itemKey} head ${head} stopped on ${message(error)}; no rework; the same head retries until three overloaded trials raise a blocker to the master`);
            const attentionKey = `trial-overload:${itemKey}:${head}`;
            if (!state.actions[attentionKey]) performed.push(storeAction(state, attentionKey, { kind: 'attention', work: itemKey, principal: null,
              state: 'failed', detail: `${itemKey}: ${message(error)}; the same head is queued again. After three overloaded trials the master must resolve the host.`,
              attempts: 1, epoch: null, cycle: state.cycle, at: at() }));
          } else if (trialRepositoryImageFault(error)) {
            // GY-3275: the repository's own trial image could not be built: no verdict on the head, reported upstream like a fetch fault (GY-3249).
            action('failed', `Merge of ${itemKey} head ${head} stopped on a trial-host fault (${message(error)}); the head is not refused to rework and stays queued`);
            await reportTrialImageFault(cycle);
          } else if (trialNetworkPoolFault(error) !== null) {
            // GY-3316: Docker refused the trial's network for spent address pools: no verdict on the head, reported once.
            action('failed', `Merge of ${itemKey} head ${head} stopped on a trial-host fault (${message(error)}); the head is not refused to rework and stays queued`);
            await reportTrialNetworkFault(cycle, trialNetworkPoolFault(error)!);
          } else if (trialSandboxFault(error)) {
            // GY-3339: AppArmor denied the trial's nested sandbox: no verdict on the head, reported upstream once per repository.
            action('failed', `Merge of ${itemKey} head ${head} stopped on a trial-host fault (${message(error)}); the head is not refused to rework and stays queued`);
            await reportTrialSandboxFault(cycle);
          } else if (message(error).startsWith(trialHostFaultPrefix)) {
            // GY-3249: the trial host could not reach a host the build needs, or (GY-3332) its container gave up waiting on the
            // host's load: no verdict on the head; a fetch fault is reported upstream once per host.
            action('failed', `Merge of ${itemKey} head ${head} stopped on a trial-host fault (${message(error)}); the head is not refused to rework and stays queued`);
            const host = trialHostFaultHost(error);
            if (host) await reportTrialHostFault(cycle, host);
          } else if (error instanceof TrialCancelledError) action('failed', `Merge of ${itemKey} head ${head} stopped: its trial was cancelled because ${error.reason}; the head is not refused to rework and, while it is still queued, is trialled again on the current base`);
          else action('failed', keyReusedRefusal(error) ? `Merge of ${itemKey} head ${head} was refused a record key reused with different input; that key is never sent again: the item's merge ledger is adopted and the head is tried again under a new attempt id`
            : `Merge of ${itemKey} head ${head} failed before it was recorded, so the head stays queued and is tried again: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        const { outcome } = result;
        settledNow.add(itemKey);
        if (state.actions[trialImageKey]?.state === 'failed') delete state.actions[trialImageKey];
        if (outcome.outcome === 'merged' || outcome.outcome === 'reconciled') {
          writer.lastMergeAt = at();
          if (outcome.outcome === 'merged' && outcome.untrialled) writer.untrialledLandings = (writer.untrialledLandings ?? 0) + 1;
          // GY-2079: this head's trial passed — the timed-out heads' evidence that the host completes trials.
          for (const counted of writer.timeouts) if (counted.key !== itemKey) counted.othersPassed = true;
          action('done', outcome.outcome === 'merged' ? `Merged ${itemKey} head ${head} as ${outcome.mergeSha} onto ${outcome.baseTip} with ${outcome.pushes} push(es); ${reads.baseBranch} observed at ${outcome.observedTip} and the item delivered`
            : `Reconciled ${itemKey} head ${head}: ${reads.baseBranch} already held ${outcome.mergeSha} (observed at ${outcome.observedTip}), so it was delivered without a second push`);
        } else {
          writer.refusals = [...writer.refusals.filter(entry => entry.key !== itemKey || entry.head !== head), { key: itemKey, head, reason: outcome.reason.slice(0, 2000), cause: outcome.cause, at: at() }].slice(-mergeWriterKeptRefusals);
          // GY-3164: a settle whose marker keeps the passing trial for the head's review is a head
          // waiting for approval, not one held in the queue: its result lands once the same head is approved.
          action('failed', outcome.outcome === 'requeued' && outcome.cause === 'ahead-of-review'
            ? `Merge of ${itemKey} head ${head} settled ahead of review: ${outcome.reason}; the trial's result is kept and the head lands once the same head is approved`
            : outcome.outcome === 'requeued' ? `Merge of ${itemKey} head ${head} refused: ${outcome.reason} (${outcome.pushes} leased pushes rejected); the head stays queued`
            : `Merge of ${itemKey} head ${head} refused: ${outcome.reason}; the refusal is recorded on the ledger and the rework it grounds is requested`);
          // The trial failed the head (AC-3): the rework is owed until the server confirms it, and asked for below.
          if (outcome.outcome === 'refused' && !writer.reworks.some(entry => entry.key === itemKey && entry.head === head)) {
            writer.reworks = [...writer.reworks, { key: itemKey, id, head, reason: outcome.reason.slice(0, 2000), cause: outcome.cause, refusedAt: at(), attempts: 0, lastError: null }].slice(-mergeWriterKeptReworks);
          }
        }
      }
    }
  }
  if (settled.length) {
    for (const flight of settled) live.delete(flight);
    const done = new Set(settled.flatMap(flight => flight.revert ? [] : flight.keys ?? [flight.key]));
    if (writer.inFlights) writer.inFlights = writer.inFlights.filter(position => !done.has(position.key));
    nameFlight(state);
  }
  // GY-3148: an in-flight entry whose item got a new head or no longer awaits a merge names a trial
  // that will never report again: a restart left it behind, or its trial was cancelled above while
  // the flight's other heads run on. It is dropped here instead of aging into a stall — and its
  // detached trial run (GY-3159), whose verdict nobody will read, is stopped. An entry whose item
  // still awaits its merge stays: after a restart the next loop adopts its run (GY-3159) or, when
  // the run is gone, settles the open intent and queues the head afresh. A live flight's last entry
  // names the flight until it settles.
  if (!writer.inFlight?.revert && (writer.inFlight || writer.inFlights?.length)) {
    const ledger = snapshotLedger(snapshot.work);
    const staleWhy = (entry: { key: string; head: string }) => {
      const replaced = carriedHeadStale(snapshot.work, entry.key, entry.head);
      if (replaced) return replaced;
      const item = snapshot.work.find(work => work.key === entry.key);
      return item && awaitsMerge(item, ledger, now()) ? null : `${entry.key} no longer awaits a merge`;
    };
    const judged = (writer.inFlights ?? [writer.inFlight!]).map(entry => [entry, staleWhy(entry)] as const);
    const dropped = judged.filter(([, why]) => !!why), kept = judged.filter(([, why]) => !why).map(([entry]) => entry);
    if (dropped.length && (kept.length || !flying(state))) {
      for (const [entry] of dropped) if (entry.run) reads.stopTrialRun?.({ directory: entry.run!.directory });
      performed.push(storeAction(state, 'merge-writer-inflight-adopted', { kind: 'merge', work: null, principal: null, state: 'done', attempts: 1, epoch: null, cycle: state.cycle, at: at(),
        detail: `Dropped the in-flight trial ${dropped.length > 1 ? 'entries' : 'entry'} of ${dropped.map(([entry, why]) => `${entry.key} head ${entry.head.slice(0, 12)}: ${why}`).join('; ')}`.slice(0, 1900) }));
      if (kept.length) writer.inFlights = writer.inFlights!.filter(entry => !dropped.some(([gone]) => gone === entry));
      else delete writer.inFlights;
      nameFlight(state);
      changed = true;
    }
  }
  if (await requestPendingReworks(cycle, reads)) changed = true;
  // GY-2990: a served commit that fails live verification reverts only the item that broke it.
  // The attempt runs beside the cycle like a merge (its trial and leased push), so once one is
  // in flight the merges below wait; one owed behind running flights holds new ones until they settle (GY-3182).
  if (await reconcileServeRevert(cycle, reads)) changed = true;
  if (await fileOwedRelands(cycle, reads)) changed = true;
  revertWaiting.delete(state);
  if (await serveRevertAttempt(cycle, reads)) changed = true;
  // GY-1852, GY-3981: replay unconfirmed writes at the start of every merge step even while trials are running;
  // hold only the items whose writes were unconfirmed (the snapshot predates a replay settled this cycle).
  const unconfirmedBefore = new Set((writer.unconfirmed ?? []).map(entry => entry.key));
  const replayed = await replayUnconfirmed(cycle, reads.record);
  if (replayed) changed = true;
  const heldByUnconfirmed = (key: string) => unconfirmedBefore.has(key) || (writer.unconfirmed ?? []).some(entry => entry.key === key);
  // GY-3159: the merge trials a restart left running are adopted before the reconcile below can
  // settle their open intents as refused: each becomes a flight again whose adopted trial answers
  // in place of a fresh launch, so it reaches its own verdict (merged, or refused for its own
  // failure) and the restart never discards it. GY-3965: a merge landing this cycle holds neither
  // an adoption nor a new trial: trials run detached and the next loop adopts them.
  if (!flying(state) && !writer.inFlight?.revert && reads.adoptTrialRun
    && await adoptRestartedTrials(cycle, reads, snapshotLedger(snapshot.work), heldByUnconfirmed)) changed = true;
  // GY-3182: a slot free beside running flights starts the next due head now, without waiting for them
  // to settle; the heads they carry are out of the queue and their open intents out of the reconcile.
  // GY-3401: at the CPU temperature limit, half the cap; the figures ride the CPU reading to master status and the Workers page.
  // GY-3446: a temporary trialCap the master set lowers it until it expires.
  // GY-3531: the batch gate's run takes a host slot (CPU and memory) but never one of trialCap, which counts the merge writer's own trials.
  const localCap = trialSlotCount(reads.cores ?? availableParallelism(), reads.parallel ?? 1, await trialAffordableFiles(reads.memory));
  const remoteCap = remoteTrialSlots(heavyJobsDirectory());
  const hostCap = localCap + remoteCap;
  const fullCap = Math.min(hostCap, standingLimit(cycle.config?.run.trialCap, cycle.now()) ?? Infinity);
  const hostNow = trialCapNow(state, localCap) + remoteCap;
  const nowCap = Math.min(fullCap, hostNow);
  if (state.cpuPressure) state.cpuPressure.trialCap = { now: nowCap, full: fullCap };
  // GY-4166: while a release check runs, merge trials keep at least half of the trial slots (when the host has at least two).
  const mergeFloor = hostNow >= 2 ? Math.ceil(nowCap / 2) : 0;
  const parallel = Math.min(nowCap, Math.max(mergeFloor, hostNow - batchGateBusySlots(state)));
  // GY-4159: when the batch gate failed naming no failing test, keep one slot open for hotfixes and
  // batch-gate-repaired items so a busy gate/diagnostics slot cannot starve the repair.
  const gateRedRecord = reads.gate ? readGateRecord(gateRecordPath(reads.gate.root)) : null;
  const gateRedBypass = gateRedRecord?.lastOutcome?.outcome === 'error'
    && /naming no failing test/i.test(gateRedRecord.lastOutcome.reason ?? '')
    && trialCapNow(state, fullCap) >= 1
    && snapshot.work.some(item => isHotfix(item) || isGateRepair(item));
  const admitSlots = gateRedBypass ? Math.max(parallel, 1) : parallel;
  const busy = new Set([...live].flatMap(flight => flight.keys ?? [flight.key])), busySlots = flightSlots(state);
  // Pushing a completed trial takes no trial slot, even while every slot is occupied.
  if (![...live].some(flight => flight.revert) && !revertWaiting.has(state) && !writer.inFlight?.revert) {
    const ledger = snapshotLedger(snapshot.work);
    for (const item of snapshot.work) {
      if (busy.has(item.key) || settledNow.has(item.key) || heldByUnconfirmed(item.key) || !awaitsMerge(item, ledger, now())) continue;
      // GY-4020: while the batch gate lands a revert this push waits for the next cycle, never inside this one.
      if (gatePushHold(state)) { notePushHeld(state, item.key); continue; }
      const record = attemptRecorder(writer, reads.record, randomUUID(), at);
      try {
        const landed = await pushPassedTrial({ ...reads, record }, item);
        if (!landed) continue;
        if (landed.untrialled) writer.untrialledLandings = (writer.untrialledLandings ?? 0) + 1;
      } catch (error) { if (writer.unconfirmed?.length) await effects.persist(state); throw error; }
      writer.lastMergeAt = at();
      writer.queue = writer.queue.filter(entry => entry.key !== item.key);
      performed.push(storeAction(state, mergeWriterActionKey(item.key, item.candidate!.sha), { kind: 'merge', work: item.key, principal: null, state: 'done', attempts: 1, epoch: null, cycle: state.cycle, at: at(),
        detail: `Merged ${item.key} on its completed trial` }));
      changed = true; settledNow.add(item.key);
    }
  }
  // GY-3437, GY-3501: pressure above the ceiling alone stops new trials; heat never does — the cap
  // still reads half, so status shows what returns once it cools, and the trial container guard
  // waits on its own limit once the flight launches.
  if (busySlots < admitSlots && !cpuPressureHeld(state) && ![...live].some(flight => flight.revert) && !revertWaiting.has(state)
    && !writer.inFlight?.revert) {
    const free = snapshot.work.filter(item => !busy.has(item.key) && !settledNow.has(item.key) && !heldByUnconfirmed(item.key));
    const ledger = snapshotLedger(free);
    // Intents a crash left open are settled against the base before any new merge (AC-5); the next cycle reads the snapshot they changed.
    // Each item's reconcile is its own attempt (GY-1852), so a pushed or reconciled record retried later never reuses a key with a new instant or tip.
    const attempts = new Map<string, MergePorts['record']>();
    const record: MergePorts['record'] = (item, event) => { const recorder = attempts.get(item.id) ?? attemptRecorder(writer, reads.record, randomUUID(), at); attempts.set(item.id, recorder); return recorder(item, event); };
    let reconciled: Awaited<ReturnType<typeof reconcileIntents>>;
    try { reconciled = await reconcileIntents({ ...reads, record }, free, ledger); }
    catch (error) { if (writer.unconfirmed?.length) await effects.persist(state); throw error; }
    for (const entry of reconciled) {
      if (entry.outcome === 'reconciled') writer.lastMergeAt = at();
      performed.push(storeAction(state, `merge-writer-reconcile:${entry.key}:${entry.mergeSha}`, { kind: 'merge', work: entry.key, principal: null, state: entry.outcome === 'held' ? 'failed' : 'done', attempts: 1, epoch: null, cycle: state.cycle, at: at(),
        detail: entry.outcome === 'held' ? `Recovery of ${entry.key} for ${entry.mergeSha} remains held: ${entry.reason}; original intent and trial retained, head excluded from fresh merges`
          : entry.outcome === 'reconciled' ? `Reconciled an open intent of ${entry.key}: ${reads.baseBranch} holds ${entry.mergeSha}, so it is recorded pushed and reconciled and the item delivered without a second push`
          : `Settled an open intent of ${entry.key} for ${entry.mergeSha}: it is refused and the current head queued again` }));
      changed = true;
    }
    // GY-2079: with the cycle's open intents settled, a head whose timeout record reached the bound is refused: the refusal is the ledger's last word for the head, so the queue drops it, and the rework it grounds is requested next cycle. A write whose reply was lost is replayed (GY-1852); the record keeps its reason and is asked for again.
    for (const counted of writer.timeouts) {
      if (!counted.reason || heldByUnconfirmed(counted.key)) continue;
      const item = snapshot.work.find(entry => entry.id === counted.id);
      if (!item) { counted.reason = null; continue; }
      try { await record(item, { kind: 'refused', head: counted.head, reason: counted.reason, cause: 'trial-failed' }); }
      catch { continue; }
      const key = mergeWriterActionKey(counted.key, counted.head);
      writer.refusals = [...writer.refusals.filter(entry => entry.key !== counted.key || entry.head !== counted.head), { key: counted.key, head: counted.head, reason: counted.reason.slice(0, 2000), cause: 'trial-failed' as const, at: at() }].slice(-mergeWriterKeptRefusals);
      if (!writer.reworks.some(entry => entry.key === counted.key && entry.head === counted.head)) {
        writer.reworks = [...writer.reworks, { key: counted.key, id: counted.id, head: counted.head, reason: counted.reason.slice(0, 2000), cause: 'trial-failed' as const, refusedAt: at(), attempts: 0, lastError: null }].slice(-mergeWriterKeptReworks);
      }
      performed.push(storeAction(state, key, { kind: 'merge', work: counted.key, principal: null, state: 'failed', attempts: (state.actions[key]?.attempts ?? 0) + 1, epoch: null, cycle: state.cycle, at: at(),
        detail: `Merge of ${counted.key} head ${counted.head} timed out its trial ${counted.count} times while other heads passed or waited: refused (${counted.reason}); the refusal is recorded on the ledger and the rework it grounds is requested` }));
      counted.reason = null;
      changed = true;
    }
    if (reconciled.every(entry => entry.outcome === 'held')) {
      const held = new Set(reconciled.map(entry => entry.key));
      const queue = mergeQueue(free.filter(item => !held.has(item.key)), ledger, now());
      // GY-3353: every head keeps its oldest-first place, a timed-out one included: moved behind each newer arrival, it never came round again.
      const ordered = queue.queue;
      // GY-3140, GY-3451, GY-3563: while a base failure stands on main, a head that is neither a hotfix nor a base repair starts no trial: it is refused with the base failure at once and stays queued, shown waiting for a green base, and is trialled once main changes what fails.
      const holding = await baseFailureHolds(reads, ledger, queue.due);
      const gateHolding = await gateFailureHolds(reads, queue.due);
      const summary = ordered.slice(0, mergeWriterKeptQueue).map(entry =>
        holding.held.has(entry.id) ? { ...entry, waiting: `a green ${reads.baseBranch}: ${holding.reason}`.slice(0, 500) }
          : gateHolding.held.has(entry.id) ? { ...entry, waiting: `the batch gate on ${reads.baseBranch}: ${gateHolding.reason}`.slice(0, 500) }
          : entry);
      if (JSON.stringify(summary) !== JSON.stringify(writer.queue)) { writer.queue = summary; changed = true; }
      // GY-2079: a timeout record whose head the queue no longer holds goes with it.
      const kept = writer.timeouts.filter(entry => busy.has(entry.key) || heldByUnconfirmed(entry.key) || ordered.some(queued => queued.key === entry.key && queued.head === entry.head));
      if (kept.length !== writer.timeouts.length) { writer.timeouts = kept; changed = true; }
      for (const work of queue.due.filter(entry => holding.held.has(entry.id))) {
        const head = work.candidate!.sha.toLowerCase(), prior = ledger[work.key];
        if (prior?.state === 'refused' && prior.head === head && prior.refusal?.reason === holding.reason) continue;
        await record(work, { kind: 'refused', head, reason: holding.reason, cause: 'host-fault' });
        performed.push(storeAction(state, `merge-writer-base-hold:${work.key}:${head}`, { kind: 'merge', work: work.key, principal: null, state: 'done', attempts: 1, epoch: null, cycle: state.cycle, at: at(),
          detail: `Held ${work.key} head ${head} without a trial: ${reads.baseBranch} fails and the trial slots go to its hotfixes and base repairs (${holding.reason.slice(0, 500)}); it waits for a green ${reads.baseBranch} and is trialled once ${reads.baseBranch} changes what fails` }));
        changed = true;
      }
      const runnable = ordered.filter(entry => !holding.held.has(entry.id) && !gateHolding.held.has(entry.id));
      // At the cap of unconfirmed reworks nothing new starts: the plane is not taking the writer's decisions.
      const owed = queue.blockedBy ? null : snapshot.work.find(entry => entry.id === runnable[0]?.id) ?? null;
      const next = writer.reworks.length >= mergeWriterKeptReworks ? null : owed;
      // GY-3122: below the disk floor no new trial starts; one in flight settles. A saturated or hot
      // CPU lowers `parallel` above instead (GY-3348, GY-3401).
      // GY-3304: nor while the host's heavy work is drained; the queue keeps every head and its gates.
      const due = next?.candidate && !state.diskHeadroom && !reads.drain?.() && (reads.admit?.() ?? true) ? next : null;
      // GY-3120, GY-3625: the first `parallel` batches in queue order are trialled at once, each batch one trial on the current tip; the flight is named by the first head.
      // GY-3182: a new flight fills only the slots the running flights leave free.
      const freeSlots = Math.max(0, (gateHolding.red ? admitSlots : parallel) - busySlots);
      const heads = mergeBatches(runnable.map(entry => queue.due.find(work => work.id === entry.id)).filter((work): work is Work => !!work)).slice(0, freeSlots).flat();
      if (due?.candidate && heads.length) await startMergeFlight(cycle, reads, heads);
    }
  }
  // GY-4020: status names the pushes a pending batch gate revert holds, and why.
  const pushHold = gatePushHold(state) ?? undefined;
  if (JSON.stringify(pushHold) !== JSON.stringify(writer.pushHold)) { writer.pushHold = pushHold; changed = true; }
  if (changed) await effects.persist(state);
}

/**
 * The `mergeWriter` section of `master status` and the daemon summary: the queue, the merge in flight, the last delivery, the newest refusals, the reworks still owed, and — GY-2053 — the attempt progress and motion bound the owed-decision readers hold a head inside. The two new fields are
 * optional, so a summary an older loop built, or a writer that has not run yet, reads as before.
 * With `now` (GY-2963) the flight names its current step's elapsed time and whether it has run past
 * the stall bound without a step advancing.
 */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
/** GY-3981: one line per unconfirmed merge write naming the item, how long it has waited, and its last error. */
const unconfirmedWriteLine = (entry: UnconfirmedRecord, now: number) =>
  `${entry.key}: unconfirmed merge write for ${formatAge(entry.sentAt, now)}: ${oneLine(entry.lastError)}`;
export const unconfirmedWriteAttention = (writer: MergeWriterState | null | undefined, now: number) =>
  (writer?.unconfirmed ?? []).map(entry => ({
    subject: entry.key,
    text: unconfirmedWriteLine(entry, now),
    next: 'Wait for the next replay or check the control plane if it repeats',
  }));

export type MergeWriterSummary = {
  trials?: MergeWriterState['trials']; stepMedians?: Record<string, number>;
  queue: MergeWriterState['queue']; inFlight: (MergeWriterState['inFlight'] & { stepMs?: number; stalled?: boolean }) | null; lastMergeAt: string | null;
  /** GY-3881: landings onto a moved tip with no second trial. */
  untrialledLandings?: number;
  /** Every head the flight trials at once, timed like `inFlight`; absent while nothing merges. */
  inFlights?: (NonNullable<MergeWriterState['inFlights']>[number] & { stepMs?: number; stalled?: boolean })[];
  refusals: MergeWriterState['refusals']; reworks: MergeWriterState['reworks'];
  progress?: MergeWriterState['progress']; motionBoundMs?: MergeWriterState['motionBoundMs'];
  /** GY-2990: the last verified serve, the reverts a failing serve caused, and the revert held when its own trial failed. */
  serveRevert?: MergeWriterState['serveRevert'];
  /** GY-3981: unconfirmed merge writes still awaiting replay, one line each; absent when none. */
  unconfirmed?: string[];
  /** GY-4020: the pushes a pending batch gate revert holds, and why; absent when none. */
  pushHold?: MergeWriterState['pushHold'];
};
export const mergeWriterSummary = (writer: MergeWriterState | null | undefined, now?: number): MergeWriterSummary => {
  if (!writer) return { queue: [], inFlight: null, lastMergeAt: null, refusals: [], reworks: [] };
  const timed = <T extends { startedAt: string; stepStartedAt?: string }>(entry: T) => {
    const at = Date.parse(entry.stepStartedAt ?? entry.startedAt);
    return Number.isFinite(at) && now !== undefined ? { ...entry, stepMs: Math.max(0, now - at), stalled: now - at >= mergeStallMs } : entry;
  };
  const inFlight = writer.inFlight && timed(writer.inFlight);
  return { trials: writer.trials, stepMedians: trialStepMedians(writer.trials ?? []), queue: writer.queue, inFlight, ...(writer.inFlights ? { inFlights: writer.inFlights.map(timed) } : {}), lastMergeAt: writer.lastMergeAt, untrialledLandings: writer.untrialledLandings ?? 0, refusals: writer.refusals, reworks: writer.reworks, progress: writer.progress, motionBoundMs: writer.motionBoundMs, serveRevert: writer.serveRevert, ...(writer.pushHold ? { pushHold: writer.pushHold } : {}), ...(writer.unconfirmed?.length ? { unconfirmed: writer.unconfirmed.map(entry => unconfirmedWriteLine(entry, now ?? Date.now())) } : {}) };
};
;
;
