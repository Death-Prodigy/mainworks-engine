import { caretakerStep } from './caretaker.js';
import { WorkerSandboxError } from '../worker-sandbox.js';
import type { RuntimeSession } from '../model/sessions.js';
import { sessionAgents } from '../session-inventory.js';
// Concern: one coordination cycle — snapshot, close, dispatch, merge writer, persist, in that order.
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { dataDirectory } from '../install/worktree-root.js';
import { sessionName } from '../session-name.js';
import { observationWindowHold, type Work } from '../model/work.js';
import { parkedOnHuman } from '../model/human-request.js';
import { formatDuration } from '../model/duration.js';
import type { MasterConfig, WorkerProfile } from '../master/profiles.js';
import { workersAllowed } from '../master/worker-pool.js';
import { assertDispatchable, HeadlessWorkerExit, workerRunHandle, type WorkerRun } from '../master/dispatch.js';
import { providerLimit, type ExhaustionSignal } from '../model/capacity.js';
import { endedRuntimeStates } from '../model/sessions.js';
import { checkoutTrustLine, type CheckoutTrustFleet } from '../harness.js';
import { detectRuntimeExhaustion } from '../master/runtime-prompt.js';
import { dispatchSort, inPipeline, resourceConflicts, sharedPlannedTestFiles, sharedResources } from '../coordination.js';
import { capacityRefusal } from '../fleet.js';
import type { CoordinationRounds } from '../server/work-view.js';
import { masterCauses, masterCausePrompt, messageCauses, notMovingWakeRepeatMs, unclaimedAttention, type MasterCause } from './master-stalled-delivery.js';
import { accountNames, advanceFailureRuns, diagnosisSection, failureHeld, normalizeFailureReason, repeatingItems } from './repeated-failure.js';
import { reworkCapHeld, reworkCapLabel } from '../model/rework-ground.js';
import { captureConversation } from '../master/conversation.js';
import { masterHandover } from '../master/master-session.js';
import { stableCliPath } from '../install/cli-release.js';
import { herdrWorkspaceOf } from '../master/herdr.js';
import { launchGraceMs, liveSessions } from '../model/registry-sessions.js';
import { paneAlreadyGone } from '../request-settlement.js';
import { actionDetailMax, actionLine, cycleMetricsSchema, emptyMasterSession, type DaemonAction, type DaemonActionKind, type DaemonState, type MasterSessionState, message, pruneDaemonState, storeAction, touchStanding } from './state.js';
import { basename } from 'node:path';
import { dispatchKey, reconcilePendingActions } from './reconcile.js';
import { neededRework, reworkKey } from './rework.js';
import { dueHumanProofs } from '../model/human-proof.js';
import { hotspots } from './hotspots.js';
import { settledPurpose } from '../model/session-state.js';
import { hostCauseRefusal, loopOwnedRefusal, ownerHoldRefusal } from '../model/loop-owned.js';
import { hostShimDigest } from '../host-shim.js';
import { skipHostHelperUpdate } from '../hosts.js';
import { attemptClaimedAt, attemptProgressFresh, attemptProgressWindowMs } from '../model/attempt-bound.js';
import { attemptBoundMs, attemptCeilingMs, boundMinutes } from '../master/attempt-bound.js';
import { backedOffAccounts, canaryOffer, canaryVerdict, profileHealth, recordLaunchFailure } from './sessions.js';
import { pinnedInstall, repinRuntime, type AgentRegistry, type CanaryOffer } from '../model/registry.js';
import { type DaemonEffects, record } from './effects.js';
import { mergeWriterStep, snapshotLedger } from './cycle-merge-writer.js';
import type { MergeWriterState } from './merge-writer-state.js';
import { awaitsMerge } from '../model/merge-queue.js';
import { heavyJobLimit, heavyJobsDirectory, readHeavyDrain } from '../master/verification-slots.js';
import { batchGateStep } from './cycle-batch-gate.js';
import { benchStep } from '../bench.js';
import { lessonsToCode } from './lessons-to-code.js';
import { workerLaunchHealth, earlyExitKey } from './worker-launch-health.js';
import { actionStallDelay, actionStallThreshold } from '../model/action-progress.js';
import { syncProjectMemory } from '../project-memory.js';
import { reconcileMasterMemory } from '../model/project-memory.js';
import { diskHeadroomStep, noteReclaimSkip } from './disk-headroom.js';
import { cpuPressureStep, cpuWaiting, heatClear, sessionUsageStep } from './cpu-pressure.js';
import { causeCleared, environmentCause } from './environment-blockers.js';
import { leftoversStep, tallyLeftovers } from './leftovers.js';
import { yardAlertStep } from './yard-alerts.js';
import { deliveryAlertStep } from './delivery-alerts.js';
import { recordStallAlarm, stallAlarm } from './stall-alarm.js';
import { plannerStep } from './planner.js';
import { isReadyOrReleasedUnclaimed, recordSupplyReading } from './supply-history.js';
import { controlPlaneStep } from './control-plane.js';
import { leadRepairStep } from './lead-repair.js';
import { reworkWorktreePath } from '../cli/workspace-worktree.js';

/** How many session launches the launcher runs at once when master.json sets no `run.launchConcurrency` (GY-616). */
export const defaultLaunchConcurrency = 3;
/** The cycle's steps, in order: the cycle record names exactly these. */
export const cycleSteps = ['snapshot', 'close', 'dispatch', 'merge writer', 'persist'] as const;
export type CycleStep = typeof cycleSteps[number];
/** GY-3293: consecutive equal step failures before raising a standing operator attention line. */
export const stepFailureThreshold = 10;
/** The cursor key of one step's standing repeated-failure line. */
export const stepFailureKey = (step: string) => `step-failure:${step}`;
const stepRunningKey = (step: string) => `step-running:${step}`;
const stuckStepBoundMs = 10 * 60_000;
const runningSteps = new WeakMap<DaemonState, Map<CycleStep, { startedAt: number; stuck?: NodeJS.Timeout }>>();
/** Standing step-failure and still-running lines on the cursor, newest first. */
export const standingStepFailures = (state: Pick<DaemonState, 'actions'>) =>
  Object.entries(state.actions).filter(([key, action]) => (key.startsWith('step-failure:') || key.startsWith('step-running:')) && action.state === 'failed')
    .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at)).map(([, action]) => action.detail);
/** GY-3605: how long the dispatch step waits the dispatcher's tick out; a slower tick runs on beside the cycle. */
export const tickWaitMs = 10_000;
/** The one timeout every step runs under. */
export const stepTimeoutMs = (config: Pick<MasterConfig, 'run'>) => Math.max(60_000, config.run.intervalSeconds * 2_000);
/** The key the master session's launch is handed to the launcher under. */
export const masterLaunchKey = 'master:launch';
const masterFailoverKey = 'master:failover';
/** GY-3336: consecutive identical master-launch failures before backing off (1 min doubling, cap 15 min) with one standing line. */
export const masterLaunchBackoffAfter = 3;
export const masterLaunchRetryMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - masterLaunchBackoffAfter), 15 * 60_000);
/** GY-3519: two identical master launch failures on one account hold that account unusable for an hour. */
const masterAccountFailoverAfter = 2;
const masterAccountHoldMs = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const masterKey = (config: Pick<MasterConfig, 'forPerson'>, base: string) => config.forPerson ? `${base}:${config.forPerson}` : base;
const sessionEpoch = (session: { id: string; epoch?: number | null }) => session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1]);
const masterLaunchFailureReason = (error: unknown) =>
  normalizeFailureReason(message(error).replace(/\bin pane\s+\S+/g, 'in pane'));
const activeUnusableAccounts = (master: DaemonState['master'], now: number) =>
  Object.fromEntries(Object.entries(master.unusableAccounts ?? {}).filter(([, entry]) => Date.parse(entry.until) > now));

/** The session launcher beside the cycle (GY-616): runs up to `concurrency` launches at once, never two under one key, holding their profiles until settled. */
export class Launcher {
  private readonly queue: { key: string; body: (sink: DaemonAction[]) => Promise<void> }[] = [];
  private readonly flying = new Map<string, string[]>();
  private readonly reports: DaemonAction[] = [];
  private readonly waiters: (() => void)[] = [];
  private running = 0;
  constructor(public concurrency: number = defaultLaunchConcurrency) {}
  submit(key: string, holds: string[], body: (sink: DaemonAction[]) => Promise<void>) {
    if (this.flying.has(key)) return false;
    this.flying.set(key, holds);
    this.queue.push({ key, body });
    this.pump();
    return true;
  }
  busy(key: string) { return this.flying.has(key); }
  keys() { return [...this.flying.keys()]; }
  held() { return new Set([...this.flying.values()].flat()); }
  get pending() { return this.flying.size; }
  drain() { return this.reports.splice(0); }
  idle() { return this.flying.size ? new Promise<void>(resolve => this.waiters.push(resolve)) : Promise.resolve(); }
  private pump() {
    while (this.running < Math.max(1, this.concurrency) && this.queue.length) {
      const { key, body } = this.queue.shift()!, sink: DaemonAction[] = [];
      this.running += 1;
      void Promise.resolve().then(() => body(sink)).catch(() => undefined).finally(() => {
        this.running -= 1;
        this.flying.delete(key);
        this.reports.push(...sink);
        if (!this.flying.size) for (const resolve of this.waiters.splice(0)) resolve();
        this.pump();
      });
    }
  }
}

/** What every step of one cycle reads. */
export interface Cycle {
  config: MasterConfig; state: DaemonState; effects: DaemonEffects; now: () => number;
  snapshot: Awaited<ReturnType<DaemonEffects['snapshot']>>; clock: number;
  herdr: { agents: RuntimeSession[]; available: boolean };
  credentials: Awaited<ReturnType<DaemonEffects['credentials']>>;
  performed: DaemonAction[]; launcher: Launcher; reservedProfiles: Set<string>;
  /** GY-3225: roles whose launches this cycle's checkout-trust check refuses; absent when none. */
  checkoutTrustRefused?: ReadonlySet<string>;
  buildersPaused?: boolean;
  /** The loop's journal line writer: steps that settle beside the cycle log through it (GY-3141). */
  log: (line: string) => void;
}

/**
 * One coordination cycle: snapshot, close, dispatch, merge writer, persist. Each step runs under one
 * timeout; only snapshot failure fails the cycle. Settled steps touch the lock heartbeat (GY-3341).
 */
