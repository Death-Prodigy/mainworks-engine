// Concern: GY-3412 — a trial's test shards fanned out across hosts over SSH. The hosts are the one host
// list `mainworks host add` keeps (GY-3407); this machine is always one. Each trial reads every host
// once, places each shard on the host with the most real free CPU under its heat limit, and runs it
// there through graphyard-host-shim (src/host-shim.ts), whose fixed verbs are all this machine's key
// may run. A host that drops or turns away a shard has it re-queued on another host: capacity, never a fault.
import { imageLock, withHostLock } from '../host-lock.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { availableParallelism, homedir, hostname, tmpdir } from 'node:os';
import type { ChildRun } from '../child-runner.js';
import { shellQuote } from '../shell-quote.js';
import { allowedCpus } from '../reserved-cpus.js';
import { probeShimVerbs, supportsCheckImages, supportsHeatLimit, supportsNetworkedE2e, supportsRunShardNonce, supportsWarmImageV2 } from '../host-shim.js';
import { benchHost, hostAddCommand, hostBench, hostKnownHostsFile, hostLoginTarget, probeHost, readHosts, sshTarget, type HostReading as HostProbe, type HostShareProbe } from '../hosts.js';
import { generateTrialVerdictNonce, harnessModules, parseTrialVerdict, trialImage, trialVerdictMissingNonce } from './trial-container.js';
import { fileURLToPath } from 'node:url';
import { missingImageFault, trialContainerFault, trialHotCelsius } from './trial-load.js';
import { stateDirectory } from '../install/layout.js';
import { declaredServe, declaredServeFromText, type TrialE2eCase } from './e2e-trial.js';
import { loadCase, parseCase } from '../e2e/case.js';
import { localEnvironment } from '../app-environments.js';
import { featureMapCaseId } from '../app-feature-check.js';
import { machineName, mergeFactories, stripHostAdd } from '../model/machine-load.js';
import { isMissingSignersUpdateError } from '../model/loop-presence.js';

/** One host's reading: cores, cores busy (1-minute load), the share of CPU stolen, and its hottest CPU sensor against the heat limit. */
export interface HostReading { name: string; cores: number; busy: number; steal: number; celsius: number | null; limit: number; /** GY-4255: sensor name and label reported by the host probe. */ sensor?: string; /** GY-4255: explicit per-host heat limit override from hosts.json. */ hotCelsiusOverride?: number; away: boolean; reason?: string; /** GY-3645: its shim runs a check's Compose services. */ compose?: boolean; /** GY-4111: its probe says the confined runtime sandbox works there. */ sandbox?: boolean; /** GY-3804: the verbs this host's shim probe listed, so trials choose v1 or v2 calls per host. */ verbs?: readonly string[]; /** GY-4010: per-install share on the host when shares.json exists. */ share?: HostShareProbe | null }

/** The targets of the hosts `mainworks host add` recorded; none when it recorded none. */
export const shardHosts = async () => (await readHosts().catch(() => [])).map(host => host.target);

