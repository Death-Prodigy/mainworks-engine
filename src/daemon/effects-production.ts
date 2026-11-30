import { sessionInventory } from '../session-inventory.js';
import { isSshKeyRefusal, readHostReadings, refreshHostHelper, syncClusterHosts, type HostReading } from '../hosts.js';
import { defaultLoginHomeTokenFile } from '../login-home.js';
import { setting } from '../setting.js';
// Concern: the production wiring of the cycle's effects — every read, launch and write the loop runs, bound to one coordinator process.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { accessSync, constants, existsSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { workerVerificationPump, moveBranchToHead } from './worker-verification.js';
import { investigatorAskPump } from './investigator-ask.js';
import { basename, delimiter, dirname, join } from 'node:path';
import { stripSystemdUnit } from '../model/contained-step.js';
import { restoreReproSecrets } from '../cli/repro.js';
import { ChildProcessError, type ChildRun, childRunner } from '../child-runner.js';
import type { Work } from '../model.js';
import { RefusedResponse } from '../model/refusal.js';
import { sweepManagedCheckouts } from '../producer.js';
import { fleetRequest } from '../fleet.js';
import { growWorkerPool } from '../master/worker-pool.js';
import { runCaretaker } from '../master/caretaker.js';
import { runPlanner } from '../master/planner.js';
import { endRegistrySlot, endRegistrySessionById, liveMasterSessions } from '../master/registry-slot.js';
import { dispatchEffects } from '../dispatch/effects.js';
import { dispatchReadTimeoutMs, readDispatchCursor, type DispatchCursor } from '../dispatch/cursor.js';
import { runDispatchTick } from '../dispatch/tick.js';
import { launchBoundMs } from '../master/launch-bound.js';
import { masterProfile, masterSessionEffects } from '../master/master-session.js';
import { type MasterConfig } from '../master/profiles.js';
import { agentToken, intentInput } from '../master/autonomy.js';
import { listHerdrAgents, closeHerdrPane, observeHerdrAgents } from '../master/herdr.js';
import { readSessionScreen, preservePartialWork } from '../master/launch.js';
import { checkoutTrustRefusals } from '../harness.js';
import { inspectWorkerCredentials } from '../master/config.js';
import { dispatchWork } from '../master/dispatch.js';
import { removeAttemptWorktree, worktreesDirectory } from '../master/worktrees.js';
import { stopOrphansOfRemovedWorktrees } from '../session-processes.js';
import { recordObservedExhaustion } from '../master/environments.js';
import { type DaemonState, writeDaemonState } from './state.js';
import { writeProjectMemory, recordedMasterMemory } from '../project-memory.js';
import { mergeCandidateHoldCause, mergeOpeningHold, openFlakyItem } from '../merge-writer/executor.js';
import { mergeRecordKey, mergeWriterReads, type GithubCallsOptions } from './cycle-merge-writer.js';
import { runServedPreviewCases } from '../merge-writer/served-previews.js';
import { runOnboardingTime } from '../onboarding-time.js';
import { postAlert } from './delivery-alerts.js';
import { postSlackText, slackAlertsOn } from '../master/slack.js';
import { readServeRecord, serveRecordPath } from '../serve-app.js';
import type { RelandInput } from '../merge-writer/serve-revert.js';
import { worktreeRoot } from '../install/worktree-root.js';
import { ensureTrialImage } from '../install/trial-image.js';
import { controlPlaneRecordPath, deployOnce, readControlPlaneRecord, updateNowPath } from '../deploy-watch.js';
import { watchPorts } from '../cli/upgrade.js';
import { loopCodeRoot } from './checkout-state.js';
import { readRelease } from '../protocol-version.js';
import { loopRunAdoption } from './run-adoption.js';
import { liveRuns } from '../runner/registry.js';
import { sessionScopes } from '../session-share.js';
import { runLogTail } from '../headless-session.js';
import { transcriptRun } from '../model/sessions.js';
import { refusedBodyDetail, type DaemonEffects } from './effects.js';
import { composeServer } from './compose-recovery.js';
import { leftoverDisk, pathsBytes } from './leftovers.js';
import { cpuCelsius } from './cpu-pressure.js';
import { cliReleasePath, repairCliStamp, servedCliRelease, sweepCliReleases } from '../install/cli-release.js';
import { declarationSlot, heavyJobLimit, heavyJobsDirectory, liveSlots, readHeavyDrain, writeMachines } from '../master/verification-slots.js';
import { collectUsage } from '../usage-capture.js';
import { fileFlakeBurst, fileFlakyCheck, upstreamFiler } from './control-plane.js';
import { trialRunsDirectory } from '../merge-writer/trial-run.js';
import { deployRecordPath, readDeployRecord } from '../deploy-watch.js';
import { mainworksVolumes, measureDiskUseByKind, reclaimMainworksLeftovers, reclaimJobLeftovers, stopOrphanTrialContainers, trialContainerMaxAgeMs } from './disk-headroom.js';
import { dataDirectory } from '../install/worktree-root.js';
import { durableTemporaryRoot, trialCheckoutRoots } from '../merge-writer/trial.js';
import { catalogHosts, warmCommitOnHosts } from '../merge-writer/remote-shards.js';
import { installDirectory, readInstallRecord } from '../install/secrets.js';
import { installIdFor } from '../install/types.js';
import { awaitSupervisorRestart, detectLoopSupervisorUnit, loopUnitDirectory, loopUnitOf, restartEndedBySupervisorStop } from '../install/loop-unit.js';
import { deployProject } from '../deploy-commands.js';

