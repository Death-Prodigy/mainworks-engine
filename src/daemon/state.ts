import { readFileSync, readlinkSync, rmSync } from 'node:fs';
import { writeFile, chmod } from 'node:fs/promises';
import { resolve, dirname, basename } from 'node:path';
import { assertOutsideWorktrees } from '../private-file.js';
import { writeFailure, diskExhaustionMessage, reclaimAdvice } from '../disk-space.js';
import { forwardTolerant } from '../master/profiles.js';
import { boundDetail, actionDetailMax, clampStrings } from './text.js';
// Concern: the daemon cursor — its schema, persistence, bounds and single-writer lock.
import { randomUUID } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { z } from 'zod';
import { type MasterConfig } from '../master/profiles.js';
import { boundMemoryNotes, emptyProjectMemory } from '../model/project-memory.js';
import { projectMemorySchema } from '../model-boundary/project-memory.js';
import { emptyMergeWriterState, mergeWriterStateSchema } from './merge-writer-state.js';
import { continuitySchema } from '../master/conversation.js';

// 'diagnosis' stays a kind a cursor may hold: the diagnostician's rows (GY-439, retired by GY-2186) still load, and nothing new records one.
// A cursor's rows of the retired 'decision' and 'escalation' kinds (GY-2874) load as 'judgement' and 'attention'.
const retiredActionKinds: Record<string, string> = { decision: 'judgement', escalation: 'attention' };
const daemonActionKinds = ['close', 'dispatch', 'review', 'refresh', 'proof', 'merge', 'deployment', 'smoke', 'attention', 'config', 'session', 'reclaim', 'judgement', 'scope', 'settle', 'failover', 'capacity', 'human', 'preserve', 'fault', 'diagnosis', 'wake', 'blocker'] as const;
export type DaemonActionKind = typeof daemonActionKinds[number];
/** The most an action's detail may carry: daemonActionSchema's bound, which record() enforces. */
export { actionDetailMax } from './text.js';
const daemonActionSchema = z.object({
  kind: z.preprocess(kind => retiredActionKinds[kind as string] ?? kind, z.enum(daemonActionKinds)),
  work: z.string().nullable().default(null),
  principal: z.string().nullable().default(null),
  state: z.enum(['started', 'done', 'failed', 'indeterminate', 'waiting']),
  detail: z.string().max(actionDetailMax),
  attempts: z.number().int().min(0).max(1000).default(1),
  // The item's attempt epoch when the action started. A dispatch that lands always advances it,
  // which is what separates a landed assignment from a submission left over from an earlier one.
  epoch: z.number().int().min(0).nullable().default(null),
  cycle: z.number().int().min(0),
  at: z.string(),
  /** Set on a refused merge (GY-831): when the guarded merge first gave the refusal this detail names, unchanged since. */
  since: z.string().optional(),
  /** Set on an owed launch coordinate (GY-1895): the exact write to send again — the item and the launch's own handle — so a restarted loop resends it, never retiring it unsent. */
  owed: z.object({ work: z.object({ id: z.string(), key: z.string() }).strict(), handle: z.record(z.string(), z.unknown()) }).strict().optional(),
}).strict();
export type DaemonAction = z.infer<typeof daemonActionSchema>;

export const cycleMetricsSchema = z.object({
  cycle: z.number().int().min(0), at: z.string(),
  open: z.number().int().min(0), actions: z.number().int().min(0),
  /** The steps the cycle ran, in order: snapshot, close, dispatch, merge writer, persist. A cursor written before recorded step costs here, which read as absent. */
  steps: z.preprocess(steps => Array.isArray(steps) && steps.every(step => typeof step === 'string') ? steps : undefined, z.array(z.string().max(40)).max(10).optional()),
}).strip();

/**
 * The loop's own failures (GY-119). A cycle that throws — a control-plane read that timed out, a runtime call that failed, a
 * configuration reload that could not be read — is a failed cycle, not the end of the process: it is recorded here, the cycle counter
 * advances, and the next cycle runs after a delay that grows with the consecutive count. An unhandled rejection or uncaught exception
 * anywhere in the process — a detached promise in the dispatcher, a Herdr read — is caught at the process level and
 * counted here too. The supervisor's restart is reserved for a process that hangs, which the watchdog detects; nothing here ends the process.
 */
const cycleFailureSchema = z.object({
  /** Failed cycles since the last one that completed; the backoff and the attention item read it. */
  consecutive: z.number().int().min(0).default(0),
  /** Every failed cycle this cursor has seen, so a loop that fails and recovers still says so. */
  total: z.number().int().min(0).default(0),
  last: z.object({
    cycle: z.number().int().min(0), at: z.string(),
    /** Where the rejection escaped from: the cycle itself, or the configuration reload before it. */
    phase: z.enum(['cycle', 'reload']),
    /** The effect that threw (`snapshot`, `credentials`, `merge`, ...), when one can be named; the reload is `reload`. */
    call: z.string().max(100).nullable().default(null),
    reason: z.string().max(1000),
    /** The delay chosen before the next cycle, and when that cycle is due. */
    delayMs: z.number().int().min(0), nextAt: z.string(),
  }).strict().nullable().default(null),
  /** Unhandled rejections and uncaught exceptions the process caught and survived. */
  unhandled: z.number().int().min(0).default(0),
  lastUnhandled: z.object({ at: z.string(), origin: z.enum(['unhandledRejection', 'uncaughtException']), reason: z.string().max(1000), cycle: z.number().int().min(0) }).strict().nullable().default(null),
}).strict();
export type CycleFailures = z.infer<typeof cycleFailureSchema>;