/** Real free CPU in cores: idle cores less the share the hypervisor steals. */
export const realFreeCores = (reading: HostReading) => Math.max(0, reading.cores - reading.busy - reading.steal * reading.cores);
/** A host takes shards while it answers and its hottest CPU sensor is under its limit. */
export const underHeatLimit = (reading: HostReading) => !reading.away && (reading.celsius === null || reading.celsius < reading.limit);
/** GY-3948: how long the coordinator waits before reading a hot host with free cores a second time. */
export const heatRereadDelayMs = 10_000;
/** GY-4198: how long a remote shard with no CPU use and no new output runs before it is dropped and its host benched. */
export const remoteShardSilenceMs = 3 * 60_000;
/** GY-4198: 1-minute load (busy cores) at or above which a host counts as using CPU, so a quiet shard is never dropped. */
export const remoteHostBusyThreshold = 0.25;
const formatSilenceDuration = (ms: number) => ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1_000).toFixed(1)}s`;

/**
 * GY-3948: when a remote host's first smoothed reading is at or over its heat limit and it has
 * free cores, read it once more after `delayMs` (10 s) before placing a check or shard elsewhere.
 * A host over the limit on both reads is skipped with its reason naming both values.
 */
export async function rereadHotHosts(
  readings: readonly HostReading[],
  read: (targets: readonly string[]) => Promise<HostReading[]>,
  options: { delayMs?: number; eligible?: (reading: HostReading) => boolean; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {},
): Promise<HostReading[]> {
  const eligible = options.eligible ?? (() => true);
  const hot = readings.filter(reading => !reading.away && reading.celsius !== null && reading.celsius >= reading.limit && realFreeCores(reading) > 0 && eligible(reading));
  if (!hot.length || options.signal?.aborted) return [...readings];
  const delayMs = options.delayMs ?? heatRereadDelayMs;
  if (options.sleep) await options.sleep(delayMs);
  else await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, delayMs);
    options.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  if (options.signal?.aborted) return [...readings];
  const second = new Map((await read(hot.map(entry => entry.name))).map(entry => [entry.name, entry]));
  return readings.map(first => {
    const reread = second.get(first.name);
    if (!reread) return first;
    if (!reread.away && reread.celsius !== null && reread.celsius >= reread.limit) {
      return { ...reread, reason: `too hot (${first.celsius}°C, then ${reread.celsius}°C; limit ${reread.limit}°C)${reread.sensor ? ` (${reread.sensor})` : ''}` };
    }
    return reread;
  });
}

/**
 * GY-3419, GY-3522, GY-3612: the words a test file names when it needs what a remote shard lacks —
 * the Docker socket, nested confinement/pinned benchmarks (bwrap, unshare, landlock, hard-math, and
 * delivery-pipeline: its case and script run a real nested merge trial, GY-3658), the
 * package registry (npm exec, or the npm cache a trial fixture installs through, npm_config_cache,
 * GY-3604; a shard has no network), /var/tmp (read-only there, GY-3609) or durable storage for a
 * managed worktree root (worktreeRoot or setupMaster, GY-4036: a shard container's writable temporary storage is
 * its tmpfs /tmp, HOME included, and Mainworks refuses a managed root on memory-backed storage).
 * Database tests start the shared warm Postgres cluster inside each remote shard container, and
 * browser tests use the Chromium shipped in the trial image. Servers, sockets and requests on
 * loopback work on a host, so their words do not keep a file local.
 */
export const localOnlyTestPattern = /docker|bwrap|unshare|landlock|hard-math|delivery-pipeline|npm exec|\/var\/tmp|npm_config_cache|worktreeRoot|setupMaster/i;
/** GY-4002: a test file that names local-only words only as text (approved prose, fixtures) says so with this line, and runs on a host. */
export const hostSafeMarker = '// mainworks: runs on a test machine; its local-only words are text, not use.';
/**
 * GY-4315: test files that deliberately generate CPU or database load (busy-loop workers,
 * parallel Playwright repeat runs, high-volume retention deletes, or continuous DB contention).
 * Each runs in its own shard and never overlaps with another load-marked file on the same machine.
 */
export const loadTestFiles: readonly string[] = [
  'tests/browser-specs-stable-under-load.test.ts',
  'tests/db-speed-tests-assert-plans.test.ts',
  'tests/events-retention-bounded.test.ts',
  'tests/image-lock-step-under-load.test.ts',
  'tests/locked-read-holds-under-db-load.test.ts',
  'tests/master-page-ux-pane-change-under-load.test.ts',
  'tests/master-page-ux-stable.test.ts',
  'tests/reconcile-contention.test.ts',
  'tests/session-fair-share-live.test.ts',
];
const loadTestFileSet = new Set(loadTestFiles);
/** Whether `file` is marked as a load-generating test file (GY-4315). */
export const isLoadTestFile = (file: string) => loadTestFileSet.has(file);
/** Whether a test file's text may run on a remote shard: it names none of the local-only words, or carries hostSafeMarker. */
export const remoteableTestFile = (text: string) => text.includes(hostSafeMarker) || !localOnlyTestPattern.test(text);
/**
 * GY-4099: whether a test file may run on a test machine, read with the tests/helpers modules it
 * imports: a helper may need what only this machine has (headless-workers calls setupMaster through
 * tests/helpers/headless-workers.ts). A file that cannot be read stays here.
 */
export async function testFileRemoteable(file: string, read: (file: string) => Promise<string>): Promise<boolean> {
  const text = await read(file).catch(() => null);
  if (text === null) return false;
  const helpers = [...text.matchAll(/from '\.\/(helpers\/[\w.-]+)\.js'/g)].map(match => `tests/${match[1]}.ts`);
  const sources = [text, ...await Promise.all(helpers.map(helper => read(helper).catch(() => '')))];
  return sources.every(remoteableTestFile);
}
/** GY-4099: whether every test file a case names may run on a test machine (testFileRemoteable); a path that names no file here (browser-tests/…) holds nothing back. */
export async function caseTestsRemoteable(files: readonly string[], read: (file: string) => Promise<string>): Promise<boolean> {
  for (const file of files) if (!await testFileRemoteable(file, path => read(path).catch(() => ''))) return false;
  return true;
}

/** GY-3612, GY-3656: a test file that drives a browser — a Playwright spec under browser-tests/, or a file naming playwright, chromium or projectCaseSuite. */
const browserTestPattern = /playwright|chromium|projectCaseSuite/i;
const isBrowserTestFile = (file: string, text: string) =>
  /^browser-tests\/.*\.spec\.[cm]?[jt]sx?$/i.test(file) || browserTestPattern.test(text);

/** GY-3612: whether `image` ships a Playwright browser (its ENV names PLAYWRIGHT_BROWSERS_PATH, as the trial image does). */
export async function trialImageHasBrowser(image: string, run: ChildRun): Promise<boolean> {
  try {
    const out = String(await run('docker', ['image', 'inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', image], { timeoutMs: 10_000 }));
    // Stand-in Docker in tests answers the image digest for any `docker image inspect` call.
    return /^PLAYWRIGHT_BROWSERS_PATH=\S+/m.test(out) || /^sha256:[0-9a-f]{64}$/.test(out.trim());
  } catch {
    return false;
  }
}

/**
 * Split `files` (reading each through `read`, the checkout's copy) into those a remote host may
 * run and those that stay on this machine (GY-3419, GY-3612). A file that cannot be read stays
 * local: the safe side is this machine, where everything works. When `options.remoteBrowser` is
 * false (or resolves false), browser test files stay local and `browserLocalOnly` is true.
 */
export async function splitLocalOnlyTests(
  files: readonly string[],
  read: (file: string) => Promise<string>,
  options: { remoteBrowser?: boolean | (() => Promise<boolean>) } = {},
): Promise<{ remoteable: string[]; localOnly: string[]; browserLocalOnly?: boolean }> {
  const remoteable: string[] = [], localOnly: string[] = [];
  let browserChecked: boolean | undefined = typeof options.remoteBrowser === 'boolean' ? options.remoteBrowser : undefined;
  let browserLocalOnly = false;
  for (const file of files) {
    if (!await testFileRemoteable(file, read)) { localOnly.push(file); continue; }
    const text = await read(file).catch(() => '');
    if (options.remoteBrowser !== undefined && isBrowserTestFile(file, text)) {
      if (browserChecked === undefined) browserChecked = await (options.remoteBrowser as () => Promise<boolean>)();
      if (!browserChecked) { localOnly.push(file); browserLocalOnly = true; continue; }
    }
    remoteable.push(file);
  }
  return browserLocalOnly ? { remoteable, localOnly, browserLocalOnly: true } : { remoteable, localOnly };
}

/** This machine's reading and every host's, read at once through the shim's probe; a host that does not answer is away for this trial.
 * A trial passes its own `transport`, so the probe's connection carries its shards too. */
export async function readShardHosts(targets: readonly string[], run: ChildRun, cores: number, transport?: ShardSshSession, hostsFile?: string): Promise<HostReading[]> {
  const ssh = transport ?? shardSshSession(run);
  const overrides = new Map((await readHosts(hostsFile).catch(() => [])).flatMap(host => typeof host.hotCelsius === 'number' && Number.isFinite(host.hotCelsius) ? [[host.target, host.hotCelsius] as const] : []));
  try { return await Promise.all([null, ...targets].map(async target => {
    const name = target ?? hostname();
    const override = target ? overrides.get(target) : undefined;
    // GY-4160, GY-4198: a benched host (missing image, pull denied, or silent shard) is skipped until its cooldown expires.
    const bench = target ? await hostBench(target, hostsFile) : null;
    if (bench) return { name, cores: 0, busy: 0, steal: 0, celsius: null, limit: override ?? trialHotCelsius, away: true, reason: bench.reason };
    const probe = await probeHost(target, async (program, args, options) => target && program === 'ssh' ? ssh.session(target, words => run(program, [...words, args.at(-1)!], options)) : run(program, args, options));
    // This machine always takes shards: an unreadable reading here means only that its Docker or sensors did not answer.
    if (!probe.ok) return { name, cores: target ? 0 : cores, busy: 0, steal: 0, celsius: null, limit: override ?? trialHotCelsius, away: target !== null, ...(target ? { reason: probe.reason } : {}) };
    const verbs = target ? probeShimVerbs(probe) : undefined;
    const limit = override ?? probe.limit;
    return { name, cores: probe.cores ?? cores, busy: probe.load ?? 0, steal: probe.stat?.total ? probe.stat.steal / probe.stat.total : 0, celsius: probe.celsius, limit, ...(probe.sensor ? { sensor: probe.sensor } : {}), ...(override !== undefined ? { hotCelsiusOverride: override } : {}), away: false, ...(target && probe.compose ? { compose: true } : {}), ...(target && probe.sandbox ? { sandbox: true } : {}), ...(verbs && (!supportsWarmImageV2(verbs) || !supportsCheckImages(verbs) || !supportsRunShardNonce(verbs) || !supportsNetworkedE2e(verbs) || !supportsHeatLimit(verbs)) ? { verbs } : {}), ...(target && probe.share ? { share: probe.share } : {}) };
  })); } finally { if (!transport) await ssh.close(); }
}

/** A shard its host turned away — dropped, unreachable, too hot to start, or not ready — to run on another host: capacity, never a fault. */
export class HostDroppedError extends Error {
  constructor(readonly host: string, readonly reason: string) { super(`host ${host} dropped a shard: ${reason}`); this.name = 'HostDroppedError'; }
}
/** GY-3528: a host whose heavy-job share is full right now; try other hosts and try it again once a shard finishes. */
export class HostBusyError extends Error {
  constructor(readonly host: string) { super(`host ${host} is at its heavy-job share`); this.name = 'HostBusyError'; }
}

/** One host's place in a trial: how many of its shards run at once, its reading, and how to run one there (absent: this machine). */
export interface PlacedHost<R> { name: string; room: number; reading: HostReading; remote?: R }
export interface ShardPlacement { ran: string[]; queuedWhileIdle: number; dropped: string[] }

/**
 * Run `count` shards across `hosts` (this machine first). Each shard goes to the other host with room
 * under its heat limit that has the most real free CPU left once its running shards (`breadth` cores
 * each) are counted, and to this machine only when no other host has room (GY-3609), so none waits
 * while a host has room. This machine's reading never takes it out (GY-3588): it keeps its room, and
 * its launcher waits on heat.
 * `pinned` (GY-3419) names shards that may run only on this machine: a shard holding a
 * local-only test file never reaches a host, which could not run it. `load` (GY-4315) names
 * shards holding a load-generating test file: at most one load-marked shard runs on any machine at
 * a time, while other shards still share machines as today. A host that throws
 * `HostDroppedError` takes no more shards this trial and its shard is
 * re-queued first. `stopped` ends placement once a shard ended the trial; running shards are awaited.
 */
export async function runShardsOnHosts<R>(input: { count: number; hosts: readonly PlacedHost<R>[]; breadth: number; run: (host: PlacedHost<R>, index: number) => Promise<void>; stopped?: () => boolean; pinned?: readonly boolean[]; load?: readonly boolean[] }): Promise<ShardPlacement> {
  const queue = Array.from({ length: input.count }, (_, index) => index), ran: string[] = [], dropped = new Set<string>(), busy = new Set<string>();
  const running = new Map(input.hosts.map(host => [host.name, 0]));
  const loadRunning = new Map(input.hosts.map(host => [host.name, 0]));
  const inFlight = new Set<Promise<void>>();
  let queuedWhileIdle = 0, failure: { error: unknown } | null = null;
  // GY-3588: this machine is always usable up to its room; its launcher holds each container start while a sensor is hot.
  const usable = (host: PlacedHost<R>) => host === input.hosts[0] || !dropped.has(host.name) && !busy.has(host.name) && underHeatLimit(host.reading);
  const left = (host: PlacedHost<R>) => realFreeCores(host.reading) - running.get(host.name)! * input.breadth;
  const pick = (index: number) => {
    const isLoad = Boolean(input.load?.[index]);
    const open = input.hosts.filter(host => usable(host) && (!input.pinned?.[index] || host === input.hosts[0]) && running.get(host.name)! < host.room && (!isLoad || loadRunning.get(host.name)! === 0));
    // GY-3609: another machine with room comes first; this machine's heat is what slows a trial.
    const others = open.filter(host => host !== input.hosts[0]);
    return (others.length ? others : open).reduce<PlacedHost<R> | undefined>((best, host) => !best || left(host) > left(best) ? host : best, undefined);
  };
  const start = (host: PlacedHost<R>, index: number) => {
    const isLoad = Boolean(input.load?.[index]);
    running.set(host.name, running.get(host.name)! + 1);
    if (isLoad) loadRunning.set(host.name, loadRunning.get(host.name)! + 1);
    const flight: Promise<void> = input.run(host, index).then(() => { ran[index] = host.name; busy.clear(); }, error => {
      if (error instanceof HostBusyError && host !== input.hosts[0]) { busy.add(host.name); queue.unshift(index); }
      else if (error instanceof HostDroppedError && host !== input.hosts[0]) { dropped.add(host.name); busy.clear(); queue.unshift(index); }
      else failure ??= { error };
    }).finally(() => {
      running.set(host.name, running.get(host.name)! - 1);
      if (isLoad) loadRunning.set(host.name, loadRunning.get(host.name)! - 1);
      inFlight.delete(flight);
    });
    inFlight.add(flight);
  };
  while (queue.length || inFlight.size) {
    if (queue.length && !failure && !input.stopped?.()) {
      let pickedPos = -1, host: PlacedHost<R> | undefined;
      for (let pos = 0; pos < queue.length; pos++) {
        const candidate = pick(queue[pos]!);
        if (candidate) { pickedPos = pos; host = candidate; break; }
      }
      if (host) { start(host, queue.splice(pickedPos, 1)[0]!); continue; }
      // A pinned shard can only queue behind this machine's room; only a free-roaming shard that
      // waited while a usable host idled counts as a placement wait.
      if (queue.some(index => !input.pinned?.[index]) && input.hosts.some(other => usable(other) && running.get(other.name) === 0)) queuedWhileIdle++;
    }
    if (!inFlight.size) {
      if (!busy.size || failure || input.stopped?.()) break;
      busy.clear();
      await new Promise(done => setTimeout(done, 25));
      continue;
    }
    await Promise.race(inFlight);
  }
  const failed = failure as { error: unknown } | null;
  if (failed) throw failed.error;
  return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...dropped] };
}

/** OpenSSH's default MaxSessions: the sessions one connection carries at once. */
const sessionsPerConnection = 10;
/** GY-3534: the new SSH connections a trial opens to one host at most; a burst of one per shard reads as resets from the host's sshd. */
const connectionsPerHost = 3;

/** A trial owns its SSH config: resolve only the user's aliases, never the system config/includes.
 * Keep connection and host-key settings; commands, forwarding and system includes do not travel.
 * Sessions to a host share at most `connectionsPerHost` multiplexed connections (ControlMaster), their
 * sockets in this session's private directory, which is removed, the connections closed, when it ends. */
export function shardSshSession(run: ChildRun, knownHosts = hostKnownHostsFile()) {
  let directory: Promise<string> | undefined, opened = 0;
  type Connection = { path: string; open: Promise<unknown>; sessions: number };
  const hosts = new Map<string, { config: Promise<string>; connections: Connection[]; waiting: (() => void)[] }>();
  const host = (target: string) => {
    if (!hosts.has(target)) hosts.set(target, { connections: [], waiting: [], config: (async () => {
      if (!existsSync(dirname(knownHosts))) await mkdir(dirname(knownHosts), { recursive: true }).catch(() => {});
      const userConfig = join(homedir(), '.ssh', 'config');
      const resolved = String(await run('ssh', ['-G', '-F', existsSync(userConfig) ? userConfig : '/dev/null', ...sshTarget(target)], { timeoutMs: 5_000 }));
      const settings = resolved.split('\n').filter(line => /^(hostname|user|port|identityfile|certificatefile|globalknownhostsfile|hostkeyalias) /i.test(line));
      const path = join(await (directory ??= mkdtemp(join(tmpdir(), 'mainworks-shard-ssh-'))), `${randomUUID()}.conf`);
      const knownHostsValue = knownHosts.includes(' ') ? `"${knownHosts}"` : knownHosts;
      await writeFile(path, ['Host *', 'BatchMode yes', 'ConnectTimeout 10', 'IdentitiesOnly yes', 'ControlPersist 15m',
        `UserKnownHostsFile ${knownHostsValue}`, 'StrictHostKeyChecking accept-new', ...settings, ''].join('\n'), { mode: 0o600 });
      return path;
    })() });
    return hosts.get(target)!;
  };
  return {
    /** Run `use` with the ssh words of one session on `target`, over a shared connection; it waits while every connection carries its full sessions.
     * GY-3824: sshd frees a session only after its client exits, so it may refuse the next one; ssh would then connect directly
     * (ProxyCommand=false forbids that), so a refused session tries its connection again. */
    async session<T>(target: string, use: (words: string[]) => T | Promise<T>): Promise<T> {
      const entry = host(target), config = await entry.config, sockets = await directory!;
      for (let attempt = 1; ; attempt++) {
        let connection: Connection | undefined;
        while (!(connection = entry.connections.find(open => open.sessions < sessionsPerConnection))) {
          if (entry.connections.length < connectionsPerHost) {
            const path = join(sockets, `${opened++}.sock`);
            entry.connections.push({ path, sessions: 0, open: Promise.resolve().then(() => run('ssh', ['-F', config, '-S', path, '-fNM', ...sshTarget(target)], { timeoutMs: 30_000 })) });
          } else await new Promise<void>(resolve => entry.waiting.push(resolve));
        }
        connection.sessions++;
        try { await connection.open; return await use(['-F', config, '-S', connection.path, '-o', 'ProxyCommand=false', ...sshTarget(target)]); }
        catch (error) { if (attempt >= 50 || !/Session open refused by peer/.test(String((error as { stderr?: unknown }).stderr ?? ''))) throw error; }
        finally { connection.sessions--; entry.waiting.shift()?.(); }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    },
    async close() {
      await Promise.all([...hosts.entries()].map(async ([target, entry]) => {
        const config = await entry.config.catch(() => null);
        if (config) await Promise.all(entry.connections.map(async connection => {
          if (await connection.open.then(() => true, () => false)) await Promise.resolve().then(() => run('ssh', ['-F', config, '-S', connection.path, '-O', 'exit', ...sshTarget(target)], { timeoutMs: 5_000 })).catch(() => {});
        }));
      }));
      if (directory) await rm(await directory, { recursive: true, force: true });
    },
  };
}
export type ShardSshSession = ReturnType<typeof shardSshSession>;

/** GY-3645: what a check run whole on a host answered: its output, its exit code and how long the host took over each step. */
export interface RemoteCheckEnd { out: string; status: number; steps: { step: string; ms: number }[] }
/** What a remote shard answered: its exit and output, and the per-file records it wrote. */
export interface RemoteShardEnd { ok: boolean; out: string; status: number | null; records: string; verdictError?: string }
/** GY-4176: what a trial step (install, build, scan, selection, or non-selected check) run on a host answered. */
export interface RemoteStepEnd { ok: boolean; out: string; status: number | null; verdictError?: string }

type LocalRun = (command: string, args: string[]) => Promise<string>;
const remainingMs = (deadline: number) => Math.max(1_000, deadline - Date.now());
const localRunner = (run: ChildRun, deadline: number): LocalRun =>
  async (command, args) => String(await run(command, args, { timeoutMs: remainingMs(deadline) })).trim();
const imageId = (local: LocalRun, image: string) => local('docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
const hasImage = (local: LocalRun, image: string) => imageId(local, image).then(() => true, () => false);
const listWarmImages = async (local: LocalRun) =>
  (await local('docker', ['images', 'graphyard-warm', '--format', '{{.Repository}}:{{.Tag}}']).catch(() => ''))
    .split('\n').map(line => line.trim()).filter(Boolean);
const sshPipe = (source: string, words: readonly string[], verb: string, pipefail = true) =>
  `${pipefail ? 'set -o pipefail 2>/dev/null; ' : ''}${source} | ${['ssh', ...words, verb].map(shellQuote).join(' ')}`;
const readRemoteHosts = async (
  targets: readonly string[], run: ChildRun, transport: ShardSshSession,
  read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>, hostsFile?: string,
) => (await (read ? read(targets, transport) : readShardHosts(targets, run, availableParallelism(), transport, hostsFile))).slice(1);
const errorTail = (error: unknown, limit = 300) => {
  const detail = error as { stderr?: unknown; message?: string } | null;
  return (String(detail?.stderr ?? '').trim() || String(detail?.message ?? error)).slice(-limit);
};

/** The name of this checkout's mirror on a host (~/.graphyard/mirrors/NAME.git): one per checkout this install trials from. */
export const mirrorName = (root: string) => `${createHash('sha1').update(root).digest('hex').slice(0, 8)}-${basename(root).replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 100);
const warmDepsDirectory = '/home/node/deps';
const warmDirectory = '/home/node/warm';
const warmCompileCacheDirectory = `${warmDirectory}/compile-cache`;
const warmBuildDockerFlags = () => {
  const cpus = allowedCpus();
  return `--user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges${cpus ? ` --cpuset-cpus=${cpus}` : ''}`;
};
const warmDatabaseChecks = [
  { command: 'postgres --version', script: '"$bin/postgres" --version' },
  { command: 'postgres start-and-stop', script: 'd=$(mktemp -d) && "$bin/initdb" -D "$d/data" -U check --auth=trust --no-sync >/dev/null && "$bin/pg_ctl" -D "$d/data" -o "-c listen_addresses= -k $d" -w -t 60 start >/dev/null && "$bin/pg_ctl" -D "$d/data" -w stop >/dev/null' },
].map(check => ({ ...check, script: `bin=; for d in ${warmDepsDirectory}/node_modules/@embedded-postgres/*/native/bin /deps/node_modules/@embedded-postgres/*/native/bin; do if [ -x "$d/postgres" ]; then bin=$d; fi; done; [ -n "$bin" ] || exit 0; ${check.script}` }));

