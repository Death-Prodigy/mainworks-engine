// Concern: host verification slots — the per-host bound on concurrent full suites and type checks, and the PATH wrapper sessions run them through.
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, fstatSync, openSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { ChildProcessError, inheritedVariables, runChild } from '../child-runner.js';
import { dataDirectory } from '../install/worktree-root.js';
import { randomUUID } from 'node:crypto';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableParallelism } from 'node:os';
import { cpuCelsius, heatReading, heatWindowMs, trialHotCelsius } from '../merge-writer/trial-load.js';
import { budgetLine, machineName, mergeFactories } from '../model/machine-load.js';
import { setting } from '../setting.js';
import { busiestLocalJobs, forgetLocalJobs, localJobsText, type LocalJob } from './local-jobs.js';

/**
 * The host heavy-job budget (GY-612, GY-3290).
 *
 * On 26 September 2026 a 62 GB host ran fourteen full suites and five `tsc --noEmit` runs at once;
 * on 13 November a 24-core host shared by several Mainworks projects sat at load 50–86 and local
 * verification timed out, because each project bounded only its own runs. Every Mainworks project
 * of one user on one host now shares one budget: a heavy job — a merge, gate or diagnostic trial, a
 * session's whole suite, a preview build, a deploy build — takes one slot first, and at most `limit`
 * (this machine's share of the budget, GY-3528) ordinary jobs run at once, plus one reserved
 * gate/deploy job shared across all installs. GY-3447: a session's own build, type check and
 * selected tests, and the host-run verification and checks of its head, take no slot — they ran
 * behind trials holding both slots for most of an hour — and stay bounded by the session's share of
 * the host's test parallelism (VITEST_MAX_WORKERS) and the trial load cap.
 *
 * A slot is a directory `slot-N` renamed (atomically) into the host's lock directory
 * (`hostHeavyJobsDirectory`, outside every repository), holding its owner's kernel-locked file. A
 * job that finds the budget spent queues (GY-3460), naming the holders and their projects, and starts when one
 * frees and every older waiter has started. A slot whose owner died is taken back by the next waiter; nothing is ever killed. The
 * limit is the whole number in the directory's `limit` file, read at every attempt: lowering it
 * leaves running jobs alone and admits no new one until fewer than the new limit run.
 *
 * The loop and the deploy watch join the budget at start (`joinHostHeavyBudget`); the session
 * harness puts the lock directory on every session's tab with a wrapper directory first on its
 * PATH (`npm`, `pnpm`); this repository's own runner (tests/helpers/run-tests.ts) takes the slot
 * for a whole suite. A run with no lock directory in its environment —
 * CI, a person's shell, a test inside the suite or a trial, which never see GRAPHYARD_* — is not
 * bounded. Work inside a job that holds a slot (`GRAPHYARD_VERIFICATION_SLOT_HELD` in a child,
 * the async context in this process) reuses it and takes none.
 */

export const slotsDirectoryVariable = 'GRAPHYARD_VERIFICATION_SLOTS_DIR', projectVariable = 'GRAPHYARD_HEAVY_JOB_PROJECT', heldVariable = 'GRAPHYARD_VERIFICATION_SLOT_HELD';
/** How many heavy jobs a host runs at once unless its `limit` file says otherwise. */
export const defaultHeavyJobs = 2;
/** The one lock directory every Mainworks project of this user shares: under the data directory, outside every repository. */
export const hostHeavyJobsDirectory = (environment: NodeJS.ProcessEnv = process.env) => resolve(dataDirectory(environment), 'heavy-jobs');
/** The lock directory this process uses: the one it joined (`joinHostHeavyBudget`), else the host's. */
export const heavyJobsDirectory = (environment: NodeJS.ProcessEnv = process.env) => setting(slotsDirectoryVariable, environment) ?? hostHeavyJobsDirectory(environment);
/** This machine's limit: its `limit` file, else its share of the budget (GY-3528), else two; a strict cap standing now lowers it (GY-3446). */
export const heavyJobLimit = (directory: string) => Math.min(ordinaryLimit(directory), readStrictCap(directory)?.limit ?? Infinity);
export function limitFile(directory: string) {
  try { const limit = Number(readFileSync(join(directory, 'limit'), 'utf8').trim()); return Number.isInteger(limit) && limit >= 1 ? limit : null; }
  catch { return null; }
}
const ordinaryLimit = (directory: string) => limitFile(directory) ?? heavyJobBudget(directory).machines[0]!.slots;

/**
 * GY-3528: the machines the loop read last — this machine first, then every added compute host —
 * written beside the slots each cycle, so every install on this machine budgets from the same readings.
 */
export interface Machine { name: string; local?: boolean; away: boolean; cores: number | null; busy: number | null; celsius: number | null; limit?: number | null; sensor?: string; share?: { shards: number; shardsTotal: number; shardsOthers: number } | null; factories?: string[] }
export const machinesFile = (directory: string) => join(directory, 'machines.json');
export function writeMachines(directory: string, machines: readonly Machine[], now = new Date(), proc = '/proc') {
  const pending = `${machinesFile(directory)}.${randomUUID()}`;
  mkdirSync(directory, { recursive: true });
  writeFileSync(pending, JSON.stringify(machines.map(({ name, local, away, cores, busy, celsius, limit, sensor, share, factories }) => ({ name, ...(local ? { local } : {}), away, cores, busy, celsius, ...(limit != null ? { limit } : {}), ...(sensor ? { sensor } : {}), ...(share ? { share } : {}), ...(factories?.length ? { factories: mergeFactories(factories) } : {}) }))));
  renameSync(pending, machinesFile(directory));
  // GY-3706: since when this machine is above its cores in load while a ready host has more than half its cores free.
  const local = machines[0], idle = machines.slice(1).find(host => !host.away && host.cores && host.busy !== null && host.cores - host.busy > host.cores / 2);
  const since = local?.cores && local.busy !== null && local.busy > local.cores && idle ? readImbalance(directory)?.since ?? now.toISOString() : null;
  // GY-3722: while it stands, the jobs using the most CPU here since the last reading.
  if (since) writeFileSync(imbalanceFile(directory), JSON.stringify({ since, jobs: busiestLocalJobs(proc, now.getTime()) }));
  else { rmSync(imbalanceFile(directory), { force: true }); forgetLocalJobs(proc); }
}
const imbalanceFile = (directory: string) => join(directory, 'imbalance.json');
function readImbalance(directory: string): { since: string; jobs?: LocalJob[] } | null {
  try { return JSON.parse(readFileSync(imbalanceFile(directory), 'utf8')); } catch { return null; }
}
/** GY-3706: one line once this machine has been above its cores in load for 5 minutes while a ready host had more than half its cores free. */
export function imbalanceLine(directory: string, now = Date.now()): string | null {
  const imbalance = readImbalance(directory), since = Date.parse(imbalance?.since ?? ''), machines = readMachines(directory);
  if (!(now - since >= 5 * 60_000) || !machines) return null;
  const local = machines[0]!, idle = machines.slice(1).filter(host => !host.away && host.cores && host.busy !== null).sort((a, b) => (b.cores! - b.busy!) - (a.cores! - a.busy!))[0];
  if (!idle) return null;
  return `This machine is at load ${Math.round(local.busy!)} on ${local.cores} cores while ${machineName(idle.name)} has ${Math.round(idle.cores! - idle.busy!)} of ${idle.cores} cores free, for ${Math.floor((now - since) / 60_000)} minutes.${imbalance?.jobs?.length ? ` Busiest here: ${localJobsText(imbalance.jobs)}.` : ''}`;
}
export function readMachines(directory: string): Machine[] | null {
  try {
    const machines = JSON.parse(readFileSync(machinesFile(directory), 'utf8'));
    if (!Array.isArray(machines) || !machines[0]?.local) return null;
    const byMachine = new Map<string, Machine>();
    for (const entry of machines as Machine[]) {
      const key = entry.local ? '__local__' : machineName(entry.name);
      const factories = mergeFactories(entry.factories);
      const prev = byMachine.get(key);
      if (!prev) byMachine.set(key, { ...entry, ...(factories.length ? { factories } : {}) });
      else {
        const merged = mergeFactories(prev.factories, factories);
        byMachine.set(key, { ...(prev.away && !entry.away ? entry : prev), ...(merged.length ? { factories: merged } : {}) });
      }
    }
    return [...byMachine.values()];
  } catch { return null; }
}
/** A machine's heavy-job share: one job per six cores. */
export const machineSlots = (cores: number) => Math.floor(cores / 6);
/**
 * GY-3528: the heavy-job budget — this machine's share and each ready host's, at least two in all.
 * Jobs on this machine take its share; a trial's shard placed on a host takes that host's. With a
 * `limit` file, or before the loop has read the machines, the budget is this machine's alone, as it was:
 * the file's number, else two; host shards are then bounded only by placement.
 */
