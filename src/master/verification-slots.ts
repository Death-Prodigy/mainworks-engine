// Concern: host verification slots — the per-host bound on concurrent full suites and type checks, and the PATH wrapper sessions run them through.
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, fstatSync, openSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { ChildProcessError, inheritedVariables, runChild } from '../child-runner.js';
import { dataDirectory } from '../install/worktree-root.js';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableParallelism } from 'node:os';
import { cpuCelsius, heatReading, heatWindowMs, trialHotCelsius } from '../merge-writer/trial-load.js';
import { budgetLine, machineName, mergeFactories } from '../model/machine-load.js';
import { setting } from '../setting.js';
import { busiestLocalJobs, forgetLocalJobs, localJobsText, type LocalJob } from './local-jobs.js';
import { flockCommand } from '../flock.js';

/**
 * Shared per-host heavy-job budget (GY-612, GY-3290): `limit` ordinary slots (or scaled share, GY-3528)
 * plus `gateSlot` (GY-3450), atomic `slot-N` dirs with flock-locked `owner.json` and fair `queue/` (GY-3460).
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
  try { const limit = Number(readFileSync(join(directory, 'limit'), 'utf8').trim()); return Number.isInteger(limit) && limit >= 1 ? limit : null; } catch { return null; }
}
const ordinaryLimit = (directory: string) => limitFile(directory) ?? heavyJobBudget(directory).machines[0]!.slots;

const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; } };
function writeJsonAtomic<T>(file: string, value: T, ensureDir = true): T {
  const pending = `${file}.${randomUUID()}`;
  if (ensureDir) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(pending, JSON.stringify(value));
  renameSync(pending, file);
  return value;
}

/** GY-3528: the machines the loop read last — this machine first, then every added compute host — written beside the slots each cycle. */
export interface Machine { name: string; local?: boolean; away: boolean; cores: number | null; busy: number | null; celsius: number | null; limit?: number | null; sensor?: string; share?: { shards: number; shardsTotal: number; shardsOthers: number } | null; factories?: string[] }
type ReadyMachine = Machine & { cores: number };
const isReadyMachine = (machine: Machine): machine is ReadyMachine => !machine.away && !!machine.cores;
const readyHosts = (machines: readonly Machine[]) => machines.slice(1).filter(isReadyMachine);
const scaledMachines = (directory: string) => limitFile(directory) === null ? readMachines(directory) : null;

