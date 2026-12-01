// Concern: `mainworks master status` — one page: the managed repository's served commit against its base tip (only what a deployment provider records; unconfigured when none does), each open item, the merge writer, live sessions and free worker profiles.
import type { pendingWorkerVerifications } from '../server/worker-verification-queue.js';
import { latestReleaseNote, releaseNotesPath } from '../release-notes.js';
import { type MasterConfig } from '../master/profiles.js';
import { inspectWorkerCredentials } from '../master/config.js';
import { observeHerdrAgents } from '../master/herdr.js';
import { readSessionScreenOrError } from '../master/prompt-delivery.js';
import type { Work } from '../model/work.js';
import { type ChildRun, defaultChildRun } from '../child-runner.js';
import { daemonSummary } from '../daemon/run.js';
import { cycleFailureIncident } from '../daemon/liveness.js';
import { diskHeadroomSummary } from '../daemon/disk-headroom.js';
import { emptyMasterSession, masterSummary, readDaemonState } from '../daemon/state.js';
import { deployReleaseAttention } from '../daemon/deploy-release.js';
import { standingStepFailures, testQueueStatus, workerGrowthKey, masterLaunchKey, masterLaunchBackoffAfter, nextHeartbeatLine } from '../daemon/cycle.js';
import { fetchRefusalKey, gateStallKey } from '../daemon/cycle-batch-gate.js';
import { cpuPerMergedItem, cpuWaiting } from '../daemon/cpu-pressure.js';
import { missedByNarrowing, readTestSelections, testSelectionSummary } from '../merge-writer/test-selection.js';
import { readTrialTimings, slowestTrialFiles, trialCriticalPath } from '../merge-writer/trial-timings.js';
import { heatReading } from '../merge-writer/trial-load.js';
import { overloadAlarm, overloaded, sessionFigures } from '../session-share.js';
import { profileHealth, repeatedLaunchFailures } from '../daemon/sessions.js';
import { unlaunchableLine, unlaunchableNext, workerAccounts, workersAllowed } from '../master/worker-pool.js';
import { fixedHeavyJobLimit, heavyDrainLine, heavyJobBudget, heavyJobLimit, heavyJobsDirectory, imbalanceLine, liveSlots, readHeavyDrain, readMachines, readStrictCap, shardsOnHost, slotHolders, trialPlacementLines } from '../master/verification-slots.js';
import { budgetLine, fallbackLine, machineLine, machineName, mergeFactories, stripHostAdd } from '../model/machine-load.js';
import { lastHostFallbacks } from '../merge-writer/trial-run.js';
import { standingLimit } from '../master/profiles.js';
import { attemptBoundSummary } from '../master/attempt-bound.js';
import { mergeWriterSummary, trialImageKey, unconfirmedWriteAttention } from '../daemon/cycle-merge-writer.js';
import { leadRepairAttention } from '../daemon/lead-repair.js';
import { servingReport, controlPlaneRecordPath, controlPlaneSummary, controlPlaneUpdateAttention, deployWatchStatus, readControlPlaneRecord } from '../deploy-watch.js';
import { deployLines } from '../deploy-commands.js';
import { codeSizeSummary, diagnosticsAttention, gateRecordPath, gateHoldAttention, gateSummary, readGateRecord } from '../batch-gate.js';
import { thisWeekReport } from '../project-memory.js';
import { trialTestGateStatus } from '../merge-writer/trial.js';
import { benchedHostAttention, connectionResetAttention, heatFallbacksInLastHour, outdatedShimAttention, readHeatFallbacks, readRemoteShardRuns, remoteShardSummary, zeroRemoteShareAttention } from '../merge-writer/remote-shards.js';
import { attemptLabel, readAttemptLaunch, type AttemptLaunch } from '../master/session-resume.js';
import { plainStage, waitingReason } from '../model/plain-stage.js';
import { signoffAttention, stalledDelivery, stalledDeliveryAction } from '../daemon/master-stalled-delivery.js';
import { failureHeld, repeatedFailureCause } from '../daemon/repeated-failure.js';
import { reworkCapCause, reworkCapHeld } from '../model/rework-ground.js';
import { alertMinutesOf } from '../daemon/yard-alerts.js';
import { formatHeldLines, formatNotMovingLines, isHeldWithReason, stallAlarmKey, type HeldItem, type NotMovingItem } from '../daemon/stall-alarm.js';
import { plannerDraftAttention } from '../daemon/planner.js';
import { starvedShare } from '../daemon/supply-history.js';
import { stoppedRoles, type StoppedRole } from '../master/stopped-roles.js';
import { deliverySpeed, reviewTimes, type MergedItem, type SpeedEvent } from '../pipeline-speed.js';
import type { FlowReport } from '../server/flow.js';
import { unspecifiedModel, type FleetView } from '../model/registry.js';
import { observeApplications } from '../production-watch.js';
import { appRelease } from '../app-url.js';
import { applicationAttention, reworkAttention } from '../master/attention.js';
import { lastPublic, publicLinkOffLine } from '../model/incidents.js';
import { trialFloorAttention, trialMemoryAttention } from '../merge-writer/trial-load.js';
import { humanDecisionLabel, openHumanRequests, parkedOnHuman } from '../model/human-request.js';
import { hostsNeedingOwnerAdd } from '../model/loop-presence.js';
import { humanAsk } from '../model/human-ask.js';
import { blockerSince } from '../model/work.js';
import { formatAge } from '../model/duration.js';
import { loadProjectDelivery, parseProjectDelivery } from '../model-boundary/project-applications.js';
import { backedOffProfiles, readDispatchCursor, standingHostCauses, type DispatchCursor } from '../dispatch/cursor.js';
import { liveReviewRequest } from '../model/dispatch.js';
import { remoteWorkerRuns, runningReviewPlaces, runningWorkerPlaces } from '../headless-session.js';
import { readHosts, sessionCooldown } from '../hosts.js';
import { builderSessionCounts } from '../remote-session.js';
import { readReviewLedger, staleReviewReason, type ReviewRecord } from '../reviewer.js';
import { allowanceSentence, allowanceWarning } from '../model/allowance.js';
import { benchResultsPath, benchStatus, readBenchResults } from '../bench.js';
import { repeatedFailureAttention } from '../model/incidents.js';
import { ownerAttentionLine } from '../check-in-author.js';
import { readImagePulls, slowPullAttention } from '../install/image-pulls.js';
import { githubCallsSummary } from '../daemon/github-calls.js';
import { activeContainedFailures, containedStepLabel } from '../model/contained-step.js';
import type { LockHold, SlowQuery } from '../store/slow-queries.js';

/** GY-3105: an item's whole non-routine ledger, oldest first, paged by cursor to the end; null when any page cannot be read.
 *  GY-3762: each row's stage alone; the whole documents were 580 MB a run on the live install. */
export async function itemLedger(masterApi: (path: string) => Promise<any>, id: string): Promise<SpeedEvent[] | null> {
  const events: SpeedEvent[] = [];
  let cursor: string | null = null;
  try {
    do {
      const page: { events: SpeedEvent[]; page: { nextCursor: string | null } } = await masterApi(`events?work=${id}&order=asc&limit=1000&view=page&payload=stage${cursor ? `&cursor=${cursor}` : ''}`);
      events.push(...page.events);
      cursor = page.page.nextCursor;
    } while (cursor);
  } catch { return null; }
  return events;
}

const short = (sha: string | null | undefined) => sha ? sha.slice(0, 12) : null;