export function heavyJobBudget(directory: string): { slots: number; machines: { name: string; local?: true; slots: number }[]; hostsBounded: boolean } {
  const fixed = limitFile(directory), machines = fixed === null ? readMachines(directory) : null;
  if (!machines) return { slots: fixed ?? defaultHeavyJobs, machines: [{ name: 'this machine', local: true, slots: fixed ?? defaultHeavyJobs }], hostsBounded: false };
  return scaledBudget(machines);
}
function scaledBudget(machines: readonly Machine[]) {
  const hosts = machines.slice(1).filter(host => !host.away && host.cores).map(host => ({ name: host.name, slots: machineSlots(host.cores!) }));
  const shared = hosts.reduce((sum, host) => sum + host.slots, 0), local = machineSlots(machines[0]!.cores ?? availableParallelism());
  // A trial holds a slot here while its shards run elsewhere, so this machine keeps at least one.
  const own = Math.max(1, local, defaultHeavyJobs - shared);
  return { slots: own + shared, machines: [{ name: 'this machine', local: true as const, slots: own }, ...hosts], hostsBounded: true };
}
/** GY-3701: while a `limit` file fixes the budget and a compute host is ready, the fixed and machine-scaled budgets. */
export function fixedHeavyJobLimit(directory: string): { fixed: number; scaled: number; file: string } | null {
  const fixed = limitFile(directory), machines = fixed === null ? null : readMachines(directory);
  if (!machines?.slice(1).some(host => !host.away && host.cores)) return null;
  return { fixed: fixed!, scaled: scaledBudget(machines).slots, file: join(directory, 'limit') };
}
/** GY-3701: remove the fixed `limit` file, recording who lifted it, and answer the machine-scaled budget now standing. */
export function liftHeavyJobLimit(directory: string, by: string, now = new Date()) {
  const lifted = limitFile(directory);
  rmSync(join(directory, 'limit'), { force: true });
  writeFileSync(join(directory, 'limit-lifted.json'), JSON.stringify({ lifted, by, at: now.toISOString() }));
  return { lifted, by, budget: budgetLine(heavyJobBudget(directory).machines) };
}
/** Slot numbers from here up are declarations (a trial's shard files), never part of the limit. */
export const declarationSlot = 1000;
/**
 * GY-3450: the deploy path's reserved slot, beside the limit. The batch gate's check and the deploy
 * build and restart of the commit it verified take it first and start at once however many item
 * trials and worker verifications fill the limit; no item job takes it.
 */
export const gateSlot = declarationSlot - 1;
/** The memory one running suite file is planned at: GY-1821 measured a full suite's swing on a 24-CPU host at about this much a file. */
export const bytesPerSuiteFile = 3 * 2 ** 28;

/** This process (the loop, the deploy watch) joins the host budget as `project`: everything heavy it runs from here on takes a slot. */
export function joinHostHeavyBudget(project: string, environment: NodeJS.ProcessEnv = process.env) {
  environment[slotsDirectoryVariable] ??= hostHeavyJobsDirectory(environment);
  environment[projectVariable] = project;
}

export interface SlotOwner { identity?: string; locked?: true; /** GY-4026: the image and build-cache reclaim — no other job takes a slot while it holds one. */ exclusive?: true; ticket?: string; pid: number; label: string; project?: string; /** GY-3528: the host a placed shard runs on. */ host?: string; cwd: string; at: string; /** The in-flight suite files the holder declared (`declareSlotFiles`, GY-1821): what later runs deduct from the floor's budget. */ files?: number }
export interface HeldSlot { slot: number; path: string; host?: string; release: () => void }
export interface AcquireOptions {
  directory: string; label: string; project?: string;
  /** The limit, for a caller that fixes it; absent, the host's `limit` file is read at every attempt. */
  slots?: number;
  /** Called once, when the budget is spent, with the line the run prints. */
  onWait?: (line: string) => void;
  /** Stops the wait: the job was cancelled before it started. */
  signal?: AbortSignal;
  pollMs?: number; firstSlot?: number; files?: number;
  /** GY-3304: wait while the host's heavy work is drained (`master drain`); a running trial's own declaration never waits. */
  drainable?: boolean;
  /** GY-3450: the deploy path (the batch gate's check, a deploy build or restart) — takes the reserved slot when it is free, else an ordinary one. */
  reserved?: boolean;
  /** GY-3446: the sensors a strict cap's heat wait reads; absent, GRAPHYARD_HWMON, else the host's (a test's own children read its fixture, GY-3852). */
  hwmon?: string;
  /** GY-4176: prefer a ready build machine's heavy-job slot before falling back to this machine's. */
  preferHost?: boolean;
  /** Test seam: runs before reading the live queue when a slot appears free (GY-4286). */
  onBeforeQueueRead?: () => Promise<void> | void;
}