/** The release this loop's own process loaded, read once at its startup (GY-437) and overwritten by every new process: what every action it takes runs, until its supervisor replaces it. */
const loopReleaseSchema = z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(), dirty: z.boolean().nullable() }).strict();
export type LoopRelease = z.infer<typeof loopReleaseSchema>;

/**
 * What the loop last saw of the master session it launches and supervises (GY-898): the handle it
 * launched (or adopted), the registry session and account it holds, the rotation count and why the
 * last one ended, and the wake bookkeeping — the subject digests last named, so an unchanged cause
 * never wakes twice, and the last wake's time and causes. All of it is cursor state: a restarted
 * loop adopts the live session from this record and its Herdr name rather than launching a second.
 */
const masterSessionRecordSchema = z.object({
  /** Native conversation identity; independent of the registry allocation and retained on rotation. */
  continuity: continuitySchema.nullable().default(null),
  /** Immutable pre-upgrade launch request, retained before its named delivery file is reused. */
  launchRequestRecord: z.string().nullable().default(null),
  agentName: z.string().max(200).nullable().default(null),
  pane: z.string().max(200).nullable().default(null),
  runtime: z.string().max(40).nullable().default(null),
  /** The account the registry's master role chose, held so its exhaustion holds the right account. */
  account: z.string().max(200).nullable().default(null),
  /** The agent registry session the launch holds; ended when the session is replaced. */
  session: z.string().max(200).nullable().default(null),
  /** When this session started (a launch, or the moment the loop adopted one it found live). */
  startedAt: z.string().nullable().default(null),
  /** Whether the record came from adopting a session the loop did not launch. */
  adopted: z.boolean().default(false),
  rotations: z.number().int().min(0).default(0),
  /** Why the last session ended and when: exited, exhausted, or budget. */
  lastEnd: z.object({ cause: z.string().max(40), at: z.string(), detail: z.string().max(500) }).strict().nullable().default(null),
  /** The account hold a provider limit notice on the pane recorded (GY-2949): the instant the account resets. Cleared when a session launches or is adopted. */
  limitedUntil: z.string().nullable().default(null),
  /** The last wake: when, the subject keys it named (empty for a heartbeat), and whether it was the heartbeat. */
  lastWake: z.object({ at: z.string(), causes: z.array(z.string().max(60)).max(20), heartbeat: z.boolean() }).strict().nullable().default(null),
  /** GY-4194: consecutive heartbeats with no real wake in between; doubles the heartbeat interval up to 8 hours. */
  heartbeatStreak: z.number().int().min(0).default(0),
  /** GY-4194: open item IDs held or blocked outside the factory on the last cycle, so lifting one wakes the Lead at once. */
  heldIds: z.array(z.string().max(100)).default([]),
  /** Consecutive liveness misses: an exit is established on the second. */
  misses: z.number().int().min(0).default(0),
  /** True from hand-off until the launch settles, so no cycle doubles it. */
  launching: z.boolean().default(false),
  /**
   * Per subject key, the digest of its detail when it was last woken about (or first seen). It is
   * never cut to a count: it tracks exactly the current actionable subjects (pruned to them every
   * cycle, each carrying its detail), and a digest dropped for a bound would read as a changed
   * subject and wake the session every cycle with no event.
   */
  subjects: z.record(z.string().max(60), z.string().max(40)).default({}),
  /** GY-3770: per repeating subject key, the ISO instant it last woke the master session. */
  subjectWakes: z.record(z.string().max(60), z.string().max(64)).default({}),
  /**
   * Registry sessions an ended or failed launch could not give back: the master role runs one
   * session at a time, so a leaked row would refuse every relaunch. Each is ended again every cycle
   * until the registry takes it back, or until the registry's own session cap has ended it.
   */
  unreleased: z.array(z.object({ session: z.string().max(200), since: z.string(), reason: z.string().max(300) }).strict()).max(20).default([]),
  /** Per-account consecutive identical launch failures (GY-3519): two in a row hold the account for an hour. */
  launchFailures: z.record(z.string().max(200), z.object({ reason: z.string().max(500), count: z.number().int().min(1), at: z.string() }).strict()).default({}),
  /** Accounts temporarily unusable for master launches after repeated identical launch failures (GY-3519). */
  unusableAccounts: z.record(z.string().max(200), z.object({ until: z.string(), reason: z.string().max(500) }).strict()).default({}),
}).strict();
export const masterSessionSchema = masterSessionRecordSchema.extend({
  /** Unread histories remain addressable with their original session and delivery provenance. */
  recoveryFailures: z.array(z.object({ at: z.string(), error: z.string(), master: masterSessionRecordSchema }).strict()).default([]),
});
export type MasterSessionState = z.infer<typeof masterSessionSchema>;
export const emptyMasterSession = (): MasterSessionState => masterSessionSchema.parse({});
/**
 * The master session's one reading (GY-2949): `working`, `idle` (when Herdr reports the pane idle),
 * `limited until T` while the account hold a limit notice recorded stands, and `absent` once the pane
 * is closed with no hold standing. An unreadable screen or unknown runtime never reads working.
 */
