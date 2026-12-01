// Concern: the long-running loop — cycle scheduling, config reload, the watchdog, and the restart onto a newly served commit.
import { setTimeout as delay } from 'node:timers/promises';
import { mergeLedgerKinds, mergeTrialKind } from '../model/merge-ledger.js';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigReload } from '../master/config.js';
import type { MasterConfig } from '../master/profiles.js';
import { defaultChildRun } from '../child-runner.js';
import { carryUndeclared } from './state.js';
import { actionLine, acquireDaemonLock, masterSummary, type DaemonAction, type DaemonState, message, storeAction } from './state.js';
export { actionLine } from './state.js';
import { boundedPersist, cycleFailureCeiling, cycleFailureIncidentThreshold, describeFailingCall, loopLiveness, markedEffects, namedEffects, noteCycleFailure, noteCycleSuccess, noteUnhandled, watchdogPlan } from './liveness.js';
import type { DaemonEffects } from './effects.js';
import { Launcher, defaultLaunchConcurrency, runCycle } from './cycle.js';
import { awaitSupervisorRestart, detectLoopSupervisorUnit, loopUnitDirectory, repointDeployUnit, restartEndedBySupervisorStop } from '../install/loop-unit.js';
import { launchdSystemctl } from '../install/launchd.js';
import { installDirectory } from '../install/secrets.js';
import { installIdFor } from '../install/types.js';
import { noteDeployRelease } from './deploy-release.js';
import { mergeWriterInFlight, mergeWriterSummary } from './cycle-merge-writer.js';
import { noteBatchGateStopping } from './cycle-batch-gate.js';
import { detachRuns } from '../runner/registry.js';
import { loopRestartRequestPath } from './state.js';
import { deployRecordPath, readDeployRecord } from '../deploy-watch.js';
import { cliCommit } from '../protocol-version.js';
import { deployUnitOf } from '../install/units.js';
import { activeCliRoot } from '../install/cli-release.js';
import { loopCodeRoot } from './checkout-state.js';
import { noteControlPlane } from './compose-recovery.js';