/** One open item's line: its plain stage (GY-2988; Waiting with its reason, GY-3095), its attempt (and the one it resumed, GY-2971), who holds it, the head it submitted, and what blocks it. */
export function itemLine(item: Work, now: number, launched: AttemptLaunch | null = null) {
  const lease = item.lease && Date.parse(item.lease.expiresAt) > now ? item.lease : null;
  const stage = plainStage(item, now);
  const failures = activeContainedFailures(item);
  return { key: item.key, title: item.title, stage, ...(stage === 'Waiting' ? { waiting: waitingReason(item) } : {}), attempt: attemptLabel(item.epoch, launched), owner: lease?.owner ?? null, humanOwner: item.owner ?? null, head: short(item.candidate?.sha),
    blocker: item.blocker ?? (item.humanRequest && !item.humanRequest.answer ? `waits on a human: ${item.humanRequest.needed}` : null),
    ...(failures.length ? { containedFailures: failures } : {}) };
}

/** Read npm's latest release without confusing it with the managed repository's serving state. */
export async function npmPublishedVersion(run: ChildRun): Promise<string> {
  try {
    const version = JSON.parse(String(await run('npm', ['view', '@cryptob1/graphyard', 'version', '--json', '--registry=https://registry.npmjs.org/'], { timeoutMs: 5_000 })));
    return typeof version === 'string' && version ? version : 'not published';
  } catch (error) {
    return /E404/.test(String(error)) ? 'not published' : 'unavailable';
  }
}

/** The `master status` page. `run` reads main's tip from the checkout's remote-tracking ref; the deploy unit fetches it. */

/** GY-3704, GY-4245: each machine's load line once (with factories using it), a compute host's with its last check fallback until a check next runs there. */
const hostFallbackLines = (root: string, factoriesByMachine: ReadonlyMap<string, readonly string[]>) => {
  const fallbacks = lastHostFallbacks(root);
  return (readMachines(heavyJobsDirectory()) ?? []).map(read => {
    const factories = read.local ? [] : mergeFactories(read.factories, factoriesByMachine.get(machineName(read.name)));
    const machine = { ...(read.local ? read : { ...read, shards: shardsOnHost(heavyJobsDirectory(), read.name) }), ...(factories.length ? { factories } : {}) };
    const fallback = fallbacks.get(machine.name);
    return fallback ? `${machineLine(machine)} · ${fallbackLine(fallback)}` : machineLine(machine);
  });
};

const startingStatus = (controlPlane?: unknown) => ({
  starting: true,
  detail: 'The control plane is starting; status shows the board once startup completes',
  ...(controlPlane ? { controlPlane } : {}),
});

/** GY-4001, GY-4065: `master status` — while the control plane restarts or starts up (including when unreachable / health returns nothing), it answers that it is starting with no board or worker counts, never an empty board. */
export const masterStatus = (root: string, master: MasterConfig, masterApi: (path: string) => Promise<any>, run: ChildRun = defaultChildRun) =>
  masterStatusReport(root, master, masterApi, run).then(report =>
    report.controlPlane.reachable ? report : startingStatus(report.controlPlane),
  ).catch(error => {
    if ((error?.status === 503 && /"starting":true/.test(String(error.message))) || error?.status === 502 || error?.status === 503 || error?.status === 504) {
      return startingStatus();
    }
    throw error;
  });