/**
 * GY-3304: the host's heavy-work drain — `master drain REASON` writes it beside the slots, `master resume`
 * removes it. GY-3445: it sits in its own `drain/` folder, which only the master session's confinement
 * leaves writable; every other session that takes slots reads it. While it stands no new heavy job starts on the host: merge trials, revert trials,
 * declared checks, host worker verification and sessions' whole suites wait;
 * jobs already running finish, and claims, heartbeats and status go on. GY-3450: the deploy path (batch gate, deploy build and restart) is never drained. A file, so a restart keeps it.
 */
export interface HeavyDrain { reason: string; requestedBy: string; at: string }
export const heavyDrainDirectory = (directory: string) => join(directory, 'drain');
export const heavyDrainFile = (directory: string) => join(heavyDrainDirectory(directory), 'drain.json');
export function readHeavyDrain(directory: string): HeavyDrain | null {
  try { const drain = JSON.parse(readFileSync(heavyDrainFile(directory), 'utf8')); return typeof drain?.reason === 'string' ? drain : null; } catch { return null; }
}
export function requestHeavyDrain(directory: string, reason: string, requestedBy: string, now = new Date()): HeavyDrain {
  const drain: HeavyDrain = { reason: reason.slice(0, 500), requestedBy, at: now.toISOString() }, pending = `${heavyDrainFile(directory)}.${randomUUID()}`;
  mkdirSync(heavyDrainDirectory(directory), { recursive: true });
  writeFileSync(pending, JSON.stringify(drain));
  renameSync(pending, heavyDrainFile(directory));
  return drain;
}
/** Remove the drain; answers the one it lifted, or null when none stood. */
export function resumeHeavyDrain(directory: string): HeavyDrain | null {
  const drain = readHeavyDrain(directory);
  rmSync(heavyDrainFile(directory), { force: true });
  return drain;
}
/**
 * GY-3446: a temporary host-wide strict cap, set with `master config hostHeavyJobs=N until=TIME` when
 * another project on the host asks every Mainworks install to back off. Until it expires the limit is
 * at most N for every install, the gate/deploy reservation counts inside it, a session's selected test
 * runs and host worker verification and checks take a slot too (GY-3447 exempts them otherwise), and
 * no new job starts while the CPU reads 85C or more. Running jobs are never stopped, and a job's own
 * nested work (a trial's serve and test containers) runs on its slot. Past `until` it is ignored.
 * It sits in the drain folder, which the master session may write.
 */
export interface StrictCap { limit: number; until: string; requestedBy: string; at: string }
export const strictCapFile = (directory: string) => join(heavyDrainDirectory(directory), 'strict-cap.json');
export function readStrictCap(directory: string, now = Date.now()): StrictCap | null {
  try {
    const cap = JSON.parse(readFileSync(strictCapFile(directory), 'utf8'));
    return Number.isInteger(cap?.limit) && cap.limit >= 1 && Date.parse(cap.until) > now ? cap : null;
  } catch { return null; }
}
/** Set (limit) or lift (null) the strict cap; refuses a limit above the host's ordinary one or an expiry already past. */
export function setStrictCap(directory: string, set: { value: number; until: string } | null, requestedBy: string, now = new Date()): StrictCap | null {
  if (set === null) { rmSync(strictCapFile(directory), { force: true }); return null; }
  const ordinary = ordinaryLimit(directory);
  if (!Number.isInteger(set.value) || set.value < 1 || set.value > ordinary) throw new Error(`hostHeavyJobs only tightens the host's heavy-job limit: give a whole number from 1 to ${ordinary}`);
  if (!(Date.parse(set.until) > now.getTime())) throw new Error('hostHeavyJobs is temporary: give until=TIME, a future ISO time such as 2026-11-18T16:00:00Z');
  const cap: StrictCap = { limit: set.value, until: new Date(Date.parse(set.until)).toISOString(), requestedBy, at: now.toISOString() }, pending = `${strictCapFile(directory)}.${randomUUID()}`;
  mkdirSync(heavyDrainDirectory(directory), { recursive: true });
  writeFileSync(pending, JSON.stringify(cap));
  renameSync(pending, strictCapFile(directory));
  return cap;
}

export const heavyDrainLine = (drain: HeavyDrain) => `Heavy work is drained since ${drain.at} by ${drain.requestedBy}: ${drain.reason}. Running jobs finish and batch gates and deploys go on; new merge trials, declared checks, worker verification and session suites wait until mainworks master resume.`;

// flock locks the inherited open file description; this process retains its fd after
// the short-lived utility exits. The kernel releases it on death, across PID namespaces.
const identity = randomUUID();
async function lock(fd: number): Promise<boolean> {
  try {
    await runChild('flock', ['--exclusive', '--nonblock', '3'], { extraFds: [fd] });
    return true;
  } catch (error) {
    if (error instanceof ChildProcessError && error.status === 1 && !error.timedOut) return false;
    throw error;
  }
}
const readOwner = (path: string): SlotOwner | null => {
  let owner: SlotOwner;
  try { owner = JSON.parse(readFileSync(join(path, 'owner.json'), 'utf8')); } catch { return null; }
  try {
    const files = JSON.parse(readFileSync(join(path, 'files.json'), 'utf8'));
    if (Number.isInteger(files) && files >= 1) return { ...owner, files };
  } catch { /* an absent or interrupted declaration leaves the initial budget intact */ }
  return owner;
};

/** The slots held now, with their owners. */
export function heldSlots(directory: string): { slot: number; owner: SlotOwner | null }[] {
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { return []; }
  return names.map(name => /^slot-(\d+)$/.exec(name)).filter((match): match is RegExpExecArray => !!match)
    .map(match => ({ slot: Number(match[1]), owner: readOwner(join(directory, match[0])) })).sort((a, b) => a.slot - b.slot);
}

/**
 * Record on the holder's own slot how many suite files it runs at once (GY-1821): a run that starts
 * later takes only what the host's memory floor affords beyond what these runs declared. Best-effort —
 * a declaration that cannot be written leaves the previous declaration or initial budget intact.
 */
export function declareSlotFiles(held: HeldSlot, files: number, pid: number = process.pid): void {
  if (!(files >= 1)) return;
  try {
    const owner = readOwner(held.path);
    if (!owner || owner.identity !== identity || owner.pid !== pid) return;
    // Never replace or truncate the locked inode or its ownership evidence.
    const pending = join(held.path, 'files.json.next');
    writeFileSync(pending, JSON.stringify(Math.floor(files)));
    renameSync(pending, join(held.path, 'files.json'));
  } catch { /* the slot still holds the run; only the budget sharing is lost */ }
}

/** Reap dead reservations before budgeting, including trial declarations beyond the slot bound. */
export async function othersDeclaredFiles(directory: string, pid: number = process.pid): Promise<number> {
  for (const entry of heldSlots(directory)) await reclaimStale(join(directory, `slot-${entry.slot}`));
  return heldSlots(directory).reduce((sum, entry) => entry.owner && !(entry.owner.identity === identity && entry.owner.pid === pid)
    ? sum + Math.max(0, entry.owner.files ?? 0) : sum, 0);
}