export function masterSessionState(master: MasterSessionState, now: number, agent?: { agent?: string | null; agent_status?: string }, screen?: string | null) {
  if (master.agentName) {
    if (agent?.agent === null) return 'no agent';
    if (screen === null) return 'screen unreadable';
    return agent?.agent_status ?? 'unknown';
  }
  if (master.limitedUntil && Date.parse(master.limitedUntil) > now) return `limited until ${master.limitedUntil}`;
  return 'absent';
}
/** The master line of the daemon summary (GY-898); the session and heartbeat budgets are added by the reader from its config. */
export function masterSummary(master: MasterSessionState, now: number, agent?: { agent?: string | null; agent_status?: string; pane_id?: string }, screen?: string | null) {
  const startedAt = master.startedAt ? Date.parse(master.startedAt) : Number.NaN;
  return { session: master.agentName, pane: agent?.pane_id ?? master.pane, runtime: master.runtime, account: master.account, adopted: master.adopted,
    startedAt: master.startedAt, ageMs: Number.isFinite(startedAt) ? Math.max(0, now - startedAt) : null,
    recoveryFailures: master.recoveryFailures,
    rotations: master.rotations, lastEnd: master.lastEnd, lastWake: master.lastWake, launching: master.launching,
    state: masterSessionState(master, now, agent, screen) };
}

/** GY-3104: one item's current run of equal-signature failures (daemon/repeated-failure.ts) and the failure occurrences already counted. */
const failureRunSchema = z.object({
  key: z.string().max(100), kind: z.enum(['launch', 'trial', 'review', 'lease']), signature: z.string().max(100),
  reasons: z.array(z.string().max(1000)).max(2), count: z.number().int().min(0), rework: z.string().nullable(), handedIn: z.string().nullable(), seen: z.array(z.string().max(300)).max(20),
}).strict();
export type FailureRun = z.infer<typeof failureRunSchema>;

/** GY-3190: what the close step's sweeps stopped or removed, by kind, and the disk Mainworks's leftovers hold. */
const leftoverCountsSchema = z.object({ processes: z.number().int().min(0), trialContainers: z.number().int().min(0), reclaimed: z.number().int().min(0), panes: z.number().int().min(0), worktrees: z.number().int().min(0), networks: z.number().int().min(0).default(0),
  /** GY-3334: the CLI release copies removed and the bytes they held. */
  cliReleases: z.number().int().min(0).default(0), cliReleaseBytes: z.number().int().min(0).default(0) }).strict();
export type LeftoverCounts = z.infer<typeof leftoverCountsSchema>;
const bytes = z.number().min(0).nullable();
const leftoverDiskSchema = z.object({ trialRuns: bytes, worktrees: bytes, trialCheckouts: bytes, trialImages: bytes, buildCache: bytes }).strict();
export type LeftoverDisk = z.infer<typeof leftoverDiskSchema>;
/** GY-3743: one kind of Mainworks disk use, one hourly free-byte sample, and the stored reading. */
const diskKindSchema = z.object({ kind: z.string().max(200), bytes: z.number().min(0) }).strict();
const diskSampleSchema = z.object({ at: z.string().max(64), freeBytes: z.number().min(0) }).strict();
const diskUseSchema = z.object({ at: z.string(), freeBytes: z.number().min(0), readings: z.array(diskSampleSchema).max(48), top: z.array(diskKindSchema).max(5), reclaimed: z.object({ at: z.string(), bytes: z.number().min(0), freeBytes: z.number().min(0), removed: z.array(z.string()) }).strict().optional() }).strict();
export type DiskKind = z.infer<typeof diskKindSchema>;
export type DiskSample = z.infer<typeof diskSampleSchema>;
export type DiskUse = z.infer<typeof diskUseSchema>;

/** GY-4070: one UTC minute's GitHub API calls by source; the minute leaves the hour an hour after it began. */
const githubCallMinuteSchema = z.object({ minute: z.number().int(), observation: z.number().int().min(0), releasePublish: z.number().int().min(0), other: z.number().int().min(0) }).strict();
/**
 * GY-4070: the GitHub API calls the loop made in the last hour (daemon/github-calls.ts) — per minute
 * by source, the limit remaining as GitHub's response headers last reported it, and the slowdown of
 * observation polling while the hour holds its share.
 */