export async function masterStatusReport(root: string, master: MasterConfig, masterApi: (path: string) => Promise<any>, run: ChildRun = defaultChildRun) {
  // An unreachable control plane (GY-2966) is reported, not thrown: since when, the server's last exit and the free disk space, as the loop recorded them.
  let unreachable: string | null = null;
  // GY-3699: the flow numbers come from their own route, read beside the other reads so a slow or failed read delays nothing; a failure carries its reason.
  const flowRead: Promise<FlowReport | { error: string }> = Promise.resolve().then(() => masterApi('flow')).catch(error => ({ error: `The flow numbers could not be read: ${error instanceof Error ? error.message : String(error)}` }));
  const notMovingRead = Promise.resolve().then(() => masterApi('not-moving')).then(body => ({
    notMoving: Array.isArray(body?.notMoving) ? body.notMoving as NotMovingItem[] : [],
    held: Array.isArray(body?.held) ? body.held as HeldItem[] : [],
  }), () => ({ notMoving: [] as NotMovingItem[], held: [] as HeldItem[] }));
  const [snapshot, runtime, credentials, state] = await Promise.all([(masterApi('work-snapshot') as Promise<{ work: Work[]; now: string; workerVerifications?: ReturnType<typeof pendingWorkerVerifications> }>).catch(error => {
    if (typeof error?.status === 'number') throw error;
    unreachable = error instanceof Error ? error.message : String(error);
    return { work: [] as Work[], now: new Date().toISOString(), workerVerifications: [] };
  }), observeHerdrAgents(run), inspectWorkerCredentials(root, master.workers), readDaemonState(root, master).catch(() => null)]);
  // The registry as this host's launches see it (GY-3095): a role nothing can launch on is the plain stopped signal.
  const fleet = unreachable ? null : await (masterApi(`agent-registry?host=${encodeURIComponent(master.hostId)}`) as Promise<FleetView>).catch(() => null);
  // The install master lists only unowned items; count personal scopes so the operator still sees them.
  const personalScopes = master.forPerson ? 0 : snapshot.work.filter(item => item.owner).length;
  // GY-3418: every merge counts against the host's CPU, whoever's scope it is in.
  const mergedAt = snapshot.work.flatMap(item => item.stage === 'done' ? [item.delivery?.mergedAt ?? item.observation?.mergedAt].filter((at): at is string => !!at) : []);
  snapshot.work = snapshot.work.filter(item => (item.owner ?? null) === (master.forPerson ?? null));
  const now = Date.parse(snapshot.now) || Date.now();
  // The managed repository's release health reads only what its own deployment records as served,
  // and only a record that names this repository as the one it serves. The control plane's deploy
  // unit writes the same file for the revision its loop restarts onto; for an install managing a
  // different repository that record names the control plane's code, not the game's, and neither it
  // nor the control plane's own build revision (state.release, the Mainworks build this loop
  // loaded) ever stands in as the game's release health (GY-2951, GY-2955). What the repository's
  // declared serve serves (GY-2976) is its own serving truth instead: the served commit, whether it
  // is main, the URL and the last build failure (servingReport reads main's tip from the checkout's
  // remote-tracking ref; the deploy unit fetches it).
  const report = await servingReport(root, master.repository, master.baseBranch, args => Promise.resolve(run('git', ['-C', root, ...args])).then(String));
  const serving = {
    onboarding: report.onboarding,
    unconfigured: report.unconfigured, commit: short(report.commit), main: short(report.main), atMain: report.atMain,
    failedDeploy: report.failedDeploy ? { tip: short(report.failedDeploy.tip), reason: report.failedDeploy.reason, restoring: short(report.failedDeploy.restoring) } : null,
    // A repository that declares no node application reports exactly what it reported before it (GY-2976), with the serve fields null.
    ...(report.serve ? { pending: report.pending, serve: report.serve } : { serve: null }),
  };
  // GY-3204: each declared application with a versionUrl, as its host serves it against main.
  // GY-3459: declared as main's graphyard.json declares them, not the checkout's own (possibly stale) copy;
  // a declaration that does not parse is named, never read as no applications.
  const git = (args: readonly string[]) => Promise.resolve(run('git', ['-C', root, ...args])).then(String);
  let declared: ReturnType<typeof loadProjectDelivery>['applications'] = [], declarationError: string | null = null;
  try {
    const text = report.main ? await git(['show', `${report.main}:graphyard.json`]).catch(() => null) : undefined;
    declared = text === undefined ? loadProjectDelivery({}, root).applications : text === null ? [] : parseProjectDelivery(text, `graphyard.json on ${master.baseBranch}`).applications;
  } catch (error) { declarationError = error instanceof Error ? error.message : String(error); }
  const observed = await observeApplications(declared, report.main, git);
  // GY-3434: first, where the app runs — main's app.url with its machine, serving commit and deploy time, or the setting to add.
  const app = await appRelease(git, report, master.hostId);
  const applications = [{ id: 'app', url: app.url, machine: app.machine, serving: short(app.commit), deployedAt: app.deployedAt, ...(app.refused ? { refused: app.refused } : {}), ...(app.missing ? { missing: app.missing } : {}) },
    ...observed.map(app => ({ id: app.id, serving: short(app.serving), main: short(app.main), state: app.state, ...(app.reason ? { reason: app.reason } : {}) }))];
  const health = state ? profileHealth(master.workers, credentials, runtime.agents, state, now, snapshot.work) : [];
  const session = master.forPerson ? state?.personalMasters[master.forPerson] : state?.master;
  const masterAgent = session?.agentName ? runtime.agents.find(agent => agent.name === session.agentName || (!!session.pane && agent.pane_id === session.pane)) : undefined;
  const { screen: masterScreen, error: screenError } = session?.agentName ? await readSessionScreenOrError(masterAgent?.pane_id ?? session.agentName, run) : { screen: undefined, error: null };
  const loop = state ? daemonSummary(state, now, master.run.intervalSeconds * 1000, master.hostId, masterAgent) : null;
  const sessions = snapshot.work.flatMap(item => (item.sessions ?? []).filter(session => session.state === 'running')
    .map(session => ({ work: item.key, id: session.id, kind: session.kind, pane: session.pane, live: runtime.available ? runtime.agents.some(agent => !!session.pane && agent.pane_id === session.pane) : null,
      // A live worker attempt names its bound (GY-2961): how long is left, what extends it, and the ceiling.
      ...(session.kind === 'implementation' ? { attempt: attemptBoundSummary(item, session, master.run, now) } : {}) })));
  // GY-2958: the trial's test gate for this checkout — ci-tests, repository checks, or an explicit
  // "no test check configured" so a managed repository never looks like it trials with zero tests.
  const trialTests = trialTestGateStatus(root);
  const recorded = state?.controlPlane ?? null;
  const controlRecord = readControlPlaneRecord(controlPlaneRecordPath(root));
  const controlUpdate = controlPlaneSummary(controlRecord, now);
  const open = snapshot.work.filter(item => item.stage !== 'done');
  // GY-3280: every recorded worker blocker is attention the cycle it lands, naming the item, the
  // blocker and how long it has waited — the master session is prompted the same cycle. GY-3394:
  // however long it stands it stays the Master's (the Master page carries it too), never the
  // owner's Needs you.
  const blockerAttention = open.filter(item => item.blocker && !parkedOnHuman(item)).map(item => {
    const since = blockerSince(item);
    return { subject: item.key, text: `${item.key}'s blocker${since !== null ? ` has waited ${formatAge(since, now)}` : ''}: ${item.blocker}`,
      next: `Clear the cause, then mainworks master unblock ${item.key} REASON` };
  });
  // GY-3503: every open human request once, with its age and the exact answer; past an hour it is overdue.
  const humanAttention = openHumanRequests(open, now).map(row => ({ subject: row.work,
    text: `${row.work} waits on you${row.waitedMs > 60 * 60_000 ? ' (overdue)' : ''} for ${formatAge(row.request.at, now)}: ${humanAsk(row.request)}`, next: row.answer.cli }));
  const leaseLosses = open.flatMap(item => {
    const run = state?.failureRuns[item.id];
    return run?.kind === 'lease' && failureHeld(run)
      ? [{ subject: item.key, text: repeatedFailureCause(run)!.detail, next: `Diagnose the lease loss, then mainworks master rework ${item.key} REASON` }] : [];
  });
  const stalled = stalledDelivery(open);
  const launched = await Promise.all(open.map(item => readAttemptLaunch(root, item.key)));
  // GY-3105: delivery speed from the event ledger for the last merged items, computed now.
  const merged: MergedItem[] = unreachable ? [] : await Promise.all(snapshot.work.filter(item => item.stage === 'done' && (item.delivery?.mergedAt ?? item.observation?.mergedAt))
    .sort((a, b) => Date.parse(b.delivery?.mergedAt ?? b.observation!.mergedAt!) - Date.parse(a.delivery?.mergedAt ?? a.observation!.mergedAt!)).slice(0, 50)
    .map(async item => ({ key: item.key, mergedAt: (item.delivery?.mergedAt ?? item.observation!.mergedAt)!, attempts: item.pipeline?.attempts?.length ?? 0,
      events: await itemLedger(masterApi, item.id), reviews: reviewTimes(item) })));
  const stopped = stoppedRoles(fleet, now, master.run.intervalSeconds * 1000, session?.session ?? null);
  // GY-3235: a profile skipped after failing its launch probe twice, with the cause, while its backoff stands.
  const cursor = await readDispatchCursor(root, master).catch(() => null);
  const reviews = cursor ? (await readReviewLedger(root).catch(() => null))?.reviews ?? [] : [];
  const backedOff = backedOffProfiles(cursor ?? { profileBackoff: {} }, now)
    .map(entry => ({ subject: `${entry.role} profile ${entry.profile}`, text: `Backed off until ${entry.until}, the next profile launches instead: ${entry.cause}`, next: 'Grant the path the launch probe names; the profile is tried again once its backoff ends' }));
  // GY-3413: an item whose worker launch failed the same way twice waits out its backoff, one line naming the reason and the retry.
  const launchFailures = (state ? repeatedLaunchFailures(state, now) : []).flatMap(entry => {
    const item = open.find(candidate => candidate.id === entry.id);
    return item ? [{ subject: item.key, text: `${item.key}'s worker launch failed ${entry.failures} times with the same reason, so it is not relaunched until ${entry.until}: ${entry.reason}`,
      next: `Repair the cause the reason names; the loop launches ${item.key} again once its backoff ends` }] : [];
  });
  const reworkCaps = open.flatMap(item => {
    const cap = reworkCapCause(item);
    return cap ? [{ subject: item.key, text: cap.detail, next: `Revise requirements (mainworks master requirements ${item.key} FILE REASON), split (mainworks master create FILE), or park (mainworks master hold ${item.key} REASON)` }] : [];
  });
  const reworked = reworkAttention(open.filter(item => !reworkCapHeld(item)));
  // GY-3331: a product review that could not run, one line per item — the fault is the launch's
  // or the reviewer's own environment, retried on another eligible reviewer, never the worker's.
  const couldNotRunReviewKeys = new Set<string>();
  const couldNotRunReviews = open.flatMap(item => {
    const review = item.productReview;
    if (!review || review.verdict !== 'could-not-run' || review.sha !== item.candidate?.sha) return [];
    couldNotRunReviewKeys.add(item.key);
    const repro = activeContainedFailures(item).find(entry => entry.step === 'review')?.repro;
    return [{ subject: item.key, text: `${item.key}'s product review could not run on ${review.sha.slice(0, 12)}: ${(review.findings.split('\n')[0] ?? '').slice(0, 300)}; another eligible reviewer is tried, and the item never returns to its worker for this`,
      next: repro ? `Reproduce with: ${repro}` : 'Fix what the review names (its GRAPHYARD_URL, the Mainworks CLI, or a browser tool on the reviewer\'s PATH), or route product review to a runtime that has them' }];
  });
  // GY-4120, GY-4158: a failed contained step (review, proof or worker) without a could-not-run review line surfaces one with its repro command.
  const containedFailureAttention = open.flatMap(item => activeContainedFailures(item).flatMap(entry => {
    if (entry.step === 'review' && couldNotRunReviewKeys.has(item.key)) return [];
    const head = entry.sha ?? item.candidate?.sha ?? null;
    return [{
      subject: item.key,
      text: `${item.key}'s ${containedStepLabel[entry.step].toLowerCase()} failed${head ? ` on ${head.slice(0, 12)}` : ''}: ${(entry.error.split('\n')[0] ?? '').slice(0, 300)}`,
      next: `Reproduce with: ${entry.repro}`,
    }];
  }));
  // GY-3299: worker-pool growth the loop could not do, with the cause and the capacity it leaves, until growth succeeds.
  // GY-3304: a drain stands until master resume; it names why and who asked.
  const drain = readHeavyDrain(heavyJobsDirectory()), strictCap = readStrictCap(heavyJobsDirectory(), now);
  const standing = (limit: { value: number; until: string } | undefined) => standingLimit(limit, now) === undefined ? null : limit!;
  const fixedLimit = fixedHeavyJobLimit(heavyJobsDirectory());
  // GY-3701: a leftover limit file switches off the budget's scaling with the ready hosts.
  // GY-3706: this machine overloaded for 5 minutes while a ready host sits more than half free.
  const imbalance = imbalanceLine(heavyJobsDirectory(), now);
  const imbalanceAttention = imbalance ? [{ subject: 'shard placement', text: imbalance, next: 'See where the latest trial placed its shards under remoteShards; file a fix if hosts stay idle' }] : [];
  const fixedLimitAttention = fixedLimit ? [{ subject: 'heavy-job budget', text: `The heavy-job budget is fixed at ${fixedLimit.fixed} by ${fixedLimit.file}; without it the ready machines give ${fixedLimit.scaled}.`, next: 'mainworks master config hostHeavyJobs=auto' }] : [];
  const drained = drain ? [{ subject: 'heavy work', text: heavyDrainLine(drain), next: 'mainworks master resume once the quiet window is over' }] : [];
  const growth = state?.actions[workerGrowthKey]?.state === 'failed' ? [{ subject: 'worker pool', text: state.actions[workerGrowthKey]!.detail, next: 'Fix the cause named; the next loop cycle adds the missing worker profiles and clears this' }] : [];
  // GY-3328: the trial host lacks the trial image and could not provision it, until a trial runs again.
  const trialImageFault = state?.actions[trialImageKey]?.state === 'failed' ? [{ subject: 'trial image', text: state.actions[trialImageKey]!.detail, next: 'Fix Docker on the trial host as the error names; the next merge trial provisions the image again and clears this' }] : [];
  // GY-3336: the remote refusing the fetch of the base branch — one line quoting the remote's
  // refusal and the fix — while the loop's backoff stands.
  const fetchRefused = state?.actions[fetchRefusalKey]?.state === 'failed' ? [{ subject: 'the repository', text: state.actions[fetchRefusalKey]!.detail, next: 'Fix what the line names; the loop fetches again once its backoff passes and clears this' }] : [];
  // GY-3336: the master session's launch failing the same way three times — one line while the
  // loop's backoff stands, instead of a failed pane per cycle.
  const launchRefused = state?.actions[masterLaunchKey];
  const launchBackoff = launchRefused?.state === 'failed' && launchRefused.attempts >= masterLaunchBackoffAfter
    ? [{ subject: 'the master session', text: launchRefused.detail, next: 'Repair the cause the failure names; the loop launches the master again once its backoff passes' }] : [];
  // GY-3293: a cycle step failing the same way ten consecutive cycles — attention naming the step
  // and the error, raised by the loop itself (the same line the dashboard's Setup page carries as
  // its Needs you item), so it reaches the operator even with no master session to prompt.
  // GY-3344: each message a reporter (another install's Master) sent that the Master has not replied to, naming the sender.
  // GY-3345: one this Master sent a peer is not; a peer's message is answered with master send, which carries the reply back.
  const messages: { id: number; from: string; to?: string; text: string; at: string; replies: unknown[] }[] = unreachable ? [] : await Promise.resolve().then(() => masterApi('master/messages')).then(body => Array.isArray(body?.messages) ? body.messages : [], () => []);
  const messageAttention = messages.filter(message => !message.to && !message.replies.length).reverse().map(message => ({ subject: `message ${message.id} from ${message.from}`,
    text: `${message.from} wrote ${formatAge(message.at, now)} ago: ${message.text}`, next: master.peers?.some(peer => peer.name === message.from)
      ? `Act on it, then mainworks master send ${message.from} --reply ${message.id} TEXT (or master reply ${message.id} TEXT to dismiss it without sending)` : `Act on it, then mainworks master reply ${message.id} TEXT` }));
  const stepFailureAttention = standingStepFailures(state ?? { actions: {} }).map(detail => ({ subject: 'the master loop', text: detail, next: 'Read the loop journal for the failing step and repair its cause; the alert clears on the first cycle the step succeeds' }));
  // GY-4489: three or more consecutive failed cycles raise one incident line, read from the live loop's presence when persist itself failed.
  const serverCycleFailure: string | null = unreachable ? null : await Promise.resolve().then(() => masterApi('status')).then(body => typeof body?.setup?.cycleFailure === 'string' && body.setup.cycleFailure.trim() ? body.setup.cycleFailure.trim() : null, () => null);
  const cycleFailure = cycleFailureIncident(state?.failures) ?? serverCycleFailure;
  const cycleFailureAttention = cycleFailure ? [{ subject: 'the master loop', text: cycleFailure, next: 'mainworks lead restart (or fix the failing step; the incident clears on the next completed cycle)' }] : [];
  // GY-3383: the gate record once — a held batch gate is one attention line naming the hold and its reason.
  const gateRecord = readGateRecord(gateRecordPath(root));
  const heldGateAttention = [...gateHoldAttention(gateRecord, now), ...diagnosticsAttention(gateRecord, now)];
  // GY-3450: a gate in flight whose checks have not started for five minutes, naming who holds the host's heavy-job slots.
  const gateStalled = state?.actions[gateStallKey]?.state === 'failed' ? [{ subject: 'the batch gate', text: state.actions[gateStallKey]!.detail, next: 'Free a host heavy-job slot (stop the stuck holder it names); the alarm clears once a gate check starts' }] : [];
  // GY-3438: a session using far more than its share of a saturated machine for five minutes raises the overload alarm, naming it.
  // GY-3624: the flow numbers for 6 hours, 24 hours and 7 days, and one attention line when a station's slowest tenth waits over an hour.
  const flowAnswer = await flowRead;
  const flow = 'error' in flowAnswer ? null : flowAnswer;
  const flowAttention = flow?.attention ? [flow.attention] : [];
  const heldWork = open.filter(isHeldWithReason);
  const heldKeys = new Set(heldWork.map(item => item.key));
  const notMovingBody = await notMovingRead;
  const notMoving = formatNotMovingLines(notMovingBody.notMoving.filter(item => !heldKeys.has(item.key)));
  const heldItems = notMovingBody.held.length
    ? notMovingBody.held
    : heldWork.map(item => ({ key: item.key, title: item.title, stage: item.stage, ageMs: 0, reason: item.holdReason!.trim() }));
  const held = formatHeldLines(heldItems);
  // GY-3690: one line while the owner turned the public link on and someone is invited, but the link is not public.
  const linkOff: { doing: string; lastPublic: string | null } | null = unreachable ? null : await Promise.resolve().then(() => masterApi('team-access/host')).then(body => body?.publicLinkOff ?? null, () => null);
  // GY-3850: one line while no owner is named; commits are then authored 'Mainworks'.
  const ownerAttention = unreachable ? [] : await Promise.resolve().then(() => masterApi('owner')).then(body => body && 'owner' in body && !body.owner ? [{ subject: 'commit author', text: ownerAttentionLine, next: 'It clears once the owner is named' }] : [], () => []);
  const linkAttention = linkOff ? [{ subject: 'team access', text: `${publicLinkOffLine}. ${lastPublic(linkOff.lastPublic, now)} ${linkOff.doing}`, next: 'Do what the line names if the loop cannot; it clears once the link is public' }] : [];
  const overloadAttention = overloaded(state?.sessions ?? [], now).map(session => ({ subject: session.name ?? session.unit, text: `Overload: ${overloadAlarm(session, now)}`, next: 'The session is only held to its share, not stopped; see what it runs on the Workers page' }));
  // GY-3757: the slowest database query of the last 10 minutes, by name, when it ran past 3 s.
  // GY-4490: with the server's last reconciliation tick duration, flagged when over 10 s.
  const slowRead: { slowest?: SlowQuery | null; lockHold?: LockHold | null; lastReconcile?: LastReconcile | null } = unreachable ? {} : await Promise.resolve().then(() => masterApi('slowest-query')).then(body => body ?? {}, () => ({}));
  const slowest = slowRead.slowest ?? null;
  const lastReconcile = slowRead.lastReconcile ?? null;
  const reconciliation = reconciliationLine(lastReconcile, now);
  // GY-4005: one line once the database passes 80% of its bound. GY-4408: database size and five largest event kinds.
  const databaseRead: { warning?: string | null; size?: string | null; compaction?: string; largestEventKinds?: string } | null = unreachable ? null : await Promise.resolve().then(() => masterApi('database-bound')).then(body => body ?? null, () => null);
  const databaseBound = databaseRead?.warning ?? null;
  const databaseAttention = databaseBound ? [{ subject: 'database', text: databaseBound, next: 'Do what the line names; it clears once the database is under 80% of its bound' }] : [];
  // GY-3634: the latest trial benchmark beside the median of the previous ten on the same file list, with one attention line on >25% wall regression.
  const bench = benchStatus(readBenchResults(benchResultsPath(root)));
  const remoteRuns = readRemoteShardRuns(root);
  // GY-4245: shared machine list, grouped per machine with factories; listed machines never prompt for host add.
  const listedHosts = await readHosts().catch(() => []);
  const listedMachines = new Set(listedHosts.map(host => machineName(host.target)));
  const factoriesByMachine = new Map<string, readonly string[]>(listedHosts.map(host => [machineName(host.target), host.factories ?? []]));
  const stateHosts = (state?.hosts ?? []).map(host => {
    const factories = host.local ? [] : mergeFactories(host.factories, factoriesByMachine.get(machineName(host.host)));
    return factories.length ? { ...host, factories } : host;
  });
  // GY-4070: the GitHub API calls the loop made in the last hour by source, the limit remaining from GitHub's response headers, and the slowdown of its observation polling while the hour holds the share.
  const github = state ? githubCallsSummary(state.github, master.run.githubCallSharePercent, now) : null;
  const plannerDrafts = plannerDraftAttention(open);
  return {
    // GY-3778: the empty-board alarm, when standing.
    stallAlarm: state?.actions[stallAlarmKey]?.detail ?? null,
    // GY-4000: open items that have stopped moving, oldest first, at most five plus rest count; omitted when none.
    ...(notMoving.length ? { notMoving } : {}),
    // GY-4046: items deliberately held by the Lead with a reason, shown separately from notMoving.
    ...(held.length ? { held } : {}),
    // GY-3593: when the caretaker last ran, and its result line.
    // GY-4490: the server's last reconciliation time in one line, flagged when over 10 s.
    ...(reconciliation ? { reconciliation } : {}),
    // GY-4408: database size and the five event kinds taking the most space (bytes, rows, oldest row age).
    ...(databaseRead?.size ? { database: databaseRead.size } : {}),
    ...(databaseRead?.largestEventKinds ? { largestEventKinds: databaseRead.largestEventKinds } : {}),
    // GY-4080: the last compaction run, with the rows and bytes it removed by kind.
    ...(databaseRead?.compaction ? { compaction: databaseRead.compaction } : {}),
    caretaker: state?.caretaker ? `Last ran ${formatAge(Date.parse(state.caretaker.at), now)} ago: ${state.caretaker.result}` : 'Not run yet',
    // GY-4332: when the deploy watch's last pass ran, what it saw, and whether it is stale (>10m).
    deployWatch: deployWatchStatus(controlRecord, now),
    // GY-3890, GY-4396: whether the empty-board/low-water planner is on (or off with who turned it off), and how many open planner drafts await criteria.
    planner: {
      ...(master.run.planner?.enabled === false
        ? { on: false, by: master.run.planner.by, at: master.run.planner.at }
        : { on: true }),
      draftsAwaitingCriteria: plannerDrafts.length,
    },
    // GY-4302: every remaining owner ask in one line with the reason it needs a person.
    ownerAsks: ownerAskLines({
      openHumanRequests: openHumanRequests(open, now),
      loggedOutAccounts: (fleet?.accounts ?? []).filter(account => account.enabled && account.roles.length && account.loggedIn === false && account.ineligible),
      missingCommitOwner: ownerAttention.length > 0,
      hostOwnerAdds: hostsNeedingOwnerAdd(stateHosts),
      appArmorNeeded: [...trialImageFault, ...stepFailureAttention].some(entry => /mainworks-trial|apparmor_parser/i.test(entry.text)),
      tailscaleSignIn: Boolean(linkOff && /tailscale/i.test(linkOff.doing)),
    }),
    // GY-3095: the pipeline has stopped where a role cannot launch; each line names the role, the refusal, how long it has lasted and the next command.
    // GY-3204: and each application whose versionUrl lags main or fails to answer.
    attention: [...cycleFailureAttention, ...signoffAttention(open, now), ...plannerDrafts, ...humanAttention, ...reworkCaps, ...leaseLosses, ...blockerAttention, ...drained, ...fixedLimitAttention, ...imbalanceAttention, ...growth, ...trialImageFault, ...leadRepairAttention(state), ...unconfirmedWriteAttention(state?.mergeWriter, now), ...trialFloorAttention(), ...trialMemoryAttention(), ...stopped, ...launchFailures, ...reworked, ...couldNotRunReviews, ...containedFailureAttention, ...(cursor ? reviewLaunchAttention(open, cursor, now, reviews) : []), ...(cursor ? hostCauseAttention(cursor) : []), ...backedOff, ...unlaunchableWorkerAttention(fleet), ...unspecifiedModelAttention(fleet), ...loggedOutAttention(fleet), ...wrongModelAttention(fleet), ...checkFaultAttention(fleet), ...allowanceAttention(fleet, now), ...applicationAttention(observed), ...(declarationError ? [{ subject: 'delivery.applications', text: `Applications not observed: ${declarationError}`, next: `Fix graphyard.json delivery on ${master.baseBranch}` }] : []), ...stepFailureAttention, ...messageAttention, ...fetchRefused, ...launchBackoff, ...heldGateAttention, ...outdatedShimAttention(stateHosts, listedMachines), ...benchedHostAttention(stateHosts), ...connectionResetAttention(remoteRuns), ...zeroRemoteShareAttention(remoteRuns, stateHosts), ...gateStalled, ...deployReleaseAttention(state, now), ...controlPlaneUpdateAttention(controlRecord), ...overloadAttention, ...flowAttention, ...databaseAttention, ...slowReconcileAttention(lastReconcile, now), ...slowQueryAttention(slowest, now), ...lockHoldAttention(slowRead.lockHold ?? null, now), ...linkAttention, ...ownerAttention, ...(bench?.attention ? [bench.attention] : []), ...slowPullAttention(readImagePulls()), ...repeatedFailureAttention(snapshot.work, now),
      // GY-4070: observation polling slowed at the share of the hourly GitHub limit.
      ...(github?.slowed ? [{ subject: 'GitHub API', text: github.detail!, next: 'Nothing is owed: polling speeds up as the hour drains. To give this install more of the token, mainworks lead config githubCallSharePercent=N; the rest stays for whoever shares it' }] : []), ...(report.onboarding.fault ? [{ subject: 'e2e.serve', text: `${report.onboarding.fault} Master fault: ${master.repository} is not onboarded.`, next: 'The Master must declare the real application serve and feature map on main.' }] : [])] as (Partial<StoppedRole> & Pick<StoppedRole, 'subject' | 'text' | 'next'>)[],
    // GY-3199: the control plane's own update record — the Mainworks commit this install runs, its
    // last check and last update, the step of a failed upgrade, and the staleness the daily
    // diagnostics reports (a check over a day old, or a verified commit first seen over a day ago
    // that the install still does not run). Never the managed repository's serving (GY-2955).
    controlPlaneUpdate: controlUpdate ? { ...controlUpdate, publishedVersion: await npmPublishedVersion(run) } : null,
    controlPlane: unreachable || recorded ? { reachable: !unreachable, error: unreachable ?? recorded?.error ?? null, unreachableSince: recorded?.unreachableSince ?? null, lastExitReason: recorded?.exitReason ?? null, freeDisk: recorded?.freeDisk ?? null, restartedAt: recorded?.restartedAt ?? null, restart: recorded?.restart ?? null } : { reachable: true },
    serving,
    applications,
    ...(declarationError ? { applicationsError: declarationError } : {}),
    // GY-3101: the stalled-yard alert. On, with the stop it last recorded; off names itself, because no run.alertUrl is configured.
    alerts: master.run.alertUrl
      ? { on: true, url: master.run.alertUrl, minutes: alertMinutesOf(master.run), stoppedAt: state?.alerts.stoppedAt ?? null, lastAlertAt: state?.alerts.lastAlertAt ?? null }
      : { on: false },
    // GY-3122, GY-3743: coordinator free disk, 24h change and the five largest kinds of Mainworks disk use (plus shortage fields when below the floor).
    diskHeadroom: diskHeadroomSummary(state?.diskHeadroom ?? null, state?.diskUse ?? null),
    heavyDrain: drain,
    // GY-3447: who holds the host's heavy-job slots (trials, gates, whole suites, deploy builds) and the limit they share.
    // GY-3528: the budget across this machine and every ready host, and each machine's load, one line each; GY-3704: with its last check fallback.
    heavyJobs: await (async () => {
      const live = await liveSlots(heavyJobsDirectory());
      return { limit: heavyJobLimit(heavyJobsDirectory()), budget: budgetLine(heavyJobBudget(heavyJobsDirectory()).machines), machines: hostFallbackLines(root, factoriesByMachine), trials: trialPlacementLines(heavyJobsDirectory(), live), holders: slotHolders(heavyJobsDirectory(), live), heatFallbacksLastHour: heatFallbacksInLastHour(readHeatFallbacks(root), now) };
    })(),
    // GY-3694: heads waiting for or running a merge trial against twice the available trial slots (local heavy-job limit plus ready hosts).
    testQueue: testQueueStatus(open, state?.mergeWriter, state?.hosts, now),
    // GY-3446: the temporary limits standing now, each with the time it reverts to the default; null once expired or never set.
    temporaryLimits: { trialCap: standing(master.run.trialCap), launchHotCelsius: standing(master.run.launchHotCelsius), hostHeavyJobs: strictCap ? { value: strictCap.limit, until: strictCap.until, by: strictCap.requestedBy } : null },
    // GY-3348: the host's CPU as the loop last read it — pressure (avg60) and steal percent, the
    // same figures the Workers page shows, with the hottest CPU sensor (GY-3373) — and the one
    // waiting line while launches are held; GY-3401: each new session's test budget and the trial cap.
    cpuPressure: state?.cpuPressure
      ? { at: state.cpuPressure.at, avg60: state.cpuPressure.avg60, steal: state.cpuPressure.steal, celsius: state.cpuPressure.celsius,
        // GY-3532: the latest package sample beside the 120 s mean the heat rule compares (null under 4 samples).
        ...((heat) => ({ latestCelsius: heat?.latest ?? null, meanCelsius: heat?.mean ?? null }))(heatReading(state.cpuPressure.samples)),
        waiting: cpuWaiting(state), testBudget: state.cpuPressure.testBudget, trialCap: state.cpuPressure.trialCap }
      : null,
    // GY-3438: every live agent session with its CPU and memory use beside its fair share, as the loop last read its cgroup.
    sessionUsage: (state?.sessions ?? []).map(session => ({ session: session.name ?? session.unit, use: sessionFigures(session), overSince: session.overSince })),
    // GY-3190: the latest daily report of what the loop's sweeps stopped or removed, and the disk Mainworks's leftovers hold.
    // GY-3691: with the working copies' disk use as the loop last read it.
    leftovers: state && (state.leftovers.report || state.leftovers.worktreeDisk) ? { ...state.leftovers.report, worktreeDisk: state.leftovers.worktreeDisk } : null,
    loop: loop ? { state: loop.liveness.state, detail: loop.liveness.detail, cycle: loop.cycle, steps: loop.metrics?.steps ?? null } : { state: 'absent', detail: 'The loop cursor cannot be read' },
    // The loop's own master session (GY-2949): working / idle / `limited until T` while the account hold stands / absent.
    // GY-4194: nextHeartbeat shows the next Lead heartbeat time (or paused when no work can move) in one line.
    masterSession: { ...masterSummary(session ?? emptyMasterSession(), now, masterAgent, masterScreen), nextHeartbeat: nextHeartbeatLine(session ?? emptyMasterSession(), open, master.run.masterHeartbeatMinutes, now), screenError },
    delivery: stalled.length ? { state: 'stalled', reason: stalled.map(cause => cause.detail).join('\n'), nextAction: stalledDeliveryAction }
      : { state: state?.mergeWriter.inFlight ? 'validating' : 'no shared base failure', reason: null, nextAction: null },
    deliverySpeed: deliverySpeed(merged, open, now),
    flow: flow ? {
      '6h': { ...flow['6h'], starvedShare: starvedShare(state?.supplyHistory ?? [], 6, now) },
      '24h': { ...flow['24h'], starvedShare: starvedShare(state?.supplyHistory ?? [], 24, now) },
      '7d': flow['7d'],
      onboarding: flow.onboarding,
    } : null,
    flowError: 'error' in flowAnswer ? flowAnswer.error : null,
    // GY-3763: the server computes flow at most once a minute; this is how old the numbers above are.
    flowAgeSeconds: flow?.ageSeconds ?? null,
    // GY-3418: the host's busy CPU-seconds per merged item over the last 7 days, with the target: half the first measured day's figure.
    cpuPerMergedItem: cpuPerMergedItem(state?.cpuSeconds?.days ?? {}, mergedAt, now),
    // GY-3634: the latest trial benchmark beside the median of the previous ten on the same file list.
    bench: bench ? { latest: bench.latest, median: bench.median, wallChangePercent: bench.wallChangePercent, cpuChangePercent: bench.cpuChangePercent } : null,
    workerVerifications: snapshot.workerVerifications ?? [],
    items: open.map((item, index) => itemLine(item, now, launched[index])),
    ...(personalScopes > 0 ? { personalScopes: `${personalScopes} items in personal scopes` } : {}),
    mergeWriter: (({ queue, inFlight, inFlights, lastMergeAt, untrialledLandings, refusals, serveRevert, trials, stepMedians, pushHold }) => ({ queue, inFlight, ...(inFlights ? { inFlights } : {}), lastMergeAt,
      // GY-4020: the pushes a pending batch gate revert holds, and why.
      ...(pushHold ? { pushHold } : {}),
      // GY-3881: landings that went onto a moved tip without a second trial.
      untrialledLandings: untrialledLandings ?? 0, trials: trials ?? [], stepMedians: stepMedians ?? {}, lastRefusal: refusals.at(-1) ?? null,
      // GY-2990: a revert that failed its own trial is held here, with the serve and reason that held it.
      serveRevert: serveRevert?.held ?? null }))(mergeWriterSummary(state?.mergeWriter, now)),
    trialTests,
    // GY-3412: test shards run on other hosts over the last 20 trials — the share run remotely, trial
    // wall time, waits while a host idled, this machine's peak CPU temperature and each host's latest probe (GY-3517).
    remoteShards: remoteShardSummary(remoteRuns, stateHosts.length ? stateHosts : undefined, listedMachines, factoriesByMachine, now),
    // GY-3750: over the last 20 item trials, the median shares of reachable and of all test files the trial selected.
    // GY-3840: with how many failing test files the last 20 release checks caught that no item trial of their batch selected.
    testSelection: ((runs) => { const summary = testSelectionSummary(runs); return { ...summary || {}, missedByNarrowing: missedByNarrowing(gateRecord?.sweeps ?? [], runs) }; })(readTestSelections(root)),
    // GY-3838: the five slowest test files over the last 20 merge trials and release checks, by median seconds.
    // GY-4285: beside it, the files that most often sat on the shard that finished last and each trial's last shard.
    ...(timings => ({
      slowestTrialFiles: timings.length ? { trials: timings.length, files: slowestTrialFiles(timings) } : null,
      trialCriticalPath: trialCriticalPath(timings),
    }))(readTrialTimings(root)),
    // GY-3119: the batch gate on main — the verified commit that serves, the gate in flight with its current step, the last run's outcome with its reason or failing check (GY-3141), a held batch and the revert rate over the last 20 merges.
    batchGate: gateSummary(gateRecord),
    // GY-4116: the deploy commands run for the latest verified commit: each run's commit, times, exit and masked output tail, or the line naming what to add.
    deploys: gateRecord?.deploy ? { lines: deployLines(gateRecord.deploy), runs: gateRecord.deploy.runs } : null,
    // GY-3833: non-blank lines in src/ and tests/ at the latest verified commit, with the seven-day change.
    codeSize: codeSizeSummary(gateRecord),
    // GY-4070: the loop's GitHub API calls in the last hour by source, the limit remaining, and the slowdown of its observation polling at the share.
    github,
    // GY-3399: the week's reverts beside the week's gates removed (lessons turned into code), with their items.
    thisWeek: await thisWeekReport(root, now),
    // GY-3146: what the latest verified batch changed and how to try it.
    releaseNote: latestReleaseNote(releaseNotesPath(root)),
    // GY-3285: worker sessions running of the number the registry worker role allows (master workers N sets it).
    // GY-3499: what each account has left, one plain sentence each.
    accounts: accountAllowances(fleet, now),
    workers: `${sessions.filter(session => session.kind === 'implementation').length}/${workersAllowed(master, workerFleet(fleet))}`,
    sessions,
    // GY-3405: the latest sessions that ran on an added host, running or ended: which item, where, and how it stands.
    remoteSessions: remoteWorkerRuns(root).slice(0, 10),
    // GY-4004: builder sessions running on each host open to sessions, of its room, and on this machine; GY-4062: why one opened to sessions takes none, as the loop last read it; GY-4245: drop host add prompts for listed machines.
    builderSessions: builderSessionCounts(runningWorkerPlaces(root), await Promise.all(listedHosts.map(async host => {
      const rawTakesNone = stateHosts.find(reading => machineName(reading.host) === machineName(host.target))?.takesNone;
      const takesNone = rawTakesNone ? stripHostAdd(rawTakesNone) : undefined;
      return { ...host, sessionCooldown: await sessionCooldown(host.target), ...(takesNone ? { takesNone } : {}) };
    }))),
    // GY-4131: each review running now and where: its build machine, or null on this machine.
    reviewSessions: runningReviewPlaces(root),
    freeWorkers: health.filter(entry => entry.healthy).map(entry => entry.profile.name),
  };
}
/** GY-4121: each host cause once, with how many items it blocks and the operator's one-line fix. */
export const hostCauseAttention = (cursor: Pick<DispatchCursor, 'hostCauses' | 'failures'>) => standingHostCauses(cursor).map(cause => ({ subject: 'this host',
  text: `${cause.key[0]!.toUpperCase()}${cause.key.slice(1)} blocks ${cause.items.length} item${cause.items.length === 1 ? '' : 's'} (${cause.items.join(', ')}); their retries are paused`,
  next: cause.tool ? `${cause.fix}, or mainworks master host-causes clear once fixed` : cause.fix }));