/** Take the owner's kernel lock before removing its reservation; another reaper cannot take it. */
async function reclaimStale(path: string) {
  let fd: number;
  try { fd = openSync(join(path, 'owner.json'), 'r+'); }
  catch { return false; }
  try {
    if (!await lock(fd)) return false;
    const opened = fstatSync(fd), current = statSync(join(path, 'owner.json'), { throwIfNoEntry: false });
    if (!current || opened.ino !== current.ino || opened.dev !== current.dev) return false;
    let owner: SlotOwner | null;
    try { owner = JSON.parse(readFileSync(fd, 'utf8')); } catch { return false; }
    // Old PID-only records cannot safely be judged from another namespace. Keep
    // them: there is no kernel ownership evidence to distinguish live from stale.
    if (!owner?.locked) return false;
    const tomb = `${path}.stale-${randomUUID()}`;
    try { renameSync(path, tomb); } catch { return false; }
    rmSync(tomb, { recursive: true, force: true });
    return true;
  } finally { closeSync(fd); }
}

/** GY-3854: the slots held now without those whose process is gone. It only reads, so a session confined to reading the directory lists the same. */
export async function liveSlots(directory: string) {
  const live: ReturnType<typeof heldSlots> = [];
  for (const entry of heldSlots(directory)) {
    let fd: number | null = null;
    try { fd = openSync(join(directory, `slot-${entry.slot}`, 'owner.json'), 'r'); } catch { /* no owner to judge */ }
    try { if (fd === null || !entry.owner?.locked || !await lock(fd).catch(() => false)) live.push(entry); } finally { if (fd !== null) closeSync(fd); }
  }
  return live;
}

/** The heavy jobs the limit counts now: every live slot below the gate's and the declarations, dead owners' reclaimed first. */
async function running(directory: string) {
  for (const entry of heldSlots(directory)) await reclaimStale(join(directory, `slot-${entry.slot}`));
  // GY-3446: under a strict cap the gate/deploy reservation counts inside the limit.
  return heldSlots(directory).filter(entry => entry.slot < (readStrictCap(directory) ? declarationSlot : gateSlot));
}

/** GY-4026: a live exclusive holder (the reclaim) other than slot `mine`; a dead one is reclaimed. */
async function exclusiveHeld(directory: string, mine?: number) {
  for (const entry of heldSlots(directory)) if (entry.owner?.exclusive && entry.slot !== mine && !await reclaimStale(join(directory, `slot-${entry.slot}`))) return true;
  return false;
}

async function tryTake(directory: string, slots: number, owner: SlotOwner, firstSlot = 0): Promise<HeldSlot | null> {
  if (await exclusiveHeld(directory)) return null;
  const held = await takeFree(directory, slots, owner, firstSlot);
  // Two that took slots at once each see the other: the job steps back for the reclaim.
  if (held && !owner.exclusive && await exclusiveHeld(directory, held.slot)) { held.release(); return null; }
  return held;
}

/** GY-4254: one take at a time per directory in this process; concurrent shards racing for one number each spawned a lock to lose it. */
const takes = new Map<string, Promise<unknown>>();
function takeFree(directory: string, slots: number, owner: SlotOwner, firstSlot: number): Promise<HeldSlot | null> {
  const take = (takes.get(directory) ?? Promise.resolve()).then(() => takeFreeNow(directory, slots, owner, firstSlot));
  takes.set(directory, take.catch(() => {}));
  return take;
}
async function takeFreeNow(directory: string, slots: number, owner: SlotOwner, firstSlot: number): Promise<HeldSlot | null> {
  // The limit counts jobs, not slot numbers: a job admitted under a higher limit keeps running on its
  // number, and nothing new starts until fewer than the limit run.
  if (firstSlot < gateSlot && (await running(directory)).length >= slots) return null;
  // GY-4254: free numbers first; each lock is a process, so a stale slot is reclaimed only when none is free.
  for (const reclaim of [false, true]) for (let slot = firstSlot; slot < firstSlot + slots; slot++) {
    const path = join(directory, `slot-${slot}`);
    if (!reclaim && existsSync(path)) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      // The slot appears with its owner already in it (renamed into place), so a waiter always names who holds it.
      const taking = join(directory, `.taking-${slot}-${randomUUID()}`);
      mkdirSync(taking);
      const fd = openSync(join(taking, 'owner.json'), 'wx+');
      try {
        if (!await lock(fd)) throw new Error('new verification owner file is locked');
        writeFileSync(fd, JSON.stringify(owner));
        renameSync(taking, path);
        let released = false;
        // Renamed away before it is removed: removing in place empties the slot first, and a waiter's
        // rename onto that empty directory would take it while the remove then fails or deletes its owner.
        return { slot, path, release: () => {
          if (released) return;
          released = true;
          const freed = `${path}.freed-${owner.pid}-${Date.now()}`;
          try {
            // Only remove the slot if it still holds our locked owner inode: releaseSettledVerificationSlots
            // may have freed it early and another job may now own slot-N.
            const opened = fstatSync(fd), current = statSync(join(path, 'owner.json'), { throwIfNoEntry: false });
            if (current && opened.ino === current.ino && opened.dev === current.dev) {
              renameSync(path, freed);
              rmSync(freed, { recursive: true, force: true });
            }
          } catch { /* already removed */ } finally { closeSync(fd); }
        } };
      } catch (error) {
        closeSync(fd);
        rmSync(taking, { recursive: true, force: true });
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        if (!await reclaimStale(path)) break;
      }
    }
  }
  return null;
}

/** The loop's host readings with each one's slots in `budget` (GY-3528); a host outside it holds none. */
export const hostsWithSlots = <H extends { host: string; local?: boolean }>(hosts: readonly H[], budget: ReturnType<typeof heavyJobBudget>) =>
  hosts.map(host => { const slots = host.local ? budget.machines[0]!.slots : budget.machines.find(machine => !machine.local && machine.name === host.host)?.slots; return slots === undefined ? host : { ...host, slots }; });

/** GY-4176: slot numbers from here up to `hostSlot` are whole merge trials placed on build machines: each counts against its host's heavy-job slots, never this machine's. */
export const hostTrialSlot = 2000;
/** Slot numbers from here up are shards placed on hosts (GY-3528): each counts against its host's share, never this machine's. */
export const hostSlot = 3000;
/** GY-4176: the whole merge trials every install on this machine has placed on `host` now. */
export const trialsOnHost = (directory: string, host: string) => heldSlots(directory).filter(entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot && entry.owner?.host === host).length;
/**
 * GY-4176: ready, cool build machines with free cores and their heavy-job trial slots from the existing budget.
 * Unbounded/empty when a fixed `limit` file stands or before the loop has read the machines.
 */