/** Effects bound to the real coordinator process; `config` may be a live source the loop reloads. */
export function daemonEffects(root: string, source: MasterConfig | (() => MasterConfig), deps: {
  snapshot: () => Promise<{ work: Work[]; now: string }>;
  sessionHistory?: DaemonEffects['sessionHistory'];
  mutate: (path: string, data: unknown, requestId?: string) => Promise<any>;
  /** The child runner; a test's stub, or the process's own bounded asynchronous runner. */
  run?: ChildRun;
  headless?: import('../headless-session.js').HeadlessExec;
  /** Explicit confinement root for an embedded, non-CLI coordinator. */
  coordinatorRoot?: string;
  fetcher?: typeof fetch;
  /** GY-3345: the messages to this install's Master. */
  messages?: DaemonEffects['masterMessages'];
  /** GY-4000: the control plane's flow read carrying not-moving open items. */
  flow?: DaemonEffects['flow'];
  /** GY-4152: pending Lead host repairs queued on the control plane. */
  pendingRepairs?: () => Promise<import('../model/lead-repair.js').QueuedLeadRepair[]>;
  /** GY-4070: the loop's cursor, on which the merge writer's reads count the GitHub API calls they make. */
  github?: GithubCallsOptions;
}): DaemonEffects {
  const current = typeof source === 'function' ? source : () => source;
  const slackDirectory = () => installDirectory(installIdFor(current().repository));
  const run = deps.run ?? childRunner({ timeoutMs: 90_000 });
  let leftoversSweptAt = 0, releasesSweptAt = 0, clusterSyncedAt = 0;
  let hostsReading: Promise<void> | null = null, hostsLatest: HostReading[] | null = null;
  const loggedKeyRefusals = new Map<string, string>();
  const fetcher = deps.fetcher ?? fetch;
  const mutate = deps.mutate;
  // GY-3101: one plain-text message POSTed to the operator's alert webhook (run.alertUrl) — any receiver that takes a body, such as an ntfy topic; GY-3529: a Slack incoming webhook gets {"text": ...}.
  // GY-4073: and each alert also posts to the factory's Slack channel once its app is connected. GY-4121: dispatch's host causes alert through it too.
  const alert = async (text: string) => {
    const url = current().run.alertUrl, slack = slackDirectory();
    await Promise.all([url ? postAlert(fetcher, url, text) : null, slackAlertsOn(slack) ? postSlackText(slack, text) : null]);
  };
  /** One call as the master's own operator-agent identity — the identity that applies its decisions. */
  const asOperatorAgent = async (path: string, body: unknown, idempotencyKey: string = randomUUID()) => {
    const config = current();
    const token = await agentToken(root, config, 'operatorAgent');
    const response = await fetcher(`${config.url}/api/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    let result: any; try { result = JSON.parse(text); } catch { result = response.ok ? undefined : { text: text.slice(0, 200) }; }
    if (!response.ok) throw new RefusedResponse(`Mainworks refused ${path} (${response.status}): ${refusedBodyDetail(result)}`, response.status, result);
    return result;
  };
  const rework: DaemonEffects['rework'] = (work, reason, binding) => asOperatorAgent(`work/${work.id}/rework`, { reason, previousWorkerStopped: true, ...(binding ? { binding } : {}) });
  // GY-3335, GY-3576: the loop's own resubmission of a finished head. It posts the recorded head
  // at once, with no host verification run: the merge trial runs the tests and decides.
  const resubmit: DaemonEffects['resubmit'] = async (work, head) => {
    const record = work.finishedBlockerHead;
    const space = record && record.head === head ? work.workspaces.find(entry => entry.epoch === record.epoch) : undefined;
    if (!record || !space) throw new Error(`${work.key} names no finished head ${head.slice(0, 12)} on a registered workspace to resubmit`);
    await moveBranchToHead(root, space.branch, head);
    // One idempotency key per recorded blocker: a head re-recorded by a later attempt (a rework
    // round that failed its complete on a fault again) is a fresh resubmission, not a replay.
    await mutate(`work/${work.id}/resubmit`, { head }, `resubmit:${work.id}:${head}:${record.epoch}`);
    return `${work.key}: the loop submitted the finished head ${head.slice(0, 12)}; its merge trial runs the tests, and no worker session was spent`;
  };
  const askHumanProof: DaemonEffects['askHumanProof'] = (work, proof) => mutate(`work/${work.id}/human-proof-request`, { proof, sha: work.candidate!.sha, baseSha: work.candidate!.baseSha,
    ...(work.preview?.state === 'running' && work.preview.sha === work.candidate!.sha ? { url: `${current().url}${work.preview.path}/` } : {}) }, `human-proof:${work.id}:${proof}:${work.candidate!.sha}:${work.policyRevision}`);
  // GY-2991: the loop releases backlog itself, under the same identity, to keep the pipeline full.
  const release: DaemonEffects['release'] = (work, reason) => asOperatorAgent(`work/${work.id}/ready`, { expectedRevision: work.revision, reason, by: 'loop' });
  // The shared project memory (GY-1125) is mirrored to its own file only when it changed.
  let writtenMemory: string | null = null;
  const persist = async (state: DaemonState) => {
    const memory = state.projectMemory ? JSON.stringify(state.projectMemory) : null;
    if (memory && memory !== writtenMemory) await writeProjectMemory(root, state.projectMemory).then(() => { writtenMemory = memory; }, () => {});
    return writeDaemonState(current(), state);
  };
  // GY-3691: where the working copies live: the attempt worktrees and the managed worktree root.
  const workingCopyRoots = () => [worktreesDirectory(root), worktreeRoot(root, current())];
  const verifyWorkers = workerVerificationPump(root, () => current().hostId, mutate, () => worktreeRoot(root, current()));
  const askInvestigator = investigatorAskPump(root, () => current().hostId, mutate);
  let cursor: DispatchCursor | null = null, ticking: Promise<unknown> | null = null;
  return Object.defineProperties({
    snapshot: async () => {
      const snapshot = await deps.snapshot();
      // Never holds up or fails the cycle; a missed take is retried on the next snapshot.
      void verifyWorkers(snapshot.work).catch(() => {});
      void askInvestigator().catch(() => {});
      return snapshot;
    },
    // GY-3274: the lessons and product brief the master session wrote straight to the file, adopted each cycle.
    recordedMasterMemory: () => recordedMasterMemory(root),
    sessionHistory: deps.sessionHistory,
    inventory: () => sessionInventory(run),
    agents: () => listHerdrAgents(run).catch(() => []),
    // Headless workers (GY-3259) are listed beside Herdr's panes under their profile's agent name, working while their run lasts.
    herdr: async () => { const runtime = await observeHerdrAgents(run); return { agents: [...runtime.agents, ...liveRuns().filter(entry => entry.role === 'worker').map(entry => ({ name: entry.name, agent: entry.agent, agent_status: 'working' }))], available: runtime.available }; },
    credentials: profiles => inspectWorkerCredentials(root, profiles),
    closeSession: pane => closeHerdrPane(pane, run),
    recordSession: (work, handle) => mutate(`work/${work.id}/session`, handle),
    // A headless worker's screen is the tail of its run log (GY-3259).
    sessionScreen: session => transcriptRun(session.transcript) ? runLogTail(root, transcriptRun(session.transcript)!) : session.pane || session.agentName ? readSessionScreen(session.pane ?? session.agentName!, run) : null,
    // GY-2953: a lease a supervisor's time bound or a worker's silence ended without a submission
    // still holds the attempt's work in its worktree. Before the cleanup removes that tree, the
    // uncommitted rest is committed on the attempt's own branch and the capacity record that ends
    // the lease names the commit, so the redispatch's handoff advertises it instead of sending the
    // next worker back to the shared base to redo the attempt blind.
    endExpiredLease: async (item, lease) => {
      const space = item.workspaces?.find(entry => entry.epoch === lease.epoch);
      if (!space || space.host !== current().hostId) return null;
      const partialWork = await preservePartialWork(space.path, `${item.key} attempt ${lease.epoch} expired`, run);
      await mutate(`work/${item.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch: lease.epoch, cause: 'interrupted',
        profile: lease.owner.slice(0, 80), account: null, runtime: null,
        reason: 'was ended by its lapsed lease: nothing was submitted, and its uncommitted work was kept before the worktree cleanup',
        resetsAt: null, partialWork,
      }, randomUUID());
      return partialWork;
    },
    // GY-2961: the attempt bound's reading of the attempt's worktree — the HEAD commit and a
    // fingerprint of the uncommitted changes, so a change of either is the progress the bound
    // extends by. A worktree that cannot be read shows no progress, as a gone worktree should.
    worktreeState: async space => {
      const git = async (...args: string[]) => String(await run('git', ['-C', space.path, ...args], { timeoutMs: 30_000 })).trim();
      let head: string | null;
      try { head = (await git('rev-parse', 'HEAD')) || null; } catch { return null; }
      const dirty = await git('status', '--porcelain').then(out => out ? createHash('sha256').update(out).digest('hex').slice(0, 16) : null, () => null);
      return { head, dirty };
    },
    // GY-2961: the attempt bound's stop — the same preservation a lapsed lease gets (a successor
    // receives the diff), with the bound named on the capacity record that releases the lease. The
    // record is written even when this host holds no registered worktree to preserve from, so the
    // stop always ends the attempt it names.
    endAttemptBound: async (item, session, why) => {
      const config = current();
      const epoch = session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1]);
      const space = Number.isSafeInteger(epoch) ? item.workspaces?.find(entry => entry.epoch === epoch) : undefined;
      const partialWork = space && space.host === config.hostId
        ? await preservePartialWork(space.path, `${item.key} attempt ${epoch} stopped at its attempt bound`, run)
        : { state: 'not-applicable' as const, detail: 'the bound stop found no registered worktree on this host to keep work from' };
      await mutate(`work/${item.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch, cause: 'interrupted',
        profile: session.principal.slice(0, 80), account: null, runtime: session.runtime?.slice(0, 40) ?? null,
        reason: `stopped by the attempt bound: ${why}`.slice(0, 500),
        resetsAt: null, partialWork,
      }, randomUUID());
      return partialWork;
    },
    // The agent-registry session a review or proof session ran under, ended when the close step
    // judges it over (GY-2944): the ledgers name it, the fleet client ends it.
    releaseRegistrySession: (session, reason) => endRegistrySlot(root, current(), session, reason),
    endRegistrySession: (id, reason) => endRegistrySessionById(current(), id, reason),
    reclaimLease: work => mutate(`work/${work.id}/resync`, {}, randomUUID()),
    removeWorktree: (path, force) => removeAttemptWorktree(root, path, run, force),
    // GY-3341: the attempt worktrees still standing, read from the disk their leftovers live on.
    attemptWorktrees: async () => {
      const directory = worktreesDirectory(root);
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => [] as Dirent[]);
      return (await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
        const changedAt = await stat(join(directory, entry.name)).then(info => info.mtimeMs, () => 0);
        return { path: join(directory, entry.name), changedAt };
      }))).filter(entry => entry.changedAt > 0);
    },
    sweepCheckouts: () => sweepManagedCheckouts(root, current()),
    stopOrphanedProcesses: () => stopOrphansOfRemovedWorktrees(workingCopyRoots()),
    diskVolumes: () => mainworksVolumes([root, dataDirectory(), worktreeRoot(root, current()), ...trialCheckoutRoots(), durableTemporaryRoot()], run),
    diskUseByKind: () => measureDiskUseByKind({ worktrees: workingCopyRoots(), trialRuns: [trialRunsDirectory(root)], cliReleases: [dirname(cliReleasePath(installDirectory(installIdFor(current().repository)), 'x'))] }, run),
    reclaimDisk: () => reclaimMainworksLeftovers(run),
    // GY-3553: the readings that clear environment blockers, the stamp repair, and the unblock itself.
    repairCliStamp: () => repairCliStamp(installDirectory(installIdFor(current().repository))),
    environmentReadings: async () => {
      const slots = heavyJobsDirectory();
      return {
        slotsFree: !readHeavyDrain(slots) && (await liveSlots(slots)).filter(entry => entry.slot < declarationSlot).length < heavyJobLimit(slots),
        cliCommit: servedCliRelease(installDirectory(installIdFor(current().repository)))?.commit ?? null,
        serverCommit: readDeployRecord(deployRecordPath(root))?.tip ?? null,
        // The nearest path that exists: a lock file a read-only volume refused never exists itself.
        writable: function writable(path: string): boolean {
          try { accessSync(path, constants.W_OK); return true; }
          catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' && dirname(path) !== path && writable(dirname(path)); }
        },
      };
    },
    unblock: (work, reason) => asOperatorAgent(`work/${work.id}/unblock`, { expectedRevision: work.revision, reason }, `environment-unblock:${work.id}:${work.revision}`),
    // GY-3432: the commit the deploy unit serves, which the stall alarm compares to the loop's own.
    servingCommit: () => readDeployRecord(deployRecordPath(root))?.tip ?? null,
    // GY-3348: the host's CPU before every launch, and its hottest sensor (GY-3373); each null where unreadable.
    cpuPressure: async () => {
      const read = (path: string) => readFile(path, 'utf8').then(text => text, () => null);
      return { pressure: await read('/proc/pressure/cpu'), stat: await read('/proc/stat'), celsius: await cpuCelsius() };
    },
    // GY-3438: each session's scope as its cgroup counts it; a headless run is named by the session it holds.
    sessionScopes: () => sessionScopes(),
    sessionName: unit => liveRuns().find(entry => entry.run.directory && `graphyard-run-${basename(entry.run.directory)}.scope` === unit)?.name,
    // GY-3407: the read runs beside the cycle, so a host taking its SSH timeout never slows the loop; the cycle takes the latest finished one.
    hostReadings: async previous => {
      hostsReading ??= (async () => {
        // GY-4244: discover build machines from a trusted sibling Lead machine (login home) and add this machine's key via one signed request.
        if (clusterSyncedAt === 0 || Date.now() - clusterSyncedAt >= 60_000) try {
          clusterSyncedAt = Date.now();
          const config = current();
          const tokenFile = config.loginHome?.tokenFile ?? setting('LOGIN_HOME_TOKEN_FILE') ?? defaultLoginHomeTokenFile();
          if (existsSync(tokenFile)) {
            let lhUrl = config.loginHome?.url ?? null;
            let lhHost = 'login-home';
            if (!lhUrl && config.url) {
              const reg = await fleetRequest(config as Parameters<typeof fleetRequest>[0], 'agent-registry/document').catch(() => null) as { loginHome?: { host: string; target?: string | null } | null } | null;
              if (reg?.loginHome?.target && reg.loginHome.host !== config.hostId) {
                lhUrl = reg.loginHome.target;
                lhHost = reg.loginHome.host;
              }
            }
            if (lhUrl) {
              const token = (await readFile(tokenFile, 'utf8')).trim();
              if (token) {
                const synced = await syncClusterHosts({ url: lhUrl, host: lhHost, token, localHost: config.hostId, factory: config.repository, previous });
                for (const failed of synced.joined.filter(entry => !entry.added)) {
                  console.error(`cluster host join failed for ${failed.target}: ${failed.error ?? 'unknown error'}`);
                }
              }
            }
          }
        } catch (error) {
          console.error(`cluster host sync failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const readings = await readHostReadings(previous, { run, update: true, factory: current().repository });
        for (const reading of readings) {
          if (reading.away && reading.reason && isSshKeyRefusal(reading.reason)) {
            if (loggedKeyRefusals.get(reading.host) !== reading.reason) {
              loggedKeyRefusals.set(reading.host, reading.reason);
              console.error(`[hosts] ${reading.reason}`);
            }
          } else if (!reading.away) {
            loggedKeyRefusals.delete(reading.host);
          }
        }
        hostsLatest = readings;
        // GY-3528: every install on this machine budgets heavy jobs from these readings.
        writeMachines(heavyJobsDirectory(), readings.map(reading => ({ name: reading.host, local: reading.local, away: reading.away, cores: reading.cores, busy: reading.busy ?? null, celsius: reading.celsius, ...(reading.limit !== undefined ? { limit: reading.limit } : {}), ...(reading.sensor ? { sensor: reading.sensor } : {}), ...(reading.share ? { share: reading.share } : {}), ...(reading.factories?.length ? { factories: reading.factories } : {}) })));
      })().catch(() => {}).finally(() => { hostsReading = null; });
      return hostsLatest ?? previous;
    },
    refreshHostHelper: (host, login) => refreshHostHelper(host, { run, login }),
    stopOrphanTrials: () => stopOrphanTrialContainers(run, trialContainerMaxAgeMs(current().run)),
    // GY-3188: hourly, so the builder and Docker are not asked every cycle.
    reclaimJobLeftovers: async () => { if (Date.now() - leftoversSweptAt < 3_600_000) return null; leftoversSweptAt = Date.now(); return reclaimJobLeftovers(run); },
    usage: master => collectUsage(root, current(), master),
    // GY-3334: hourly, like the job leftovers: the walk reads /proc and every release copy.
    sweepCliReleases: async () => {
      if (Date.now() - releasesSweptAt < 3_600_000) return { removed: [], bytes: 0, left: [] };
      releasesSweptAt = Date.now();
      return sweepCliReleases(installDirectory(installIdFor(current().repository)), run);
    },
    leftoverDisk: () => leftoverDisk({ trialRuns: trialRunsDirectory(root), worktrees: workingCopyRoots(), trialCheckouts: trialCheckoutRoots() }, run),
    worktreeDisk: () => pathsBytes(workingCopyRoots()),
    // GY-2966: the compose install this host recorded for the repository, whose server the loop starts when the control plane stays unreachable.
    composeServer: async () => {
      const directory = installDirectory(installIdFor(current().repository));
      return (await readInstallRecord(directory).catch(() => null))?.provider === 'compose' ? composeServer(join(directory, 'compose'), run) : null;
    },
    dispatch: (work, profile, _agents, snapshot, launch) => dispatchWork(root, work, profile, { allWork: snapshot.work, observedAt: snapshot.now, coordinatorRoot: deps.coordinatorRoot, headless: deps.headless, capacity: event => mutate(`work/${work.id}/capacity`, event, randomUUID()), ...launch }),
    registry: () => fleetRequest(current() as Parameters<typeof fleetRequest>[0], 'agent-registry/document'),
    // GY-3593: the install's caretaker pass, every 30 minutes (daemon/caretaker.ts).
    caretaker: () => runCaretaker(root, current(), { headless: deps.headless, coordinatorRoot: deps.coordinatorRoot }),
    // GY-3835: one headless planner pass when the empty-board alarm holds for 30 minutes (daemon/planner.ts);
    // exists only while the live configuration names the master's operator-agent identity.
    get planner() {
      return current().operatorAgent
        ? (input: import('./planner.js').PlannerInput) => runPlanner(root, current(), input, {
            headless: deps.headless,
            coordinatorRoot: deps.coordinatorRoot,
            createWork: (body, key) => asOperatorAgent('work', body, key),
          })
        : undefined;
    },
    growWorkers: (config, allowed) => growWorkerPool(root, config, allowed, id => fleetRequest(config as Parameters<typeof fleetRequest>[0], 'worker-identities', { body: { id } })),
    // GY-3225: the checkout's folder-trust refusals (an untrusted checkout carrying repository
    // Claude configuration), read from the registry document and this host's account configs.
    checkoutTrust: registry => checkoutTrustRefusals(root, registry, current().hostId),
    setRuntime: (runtime, reason) => mutate('agent-registry/runtimes', { runtime, reason }, randomUUID()),
    // The reviewer and producer sessions the dispatcher owes, over the cycle's own snapshot; a tick
    // still running after the step's wait for it (GY-3605) is not started twice. `held` (GY-3348) waits every launch
    // the tick would make while the host's CPU is saturated.
    dispatchTick: (snapshot, held) => ticking ??= (async () => {
      cursor ??= await readDispatchCursor(root, current());
      return runDispatchTick(current(), cursor, { ...dispatchEffects(root, current, { snapshot: async () => snapshot, mutate, run, headless: deps.headless, coordinatorRoot: deps.coordinatorRoot }), alert }, Date.now, dispatchReadTimeoutMs, launchBoundMs(current()), held);
    })().finally(() => { ticking = null; }),
    personalMasterSession: config => ({
      ...masterSessionEffects(root, () => config, run),
      end: (session, reason) => endRegistrySessionById(config, session, reason),
      live: () => liveMasterSessions(config),
      exhaust: (account, notice) => recordObservedExhaustion(config, account, { at: new Date().toISOString(), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }),
    }),
    masterMessages: deps.messages,
    flow: deps.flow,
    reportCapacity: (work, event) => mutate(`work/${work.id}/capacity`, event, randomUUID()),
    masterSession: {
      ...masterSessionEffects(root, current, run),
      // GY-2949: the master pane's limit notice holds its account exactly as a worker's holds theirs,
      // so the role's next selection — the launch the same cycle makes — passes the spent account by.
      exhaust: async (account, notice) => {
        return recordObservedExhaustion(current(), account, { at: new Date().toISOString(), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null });
      },
      // The registry session the closed or vanished pane ran under is ended, so the role's one slot frees for the next account; the registry's end is idempotent.
      end: (session, reason) => endRegistrySessionById(current(), session, reason),
      live: () => liveMasterSessions(current()),
    },
    // The executor merges in this checkout's object store, pushes with the install's deploy key alone and records each step as the coordinator under one key per (step, commits).
    // GY-2990: it also reads the served commit's required-cases verdict beside the checkout, and
    // files a reverted item's re-land as the master's operator-agent identity — only while the
    // live configuration names that identity, like the rework beside it.
    get mergeWriter() { const config = current();
      const reads = mergeWriterReads(config, root, run, { base: worktreeRoot(root, config), hold: async work => { const snapshot = await deps.snapshot(); return mergeCandidateHoldCause(snapshot.work.find(item => item.id === work.id), work, snapshot.work); }, holdOpening: async work => mergeOpeningHold((await deps.snapshot()).work.find(item => item.id === work.id), work), record: (work, event) => mutate(`work/${work.id}/merge-record`, event, mergeRecordKey(work, event)), github: deps.github });
      const createWork = current().operatorAgent ? (input: RelandInput, idempotencyKey: string) => asOperatorAgent('work', input, idempotencyKey) : undefined;
      const note = (item: Pick<Work, 'id' | 'key'>, text: string, key: string) => mutate(`work/${item.id}/request`, { type: 'note', reason: text }, key);
      return { ...reads,
        ensureTrialImage: () => ensureTrialImage(),
        // GY-3545: a merge trial's failure of a test with an open flaky-check item is noted on that item as the coordinator.
        flaky: async (check: string) => openFlakyItem((await deps.snapshot()).work, check),
        note,
        // GY-3735: a merge trial's flake files the batch gate's flaky-check item.
        fileFlaky: async (check: string, text: string) => fileFlakyCheck({ ...reads, createWork, note }, config.repository, (await deps.snapshot()).work, check, text),
        // GY-4436: three or more cleared checks on one trial's rerun file one burst item.
        fileFlakeBurst: async (trial: string, checks: readonly string[], machines?: Parameters<typeof fileFlakeBurst>[3]['machines']) =>
          fileFlakeBurst({ ...reads, createWork, note }, config.repository, (await deps.snapshot()).work, { trial, checks, machines: machines?.length ? machines : (hostsLatest ?? []) }),
        serveRecord: async () => { const record = readServeRecord(serveRecordPath(root)); return record?.commit ? { commit: record.commit, check: record.check ?? null } : null; },
        ...(createWork ? { createWork,
          attest: (work: Work, proof: string, reason: string, idempotencyKey: string) => asOperatorAgent(`work/${work.id}/evidence`, intentInput('attest', work, { proof, reason }), idempotencyKey) } : {}),
        gate: { root, repository: config.repository, previews: (commit: string) => runServedPreviewCases({ root, commit }), onboarding: (commit: string) => runOnboardingTime({ root, commit, builderRoot: root }), warmImage: (commit: string) => warmCommitOnHosts({ root, commit, run }), deploy: (commit: string) => deployProject(root, installDirectory(installIdFor(config.repository)), commit), catalogHosts: (commit: string, deadline: number) => catalogHosts({ root, commit, run, deadline }) },
      };
    },
    adoptRuns: loopRunAdoption(root, current, deps.fetcher),
    // Rework and backlog release exist only while the live configuration names the master's operator-agent identity.
    get rework() { return current().operatorAgent ? rework : undefined; },
    askHumanProof,
    // GY-3335: the loop's own machinery, like dispatch beside it, under the coordinator credential.
    resubmit,
    get release() { return current().operatorAgent ? release : undefined; },
    // The release this process loaded: the checkout its code comes from, read once at startup.
    loadedRelease: readRelease(loopCodeRoot(current().cliPath, root)),
    notify: async state => { await run('systemd-notify', state === 'ready' ? ['--ready'] : ['WATCHDOG=1']); },
    // GY-3233: control-plane faults go to the upstream install while the live configuration names one.
    get fileUpstream() { const upstream = current().upstream; return upstream ? upstreamFiler(upstream, fetcher) : undefined; },
    // GY-4152, GY-4153, GY-4154: queued Lead host repairs run outside the Lead's sandbox.
    ...(deps.pendingRepairs ? {
      leadRepairs: {
        pending: deps.pendingRepairs,
        complete: (id, payload) => mutate(`lead/repairs/${encodeURIComponent(id)}/complete`, payload, `lead-repair-complete:${id}`),
        runCommand: (bin, args) => Promise.resolve(run(bin, [...args], { timeoutMs: 300_000 })).then(String),
        loopUnitDirectory: () => loopUnitDirectory(),
        ownLoopUnit: () => detectLoopSupervisorUnit() ?? loopUnitOf(root, loopUnitDirectory()),
        restartLoopUnit: async unit => {
          try { await awaitSupervisorRestart(() => run('systemctl', ['--user', '--no-block', 'restart', unit])); }
          catch (error) { if (!restartEndedBySupervisorStop(error)) throw error; }
          return 'restarting';
        },
        rerunTrialImage: () => ensureTrialImage(),
        rerunDeployRestart: async commit => {
          const config = current();
          const ports = await watchPorts({ cliRoot: loopCodeRoot(config.cliPath, root), repoRoot: root, repository: config.repository, url: config.url, run });
          if (typeof ports === 'string') throw new Error(ports);
          const nowFile = updateNowPath(root);
          await mkdir(dirname(nowFile), { recursive: true });
          await writeFile(nowFile, `${new Date().toISOString()}\n`);
          const outcome = await deployOnce(deployRecordPath(root), { ...ports, retryBackoffMs: [0], waitForLock: true }, line => console.error(line), config.repository);
          if (outcome === 'rolled-back' || outcome === 'kept' || outcome === 'restoring') {
            throw new Error(readControlPlaneRecord(controlPlaneRecordPath(root))?.failedReason ?? readDeployRecord(deployRecordPath(root))?.reason ?? `deploy restart ended in ${outcome}`);
          }
          const stillFailed = readControlPlaneRecord(controlPlaneRecordPath(root));
          if (stillFailed?.failedStep) throw new Error(stillFailed.failedReason ?? `deploy still failed at ${stillFailed.failedStep}`);
          if (commit && outcome === 'unchanged') {
            const dp = readDeployRecord(deployRecordPath(root));
            if (dp?.failed) throw new Error(dp.reason ?? `deploy restart for ${commit.slice(0, 12)} did not clear`);
          }
        },
        readMainFile: async file => {
          const base = current().baseBranch ?? 'main';
          for (const ref of [`origin/${base}`, base]) {
            try {
              return String(await run('git', ['-C', root, 'show', `${ref}:${file}`], { timeoutMs: 15_000 }));
            } catch { /* try fallback ref */ }
          }
          return null;
        },
        findMise: async () => {
          const dirs = [
            ...(process.env.PATH?.split(delimiter) ?? []),
            join(homedir(), '.local', 'bin'),
          ].filter(Boolean);
          for (const dir of dirs) {
            const candidate = join(dir, 'mise');
            try {
              accessSync(candidate, constants.X_OK);
              return candidate;
            } catch { /* not here */ }
          }
          return null;
        },
        rerunContainedStep: async failure => {
          const restored = restoreReproSecrets(failure.argv, failure.env, process.env);
          const argv = stripSystemdUnit(restored.argv);
          if (!argv.length) throw new Error('Recorded contained step has an empty argv');
          const effectiveCwd = existsSync(failure.cwd) ? failure.cwd : root;
          try {
            return String(await run(argv[0]!, argv.slice(1), { cwd: effectiveCwd, env: restored.env, timeoutMs: 300_000 }));
          } catch (error) {
            if (error instanceof ChildProcessError) {
              const combined = [error.stdout, error.stderr].filter(Boolean).join('\n').slice(-16_000);
              const reason = error.timedOut ? 'timed out' : error.signal ? `signal ${error.signal}` : error.status !== null ? `exit ${error.status}` : error.message;
              throw new Error(`${reason}${combined ? `\n${combined}` : ''}`);
            }
            throw error;
          }
        },
        clearContainedFailure: (workId, step) => mutate(`work/${encodeURIComponent(workId)}/contained-failure/clear`, { step }, randomUUID()),
      },
    } : {}),
    alertWebhook: alert,
    slackConnected: () => slackAlertsOn(slackDirectory()),
    persist,
  } satisfies DaemonEffects, {});
}