const githubCallsSchema = z.object({
  minutes: z.array(githubCallMinuteSchema).max(120).default([]),
  rateLimit: z.object({ limit: z.number(), remaining: z.number(), reset: z.string(), at: z.string() }).strict().nullable().default(null),
  /** When GitHub was last asked for its limit, answered or not: it is asked at most once a minute. */
  limitAskedAt: z.string().nullable().default(null),
  /** Set while the hour's calls are at the share: since when, and how many observation polls have waited. */
  slowed: z.object({ since: z.string(), waited: z.number().int().min(0) }).strict().nullable().default(null),
}).strict().default({ minutes: [], rateLimit: null, limitAskedAt: null, slowed: null });

/** Per-minute supply and dispatch diagnostics, kept for 24 h. Legacy readings lack inFlight. */
export const supplyReadingSchema = z.object({
  inFlight: z.number().int().min(0).optional(),
  at: z.string().max(64),
  ready: z.number().int().min(0),
  freeSlots: z.number().int().min(0),
}).strict();
export type SupplyReading = z.infer<typeof supplyReadingSchema>;

export const daemonStateSchema = z.object({
  version: z.literal(1), url: z.string(), repository: z.string(),
  /** `pidNamespace` (GY-1370): the PID namespace the pid was taken in, absent on a lock written before it was recorded. */
  lock: z.object({ id: z.string(), pid: z.number().int().positive(), host: z.string(), startedAt: z.string(), heartbeatAt: z.string(), pidNamespace: z.string().max(100).nullable().optional() }).strict().nullable().default(null),
  cycle: z.number().int().min(0).default(0),
  lastCycleAt: z.string().nullable().default(null),
  actions: z.record(z.string(), daemonActionSchema).default({}),
  /** GY-3103: worker launch failures by `runtime:item id`, each backing off until `until` (launchBackoffMs). */
  launchBackoff: z.record(z.string(), z.object({ failures: z.number().int().min(1), reason: z.string().max(500), until: z.string() }).strict()).default({}),
  /** GY-3103: per registry runtime, the newer installed version one session runs on before the fleet switches; `failed` holds a failed canary's error until a newer version appears.
   *  GY-3883: `inconclusive` holds the provider limit notice (and its reset) a canary stopped on; such a canary runs again on the runtime's next launch. */
  canaries: z.record(z.string(), z.object({ entry: z.string().max(1000), version: z.string().max(100), work: z.string().nullable(), epoch: z.number().int().nullable(), startedAt: z.string().nullable(), failed: z.string().max(500).nullable(),
    inconclusive: z.object({ notice: z.string().max(500), resetsAt: z.string().nullable() }).strict().nullable().optional() }).strict()).default({}),
  metrics: z.array(cycleMetricsSchema).default([]),
  mergeWriter: mergeWriterStateSchema.default(() => emptyMergeWriterState()), // GY-1524: the control-plane merge executor's queue, flight, last delivery and refusals
  /** The release the running loop process loaded, recorded by each process at its startup (GY-437). */
  release: loopReleaseSchema.nullable().default(null),
  /** The last reload of .graphyard/master.json: what the running loop adopted, or why it refused. */
  config: z.object({ at: z.string(), changed: z.array(z.string().max(100)).max(100), refused: z.string().max(1000).nullable() }).strict().nullable().default(null),
  /** How the loop itself has been failing, as distinct from the steps it runs (see `cycleFailureSchema`). */
  failures: cycleFailureSchema.default({ consecutive: 0, total: 0, last: null, unhandled: 0, lastUnhandled: null }),
  /** The master session the loop launches, adopts, wakes and rotates (GY-898); see `masterSessionSchema`. */
  master: masterSessionSchema.default(() => emptyMasterSession()),
  personalMasters: z.record(z.string(), masterSessionSchema).default({}),
  /** GY-3593: when the caretaker last started and its result line, which `master status` shows. */
  caretaker: z.object({ at: z.string(), result: z.string().max(500) }).strict().nullable().default(null),
  /** GY-3835, GY-4619, GY-4622: when the empty-board planner last ran, last filed drafts, its result line, failure backoff, owning loop lock id while Running, and who last asked for an immediate run. */
  planner: z.object({ at: z.string(), filedAt: z.string().nullable().default(null), result: z.string().max(500), failures: z.number().int().min(0).default(0), nextAt: z.string().nullable().default(null), loopId: z.string().max(100).nullable().optional(), requestedBy: z.string().max(100).nullable().optional() }).strict().nullable().default(null),
  /** The control plane the snapshot could not reach (GY-2966): since when, and on a compose install the loop's last `docker compose up -d` with the server's last exit and the free disk space; null while it answers. */
  controlPlane: z.object({ unreachableSince: z.string(), error: z.string().max(1000), restartedAt: z.string().nullable(), restart: z.string().max(1000).nullable(), exitReason: z.string().max(1000).nullable(), freeDisk: z.string().max(500).nullable() }).strict().nullable().default(null),
  /** A disk shortage the headroom step could not reclaim (GY-3122): while set, no new merge trial or worker starts; null with room above the floor. */
  diskHeadroom: z.object({ at: z.string(), floorBytes: z.number(), volumes: z.array(z.object({ path: z.string().max(1000), freeBytes: z.number() }).strict()).max(20), shortage: z.string().max(2000) }).strict().nullable().default(null),
  /** GY-3743: the coordinator's free disk readings (last 48, at most hourly) and the five largest kinds of Mainworks disk use. */
  diskUse: diskUseSchema.nullable().default(null),
  /**
   * GY-3348: the host's CPU as the last cycle read it — 'some avg60' from /proc/pressure/cpu, the
   * steal percent since the cycle before, and the /proc/stat counters the next reading measures
   * from. GY-3373: the hottest CPU sensor rides the same record. While avg60 is over the ceiling
   * or the sensor at the launch limit (daemon/cpu-pressure.ts) no new worker, reviewer or trial
   * starts. Null where neither is readable (not Linux), so nothing is held and the pages show no
   * figures.
   */
  cpuPressure: z.object({ at: z.string(), avg60: z.number().min(0).max(100).nullable(), steal: z.number().min(0).max(100).nullable(),
    stat: z.object({ total: z.number().min(0), steal: z.number().min(0), idle: z.number().min(0).optional() }).strict().nullable().default(null),
    /** GY-3373, GY-3426: the CPU package sensor in whole degrees, the 120 s mean of `samples` once it holds 4, else the latest (GY-3532); null where none is readable. */
    celsius: z.number().nullable().default(null),
    /** GY-3426: the [epoch ms, degrees] readings of the last 120 s the mean is taken over. */
    samples: z.array(z.tuple([z.number(), z.number()])).default([]),
    /** GY-3401: the test parallelism a session launched now gets, and the merge writer's trial cap now and when cool. */
    testBudget: z.number().int().min(0).nullable().default(null),
    trialCap: z.object({ now: z.number().int().min(0), full: z.number().int().min(0) }).strict().nullable().default(null),
    /** GY-3446: the launch heat limit a temporary `launchHotCelsius` sets while it stands; absent, the default. */
    hotCelsius: z.number().int().optional() }).strict().nullable().default(null),
  /** GY-3418: the host's busy CPU-seconds per UTC day, from the /proc/stat counters above: the first day measured (the baseline) and the last eight. */
  cpuSeconds: z.object({ days: z.record(z.string().max(10), z.number().min(0)) }).strict().default({ days: {} }),
  /** GY-3438: every live agent session's scope as the last cycle read it from its cgroup — CPU in cores since the cycle before, memory, its fair share of both, and since when it has used far more than its share of a saturated machine. */
  sessions: z.array(z.object({ unit: z.string().max(200), name: z.string().max(200).optional(), at: z.string(), usec: z.number().min(0), cpu: z.number().min(0).nullable(), cpuShare: z.number().min(0),
    memory: z.number().min(0), memoryShare: z.number().min(0), overSince: z.string().nullable() }).strict()).default([]),
  /** GY-3407: every host as the last cycle read it — this machine first, then each added host (src/hosts.ts); an unanswering host reads away. GY-4062: `takesNone` is why one opened to sessions takes none. */
  hosts: z.array(z.object({ host: z.string().max(300), local: z.boolean().optional(), at: z.string().optional(), away: z.boolean(), since: z.string().optional(), update: z.boolean().optional(), updateError: z.string().max(500).optional(), updateFailedAt: z.string().optional(), updateDigest: z.string().max(100).optional(), older: z.boolean().optional(), perInstallPool: z.boolean().optional(), memoryCapped: z.boolean().optional(), migrated: z.boolean().optional(), login: z.string().max(300).optional(), factories: z.array(z.string().max(120)).max(50).optional(), reason: z.string().max(1000).optional(), takesNone: z.string().max(500).optional(), e2eLocal: z.boolean().optional(),
    cores: z.number().nullable(), celsius: z.number().nullable(), limit: z.number().optional(), sensor: z.string().max(100).optional(), steal: z.number().nullable(), runs: z.number().nullable(), busy: z.number().nullable().optional(), turboOff: z.boolean().optional(),
    stat: z.object({ total: z.number().min(0), steal: z.number().min(0), idle: z.number().min(0).optional() }).strict().nullable().optional() }).strict()).default([]),
  /** GY-3190: the UTC day being tallied, its counts so far, and the latest day's report. */
  leftovers: z.object({ day: z.string().max(10).nullable(), counts: leftoverCountsSchema,
    report: z.object({ day: z.string().max(10), counts: leftoverCountsSchema, disk: leftoverDiskSchema, at: z.string() }).strict().nullable(),
    /** GY-3691: the working copies' disk use as last read, and whether a removal has made it stale since. */
    worktreeDisk: z.object({ bytes: z.number().min(0), at: z.string(), stale: z.boolean() }).strict().nullable().default(null) }).strict()
    .default(() => ({ day: null, counts: { processes: 0, trialContainers: 0, reclaimed: 0, panes: 0, worktrees: 0, networks: 0, cliReleases: 0, cliReleaseBytes: 0 }, report: null, worktreeDisk: null })),
  /** GY-3199: the UTC day the control-plane diagnostics last ran, so the staleness lines log once a day. */
  controlPlaneDay: z.string().max(10).nullable().default(null),
  /** GY-3104: each open item's current run of equal-signature failures, kept here so a restart does not forget it. */
  failureRuns: z.record(z.string(), failureRunSchema).default({}),
  /**
   * GY-3293: each cycle step's current run of the same failure — normalized reason and consecutive
   * count, kept on the cursor so a restart does not forget it. The tenth consecutive raises the
   * operator (cycle.ts `stepFailureThreshold`): a standing Needs you line on the dashboard and an
   * attention line in master status, neither of which needs the master session.
   */
  stepFailures: z.record(z.string().max(40), z.object({ step: z.string().max(40), reason: z.string().max(1000), count: z.number().int().min(0), at: z.string() }).strict()).default({}),
  /** GY-3101: the stalled-yard alert's own bookkeeping, kept on the cursor so a restarted loop neither re-alerts at once nor loses the all-clear. */
  alerts: z.object({
    /** When the stop the loop is watching began — the last movement the yard showed, or the first stalled observation when none is recorded. Null while work starts or merges. */
    stoppedAt: z.string().max(64).nullable().default(null),
    /** When the loop last POSTed a stall alert; null before the first, and the marker that an all-clear is owed once work moves. */
    lastAlertAt: z.string().max(64).nullable().default(null),
  }).strict().default({ stoppedAt: null, lastAlertAt: null }),
  /** GY-3529: the served commit and the failed release candidate last announced to run.alertUrl, so a restart never repeats either. */
  deliveryAlerts: z.object({ served: z.string().max(64).nullable().default(null), uatFailed: z.string().max(64).nullable().default(null) }).strict().default({ served: null, uatFailed: null }),
  /** Shared project memory (GY-1125): recent decisions and merges. */
  projectMemory: projectMemorySchema.default(() => emptyProjectMemory(new Date().toISOString())),
  /** GY-4070: the GitHub API calls the loop made in the last hour, by source, and the share its observation polling stays under. */
  github: githubCallsSchema,
  /** GY-4334: per-minute board-supply readings (ready/released-and-unclaimed count and free builder slots) kept for 24 h. */
  supplyHistory: z.array(supplyReadingSchema).max(1500).default([]),
}).strip();
export type DaemonState = z.infer<typeof daemonStateSchema>;

