import type { HostReading } from '../hosts.js';
import type { Conversation } from '../master/conversation.js';
import type { RuntimeSession } from '../model/sessions.js';
import type { SessionInventory } from '../session-inventory.js';
// Concern: the effects a cycle acts through — their interface and cursor records; the production wiring lives beside it in ./effects-production.ts.
import type { Work } from '../model.js';
import type { SessionHandle, SessionHandleInput } from '../model/sessions.js';
import type { PartialWork } from '../model/capacity.js';
import type { WorkerRun } from '../master/dispatch.js';
import type { RegistrySlot } from '../master/registry-slot.js';
import type { AgentRegistry, CanaryOffer, FleetRuntime } from '../model/registry.js';
import type { MasterConfig, WorkerProfile } from '../master/profiles.js';
import type { ProfileAccountHealth } from '../master/environments.js';
import type { CheckoutTrustFleet, CheckoutTrustRefusal } from '../harness.js';
import type { MasterSessionEffects } from '../master/master-session.js';
import type { MasterMessage } from './master-stalled-delivery.js';
import type { NotMovingItem } from './stall-alarm.js';
import { type DaemonState, type DiskKind, type LeftoverDisk, type LoopRelease, record } from './state.js';
import type { MergeWriterReads } from './cycle-merge-writer.js';
import type { AdoptedRun } from './run-adoption.js';
import type { ComposeServer } from './compose-recovery.js';
import type { FaultItem } from './control-plane.js';
import type { MemoryNote, ProductBrief } from '../model/project-memory.js';
import type { EnvironmentReadings } from './environment-blockers.js';
export { retriedSnapshot } from './snapshot-retry.js';

/** GY-1713: body `error` + zod `issues` so a refusal names the refused field; else stringify. */
export function refusedBodyDetail(result: unknown): string {
  if (!result || typeof result !== 'object') return JSON.stringify(result);
  const body = result as { error?: unknown; issues?: unknown };
  if (typeof body.error !== 'string') return JSON.stringify(result);
  const issues = Array.isArray(body.issues) ? body.issues : [];
  if (!issues.length) return body.error;
  const named = issues.map((issue: unknown) => {
    if (!issue || typeof issue !== 'object') return String(issue);
    const row = issue as { path?: unknown; message?: unknown };
    const path = Array.isArray(row.path) ? row.path.map(String).join('.') : '';
    const text = typeof row.message === 'string' ? row.message : String(issue);
    return path ? `${path}: ${text}` : text;
  }).join('; ');
  return `${body.error}: ${named}`;
}