export function readyTrialHosts(directory: string): { name: string; slots: number; freeSlots: number; freeCores: number }[] {
  if (limitFile(directory) !== null) return [];
  const machines = readMachines(directory);
  if (!machines) return [];
  return machines.slice(1).flatMap(machine => {
    if (machine.away || !machine.cores) return [];
    if (machine.celsius !== null && machine.celsius >= (machine.limit ?? trialHotCelsius)) return [];
    const slots = machineSlots(machine.cores);
    const busyShards = shardsOnHost(directory, machine.name);
    const freeCores = Math.max(0, machine.cores - (machine.busy ?? 0) - busyShards);
    if (slots <= 0 || freeCores <= 0) return [];
    const usedSlots = trialsOnHost(directory, machine.name) + Math.ceil(busyShards / 6);
    const freeSlots = Math.max(0, slots - usedSlots);
    return [{ name: machine.name, slots, freeSlots, freeCores }];
  });
}
/** GY-4176: the sum of heavy-job trial slots across ready, cool build machines. */
export const remoteTrialSlots = (directory: string) => readyTrialHosts(directory).reduce((sum, host) => sum + host.slots, 0);
/** GY-4176: total merge-trial slots across this machine and all ready, cool build machines. */
export const totalTrialBudget = (directory: string) => heavyJobLimit(directory) + remoteTrialSlots(directory);
/**
 * GY-4176: take one heavy-job slot on a ready, cool build machine with room (most free slots, then most free cores),
 * holding that machine's slot instead of this machine's; returns null when no build machine has room.
 */
export async function tryTakeHostTrialSlot(directory: string, label: string, project?: string): Promise<(HeldSlot & { host: string }) | null> {
  for (const entry of heldSlots(directory)) if (entry.slot >= hostTrialSlot) await reclaimStale(join(directory, `slot-${entry.slot}`));
  const candidates = readyTrialHosts(directory)
    .filter(host => host.freeSlots > 0)
    .sort((a, b) => b.freeSlots - a.freeSlots || b.freeCores - a.freeCores);
  for (const candidate of candidates) {
    const held = await tryTake(directory, hostSlot - hostTrialSlot, { identity, locked: true, pid: process.pid, label, host: candidate.name, ...(project ? { project } : {}), cwd: process.cwd(), at: new Date().toISOString() }, hostTrialSlot);
    if (!held) continue;
    if (trialsOnHost(directory, candidate.name) + Math.ceil(shardsOnHost(directory, candidate.name) / 6) <= candidate.slots) return { ...held, host: candidate.name };
    held.release();
  }
  return null;
}
/** The shards every install on this machine has placed on `host` now. */
export const shardsOnHost = (directory: string, host: string) => heldSlots(directory).filter(entry => entry.slot >= hostSlot && entry.owner?.host === host).length;
/**
 * GY-3706: the shards `host` accepts at once — while its last read busy cores plus the shards and
 * whole trials placed there stay under its cores less two. Unbounded with a `limit` file or before
 * the loop read the machines; none for a host away or never read.
 */
export function hostShardRoom(directory: string, host: string): number {
  if (limitFile(directory) !== null) return Infinity;
  const machines = readMachines(directory);
  if (!machines) return Infinity;
  const reading = machines.slice(1).find(machine => machine.name === host);
  if (!reading || reading.away || !reading.cores) return 0;
  const free = Math.max(0, Math.ceil(reading.cores - 2 - (reading.busy ?? 0) - trialsOnHost(directory, host) * 6));
  if (reading.share) {
    const borrowable = Math.max(0, reading.share.shardsTotal - reading.share.shardsOthers);
    return Math.min(reading.share.shardsTotal, Math.max(reading.share.shards, Math.min(borrowable, free)));
  }
  return free;
}
/**
 * GY-3528: a slot on `host`'s share for one shard placed there, or null when its share is spent. It
 * never waits: the trial places the shard elsewhere. Where hosts are unbounded (a `limit` file, or no
 * reading yet) it holds nothing.
 */
export async function takeHostSlot(directory: string, host: string, label: string, project?: string): Promise<HeldSlot | null> {
  const share = hostShardRoom(directory, host);
  if (share === Infinity) return { slot: -1, path: '', release: () => {} };
  // Dead holders are reclaimed only when they would refuse the shard: each lock check is a process.
  const over = async (bound: number) => {
    if (shardsOnHost(directory, host) <= bound) return false;
    for (const entry of heldSlots(directory)) if (entry.slot >= hostSlot) await reclaimStale(join(directory, `slot-${entry.slot}`));
    return shardsOnHost(directory, host) > bound;
  };
  if (await over(share - 1)) return null;
  const held = await tryTake(directory, 1000, { identity, locked: true, pid: process.pid, label, host, ...(project ? { project } : {}), cwd: process.cwd(), at: new Date().toISOString() }, hostSlot);
  if (held && await over(share)) { held.release(); return null; }
  return held;
}

const holderText = (entry: { slot: number; owner: SlotOwner | null }) => entry.owner ? `${entry.owner.label}${entry.owner.project ? ` (${entry.owner.project})` : ''}` : `slot-${entry.slot}`;
/** The line a waiting job prints: the shared capacity it waits for, and the jobs and projects that hold it. */
export function waitLine(options: Pick<AcquireOptions, 'directory' | 'slots' | 'label'>) {
  const holders = heldSlots(options.directory).filter(entry => entry.slot < declarationSlot)
    .map(entry => `${holderText(entry)}${entry.owner ? ` [pid ${entry.owner.pid}, ${entry.owner.cwd}]` : ''}`);
  return `mainworks: ${options.label} waits for a host heavy-job slot: every Mainworks project on this host shares ${options.slots ?? heavyJobLimit(options.directory)} at once`
    + `${holders.length ? `, held by ${holders.join('; ')}` : ''}. It starts when one frees (${join(options.directory, 'limit')} sets the limit).`;
}
/**
 * GY-4026: run `job` only while no heavy job holds a slot on this host, itself holding one that every
 * job starting meanwhile waits for. A slot held when it starts skips it: the holders are returned and
 * `job` does not run. A process that never joined the host budget runs it at once.
 */
export async function whileNoHeavyJob<T>(label: string, job: () => Promise<T>, directory = setting(slotsDirectoryVariable)): Promise<{ ran: T } | { heldBy: string[] }> {
  if (!directory) return { ran: await job() };
  mkdirSync(directory, { recursive: true });
  const others = async (mine?: number) => (await liveSlots(directory)).filter(entry => entry.slot !== mine).map(holderText);
  const before = await others();
  if (before.length) return { heldBy: before };
  const held = await tryTake(directory, 1, { identity, locked: true, exclusive: true, pid: process.pid, label, ...(setting(projectVariable) ? { project: setting(projectVariable) } : {}), cwd: process.cwd(), at: new Date().toISOString() });
  if (!held) return { heldBy: await others() };
  try {
    const after = await others(held.slot);
    return after.length ? { heldBy: after } : { ran: await job() };
  } finally { held.release(); }
}
/** GY-3396: a test merge's heavy job, by its item key (or the batch gate's), in the words the Work page shows. */
export const testMergeLabel = (key: string) => `test merge ${key}`;
/** The same wait as a test merge's step, which the control plane bounds at 100 characters. */
export const waitStep = (directory: string) =>
  `waiting for a host heavy-job slot, held by ${heldSlots(directory).filter(entry => entry.slot < declarationSlot).map(holderText).join(', ')}`.slice(0, 100);