/** The compact daemon view `master status` joins onto Mainworks truth. */
export function daemonSummary(state: DaemonState, now: number, intervalMs: number, hostId?: string, masterAgent?: { agent_status?: string }) {
  const lastCycleAt = state.lastCycleAt ? Date.parse(state.lastCycleAt) : Number.NaN;
  const lagMs = Number.isFinite(lastCycleAt) ? now - lastCycleAt : null;
  const recent = Object.entries(state.actions).map(([key, action]) => ({ key, ...action })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const liveness = loopLiveness(state, now, intervalMs, hostId);
  return {
    running: !!state.lock && lagMs !== null && (lagMs < Math.max(3 * intervalMs, 120_000) || liveness.state === 'running'),
    liveness, failures: state.failures,
    lock: state.lock, cycle: state.cycle, lastCycleAt: state.lastCycleAt, lagMs,
    actions: recent.slice(0, 40),
    metrics: state.metrics.at(-1) ?? null,
    mergeWriter: mergeWriterSummary(state.mergeWriter, now),
    release: state.release,
    launchBackoff: state.launchBackoff,
    canaries: state.canaries,
    config: state.config,
    master: masterSummary(state.master, now, masterAgent),
    controlPlane: state.controlPlane,
  };
}

/** Adopt a reloaded master.json into the running loop, or record why it was refused. */
export async function noteConfigReload(state: DaemonState, reload: ConfigReload, persist: DaemonEffects['persist']) {
  const previous = state.config;
  state.config = carryUndeclared(previous, { at: reload.at, changed: reload.changed.slice(0, 100), refused: reload.refused?.slice(0, 1000) ?? null });
  const noted: DaemonAction[] = [];
  if (reload.refused && previous?.refused !== state.config.refused) noted.push(storeAction(state, `config:refused:${reload.at}`, { kind: 'config', work: null, principal: null, state: 'failed', detail: state.config.refused!, attempts: 1, epoch: null, cycle: state.cycle, at: reload.at }));
  if (reload.workspace) noted.push(storeAction(state, `config:herdr-workspace:${reload.at}`, { kind: 'config', work: null, principal: null, state: 'done', detail: `Switched herdrWorkspace from ${reload.workspace.from} to ${reload.workspace.to}: ${reload.workspace.reason}`, attempts: 1, epoch: null, cycle: state.cycle, at: reload.at }));
  if (reload.changed.length) noted.push(storeAction(state, `config:${reload.at}`, { kind: 'config', work: null, principal: null, state: 'done', detail: `Adopted .graphyard/master.json changes without a restart: ${reload.changed.join(', ')}`, attempts: 1, epoch: null, cycle: state.cycle, at: reload.at }));
  if (noted.length || previous?.refused !== state.config.refused) await persist(state);
  return noted;
}

/** Take back the headless runs a restart left running (GY-453). */
async function adoptHeadlessRuns(effects: DaemonEffects, log: (line: string) => void) {
  if (!effects.adoptRuns) return [];
  try {
    const adopted = await effects.adoptRuns();
    if (adopted.length) log(`[mainworks-master] adopted ${adopted.length} headless run(s): ${adopted.map(run => `${run.name} (${run.role} for ${run.work})`).join(', ')}`);
    return adopted;
  } catch (error) { log(`[mainworks-master] could not adopt the headless runs a restart left: ${message(error)}`); return []; }
}

/** The request a confined master files with `master restart`: the loop restarts through its unit once it reads it. */

/** The restart cause a confined master's `master restart` request gives; it never waits for the handover window. */
const restartRequestedCause = 'a master restart was requested';

/** GY-3165: minutes the loop runs before it adopts a newly served release when master.json sets no `run.handoverMinutes`. */
const defaultHandoverMinutes = 15;

/**
 * Why the loop should restart now, or null: the deploy unit serves a commit other than the one this
 * process loaded and the checkout holds it, so a restart loads it; or a confined master filed a
 * restart request. `head` reads the commit the loop's code checkout holds. The record is the
 * control plane's own regardless of which repository it names (GY-2955): an install managing a
 * different repository still restarts its loop onto the revision the upgrade served.
 */
export function restartCause(config: Pick<MasterConfig, 'credentialFile' | 'cliPath'>, root: string, loaded: string | null, head = () => cliCommit(activeCliRoot(loopCodeRoot(config.cliPath, root)))): string | null {
  if (existsSync(loopRestartRequestPath(config))) return restartRequestedCause;
  const serving = readDeployRecord(deployRecordPath(root))?.tip ?? null;
  return serving && loaded && serving !== loaded && head() === serving ? `the deploy unit serves ${serving.slice(0, 12)}, not ${loaded.slice(0, 12)} this loop loaded` : null;
}

/** `systemctl --user --no-block restart` of the unit this loop runs under, ended by the stop it causes. */
async function restartThroughUnit() {
  const unit = detectLoopSupervisorUnit();
  if (!unit) throw new Error('this loop runs under no graphyard-master supervisor unit, so it cannot restart itself through one');
  try { await awaitSupervisorRestart(() => process.platform === 'darwin' ? Promise.resolve(launchdSystemctl(['--user', '--no-block', 'restart', unit])) : defaultChildRun('systemctl', ['--user', '--no-block', 'restart', unit])); }
  catch (error) { if (!restartEndedBySupervisorStop(error)) throw error; }
}

/**
 * GY-3148: how long a restart the deploy unit's served release owes may wait for the merge flights
 * in flight to settle inside the loop that started them. Past the bound the loop restarts anyway:
 * since GY-3159 each merge flight's trial runs detached from this process (its own session, under
 * systemd its own transient scope), so the restart leaves it running and the next loop adopts it —
 * the trial keeps its own verdict (merged, or refused for its own failure) instead of being
 * discarded. Four minutes, since the loop looks between cycles and owes the restart within five.
 */
export const releaseAdoptionBoundMs = 4 * 60_000;

/** What runs in the deploy unit (GY-3136): the commit its watch process loaded, and whether a deploy pass is in progress (any process besides the watch). */
export interface DeployUnitProcess { unit: string; commit: string | null; busy: boolean }

/**
 * Reads the deploy unit beside this loop's unit from its cgroup: each process's command line, the
 * watch's being `upgrade --watch`; the process running `<root>/src/cli.ts` (or `<root>/dist/cli.mjs`) loaded the commit `root`
 * holds. Any other process (git, npm, docker, install) is a deploy pass at work. Null outside systemd.
 */
export function readDeployUnitProcess(read: (file: string) => string = file => readFileSync(file, 'utf8'), commitOf: (root: string) => string | null = cliCommit): DeployUnitProcess | null {
  try {
    const own = read('/proc/self/cgroup').match(/^0::(\/.*\/)((?:graphyard|mainworks)-master[^/\s]*\.service)(?:\/.*)?$/m);
    if (!own) return null;
    const unit = deployUnitOf({ master: own[2] });
    let commit: string | null = null, busy = false;
    for (const pid of read(`/sys/fs/cgroup${own[1]}${unit}/cgroup.procs`).split('\n').filter(Boolean)) {
      let args: string[];
      try { args = read(`/proc/${pid}/cmdline`).split('\0'); } catch { continue; }
      if (!(args.includes('upgrade') && args.includes('--watch'))) { busy = true; continue; }
      const cli = args.find(arg => arg.endsWith('/src/cli.ts') || arg.endsWith('/dist/cli.mjs'));
      if (cli) commit = commitOf(dirname(dirname(cli)));
    }
    return { unit, commit, busy };
  } catch { return null; }
}

/**
 * Why the deploy unit should restart now, or null (GY-3136): its watch runs older code than the
 * commit it last served and no deploy pass is in progress, so a restart loads the served code —
 * the deploy-watch twin of restartCause. Once per served commit: `restarted` names the commits
 * already restarted for, so a unit that still runs old code after its restart is not restarted again.
 */
function deployRestartCause(root: string, running: DeployUnitProcess | null, restarted: (serving: string) => boolean): { serving: string; reason: string } | null {
  const serving = readDeployRecord(deployRecordPath(root))?.tip ?? null;
  if (!serving || !running?.commit || running.busy || running.commit === serving || restarted(serving)) return null;
  return { serving, reason: `${running.unit} runs ${running.commit.slice(0, 12)}, older code than ${serving.slice(0, 12)} it serves` };
}

/** The loop's own events that wake it (GY-3642): a merge, a finished trial, an accepted submission. */
const ownWakeKinds: ReadonlySet<string> = new Set([mergeLedgerKinds.pushed, mergeLedgerKinds.reconciled, mergeTrialKind, 'submit']);

/**
 * Supervised entry point. The process owns no lease and no credential beyond the coordinator token,
 * so a restart is always safe. A cycle that throws is recorded, logged and retried after a growing
 * delay; only a stop signal ends the loop. Between cycles the loop restarts through its unit when
 * the deploy unit serves a commit it did not load and the loop has run `run.handoverMinutes`
 * (GY-3165; earlier serves wait for that window and batch into one restart): it waits for a merge flight in flight to settle,
 * but only within `releaseAdoptionBoundMs`, past which it restarts anyway — each flight's trial
 * runs detached from this process, the restart leaves it running, and the next loop adopts it
 * (GY-3148, GY-3159).
 */
export async function runDaemon(config: MasterConfig, state: DaemonState, raw: DaemonEffects, options: { once?: boolean; intervalMs: number | (() => number); identity: { pid: number; host: string }; signals?: NodeJS.Signals[]; now?: () => number; log?: (line: string) => void;
  environment?: Record<string, string | undefined>;
  reload?: () => Promise<ConfigReload>;
  process?: Pick<NodeJS.Process, 'on' | 'off'>;
  /** The checkout whose deploy record names the serving commit; absent, the loop never restarts itself. */
  root?: string;
  restartLoop?: () => Promise<unknown>;
  /** Reads what runs in the deploy unit (GY-3136); defaults to its cgroup. */
  deployUnit?: () => DeployUnitProcess | null;
  restartDeploy?: (unit: string) => Promise<unknown>;
  /** GY-3756: points the deploy unit at the served release before its restart; null when it starts it, else why not. */
  repointDeploy?: (unit: string) => Promise<string | null>;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * The control plane's event ledger, newest first. Polled during the wait: an event another actor
   * wrote (a submission, a verdict, an unblock, a release) ends the wait, so the next stage starts
   * at once; a burst is one wake, and the interval stays the upper bound. GY-3642: the loop's own
   * merges, finished trials and accepted submissions wake it too; its other writes, its persist
   * write among them, do not.
   */
  events?: { read: () => Promise<{ seq: string | number; actor: string; kind?: string }[]>; self: string; pollMs?: number }; }) {
  const now = options.now ?? Date.now, log = options.log ?? (line => console.error(line));
  const interval = () => typeof options.intervalMs === 'function' ? options.intervalMs() : options.intervalMs;
  const host = options.process ?? process;
  let stopping = false;
  const waking = new AbortController();
  const stop = () => { stopping = true; noteBatchGateStopping(state); waking.abort(); };
  const signals = options.signals ?? ['SIGTERM', 'SIGINT'];
  for (const signal of signals) host.on(signal, stop);
  const unlisten = () => { for (const signal of signals) host.off(signal, stop); };
  try {
    // GY-4489: the supervisor's watchdog is fed only when a cycle completes, so a loop whose cycles
    // all fail for longer than the watchdog window is restarted by its supervisor. In-cycle progress
    // still stamps state.lock.heartbeatAt so loopLiveness sees a slow progressing cycle as running.
    const watchdog = watchdogPlan(options.environment ?? process.env, interval());
    if (watchdog.refusal) log(`[mainworks-master] ${watchdog.refusal}`);
    const supervisorNotify = async (beat: 'ready' | 'alive') => { if (!watchdog.supervised) return; try { await raw.notify?.(beat); } catch (error) { log(`[mainworks-master] supervisor notification failed: ${message(error)}`); } };
    let progress: () => void = () => {};
    let cycling = true;
    const effects = boundedPersist(namedEffects(markedEffects(raw, () => progress())));
    acquireDaemonLock(state, options.identity, now(), interval());
    state.release = carryUndeclared(state.release, raw.loadedRelease ?? null);
    await effects.persist(state);
    await supervisorNotify('ready');
    progress = () => {
      if (cycling && state.lock) state.lock = { ...state.lock, heartbeatAt: new Date(now()).toISOString() };
    };
    await adoptHeadlessRuns(effects, log);
    const unhandled = (origin: 'unhandledRejection' | 'uncaughtException') => (error: unknown) => {
      const entry = noteUnhandled(state, error, origin, now());
      log(`[mainworks-master] ${origin} caught at the process level during cycle ${entry.cycle} (${state.failures.unhandled} so far); the loop keeps running: ${entry.reason}`);
      effects.persist(state).catch(() => {});
    };
    const onRejection = unhandled('unhandledRejection'), onException = unhandled('uncaughtException');
    host.on('unhandledRejection', onRejection); host.on('uncaughtException', onException);
    const cycles: { cycle: number; actions: number }[] = [], failed: { cycle: number; call: string | null; reason: string; delayMs: number }[] = [];
    const pause = (ms: number) => options.delay ? options.delay(ms, waking.signal) : delay(ms, undefined, { signal: waking.signal });
    let seen: number | null = null;
    // GY-3148: when the loop first saw the restart cause while merge trials were in flight; null while no wait is running.
    let restartWaitedFrom: number | null = null;
    // GY-3165: a served release is adopted only once the loop has run `run.handoverMinutes`, so the
    // serves landing in that window batch into one restart onto whatever is newest when it opens.
    const startedAt = now();
    let handoverLogged = false;
    // The CLI master.json names when a reload refused it because this loop is bound to another (GY-3454).
    let movedCli: string | null = null;
    // True when another actor wrote an event since the last read; the first read only sets the mark.
    const fresh = async () => {
      try {
        const rows = await options.events!.read(), newest = Math.max(0, ...rows.map(row => Number(row.seq)));
        const woke = seen !== null && rows.some(row => Number(row.seq) > seen! && (row.actor !== options.events!.self || ownWakeKinds.has(row.kind ?? '')));
        seen = Math.max(seen ?? 0, newest);
        return woke;
      } catch { return false; }
    };
    const restartPending = () => !!options.root && existsSync(loopRestartRequestPath(config));
    const sleep = async (ms: number) => {
      if (!options.events) return pause(ms);
      const end = now() + ms;
      if (seen === null) await fresh();
      while (!stopping && now() < end) {
        if (restartPending()) return;
        await pause(Math.min(end - now(), options.events.pollMs ?? 2_000));
        if (!stopping && (restartPending() || await fresh())) return;
      }
    };
    const launcher = new Launcher(config.run.launchConcurrency ?? defaultLaunchConcurrency);
    try {
      while (!stopping) {
        let phase: 'reload' | 'cycle' = 'reload', wait = interval();
        try {
          if (options.reload) for (const action of await noteConfigReload(state, await options.reload().then(reload => { config = reload.config; movedCli = reload.cliPath ?? null; return reload; }), effects.persist)) log(`[mainworks-master] ${action.kind} ${action.state}: ${action.detail}`);
          phase = 'cycle';
          cycling = true;
          const result = await runCycle(config, state, effects, now, launcher, log, progress);
          cycling = false;
          // Persisting the completed cycle also marks progress; keep that heartbeat at completion.
          if (state.lock) state.lock = { ...state.lock, heartbeatAt: state.lastCycleAt! };
          await noteControlPlane(state, null, now(), effects.composeServer, log);
          const recovered = noteCycleSuccess(state);
          if (recovered) await effects.persist(state);
          // GY-4489: feed the supervisor watchdog only after a cycle completes.
          await supervisorNotify('alive');
          if (recovered >= cycleFailureIncidentThreshold) await raw.reportCycleFailure?.().catch(() => {});
          cycles.push({ cycle: result.metrics.cycle, actions: result.actions.length });
          for (const action of result.actions) log(actionLine(result.metrics.cycle, action));
          log(`[mainworks-master] cycle ${result.metrics.cycle} complete with ${result.metrics.open} open and ${result.actions.length} action(s)${recovered ? `; recovered after ${recovered} failed cycle(s)` : ''}`);
        } catch (error) {
          const failure = await noteCycleFailure(state, error, phase, { now: now(), intervalMs: interval(), ceilingMs: cycleFailureCeiling(watchdog.windowMs), persist: effects.persist });
          failed.push({ cycle: failure.cycle, call: failure.call, reason: failure.reason, delayMs: failure.delayMs });
          log(`[mainworks-master] cycle ${failure.cycle} failed in ${describeFailingCall(failure)}: ${failure.reason}; ${state.failures.consecutive} consecutive failure(s), the next cycle runs in ${Math.round(failure.delayMs / 1000)}s`);
          wait = failure.delayMs;
          await noteControlPlane(state, { ...failure, answered: typeof (error as { status?: unknown })?.status === 'number' }, now(), effects.composeServer, log);
          if (state.controlPlane) await effects.persist(state).catch(() => {});
          if (state.failures.consecutive >= cycleFailureIncidentThreshold) await raw.reportCycleFailure?.().catch(() => {});
        }
        cycling = false;
        const deploy = options.root && !stopping ? (options.deployUnit ?? readDeployUnitProcess)() : null;
        // GY-3756: the watch's release, read from its process, against the served one; status warns past 10 minutes apart.
        if (deploy) noteDeployRelease(state, deploy.commit, readDeployRecord(deployRecordPath(options.root!))?.tip ?? null, now());
        const deployCause = deploy && deployRestartCause(options.root!, deploy, serving => state.actions[`deploy-unit-restart:${serving}`]?.state === 'done');
        if (deploy && deployCause) {
          const { serving, reason } = deployCause;
          let detail = `Restarted ${deploy.unit} through systemd: ${reason}`, outcome: 'done' | 'failed' = 'done';
          // A unit naming an old release would restart onto it again: it is pointed at the served release first, and left running when that fails.
          const refused = await (options.repointDeploy ?? (async unit => repointDeployUnit({ unitPath: join(loopUnitDirectory(), unit), installDir: installDirectory(installIdFor(config.repository)) })))(deploy.unit).catch(message);
          if (refused) { outcome = 'failed'; detail = `Did not restart ${deploy.unit} (${reason}): ${refused}`; log(`[mainworks-master] ${detail}`); }
          else {
            log(`[mainworks-master] restarting ${deploy.unit}: ${reason}`);
            try { await (options.restartDeploy ?? (unit => process.platform === 'darwin' ? Promise.resolve(launchdSystemctl(['--user', '--no-block', 'restart', unit])) : defaultChildRun('systemctl', ['--user', '--no-block', 'restart', unit])))(deploy.unit); }
            catch (error) { outcome = 'failed'; detail = `Could not restart ${deploy.unit} (${reason}): ${message(error)}`; log(`[mainworks-master] ${detail}`); }
          }
          storeAction(state, `deploy-unit-restart:${serving}`, { kind: 'deployment', work: null, principal: null, state: outcome, detail: detail.slice(0, 1000), attempts: 1, epoch: null, cycle: state.cycle, at: new Date(now()).toISOString() });
          await effects.persist(state).catch(() => {});
        }
        // A restart would cut a merge flight's landing short, so it waits for the flight to settle
        // — but only within `releaseAdoptionBoundMs` (GY-3148). Past the bound the loop restarts
        // anyway: its trials run detached from this process (GY-3159), so the restart leaves each
        // one running and the next loop adopts it — the trial reaches its own verdict instead of
        // being discarded as the restart's own refusal.
        // GY-3454: a deploy that moves master.json's cliPath to the serving release is adopted at
        // once — the loop's own cliPath still names the release it loaded, so only the moved one can.
        const found = options.root && !stopping ? restartCause(movedCli ? { ...config, cliPath: movedCli } : config, options.root, state.release?.commit ?? null) : null;
        const windowMs = (config.run.handoverMinutes ?? defaultHandoverMinutes) * 60_000;
        const immediate = found === restartRequestedCause || !!movedCli;
        const cause = found && (immediate || now() - startedAt >= windowMs) ? found : null;
        if (found && !cause && !handoverLogged) {
          handoverLogged = true;
          log(`[mainworks-master] a handover is pending: ${found}; the loop adopts the newest served release once it has run ${windowMs / 60_000} minute(s), at ${new Date(startedAt + windowMs).toISOString()}`);
        }
        const trialsInFlight = mergeWriterInFlight(state);
        if (!cause || !trialsInFlight) restartWaitedFrom = null;
        if (cause && (!trialsInFlight || immediate || now() - (restartWaitedFrom ??= now()) >= releaseAdoptionBoundMs)) {
          const running = state.mergeWriter.inFlights?.map(entry => entry.key) ?? [];
          log(`[mainworks-master] restarting through the supervisor unit${running.length ? `; the merge trial(s) of ${running.join(', ')} run on, detached, and the next loop adopts them` : ''}: ${cause}`);
          try { rmSync(loopRestartRequestPath(config), { force: true }); await (options.restartLoop ?? restartThroughUnit)(); }
          catch (error) { restartWaitedFrom = null; log(`[mainworks-master] the restart could not be asked: ${message(error)}`); }
        }
        if (options.once || stopping) break;
        try { await sleep(wait); } catch { /* woken to stop */ }
        if (!stopping && restartPending()) {
          log(`[mainworks-master] restarting through the supervisor unit: ${restartRequestedCause}`);
          try { rmSync(loopRestartRequestPath(config), { force: true }); await (options.restartLoop ?? restartThroughUnit)(); }
          catch (error) { log(`[mainworks-master] the restart could not be asked: ${message(error)}`); }
        }
      }
    } finally {
      if (launcher.pending) log(`[mainworks-master] waiting for ${launcher.pending} launch(es) in flight before stopping`);
      await launcher.idle();
      for (const action of launcher.drain()) log(`[mainworks-master] launch ${action.kind} ${action.state}: ${action.detail}`);
      unlisten();
      host.off('unhandledRejection', onRejection); host.off('uncaughtException', onException);
      log(`[mainworks-master] stopping: left ${detachRuns()} headless run(s) running, detached, for the next loop to adopt`);
      state.lock = null;
      await effects.persist(state).catch(() => {});
    }
    return { cycles, failed, stopped: stopping };
  } catch (error) {
    unlisten();
    throw error;
  }
}