/** GY-4490: the server's last reconciliation time in one line, flagged when it exceeds 10 seconds. */
export interface LastReconcile { at: string; ms: number }
export const slowReconcileBoundMs = 10_000;
export const reconciliationLine = (last: LastReconcile | null, now: number): string | null => {
  if (!last || !Number.isFinite(last.ms)) return null;
  const duration = last.ms >= 1000 ? `${(last.ms / 1000).toFixed(1)} s` : `${Math.round(last.ms)} ms`;
  return `Last reconciliation: ${duration} (${formatAge(Date.parse(last.at), now)} ago)${last.ms > slowReconcileBoundMs ? ' — slow, over 10 s bound' : ''}`;
};
export const slowReconcileAttention = (last: LastReconcile | null, now: number) =>
  last && last.ms > slowReconcileBoundMs
    ? [{ subject: 'reconciliation', text: `The server's last reconciliation took ${(last.ms / 1000).toFixed(1)} s (${formatAge(Date.parse(last.at), now)} ago), over the 10 s bound`,
      next: 'Check CPU contention on the control-plane host; trial containers and builder sessions must run at lower priority than the server' }]
    : [];
/** GY-3757: one line naming the slowest database query of the last 10 minutes, when the server reports one past 3 s. */
export const slowQueryAttention = (slowest: SlowQuery | null, now: number) => slowest ? [{ subject: 'database',
  text: `The slowest database query of the last 10 minutes took ${(slowest.ms / 1000).toFixed(1)} s, ${formatAge(slowest.at, now)} ago${slowest.caller ? `, asked by ${slowest.caller}` : ''}: ${slowest.name}`,
  next: 'File a fix for the query it names if it repeats' }] : [];