export const machinesFile = (directory: string) => join(directory, 'machines.json');
export function writeMachines(directory: string, machines: readonly Machine[], now = new Date(), proc = '/proc') {
  writeJsonAtomic(machinesFile(directory), machines.map(({ name, local, away, cores, busy, celsius, limit, sensor, share, factories }) => ({
    name, ...(local ? { local } : {}), away, cores, busy, celsius,
    ...(limit != null ? { limit } : {}), ...(sensor ? { sensor } : {}), ...(share ? { share } : {}), ...(factories?.length ? { factories: mergeFactories(factories) } : {}),
  })));
  // GY-3706 / GY-3722: track when this machine is above its cores in load while a ready host has more than half its cores free.
  const local = machines[0], idle = readyHosts(machines).find(host => host.busy !== null && host.cores - host.busy > host.cores / 2);
  const since = local?.cores && local.busy !== null && local.busy > local.cores && idle ? readImbalance(directory)?.since ?? now.toISOString() : null;
  if (since) writeFileSync(imbalanceFile(directory), JSON.stringify({ since, jobs: busiestLocalJobs(proc, now.getTime()) }));
  else { rmSync(imbalanceFile(directory), { force: true }); forgetLocalJobs(proc); }
}
const imbalanceFile = (directory: string) => join(directory, 'imbalance.json');
const readImbalance = (directory: string) => readJson<{ since: string; jobs?: LocalJob[] }>(imbalanceFile(directory));
/** GY-3706: one line once this machine has been above its cores in load for 5 minutes while a ready host had more than half its cores free. */
export function imbalanceLine(directory: string, now = Date.now()): string | null {
  const imbalance = readImbalance(directory), since = Date.parse(imbalance?.since ?? ''), machines = readMachines(directory);
  if (!(now - since >= 5 * 60_000) || !machines) return null;
  const local = machines[0]!, idle = readyHosts(machines).filter(host => host.busy !== null).sort((a, b) => (b.cores - b.busy!) - (a.cores - a.busy!))[0];
  if (!idle) return null;
  return `This machine is at load ${Math.round(local.busy!)} on ${local.cores} cores while ${machineName(idle.name)} has ${Math.round(idle.cores - idle.busy!)} of ${idle.cores} cores free, for ${Math.floor((now - since) / 60_000)} minutes.${imbalance?.jobs?.length ? ` Busiest here: ${localJobsText(imbalance.jobs)}.` : ''}`;
}
export function readMachines(directory: string): Machine[] | null {
  const machines = readJson<unknown>(machinesFile(directory));
  if (!Array.isArray(machines) || !machines[0]?.local) return null;
  const byMachine = new Map<string, Machine>();
  for (const entry of machines as Machine[]) {
    const key = entry.local ? '__local__' : machineName(entry.name), prev = byMachine.get(key);
    const factories = mergeFactories(prev?.factories, entry.factories);
    byMachine.set(key, { ...(prev && !(prev.away && !entry.away) ? prev : entry), ...(factories.length ? { factories } : {}) });
  }
  return [...byMachine.values()];
}
/** A machine's heavy-job share: one job per six cores. */
export const machineSlots = (cores: number) => Math.floor(cores / 6);
/** GY-3528: the heavy-job budget — this machine's share and each ready host's, at least two in all (or the fixed `limit` file alone). */
export function heavyJobBudget(directory: string): { slots: number; machines: { name: string; local?: true; slots: number }[]; hostsBounded: boolean } {
  const fixed = limitFile(directory), machines = fixed === null ? readMachines(directory) : null;
  return machines ? scaledBudget(machines) : { slots: fixed ?? defaultHeavyJobs, machines: [{ name: 'this machine', local: true, slots: fixed ?? defaultHeavyJobs }], hostsBounded: false };
}
function scaledBudget(machines: readonly Machine[]) {
  const hosts = readyHosts(machines).map(host => ({ name: host.name, slots: machineSlots(host.cores) }));
  const shared = hosts.reduce((sum, host) => sum + host.slots, 0), local = machineSlots(machines[0]!.cores ?? availableParallelism());
  // A trial holds a slot here while its shards run elsewhere, so this machine keeps at least one.
  const own = Math.max(1, local, defaultHeavyJobs - shared);
  return { slots: own + shared, machines: [{ name: 'this machine', local: true as const, slots: own }, ...hosts], hostsBounded: true };
}
/** GY-3701: while a `limit` file fixes the budget and a compute host is ready, the fixed and machine-scaled budgets. */
export function fixedHeavyJobLimit(directory: string): { fixed: number; scaled: number; file: string } | null {
  const fixed = limitFile(directory), machines = fixed === null ? null : readMachines(directory);
  return machines && readyHosts(machines).length ? { fixed: fixed!, scaled: scaledBudget(machines).slots, file: join(directory, 'limit') } : null;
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
/** GY-3450: the deploy path's reserved slot, beside the limit. */
export const gateSlot = declarationSlot - 1;
/** The memory one running suite file is planned at (GY-1821). */
export const bytesPerSuiteFile = 3 * 2 ** 28;

/** This process (the loop, the deploy watch) joins the host budget as `project`: everything heavy it runs from here on takes a slot. */
export function joinHostHeavyBudget(project: string, environment: NodeJS.ProcessEnv = process.env) {
  environment[slotsDirectoryVariable] ??= hostHeavyJobsDirectory(environment);
  environment[projectVariable] = project;
}

export interface SlotOwner { identity?: string; locked?: true; /** GY-4026: the image and build-cache reclaim — no other job takes a slot while it holds one. */ exclusive?: true; ticket?: string; pid: number; label: string; project?: string; /** GY-3528: the host a placed shard runs on. */ host?: string; cwd: string; at: string; /** The in-flight suite files the holder declared (`declareSlotFiles`, GY-1821). */ files?: number }
export interface HeldSlot { slot: number; path: string; host?: string; release: () => void }
export interface AcquireOptions {
  directory: string; label: string; project?: string;
  /** Fixed limit; absent, the host's `limit` file is read at every attempt. */
  slots?: number;
  onWait?: (line: string) => void;
  signal?: AbortSignal;
  pollMs?: number; firstSlot?: number; files?: number;
  /** Wait while drained (`master drain`, GY-3304); deploy path (`reserved`, GY-3450) takes gateSlot first. */
  drainable?: boolean; reserved?: boolean;
  /** Sensors for strict-cap heat wait (GY-3446); `preferHost` tries build machines first (GY-4176). */
  hwmon?: string; preferHost?: boolean;
  /** Test seam before reading the live queue (GY-4286). */
  onBeforeQueueRead?: () => Promise<void> | void;
}

/** GY-3304 / GY-3445: host heavy-work drain file in `drain/` (writable by master; read by sessions). Deploy path is never drained. */
export interface HeavyDrain { reason: string; requestedBy: string; at: string }
export const heavyDrainDirectory = (directory: string) => join(directory, 'drain');
export const heavyDrainFile = (directory: string) => join(heavyDrainDirectory(directory), 'drain.json');
export function readHeavyDrain(directory: string): HeavyDrain | null {
  const drain = readJson<HeavyDrain>(heavyDrainFile(directory));
  return typeof drain?.reason === 'string' ? drain : null;
}
export const requestHeavyDrain = (directory: string, reason: string, requestedBy: string, now = new Date()): HeavyDrain =>
  writeJsonAtomic(heavyDrainFile(directory), { reason: reason.slice(0, 500), requestedBy, at: now.toISOString() });
/** Remove the drain; answers the one it lifted, or null when none stood. */
export function resumeHeavyDrain(directory: string): HeavyDrain | null {
  const drain = readHeavyDrain(directory);
  rmSync(heavyDrainFile(directory), { force: true });
  return drain;
}
/** GY-3446: temporary host-wide strict cap in `drain/strict-cap.json`; ignored once `until` passes. */
export interface StrictCap { limit: number; until: string; requestedBy: string; at: string }
export const strictCapFile = (directory: string) => join(heavyDrainDirectory(directory), 'strict-cap.json');
export function readStrictCap(directory: string, now = Date.now()): StrictCap | null {
  const cap = readJson<StrictCap>(strictCapFile(directory));
  return cap && Number.isInteger(cap.limit) && cap.limit >= 1 && Date.parse(cap.until) > now ? cap : null;
}
/** Set (limit) or lift (null) the strict cap; refuses a limit above the host's ordinary one or an expiry already past. */
export function setStrictCap(directory: string, set: { value: number; until: string } | null, requestedBy: string, now = new Date()): StrictCap | null {
  if (set === null) { rmSync(strictCapFile(directory), { force: true }); return null; }
  const ordinary = ordinaryLimit(directory);
  if (!Number.isInteger(set.value) || set.value < 1 || set.value > ordinary) throw new Error(`hostHeavyJobs only tightens the host's heavy-job limit: give a whole number from 1 to ${ordinary}`);
  if (!(Date.parse(set.until) > now.getTime())) throw new Error('hostHeavyJobs is temporary: give until=TIME, a future ISO time such as 2026-11-18T16:00:00Z');
  return writeJsonAtomic(strictCapFile(directory), { limit: set.value, until: new Date(Date.parse(set.until)).toISOString(), requestedBy, at: now.toISOString() });
}

export const heavyDrainLine = (drain: HeavyDrain) => `Heavy work is drained since ${drain.at} by ${drain.requestedBy}: ${drain.reason}. Running jobs finish and batch gates and deploys go on; new merge trials, declared checks, worker verification and session suites wait until mainworks master resume.`;

// flock locks the inherited open file description; this process retains its fd after
// the short-lived utility exits. The kernel releases it on death, across PID namespaces.
const identity = randomUUID();
const slotPath = (directory: string, slot: number) => join(directory, `slot-${slot}`);
const makeOwner = (label: string, { project, ...extra }: Partial<SlotOwner> = {}): SlotOwner => ({
  identity, locked: true, pid: process.pid, label, cwd: process.cwd(), at: new Date().toISOString(), ...extra, ...(project ? { project } : {}),
});
const isOwnOwner = (owner: SlotOwner | null | undefined, pid = process.pid) => owner?.identity === identity && owner.pid === pid;
async function lock(fd: number): Promise<boolean> {
  try { await runChild(...flockCommand(null), { extraFds: [fd] }); return true; }
  catch (error) { if (error instanceof ChildProcessError && error.status === 1 && !error.timedOut) return false; throw error; }
}
async function withFileLock<T>(file: string, flags: string, body: (fd: number, locked: boolean) => T, swallowLockError = false): Promise<T | null> {
  let fd: number;
  try { fd = openSync(file, flags); } catch { return null; }
  try { return body(fd, swallowLockError ? await lock(fd).catch(() => false) : await lock(fd)); } finally { closeSync(fd); }
}
async function placeLocked(pending: string, file: string, dest: string, content: string, label: string): Promise<number> {
  const fd = openSync(file, 'wx+');
  try {
    if (!await lock(fd)) throw new Error(`new ${label} is locked`);
    writeFileSync(fd, content);
    renameSync(pending, dest);
    return fd;
  } catch (error) { closeSync(fd); rmSync(pending, { recursive: true, force: true }); throw error; }
}
const sameOwnerInode = (fd: number, path: string) => {
  const opened = fstatSync(fd), current = statSync(join(path, 'owner.json'), { throwIfNoEntry: false });
  return !!current && opened.ino === current.ino && opened.dev === current.dev;
};
const detachSlot = (path: string, tag: string) => { const tomb = `${path}.${tag}`; renameSync(path, tomb); rmSync(tomb, { recursive: true, force: true }); };
const readOwner = (path: string): SlotOwner | null => {
  const owner = readJson<SlotOwner>(join(path, 'owner.json'));
  if (!owner) return null;
  const files = readJson<unknown>(join(path, 'files.json'));
  return Number.isInteger(files) && (files as number) >= 1 ? { ...owner, files: files as number } : owner;
};

type HeldEntry = { slot: number; owner: SlotOwner | null };
/** The slots held now, with their owners. */
export function heldSlots(directory: string): HeldEntry[] {
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { return []; }
  return names.flatMap(name => { const match = /^slot-(\d+)$/.exec(name); return match ? [{ slot: Number(match[1]), owner: readOwner(join(directory, name)) }] : []; }).sort((a, b) => a.slot - b.slot);
}
const localSlots = (directory: string) => heldSlots(directory).filter(entry => entry.slot < declarationSlot);

/** Record on the holder's own slot how many suite files it runs at once (GY-1821); best-effort. */
export function declareSlotFiles(held: HeldSlot, files: number, pid: number = process.pid): void {
  if (!(files >= 1)) return;
  try {
    if (!isOwnOwner(readOwner(held.path), pid)) return;
    // Never replace or truncate the locked inode or its ownership evidence.
    writeJsonAtomic(join(held.path, 'files.json'), Math.floor(files), false);
  } catch { /* the slot still holds the run; only the budget sharing is lost */ }
}

/** Take the owner's kernel lock before removing its reservation; another reaper cannot take it. */
const reclaimStale = async (path: string) => Boolean(await withFileLock(join(path, 'owner.json'), 'r+', (fd, locked) => {
  if (!locked || !sameOwnerInode(fd, path)) return false;
  try {
    // Old PID-only records lack kernel ownership evidence to judge across namespaces.
    if (!(JSON.parse(readFileSync(fd, 'utf8')) as SlotOwner | null)?.locked) return false;
    detachSlot(path, `stale-${randomUUID()}`);
    return true;
  } catch { return false; }
}));

/** Reclaim dead slots matching `match` and return the current held slots. */
async function reclaimStaleSlots(directory: string, match: (entry: HeldEntry) => boolean = () => true): Promise<HeldEntry[]> {
  for (const entry of heldSlots(directory)) if (match(entry)) await reclaimStale(slotPath(directory, entry.slot));
  return heldSlots(directory);
}

/** Reap dead reservations before budgeting, including trial declarations beyond the slot bound. */
export const othersDeclaredFiles = async (directory: string, pid: number = process.pid): Promise<number> =>
  (await reclaimStaleSlots(directory)).reduce((sum, entry) => entry.owner && !isOwnOwner(entry.owner, pid) ? sum + Math.max(0, entry.owner.files ?? 0) : sum, 0);

/** GY-3854: the slots held now without those whose process is gone. Read-only, so confined sessions see the same. */
export async function liveSlots(directory: string) {
  const live: HeldEntry[] = [];
  for (const entry of heldSlots(directory)) {
    if (!entry.owner?.locked || await withFileLock(join(slotPath(directory, entry.slot), 'owner.json'), 'r', (_, locked) => !locked, true) !== false) live.push(entry);
  }
  return live;
}

/** The heavy jobs the limit counts now: every live slot below the gate's and the declarations, dead owners' reclaimed first. */
const running = async (directory: string) => {
  const bound = readStrictCap(directory) ? declarationSlot : gateSlot;
  return (await reclaimStaleSlots(directory)).filter(entry => entry.slot < bound);
};

/** GY-4026: a live exclusive holder (the reclaim) other than slot `mine`; a dead one is reclaimed. */
async function exclusiveHeld(directory: string, mine?: number) {
  for (const entry of heldSlots(directory)) if (entry.owner?.exclusive && entry.slot !== mine && !await reclaimStale(slotPath(directory, entry.slot))) return true;
  return false;
}

async function tryTake(directory: string, slots: number, owner: SlotOwner, firstSlot = 0, keep?: () => boolean | Promise<boolean>): Promise<HeldSlot | null> {
  if (await exclusiveHeld(directory)) return null;
  const held = await takeFree(directory, slots, owner, firstSlot);
  // Step back if an exclusive reclaim took a slot alongside us or if our post-take bound check fails.
  if (held && ((!owner.exclusive && await exclusiveHeld(directory, held.slot)) || (keep && !await keep()))) { held.release(); return null; }
  return held;
}

/** GY-4254: one take at a time per directory in this process; concurrent shards racing for one number each spawned a lock to lose it. */
const takes = new Map<string, Promise<unknown>>();
function takeFree(directory: string, slots: number, owner: SlotOwner, firstSlot: number): Promise<HeldSlot | null> {
  const take = (takes.get(directory) ?? Promise.resolve()).then(async (): Promise<HeldSlot | null> => {
    if (firstSlot < gateSlot && (await running(directory)).length >= slots) return null;
    for (const reclaim of [false, true]) for (let slot = firstSlot; slot < firstSlot + slots; slot++) {
      const path = slotPath(directory, slot);
      if (!reclaim && existsSync(path)) continue;
      for (let attempt = 0; attempt < 2; attempt++) {
        const taking = join(directory, `.taking-${slot}-${randomUUID()}`);
        mkdirSync(taking);
        try {
          const fd = await placeLocked(taking, join(taking, 'owner.json'), path, JSON.stringify(owner), 'verification owner file');
          let released = false;
          return { slot, path, release: () => {
            if (released) return;
            released = true;
            try { if (sameOwnerInode(fd, path)) detachSlot(path, `freed-${owner.pid}-${Date.now()}`); } catch { /* already removed */ } finally { closeSync(fd); }
          } };
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          if (!await reclaimStale(path)) break;
        }
      }
    }
    return null;
  });
  takes.set(directory, take.catch(() => {}));
  return take;
}

/** The loop's host readings with each one's slots in `budget` (GY-3528); a host outside it holds none. */
export const hostsWithSlots = <H extends { host: string; local?: boolean }>(hosts: readonly H[], budget: ReturnType<typeof heavyJobBudget>) =>
  hosts.map(host => { const slots = host.local ? budget.machines[0]!.slots : budget.machines.find(machine => !machine.local && machine.name === host.host)?.slots; return slots === undefined ? host : { ...host, slots }; });

/** GY-4176: slot numbers from here up to `hostSlot` are whole merge trials placed on build machines. */
export const hostTrialSlot = 2000;
/** Slot numbers from here up are shards placed on hosts (GY-3528): each counts against its host's share, never this machine's. */
export const hostSlot = 3000;
const countHostSlots = (directory: string, host: string, min: number, max = Infinity) =>
  heldSlots(directory).filter(entry => entry.slot >= min && entry.slot < max && entry.owner?.host === host).length;
/** GY-4176: the whole merge trials every install on this machine has placed on `host` now. */
export const trialsOnHost = (directory: string, host: string) => countHostSlots(directory, host, hostTrialSlot, hostSlot);
/** The shards every install on this machine has placed on `host` now. */
export const shardsOnHost = (directory: string, host: string) => countHostSlots(directory, host, hostSlot);

/**
 * GY-4176 / GY-4536: ready, cool build machines with free cores and their heavy-job trial slots.
 * Only whole trials spend a host's trial slots; shards yield to whole trials (hostShardRoom).
 */
export function readyTrialHosts(directory: string): { name: string; slots: number; freeSlots: number; freeCores: number }[] {
  const machines = scaledMachines(directory);
  if (!machines) return [];
  return readyHosts(machines).flatMap(machine => {
    if (machine.celsius !== null && machine.celsius >= (machine.limit ?? trialHotCelsius)) return [];
    const slots = machineSlots(machine.cores), freeCores = Math.max(0, machine.cores - (machine.busy ?? 0));
    if (slots <= 0 || freeCores <= 0) return [];
    return [{ name: machine.name, slots, freeSlots: Math.max(0, slots - trialsOnHost(directory, machine.name)), freeCores }];
  });
}
/** GY-4176: the sum of heavy-job trial slots across ready, cool build machines. */
export const remoteTrialSlots = (directory: string) => readyTrialHosts(directory).reduce((sum, host) => sum + host.slots, 0);
/** GY-4176: total merge-trial slots across this machine and all ready, cool build machines. */
export const totalTrialBudget = (directory: string) => heavyJobLimit(directory) + remoteTrialSlots(directory);
/** GY-4176: take one heavy-job slot on a ready, cool build machine with room (most free slots, then most free cores); returns null when none has room. */
export async function tryTakeHostTrialSlot(directory: string, label: string, project?: string): Promise<(HeldSlot & { host: string }) | null> {
  await reclaimStaleSlots(directory, entry => entry.slot >= hostTrialSlot);
  for (const candidate of readyTrialHosts(directory).filter(host => host.freeSlots > 0).sort((a, b) => b.freeSlots - a.freeSlots || b.freeCores - a.freeCores)) {
    const held = await tryTake(directory, hostSlot - hostTrialSlot, makeOwner(label, { host: candidate.name, project }), hostTrialSlot, () => trialsOnHost(directory, candidate.name) <= candidate.slots);
    if (held) return { ...held, host: candidate.name };
  }
  return null;
}
/** GY-3706: the shards `host` accepts at once — while busy cores plus placed shards and whole trials stay under cores less two. */
export function hostShardRoom(directory: string, host: string): number {
  const machines = scaledMachines(directory);
  if (!machines) return Infinity;
  const reading = readyHosts(machines).find(machine => machine.name === host);
  if (!reading || (reading.busy !== null && reading.busy > reading.cores)) return 0;
  const free = Math.max(0, Math.ceil(reading.cores - 2 - (reading.busy ?? 0) - trialsOnHost(directory, host) * 6));
  if (!reading.share) return free;
  const borrowable = Math.max(0, reading.share.shardsTotal - reading.share.shardsOthers);
  return Math.min(reading.share.shardsTotal, Math.max(reading.share.shards, Math.min(borrowable, free)));
}
/** GY-3528: a slot on `host`'s share for one shard placed there, or null when its share is spent (never waits). */
export async function takeHostSlot(directory: string, host: string, label: string, project?: string): Promise<HeldSlot | null> {
  const share = hostShardRoom(directory, host);
  if (share === Infinity) return { slot: -1, path: '', release: () => {} };
  // Dead holders are reclaimed only when they would refuse the shard: each lock check is a process.
  const within = async (bound: number) => {
    if (shardsOnHost(directory, host) <= bound) return true;
    await reclaimStaleSlots(directory, entry => entry.slot >= hostSlot);
    return shardsOnHost(directory, host) <= bound;
  };
  if (!await within(share - 1)) return null;
  return tryTake(directory, 1000, makeOwner(label, { host, project }), hostSlot, () => within(share));
}

const holderText = (entry: HeldEntry) => entry.owner ? `${entry.owner.label}${entry.owner.project ? ` (${entry.owner.project})` : ''}` : `slot-${entry.slot}`;
/** The line a waiting job prints: the shared capacity it waits for, and the jobs and projects that hold it. */
export function waitLine(options: Pick<AcquireOptions, 'directory' | 'slots' | 'label'>) {
  const holders = localSlots(options.directory).map(entry => `${holderText(entry)}${entry.owner ? ` [pid ${entry.owner.pid}, ${entry.owner.cwd}]` : ''}`);
  return `mainworks: ${options.label} waits for a host heavy-job slot: every Mainworks project on this host shares ${options.slots ?? heavyJobLimit(options.directory)} at once`
    + `${holders.length ? `, held by ${holders.join('; ')}` : ''}. It starts when one frees (${join(options.directory, 'limit')} sets the limit).`;
}
/** GY-4026: run `job` only while no heavy job holds a slot on this host, holding an exclusive slot meanwhile. */
export async function whileNoHeavyJob<T>(label: string, job: () => Promise<T>, directory = setting(slotsDirectoryVariable)): Promise<{ ran: T } | { heldBy: string[] }> {
  if (!directory) return { ran: await job() };
  mkdirSync(directory, { recursive: true });
  const others = async (mine?: number) => (await liveSlots(directory)).filter(entry => entry.slot !== mine).map(holderText);
  const before = await others();
  if (before.length) return { heldBy: before };
  const held = await tryTake(directory, 1, makeOwner(label, { exclusive: true, project: setting(projectVariable) }));
  if (!held) return { heldBy: await others() };
  try { const after = await others(held.slot); return after.length ? { heldBy: after } : { ran: await job() }; } finally { held.release(); }
}
/** GY-3396: a test merge's heavy job, by its item key (or the batch gate's), in the words the Work page shows. */
export const testMergeLabel = (key: string) => `test merge ${key}`;
/** The same wait as a test merge's step, which the control plane bounds at 100 characters. */
export const waitStep = (directory: string) => `waiting for a host heavy-job slot, held by ${localSlots(directory).map(holderText).join(', ')}`.slice(0, 100);

/** GY-3460 / GY-3487: shared FIFO/fair queue of kernel-locked tickets in `queue/` (deploy tier `0-`, ordinary `1-`). */
const queueDirectory = (directory: string) => join(directory, 'queue');
async function enqueue(directory: string, options: AcquireOptions) {
  const name = `${options.reserved ? 0 : 1}-${String(Date.now()).padStart(15, '0')}-${randomUUID()}${options.drainable ? '-drainable' : ''}`;
  const pending = join(directory, `.ticket-${name}`), path = join(queueDirectory(directory), name);
  mkdirSync(queueDirectory(directory), { recursive: true });
  const fd = await placeLocked(pending, pending, path, options.project ?? '', 'heavy-job ticket');
  return { name, leave: () => { rmSync(path, { force: true }); closeSync(fd); } };
}
/** The live waiters in queue order, with their projects; a drained job does not hold up others while the drain stands. */
async function liveWaiters(directory: string, drained: boolean) {
  const waiters: { name: string; project: string }[] = [];
  for (const name of readdirSync(queueDirectory(directory)).sort()) {
    if (drained && name.endsWith('-drainable')) continue;
    const path = join(queueDirectory(directory), name);
    await withFileLock(path, 'r', (fd, locked) => { if (locked) rmSync(path, { force: true }); else waiters.push({ name, project: readFileSync(fd, 'utf8') }); });
  }
  return waiters;
}
/** The projects queued now, oldest first, read without locking: only for the line a waiting job prints. */
const queuedProjects = (directory: string) =>
  readdirSync(queueDirectory(directory)).sort().flatMap(name => { try { return [readFileSync(join(queueDirectory(directory), name), 'utf8')]; } catch { return []; } });
/** GY-3487, GY-3803: reserved deploy-path waiters (`0-`) go first; within each tier, oldest waiter whose project holds none, else oldest. */
function admitted(waiters: { name: string; project: string }[], holders: string[], free: number) {
  const holding = new Map<string, number>();
  for (const project of holders) holding.set(project, (holding.get(project) ?? 0) + 1);
  const queue = [...waiters], chosen: string[] = [];
  for (let slot = 0; slot < free && queue.length; slot++) {
    const reserved = queue.some(waiter => waiter.name.startsWith('0-'));
    const eligible = (waiter: { name: string }) => !reserved || waiter.name.startsWith('0-');
    const fair = queue.findIndex(waiter => eligible(waiter) && !holding.get(waiter.project));
    const [next] = queue.splice(fair >= 0 ? fair : Math.max(0, queue.findIndex(eligible)), 1);
    chosen.push(next.name);
    holding.set(next.project, (holding.get(next.project) ?? 0) + 1);
  }
  return chosen;
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const envPollMs = (environment: NodeJS.ProcessEnv = process.env) => {
  const poll = Number(setting('VERIFICATION_POLL_MS', environment));
  return Number.isFinite(poll) && poll > 0 ? poll : undefined;
};

/** Take a slot, waiting as long as the budget is spent and behind every older waiter. */
export async function acquireVerificationSlot(options: AcquireOptions): Promise<HeldSlot> {
  const pollMs = options.pollMs ?? envPollMs() ?? 1000;
  mkdirSync(options.directory, { recursive: true });
  // A declaration beyond the bound (a running trial's shard files) or a caller fixing its own numbers does not queue.
  const ticket = options.firstSlot === undefined ? await enqueue(options.directory, options) : null;
  const owner = makeOwner(options.label, { ticket: ticket?.name, files: options.files, project: options.project });
  const waited = new Set<string>(), samples: [number, number][] = [];
  const notify = (key: string, line: string) => { if (!waited.has(key)) { waited.add(key); options.onWait?.(line); } };
  try {
    for (;;) {
      if (options.signal?.aborted) throw options.signal.reason;
      const drain = options.drainable ? readHeavyDrain(options.directory) : null;
      if (drain) { notify('drain', `mainworks: ${options.label} waits: ${heavyDrainLine(drain)}`); await sleep(pollMs); continue; }
      // GY-4176: a merge trial takes a free slot on a ready, cool build machine first; reserved deploy-path jobs keep their local slot.
      if (options.preferHost && !options.reserved && options.firstSlot === undefined) {
        const remote = await tryTakeHostTrialSlot(options.directory, options.label, options.project);
        if (remote) return remote;
      }
      // GY-3446 / GY-3532: under a strict cap no new job starts at the launch heat limit (120 s mean once 4 samples exist).
      const strict = readStrictCap(options.directory), sample = strict ? await cpuCelsius(options.hwmon ?? setting('HWMON')) : null, at = Date.now();
      if (sample !== null) { while (samples.length && at - samples[0]![0] >= heatWindowMs) samples.shift(); samples.push([at, sample]); }
      const heat = sample === null ? null : heatReading(samples);
      if (heat && heat.celsius >= trialHotCelsius) {
        notify('heat', `mainworks: ${options.label} waits: the host's strict heavy-job cap (until ${strict!.until}) starts nothing while the CPU ${heat.mean === null ? 'reads' : 'averages'} ${heat.celsius}C, ${trialHotCelsius}C or more`);
        await sleep(pollMs); continue;
      }
      const reserved = options.reserved && !strict ? await tryTake(options.directory, 1, owner, gateSlot) : null;
      if (reserved) return reserved;
      const limit = options.slots ?? heavyJobLimit(options.directory);
      let holders = await running(options.directory), free = limit - holders.length, waiters: { name: string; project: string }[] = [];
      if (free > 0 && ticket) {
        await options.onBeforeQueueRead?.();
        const live = await liveWaiters(options.directory, !!readHeavyDrain(options.directory));
        // Re-read holders after scanning queue/: a waiter that took a slot and removed its ticket during liveWaiters must be counted (GY-4286).
        holders = await running(options.directory);
        free = limit - holders.length;
        // A holder that just renamed its slot into place may still hold its queue ticket until finally leaves (GY-3868).
        const holderTickets = new Set(holders.map(entry => entry.owner?.ticket).filter((name): name is string => !!name));
        waiters = live.filter(waiter => !holderTickets.has(waiter.name));
      }
      const project = options.project ?? '', holderProjects = holders.map(entry => entry.owner?.project ?? '');
      if (ticket && !options.reserved && !waited.has('blocked') && holderProjects.includes(project)) {
        const next = queuedProjects(options.directory).find(other => other !== project && !holderProjects.includes(other));
        if (next !== undefined) notify('blocked', `mainworks: ${options.label} waiting: ${next} holds none and is next`);
      }
      if (free > 0 && (!ticket || admitted(waiters, holderProjects, free).includes(ticket.name))) {
        const held = await tryTake(options.directory, limit, owner, options.firstSlot, () => options.firstSlot !== undefined || running(options.directory).then(live => live.length <= limit));
        if (held) return held;
      }
      // An admitted waiter ahead of us may still be running flock inside tryTake; wait until a slot is held so the line names who holds it (GY-3773).
      if (!waited.has('told')) { const line = waitLine(options); if (line.includes(', held by ')) notify('told', line); }
      await sleep(pollMs * (0.5 + Math.random()));
    }
  } finally { ticket?.leave(); }
}

const writeWait = (line: string) => { process.stderr.write(`${line}\n`); };
async function tryAcquireSlot(options: AcquireOptions): Promise<HeldSlot | null> {
  try { return await acquireVerificationSlot({ ...options, onWait: options.onWait ?? writeWait }); }
  catch (error) {
    if (options.signal?.aborted) throw error;
    process.stderr.write(`mainworks: ${options.label} runs outside the host heavy-job budget: ${options.directory} cannot be used (${error instanceof Error ? error.message : String(error)})\n`);
    return null;
  }
}

/** Take a slot for `label` when this process runs in a Mainworks session and holds none yet, or null. Releases on exit. */
export async function sessionVerificationSlot(label: string, environment: NodeJS.ProcessEnv = process.env, log?: (line: string) => void): Promise<HeldSlot | null> {
  const directory = setting(slotsDirectoryVariable, environment);
  if (!directory || setting(heldVariable, environment)) return null;
  const held = await tryAcquireSlot({ directory, label, project: setting(projectVariable, environment), onWait: log, drainable: true, pollMs: envPollMs(environment) });
  if (held) process.once('exit', held.release);
  return held;
}

/** What a detached child of a job that holds a slot carries: the lock directory and the mark that it takes no slot of its own. */
export const heldJobEnvironment = (): Record<string, string> =>
  setting(slotsDirectoryVariable) ? { [slotsDirectoryVariable]: setting(slotsDirectoryVariable)!, [heldVariable]: '1' } : {};

type HeavyJobOptions = { onWait?: (line: string) => void; signal?: AbortSignal; until?: AbortSignal; reserved?: boolean; /** GY-3446: a job that takes a slot only under a strict cap. */ strictOnly?: boolean; directory?: string };
const heldTrialHost = new AsyncLocalStorage<string | undefined>();

async function runWithHeavySlot<T>(label: string, job: (host?: string) => Promise<T>, options: HeavyJobOptions, preferHost: boolean): Promise<T> {
  const directory = options.directory ?? setting(slotsDirectoryVariable);
  if (!directory || setting(heldVariable) || inheritedVariables.getStore()?.[heldVariable] || (options.strictOnly && !readStrictCap(directory))) {
    return job(preferHost ? heldTrialHost.getStore() : undefined);
  }
  const held = await tryAcquireSlot({ directory, label, project: setting(projectVariable), onWait: options.onWait, signal: options.signal, drainable: !options.reserved, reserved: options.reserved, preferHost });
  if (!held) return job(undefined);
  // GY-3449: a cancelled job (`signal`) or ended owner run (`until`) gives its slot back at once while settling.
  const ended = AbortSignal.any([options.signal, options.until].filter((signal): signal is AbortSignal => !!signal));
  if (ended.aborted) held.release(); else ended.addEventListener('abort', held.release, { once: true });
  try { return await inheritedVariables.run({ [heldVariable]: '1' }, () => preferHost ? heldTrialHost.run(held.host, () => job(held.host)) : job(undefined)); }
  finally { ended.removeEventListener('abort', held.release); held.release(); }
}

/** Run one heavy job inside the host budget: wait for a slot, run, and free it however the job ends. */
export const withHeavyJob = <T>(label: string, job: () => Promise<T>, options: HeavyJobOptions = {}): Promise<T> => runWithHeavySlot(label, () => job(), options, false);
/** GY-4176: take a heavy-job slot for a merge trial, preferring a ready build machine before falling back to this machine. */
export const acquireTrialSlot = (options: AcquireOptions): Promise<HeldSlot> => acquireVerificationSlot({ ...options, preferHost: true });
/** GY-4176: run one merge trial inside the cluster heavy-job budget, preferring a ready, cool build machine first. */
export const withTrialHeavyJob = <T>(label: string, job: (host?: string) => Promise<T>, options: HeavyJobOptions = {}): Promise<T> => runWithHeavySlot(label, job, options, true);

/** GY-3526: one heavy job made of intermittent parts; one slot covers every running part and is released when none run. */
export function sharedHeavyJob(label: string, options: HeavyJobOptions = {}) {
  type Held = { release: () => void; inherited?: Record<string, string> };
  let parts = 0, slot: Promise<Held> | null = null;
  return async <T>(part: () => Promise<T>): Promise<T> => {
    parts++;
    try {
      const { inherited } = await (slot ??= new Promise<Held>((taken, failed) => { withHeavyJob(label, () => new Promise<void>(release => taken({ release, inherited: inheritedVariables.getStore() })), options).catch(failed); }));
      return await (inherited ? inheritedVariables.run(inherited, part) : part());
    } finally {
      if (--parts === 0 && slot) { const held = slot; slot = null; (await held.catch(() => null))?.release(); }
    }
  };
}

/** Whether a command is a heavy job: a package manager's whole `test` script (or any test script under a strict cap, GY-3446). */
export function heavyCommand(command: string, args: string[], cwd = process.cwd(), strict = false) {
  if (command !== 'npm' && command !== 'pnpm') return false;
  const words = args.filter(word => !word.startsWith('-')), script = ['run', 'run-script'].includes(words[0]!) ? words.slice(1) : words;
  if (strict ? !/^(t|test)(:|$)/.test(script[0] ?? '') : !['test', 't'].includes(script[0]!) || script.length > 1) return false;
  return !existsSync(join(cwd, 'tests/helpers/run-tests.ts'));
}

/** PATH without the wrapper directory, so the wrapper runs the real command. */
export const pathWithout = (path: string | undefined, directory: string) => (path ?? '').split(delimiter).filter(entry => entry && resolve(entry) !== resolve(directory)).join(delimiter);
export const onPathOf = (name: string, path: string) =>
  path.split(delimiter).map(dir => dir && join(dir, name)).find(file => !!file && existsSync(file)) ?? null;

/** The wrapper directory a session's PATH starts with: `npm` and `pnpm` scripts running bin/graphyard-verify.mjs. */
export const verificationBin = fileURLToPath(new URL('../../bin/verification', import.meta.url));
const prependVerificationBin = (path: string | undefined) => [verificationBin, pathWithout(path, verificationBin)].filter(Boolean).join(delimiter);

/** The heavy jobs holding slots now (this machine and whole trials on build machines), for master status. */
export const slotHolders = (directory: string, held = heldSlots(directory)) => held.filter(entry => entry.slot < declarationSlot || (entry.slot >= hostTrialSlot && entry.slot < hostSlot))
  .map(entry => entry.owner
    ? { label: entry.owner.label, project: entry.owner.project ?? null, host: entry.owner.host ? machineName(entry.owner.host) : 'this machine', pid: entry.owner.pid, since: entry.owner.at }
    : { label: `slot-${entry.slot}`, project: null, host: 'this machine', pid: null, since: null });

/** GY-4176: one line per running merge trial naming where it runs (`test merge GY-N on host` or `on this machine`). */
export const trialPlacementLines = (directory: string, held = heldSlots(directory)) =>
  slotHolders(directory, held).filter(holder => holder.label.startsWith('test merge ')).map(holder => `${holder.label} on ${holder.host}`);

/** The variables a session's tab carries: the host's lock directory, its project, and PATH with the wrappers first. */
export const verificationEnvironment = (project: string, environment: NodeJS.ProcessEnv = process.env): Record<string, string> =>
  ({ [slotsDirectoryVariable]: heavyJobsDirectory(environment), [projectVariable]: project, PATH: prependVerificationBin(environment.PATH) });

/** A session's tab environment with launch overrides, keeping the wrappers first on PATH when launch sets PATH. */
export function withVerificationPath(harness: Record<string, string>, launch: Record<string, string>): Record<string, string> {
  const merged = { ...harness, ...launch };
  if (setting(slotsDirectoryVariable, harness) && launch.PATH !== undefined) merged.PATH = prependVerificationBin(launch.PATH);
  return merged;
}

/** The wrapper's plan for one command: real executable, unwrapped PATH, and whether it is a heavy job. */
export function wrappedCommand(command: string, args: string[], environment: NodeJS.ProcessEnv = process.env) {
  const path = pathWithout(environment.PATH, verificationBin), directory = setting(slotsDirectoryVariable, environment);
  return { real: onPathOf(command, path), path, heavy: heavyCommand(command, args, process.cwd(), !!directory && !!readStrictCap(directory)) };
}

/** The label a worker verification's heavy job holds its slot under. */
export const workerVerificationLabel = (key: string) => `worker verification ${key}`;
/** GY-3528 (GY-3533): free every worker verification slot this process holds that `keep` no longer names. */
export function releaseSettledVerificationSlots(directory: string, keep: (key: string) => boolean): string[] {
  const freed: string[] = [];
  for (const entry of heldSlots(directory)) {
    const key = isOwnOwner(entry.owner) ? /^worker verification (\S+)$/.exec(entry.owner!.label)?.[1] : undefined;
    if (!key || keep(key)) continue;
    try { detachSlot(slotPath(directory, entry.slot), `freed-${process.pid}-${Date.now()}`); freed.push(key); } catch { /* already freed */ }
  }
  return freed;
}