export async function runCycle(config: MasterConfig, state: DaemonState, effects: DaemonEffects, now: () => number = Date.now, launcher?: Launcher, log: (line: string) => void = line => console.error(line), progress?: () => void, stuckBoundMs: number | ((step: CycleStep) => number | undefined) = stuckStepBoundMs) {
  const own = !launcher, launches = launcher ?? new Launcher(Number.POSITIVE_INFINITY);
  if (!own) launches.concurrency = config.run.launchConcurrency ?? defaultLaunchConcurrency;
  const steps: CycleStep[] = [], timeoutMs = stepTimeoutMs(config), stalled: string[] = [];
  const persistQuietly = () => { void effects.persist(state).catch(() => {}); };
  const storeStepAttention = (key: string, detail: string, at: string) =>
    storeAction(state, key, { kind: 'attention', work: null, principal: null, state: 'failed', detail, attempts: 1, epoch: null, cycle: state.cycle, at });
  const settled = () => {
    if (state.lock) state.lock = { ...state.lock, heartbeatAt: iso(now()) };
    persistQuietly();
    progress?.();
  };
  /** GY-3293: fold one step's outcome into its run of equal failures; raise/clear the threshold's standing line. */
  const noteStep = (name: CycleStep, error?: unknown) => {
    const key = stepFailureKey(name);
    if (error === undefined) {
      if (!state.stepFailures[name] && !state.actions[key]) return;
      delete state.stepFailures[name];
      delete state.actions[key];
      persistQuietly();
      return;
    }
    const reason = message(error).slice(0, 1000), at = iso(now()), prior = state.stepFailures[name];
    const same = !!prior && normalizeFailureReason(prior.reason) === normalizeFailureReason(reason);
    const run = { step: name, reason, count: same ? prior.count + 1 : 1, at };
    state.stepFailures[name] = run;
    if (run.count < stepFailureThreshold) return;
    const detail = `The loop's ${name} step failed the same way ${stepFailureThreshold} consecutive cycles: ${message(error)}`.slice(0, actionDetailMax);
    if (state.actions[key]?.state === 'failed' && state.actions[key].detail === detail) touchStanding(state, key, at);
    else { log(actionLine(state.cycle, storeStepAttention(key, detail, at))); persistQuietly(); }
  };
  const running = runningSteps.get(state) ?? (() => { const map = new Map<CycleStep, { startedAt: number; stuck?: NodeJS.Timeout }>(); runningSteps.set(state, map); return map; })();
  const step = async <T>(name: CycleStep, body: () => Promise<T>): Promise<T | undefined> => {
    const boundMs = (typeof stuckBoundMs === 'function' ? stuckBoundMs(name) : stuckBoundMs) ?? stuckStepBoundMs;
    const runningKey = stepRunningKey(name), prior = running.get(name);
    const runningLine = (since: string) => `The loop's ${name} step is still running since ${since}; skipping it until it settles`;
    const exitStuck = (since: string) => { log(`[mainworks-master] cycle ${state.cycle}: the ${name} step has been running since ${since} and never settled; exiting`); process.exit(1); };
    if (prior) {
      const since = iso(prior.startedAt);
      if (now() - prior.startedAt >= boundMs) exitStuck(since);
      const detail = runningLine(since);
      storeStepAttention(runningKey, detail, since);
      log(`[mainworks-master] cycle ${state.cycle}: ${detail}`);
      if (name === 'snapshot') throw new Error(detail);
      return undefined;
    }
    delete state.actions[runningKey];
    steps.push(name);
    const startedAt = now(), since = iso(startedAt), entry: { startedAt: number; stuck?: NodeJS.Timeout } = { startedAt };
    const checkStuck = () => { const left = boundMs - (now() - startedAt); if (left > 0) (entry.stuck = setTimeout(checkStuck, left)).unref?.(); else exitStuck(since); };
    (entry.stuck = setTimeout(checkStuck, boundMs)).unref?.();
    running.set(name, entry);
    let timer: NodeJS.Timeout | undefined, timedOut = false;
    const work = Promise.resolve().then(body).finally(() => { clearTimeout(entry.stuck); running.delete(name); if (state.actions[runningKey]) { delete state.actions[runningKey]; persistQuietly(); } });
    work.catch(() => {});
    try {
      const value = await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; stalled.push(name); reject(new Error(`it ran past its ${Math.round(timeoutMs / 1000)}s timeout`)); }, timeoutMs); timer.unref?.(); })]);
      settled();
      noteStep(name);
      return value;
    } catch (error) {
      if (timedOut) storeStepAttention(runningKey, runningLine(since), since);
      settled();
      noteStep(name, error);
      if (name === 'snapshot') throw error;
      log(`[mainworks-master] cycle ${state.cycle}: the ${name} step failed and runs again next cycle: ${message(error)}`);
      return undefined;
    } finally { clearTimeout(timer); }
  };

  const read = (await step('snapshot', async () => {
    const [snapshot, herdr] = await Promise.all([effects.snapshot(), Promise.resolve(effects.inventory ? effects.inventory().then(inventory => ({ agents: sessionAgents(inventory), available: inventory.available })) : effects.herdr ? effects.herdr() : effects.agents()).then(read => Array.isArray(read) ? { agents: read, available: true } : read)]);
    return { snapshot, herdr, credentials: await effects.credentials(config.workers) };
  }))!;
  const observed = Date.parse(read.snapshot.now), clock = Number.isFinite(observed) ? observed : now();
  const performed: DaemonAction[] = launches.drain();
  // A launch still in flight settles its own `started` entry; any other one is a restart's leftover, reconciled against the snapshot.
  const inFlight = launches.keys().flatMap(key => state.actions[key]?.state === 'started' ? [[key, state.actions[key]] as const] : []);
  for (const [key] of inFlight) delete state.actions[key];
  performed.push(...reconcilePendingActions(state, read.snapshot.work, clock));
  for (const [key, action] of inFlight) state.actions[key] = action;
  const cycle: Cycle = { config, state, effects, now, ...read, clock, performed, launcher: launches, reservedProfiles: launches.held(), log };

  if (!config.forPerson) await step('close', () => closeStep(cycle));
  caretakerStep(cycle);
  await step('dispatch', async () => {
    await dispatchStep(cycle);
    if (!config.forPerson) for (const person of config.people ?? []) {
      const scopedConfig = { ...config, forPerson: person, masterAgentName: sessionName(config.masterAgentName, person) };
      state.personalMasters[person] ??= emptyMasterSession();
      const scopedState = { ...state, get master() { return state.personalMasters[person]; }, set master(value) { state.personalMasters[person] = value; } };
      await dispatchStep({ ...cycle, config: scopedConfig, state: scopedState, effects: { ...effects, release: undefined, dispatchTick: undefined, masterSession: effects.personalMasterSession?.(scopedConfig), persist: () => effects.persist(state) } });
    }
  });
  // GY-3119, GY-3634: batch gate and trial benchmark start beside the cycle once the merge writer's step ran.
  if (!config.forPerson) await step('merge writer', () => mergeWriterStep(cycle).then(() => batchGateStep(cycle)).then(() => { benchStep(cycle); }));
  if (own) { await launches.idle(); performed.push(...launches.drain()); }
  await step('persist', async () => {
    if (effects.recordedMasterMemory) state.projectMemory = reconcileMasterMemory(state.projectMemory, await effects.recordedMasterMemory());
    if (!config.forPerson) await lessonsToCode(state.projectMemory, read.snapshot.work, clock, effects.mergeWriter?.createWork, log);
    state.projectMemory = await syncProjectMemory({ existing: state.projectMemory, work: read.snapshot.work, now: clock });
    if (!config.forPerson) {
      await yardAlertStep(cycle);
      await deliveryAlertStep(cycle);
      await leadRepairStep(cycle, { background: true });
      await controlPlaneStep(cycle, stalled);
      await leftoversStep(state, clock, effects.leftoverDisk, log);
      await effects.usage?.(state.master.continuity?.current ?? null).catch(error => log(`[mainworks-master] token usage was not reported and is reported again: ${message(error)}`));
    }
  });
  const metrics = cycleMetricsSchema.parse({ cycle: state.cycle, at: iso(clock), open: read.snapshot.work.filter(item => item.stage !== 'done').length, actions: performed.length, steps });
  state.metrics.push(metrics);
  state.cycle += 1;
  state.lastCycleAt = iso(now());
  if (state.lock) state.lock = { ...state.lock, heartbeatAt: state.lastCycleAt };
  pruneDaemonState(state);
  await effects.persist(state);
  return { actions: performed, metrics };
}

/** Shared step-bookkeeping helpers: record/note actions, run fallible per-stage actions, close panes, and patch session handles. */
const recordAction = (cycle: Cycle, key: string, kind: DaemonActionKind, work: string | null, outcome: DaemonAction['state'], detail: string, extra: { principal?: string | null; epoch?: number | null; attempts?: number; cycle?: number } = {}) =>
  record(cycle.state, key, { kind, work, principal: extra.principal ?? null, state: outcome, detail, attempts: extra.attempts ?? (cycle.state.actions[key]?.attempts ?? 0) + 1, ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}), cycle: extra.cycle ?? cycle.state.cycle }, cycle.now(), cycle.effects.persist);
const note = async (cycle: Cycle, key: string, kind: DaemonActionKind, work: string | null, outcome: DaemonAction['state'], detail: string, principal: string | null = null) =>
  cycle.performed.push(await recordAction(cycle, key, kind, work, outcome, detail, { principal }));
async function tryNote(cycle: Cycle, key: string, kind: DaemonActionKind, work: string | null, run: () => Promise<string>, failed: string, principal: string | null = null, skipDone = false): Promise<boolean> {
  if (skipDone && cycle.state.actions[key]?.state === 'done') return false;
  try { await note(cycle, key, kind, work, 'done', await run(), principal); return true; }
  catch (error) { await note(cycle, key, kind, work, 'failed', `${failed}: ${message(error)}`, principal); return false; }
}
const closePane = async (effects: DaemonEffects, pane: string | null | undefined) => {
  if (pane) await Promise.resolve(effects.closeSession(pane)).catch(error => { if (!paneAlreadyGone(error)) throw error; });
};
const recordSessionPatch = (effects: DaemonEffects, item: Work, session: NonNullable<Work['sessions']>[number], patch: { state: 'running' | 'finished'; outcome?: string; workTree?: { head: string | null; dirty: string | null; at: string } }) =>
  effects.recordSession?.(item, { id: session.id, kind: session.kind, principal: session.principal, runtime: session.runtime, host: session.host, subject: session.subject, ...patch });

/** Why a running session's item no longer needs it, or null while it does. */
function sessionEnded(item: Work, session: NonNullable<Work['sessions']>[number], clock: number): string | null {
  if (item.stage === 'done') return `${item.key} is done`;
  if (session.kind !== 'implementation') return null;
  const epoch = sessionEpoch(session), lease = item.lease;
  if (!lease || lease.owner !== session.principal || lease.epoch !== epoch) return `${item.key}'s attempt ${epoch} has ended`;
  if (Date.parse(lease.expiresAt) <= clock) return `${item.key}'s lease for attempt ${epoch} lapsed`;
  return null;
}

/** GY-2956: attempt whose lapsed lease control-plane reconciliation already cleared, returned as owner+epoch if its worktree is on this host. */
function reconciledAttempt(item: Work, hostId: string): Pick<NonNullable<Work['lease']>, 'epoch' | 'owner'> | null {
  const end = (item as Work & CoordinationRounds).attemptEnd;
  if (!end || end.end !== 'expired' || end.epoch !== item.epoch) return null;
  if ((item.capacity?.exhaustions ?? []).some(entry => entry.role === 'worker' && entry.epoch === end.epoch)) return null;
  const space = item.workspaces?.find(entry => entry.epoch === end.epoch && entry.host === hostId);
  return space ? { owner: space.owner, epoch: end.epoch } : null;
}

/** The ended attempts' worktrees on this host: no live lease and no running session holds their epoch. */
function endedAttemptWorktrees(work: Work[], hostId: string, now: number) {
  return work.flatMap(item => (item.workspaces ?? []).filter(space => space.host === hostId
    // GY-3632, GY-3689: skip worktrees reused by a later epoch or an open submitted item's rework.
    && !(item.workspaces ?? []).some(later => later.epoch > space.epoch && later.host === hostId && later.path === space.path)
    && !(item.stage !== 'done' && item.submission && reworkWorktreePath(item, space.branch, hostId) === space.path)
    && !(item.lease && item.lease.epoch === space.epoch && Date.parse(item.lease.expiresAt) > now)
    && !(item.sessions ?? []).some(handle => handle.kind === 'implementation' && handle.state === 'running' && sessionEpoch(handle) === space.epoch))
    .map(space => ({ item, space })));
}