/**
 * GY-1851: set the cursor aside so the next loop starts a fresh one, as a reinstall onto a fresh
 * database needs. It is kept beside itself as `NAME.daemon.archived-STAMP.json`, never deleted;
 * the archive's path and the cycle the cursor had reached come back, or null when there was none.
 */
export async function archiveDaemonCursor(config: Pick<MasterConfig, 'credentialFile'>, now = new Date()): Promise<{ file: string; cycle: number } | null> {
  const file = daemonStatePath(config as MasterConfig);
  let raw: string;
  try { raw = await readFile(file, 'utf8'); } catch (error: any) { if (error.code === 'ENOENT') return null; throw error; }
  let cycle = 0;
  try { cycle = clampCount(Number(JSON.parse(raw)?.cycle), Number.MAX_SAFE_INTEGER); } catch { /* an unreadable cursor is archived all the same */ }
  const archive = file.replace(/\.json$/, `.archived-${now.toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.json`);
  await rename(file, archive);
  return { file: archive, cycle };
}

/**
 * The cursor validates declared fields and preserves unknown fields from newer or retired versions.
 */
let tolerated: typeof daemonStateSchema | undefined;
const toleratedStateSchema = () => tolerated ??= forwardTolerant(daemonStateSchema);
/**
 * GY-1960: a cursor record the loop rewrites from what it declares (its release, its latest
 * reload) keeps the fields a newer loop wrote under it. `next` sets every declared field, so only
 * the undeclared ones of `previous` survive under it; a null `next` clears the record as before.
 */