/** GY-3799: one line naming the longest coordination-lock hold of the last 10 minutes, when one held it 1 s or more. */
export const lockHoldAttention = (hold: LockHold | null, now: number) => hold ? [{ subject: 'database',
  text: `The longest coordination-lock hold of the last 10 minutes was ${(hold.ms / 1000).toFixed(1)} s, ${formatAge(hold.at, now)} ago, by ${hold.name}`,
  next: 'File a fix moving its slow work out of the transaction if it repeats' }] : [];
/**
 * GY-3421: an item whose review request the loop could not launch — every launch refused, its
 * attempts spent, or reviewer capacity exhausted — one line naming the item, why no reviewer is
 * eligible and what would make one eligible. GY-3729: none while a reviewer session is live on the
 * item's current head — the same pending record master review refuses a second launch for.
 */
export function reviewLaunchAttention(open: readonly Work[], cursor: Pick<DispatchCursor, 'failures' | 'abandoned' | 'capacity'> & Partial<Pick<DispatchCursor, 'hostCauses'>>, now: number, reviews: readonly ReviewRecord[] = []) {
  const capacity = cursor.capacity.review && Date.parse(cursor.capacity.review.recheckAt) > now ? cursor.capacity.review : null;
  return open.flatMap(item => {
    const request = liveReviewRequest(item);
    const live = reviews.some(record => record.state === 'pending' && record.key === item.key && !staleReviewReason(record, [...open]));
    // GY-4121: a refusal for a standing host cause is named once, on the cause's own line.
    if (request && cursor.hostCauses?.[cursor.failures[request.id]?.hostCause ?? '']) return [];
    const reason = request && !live && ((cursor.abandoned[request.id] ?? cursor.failures[request.id])?.reason ?? capacity?.reason);
    return reason ? [{ subject: item.key, text: `${item.key}'s review of ${request.sha.slice(0, 12)} has no reviewer: ${reason}`,
      next: `Make a reviewer account eligible — log it in, wait for its reset, or add one to the reviewer role (mainworks master registry role set reviewer ACCOUNT[,ACCOUNT…] --reason R) — then mainworks master review ${item.key}` }] : [];
  });
}
/** GY-3441: each enabled account serving a role that is held as not logged in, with why, so a skipped reviewer is named. */
/** The registry as the worker count reads it: the view's roles under their role names. */
const workerFleet = (fleet: FleetView | null) => fleet?.roles ? { runtimes: fleet.runtimes ?? [], accounts: fleet.accounts ?? [], roles: fleet.roles.map(role => ({ ...role, name: role.role })) } : null;
/** GY-3730: one attention line naming the worker accounts no worker launch can start; they are not counted as workers. */
const unlaunchableWorkerAttention = (fleet: FleetView | null) => { const fleetView = workerFleet(fleet), line = fleetView && unlaunchableLine(workerAccounts(fleetView).unlaunchable);
  return line ? [{ subject: 'workers', text: line, next: unlaunchableNext }] : []; };