/**
 * GY-3460: the host's queue of jobs waiting for an ordinary slot, shared by every install. Each waiter
 * holds a kernel-locked ticket in `queue/`, named so that the deploy path sorts first and then the
 * oldest request; each ticket holds its project. A freed slot goes to the oldest waiter whose project
 * holds none (GY-3487), else to the oldest: a job that arrives later never overtakes an older one of
 * the same standing, so one install's stream of new trials cannot starve another's. A ticket whose
 * owner died is unlocked and removed by the next waiter that reads it.
 */
const queueDirectory = (directory: string) => join(directory, 'queue');
async function enqueue(directory: string, options: AcquireOptions) {
  const name = `${options.reserved ? 0 : 1}-${String(Date.now()).padStart(15, '0')}-${randomUUID()}${options.drainable ? '-drainable' : ''}`;
  const pending = join(directory, `.ticket-${name}`), path = join(queueDirectory(directory), name);
  mkdirSync(queueDirectory(directory), { recursive: true });
  const fd = openSync(pending, 'wx');
  try {
    if (!await lock(fd)) throw new Error('new heavy-job ticket is locked');
    writeFileSync(fd, options.project ?? '');
    renameSync(pending, path);
  } catch (error) { closeSync(fd); rmSync(pending, { force: true }); throw error; }
  return { name, leave: () => { rmSync(path, { force: true }); closeSync(fd); } };
}
/** The live waiters in queue order, with their projects; a drained job does not hold up others while the drain stands. */
async function liveWaiters(directory: string, drained: boolean) {
  const waiters: { name: string; project: string }[] = [];
  for (const name of readdirSync(queueDirectory(directory)).sort()) {
    if (drained && name.endsWith('-drainable')) continue;
    const path = join(queueDirectory(directory), name);
    let fd: number;
    try { fd = openSync(path, 'r'); } catch { continue; }
    try { if (await lock(fd)) rmSync(path, { force: true }); else waiters.push({ name, project: readFileSync(fd, 'utf8') }); } finally { closeSync(fd); }
  }
  return waiters;
}
/** The projects queued now, oldest first, read without locking: only for the line a waiting job prints. */
function queuedProjects(directory: string) {
  return readdirSync(queueDirectory(directory)).sort().flatMap(name => { try { return [readFileSync(join(queueDirectory(directory), name), 'utf8')]; } catch { return []; } });
}
/**
 * GY-3487, GY-3803: who the `free` slots go to. Reserved deploy-path waiters (`0-...`, batch gate
 * and deploy build) always go ahead of ordinary jobs (`1-...`). Within the same tier, each slot
 * goes to the oldest waiter whose project holds none, else to the oldest waiter.
 */
function admitted(waiters: { name: string; project: string }[], holders: string[], free: number) {
  const holding = new Map<string, number>();
  for (const project of holders) holding.set(project, (holding.get(project) ?? 0) + 1);
  const queue = [...waiters], chosen: string[] = [];
  for (let slot = 0; slot < free && queue.length; slot++) {
    const reserved = queue.some(waiter => waiter.name.startsWith('0-'));
    const eligible = (waiter: { name: string }) => !reserved || waiter.name.startsWith('0-');
    const fair = queue.findIndex(waiter => eligible(waiter) && !holding.get(waiter.project));
    const index = fair >= 0 ? fair : Math.max(0, queue.findIndex(eligible));
    const [next] = queue.splice(index, 1);
    chosen.push(next.name);
    holding.set(next.project, (holding.get(next.project) ?? 0) + 1);
  }
  return chosen;
}

/** Take a slot, waiting as long as the budget is spent and behind every older waiter. */
export async function acquireVerificationSlot(options: AcquireOptions): Promise<HeldSlot> {
  const pollMs = options.pollMs ?? 1000;
  mkdirSync(options.directory, { recursive: true });
  // A declaration beyond the bound (a running trial's shard files) or a caller fixing its own numbers does not queue.
  const ticket = options.firstSlot === undefined ? await enqueue(options.directory, options) : null;
  const owner: SlotOwner = { identity, locked: true, ...(ticket ? { ticket: ticket.name } : {}), files: options.files, pid: process.pid, label: options.label, ...(options.project ? { project: options.project } : {}), cwd: process.cwd(), at: new Date().toISOString() };
  let told = false, drained = false, heated = false, blocked = false;
  const samples: [number, number][] = [];
  try {
    for (;;) {
      if (options.signal?.aborted) throw options.signal.reason;
      const drain = options.drainable ? readHeavyDrain(options.directory) : null;
      if (drain) {
        if (!drained) { drained = true; options.onWait?.(`mainworks: ${options.label} waits: ${heavyDrainLine(drain)}`); }
        await new Promise(done => setTimeout(done, pollMs));
        continue;
      }
      // GY-4176: a merge trial takes a free slot on a ready, cool build machine first, leaving this machine's slots untouched.
      // Reserved deploy-path jobs (batch gate, deploy build) keep their reserved local slot.
      if (options.preferHost && !options.reserved && options.firstSlot === undefined) {
        const remote = await tryTakeHostTrialSlot(options.directory, options.label, options.project);
        if (remote) return remote;
      }
      // GY-3446: under a strict cap no new job starts at the launch heat limit, and the reservation is not beside the limit.
      // GY-3532: it compares the 120 s mean of this wait's own samples, the latest until it holds 4.
      const strict = readStrictCap(options.directory), sample = strict ? await cpuCelsius(options.hwmon ?? setting('HWMON')) : null, at = Date.now();
      if (sample !== null) { while (samples.length && at - samples[0]![0] >= heatWindowMs) samples.shift(); samples.push([at, sample]); }
      const heat = sample === null ? null : heatReading(samples);
      if (heat && heat.celsius >= trialHotCelsius) {
        if (!heated) { heated = true; options.onWait?.(`mainworks: ${options.label} waits: the host's strict heavy-job cap (until ${strict!.until}) starts nothing while the CPU ${heat.mean === null ? 'reads' : 'averages'} ${heat.celsius}C, ${trialHotCelsius}C or more`); }
        await new Promise(done => setTimeout(done, pollMs));
        continue;
      }
      const reserved = options.reserved && !strict ? await tryTake(options.directory, 1, owner, gateSlot) : null;
      if (reserved) return reserved;
      const limit = options.slots ?? heavyJobLimit(options.directory);
      let holders = await running(options.directory), free = limit - holders.length;
      let waiters: { name: string; project: string }[] = [];
      if (free > 0 && ticket) {
        await options.onBeforeQueueRead?.();
        const live = await liveWaiters(options.directory, !!readHeavyDrain(options.directory));
        // Re-read holders after scanning queue/: a waiter that took a slot and removed its ticket during
        // liveWaiters would otherwise be absent from both holders and waiters (GY-4286).
        holders = await running(options.directory);
        free = limit - holders.length;
        // A holder that just renamed its slot into place may still hold its queue ticket until finally leaves (GY-3868).
        const holderTickets = new Set(holders.map(entry => entry.owner?.ticket).filter((name): name is string => !!name));
        waiters = live.filter(waiter => !holderTickets.has(waiter.name));
      }
      const project = options.project ?? '', holderProjects = holders.map(entry => entry.owner?.project ?? '');
      if (ticket && !options.reserved && !blocked && holderProjects.includes(project)) {
        const next = queuedProjects(options.directory).find(other => other !== project && !holderProjects.includes(other));
        if (next !== undefined) { blocked = true; options.onWait?.(`mainworks: ${options.label} waiting: ${next} holds none and is next`); }
      }
      if (free > 0 && (!ticket || admitted(waiters, holderProjects, free).includes(ticket.name))) {
        const held = await tryTake(options.directory, limit, owner, options.firstSlot);
        if (held) {
          // Jobs that passed the count together and took different numbers are too many: each steps back and tries again.
          if (options.firstSlot !== undefined || (await running(options.directory)).length <= limit) return held;
          held.release();
        }
      }
      // An admitted waiter ahead of us may still be running flock inside tryTake; wait until a slot is held so the line names who holds it (GY-3773).
      if (!told) {
        const line = waitLine(options);
        if (line.includes(', held by ')) { told = true; options.onWait?.(line); }
      }
      await new Promise(done => setTimeout(done, pollMs * (0.5 + Math.random())));
    }
  } finally { ticket?.leave(); }
}