export const carryUndeclared = <T extends object | null>(previous: object | null | undefined, next: T): T => previous && next ? { ...previous, ...next } : next;
export const retainedActions = 500;
const retainedMetrics = 100;

export function emptyDaemonState(config: MasterConfig): DaemonState {
  return daemonStateSchema.parse({ version: 1, url: config.url, repository: config.repository });
}

/** Derived from the coordinator credential, so the cursor lives beside it and never inside a worktree. */
export function daemonStatePath(config: MasterConfig) {
  return besideCursor(config, 'daemon');
}
/** A file beside the loop's cursor, under the credential's private directory. */
const besideCursor = (config: Pick<MasterConfig, 'credentialFile'>, suffix: string) =>
  resolve(dirname(config.credentialFile), `${basename(config.credentialFile).replace(/\.token$/, '')}.${suffix}.json`);
/** The file a master or caretaker writes to ask the loop to restart after its current cycle. */
export const loopRestartRequestPath = (config: Pick<MasterConfig, 'credentialFile'>) => besideCursor(config, 'loop-restart');
/** GY-4622: the file `lead planner run` writes to clear planner backoff and start a run on the next cycle. */
export const plannerRunRequestPath = (config: Pick<MasterConfig, 'credentialFile'>) => besideCursor(config, 'planner-run');
export function consumePlannerRunRequest(config: { credentialFile?: string }): { requestedAt: string; requestedBy: string } | null {
  if (!config.credentialFile) return null;
  const file = plannerRunRequestPath({ credentialFile: config.credentialFile });
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }
  try { rmSync(file, { force: true }); } catch { /* best-effort remove */ }
  try {
    const parsed = JSON.parse(raw) as { requestedAt?: unknown; requestedBy?: unknown };
    const requestedBy = typeof parsed.requestedBy === 'string' && parsed.requestedBy.trim() ? parsed.requestedBy.trim().slice(0, 100) : null;
    const requestedAt = typeof parsed.requestedAt === 'string' && parsed.requestedAt.trim() ? parsed.requestedAt.trim() : null;
    return requestedBy && requestedAt ? { requestedAt, requestedBy } : null;
  } catch { return null; }
}