export const loggedOutAttention = (fleet: Pick<FleetView, 'accounts'> | null) => (fleet?.accounts ?? []).filter(account => account.enabled && account.roles.length && account.loggedIn === false && account.ineligible).map(account =>
  ({ subject: `account ${account.name}`, text: `${account.ineligible} — skipped for ${account.roles.map(entry => entry.role).join(', ')}`, next: `Log ${account.name} in again; the hold lifts when its probe reads the new login, or clear it with mainworks master registry account quota ${account.name} available --reason R` }));
/** GY-3499: `NAME: about 24% of this week left, back Sun 22 Nov 05:00`, one line per account. */
export const accountAllowances = (fleet: Pick<FleetView, 'accounts'> | null, now: number) => (fleet?.accounts ?? []).map(account => `${account.name}: ${allowanceSentence(account.usage, now)}`);
/** GY-3499: each account with live sessions past 80% of a window; the row goes once the window resets or a reading drops under 80%. */
export const allowanceAttention = (fleet: Pick<FleetView, 'accounts'> | null, now: number) => (fleet?.accounts ?? []).flatMap(account => { const row = allowanceWarning(account, now); return row ? [row] : []; });
/** GY-3596: each enabled account caught running a model other than its own, naming both. */
export const wrongModelAttention = (fleet: Pick<FleetView, 'accounts'> | null) => (fleet?.accounts ?? []).filter(account => account.enabled && account.quota === 'broken' && account.reason?.startsWith('ran on ')).map(account =>
  ({ subject: `account ${account.name}`, text: `${account.name} ${account.reason}; it takes no new session`, next: `Make ${account.name} run ${account.model}, or register the model it runs; its next live check, within 30 minutes, clears the hold` }));