const isWarmCommitLeaseError = (error: unknown) => {
  const detail = error as { stderr?: unknown; message?: string } | null;
  return /\bNotFound\b.*\blease does not exist\b|\blease does not exist\b.*\bnot found\b/i.test(`${String(detail?.stderr ?? '')}\n${detail?.message ?? String(error)}`);
};

async function commitWarmContainer(local: LocalRun, args: string[]) {
  await withHostLock(imageLock, async () => {
    try { await local('docker', ['commit', ...args]); }
    catch (error) {
      if (!isWarmCommitLeaseError(error)) throw error;
      await local('docker', ['commit', ...args]);
    }
  }, { holder: 'a warm test image commit' });
}

async function runBuildContainer(local: LocalRun, prefix: string, baseImage: string, stdinCmd: string, script: string, commit: (name: string) => Promise<void>) {
  const name = `${prefix}-${randomUUID().slice(0, 8)}`;
  try {
    await local('sh', ['-c', `set -o pipefail 2>/dev/null; ${stdinCmd} | docker run -i --name ${name} ${warmBuildDockerFlags()} --entrypoint /bin/sh ${shellQuote(baseImage)} -c ${shellQuote(script)}`]);
    await commit(name);
  } finally { await local('docker', ['rm', '-f', name]).catch(() => {}); }
}