export async function readDaemonState(root: string, config: MasterConfig): Promise<DaemonState> {
  const file = daemonStatePath(config);
  await assertOutsideWorktrees(root, dirname(file), 'Master daemon state directory');
  let raw: string;
  try { raw = await readFile(file, 'utf8'); }
  catch (error: any) { if (error.code === 'ENOENT') return emptyDaemonState(config); throw error; }
  // Preserve unknown cursor fields across reads and writes, including keys retired from the schema.
  const stored = JSON.parse(raw);
  // Retired launch records must not wake the master or reserve a session on restart.
  for (const key of Object.keys(stored.actions ?? {})) if (key.startsWith('spec-check')) delete stored.actions[key];
  for (const action of Object.values<Record<string, unknown>>(stored.actions ?? {})) delete action.faultClass;
  delete (stored.mergeWriter as Record<string, unknown> | undefined)?.advisory;
  const state = toleratedStateSchema().parse(stored);
  if (state.url !== config.url || state.repository.toLowerCase() !== config.repository.toLowerCase()) throw new Error('Master daemon state belongs to another Mainworks server or repository; remove it before running the loop');
  return state;
}

const pendingStateWrites = new Map<string, Promise<unknown>>();

export async function writeDaemonState(config: MasterConfig, state: DaemonState) {
  const file = daemonStatePath(config);
  let payload: string;
  try {
    const stored = toleratedStateSchema().parse(boundDaemonState(state));
    // Outcome history belongs to the control plane; keep only the loop's active coordination.
    stored.mergeWriter.refusals = [];
    if (stored.mergeWriter.serveRevert) {
      // Legacy cursor outcomes survive every write until the ledger acknowledges them.
      stored.mergeWriter.serveRevert.reverts = stored.mergeWriter.serveRevert.reverts.filter(entry => !entry.recorded);
      if (stored.mergeWriter.serveRevert.held?.recorded) stored.mergeWriter.serveRevert.held = null;
    }
    payload = JSON.stringify(stored, null, 2);
  } catch (error) { throw writeFailure(error, 'Writing the master daemon cursor'); }
  // Serialize writes per cursor file so an earlier background persistQuietly cannot rename over a newer state.
  const previous = pendingStateWrites.get(file) ?? Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    // The cursor is written twice per external action, so it is usually the first thing a full
    // volume stops. Saying so is the difference between a disk to reclaim and a mystery.
    try {
      await writeFile(temporary, payload, { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } catch (error) { throw writeFailure(error, 'Writing the master daemon cursor'); }
    await chmod(file, 0o600);
  });
  pendingStateWrites.set(file, write);
  try { await write; } finally { if (pendingStateWrites.get(file) === write) pendingStateWrites.delete(file); }
}

/** Keep the cursor bounded without ever discarding an unresolved action. */
export function pruneDaemonState(state: DaemonState) {
  const entries = Object.entries(state.actions);
  const resolved = entries.filter(([key, action]) => action.state === 'done' || action.state === 'failed' && !key.startsWith('early-exit:'));
  if (resolved.length > retainedActions) {
    for (const [key] of resolved.sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at)).slice(0, resolved.length - retainedActions)) delete state.actions[key];
  }
  if (state.metrics.length > retainedMetrics) state.metrics = state.metrics.slice(-retainedMetrics);
  return state;
}

/**
 * Fit every bounded field of the cursor to its schema bound, in place (GY-187). The schema is the
 * cursor's contract, and parsing it is the last step of every write — so a value over its bound
 * (a delivered list longer than 200, a refusal quoted in full, an attempt counter past 1000) used
 * to fail that write, and with it the whole cycle, on every cycle until somebody edited the file.
 * Truncation loses the tail of a long string or the oldest entries of a long list; failing the
 * write loses the cycle. Counts are clamped, never reset, so a backoff keeps its place.
 */
const clampCount = (value: number, max: number) => Math.min(max, Math.max(0, Math.floor(Number.isFinite(value) ? value : 0)));