/** GY-3788: each enabled account whose live check hit its own environment fault, recorded once as attention while leaving the account usable. */
export const checkFaultAttention = (fleet: Pick<FleetView, 'accounts'> | null) => (fleet?.accounts ?? []).filter(account => account.enabled && account.fault).map(account =>
  ({ subject: `account ${account.name}`, text: `${account.name}: ${account.fault}`, next: `Fix the live check environment for ${account.name}; the account stays usable and its next passing check clears this` }));
/** GY-4302: every remaining owner ask in one plain line with the reason it needs a person. */
export function ownerAskLines(input: {
  openHumanRequests: readonly { work: string; request: { kind: string; ask?: string | null; needed: string } }[];
  loggedOutAccounts: readonly { name: string; roles: readonly { role: string }[] }[];
  missingCommitOwner: boolean;
  hostOwnerAdds?: readonly { host: string; machine: string; command: string }[];
  appArmorNeeded?: boolean;
  tailscaleSignIn?: boolean;
}): string[] {
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const lines: string[] = [];
  for (const row of input.openHumanRequests) {
    const reason = (humanDecisionLabel as Record<string, string>)[row.request.kind] ?? row.request.kind;
    lines.push(oneLine(`${row.work}: ${humanAsk(row.request)} (needs a person: ${reason})`));
  }
  for (const account of input.loggedOutAccounts) {
    const roles = account.roles.map(entry => entry.role).join(', ');
    lines.push(oneLine(`${account.name}: log in again${roles ? ` for ${roles}` : ''} (needs a person: account credential)`));
  }
  if (input.missingCommitOwner) {
    lines.push(oneLine(`Commit author: ${ownerAttentionLine} (needs a person: owner identity)`));
  }
  for (const entry of input.hostOwnerAdds ?? []) {
    lines.push(oneLine(`${entry.machine}: run ${entry.command} once to update its old helper (needs a person: sudo password once)`));
  }
  if (input.appArmorNeeded) {
    lines.push(oneLine(`Trial AppArmor profile: rerun mainworks up to load mainworks-trial (needs a person: sudo password once)`));
  }
  if (input.tailscaleSignIn) {
    lines.push(oneLine(`Team access: sign in to Tailscale on this machine so the public link serves (needs a person: Tailscale account credential)`));
  }
  return lines;
}

/** GY-3302: each enabled account serving a role whose model names no concrete id runs its runtime's default, perhaps a free model. */
export const unspecifiedModelAttention = (fleet: Pick<FleetView, 'accounts'> | null) => (fleet?.accounts ?? []).filter(account => account.enabled && account.roles.length).flatMap(account => {
  const text = unspecifiedModel(account);
  return text ? [{ subject: `account ${account.name}`, text, next: `mainworks master registry model set ${account.model} --id ID --reason REASON names the model it runs` }] : [];
});