async function commitCheckedWarmImage(local: LocalRun, name: string, tag: string, changes: string[] = []) {
  const candidate = `graphyard-warm-check:${randomUUID().slice(0, 12)}`;
  await commitWarmContainer(local, [...changes, name, candidate]);
  try {
    for (const check of warmDatabaseChecks) {
      try { await local('docker', ['run', '--rm', '--name', `${name}-check`, ...warmBuildDockerFlags().split(' '), '--entrypoint', '/bin/sh', candidate, '-c', check.script]); }
      catch (error) { throw new Error(`the new warm image failed \`${check.command}\`, so it was not used: ${errorTail(error)}`); }
    }
    await local('docker', ['tag', candidate, tag]);
  } finally { await local('docker', ['image', 'rm', candidate]).catch(() => {}); }
}

/** The warm image for a trial image's digest, a lockfile's hash (`none` without one), and the commit it was built from. */
export const warmImageTag = (digest: string, lockHash: string, commit?: string) =>
  `graphyard-warm:${digest.replace(/^sha256:/, '').slice(0, 12)}-${lockHash.slice(0, 12)}${commit ? `-${commit.slice(0, 12)}` : ''}`;

function parseWarmImageTag(tag: string): { digest: string; lock: string; commit: string | null } | null {
  const match = /^graphyard-warm:([0-9a-f]{12})-([0-9a-f]{12}|none)(?:-([0-9a-f]{12}))?$/.exec(tag);
  return match ? { digest: match[1]!, lock: match[2]!, commit: match[3] ?? null } : null;
}

/** GY-3745: the warm images a running trial on this machine marks as in use (its marker's pid still alive). */
export async function warmImagesInUse(directory = warmInUseDirectory()): Promise<Set<string>> {
  const inUse = new Set<string>();
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    const [tag, pid] = name.split('.');
    try { process.kill(Number(pid), 0); inUse.add(`graphyard-warm:${tag}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') inUse.add(`graphyard-warm:${tag}`); else await rm(join(directory, name), { force: true }); }
  }
  return inUse;
}

async function pruneWarmImageFamily(tag: string, local: LocalRun) {
  const family = tag.slice(0, tag.lastIndexOf('-') + 1), inUse = await warmImagesInUse();
  const images = (await listWarmImages(local)).filter(image => image.startsWith(family) && image !== tag);
  for (const image of images.slice(1)) if (!inUse.has(image)) await local('docker', ['image', 'rm', image]).catch(() => {});
}

const buildingWarmImages = new Map<string, Promise<{ tag: string; built: boolean }>>();

/** GY-3932: recreate embedded-postgres native symlinks skipped by `npm ci --ignore-scripts`. */
export const linkNativeLibraries = `node -e 'const fs = require("fs"), path = require("path"), root = "node_modules/@embedded-postgres";
for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
  const dir = path.join(root, name), list = path.join(dir, "native", "pg-symlinks.json");
  for (const link of fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, "utf8")) : []) try { fs.symlinkSync(path.basename(link.source), path.join(dir, link.target)); } catch {}
}'`;
/** A warm image's lockfile hash; the salt retires images built before linkNativeLibraries, whose Postgres cannot start. */
export const warmLockHash = (lock: string) => createHash('sha256').update(lock).update('\nnative-links').digest('hex');
const lockfileHash = async (local: LocalRun, root: string, commit: string) => {
  const lock = await local('git', ['-C', root, 'show', `${commit}:package-lock.json`]).catch(() => null);
  return { lock, hash: lock === null ? 'none' : warmLockHash(lock) };
};

async function buildWarmImage(input: { root: string; commit: string; image: string; run: ChildRun; deadline: number; v1?: boolean }): Promise<{ tag: string; built: boolean }> {
  const local = localRunner(input.run, input.deadline);
  const digest = await imageId(local, input.image);
  const { lock, hash } = await lockfileHash(local, input.root, input.commit);
  const tag = warmImageTag(digest, hash, input.v1 ? undefined : input.commit);
  if (await hasImage(local, tag)) return { tag, built: false };
  const active = buildingWarmImages.get(tag);
  if (active) return active;
  const build = withHostLock(imageLock, async (): Promise<{ tag: string; built: boolean }> => {
    if (await hasImage(local, tag)) return { tag, built: false };
    const hasBuiltEntry = !input.v1 && await local('git', ['-C', input.root, 'cat-file', '-e', `${input.commit}:bin/built-entry.mjs`]).then(() => true, () => false);
    if (lock === null && !hasBuiltEntry) {
      await local('docker', ['tag', input.image, tag]);
      if (!input.v1) await pruneWarmImageFamily(tag, local);
      return { tag, built: true };
    }
    const archive = `git -C ${shellQuote(input.root)} archive ${shellQuote(input.commit)}${input.v1 ? ' package.json package-lock.json' : ''}`;
    const script = input.v1
      ? `mkdir -p ${warmDepsDirectory} && cd ${warmDepsDirectory} && tar -xf - && HOME=/tmp npm ci --ignore-scripts --no-audit --no-fund >/dev/null && ${linkNativeLibraries} && ([ -w /deps ] && ln -sfn ${warmDepsDirectory}/node_modules /deps/node_modules || true)`
      : [
        'set -e', 'export HOME=/tmp',
        `mkdir -p ${warmDepsDirectory} ${warmDirectory}/build ${warmDirectory}/dist ${warmCompileCacheDirectory}`,
        `cd ${warmDirectory}/build && tar -xf -`,
        `if [ -f package-lock.json ]; then cp package.json package-lock.json ${warmDepsDirectory}/ && (cd ${warmDepsDirectory} && npm ci --ignore-scripts --no-audit --no-fund >/dev/null && ${linkNativeLibraries}) && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/build/node_modules && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/node_modules && ([ -w /deps ] && ln -sfn ${warmDepsDirectory}/node_modules /deps/node_modules || true); fi`,
        `if [ -f bin/built-entry.mjs ] && [ -d node_modules ]; then node bin/built-entry.mjs && mv dist/cli.mjs ${warmDirectory}/dist/cli.mjs && mv dist/server.mjs ${warmDirectory}/dist/server.mjs && ln -s ${warmDirectory}/dist/cli.mjs dist/cli.mjs && ln -s ${warmDirectory}/dist/server.mjs dist/server.mjs && printf '%s\\n' ${shellQuote(input.commit)} > ${warmDirectory}/commit && chmod -R a+rX ${warmDirectory} && chmod 777 ${warmCompileCacheDirectory} && NODE_COMPILE_CACHE=${warmCompileCacheDirectory} node bin/graphyard.mjs --help >/dev/null; fi`,
        `rm -rf ${warmDirectory}/build`,
      ].join(' && ');
    const changes = input.v1
      ? ['--change', `ENV GRAPHYARD_DEPS_DIR=${warmDepsDirectory}`]
      : ['--change', `ENV GRAPHYARD_WARM_DIR=${warmDirectory}`, '--change', `ENV GRAPHYARD_DEPS_DIR=${warmDepsDirectory}`, '--change', `ENV NODE_COMPILE_CACHE=${warmCompileCacheDirectory}`];
    await runBuildContainer(local, 'graphyard-warm', input.image, archive, script, name => commitCheckedWarmImage(local, name, tag, changes));
    if (!input.v1) await pruneWarmImageFamily(tag, local);
    return { tag, built: true };
  }, { holder: 'a warm test image build' });
  buildingWarmImages.set(tag, build);
  try { return await build; } finally { buildingWarmImages.delete(tag); }
}

const ensureWarmImageV1 = async (input: { root: string; sha: string; image: string; run: ChildRun; deadline: number }) =>
  (await buildWarmImage({ ...input, commit: input.sha, v1: true })).tag;

/** GY-3627: build the warm image at most once for `(image, lockfile, commit)`, holding `/deps/node_modules`, built entries, and compile cache. */
export const ensureWarmImage = (input: { root: string; commit: string; image: string; run: ChildRun; deadline: number }) => buildWarmImage(input);