const reportUnusable = (label: string, directory: string, error: unknown) =>
  process.stderr.write(`mainworks: ${label} runs outside the host heavy-job budget: ${directory} cannot be used (${error instanceof Error ? error.message : String(error)})\n`);

/**
 * Take a slot for `label` when this process runs in a Mainworks session and holds none yet, or
 * null. The returned slot is released on exit too. A lock directory that cannot be written (a
 * sandbox that does not grant it) is reported and the run goes ahead unbounded rather than failing.
 */
export async function sessionVerificationSlot(label: string, environment: NodeJS.ProcessEnv = process.env, log: (line: string) => void = line => process.stderr.write(`${line}\n`)): Promise<HeldSlot | null> {
  const directory = setting(slotsDirectoryVariable, environment);
  if (!directory || setting(heldVariable, environment)) return null;
  const poll = Number(setting('VERIFICATION_POLL_MS', environment));
  const pollMs = Number.isFinite(poll) && poll > 0 ? poll : undefined;
  let held: HeldSlot;
  try { held = await acquireVerificationSlot({ directory, label, project: setting(projectVariable, environment), onWait: log, drainable: true, ...(pollMs !== undefined ? { pollMs } : {}) }); }
  catch (error) { reportUnusable(label, directory, error); return null; }
  process.once('exit', held.release);
  return held;
}

/** What a detached child of a job that holds a slot carries: the lock directory (its declarations go there) and the mark that it takes no slot of its own. */
export const heldJobEnvironment = (): Record<string, string> =>
  setting(slotsDirectoryVariable) ? { [slotsDirectoryVariable]: setting(slotsDirectoryVariable)!, [heldVariable]: '1' } : {};

/**
 * Run one heavy job of this process (a trial, a host-run verification, a preview or deploy build)
 * inside the host budget: wait for a slot, run, and free it however the job ends. Its children
 * carry the slot (`heldVariable`), and a heavy job started inside it runs at once on the same
 * slot. A process that never joined the budget runs the job as it always did.
 */
export async function withHeavyJob<T>(label: string, job: () => Promise<T>, options: { onWait?: (line: string) => void; signal?: AbortSignal; until?: AbortSignal; reserved?: boolean; /** GY-3446: a job that takes a slot only under a strict cap. */ strictOnly?: boolean } = {}): Promise<T> {
  const directory = setting(slotsDirectoryVariable);
  if (!directory || setting(heldVariable) || inheritedVariables.getStore()?.[heldVariable] || options.strictOnly && !readStrictCap(directory)) return job();
  let held: HeldSlot;
  try { held = await acquireVerificationSlot({ directory, label, project: setting(projectVariable), onWait: options.onWait ?? (line => process.stderr.write(`${line}\n`)), signal: options.signal, drainable: !options.reserved, reserved: options.reserved }); }
  catch (error) { if (options.signal?.aborted) throw error; reportUnusable(label, directory, error); return job(); }
  // GY-3449: a cancelled job (`signal`), or one whose owner's run ended (`until`: a gate run that
  // verified, timed out, held or stopped for a restart), gives its slot back at once, even while a
  // step that cannot be cancelled — an image build, an adoption — is still settling.
  const ended = AbortSignal.any([options.signal, options.until].filter((signal): signal is AbortSignal => !!signal));
  if (ended.aborted) held.release(); else ended.addEventListener('abort', held.release, { once: true });
  try { return await inheritedVariables.run({ [heldVariable]: '1' }, job); } finally { ended.removeEventListener('abort', held.release); held.release(); }
}

/** GY-4176: take a heavy-job slot for a merge trial, preferring a ready build machine before falling back to this machine. */
export const acquireTrialSlot = (options: AcquireOptions): Promise<HeldSlot> =>
  acquireVerificationSlot({ ...options, preferHost: true });

const heldTrialHost = new AsyncLocalStorage<string | undefined>();

/**
 * GY-4176: run one merge trial inside the cluster heavy-job budget: take a free slot on a ready, cool
 * build machine first (passing its target into `job`), falling back to this machine's slot only when no
 * build machine has room.
 */
export async function withTrialHeavyJob<T>(label: string, job: (host?: string) => Promise<T>, options: Parameters<typeof withHeavyJob>[2] = {}): Promise<T> {
  const directory = setting(slotsDirectoryVariable);
  if (!directory || setting(heldVariable) || inheritedVariables.getStore()?.[heldVariable] || options.strictOnly && !readStrictCap(directory)) return job(heldTrialHost.getStore());
  let held: HeldSlot;
  try { held = await acquireTrialSlot({ directory, label, project: setting(projectVariable), onWait: options.onWait ?? (line => process.stderr.write(`${line}\n`)), signal: options.signal, drainable: !options.reserved, reserved: options.reserved }); }
  catch (error) { if (options.signal?.aborted) throw error; reportUnusable(label, directory, error); return job(undefined); }
  const ended = AbortSignal.any([options.signal, options.until].filter((signal): signal is AbortSignal => !!signal));
  if (ended.aborted) held.release(); else ended.addEventListener('abort', held.release, { once: true });
  try { return await inheritedVariables.run({ [heldVariable]: '1' }, () => heldTrialHost.run(held.host, () => job(held.host))); } finally { ended.removeEventListener('abort', held.release); held.release(); }
}