/** GY-3346: end live registry sessions recorded on another host so their role slots return before dispatch. */
async function endForeignHostSessions(cycle: Cycle) {
  const { config, effects } = cycle;
  if (!effects.registry || !effects.endRegistrySession) return;
  const registry = await effects.registry().catch(() => null);
  for (const session of liveSessions({ sessions: registry?.sessions ?? [] })) {
    if (session.host === config.hostId) continue;
    await tryNote(cycle, `close:registry:${session.id}`, 'close', session.work, async () => {
      await effects.endRegistrySession!(session.id, `recorded on ${session.host}, this install runs on ${config.hostId}`);
      return `Ended the ${session.role} registry session ${session.id}: recorded on ${session.host}, this install runs on ${config.hostId}`;
    }, `Could not end the ${session.role} registry session ${session.id} recorded on ${session.host}`);
  }
}

/** Bound the runtime call itself, not just its subsequent pane-disappearance polling. */
async function closeWithin(body: () => void | Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([Promise.resolve().then(body), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('session close timed out after 5s; retrying next cycle')), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}

/** GY-3397, GY-3226: remove an ended worktree beside the cycle (up to 3 attempts per key). */
function removeBeside(cycle: Cycle, key: string, work: string, path: string, force: boolean, done: string, failed: string) {
  const { state, effects } = cycle, prior = state.actions[key];
  if (prior && (prior.state === 'done' || prior.attempts >= 3)) return;
  cycle.launcher.submit(key, [], async sink => {
    try { if (await effects.removeWorktree!(path, force)) { tallyLeftovers(state, 'worktrees'); if (state.leftovers.worktreeDisk) state.leftovers.worktreeDisk.stale = true; sink.push(await recordAction(cycle, key, 'reclaim', work, 'done', done)); } }
    catch (error) { sink.push(await recordAction(cycle, key, 'reclaim', work, 'failed', `${failed}: ${message(error)}`)); }
  });
}

async function closeStep(cycle: Cycle) {
  const attemptedPanes = new Set<string>(), original = cycle.effects;
  cycle = { ...cycle, effects: { ...original, closeSession: pane => { attemptedPanes.add(pane); return closeWithin(() => original.closeSession(pane)); } } };
  const { config, state, effects, snapshot, clock } = cycle;
  for (const item of snapshot.work) if (item.stage === 'done') delete state.actions[earlyExitKey(item)];
  await Promise.all(snapshot.work.flatMap(item => (item.sessions ?? []).map(async session => {
    const here = session.host === config.hostId;
    if (!here && session.state !== 'running') return;
    const key = `close:${item.id}:${session.id}`;
    if (state.actions[key]?.state === 'done' || (session.state !== 'running' && item.stage === 'done')) return;
    const failure = item.stage === 'done' || !here ? null : await workerLaunchHealth(cycle, item, session);
    if (session.state !== 'running' && !failure) return;
    const reason = sessionEnded(item, session, clock) ?? (session.state !== 'running' ? failure : null);
    if (reason) {
      await tryNote(cycle, key, 'close', item.key, async () => {
        if (here) { await closePane(effects, session.pane); if (session.pane) tallyLeftovers(state, 'panes'); }
        await recordSessionPatch(effects, item, session, { state: 'finished', outcome: (failure ?? `closed by the loop: ${reason}${here ? '' : ` (it ran on ${session.host})`}`).slice(0, 500) });
        return `Closed ${session.id}${session.pane ? ` (pane ${session.pane})` : ''}: ${failure ?? reason}`;
      }, `Could not close ${session.id}`, session.principal);
      return;
    }
    if (here) await attemptBoundStep(cycle, item, session);
  })));
  await endForeignHostSessions(cycle);
  if (effects.reclaimLease) for (const item of snapshot.work) {
    if (item.stage === 'done' || item.submission) continue;
    const lease = item.lease;
    // GY-2953, GY-2956: preserve uncommitted work on a lapsed or already-reconciled expired lease.
    const ended = lease ? (Date.parse(lease.expiresAt) <= clock ? lease : null)
      : effects.endExpiredLease ? reconciledAttempt(item, config.hostId) : null;
    if (!ended) continue;
    await tryNote(cycle, `reclaim:lease:${item.id}:${ended.epoch}`, 'reclaim', item.key, async () => {
      const kept = effects.endExpiredLease ? await effects.endExpiredLease(item, ended) : null;
      if (!kept && lease) await effects.reclaimLease!(item);
      return kept
        ? `${item.key}: epoch ${ended.epoch}'s lease lapsed with nothing submitted; its work is on the record for the redispatch's handoff (${kept.state}${kept.commit ? `, commit ${kept.commit.slice(0, 12)}` : ''}${kept.branch ? ` on ${kept.branch}` : ''})${lease ? ', and the lease is ended' : ', whose reconciliation the control plane had already recorded'}`
        : `${item.key}: the lease ${ended.owner} held under epoch ${ended.epoch} lapsed with nothing submitted; the control plane reconciles it`;
    }, `${item.key}: the lapsed lease could not be reconciled`, ended.owner, true);
  }
  // GY-3191, GY-3691: force-remove worktrees of done items or superseded epochs.
  if (effects.removeWorktree) for (const { item, space } of endedAttemptWorktrees(snapshot.work, config.hostId, clock)) {
    const force = item.stage === 'done' || space.epoch < item.epoch;
    removeBeside(cycle, `worktree:${item.id}:${space.epoch}${force ? ':forced' : ''}`, item.key, space.path, force,
      `Removed ${item.key} epoch ${space.epoch}'s worktree ${space.path}: its attempt ended`,
      `Could not remove ${item.key} epoch ${space.epoch}'s worktree ${space.path}`);
  }
  // GY-3341, GY-3691: remove leftover `GY-N-EPOCH` worktrees of settled items absent from or done in the snapshot.
  if (effects.removeWorktree && effects.attemptWorktrees) for (const leftover of await effects.attemptWorktrees()) {
    const named = /^(GY-\d+)-(\d+)$/i.exec(basename(leftover.path));
    if (!named) continue;
    const held = snapshot.work.find(item => item.key.toUpperCase() === named[1].toUpperCase());
    if (held ? held.stage !== 'done' || held.workspaces?.length : leftover.changedAt >= clock) continue;
    removeBeside(cycle, `worktree:${named[1].toLowerCase()}-${named[2]}:forced`, named[1].toUpperCase(), leftover.path, true,
      `Removed the worktree ${leftover.path} of settled ${named[1].toUpperCase()} epoch ${named[2]}: nothing will resume in it`,
      `Could not remove the worktree ${leftover.path} of settled ${named[1].toUpperCase()}`);
  }
  // GY-3691: measure worktree disk use beside the cycle when missing, stale, or over an hour old.
  const reading = state.leftovers.worktreeDisk;
  if (effects.worktreeDisk && (!reading || reading.stale || clock - Date.parse(reading.at) > 3_600_000)) {
    if (reading) reading.stale = false;
    cycle.launcher.submit('leftovers:worktree-disk', [], async () => {
      const bytes = await effects.worktreeDisk!();
      if (bytes === null) return;
      state.leftovers.worktreeDisk = { bytes, at: iso(cycle.now()), stale: !!state.leftovers.worktreeDisk?.stale };
      await effects.persist(state);
    });
  }
  // GY-2944: release agent-registry sessions for settled or vanished review/proof panes.
  if (effects.releaseRegistrySession) for (const item of snapshot.work) for (const session of item.sessions ?? []) {
    if (session.state !== 'running' || session.host !== config.hostId || (session.kind !== 'review' && session.kind !== 'proof')) continue;
    const paneGone = !!session.pane && cycle.herdr.available && !cycle.herdr.agents.some(agent => agent.pane_id === session.pane);
    const reason = settledPurpose(item, session, clock)
      ?? (paneGone ? `the Herdr inventory no longer reports pane ${session.pane} (${session.agentName ?? session.id}), so its session is gone` : null);
    if (!reason) continue;
    const kind = session.kind;
    await tryNote(cycle, `release:${item.id}:${session.id}`, 'close', item.key, async () => {
      const ended = await effects.releaseRegistrySession!({ key: item.key, id: session.id, kind, head: session.head ?? null, pane: session.pane ?? null, agentName: session.agentName ?? null }, reason);
      return `Released ${session.id}'s agent-registry session (${ended ?? 'none recorded'}): ${reason}`;
    }, `Could not release ${session.id}'s agent-registry session`, session.principal ?? null, true);
  }
  // GY-3188: close idle panes whose session ended or whose runtime exited in a removed worktree.
  const launched = new Set(snapshot.work.flatMap(item => (item.sessions ?? []).map(session => session.pane)));
  const ended = new Set<string>(), live = new Set<string>();
  const judge = (item: Work, session: NonNullable<Work['sessions']>[number]) => {
    if (!session.pane) return;
    launched.add(session.pane);
    if (item.stage === 'done' || session.state !== 'running') { if (!live.has(session.pane)) ended.add(session.pane); }
    else { live.add(session.pane); ended.delete(session.pane); }
  };
  for (const item of snapshot.work) for (const session of item.sessions ?? []) judge(item, session);
  const masters = new Set([state.master, ...Object.values(state.personalMasters)].map(master => master.pane));
  const managedRoots = [resolve(dataDirectory(), 'worktrees'), ...(config.run.worktreeRoot ? [resolve(config.run.worktreeRoot)] : [])];
  const recoveredItems = new Set<string>();
  if (cycle.herdr.available) for (const agent of cycle.herdr.agents) {
    const cwd = (agent.cwd ?? '').replace(/ \(deleted\)$/, ''), pane = agent.pane_id;
    if (!pane || attemptedPanes.has(pane) || masters.has(pane) || live.has(pane) || agent.agent_status === 'working') continue;
    if (!/\/\.(graphyard|mainworks)\/worktrees\//.test(cwd) && !managedRoots.some(root => cwd.startsWith(root + sep))) continue;
    const gone = !existsSync(cwd), exited = !agent.agent || endedRuntimeStates.includes(agent.agent_status ?? '');
    const due = () => ended.has(pane) || (gone && exited && launched.has(pane));
    if (!due() && effects.sessionHistory) {
      const key = [...cwd.matchAll(/(?:^|[/-])(GY-\d+)(?=[/-]|$)/gi)].at(-1)?.[1].toUpperCase();
      const item = snapshot.work.find(work => work.key === key || work.workspaces?.some(space => space.path === cwd));
      if (item && !recoveredItems.has(item.id)) {
        for (const session of await effects.sessionHistory(item)) judge(item, session);
        recoveredItems.add(item.id);
      }
    }
    if (live.has(pane) || !due()) continue;
    const why = ended.has(pane) ? 'its session has ended' : `its runtime exited and its worktree ${cwd} is removed`;
    await tryNote(cycle, `pane:${pane}`, 'close', null, async () => { await closePane(effects, pane); tallyLeftovers(state, 'panes'); return `Closed pane ${pane}: ${why}`; }, `Could not close pane ${pane}`);
  }
  await effects.sweepCheckouts?.();
  const orphans = await effects.stopOrphanedProcesses?.() ?? [];
  tallyLeftovers(state, 'processes', orphans.length);
  if (orphans.length) await note(cycle, `orphans:${state.cycle}`, 'reclaim', null, 'done', `Stopped ${orphans.join(', ')}: still running against a removed worktree`);
  const trials = await effects.stopOrphanTrials?.() ?? [];
  tallyLeftovers(state, 'trialContainers', trials.length);
  if (trials.length) await note(cycle, `trial-orphans:${state.cycle}`, 'reclaim', null, 'done', `Stopped ${trials.join(', ')}: a trial container whose checkout is gone or that outlived twice the trial deadline`);
  // GY-4128: hourly job-leftovers reclaim and CLI release sweep run beside the cycle, one at a time.
  let reclaimDone: Promise<void> | undefined;
  if (effects.reclaimJobLeftovers) {
    const cycleNumber = state.cycle;
    let settled!: () => void;
    const pending = new Promise<void>(resolve => { settled = resolve; });
    if (cycle.launcher.submit('leftovers:job-reclaim', [], async sink => {
      try {
        const swept = await effects.reclaimJobLeftovers!() ?? null;
        if (!swept) return;
        const networks = swept.filter(entry => entry.startsWith('network ')).length;
        tallyLeftovers(state, 'reclaimed', swept.length - networks);
        tallyLeftovers(state, 'networks', networks);
        if (swept.length) sink.push(await recordAction(cycle, `job-leftovers:${cycleNumber}`, 'reclaim', null, 'done', `Removed ${swept.join(', ')}: left behind by jobs that have ended`, { cycle: cycleNumber }));
        const skip = await noteReclaimSkip(state, 'job-leftovers:skipped', swept, cycle.now(), effects.persist);
        if (skip) sink.push(skip);
      } catch (error) { cycle.log(`[mainworks-master] the job leftovers reclaim failed: ${message(error)}`); }
      finally { settled(); }
    })) reclaimDone = pending;
  }
  if (effects.sweepCliReleases) {
    const cycleNumber = state.cycle;
    cycle.launcher.submit('leftovers:cli-releases', [], async sink => {
      const releases = await effects.sweepCliReleases!().catch(error => { cycle.log(`[mainworks-master] the CLI release sweep failed: ${message(error)}`); return null; });
      if (releases?.removed.length) {
        tallyLeftovers(state, 'cliReleases', releases.removed.length);
        tallyLeftovers(state, 'cliReleaseBytes', releases.bytes);
        sink.push(await recordAction(cycle, `cli-releases:${cycleNumber}`, 'reclaim', null, 'done', `Removed ${releases.removed.length} CLI release copies (${Math.round(releases.bytes / 1e6)} MB) nothing serves or runs: ${releases.removed.join(', ')}`, { cycle: cycleNumber }));
      }
      if (releases?.left.length) cycle.log(`[mainworks-master] CLI release copies left in place: ${releases.left.join('; ')}`);
    });
  }
  const restamped = await cycle.effects.repairCliStamp?.().catch(error => { cycle.log(`[mainworks-master] the CLI release stamp check failed: ${message(error)}`); return null; });
  if (restamped) await note(cycle, `cli-stamp:${restamped.commit}`, 'reclaim', null, 'done', `Restored the CLI release commit stamp ${restamped.file} to ${restamped.commit.slice(0, 12)}, the commit checked out in it (was ${restamped.was?.slice(0, 12) ?? 'missing'})`);
  await diskHeadroomStep(reclaimDone ? { ...cycle, afterReclaim: reclaimDone } : cycle);
  await cpuPressureStep(cycle);
  await environmentBlockersStep(cycle);
  sessionUsageStep(cycle);
  const previousHosts = cycle.state.hosts;
  if (cycle.effects.hostReadings) {
    const nextHosts = await cycle.effects.hostReadings(previousHosts).catch(error => { cycle.log(`[mainworks-master] the host readings failed: ${message(error)}`); return previousHosts; });
    cycle.state.hosts = nextHosts.map(entry => {
      if (!entry.older || entry.away || entry.updateError) return entry;
      const prev = previousHosts.find(host => host.host === entry.host);
      return skipHostHelperUpdate(prev, cycle.now())
        ? { ...entry, updateError: prev!.updateError, updateFailedAt: prev!.updateFailedAt, ...(prev!.updateDigest ? { updateDigest: prev!.updateDigest } : {}) }
        : entry;
    });
  }
  if (cycle.effects.refreshHostHelper) {
    for (const entry of cycle.state.hosts) {
      if (entry.local || entry.away || !entry.older || skipHostHelperUpdate(entry, cycle.now())) continue;
      cycle.launcher.submit(`host-helper-refresh:${entry.host}`, [], async () => {
        let error: string | null = null;
        try { error = (await cycle.effects.refreshHostHelper!(entry.host, entry.login)) ?? null; }
        catch (thrown) { error = message(thrown); }
        if (error) {
          const failedAt = iso(cycle.now());
          cycle.state.hosts = cycle.state.hosts.map(host => host.host === entry.host ? { ...host, updateError: error!, updateFailedAt: failedAt, updateDigest: hostShimDigest } : host);
          cycle.log(`[mainworks-master] host helper refresh failed for ${entry.host}: ${error}`);
          await cycle.effects.persist(cycle.state).catch(() => {});
        }
      });
    }
  }
}

/** GY-3553: clear host-caused blockers once their cause clears; person/change blockers stay. */
async function environmentBlockersStep(cycle: Cycle) {
  const { effects, state } = cycle;
  if (!effects.unblock || !effects.environmentReadings) return;
  const blocked = cycle.snapshot.work.flatMap(item => {
    const cause = item.stage !== 'done' && item.blocker && !item.lease ? environmentCause(item.blocker) : null;
    return cause ? [{ item, cause }] : [];
  });
  if (!blocked.length) return;
  const readings = { ...await effects.environmentReadings(), heatClear: heatClear(state) };
  for (const { item, cause } of blocked) {
    const key = `environment-unblock:${item.id}:${item.blockedAt ?? item.revision}`;
    if (state.actions[key]?.state === 'done' || !await causeCleared(cause, item, readings)) continue;
    const reason = `The loop cleared the blocker: the ${cause} has cleared`;
    await tryNote(cycle, key, 'blocker', item.key, async () => { await effects.unblock!(item, reason); return `${item.key}: ${reason}`; }, `Could not clear ${item.key}'s blocker (${cause} cleared)`);
  }
}

/** GY-2961: record worktree progress on the session handle and stop attempts past their progress bound or ceiling. */
async function attemptBoundStep(cycle: Cycle, item: Work, session: NonNullable<Work['sessions']>[number]): Promise<boolean> {
  const { config, effects, clock } = cycle;
  if (session.kind !== 'implementation' || !effects.endAttemptBound) return false;
  const epoch = sessionEpoch(session), lease = item.lease;
  if (!lease || lease.owner !== session.principal || lease.epoch !== epoch || Date.parse(lease.expiresAt) <= clock) return false;
  const claimedAt = attemptClaimedAt(item, epoch);
  if (!claimedAt || !Number.isFinite(Date.parse(claimedAt))) return false;
  const space = item.workspaces?.find(entry => entry.epoch === epoch && entry.host === config.hostId);
  const reading = space ? await Promise.resolve(effects.worktreeState?.(space)).catch(() => null) ?? null : null;
  const changed = !!reading && (!session.workTree || session.workTree.head !== reading.head || session.workTree.dirty !== reading.dirty);
  if (reading && changed) {
    try {
      await recordSessionPatch(effects, item, session, { state: 'running', workTree: { ...reading, at: iso(clock) } });
      session.updatedAt = iso(clock);
    } catch { /* the reading stands for the next cycle */ }
  }
  const age = clock - Date.parse(claimedAt), bound = attemptBoundMs(config.run), ceiling = attemptCeilingMs(config.run);
  if (age < bound || (age < ceiling && (changed || attemptProgressFresh(item, epoch, session.principal, claimedAt, clock)))) return false;
  const why = age >= ceiling
    ? `it ran past the ${boundMinutes(ceiling)} ceiling with no submission, however steadily it progressed`
    : `it made no commit and no file change for ${boundMinutes(attemptProgressWindowMs)} past the ${boundMinutes(bound)} bound`;
  await tryNote(cycle, `close:${item.id}:${session.id}`, 'close', item.key, async () => {
    await closePane(effects, session.pane);
    const kept = await effects.endAttemptBound!(item, session, why);
    await recordSessionPatch(effects, item, session, { state: 'finished', outcome: `stopped by the attempt bound: ${why}`.slice(0, 500) });
    return `Ended ${session.id}${session.pane ? ` (pane ${session.pane})` : ''}: the attempt ${why}${kept?.state === 'committed' && kept.commit ? `; its uncommitted work is kept as ${kept.commit.slice(0, 12)}` : kept?.state === 'discarded' ? `; its uncommitted work could not be kept (${kept.detail ?? 'no detail'})` : ', and its worktree is as the attempt left it'}`;
  }, `Could not end ${session.id} at its attempt bound`, session.principal);
  return true;
}

/** The cursor key of the standing checkout-trust attention line (GY-3225). */
export const checkoutTrustKey = 'checkout-trust';
/** The standing worker-pool growth failure (GY-3299): master status and Needs you show it until growth succeeds. */
export const workerGrowthKey = 'workers:grow';
/** GY-3225: roles whose launches this checkout's folder-trust check refuses, held with one standing attention line. */
async function untrustedCheckoutRoles(cycle: Cycle, registry: CheckoutTrustFleet | null): Promise<ReadonlySet<string>> {
  const { state, effects, clock } = cycle;
  const refusals = await Promise.resolve(effects.checkoutTrust?.(registry)).catch(() => []);
  cycle.checkoutTrustRefused = new Set((refusals ?? []).map(entry => entry.role));
  if (!cycle.checkoutTrustRefused.size) {
    if (state.actions[checkoutTrustKey]) { delete state.actions[checkoutTrustKey]; await effects.persist(state); }
    return cycle.checkoutTrustRefused;
  }
  if (state.actions[checkoutTrustKey]?.state === 'failed') touchStanding(state, checkoutTrustKey, iso(clock));
  else await recordAction(cycle, checkoutTrustKey, 'attention', null, 'failed', checkoutTrustLine(refusals!), { attempts: 1 });
  return cycle.checkoutTrustRefused;
}

/** Dispatch: fill the pipeline from backlog (GY-2991), apply reworks, launch workers, ask human proofs, run dispatch tick, and wake the master. */
const refusalsLogged = new WeakMap<DaemonState, Set<string>>();
async function dispatchStep(cycle: Cycle) {
  const { config, state, effects, snapshot, clock, herdr, credentials, launcher } = cycle;
  const registry = effects.registry ? await effects.registry().catch(() => null) : null;
  const allowed = workersAllowed(config, registry);
  cycle.buildersPaused = registry?.roles.find(role => role.name === 'worker')?.concurrency === 0;
  if (registry && effects.growWorkers) try {
    const added = await effects.growWorkers(config, allowed);
    if (added.length) await note(cycle, `workers:${allowed}`, 'config', null, 'done', `Added worker profile${added.length === 1 ? '' : 's'} ${added.map(profile => profile.name).join(', ')}: the registry worker role allows ${allowed} workers`);
    if (state.actions[workerGrowthKey]) { delete state.actions[workerGrowthKey]; await effects.persist(state); }
  } catch (error) {
    const available = config.workers.filter(profile => profile.mode === 'launch').length;
    const running = snapshot.work.flatMap(item => item.sessions ?? []).filter(session => session.kind === 'implementation' && session.state === 'running').length;
    await note(cycle, workerGrowthKey, 'attention', null, 'failed', `Could not add worker profiles for the ${allowed} workers the registry worker role allows: ${available} of ${allowed} worker profiles exist, ${running} running. ${message(error)}`);
  }
  if (effects.release) await releaseBacklog(cycle, allowed);
  advanceFailureRuns(state, snapshot.work, accountNames(config.workers));
  const open = snapshot.work.filter(item => item.stage !== 'done' && (item.owner ?? null) === (config.forPerson ?? null));
  // GY-3965: apply reworks before choosing launches so a returned item takes a free builder this cycle.
  if (effects.rework) for (const item of open) {
    const rework = neededRework(item);
    if (!rework) continue;
    await tryNote(cycle, reworkKey(item, rework.binding), 'judgement', item.key, async () => {
      const lastRework = { reason: rework.reason, binding: rework.binding ?? null, at: iso(clock) };
      await effects.rework!(item, rework.reason, rework.binding);
      Object.assign(item, { reworkRequested: true, lease: null, lastRework, reworkHistory: [...item.reworkHistory ?? [], { attempt: item.submission?.epoch ?? item.epoch, ...lastRework }] });
      return `Returned ${item.key} to a worker: ${rework.reason}`;
    }, `Could not return ${item.key} to a worker`, null, true);
  }
  const health = profileHealth(config.workers, credentials, herdr.agents, state, clock, snapshot.work);
  const taken = cycle.reservedProfiles, hot = new Set(hotspots(open, clock).map(entry => entry.file));
  // GY-3539, GY-3502: log new exclusive-resource refusals once and track per-item wait gates.
  const before = refusalsLogged.get(state) ?? new Set<string>(), standing = new Set<string>(), gates = new Map<string, string>();
  refusalsLogged.set(state, standing);
  const wait = (item: Work, why: string) => { if (!gates.has(item.key)) gates.set(item.key, `${item.key} waits: ${why}`); };
  const refused = (item: Work, resource: string, holder: string) => {
    const line = `${item.key} waits: exclusive resource ${resource} is held by ${holder}`;
    if (!before.has(line) && !standing.has(line)) cycle.log(`[mainworks-master] cycle ${state.cycle}: ${line}`);
    standing.add(line);
    wait(item, `exclusive resource ${resource} is held by ${holder}`);
  };
  const claimable = dispatchSort(open.filter(item => {
    try { assertDispatchable(item, snapshot.work, snapshot.now); return true; }
    catch (error) {
      if (message(error).startsWith('Dispatch blocked by exclusive resources')) for (const held of resourceConflicts(item, snapshot.work, clock)) refused(item, held.resource, held.key);
      else wait(item, message(error));
      return false;
    }
  }), hot, clock);
  const launched: Work[] = [];
  let offers = registry && !state.diskHeadroom ? await runtimeCanaries(cycle, registry.runtimes) : [];
  // GY-3149: freed worker slots go to highest-priority waiting items first.
  const waiting = claimable.filter(item => state.actions[dispatchKey(item)]?.state === 'waiting').map(item => item.priority);
  const slotHeldAbove = waiting.length ? Math.min(...waiting) : Infinity;
  const ahead: { key: string; priority: number; done: Promise<void> }[] = [];
  const refusedRoles = await untrustedCheckoutRoles(cycle, registry);
  // GY-3335, GY-3576: resubmit unblocked finished heads beside the cycle without spending a worker session.
  if (effects.resubmit) for (const item of open) {
    const finished = item.finishedBlockerHead;
    if (!finished || !item.ready || item.blocker || item.hold || item.lease || item.submission && !item.reworkRequested) continue;
    const key = `resubmit:${item.id}:${finished.head}:${finished.epoch}`;
    if (launcher.busy(key) || state.actions[key]?.state === 'done') continue;
    launcher.submit(key, [], async sink => { await resubmitFinishedHead(cycle, item, finished, sink); });
  }
  const cpuWaitingLine = cpuWaiting(state) ?? undefined;
  const holds = [
    state.diskHeadroom && `implementation launches waiting: disk below its floor: ${state.diskHeadroom.shortage}`,
    cpuWaitingLine,
    refusedRoles.has('worker') && 'worker launches held: the checkout is not trusted for the worker accounts (see master status)',
  ].filter((hold): hold is string => !!hold);
  if (!holds.length) for (const item of claimable) {
    const holder = launched.find(other => sharedResources(item, other).length);
    if (holder) { refused(item, sharedResources(item, holder)[0]!, holder.key); continue; }
    const fileHolder = launched.find(other => sharedPlannedTestFiles(item, other).length);
    if (fileHolder) { wait(item, `planned test file ${sharedPlannedTestFiles(item, fileHolder)[0]!} is held by ${fileHolder.key}`); continue; }
    if (reworkCapHeld(item)) { wait(item, reworkCapLabel(item)); continue; }
    if (failureHeld(state.failureRuns[item.id])) { wait(item, 'held for the master after the same failure three times'); continue; }
    const incident = state.actions[earlyExitKey(item)];
    if (incident?.state === 'failed' && incident.attempts >= actionStallThreshold && clock - Date.parse(incident.at) < actionStallDelay(incident.attempts)) { wait(item, 'held after its workers exited early again and again'); continue; }
    const key = dispatchKey(item);
    if (launcher.busy(key) || state.actions[key]?.state === 'done') continue;
    if (item.priority > slotHeldAbove) { wait(item, 'a higher-priority item waits for a worker slot first'); continue; }
    const free = health.filter(entry => entry.busy || taken.has(entry.profile.name)).length < allowed ? health.find(entry => entry.healthy && !taken.has(entry.profile.name)) : undefined;
    if (!free) { wait(item, 'no free worker account'); continue; }
    const held = backedOffAccounts(state, registry, free.profile, item, clock);
    if (held.all) { wait(item, 'every worker runtime backs off after its failed launch'); continue; }
    taken.add(free.profile.name);
    const canaries = offers;
    offers = [];
    for (const offer of canaries) state.canaries[offer.runtime] = { entry: offer.entry, version: offer.version, work: item.key, epoch: null, startedAt: iso(clock), failed: null, inconclusive: state.canaries[offer.runtime]?.inconclusive ?? null };
    const before = ahead.filter(entry => entry.priority < item.priority);
    let settled!: () => void;
    ahead.push({ key, priority: item.priority, done: new Promise<void>(resolve => { settled = resolve; }) });
    launcher.submit(key, [free.profile.name], async sink => {
      try { await Promise.all(before.map(entry => entry.done));
        if (!before.some(entry => state.actions[entry.key]?.state === 'waiting')) await launchWorker(cycle, item, key, free.profile, sink, canaries, held.exclude);
      } finally { settled(); }
    });
    launched.push(item);
  }
  if (effects.askHumanProof) for (const item of open) for (const proof of dueHumanProofs(item)) {
    await tryNote(cycle, `human-proof:${item.id}:${proof}:${item.candidate!.sha}:${item.policyRevision}`, 'judgement', item.key, async () => {
      await effects.askHumanProof!(item, proof);
      return `Asked a person for ${proof} on ${item.candidate!.sha.slice(0, 12)}`;
    }, `Could not ask a person for ${proof} on ${item.key}`, null, true);
  }
  // GY-3502: prune expired or settled launch back-offs.
  const live = new Set(snapshot.work.filter(item => item.stage !== 'done').map(item => item.id));
  const launching = new Set(open.filter(item => launched.includes(item) || launcher.busy(dispatchKey(item))).map(item => item.id));
  for (const [key, entry] of Object.entries(state.launchBackoff)) {
    const id = key.slice(key.indexOf(':') + 1);
    if (!live.has(id) || Date.parse(entry.until) <= clock && !launching.has(id)) delete state.launchBackoff[key];
  }
  // GY-3432, GY-3835: update the stall alarm and launch headless planner when ready work is low.
  if (!config.forPerson) {
    const running = snapshot.work.flatMap(item => item.sessions ?? []).filter(session => session.kind === 'implementation' && session.state === 'running').length;
    const repeating = repeatingItems(state.failureRuns), unheld = (item: Work) => !repeating.has(item.key) && !reworkCapHeld(item);
    const identity = config.operatorAgent ? { id: config.operatorAgent.id, role: 'operator-agent' as const } : undefined;
    const releasable = releasableBacklog(snapshot.work, identity).filter(item => (item.owner ?? null) === null);
    const alarm = stallAlarm({ now: clock, open: open.filter(unheld), ready: claimable.filter(unheld), releasable,
      released: open.filter(item => item.ready && item.stage !== 'done').length, freeSlots: allowed - running, state });
    if (recordStallAlarm(state, alarm, clock)) { cycle.log(`[mainworks-master] cycle ${state.cycle}: ${alarm ?? 'the stall alarm cleared'}`); await effects.persist(state); }
    // GY-4334: record ready/released-and-unclaimed count and free builder slots at most once a minute, keeping 24 h.
    const freeSlots = Math.max(0, allowed - running);
    const readyCount = snapshot.work.filter(item => isReadyOrReleasedUnclaimed(item, clock)).length;
    recordSupplyReading(state, { ready: readyCount, freeSlots }, clock);
    plannerStep(cycle, { freeSlots: allowed - running, releasableCount: releasable.length });
  }
  // GY-3605, GY-3965: run one dispatch tick at a time, waiting up to tickWaitMs before continuing to masterSession.
  let timer: NodeJS.Timeout | undefined;
  const tick = ticking.has(state) ? undefined : effects.dispatchTick?.(snapshot, cpuWaitingLine)?.finally(() => ticking.delete(state));
  if (tick) ticking.add(state);
  try { if (tick) await Promise.race([tick, new Promise(resolve => { timer = setTimeout(resolve, tickWaitMs); })]); }
  finally { clearTimeout(timer); await masterSession(cycle, open); }
}
const ticking = new WeakSet<DaemonState>();

type MergeWriterQueue = Pick<MergeWriterState, 'queue' | 'inFlight' | 'inFlights'> | null | undefined;
/** GY-3694: available merge-trial slots (local heavy-job limit plus ready remote hosts). */
const availableTrialSlots = (hosts: readonly { local?: boolean; away: boolean }[] = [], localLimit = heavyJobLimit(heavyJobsDirectory())) =>
  localLimit + hosts.filter(host => !host.local && !host.away).length;
function activeMergeEntries(work: readonly Work[], mergeWriter: MergeWriterQueue, excludeId?: string) {
  const byKey = new Map(work.map(item => [item.key, item]));
  const flying = mergeWriter?.inFlights ?? (mergeWriter?.inFlight && !mergeWriter.inFlight.revert ? [mergeWriter.inFlight] : []);
  return [...flying, ...(mergeWriter?.queue ?? [])].filter(entry => {
    const item = byKey.get(entry.key);
    return !item || (item.id !== excludeId && item.stage !== 'done' && !item.reworkRequested);
  });
}
function testQueueCount(work: readonly Work[], mergeWriter: MergeWriterQueue, now: number): number {
  const ledger = snapshotLedger(work);
  const keys = new Set(work.filter(item => awaitsMerge(item, ledger, now)).map(item => item.key));
  for (const entry of activeMergeEntries(work, mergeWriter)) keys.add(entry.key);
  return keys.size;
}
/** GY-3694: current test-queue count beside its limit (twice the available trial slots). */
export function testQueueStatus(work: readonly Work[], mergeWriter: MergeWriterQueue, hosts: readonly { local?: boolean; away: boolean }[] = [], now: number = Date.now(), localLimit: number = heavyJobLimit(heavyJobsDirectory())) {
  const slots = availableTrialSlots(hosts, localLimit);
  return { count: testQueueCount(work, mergeWriter, now), limit: slots * 2, slots };
}
function anythingInTestOrMerge(work: readonly Work[], mergeWriter: MergeWriterQueue, now: number, excludeId: string): boolean {
  const ledger = snapshotLedger(work);
  return work.some(item => item.id !== excludeId && item.stage !== 'done'
    && (item.stage === 'test' || item.stage === 'acceptance' || item.stage === 'merge' || awaitsMerge(item, ledger, now)))
    || activeMergeEntries(work, mergeWriter, excludeId).length > 0;
}

/** GY-2991, GY-3694, GY-3102: backlog items eligible for auto-release, ordered by yardRepair, priority, then age. */
function releasableBacklog(work: readonly Work[], identity?: { id: string; role: 'operator-agent' }): Work[] {
  return work
    .filter(item => item.criteria.length > 0 && item.stage !== 'done' && !item.ready && !item.hold && !item.blocker && !loopOwnedRefusal(item) && !ownerHoldRefusal(item, identity) && !hostCauseRefusal(item)
      && item.dependencies.every(dep => work.find(entry => entry.id === dep)?.stage === 'done'))
    .sort((a, b) => Number(!!b.yardRepair) - Number(!!a.yardRepair) || a.priority - b.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

async function releaseBacklog(cycle: Cycle, allowed: number) {
  const { config, state, effects, snapshot, clock } = cycle;
  let pipelineRoom = allowed - snapshot.work.filter(item => inPipeline(item, snapshot.work, clock)).length;
  const queue = testQueueStatus(snapshot.work, state.mergeWriter, state.hosts, clock);
  let queued = queue.count, queueRoom = queue.limit - queued;
  let landsAloneInFlight = snapshot.work.some(item => item.landsAlone && inPipeline(item, snapshot.work, clock));
  const identity = config.operatorAgent ? { id: config.operatorAgent.id, role: 'operator-agent' as const } : undefined;
  for (const item of releasableBacklog(snapshot.work, identity)) {
    if (!item.yardRepair && (landsAloneInFlight || pipelineRoom <= 0 || queueRoom <= 0 || (item.landsAlone && anythingInTestOrMerge(snapshot.work, state.mergeWriter, clock, item.id)))) continue;
    if (resourceConflicts(item, snapshot.work, clock).length || snapshot.work.some(other => other.id !== item.id && other.stage !== 'done' && other.ready && sharedResources(item, other).length)) continue;
    const filled = snapshot.work.filter(entry => inPipeline(entry, snapshot.work, clock)).length;
    await tryNote(cycle, `release:${item.id}:${item.revision}`, 'judgement', item.key, async () => {
      const overCap = !!item.yardRepair && (pipelineRoom <= 0 || queueRoom <= 0 || landsAloneInFlight);
      const governing = queueRoom <= pipelineRoom ? `test-queue limit (${queued} of ${queue.limit} queued)` : `worker-concurrency limit (${filled} of ${allowed} in flight)`;
      const reason = overCap
        ? `${item.key} is a yard repair, so the loop releases it past the pipeline cap: ${filled} item(s) in flight of concurrency ${allowed}, ${queued} head(s) in the test queue of limit ${queue.limit}, and every dependency of ${item.key} is done`
        : `The loop keeps the pipeline full under the ${governing}: ${filled} item(s) in flight of concurrency ${allowed}, ${queued} head(s) in the test queue of limit ${queue.limit}${item.landsAlone ? ', lands alone with nothing else in test or merge' : ''}, and every dependency of ${item.key} is done`;
      const released = await effects.release!(item, reason) as Work | undefined;
      const index = snapshot.work.findIndex(entry => entry.id === item.id);
      if (index >= 0 && released && typeof released === 'object' && 'ready' in released) snapshot.work[index] = released;
      if (!item.yardRepair) { pipelineRoom -= 1; queueRoom -= 1; queued += 1; if (item.landsAlone) landsAloneInFlight = true; }
      return overCap
        ? `Released yard repair ${item.key} past the pipeline cap: ${filled}/${allowed} in flight, ${queued}/${queue.limit} test queue, and every dependency is done`
        : `Released ${item.key} to keep the pipeline full under the ${governing}: ${filled}/${allowed} in flight, ${queue.limit - queueRoom}/${queue.limit} test queue, and every dependency is done`;
    }, `Could not release ${item.key} from backlog`, config.operatorAgent?.id ?? null);
  }
}

/** GY-3335: resubmit one finished head on the launcher without spending a worker session. */
async function resubmitFinishedHead(cycle: Cycle, item: Work, finished: NonNullable<Work['finishedBlockerHead']>, _sink: DaemonAction[]) {
  const key = `resubmit:${item.id}:${finished.head}:${finished.epoch}`, attempts = (cycle.state.actions[key]?.attempts ?? 0) + 1;
  const entry = (outcome: DaemonAction['state'], detail: string) => recordAction(cycle, key, 'dispatch', item.key, outcome, detail, { epoch: finished.epoch, attempts });
  await entry('started', `Resubmitting ${item.key}'s finished head ${finished.head.slice(0, 12)} with no worker session`);
  try { await entry('done', await cycle.effects.resubmit!(item, finished.head)); }
  catch (error) { await entry('failed', `Could not resubmit ${item.key}'s finished head ${finished.head.slice(0, 12)}: ${message(error)}; it is retried next cycle`); }
}

/** One worker launch on the launcher: the claim is the worker's own, under its profile's principal. */
async function launchWorker(cycle: Cycle, item: Work, key: string, profile: WorkerProfile, sink: DaemonAction[], canaries: CanaryOffer[] = [], exclude: string[] = []) {
  let runtime: string | null = null;
  const { config, state, effects, snapshot, herdr, now } = cycle;
  const settle = async (canary: { runtime: string; failed: string | null } | null | undefined, epoch: number | undefined, startedAt: string | null | undefined) => {
    for (const offer of canaries) {
      const claimed = state.canaries[offer.runtime];
      if (claimed?.work !== item.key || claimed.epoch !== null) continue;
      if (canary?.runtime !== offer.runtime) { if (claimed.inconclusive) state.canaries[offer.runtime] = { ...claimed, startedAt: null }; else delete state.canaries[offer.runtime]; }
      else if (canary.failed) await failCanary(cycle, offer.runtime, `${item.key}: ${canary.failed}`);
      else state.canaries[offer.runtime] = { ...claimed, epoch: epoch ?? item.epoch + 1, startedAt: startedAt ?? iso(now()), inconclusive: null };
    }
  };
  const attempts = (state.actions[key]?.attempts ?? 0) + 1;
  const entry = (outcome: DaemonAction['state'], detail: string) => recordAction(cycle, key, 'dispatch', item.key, outcome, detail, { principal: profile.principal, epoch: item.epoch, attempts });
  await entry('started', `Dispatching ${item.key} to ${profile.name}`);
  try {
    const onRun = async (run: WorkerRun) => effects.recordSession?.(item, workerRunHandle(item, profile, config.hostId, run));
    const launched = await effects.dispatch(item, profile, herdr.agents, snapshot, { diagnosis: diagnosisSection(state.failureRuns[item.id]), canaries, exclude, onRuntime: kind => { runtime = kind; }, onRun }) as { run?: string; epoch?: number; runtime?: string | null; initialHead?: string | null; runtimeStartedAt?: string | null; canary?: { runtime: string; failed: string | null } | null; account?: { environment: string } | null } | undefined;
    await settle(launched?.canary, launched?.epoch, launched?.runtimeStartedAt);
    if (launched?.run && launched.epoch) await effects.recordSession?.(item, { ...workerRunHandle(item, profile, config.hostId, { epoch: launched.epoch, run: launched.run, runtime: launched.runtime ?? profile.kind ?? profile.mode, account: null, outcome: null }),
      ...(launched.runtimeStartedAt ? { runtimeStartedAt: launched.runtimeStartedAt } : {}), ...(launched.initialHead ? { initialHead: launched.initialHead } : {}) })?.catch(() => undefined);
    const builder = launched?.account ? `${launched.account.environment} (${launched.runtime ?? 'unknown runtime'})` : profile.name;
    sink.push(await entry('done', `Dispatched ${item.key} to ${builder}; the worker launcher claimed under ${profile.principal}`));
  } catch (error) {
    await settle(null, undefined, undefined);
    const full = capacityRefusal(error);
    if (full) { sink.push(await entry('waiting', `Dispatch of ${item.key} waits for a worker slot, retried on the first cycle one frees: ${full}`)); return; }
    if (error instanceof WorkerSandboxError) { sink.push(await entry('done', `Blocked ${item.key} until its sandbox is repaired: ${message(error)}`)); return; }
    recordLaunchFailure(state, runtime, item, message(error), now());
    if (error instanceof HeadlessWorkerExit) await recordAction(cycle, earlyExitKey(item), 'dispatch', item.key, 'failed', `${item.key} epoch ${error.epoch}: ${error.message}`.slice(0, 500), { principal: profile.principal, epoch: error.epoch });
    sink.push(await entry('failed', `Dispatch of ${item.key} to ${profile.name} failed: ${message(error)}; it is retried next cycle`));
  }
}

/** GY-3103: offer newer installed runtime versions as single-launch canaries and repin on pass. */
async function runtimeCanaries(cycle: Cycle, runtimes: AgentRegistry['runtimes']): Promise<CanaryOffer[]> {
  const { state, effects, snapshot, clock } = cycle, offers: CanaryOffer[] = [];
  for (const runtime of runtimes) {
    const offer = canaryOffer(runtime), canary = state.canaries[runtime.name];
    if (!offer || canary?.entry !== offer.entry || (canary.epoch === null && clock - Date.parse(canary.startedAt ?? '') > 1_800_000)) {
      delete state.canaries[runtime.name];
      if (offer) offers.push(offer);
      continue;
    }
    if (canary.inconclusive && canary.startedAt === null) { offers.push(offer); continue; }
    if (canary.failed || canary.epoch === null) continue;
    const item = snapshot.work.find(entry => entry.key === canary.work);
    if (!item) { delete state.canaries[runtime.name]; continue; }
    const verdict = canaryVerdict(item, canary.epoch, clock);
    if (!verdict) continue;
    if (!verdict.passed) {
      const incident = state.actions[earlyExitKey(item)];
      const spent = item.capacity?.exhaustions.findLast(entry => entry.role === 'worker' && entry.epoch === canary.epoch);
      await failCanary(cycle, runtime.name, incident?.epoch === canary.epoch ? incident.detail : `${item.key} epoch ${canary.epoch}: ${verdict.why}`, spent && { reason: spent.reason, resetsAt: spent.resetsAt });
      continue;
    }
    const reason = `Canary ${item.key} epoch ${canary.epoch} on ${runtime.name} ${canary.version} ${verdict.why}; ${runtime.name} now launches from ${canary.entry} instead of ${pinnedInstall(runtime)?.entry}`.slice(0, 500);
    await tryNote(cycle, `runtime-canary:${runtime.name}`, 'judgement', item.key, async () => {
      await effects.setRuntime!(repinRuntime(runtime, canary.entry), reason);
      delete state.canaries[runtime.name];
      return reason;
    }, `Could not switch ${runtime.name} to ${canary.version} after its canary passed`);
  }
  return offers;
}
/** GY-3883: provider-limit canary stops are inconclusive and retried; real failures keep the runtime pinned. */
async function failCanary(cycle: Cycle, runtime: string, error: string, spent?: ExhaustionSignal | null) {
  const canary = cycle.state.canaries[runtime];
  if (!canary) return;
  const notice = spent ?? providerLimit(error, cycle.clock);
  if (notice) {
    Object.assign(canary, { epoch: null, startedAt: null, inconclusive: { notice: notice.reason.slice(0, 500), resetsAt: notice.resetsAt } });
    await note(cycle, `runtime-canary:${runtime}`, 'judgement', canary.work, 'waiting', `The canary of ${runtime} ${canary.version} stopped on its provider's limit notice, so it is inconclusive: retried on another ${runtime} account or after ${notice.resetsAt ?? 'the reset'}. ${notice.reason}`);
    return;
  }
  canary.failed = error.slice(0, 500);
  await note(cycle, `runtime-canary:${runtime}`, 'judgement', canary.work, 'failed', `The canary of ${runtime} ${canary.version} failed, so ${runtime} stays on its pinned version: ${error}`);
}

/** GY-4194: maximum backed-off heartbeat interval (8 hours). */
export const maxHeartbeatMinutes = 8 * 60;

/** GY-4194: whether an open item can move inside the factory (not held, not waiting on a human or unfinished dependency). */
export function canMoveForHeartbeat(item: Work, all: readonly Work[], now: number): boolean {
  if (item.stage === 'done' || item.hold || parkedOnHuman(item) || observationWindowHold(item, new Date(now))) return false;
  if ((item.agentRequests ?? []).some(request => request.state === 'open' && (!!request.humanDecision || request.decider?.kind === 'human'))) return false;
  return !item.dependencies?.some(id => { const dep = all.find(entry => entry.id === id); return dep !== undefined && dep.stage !== 'done'; });
}

/** GY-4194: backed-off heartbeat interval in minutes — base * 2^streak, capped at 8 hours. */
export function heartbeatIntervalMinutes(baseMinutes = 30, streak = 0): number {
  return Math.min(Math.max(baseMinutes, maxHeartbeatMinutes), baseMinutes * 2 ** Math.min(streak, 10));
}

/** GY-4194: one-line status summary of the next Lead heartbeat. */
export function nextHeartbeatLine(master: MasterSessionState, open: readonly Work[], baseMinutes: number | undefined, now: number): string {
  if (!open.some(item => canMoveForHeartbeat(item, open, now))) return 'Paused (no movable work)';
  const since = Date.parse(master.lastWake?.at ?? master.startedAt ?? '');
  if (!Number.isFinite(since)) return 'None (no Lead session)';
  const interval = heartbeatIntervalMinutes(baseMinutes ?? 30, master.heartbeatStreak);
  const nextAt = since + interval * 60_000;
  if (nextAt <= now) return `Due now (interval ${formatDuration(interval)})`;
  return `${iso(nextAt)} (in ${formatDuration(Math.ceil((nextAt - now) / 60_000))}, interval ${formatDuration(interval)})`;
}

async function collectMasterCauses(cycle: Cycle, open: Work[], sessions: NonNullable<DaemonEffects['masterSession']>, extra: MasterCause[] = []): Promise<MasterCause[]> {
  const { config, state, effects } = cycle;
  const notMoving = config.forPerson ? [] : (await Promise.resolve(effects.flow?.() ?? null).catch(() => null))?.notMoving ?? [];
  const checks = cycle.snapshot.workerVerifications?.filter(job => job.state === 'queued' && job.host === config.hostId).map(job => job.key);
  return [...masterCauses(open, state.actions, state.failureRuns, cycle.now(), notMoving, { heavy: !!readHeavyDrain(heavyJobsDirectory()), builders: cycle.buildersPaused, checks }), ...extra, ...(await sessions.pendingCauses?.(open) ?? [])];
}

/** The loop's master: launched when absent, adopted when visible, failed over on limit/exit (GY-2949), woken on changed causes. */
async function masterSession(cycle: Cycle, open: Work[]) {
  const { config, state, effects, herdr } = cycle, sessions = effects.masterSession;
  if (!sessions || !herdr.available) return;
  const movable = open.filter(item => canMoveForHeartbeat(item, open, cycle.now()));
  const unmovableIds = open.filter(item => !canMoveForHeartbeat(item, open, cycle.now())).map(item => item.id);
  const previouslyHeld = new Set(state.master.heldIds);
  const lifted = movable.filter(item => previouslyHeld.has(item.id));
  const liftedCauses: MasterCause[] = lifted.map(item => ({ key: `unheld:${item.id.slice(0, 50)}`, detail: `${item.key}: hold or external block lifted; item can move again`, digest: String(item.revision) }));
  // GY-3345: unreadable peer messages keep already-delivered keys so none is delivered twice.
  const messages = config.forPerson ? [] : await Promise.resolve(effects.masterMessages?.() ?? []).catch(() => null);
  const causes = [...(await collectMasterCauses(cycle, open, sessions, liftedCauses)), ...messageCauses(messages ?? [], config.cliPath, config.peers?.map(peer => peer.name) ?? [])];
  const current = new Set(causes.map(cause => cause.key));
  if (!messages) for (const key of Object.keys(state.master.subjects)) if (key.startsWith('message:')) current.add(key);
  for (const item of open) if (item.mergeLedger?.state === 'intent' && item.mergeLedger.head === item.candidate?.sha && item.mergeLedger.baseTip)
    current.add(`base:${item.mergeLedger.baseTip}`);
  for (const key of Object.keys(state.master.subjects)) if (!current.has(key)) delete state.master.subjects[key];
  for (const key of Object.keys(state.master.subjectWakes)) {
    if (current.has(key) || (key.startsWith('not-moving:') && cycle.now() - Date.parse(state.master.subjectWakes[key]!) < notMovingWakeRepeatMs)) continue;
    delete state.master.subjectWakes[key];
  }
  const master = state.master;
  const handle = herdr.agents.find(agent => agent.name === (master.agentName ?? config.masterAgentName));
  const recoveryKey = masterKey(config, 'master:continuity');
  let recoveryFailed = false, recoveryError: string | undefined;
  if ((!master.continuity && sessions.initialize && (handle || master.startedAt || master.account)) || (!handle && master.continuity)) {
    try {
      if (master.continuity) await captureConversation(master.continuity.current);
      else master.continuity = await sessions.initialize!(master, handle, Object.values(state.actions).filter(action => action.kind === 'wake' && action.state === 'done').map(action => action.detail));
      if (state.actions[recoveryKey]?.state === 'failed') await note(cycle, recoveryKey, 'session', null, 'done', 'Master continuity recovery succeeded');
      await effects.persist(state);
    } catch (error) {
      recoveryFailed = true;
      recoveryError = message(error);
      const detail = `Master continuity recovery failed; retrying next cycle and retaining its state: ${recoveryError}`;
      if (state.actions[recoveryKey]?.detail !== detail) await note(cycle, recoveryKey, 'session', null, 'failed', detail);
      else touchStanding(state, recoveryKey, iso(cycle.now()));
    }
  }
  if (!handle) { await closeMigratedMasterPane(cycle); submitMasterLaunch(cycle, open, recoveryError); return; }
  if (!master.agentName) state.master = { ...master, agentName: handle.name ?? config.masterAgentName, pane: handle.pane_id ?? null, startedAt: cycle.snapshot.now, adopted: true };
  if (handle.pane_id) state.master.pane = handle.pane_id;
  if (!state.master.startedAt) state.master.startedAt = cycle.snapshot.now;
  if (!recoveryFailed && await masterPaneFailover(cycle, handle, open)) return;
  // GY-4029: unclaimed attention past 30 min with no live master registry session triggers relaunch.
  if (unclaimedAttention(open, cycle.now()).length && sessions.live && !(await sessions.live()).length) {
    await closePane(effects, handle.pane_id);
    submitMasterLaunch(cycle, open, undefined, handle.pane_id ?? null);
    return;
  }
  const repeatDue = (cause: { key: string; repeatMs?: number }) => {
    if (!cause.repeatMs) return false;
    const last = Date.parse(state.master.subjectWakes[cause.key] ?? '');
    return !Number.isFinite(last) || cycle.now() - last >= cause.repeatMs;
  };
  const changed = causes.filter(cause => {
    if (cause.quiet) return false;
    if (cause.key.startsWith('not-moving:') && cause.repeatMs) return repeatDue(cause);
    return state.master.subjects[cause.key] !== cause.digest || repeatDue(cause);
  });
  const target = handle.pane_id ?? state.master.pane ?? handle.name;
  const since = Date.parse(state.master.lastWake?.at ?? state.master.startedAt ?? cycle.snapshot.now);
  const intervalMs = heartbeatIntervalMinutes(config.run.masterHeartbeatMinutes ?? 30, state.master.heartbeatStreak) * 60_000;
  const heartbeat = !changed.length && movable.length > 0 && cycle.now() - since >= intervalMs;
  if ((!changed.length && !heartbeat) || !target || !sessions.wake) {
    if (!lifted.length) state.master.heldIds = unmovableIds;
    if (!movable.length) state.master.heartbeatStreak = 0;
    return;
  }
  const prompt = changed.length ? masterCausePrompt(changed) : `Mainworks coordinator heartbeat: open in-scope work remains. Continue from node ${stableCliPath(config.cliPath)} master status, diagnose stalled work and advance typed agent actions with every gate intact. Act without asking for routine human approval.`;
  const key = masterKey(config, 'master:wake');
  cycle.launcher.submit(key, [], async sink => {
    try {
      await sessions.wake!(target, prompt, state.master.continuity);
      const at = iso(cycle.now());
      for (const cause of changed) {
        state.master.subjects[cause.key] = cause.digest;
        if (cause.repeatMs) state.master.subjectWakes[cause.key] = at;
      }
      state.master.lastWake = { at, causes: changed.map(cause => cause.key).slice(0, 20), heartbeat };
      state.master.heartbeatStreak = heartbeat ? state.master.heartbeatStreak + 1 : 0;
      state.master.heldIds = unmovableIds;
      sink.push(await recordAction(cycle, key, 'wake', null, 'done', prompt, { attempts: 1 }));
    } catch (error) { sink.push(await recordAction(cycle, key, 'wake', null, 'failed', `Could not wake the master: ${message(error)}`)); }
  });
}

/** GY-3237: close a master pane left in a migrated private Herdr workspace so the master relaunches into the main workspace. */
async function closeMigratedMasterPane(cycle: Cycle) {
  const { config, state, effects } = cycle, sessions = effects.masterSession, pane = state.master.pane;
  const workspace = pane ? herdrWorkspaceOf(pane) : null;
  if (!sessions?.closeMigratedPane || !config.herdrInstance || !pane || !workspace || workspace === config.herdrWorkspace) return;
  const key = `${masterKey(config, 'master:migrate-pane')}:${pane}`;
  if (cycle.state.actions[key]?.state === 'done') return;
  try { await sessions.closeMigratedPane(pane, config.herdrInstance); }
  catch (error) {
    if (!paneAlreadyGone(error)) {
      await note(cycle, key, 'failover', null, 'failed', `Could not close the master pane ${pane} the Herdr migration left in workspace ${workspace}: ${message(error)}`);
      return;
    }
  }
  state.master = { ...state.master, pane: null };
  await note(cycle, key, 'failover', null, 'done', `Closed the master pane ${pane} the Herdr migration left in workspace ${workspace}; the private server can drain and the master relaunches into workspace ${config.herdrWorkspace} with a confinement that reaches it`);
}

/** GY-3091: end every live master-role registry session before launching a replacement (sparing unrecorded sessions within launch grace). */
async function endPreviousMasterSessions(cycle: Cycle, closedPane: string | null) {
  const { state, config, effects } = cycle, sessions = effects.masterSession!;
  if (!sessions.end) return;
  const recorded = state.master.session;
  const live = sessions.live ? (await sessions.live()).filter(session => session.id === recorded || cycle.now() - Date.parse(session.selectedAt) >= launchGraceMs).map(session => session.id)
    : recorded ? [recorded] : [];
  const agent = state.master.agentName ?? config.masterAgentName, pane = closedPane ?? state.master.pane;
  for (const id of live) {
    const reason = id === recorded && pane ? `the master session's pane ${pane} is absent from Herdr's inventory; the loop launches its replacement`
      : `no pane in Herdr's inventory runs the master agent ${agent}${pane ? ` (the loop's last master pane ${pane} is absent)` : ''}; the loop launches its replacement`;
    try { await sessions.end(id, reason); }
    catch (error) { throw new Error(`Could not end the previous master registry session ${id} (${reason}): ${message(error)}`); }
  }
}

/** Launch the absent or failed-over master session on the launcher, ending previous registry sessions first. */
function submitMasterLaunch(cycle: Cycle, open: Work[], recoveryError?: string, closedPane: string | null = null) {
  const { config, state, effects, launcher } = cycle, sessions = effects.masterSession!;
  const launchKey = masterKey(config, masterLaunchKey);
  if (cycle.checkoutTrustRefused?.has('master')) return;
  const standing = state.actions[launchKey];
  if (standing?.state === 'failed' && standing.attempts >= masterLaunchBackoffAfter && cycle.now() - Date.parse(standing.at) < masterLaunchRetryMs(standing.attempts)) return;
  if (launcher.busy(launchKey)) return;
  const failoverKey = masterKey(config, masterFailoverKey);
  launcher.submit(launchKey, [], async sink => {
    let pendingFailover: { account: string; count: number; error: unknown; detail: string } | null = null;
    let clearedHolds = false;
    const flushFailover = async () => {
      if (!pendingFailover) return;
      sink.push(await recordAction(cycle, failoverKey, 'failover', null, 'done', pendingFailover.detail, { attempts: pendingFailover.count }));
      pendingFailover = null;
    };
    for (;;) {
      const unusable = activeUnusableAccounts(state.master, cycle.now());
      state.master.unusableAccounts = unusable;
      const exclude = Object.keys(unusable);
      try {
        await endPreviousMasterSessions(cycle, closedPane);
        const causes = await collectMasterCauses(cycle, open, sessions);
        const { recoveryFailures, ...oldMaster } = state.master;
        const failures = recoveryError ? [...recoveryFailures, { at: iso(cycle.now()), error: recoveryError, master: oldMaster }] : recoveryFailures;
        const previous = recoveryError ? null : state.master.continuity;
        const recoveryHandoff = recoveryError ? `Previous native history is unreadable and has NOT been recovered. Recovery error: ${recoveryError}. Its history and original session provenance are retained in master.recoveryFailures; retry recovery from those references when readable. Continue current authoritative work without waiting for human approval.` : '';
        const launched = await sessions.launch([masterHandover({ work: open, cliPath: config.cliPath }), ...(recoveryError ? [recoveryHandoff] : []), ...(causes.some(cause => !cause.quiet) ? [masterCausePrompt(causes.filter(cause => !cause.quiet))] : [])].join('\n'), previous, exclude.length ? { exclude } : undefined);
        const at = iso(cycle.now());
        state.master = { ...emptyMasterSession(), ...launched, continuity: launched.continuity ?? previous, recoveryFailures: failures, startedAt: at,
          unusableAccounts: activeUnusableAccounts(state.master, cycle.now()),
          subjects: Object.fromEntries(causes.map(cause => [cause.key, cause.digest])),
          subjectWakes: {
            ...Object.fromEntries(Object.entries(state.master.subjectWakes).filter(([key, sentAt]) => key.startsWith('not-moving:') && cycle.now() - Date.parse(sentAt) < notMovingWakeRepeatMs)),
            ...Object.fromEntries(causes.filter(cause => cause.repeatMs).map(cause => [cause.key, at])),
          },
          lastWake: causes.length ? { at, causes: causes.map(cause => cause.key).slice(0, 20), heartbeat: false } : null,
          heartbeatStreak: 0,
          heldIds: open.filter(item => !canMoveForHeartbeat(item, open, cycle.now())).map(item => item.id) };
        await flushFailover();
        sink.push(await recordAction(cycle, launchKey, 'session', null, 'done', `Launched the master session ${launched.agentName} in pane ${launched.pane}`, { attempts: 1 }));
        return;
      } catch (error) {
        const exhausted = exclude.length > 0 && (error as { accountsExhausted?: unknown })?.accountsExhausted === true && !capacityRefusal(error);
        if (exhausted) {
          state.master.unusableAccounts = {};
          if (!pendingFailover && !clearedHolds) { clearedHolds = true; continue; }
        }
        let reportError = error;
        if (exhausted && pendingFailover) { reportError = pendingFailover.error; pendingFailover = null; }
        else {
          await flushFailover();
          const reason = masterLaunchFailureReason(error);
          const failedAccount = typeof (error as { account?: unknown })?.account === 'string' && (error as { account: string }).account ? (error as { account: string }).account : null;
          if (failedAccount && reason && !exclude.includes(failedAccount)) {
            const priorFailure = state.master.launchFailures?.[failedAccount];
            const count = priorFailure?.reason === reason ? priorFailure.count + 1 : 1;
            if (count >= masterAccountFailoverAfter && !clearedHolds) {
              state.master.unusableAccounts = { ...unusable, [failedAccount]: { until: iso(cycle.now() + masterAccountHoldMs), reason: reason.slice(0, 500) } };
              const rest = { ...(state.master.launchFailures ?? {}) };
              delete rest[failedAccount];
              state.master.launchFailures = rest;
              const summary = `Skipped ${failedAccount} for the master for 1 hour after ${count} identical launch failures (${message(error)}); trying the next account.`;
              pendingFailover = { account: failedAccount, count, error, detail: summary.replace(/\s+/g, ' ').slice(0, actionDetailMax) };
              continue;
            }
            state.master.launchFailures = { ...(state.master.launchFailures ?? {}), [failedAccount]: { reason: reason.slice(0, 500), count, at: iso(cycle.now()) } };
          }
        }
        const reportReason = masterLaunchFailureReason(reportError), prior = state.actions[launchKey];
        const same = !!reportReason && prior?.state === 'failed' && normalizeFailureReason(prior.detail.replace(/\bin pane\s+\S+/g, 'in pane')).endsWith(reportReason);
        const attempts = same ? (prior.attempts ?? 0) + 1 : 1;
        const retried = iso(cycle.now() + masterLaunchRetryMs(Math.max(attempts, masterLaunchBackoffAfter)));
        const detail = attempts >= masterLaunchBackoffAfter
          ? `The master session's launch failed the same way ${attempts} times, so the loop backs off and retries it at ${retried} instead of opening a pane each cycle: ${message(reportError)}`
          : `The master session could not be launched; the next cycle tries again: ${message(reportError)}`;
        sink.push(await recordAction(cycle, launchKey, 'session', null, 'failed', detail.slice(0, actionDetailMax), { attempts }));
        if ((reportError as { accountsExhausted?: unknown })?.accountsExhausted === true && !capacityRefusal(reportError)) await reportUnservedAttention(cycle, open, reportError);
        return;
      }
    }
  });
}

/** GY-4029: when no account can run the master, mark unclaimed attention items as master-spent so they list for the owner. */
async function reportUnservedAttention(cycle: Cycle, open: Work[], error: unknown) {
  const skipped = ((error as { skipped?: { environment: string; profile: string; reason: string }[] })?.skipped ?? []).slice(0, 40);
  const accounts = skipped.length ? skipped.map(skip => ({ account: skip.environment.slice(0, 80), profile: skip.profile.slice(0, 80), resetsAt: null, reason: skip.reason.slice(0, 500) }))
    : [{ account: 'none', profile: 'master', resetsAt: null, reason: message(error).slice(0, 500) || 'no account can run the master' }];
  const items = new Map(unclaimedAttention(open, cycle.now()).map(({ item }) => [item.id, item]));
  for (const item of items.values()) await Promise.resolve(cycle.effects.reportCapacity?.(item, { event: 'spent', role: 'master', accounts }))
    .catch(failure => cycle.log(`[mainworks-master] could not list ${item.key} for the owner: ${message(failure)}`));
}

/** GY-2949: fail over a master pane that hit a provider limit, exited, or sat as a bare shell for two cycles. */
async function masterPaneFailover(cycle: Cycle, handle: RuntimeSession, open: Work[]) {
  const { state, effects, clock } = cycle, sessions = effects.masterSession!, master = state.master;
  if (cycle.launcher.busy(masterKey(cycle.config, masterLaunchKey))) return;
  const exited = endedRuntimeStates.includes(handle.agent_status ?? '');
  let notice: ExhaustionSignal | null = null;
  const pane = handle.pane_id ?? master.pane ?? null;
  if (pane) {
    const screen = await Promise.resolve(effects.sessionScreen?.({ pane, agentName: master.agentName })).catch(() => null) ?? null;
    if (screen !== null) notice = detectRuntimeExhaustion(screen, master.runtime, clock);
  }
  const bare = handle.agent === null && !exited;
  master.misses = bare ? master.misses + 1 : 0;
  if (!notice && !exited && !(bare && master.misses >= 2)) return;
  let reason = notice ? `its pane showed its provider's limit notice: ${notice.reason}` : bare ? 'its pane held a bare shell with no agent on two consecutive cycles, so the session is gone' : `its pane's runtime reports ${handle.agent_status}, so the session is gone`;
  const key = masterKey(cycle.config, 'master:failover');
  try {
    if (notice && master.account && sessions.exhaust) {
      const checked = await sessions.exhaust(master.account, notice);
      if (checked?.available || checked?.until && Date.parse(checked.until) <= clock) {
        if (!exited && !(bare && master.misses >= 2)) return;
        notice = null;
        reason = 'its session exited; its account passed the live check';
      } else if (checked?.until) {
        notice = { ...notice, reason: checked.reason ?? notice.reason, resetsAt: checked.until };
        reason = `its account failed the live request: ${notice.reason}`;
      }
    }
    await closePane(effects, handle.pane_id);
    state.master = { ...master, agentName: null, pane: null, runtime: null, adopted: false, rotations: master.rotations + 1, misses: 0,
      lastEnd: { cause: notice ? 'exhausted' : 'exited', at: iso(clock), detail: reason.slice(0, 500) },
      limitedUntil: notice?.resetsAt ?? null };
    await note(cycle, key, 'failover', null, 'done', `The master session ${master.agentName} is treated as absent (${reason}); the account it spent is held until its reset, and the master launches on the role's next account`);
  } catch (error) { await note(cycle, key, 'failover', null, 'failed', `Could not fail the master session over: ${message(error)}`); return true; }
  submitMasterLaunch(cycle, open, undefined, pane);
  return true;
}