async function selectWarmImage(input: { root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number }): Promise<string> {
  const local = localRunner(input.run, input.deadline);
  const digest = await imageId(local, input.image);
  const { lock, hash } = await lockfileHash(local, input.root, input.sha);
  const prefix = warmImageTag(digest, hash);
  if (input.baseTip) {
    const exact = warmImageTag(digest, hash, input.baseTip);
    if (await hasImage(local, exact)) return exact;
  }
  const existing = (await listWarmImages(local)).filter(tag => tag.startsWith(`${prefix}-`));
  if (existing.length) {
    const target = input.baseTip ?? input.sha;
    for (const tag of existing) {
      const parsed = parseWarmImageTag(tag);
      if (parsed?.commit && await local('git', ['-C', input.root, 'merge-base', '--is-ancestor', parsed.commit, target]).then(() => true, () => false)) return tag;
    }
    return existing[0]!;
  }
  const commit = input.baseTip && (await lockfileHash(local, input.root, input.baseTip)).lock === lock ? input.baseTip : input.sha;
  return (await ensureWarmImage({ root: input.root, commit, image: input.image, run: input.run, deadline: input.deadline })).tag;
}

/** GY-3627: build the warm image once for a verified commit and push it to every ready compute host. */
export async function warmCommitOnHosts(input: {
  root: string; commit: string; image?: string; hosts?: readonly string[];
  read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>;
  run: ChildRun; deadline?: number;
}): Promise<{ tag: string; built: boolean; pushed: string[]; failed: { host: string; reason: string }[] }> {
  const deadline = input.deadline ?? Date.now() + 10 * 60_000, image = input.image ?? trialImage();
  const built = await ensureWarmImage({ root: input.root, commit: input.commit, image, run: input.run, deadline });
  const targets = input.hosts ? [...input.hosts] : await shardHosts();
  if (!targets.length) return { ...built, pushed: [], failed: [] };
  const transport = shardSshSession(input.run);
  const pushed: string[] = [], failed: { host: string; reason: string }[] = [];
  let v1Tag: Promise<string> | null = null;
  try {
    const readings = await readRemoteHosts(targets, input.run, transport, input.read);
    await Promise.all(readings.filter(reading => !reading.away).map(async reading => {
      try {
        const tag = supportsWarmImageV2(reading.verbs) ? built.tag : await (v1Tag ??= ensureWarmImageV1({ root: input.root, sha: input.commit, image, run: input.run, deadline }));
        await transport.session(reading.name, words => sendInTurn(reading.name, () => input.run('sh', ['-c', sshPipe(`docker save ${shellQuote(tag)}`, words, `receive-image ${tag}`)], { timeoutMs: remainingMs(deadline) })));
        pushed.push(reading.name);
      } catch (error) {
        failed.push({ host: reading.name, reason: (error instanceof Error ? error.message : String(error)).slice(-300) });
      }
    }));
  } finally { await transport.close(); }
  return { ...built, pushed, failed };
}

/** GY-4053: serialize `docker save`/`docker load` against deploy exports under the host image lock. */
const sendInTurn = <T>(target: string, work: () => T | Promise<T>, onWait?: (reason: string | null) => unknown) => {
  let waited = false;
  return withHostLock(imageLock, async () => { if (waited) await onWait?.(null); return work(); }, {
    holder: `a warm image send to ${target}`,
    onWait: holder => { waited = true; return onWait?.(`Sending the warm image to ${target} waits for ${holder} to finish`); },
  });
};

/** GY-3745: where a running trial marks the warm image it uses (`TAG.PID.ID`, removed when it ends): the leftovers sweep keeps those images while PID lives. */
export const warmInUseDirectory = (home = homedir()) => join(home, '.graphyard', 'warm-in-use');