/**
 * Every write of an action goes through here. The detail is bounded here, before the schema sees
 * it, so a caller that quotes a long error or path list cannot fail every cycle with an over-long
 * string (GY-179).
 */
export function storeAction(state: DaemonState, key: string, action: DaemonAction): DaemonAction {
  const entry = daemonActionSchema.parse({ ...action, detail: boundDetail(action.detail), attempts: clampCount(action.attempts, 1000) });
  state.actions[key] = entry;
  return entry;
}

/** Put an action on the cursor, through storeAction, which bounds it. */
export async function record(state: DaemonState, key: string, action: Omit<DaemonAction, 'at' | 'epoch'> & { at?: string; epoch?: number | null }, now: number, persist: (state: DaemonState) => Promise<void>) {
  const entry = storeAction(state, key, { epoch: null, ...action, at: action.at ?? new Date(now).toISOString() });
  await persist(state);
  return entry;
}

/** The line the loop logs for each action a cycle took; the tests that pin a logged failure build it from here. It lives beside storeAction so a step that settles beside the cycle logs without importing the loop's runner. */
export const actionLine = (cycle: number, action: Pick<DaemonAction, 'kind' | 'state' | 'detail'>) => `[mainworks-master] cycle ${cycle} ${action.kind} ${action.state}: ${action.detail}`;
/** A refusal that still stands, observed again with the same detail (GY-1086): its row is not rewritten, but its time moves. */
export function touchStanding(state: DaemonState, key: string, at: string) {
  const row = state.actions[key];
  if (row && row.state === 'failed') row.at = at;
}
/** Every bounded string anywhere in the cursor is cut to its schema bound in one place, by walking the schema (GY-4486); lists and counts keep their own bounds below. */
export function boundDaemonState(state: DaemonState): DaemonState {
  clampStrings(daemonStateSchema, state);
  for (const action of Object.values(state.actions)) action.attempts = clampCount(action.attempts, 1000);
  if (state.config) state.config = { ...state.config, changed: state.config.changed.slice(0, 100) };
  if (state.master) {
    if (state.master.lastWake) state.master.lastWake = { ...state.master.lastWake, causes: state.master.lastWake.causes.slice(-20) };
    state.master.heldIds = state.master.heldIds.slice(-200);
    state.master.unreleased = state.master.unreleased.slice(-20);
  }
  if (state.projectMemory) {
    // Each kind keeps its own retention (GY-3274): 40 master lessons beside 20 ordinary notes.
    state.projectMemory.notes = boundMemoryNotes(state.projectMemory.notes ?? []);
    state.projectMemory.changes = (state.projectMemory.changes ?? []).slice(0, 50);
  }
  if (state.mergeWriter?.pushHold) state.mergeWriter.pushHold.held = state.mergeWriter.pushHold.held.slice(0, 100);
  if (state.supplyHistory) state.supplyHistory = state.supplyHistory.slice(-1500);
  return state;
}
/**
 * This process's PID namespace (`pid:[4026531836]`), or null where /proc does not say (not Linux).
 * A pid means something only in the namespace it was taken in (GY-1370): a sandbox with its own
 * PID namespace sees none of the host's processes, so its probe of a host pid always reads gone.
 */
export const pidNamespace = () => { try { return readlinkSync('/proc/self/ns/pid'); } catch { return null; } };
/** The host's initial PID namespace (the kernel's PROC_PID_INIT_INO), which a lock written before GY-1370 was taken in. */
export const initialPidNamespace = 'pid:[4026531836]';
export const liveProcess = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };

/**
 * One loop per repository. A second daemon would duplicate dispatch, so a live lock refuses. A
 * lock left behind by a killed daemon is reclaimed as soon as its process is demonstrably gone,
 * which is what makes kill-and-restart resume rather than wait out a timeout.
 */
export function acquireDaemonLock(state: DaemonState, identity: { pid: number; host: string }, now: number, intervalMs: number) {
  const lock = state.lock;
  const staleAfterMs = Math.max(3 * intervalMs, 120_000);
  if (lock) {
    const age = now - Date.parse(lock.heartbeatAt);
    const sameHost = lock.host === identity.host;
    const alive = sameHost ? lock.pid !== identity.pid && liveProcess(lock.pid) : !Number.isFinite(age) || age < staleAfterMs;
    if (alive) throw new Error(`Another Mainworks master loop holds this repository (pid ${lock.pid} on ${lock.host}, last cycle ${lock.heartbeatAt}); stop it before starting a second daemon`);
  }
  state.lock = { id: randomUUID(), pid: identity.pid, host: identity.host, startedAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString(), pidNamespace: pidNamespace() };
  return state.lock;
}

/**
 * Every failure the cycle records passes through here. A command that failed because the host
 * ran out of room keeps its own output and gains the name of the condition, so the action reads
 * as a disk to reclaim rather than as an unexplained command error.
 */
export const message = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error), exhausted = diskExhaustionMessage(error);
  // An error already reported as disk exhaustion is not explained twice.
  return exhausted && !text.includes(reclaimAdvice) ? `${text} — ${exhausted}` : text;
};