export interface DaemonEffects {
  inventory?: () => Promise<SessionInventory>;
  /** The coordination read: the work snapshot, one GET. */
  snapshot: () => Promise<{ work: Work[]; now: string; workerVerifications?: { key: string; host: string; state: string }[] }>;
  /** Full session history, read only to recover ownership of leftover panes omitted by coordination. */
  sessionHistory?: (work: Work) => Promise<SessionHandle[]>;
  /** Herdr's agent inventory: an empty list when Herdr cannot be read. */
  agents: () => RuntimeSession[] | Promise<RuntimeSession[]>;
  /** The same inventory with whether it could be read at all. */
  herdr?: () => { agents: RuntimeSession[]; available: boolean } | Promise<{ agents: RuntimeSession[]; available: boolean }>;
  credentials: (profiles: WorkerProfile[]) => Promise<Record<string, { available: boolean; reason: string | null; accounts?: ProfileAccountHealth[] }>>;
  closeSession: (pane: string) => void | Promise<void>;
  /** Records a session's handle on its item: the launch writes it running, the close step finished. */
  recordSession?: (work: Work, handle: SessionHandleInput) => Promise<unknown>;
  /** The session's terminal, as text — a headless worker's run-log tail; null when the runtime cannot be read (the limit-notice judge reads it). A master pane is judged by pane and name alone. */
  sessionScreen?: (session: Pick<SessionHandle, 'pane' | 'agentName'> & { transcript?: string | null }) => string | null | Promise<string | null>;
  /**
   * Ends a worker attempt whose lease lapsed with nothing submitted (GY-2953): keeps what the
   * attempt had not committed as one WIP commit on its own branch in its own worktree, and records
   * the capacity exhaustion that ends the lease with that partial work on the item — before any
   * cleanup — so the redispatch's handoff names the commit instead of silently starting from the
   * shared base. Returns the partial work recorded, or null when this host holds nothing of the
   * attempt. Absent, the lease is only reconciled. The lease is named by its epoch and owner
   * alone: a lease the control plane already reconciled (GY-2956) carries no expiry on the record.
   */
  endExpiredLease?: (work: Work, lease: Pick<NonNullable<Work['lease']>, 'epoch' | 'owner'>) => Promise<PartialWork | null>;
  /**
   * Reads how the attempt's assigned worktree stands (GY-2961): its HEAD commit and a fingerprint
   * of its uncommitted changes — the reading whose change is the worktree progress that extends
   * the attempt bound. Null when the worktree cannot be read. Absent, no progress is recorded.
   */
  worktreeState?: (space: { path: string; epoch: number }) => { head: string | null; dirty: string | null } | null | Promise<{ head: string | null; dirty: string | null } | null>;
  /**
   * Ends a worker attempt the attempt bound stopped (GY-2961): keeps what the attempt had not
   * committed as one WIP commit on its own branch (a successor receives the diff), and records the
   * capacity exhaustion that releases its lease with that partial work on the item. Returns the
   * partial work recorded, or null when this host holds nothing of the attempt. Absent, no
   * attempt is stopped at its bound.
   */
  endAttemptBound?: (work: Work, session: SessionHandle, why: string) => Promise<PartialWork | null>;
  /** Ends the agent-registry session a review or proof session was launched under (GY-2944): the ledgers name it; absent, nothing is released. */
  releaseRegistrySession?: (session: RegistrySlot, reason: string) => Promise<unknown>;
  /** The control plane's reconciliation of an item whose lease lapsed with nothing submitted (`POST work/:id/resync`). */
  reclaimLease?: (work: Work) => Promise<unknown>;
  /** Removes an ended attempt's worktree, forced only when asked (a done item's, a day after its last attempt ended); whether one was removed. */
  removeWorktree?: (path: string, force?: boolean) => Promise<boolean>;
  /**
   * GY-3341: the attempt worktrees still standing on this host, from the disk (`GY-N-EPOCH`
   * directories under `.graphyard/worktrees`) with when each last changed. The close step reclaims
   * the leftovers of items the loop's snapshot no longer holds; absent, only the snapshot's own
   * items are reclaimed.
   */
  attemptWorktrees?: () => Promise<{ path: string; changedAt: number }[]>;
  /** The free space of each volume Mainworks writes (GY-3122). Absent, no headroom is kept. */
  diskVolumes?: () => Promise<import('./disk-headroom.js').Volume[]>;
  /** GY-3743: Mainworks's disk use by kind (Docker images by repository, build cache, worktrees, trial runs, CLI releases), read at most once an hour. */
  diskUseByKind?: () => Promise<DiskKind[]>;
  /** Reclaims Mainworks's own leftovers when free space is below the floor (GY-3122): what it removed, by name. */
  reclaimDisk?: () => Promise<import('./disk-headroom.js').Reclaimed>;
  /**
   * GY-3348: the host's CPU reading — the text of /proc/pressure/cpu and /proc/stat, or null where
   * the pressure file is missing (not Linux), in which case nothing is held. Absent, no reading is
   * kept and no launch waits on the CPU.
   */
  cpuPressure?: () => Promise<{ pressure: string | null; stat: string | null; celsius?: number | null } | null>;
  /** GY-3407: this machine and every added host read once, steal measured from the previous readings. */
  hostReadings?: (previous: HostReading[]) => Promise<HostReading[]>;
  /** GY-4262: install this Lead's host helper on a build machine marked older; null once current, else the command's error. */
  refreshHostHelper?: (host: string, login?: string) => Promise<string | null | void>;
  /** GY-3438: every live agent session's scope with its cgroup counters, and the session a scope holds where this process knows it. */
  sessionScopes?: () => import('../session-share.js').SessionScope[];
  sessionName?: (unit: string) => string | undefined;
  /** The host's cores the session share divides; the host's own by default. */
  cores?: () => number;
  /** Removes the managed checkouts no live session owns past their grace. */
  sweepCheckouts?: () => Promise<unknown>;
  /** Stops what still runs naming a removed worktree (GY-3185), answering what was stopped. */
  stopOrphanedProcesses?: () => Promise<string[]>;
  /** Stops running trial containers whose checkout is gone or that outlived twice the trial deadline (GY-3186), answering what was stopped. */
  stopOrphanTrials?: () => Promise<string[]>;
  /** Takes back what ended jobs left: owner-gone trial and verification scratch, stopped trial containers with their volumes, and trial build cache older than a day (GY-3188), answering what was removed. */
  /** Null when the hourly sweep is not due. */
  reclaimJobLeftovers?: () => Promise<import('./disk-headroom.js').Reclaimed | null>;
  /** Removes the install's CLI release copies nothing uses (GY-3334), answering what went, the bytes freed and the copies left with why. */
  sweepCliReleases?: () => Promise<{ removed: string[]; bytes: number; left: string[] }>;
  /** GY-3553: restamps the served CLI release when its commit stamp names another commit than it holds; what it rewrote, or null. */
  repairCliStamp?: () => Promise<{ file: string; commit: string; was: string | null } | null>;
  /** GY-3553: the host readings that judge an environment blocker (slots, CLI and server commits, writability). */
  environmentReadings?: () => Promise<Omit<EnvironmentReadings, 'heatClear'>>;
  /** GY-3553: clears a blocker whose environment cause is gone, as the operator agent. */
  unblock?: (work: Work, reason: string) => Promise<unknown>;
  /** The disk Mainworks's leftovers hold, read once a day for the leftovers report (GY-3190). */
  leftoverDisk?: () => Promise<LeftoverDisk>;
  /** GY-3691: the disk the working copies (attempt worktrees and the managed worktree root) take, or null when unreadable. */
  worktreeDisk?: () => Promise<number | null>;
  /** Reports the token usage this host's sessions' runtimes printed (GY-3289, usage-capture.ts); `master` is the master session's conversation. */
  usage?: (master: Conversation | null) => Promise<unknown>;
  /**
   * `diagnosis` is the prompt section a run of repeated equal failures asks for (GY-3104); empty otherwise.
   * GY-3103: `canaries` are the newer runtime versions this launch may run as their canary (the
   * result's `canary` names the one it ran, with its start failure if any); `exclude` names the
   * accounts whose runtime backs off this item; `onRuntime` hears the runtime each launch chose.
   */
  dispatch: (work: Work, profile: WorkerProfile, agents: RuntimeSession[], snapshot: { work: Work[]; now: string }, launch?: { diagnosis?: string; canaries?: CanaryOffer[]; exclude?: string[]; onRuntime?: (kind: string) => void; onRun?: (run: WorkerRun) => Promise<unknown> }) => Promise<unknown>;
  /** The agent registry, read for runtime canaries and launch back-off (GY-3103); absent, neither applies to registry accounts. */
  registry?: () => Promise<Pick<AgentRegistry, 'runtimes' | 'accounts' | 'roles'> & Partial<Pick<AgentRegistry, 'sessions'>>>;
  /** Ends one live agent-registry session by id with its reason (GY-3346: a session recorded on another host). */
  endRegistrySession?: (id: string, reason: string) => Promise<unknown>;
  /** GY-3285: add worker profiles, each under an identity the control plane mints, until `allowed` exist; returns the ones added. */
  growWorkers?: (config: MasterConfig, allowed: number) => Promise<WorkerProfile[]>;
  /**
   * GY-3225: which registered Claude account launches in this host's checkout the folder-trust step
   * would refuse — the checkout carries repository Claude configuration, and the account's config
   * records neither it nor an ancestor trusted. The dispatch step holds the roles it names with one
   * standing attention line and launches nothing until it answers empty; absent, nothing is held.
   * GY-3410: it judges the registry document the dispatch step already read (null when that read
   * failed), so an unanswering registry costs the step one bounded read, not two in a row.
   */
  checkoutTrust?: (registry: CheckoutTrustFleet | null) => Promise<CheckoutTrustRefusal[]>;
  /** A registry runtime.set with its reason: how a passed canary switches its runtime (GY-3103). */
  setRuntime?: (runtime: FleetRuntime, reason: string) => Promise<unknown>;
  /** The install's compose server (GY-2966), which the loop starts when the control plane stays unreachable; null when the install is not a compose install on this host. */
  composeServer?: () => ComposeServer | null | Promise<ComposeServer | null>;
  /** Returns one head to a worker with the master's own operator-agent identity (`POST work/:id/rework`). */
  rework?: (work: Work, reason: string, binding?: string) => Promise<unknown>;
  /**
   * GY-3335, GY-3576: submits one finished head a worker named in a blocker its own complete failed
   * on, as the item's next attempt (`POST work/:id/resubmit`), with no host verification run: the
   * merge trial decides. Absent, such items wait for a worker as today.
   */
  resubmit?: (work: Work, head: string) => Promise<string>;
  /** Records one real-world check on Needs you for the item's head (GY-2986). */
  askHumanProof?: (work: Work, proof: string) => Promise<unknown>;
  /** Releases one backlog item with the master's own operator-agent identity (`POST work/:id/ready`, GY-2991): the dispatch step keeps the pipeline full itself. Absent, nothing is released; `master release` stays for an out-of-order pull. */
  release?: (work: Work, reason: string) => Promise<unknown>;
  /** One reviewer and producer dispatch tick over the cycle's snapshot (dispatch/tick.ts). `held`, while set (GY-3348: the host's CPU is saturated), is the one wait line every launch the tick would make records instead. */
  dispatchTick?: (snapshot: { work: Work[]; now: string }, held?: string) => Promise<unknown>;
  /** GY-3432: the commit the deploy unit serves, for the stall alarm's stale-loop cause; absent or null when none is recorded. */
  servingCommit?: () => string | null;
  /** The loop's own master session (GY-898): absent, none is launched. */
  masterSession?: MasterSessionEffects;
  /** GY-4029: record that no account can serve a role on an item (`POST work/:id/capacity`). */
  reportCapacity?: (work: Work, event: { event: 'spent'; role: 'master'; accounts: { account: string; profile: string; resetsAt: string | null; reason: string }[] }) => Promise<unknown>;
  /** GY-3593: one caretaker pass on the caretaker role's first available account, settled with its result line or why it was skipped. */
  caretaker?: () => Promise<import('./caretaker.js').CaretakerOutcome>;
  /** GY-3835: one headless planner run when the empty-board alarm holds for 30 minutes, drafting at most three unreleased items. */
  planner?: (input: import('./planner.js').PlannerInput) => Promise<import('./planner.js').PlannerOutcome>;
  /** GY-3345: the messages to this install's Master (`GET master/messages`); each unanswered one from another install wakes the session once. Absent, none is read. */
  masterMessages?: () => Promise<MasterMessage[]>;
  /** GY-4000: the control plane's flow read (`GET flow`), carrying not-moving open items. Absent, none are read. */
  flow?: () => Promise<{ notMoving?: NotMovingItem[] } | null>;
  personalMasterSession?: (config: MasterConfig) => MasterSessionEffects;
  /** The control-plane merge executor's reads (cycle-merge-writer.ts); absent, the merge writer does nothing. */
  mergeWriter?: MergeWriterReads | null;
  /** The headless runs a restart left running (GY-453). */
  adoptRuns?: () => Promise<AdoptedRun[]>;
  /** Tells the process supervisor the loop is alive, so a hung cycle becomes a restart. */
  notify?: (state: 'ready' | 'alive') => void | Promise<void>;
  /** GY-4489: refreshes loop presence headers on the control plane immediately when a cycle-failure incident opens or clears. */
  reportCycleFailure?: () => Promise<void>;
  /** POSTs one plain-text line to the operator's alert webhook (GY-3101: `run.alertUrl`, any receiver that takes a body, such as an ntfy topic). Absent, no alert is sent. */
  alertWebhook?: (text: string) => Promise<void>;
  /** GY-4073: whether the factory's Slack app is connected, so the alerts also post to its channel without run.alertUrl. */
  slackConnected?: () => boolean;
  /** GY-3233: files a control-plane fault to the upstream install master.json's `upstream` names. Absent, no upstream is configured. */
  fileUpstream?: (input: FaultItem, key: string) => Promise<{ key?: string } | null>;
  /** GY-4152: queued Lead host repairs executed by the loop outside the Lead's sandbox. */
  leadRepairs?: import('./lead-repair.js').LeadRepairEffects;
  /** GY-3274: the master lessons and product brief recorded in `.graphyard/project-memory.json`; absent, none are adopted. */
  recordedMasterMemory?: () => Promise<{ lessons: MemoryNote[]; brief: ProductBrief | null } | null>;
  /** The release this process loaded, read once at startup. */
  loadedRelease?: LoopRelease | null;
  persist: (state: DaemonState) => Promise<void>;
}

export { record };

// The production wiring lives in ./effects-production.ts.
export { daemonEffects } from './effects-production.js';