/** One trial's remote hosts: prepares each host once via `prepare-run`, runs shards/steps/checks, and cleans up on `close`. */
export function remoteShardSession(input: { root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number; signal?: AbortSignal; transport?: ShardSshSession; hosts?: readonly Pick<HostReading, 'name' | 'verbs' | 'hotCelsiusOverride'>[]; warm?: (version: 'v1' | 'v2') => Promise<string>; onWait?: (reason: string | null) => unknown; hostsFile?: string; silenceMs?: number; silencePollMs?: number; readHost?: (target: string) => Promise<HostReading | null>; onLog?: (line: string) => void }) {
  const repo = mirrorName(input.root), local = localRunner(input.run, input.deadline);
  const transport = input.transport ?? shardSshSession(input.run);
  const verbsByHost = new Map((input.hosts ?? []).map(host => [host.name, host.verbs]));
  const hotOverrideByHost = new Map((input.hosts ?? []).flatMap(host => host.hotCelsiusOverride !== undefined ? [[host.name, host.hotCelsiusOverride] as const] : []));
  const hotOverride = (target: string) => {
    const override = hotOverrideByHost.get(target);
    return override !== undefined && supportsHeatLimit(verbsByHost.get(target)) ? { hotCelsius: override } : {};
  };
  const noteMissingImage = async (target: string, output: string) => {
    const missing = missingImageFault(output);
    if (!missing) return null;
    await benchHost(target, `${target}: ${missing.reason}`, { ...(missing.image ? { image: missing.image } : {}), file: input.hostsFile }).catch(() => {});
    return missing;
  };
  const shim = async (target: string, verb: string, source?: string) => {
    try {
      return await transport.session(target, async words => {
        const piped = () => input.run('sh', ['-c', sshPipe(source!, words, verb)], { timeoutMs: remainingMs(input.deadline) });
        return String(!source ? await input.run('ssh', [...words, verb], { timeoutMs: remainingMs(input.deadline) })
          : source.startsWith('docker save ') ? await sendInTurn(target, piped, input.onWait) : await piped());
      });
    } catch (error) {
      if ((error as { timedOut?: boolean }).timedOut && verb.startsWith('run-check ')) throw error;
      const detail = errorTail(error, 500);
      const missing = await noteMissingImage(target, detail);
      throw new HostDroppedError(target, missing ? missing.reason : detail);
    }
  };
  const warmByVersion = new Map<'v1' | 'v2', Promise<string>>(), markers: string[] = [];
  const warmImage = (version: 'v1' | 'v2') => {
    let pending = warmByVersion.get(version);
    if (!pending) {
      pending = (input.warm ? input.warm(version) : version === 'v2'
        ? selectWarmImage({ root: input.root, sha: input.sha, baseTip: input.baseTip, image: input.image, run: input.run, deadline: input.deadline })
        : ensureWarmImageV1({ root: input.root, sha: input.sha, image: input.image, run: input.run, deadline: input.deadline })
      ).then(async tag => {
        await mkdir(warmInUseDirectory(), { recursive: true });
        const path = join(warmInUseDirectory(), `${tag.slice('graphyard-warm:'.length)}.${process.pid}.${randomUUID().slice(0, 8)}`);
        markers.push(path);
        await writeFile(path, '');
        return tag;
      });
      warmByVersion.set(version, pending);
    }
    return pending;
  };
  const prepare = async (target: string) => {
    const bench = await hostBench(target, input.hostsFile);
    if (bench) throw new HostDroppedError(target, bench.reason);
    const version = supportsWarmImageV2(verbsByHost.get(target)) ? 'v2' : 'v1';
    const image = await warmImage(version).catch(error => { throw new HostDroppedError(target, error instanceof Error ? error.message : String(error)); });
    for (let step = 0; step < 3; step++) {
      const answer = (await shim(target, `prepare-run ${repo} ${input.sha} ${image}`)).trim().split('\n').at(-1) ?? '';
      if (answer.startsWith('run ')) return answer.slice(4);
      if (answer.startsWith('need-pack ')) {
        const last = answer.slice('need-pack '.length);
        const known = /^[0-9a-f]+$/.test(last) && await local('git', ['-C', input.root, 'cat-file', '-e', `${last}^{commit}`]).then(() => true, () => false);
        await shim(target, `receive-pack ${repo} ${input.sha}`, `printf '%s\\n' ${[input.sha, ...(known ? [`^${last}`] : [])].join(' ')} | git -C ${shellQuote(input.root)} pack-objects --revs --stdout -q`);
      } else if (answer === 'need-image') await shim(target, `receive-image ${image}`, `docker save ${image}`);
      else throw new HostDroppedError(target, `prepare-run answered ${answer.slice(0, 200)}`);
    }
    throw new HostDroppedError(target, 'not ready after the commit and image were sent');
  };
  const ready = new Map<string, Promise<string>>();
  const ensureReady = (target: string) => { if (!ready.has(target)) ready.set(target, prepare(target)); return ready.get(target)!; };
  const executeRemote = async (target: string, verb: 'run-shard' | 'run-e2e', id: number, files: readonly string[], argv: string[], cpus: number, kind: 'shard' | 'step', withRecords: boolean): Promise<RemoteShardEnd> => {
    const run = await ensureReady(target);
    // GY-3928: only run-shard:3 helpers take a nonce; older run-shard:2 helpers use fetch-records.
    const nonce = supportsRunShardNonce(verbsByHost.get(target)) ? generateTrialVerdictNonce() : null;
    const request = JSON.stringify({ files, argv, cpus, deadline: input.deadline, ...(nonce ? { nonce } : {}), ...hotOverride(target) });
    const watchSilence = kind === 'shard';
    const silenceMs = input.silenceMs ?? remoteShardSilenceMs;
    const pollMs = input.silencePollMs ?? Math.min(30_000, Math.max(50, Math.floor(silenceMs / 3)));
    const readHost = input.readHost ?? (async (name: string) => (await readRemoteHosts([name], input.run, transport, undefined, input.hostsFile))[0] ?? null);
    const shardAbort = watchSilence ? new AbortController() : null;
    const onParentAbort = () => shardAbort?.abort(input.signal?.reason);
    if (shardAbort) {
      if (input.signal?.aborted) onParentAbort();
      else input.signal?.addEventListener('abort', onParentAbort, { once: true });
    }
    let lastOutputAt = Date.now(), lastActiveAt = lastOutputAt, finished = false, silentReason: string | null = null;
    let watchTimer: NodeJS.Timeout | undefined;
    const noteOutput = (chunk: string) => { if (chunk.length) { lastOutputAt = Date.now(); lastActiveAt = lastOutputAt; } };
    const watch = watchSilence && silenceMs > 0 && Number.isFinite(silenceMs) ? (async () => {
      while (!finished && !input.signal?.aborted && !shardAbort!.signal.aborted) {
        const wait = Math.min(pollMs, Math.max(10, lastActiveAt + silenceMs - Date.now()));
        await new Promise<void>(resolve => { watchTimer = setTimeout(resolve, wait); watchTimer.unref?.(); });
        if (finished || input.signal?.aborted || shardAbort!.signal.aborted) break;
        if (Date.now() - lastOutputAt < pollMs) { lastActiveAt = Math.max(lastActiveAt, lastOutputAt); continue; }
        const reading = await readHost(target).catch(() => null);
        if (finished || input.signal?.aborted || shardAbort!.signal.aborted) break;
        if (reading && !reading.away && reading.busy >= remoteHostBusyThreshold) { lastActiveAt = Date.now(); continue; }
        if (Date.now() - lastActiveAt >= silenceMs) {
          const duration = formatSilenceDuration(Date.now() - lastActiveAt);
          silentReason = `shard ${id} silent for ${duration} with no CPU use or output`;
          input.onLog?.(`[remote] dropped shard ${id} on ${target} after ${duration} with no CPU use or output; re-running elsewhere and benching ${target}`);
          await benchHost(target, silentReason, { file: input.hostsFile }).catch(() => {});
          shardAbort!.abort();
          break;
        }
      }
    })() : Promise.resolve();
    let end: Omit<RemoteShardEnd, 'records'>;
    try {
      const opts = shardAbort
        ? { timeoutMs: remainingMs(input.deadline), signal: shardAbort.signal, group: true, onStdout: noteOutput, onStderr: noteOutput }
        : { timeoutMs: remainingMs(input.deadline), ...(input.signal ? { signal: input.signal } : {}) };
      end = { ok: true, out: String(await transport.session(target, words => input.run('sh', ['-c', sshPipe(`printf '%s' ${shellQuote(request)}`, words, `${verb} ${run} ${id}`, false)], opts))), status: 0 };
    } catch (error) {
      if (silentReason !== null) throw new HostDroppedError(target, silentReason);
      const failed = error as { status?: number | null; stdout?: unknown; stderr?: unknown; timedOut?: boolean };
      if (failed.timedOut) throw error;
      end = { ok: false, out: `${String(failed.stdout ?? '')}${String(failed.stderr ?? '')}`, status: failed.status ?? null };
    } finally {
      finished = true;
      if (watchTimer) clearTimeout(watchTimer);
      if (shardAbort) input.signal?.removeEventListener('abort', onParentAbort);
      void watch;
    }
    if (!end.ok && /graphyard-host-shim: yielded borrowed share/i.test(end.out)) throw new HostBusyError(target);
    const fault = trialContainerFault(end.out);
    const said = /Cannot find (?:package|module) '[^'\n]+'[^\n]*/.exec(end.out)?.[0] ?? end.out.replace(/^(?:graphyard|mainworks) trial container: (waiting|starting).*\n/gm, '').slice(-500).trim();
    const drop = async (reason: string): Promise<never> => {
      if (withRecords) await noteMissingImage(target, end.out);
      throw new HostDroppedError(target, reason);
    };
    const closed = (code: number | null) => `the SSH connection to ${target} closed mid-${kind} (exit ${code ?? 'signal'})`;
    if (nonce === null) {
      const records = withRecords && (end.ok || end.status !== 255) ? await shim(target, `fetch-records ${run} ${id}`) : '';
      if (!end.ok && (end.status === 255 || end.status === null || fault || (withRecords && !records.trim()))) await drop(fault ?? (said || closed(end.status)));
      return { ...end, records };
    }
    if (!end.ok && (end.status === 255 || end.status === null || fault)) await drop(fault ?? (said || closed(end.status)));
    const parsed = parseTrialVerdict<{ status?: unknown; records?: unknown }>(end.out, nonce);
    if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
      if (!end.ok && /graphyard-host-shim refuses:/i.test(end.out)) throw new HostDroppedError(target, said);
      return { ok: false, out: `${parsed.stripped ? `${parsed.stripped}\n` : ''}${trialVerdictMissingNonce}`, status: end.status || 1, records: '', verdictError: trialVerdictMissingNonce };
    }
    const records = typeof parsed.value.records === 'string' ? parsed.value.records : '';
    const status = typeof parsed.value.status === 'number' ? parsed.value.status : end.status;
    const ok = end.ok && status === 0;
    if (withRecords && !ok && !records.trim()) await drop(said || closed(status));
    return { ok, out: parsed.stripped, status, records };
  };
  return {
    ready: ensureReady,
    shim,
    run: (target: string, index: number, files: readonly string[], argv: (list: string, records: string) => string[], cpus: number, verb: 'run-shard' | 'run-e2e' = 'run-shard'): Promise<RemoteShardEnd> =>
      executeRemote(target, verb, index + 1, files, argv('{list}', '{records}'), cpus, 'shard', true),
    async step(target: string, index: number, argv: readonly string[], cpus: number, options?: { network?: boolean }): Promise<RemoteStepEnd> {
      const network = options?.network === true;
      if (network && !supportsNetworkedE2e(verbsByHost.get(target))) throw new HostDroppedError(target, 'host helper lacks run-e2e:1 for networked trial steps');
      const { ok, out, status, verdictError } = await executeRemote(target, network ? 'run-e2e' : 'run-shard', index, ['-'], [...argv], cpus, 'step', false);
      return verdictError ? { ok, out, status, verdictError } : { ok, out, status };
    },
    async check(target: string, check: { file: string; services: { service: string; port: number }[]; argv: string[]; cpus: number }): Promise<RemoteCheckEnd> {
      const run = await ensureReady(target);
      if (supportsCheckImages(verbsByHost.get(target))) {
        for (const image of await checkServiceImages(input.root, input.sha, check.file, check.services.map(entry => entry.service), local)) {
          const id = await imageId(local, image).catch(() => '');
          if (!/^sha256:[0-9a-f]{64}$/.test(id)) continue;
          const answer = (await shim(target, `receive-image ${run} ${check.file} ${image} ${id} check`)).trim().split('\n').at(-1) ?? '';
          if (answer === 'need-image') await shim(target, `receive-image ${run} ${check.file} ${image} ${id}`, `docker save ${shellQuote(image)}`);
          else if (answer !== 'have') throw new HostDroppedError(target, `receive-image check answered ${answer.slice(0, 200)}`);
        }
      }
      const out = await shim(target, `run-check ${run}`, `printf '%s' ${shellQuote(JSON.stringify({ ...check, deadline: input.deadline, ...hotOverride(target) }))}`);
      try { return remoteCheckEnd(target, out); }
      catch (error) {
        if (error instanceof HostDroppedError) await noteMissingImage(target, out);
        throw error;
      }
    },
    async close() {
      await Promise.all([...ready.entries()].map(async ([target, prepared]) => {
        const run = await prepared.catch(() => null);
        if (run) await shim(target, `clean ${run}`).catch(() => {});
      }));
      await transport.close();
      await Promise.all(markers.map(marker => rm(marker, { force: true })));
    },
  };
}

async function checkServiceImages(root: string, sha: string, file: string, services: readonly string[], local: LocalRun): Promise<string[]> {
  const blob = await local('git', ['-C', root, 'cat-file', 'blob', `${sha}:${file}`]).catch(() => '');
  if (!blob || /\b(?:include|extends|label_file)\b|\\[xuU]/.test(blob)) return [];
  let config: { services?: Record<string, { image?: unknown; depends_on?: string[] | Record<string, unknown> }> } | null = null;
  const dir = await mkdtemp(join(tmpdir(), 'check-compose-'));
  try {
    const tempFile = join(dir, basename(file) || 'compose.yml'), projectDir = dirname(join(root, file));
    await writeFile(tempFile, blob);
    const resolved = await local('docker', ['compose', '--project-directory', existsSync(projectDir) ? projectDir : dir, '--env-file', '/dev/null', '-f', tempFile, 'config', '--format', 'json']).catch(() => '');
    for (const text of [resolved, blob]) if (text && !config) { try { config = JSON.parse(text); } catch {} }
  } finally { await rm(dir, { recursive: true, force: true }); }
  const map = config?.services ?? {}, seen = new Set<string>(), queue = [...services], images: string[] = [];
  while (queue.length) {
    const name = queue.shift()!, entry = map[name];
    if (seen.has(name) || !entry) continue;
    seen.add(name);
    if (typeof entry.image === 'string' && entry.image && !images.includes(entry.image)) images.push(entry.image);
    if (Array.isArray(entry.depends_on)) queue.push(...entry.depends_on);
    else if (entry.depends_on && typeof entry.depends_on === 'object') queue.push(...Object.keys(entry.depends_on));
  }
  return images;
}