/**
 * GY-3526: one heavy job made of parts that run now and then, several at once — a worker check's
 * shards on this machine. One slot covers every part running: the first to start takes it, the
 * last to end gives it back, and while no part runs on this machine the job holds none.
 */
export function sharedHeavyJob(label: string, options: Parameters<typeof withHeavyJob>[2] = {}) {
  type Held = { release: () => void; inherited?: Record<string, string> };
  let parts = 0, slot: Promise<Held> | null = null;
  return async <T>(part: () => Promise<T>): Promise<T> => {
    parts++;
    try {
      // A part's children carry the slot's mark as a whole held job's do, so a suite inside takes no second slot.
      const { inherited } = await (slot ??= new Promise<Held>((taken, failed) => { withHeavyJob(label, () => new Promise<void>(release => taken({ release, inherited: inheritedVariables.getStore() })), options).catch(failed); }));
      return await (inherited ? inheritedVariables.run(inherited, part) : part());
    } finally {
      if (--parts === 0 && slot) { const held = slot; slot = null; (await held.catch(() => null))?.release(); }
    }
  };
}

/**
 * Whether a command is a heavy job: a package manager's whole `test` script, no files or arguments
 * selecting part of it (GY-3447: builds, type checks and selected tests run at once; any test script under a strict cap). A checkout that
 * carries Mainworks's own runner (tests/helpers/run-tests.ts) is left to it: the runner takes the slot.
 */
export function heavyCommand(command: string, args: string[], cwd = process.cwd(), strict = false) {
  if (command !== 'npm' && command !== 'pnpm') return false;
  const words = args.filter(word => !word.startsWith('-')), script = ['run', 'run-script'].includes(words[0]!) ? words.slice(1) : words;
  // GY-3446: under a strict cap every test script, selected files included, is a heavy job.
  if (strict ? !/^(t|test)(:|$)/.test(script[0] ?? '') : !['test', 't'].includes(script[0]!) || script.length > 1) return false;
  return !existsSync(join(cwd, 'tests/helpers/run-tests.ts'));
}

/** PATH without the wrapper directory, so the wrapper runs the real command. */
export const pathWithout = (path: string | undefined, directory: string) => (path ?? '').split(delimiter).filter(entry => entry && resolve(entry) !== resolve(directory)).join(delimiter);
export function onPathOf(name: string, path: string) {
  for (const directory of path.split(delimiter)) if (directory && existsSync(join(directory, name))) return join(directory, name);
  return null;
}

/**
 * The wrapper directory a session's PATH starts with: `npm` and `pnpm` scripts shipped
 * in this installation (bin/verification), each running bin/graphyard-verify.mjs with its command's name.
 * The lock directory is created at launch (sessionSlotsGrant) so a sandboxed runtime can be granted it.
 */
export const verificationBin = fileURLToPath(new URL('../../bin/verification', import.meta.url));

/** The heavy jobs holding slots now (this machine and whole trials on build machines), for master status: what runs, where, for which project, since when. */
export const slotHolders = (directory: string, held = heldSlots(directory)) => held.filter(entry => entry.slot < declarationSlot || (entry.slot >= hostTrialSlot && entry.slot < hostSlot))
  .map(entry => entry.owner
    ? { label: entry.owner.label, project: entry.owner.project ?? null, host: entry.owner.host ? machineName(entry.owner.host) : 'this machine', pid: entry.owner.pid, since: entry.owner.at }
    : { label: `slot-${entry.slot}`, project: null, host: 'this machine', pid: null, since: null });

/** GY-4176: one line per running merge trial naming where it runs (`test merge GY-N on host` or `on this machine`). */
export const trialPlacementLines = (directory: string, held = heldSlots(directory)) =>
  slotHolders(directory, held).filter(holder => holder.label.startsWith('test merge ')).map(holder => `${holder.label} on ${holder.host}`);

/** The variables a session's tab carries: the host's lock directory, its project, and PATH with the wrappers first. */
export function verificationEnvironment(project: string, environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { [slotsDirectoryVariable]: setting(slotsDirectoryVariable, environment) ?? hostHeavyJobsDirectory(environment), [projectVariable]: project,
    PATH: [verificationBin, pathWithout(environment.PATH, verificationBin)].filter(Boolean).join(delimiter) };
}

/**
 * A session's tab environment: the harness's variables with the launch's own laid over them, except
 * that a launch which sets its own PATH keeps the wrappers first on it, so an account environment
 * never takes a session's whole suite out of the bound.
 */
export function withVerificationPath(harness: Record<string, string>, launch: Record<string, string>): Record<string, string> {
  const merged = { ...harness, ...launch };
  if (setting(slotsDirectoryVariable, harness) && launch.PATH !== undefined) merged.PATH = [verificationBin, pathWithout(launch.PATH, verificationBin)].filter(Boolean).join(delimiter);
  return merged;
}

/**
 * The wrapper's plan for one command: the real executable (PATH without the wrappers), the PATH its
 * child runs with, and whether it is a heavy job that takes a slot. bin/graphyard-verify.mjs
 * spawns it; children go through src/child-runner.ts everywhere else.
 */
export function wrappedCommand(command: string, args: string[], environment: NodeJS.ProcessEnv = process.env) {
  const path = pathWithout(environment.PATH, verificationBin);
  const directory = setting(slotsDirectoryVariable, environment);
  return { real: onPathOf(command, path), path, heavy: heavyCommand(command, args, process.cwd(), !!directory && !!readStrictCap(directory)) };
}

/** The label a worker verification's heavy job holds its slot under. */
export const workerVerificationLabel = (key: string) => `worker verification ${key}`;
/**
 * GY-3528 (GY-3533): free every worker verification slot this process holds that `keep` no longer
 * names — its request finished or abandoned, or its worker lease gone, and no child of it running.
 * Its job's own release later finds the slot gone. Answers the keys freed.
 */
export function releaseSettledVerificationSlots(directory: string, keep: (key: string) => boolean): string[] {
  const freed: string[] = [];
  for (const entry of heldSlots(directory)) {
    const key = entry.owner?.identity === identity && entry.owner.pid === process.pid ? /^worker verification (\S+)$/.exec(entry.owner.label)?.[1] : undefined;
    if (!key || keep(key)) continue;
    const path = join(directory, `slot-${entry.slot}`), freedPath = `${path}.freed-${process.pid}-${Date.now()}`;
    try { renameSync(path, freedPath); rmSync(freedPath, { recursive: true, force: true }); freed.push(key); } catch { /* already freed */ }
  }
  return freed;
}