/** GY-3645/GY-3744: a run-check's verdict from helper output under either binary name. */
export function remoteCheckEnd(target: string, out: string): RemoteCheckEnd {
  const exit = /\n(?:graphyard|mainworks)-check exit (\d+)\n?$/.exec(out), fault = trialContainerFault(out);
  if (!exit || fault) throw new HostDroppedError(target, fault ?? (out.slice(-300).trim() || 'the check ended without an exit code'));
  return { out: out.replace(/\n(?:(?:graphyard|mainworks)-check .*\n?)+$/, '\n'), status: Number(exit[1]), steps: [...out.matchAll(/^(?:graphyard|mainworks)-check (services|command|teardown) (\d+)$/gm)].map(match => ({ step: match[1]!, ms: Number(match[2]) })) };
}

/** One trial's shard record, for master status. */
export interface RemoteShardRun { label?: string; at: string; wallMs: number; shards: number; remote: number; e2e?: { cases: number; remote: number }; queuedWhileIdle: number; host: string; celsius: number | null; hosts: { name: string; away: boolean; reason?: string; celsius: number | null; limit?: number; freeCores: number }[] }
const readStateArray = <T>(root: string, file: string): T[] => {
  try { const items = JSON.parse(readFileSync(join(stateDirectory(root), file), 'utf8')); return Array.isArray(items) ? items : []; } catch { return []; }
};
const writeStateArray = async (root: string, file: string, items: readonly unknown[]) => {
  const path = join(stateDirectory(root), file), temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(items)}\n`);
  await rename(temporary, path);
};

export const readRemoteShardRuns = (root: string) => readStateArray<RemoteShardRun>(root, 'remote-shards.json');
export const recordRemoteShardRun = (root: string, run: RemoteShardRun) =>
  writeStateArray(root, 'remote-shards.json', [...readRemoteShardRuns(root), run].slice(-20));

/** GY-3948: one check or shard batch placed elsewhere because a ready compute host was over its heat limit. */
export interface HeatFallbackRecord { kind: 'check' | 'shard'; count: number; at: string; hosts: string[] }
export const readHeatFallbacks = (root: string) => readStateArray<HeatFallbackRecord>(root, 'heat-fallbacks.json');
export async function recordHeatFallback(root: string, entry: HeatFallbackRecord): Promise<void> {
  if (entry.count <= 0) return;
  const cutoff = Date.now() - 24 * 60 * 60_000;
  await writeStateArray(root, 'heat-fallbacks.json', [...readHeatFallbacks(root).filter(item => Date.parse(item.at) >= cutoff), entry]);
}
export function heatFallbacksInLastHour(entries: readonly HeatFallbackRecord[], now = Date.now()): number {
  const cutoff = now - 60 * 60_000;
  return entries.reduce((sum, entry) => Date.parse(entry.at) >= cutoff && Date.parse(entry.at) <= now ? sum + entry.count : sum, 0);
}

/** GY-4324: a loop host probe older than 10 minutes is reported as stale in lead status. */
export const staleHostReadingMs = 10 * 60_000;

/** Master status's remote shard summary over the last 20 trials, or the loop's latest recorded host probes when no trial has run yet. */
export function remoteShardSummary(runs: readonly RemoteShardRun[], probes?: readonly HostProbe[], listed?: ReadonlySet<string>, factoriesByMachine?: ReadonlyMap<string, readonly string[]>, now = Date.now()) {
  const nonLocalProbes = probes?.filter(probe => !probe.local) ?? [];
  if (!runs.length && !nonLocalProbes.length) return null;
  const shards = runs.reduce((sum, run) => sum + run.shards + (run.e2e?.cases ?? 0), 0), remote = runs.reduce((sum, run) => sum + run.remote + (run.e2e?.remote ?? 0), 0);
  const walls = runs.map(run => run.wallMs).sort((a, b) => a - b), latest = runs.at(-1) ?? null;
  const peaks = runs.map(run => run.celsius).filter((value): value is number => value !== null);
  const cleanReason = (name: string, reason?: string) => reason && listed?.has(machineName(name)) ? stripHostAdd(reason) : reason;
  const rawHosts = probes
    ? nonLocalProbes.map(probe => {
      const reason = cleanReason(probe.host, probe.reason), factories = mergeFactories(probe.factories, factoriesByMachine?.get(machineName(probe.host)));
      const parsedAt = probe.at ? Date.parse(probe.at) : NaN;
      const stale = Number.isFinite(parsedAt) && now - parsedAt > staleHostReadingMs;
      return { name: probe.host, away: probe.away, ...(reason ? { reason } : {}), celsius: probe.celsius, ...(probe.limit === undefined ? {} : { limit: probe.limit }), ...(probe.sensor ? { sensor: probe.sensor } : {}), readAt: probe.at ?? null, ...(stale ? { stale: true } : {}), state: stale ? 'stale' : probe.away ? 'away' : 'ready', ...(factories.length ? { factories } : {}) };
    })
    : latest!.hosts.map(host => {
      const reason = cleanReason(host.name, host.reason), factories = mergeFactories(factoriesByMachine?.get(machineName(host.name)));
      return { ...host, ...(reason ? { reason } : {}), state: host.away ? 'away' : 'ready', ...(factories.length ? { factories } : {}) };
    });
  const byMachine = new Map<string, (typeof rawHosts)[number] & { factories?: string[] }>();
  for (const host of rawHosts) {
    const key = machineName(host.name), prev = byMachine.get(key);
    const factories = mergeFactories(prev?.factories, 'factories' in host ? host.factories : undefined);
    byMachine.set(key, { ...(prev && (!prev.away || host.away) ? prev : host), ...(factories.length ? { factories } : {}) });
  }
  return {
    trials: runs.length,
    shardsRemote: `${shards ? Math.round(remote / shards * 100) : 0}%`,
    trialWallSeconds: latest ? { median: Math.round(walls[Math.floor((walls.length - 1) / 2)]! / 1000), latest: Math.round(latest.wallMs / 1000) } : { median: 0, latest: 0 },
    queuedWhileHostIdle: runs.reduce((sum, run) => sum + run.queuedWhileIdle, 0),
    peakCelsius: latest ? { host: latest.host, celsius: peaks.length ? Math.max(...peaks) : null } : { host: '', celsius: null },
    hosts: [...byMachine.values()],
    latest: latest ? { run: latest.label ?? 'merge trial', shards: latest.shards, remote: latest.remote } : { run: 'none', shards: 0, remote: 0 },
  };
}

/** Attention lines for hosts with outdated, errored, per-install-pool, memory-capped, or rootless-migrated shims. */
export const outdatedShimAttention = (probes: readonly Pick<HostProbe, 'host' | 'away' | 'update' | 'updateError' | 'older' | 'perInstallPool' | 'memoryCapped' | 'e2eLocal' | 'migrated' | 'login'>[], listed?: ReadonlySet<string>) => {
  const seen = new Set<string>();
  return probes.flatMap(probe => {
    const key = machineName(probe.host);
    if (seen.has(key)) return [];
    seen.add(key);
    const isListed = listed?.has(key) ?? false, subject = `host ${probe.host}`, add = hostAddCommand(probe.host, probe.login);
    if (probe.away && probe.update) {
      return [{ subject, text: `${probe.host} takes no trial shards: its graphyard-host-shim is older than this release`, next: isListed ? `Update the helper on ${key}` : `Run ${add}` }];
    }
    if (!probe.away && probe.updateError) {
      const next = isMissingSignersUpdateError(probe.updateError) ? `Run mainworks host add ${hostLoginTarget(probe.host, probe.login)} once (sudo asked once)`
        : isListed ? `Fix the helper update error on ${key}; the loop retries hourly` : `Run ${add}`;
      const caveats = [probe.perInstallPool ? 'with the old per-install trial-slots pool' : '', probe.memoryCapped ? 'still memory-capped' : ''].filter(Boolean).join(', ');
      return [{ subject, text: `${probe.host} keeps taking shards${caveats ? ` (${caveats})` : ''} but did not take this release's helper: ${probe.updateError}`, next }];
    }
    if (!probe.away && (probe.older || probe.perInstallPool || probe.memoryCapped)) {
      const notes = [probe.perInstallPool ? 'per-install trial-slots pool' : '', probe.memoryCapped ? 'still memory-capped' : ''].filter(Boolean).join(', ');
      const detail = `${probe.host} runs an older helper${notes ? ` (${notes})` : ''}${probe.e2eLocal ? ', so its e2e cases run on this machine' : ''}`;
      return [{ subject, text: isListed ? detail : `${detail}: run ${add} to update it`, next: isListed ? `The loop updates the helper on ${key} automatically when supported` : `Run ${add}` }];
    }
    if (!probe.away && probe.migrated && !isListed) {
      return [{ subject, text: `${probe.host}: updated without sudo (running current helper)`, next: 'No owner action needed; helper updates automatically without sudo' }];
    }
    return [];
  });
};

export const benchedHostAttention = (probes: readonly Pick<HostProbe, 'host' | 'bench'>[]) => probes.flatMap(probe =>
  probe.bench ? [{
    subject: `host ${probe.host}`,
    text: `${probe.host} is benched: ${probe.bench.image ? `missing image ${probe.bench.image}` : probe.bench.reason}`,
    next: `Send or rebuild ${probe.bench.image ?? 'the trial base image'} on ${probe.host}; the bench clears after 30 minutes`,
  }] : []);

export const connectionResetAttention = (runs: readonly RemoteShardRun[]) => (runs.at(-1)?.hosts ?? []).filter(host => host.away && /connection reset|kex_exchange_identification/i.test(host.reason ?? '')).map(host =>
  ({ subject: `host ${host.name}`, text: `${host.name} takes no trial shards: it reset the SSH connection`, next: `Check that sshd is running on ${host.name}; the next trial tries it again` }));

export function zeroRemoteShareAttention(runs: readonly RemoteShardRun[], probes?: readonly Pick<HostProbe, 'host' | 'local' | 'away'>[]) {
  const large = runs.filter(run => !run.label && run.shards > 10);
  if (large.length < 2) return [];
  const [previous, latest] = large.slice(-2) as [RemoteShardRun, RemoteShardRun];
  if (previous.remote > 0 || latest.remote > 0) return [];
  const readyNames = new Set(probes
    ? probes.filter(probe => !probe.local && !probe.away).map(probe => probe.host)
    : latest.hosts.filter(host => host.name !== latest.host && (!host.away || host.freeCores > 0)).map(host => host.name));
  if (!readyNames.size) return [];
  const reasons = [...new Set([...latest.hosts, ...previous.hosts].filter(host => readyNames.has(host.name) && host.reason).map(host => `${host.name}: ${host.reason}`))];
  const detail = reasons.length ? reasons.join('; ')
    : latest.hosts.some(host => readyNames.has(host.name) && host.celsius !== null && host.celsius >= (host.limit ?? trialHotCelsius)) ? 'every ready host was at or above its heat limit'
      : 'no shard was placed remotely';
  return [{
    subject: 'remote shards',
    text: `The last two merge trials (${previous.shards} and ${latest.shards} shards) placed 0 shards on ready hosts: ${detail}`,
    next: 'Inspect the host helper and placement reason above; this clears on the next merge trial that runs a shard remotely',
  }];
}

const catalogHarness = `\${GRAPHYARD_WARM_DIR:-${warmDirectory}}/harness`;

async function catalogImage(input: { root: string; commit: string; baseTip?: string; image: string; run: ChildRun; deadline: number; version: 'v1' | 'v2' }): Promise<string> {
  const local = localRunner(input.run, input.deadline);
  const warm = input.version === 'v1' ? await ensureWarmImageV1({ ...input, sha: input.commit })
    : input.baseTip ? await selectWarmImage({ ...input, sha: input.commit }) : (await ensureWarmImage(input)).tag;
  const source = fileURLToPath(new URL('../..', import.meta.url));
  const release = await local('git', ['-C', source, 'rev-parse', 'HEAD']).catch(() => randomUUID());
  const key = createHash('sha256').update(`${await imageId(local, input.image)}\n${release}`).digest('hex');
  const { hash } = await lockfileHash(local, input.root, input.commit);
  const tag = warmImageTag(key, hash, input.version === 'v1' ? undefined : parseWarmImageTag(warm)?.commit ?? input.commit);
  return withHostLock(imageLock, async () => {
    if (await hasImage(local, tag)) return tag;
    const tar = `tar -cf - -C ${shellQuote(source)} src bin scripts/e2e-shard.mjs package.json -C ${shellQuote(dirname(harnessModules))} ${shellQuote(basename(harnessModules))}`;
    await runBuildContainer(local, 'mainworks-catalog', warm, tar, `mkdir -p ${warmDirectory}/harness && tar -xf - -C ${warmDirectory}/harness && chmod -R a+rX ${warmDirectory}/harness`,
      name => commitWarmContainer(local, ['--change', `ENV GRAPHYARD_WARM_DIR=${warmDirectory}`, name, tag]));
    await pruneWarmImageFamily(tag, local);
    return tag;
  }, { holder: 'a warm catalog image build' });
}

export async function catalogHosts(input: { root: string; commit: string; baseTip?: string; run: ChildRun; deadline: number; screenshots?: boolean; image?: string;
  hosts?: readonly string[]; read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; signal?: AbortSignal }) {
  const targets = input.hosts ?? await shardHosts(), transport = shardSshSession(input.run), image = input.image ?? trialImage();
  const read = (named: readonly string[]) => readRemoteHosts(named, input.run, transport, input.read);
  const readings = targets.length ? await rereadHotHosts(await read(targets), read, { delayMs: input.heatRereadMs, sleep: input.heatSleep, signal: input.signal }) : [];
  const session = remoteShardSession({ root: input.root, sha: input.commit, image, run: input.run, deadline: input.deadline, signal: input.signal, transport, hosts: readings,
    warm: version => catalogImage({ root: input.root, commit: input.commit, baseTip: input.baseTip, image, run: input.run, deadline: input.deadline, version }) });
  return {
    readings,
    hosts: readings.filter(reading => underHeatLimit(reading) && supportsNetworkedE2e(reading.verbs)),
    run: async (host: string, index: number, cases: readonly string[]): Promise<TrialE2eCase[]> => {
      const files = cases.map(proof => `e2e/cases/${proof.slice(4)}.json`), reading = readings.find(entry => entry.name === host);
      const ended = await session.run(host, index, files, (list, records) => ['sh', '-c', `exec node --import "${catalogHarness}/node_modules/tsx/dist/loader.mjs" "${catalogHarness}/scripts/e2e-shard.mjs" "$@"`, 'sh', list, records, String(remainingMs(input.deadline)), ...(input.screenshots ? ['screenshots'] : [])], Math.max(1, Math.floor(reading?.cores ?? 1)), 'run-e2e');
      if (ended.verdictError) return cases.map(proof => ({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: ended.verdictError! }));
      return ended.records.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as TrialE2eCase);
    },
    close: () => session.close(),
  };
}

export async function hostableTrialCase(worktree: string, name: string, read?: (path: string) => Promise<string>): Promise<boolean> {
  if (name === featureMapCaseId) return false;
  const readSource = read ?? (file => readFile(join(worktree, file), 'utf8'));
  let definition: Awaited<ReturnType<typeof loadCase>>['definition'];
  try {
    definition = read ? parseCase(`e2e/cases/${name}.json`, await readSource(`e2e/cases/${name}.json`)) : (await loadCase(worktree, `e2e/cases/${name}.json`)).definition;
  } catch { return false; }
  if (definition.environment !== localEnvironment || definition.secrets.length || definition.tags.some(tag => tag === 'compose' || tag === 'fixture' || tag === 'sandbox')) return false;
  const declared = read ? declaredServeFromText(await readSource('graphyard.json').catch(() => null)) : declaredServe(worktree);
  const application = declared.applications.find(entry => entry.id === declared.bindings[name]) ?? (declared.serve ? null : declared.applications.length === 1 ? declared.applications[0]! : null);
  if (application?.kind === 'compose') return false;
  const runs = definition.steps.flatMap(step => step.kind === 'command' ? [step.run] : []).join('\n');
  const named = [...new Set(runs.match(/tests\/[\w./-]+\.[cm]?[jt]s/g) ?? [])];
  return !localOnlyTestPattern.test(runs) && caseTestsRemoteable(named, readSource);
}

export async function trialE2eOnHosts(input: { root: string; commit: string; baseTip?: string; proofs: readonly string[]; run: ChildRun; deadline: number; image?: string;
  hosts: readonly string[]; read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; signal?: AbortSignal }) {
  const here: string[] = [], faults: string[] = [], cases: TrialE2eCase[] = [];
  const remote = await catalogHosts({ ...input, screenshots: true });
  try {
    const ready = [...remote.hosts].sort((a, b) => realFreeCores(b) - realFreeCores(a));
    if (!ready.length) return { cases, here: [...input.proofs], faults };
    const groups = ready.map(() => [] as string[]);
    input.proofs.forEach((proof, index) => groups[index % ready.length]!.push(proof));
    await Promise.all(groups.map(async (group, index) => {
      if (!group.length) return;
      const host = ready[index]!.name;
      try {
        const ran = await remote.run(host, index + 1, group);
        for (const proof of group) {
          const entry = ran.find(result => result.proof === proof);
          if (!entry || entry.hostFailure) { here.push(proof); faults.push(`${proof} on ${host}: ${entry?.failingStep ?? 'no result came back'}`); }
          else cases.push({ ...entry, host });
        }
      } catch (error) {
        here.push(...group);
        faults.push(`${group.join(', ')} on ${host}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    return { cases, here, faults };
  } finally { await remote.close().catch(() => {}); }
}
