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
 * local-only test file never reaches a host, which could not run it. A host that throws
 * `HostDroppedError` takes no more shards this trial and its shard is
 * re-queued first. `stopped` ends placement once a shard ended the trial; running shards are awaited.
 */
export async function runShardsOnHosts<R>(input: { count: number; hosts: readonly PlacedHost<R>[]; breadth: number; run: (host: PlacedHost<R>, index: number) => Promise<void>; stopped?: () => boolean; pinned?: readonly boolean[] }): Promise<ShardPlacement> {
  const queue = Array.from({ length: input.count }, (_, index) => index), ran: string[] = [], dropped = new Set<string>(), busy = new Set<string>();
  const running = new Map(input.hosts.map(host => [host.name, 0]));
  const inFlight = new Set<Promise<void>>();
  let queuedWhileIdle = 0, failure: { error: unknown } | null = null;
  // GY-3588: this machine is always usable up to its room; its launcher holds each container start while a sensor is hot.
  const usable = (host: PlacedHost<R>) => host === input.hosts[0] || !dropped.has(host.name) && !busy.has(host.name) && underHeatLimit(host.reading);
  const left = (host: PlacedHost<R>) => realFreeCores(host.reading) - running.get(host.name)! * input.breadth;
  const pick = (index: number) => {
    const open = input.hosts.filter(host => usable(host) && (!input.pinned?.[index] || host === input.hosts[0]) && running.get(host.name)! < host.room);
    // GY-3609: another machine with room comes first; this machine's heat is what slows a trial.
    const others = open.filter(host => host !== input.hosts[0]);
    return (others.length ? others : open).reduce<PlacedHost<R> | undefined>((best, host) => !best || left(host) > left(best) ? host : best, undefined);
  };
  const start = (host: PlacedHost<R>, index: number) => {
    running.set(host.name, running.get(host.name)! + 1);
    const flight: Promise<void> = input.run(host, index).then(() => { ran[index] = host.name; busy.clear(); }, error => {
      if (error instanceof HostBusyError && host !== input.hosts[0]) { busy.add(host.name); queue.unshift(index); }
      else if (error instanceof HostDroppedError && host !== input.hosts[0]) { dropped.add(host.name); busy.clear(); queue.unshift(index); }
      else failure ??= { error };
    }).finally(() => { running.set(host.name, running.get(host.name)! - 1); inFlight.delete(flight); });
    inFlight.add(flight);
  };
  while (queue.length || inFlight.size) {
    if (queue.length && !failure && !input.stopped?.()) {
      const host = pick(queue[0]!);
      if (host) { start(host, queue.shift()!); continue; }
      // A pinned shard can only queue behind this machine's room; only a free-roaming shard that
      // waited while a usable host idled counts as a placement wait.
      if (!input.pinned?.[queue[0]!] && input.hosts.some(other => usable(other) && running.get(other.name) === 0)) queuedWhileIdle++;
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

/** The name of this checkout's mirror on a host (~/.graphyard/mirrors/NAME.git): one per checkout this install trials from. */
export const mirrorName = (root: string) => `${createHash('sha1').update(root).digest('hex').slice(0, 8)}-${basename(root).replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 100);
/** GY-3627 / GY-4164: warm image directories under /home/node (owned by uid 1000 in every node-based trial image). */
const warmDepsDirectory = '/home/node/deps';
const warmDirectory = '/home/node/warm';
const warmCompileCacheDirectory = `${warmDirectory}/compile-cache`;
/** GY-3914: warm-image builds run dependency installation and build steps unprivileged with all capabilities dropped. */
const warmBuildDockerFlags = () => {
  const cpus = allowedCpus();
  return `--user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges${cpus ? ` --cpuset-cpus=${cpus}` : ''}`;
};
/** GY-3936: the test database checks a new warm image must pass before it is tagged; an image without the package passes. */
const warmDatabaseChecks = [
  { command: 'postgres --version', script: '"$bin/postgres" --version' },
  { command: 'postgres start-and-stop', script: 'd=$(mktemp -d) && "$bin/initdb" -D "$d/data" -U check --auth=trust --no-sync >/dev/null && "$bin/pg_ctl" -D "$d/data" -o "-c listen_addresses= -k $d" -w -t 60 start >/dev/null && "$bin/pg_ctl" -D "$d/data" -w stop >/dev/null' },
].map(check => ({ ...check, script: `bin=; for d in ${warmDepsDirectory}/node_modules/@embedded-postgres/*/native/bin /deps/node_modules/@embedded-postgres/*/native/bin; do if [ -x "$d/postgres" ]; then bin=$d; fi; done; [ -n "$bin" ] || exit 0; ${check.script}` }));

/** GY-4139: BuildKit's containerd GC can drop a commit lease mid-diff; retry once under the host image lock. */
const isWarmCommitLeaseError = (error: unknown) => {
  const detail = error as { stderr?: unknown; message?: string } | null;
  const text = `${String(detail?.stderr ?? '')}\n${detail?.message ?? String(error)}`;
  return /\bNotFound\b.*\blease does not exist\b|\blease does not exist\b.*\bnot found\b/i.test(text);
};

async function commitWarmContainer(local: (command: string, args: string[]) => Promise<string>, args: string[]) {
  await withHostLock(imageLock, async () => {
    try { await local('docker', ['commit', ...args]); }
    catch (error) {
      if (!isWarmCommitLeaseError(error)) throw error;
      await local('docker', ['commit', ...args]);
    }
  }, { holder: 'a warm test image commit' });
}

/**
 * GY-3936: commit the build container `name` and tag it `tag` only once the test database starts inside it;
 * an image that fails is removed untagged, with an error naming the failing command.
 */
async function commitCheckedWarmImage(local: (command: string, args: string[]) => Promise<string>, name: string, tag: string, changes: string[] = []) {
  const candidate = `graphyard-warm-check:${randomUUID().slice(0, 12)}`;
  await commitWarmContainer(local, [...changes, name, candidate]);
  try {
    for (const check of warmDatabaseChecks) {
      const runner = `${name}-check`;
      try { await local('docker', ['run', '--rm', '--name', runner, ...warmBuildDockerFlags().split(' '), '--entrypoint', '/bin/sh', candidate, '-c', check.script]); }
      catch (error) {
        const failed = error as { stderr?: unknown; message?: string };
        throw new Error(`the new warm image failed \`${check.command}\`, so it was not used: ${(String(failed.stderr ?? '').trim() || String(failed.message ?? error)).slice(-300)}`);
      }
    }
    await local('docker', ['tag', candidate, tag]);
  } finally { await local('docker', ['image', 'rm', candidate]).catch(() => {}); }
}

/** The warm image for a trial image's digest, a lockfile's hash (`none` without one), and the commit it was built from. */
export const warmImageTag = (digest: string, lockHash: string, commit?: string) =>
  `graphyard-warm:${digest.replace(/^sha256:/, '').slice(0, 12)}-${lockHash.slice(0, 12)}${commit ? `-${commit.slice(0, 12)}` : ''}`;

/** Parse a `graphyard-warm:` tag into its trial image digest prefix, lockfile hash (or `none`), and commit prefix (if tagged with one). */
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

/**
 * GY-3627: after a new warm image is built, keep the two newest of its trial image and lockfile (Docker
 * lists newest first) and remove the older ones a running trial does not use, never forced.
 */
async function pruneWarmImageFamily(tag: string, local: (command: string, args: string[]) => Promise<string>) {
  const family = tag.slice(0, tag.lastIndexOf('-') + 1), inUse = await warmImagesInUse();
  const images = (await local('docker', ['images', 'graphyard-warm', '--format', '{{.Repository}}:{{.Tag}}']).catch(() => ''))
    .split('\n').map(line => line.trim()).filter(image => image.startsWith(family) && image !== tag);
  for (const image of images.slice(1)) if (!inUse.has(image)) await local('docker', ['image', 'rm', image]).catch(() => {});
}

const buildingWarmImages = new Map<string, Promise<{ tag: string; built: boolean }>>();
const buildingWarmImagesV1 = new Map<string, Promise<string>>();

/**
 * GY-3932: `npm ci --ignore-scripts` (GY-3914) skips embedded-postgres's postinstall, which links its
 * versioned native libraries (libicui18n.so.60 to libicui18n.so.60.2); without them Postgres cannot start
 * in a shard on a test machine. This fixed step, run in the install's directory, makes those links.
 */
export const linkNativeLibraries = `node -e 'const fs = require("fs"), path = require("path"), root = "node_modules/@embedded-postgres";
for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
  const dir = path.join(root, name), list = path.join(dir, "native", "pg-symlinks.json");
  for (const link of fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, "utf8")) : []) try { fs.symlinkSync(path.basename(link.source), path.join(dir, link.target)); } catch {}
}'`;
/** A warm image's lockfile hash; the salt retires images built before linkNativeLibraries, whose Postgres cannot start. */
export const warmLockHash = (lock: string) => createHash('sha256').update(lock).update('\nnative-links').digest('hex');
const lockfileHash = async (local: (command: string, args: string[]) => Promise<string>, root: string, commit: string) => {
  const lock = await local('git', ['-C', root, 'show', `${commit}:package-lock.json`]).catch(() => null);
  return { lock, hash: lock === null ? 'none' : warmLockHash(lock) };
};

/**
 * GY-3804: build the pre-GY-3627 2-part warm image `(image digest, lockfile hash)` for compute hosts
 * whose helper speaks `receive-image:1` and `prepare-run:1` without version 2.
 */
async function ensureWarmImageV1(input: { root: string; sha: string; image: string; run: ChildRun; deadline: number }): Promise<string> {
  const remaining = () => Math.max(1_000, input.deadline - Date.now());
  const local = async (command: string, args: string[]) => String(await input.run(command, args, { timeoutMs: remaining() })).trim();
  const digest = await local('docker', ['image', 'inspect', '--format', '{{.Id}}', input.image]);
  const { lock, hash } = await lockfileHash(local, input.root, input.sha);
  const tag = warmImageTag(digest, hash);
  if (await local('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]).then(() => true, () => false)) return tag;
  const active = buildingWarmImagesV1.get(tag);
  if (active) return active;
  const build = withHostLock(imageLock, async (): Promise<string> => {
    if (await local('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]).then(() => true, () => false)) return tag;
    if (lock === null) { await local('docker', ['tag', input.image, tag]); return tag; }
    const name = `graphyard-warm-${randomUUID().slice(0, 8)}`, install = `mkdir -p ${warmDepsDirectory} && cd ${warmDepsDirectory} && tar -xf - && HOME=/tmp npm ci --ignore-scripts --no-audit --no-fund >/dev/null && ${linkNativeLibraries} && ([ -w /deps ] && ln -sfn ${warmDepsDirectory}/node_modules /deps/node_modules || true)`;
    try {
      await local('sh', ['-c', `set -o pipefail 2>/dev/null; git -C ${shellQuote(input.root)} archive ${shellQuote(input.sha)} package.json package-lock.json | docker run -i --name ${name} ${warmBuildDockerFlags()} --entrypoint /bin/sh ${shellQuote(input.image)} -c ${shellQuote(install)}`]);
      await commitCheckedWarmImage(local, name, tag, ['--change', `ENV GRAPHYARD_DEPS_DIR=${warmDepsDirectory}`]);
    } finally { await local('docker', ['rm', '-f', name]).catch(() => {}); }
    return tag;
  }, { holder: 'a warm test image build' });
  buildingWarmImagesV1.set(tag, build);
  try { return await build; } finally { buildingWarmImagesV1.delete(tag); }
}

/**
 * GY-3627: build the warm image at most once for `(image, lockfile, commit)`, holding `/deps/node_modules`,
 * that commit's `dist/cli.mjs` and `dist/server.mjs`, and a filled Node compile cache pointed at by
 * `NODE_COMPILE_CACHE`. Concurrent callers for the same tag share the single build.
 * GY-4077: warm builds and commits take the host image lock used by deploys and image sends.
 */
export async function ensureWarmImage(input: { root: string; commit: string; image: string; run: ChildRun; deadline: number }): Promise<{ tag: string; built: boolean }> {
  const remaining = () => Math.max(1_000, input.deadline - Date.now());
  const local = async (command: string, args: string[]) => String(await input.run(command, args, { timeoutMs: remaining() })).trim();
  const digest = await local('docker', ['image', 'inspect', '--format', '{{.Id}}', input.image]);
  const { lock, hash } = await lockfileHash(local, input.root, input.commit);
  const tag = warmImageTag(digest, hash, input.commit);
  if (await local('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]).then(() => true, () => false)) return { tag, built: false };
  const active = buildingWarmImages.get(tag);
  if (active) return active;
  const build = withHostLock(imageLock, async (): Promise<{ tag: string; built: boolean }> => {
    // Another install may have finished this tag while we waited for its export.
    if (await local('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]).then(() => true, () => false)) return { tag, built: false };
    const hasBuiltEntry = await local('git', ['-C', input.root, 'cat-file', '-e', `${input.commit}:bin/built-entry.mjs`]).then(() => true, () => false);
    if (lock === null && !hasBuiltEntry) {
      await local('docker', ['tag', input.image, tag]);
      await pruneWarmImageFamily(tag, local);
      return { tag, built: true };
    }
    const name = `graphyard-warm-${randomUUID().slice(0, 8)}`;
    const script = [
      'set -e',
      'export HOME=/tmp',
      `mkdir -p ${warmDepsDirectory} ${warmDirectory}/build ${warmDirectory}/dist ${warmCompileCacheDirectory}`,
      `cd ${warmDirectory}/build && tar -xf -`,
      `if [ -f package-lock.json ]; then cp package.json package-lock.json ${warmDepsDirectory}/ && (cd ${warmDepsDirectory} && npm ci --ignore-scripts --no-audit --no-fund >/dev/null && ${linkNativeLibraries}) && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/build/node_modules && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/node_modules && ([ -w /deps ] && ln -sfn ${warmDepsDirectory}/node_modules /deps/node_modules || true); fi`,
      `if [ -f bin/built-entry.mjs ] && [ -d node_modules ]; then node bin/built-entry.mjs && mv dist/cli.mjs ${warmDirectory}/dist/cli.mjs && mv dist/server.mjs ${warmDirectory}/dist/server.mjs && ln -s ${warmDirectory}/dist/cli.mjs dist/cli.mjs && ln -s ${warmDirectory}/dist/server.mjs dist/server.mjs && printf '%s\\n' ${shellQuote(input.commit)} > ${warmDirectory}/commit && chmod -R a+rX ${warmDirectory} && chmod 777 ${warmCompileCacheDirectory} && NODE_COMPILE_CACHE=${warmCompileCacheDirectory} node bin/graphyard.mjs --help >/dev/null; fi`,
      `rm -rf ${warmDirectory}/build`,
    ].join(' && ');
    try {
      await local('sh', ['-c', `set -o pipefail 2>/dev/null; git -C ${shellQuote(input.root)} archive ${shellQuote(input.commit)} | docker run -i --name ${name} ${warmBuildDockerFlags()} --entrypoint /bin/sh ${shellQuote(input.image)} -c ${shellQuote(script)}`]);
      await commitCheckedWarmImage(local, name, tag, [
        '--change', `ENV GRAPHYARD_WARM_DIR=${warmDirectory}`,
        '--change', `ENV GRAPHYARD_DEPS_DIR=${warmDepsDirectory}`,
        '--change', `ENV NODE_COMPILE_CACHE=${warmCompileCacheDirectory}`,
      ]);
    } finally { await local('docker', ['rm', '-f', name]).catch(() => {}); }
    await pruneWarmImageFamily(tag, local);
    return { tag, built: true };
  }, { holder: 'a warm test image build' });
  buildingWarmImages.set(tag, build);
  try { return await build; } finally { buildingWarmImages.delete(tag); }
}

/**
 * GY-3627: choose the warm image for a trial of `sha` (on `baseTip`, if given): an exact match for
 * `baseTip`, else the newest existing warm image for the same trial image digest and lockfile hash
 * (so a trial whose base is newer than any image reuses the newest one and rebuilds what differs),
 * else build one once for the base (or `sha` when the candidate changed the lockfile).
 */
async function selectWarmImage(input: { root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number }): Promise<string> {
  const remaining = () => Math.max(1_000, input.deadline - Date.now());
  const local = async (command: string, args: string[]) => String(await input.run(command, args, { timeoutMs: remaining() })).trim();
  const digest = await local('docker', ['image', 'inspect', '--format', '{{.Id}}', input.image]);
  const { lock, hash } = await lockfileHash(local, input.root, input.sha);
  const prefix = warmImageTag(digest, hash);
  if (input.baseTip) {
    const exact = warmImageTag(digest, hash, input.baseTip);
    if (await local('docker', ['image', 'inspect', '--format', '{{.Id}}', exact]).then(() => true, () => false)) return exact;
  }
  const existing = (await local('docker', ['images', 'graphyard-warm', '--format', '{{.Repository}}:{{.Tag}}']).catch(() => ''))
    .split('\n').map(line => line.trim()).filter(tag => tag.startsWith(`${prefix}-`));
  if (existing.length) {
    const target = input.baseTip ?? input.sha;
    for (const tag of existing) {
      const parsed = parseWarmImageTag(tag);
      if (parsed?.commit && await local('git', ['-C', input.root, 'merge-base', '--is-ancestor', parsed.commit, target]).then(() => true, () => false)) return tag;
    }
    return existing[0]!;
  }
  let commit = input.sha;
  if (input.baseTip) {
    const baseLock = await lockfileHash(local, input.root, input.baseTip);
    if (baseLock.lock === lock) commit = input.baseTip;
  }
  return (await ensureWarmImage({ root: input.root, commit, image: input.image, run: input.run, deadline: input.deadline })).tag;
}

/**
 * GY-3627: build the warm image once for a verified commit and push it to every ready compute host,
 * so each ready host holds it before any trial places a shard there.
 */
export async function warmCommitOnHosts(input: {
  root: string; commit: string; image?: string; hosts?: readonly string[];
  read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>;
  run: ChildRun; deadline?: number;
}): Promise<{ tag: string; built: boolean; pushed: string[]; failed: { host: string; reason: string }[] }> {
  const deadline = input.deadline ?? Date.now() + 10 * 60_000;
  const remaining = () => Math.max(1_000, deadline - Date.now());
  const image = input.image ?? trialImage();
  const built = await ensureWarmImage({ root: input.root, commit: input.commit, image, run: input.run, deadline });
  const targets = input.hosts ? [...input.hosts] : await shardHosts();
  if (!targets.length) return { ...built, pushed: [], failed: [] };
  const transport = shardSshSession(input.run);
  const pushed: string[] = [], failed: { host: string; reason: string }[] = [];
  let v1Tag: Promise<string> | null = null;
  try {
    const readings = (await (input.read ?? ((named, shared) => readShardHosts(named, input.run, availableParallelism(), shared)))(targets, transport)).slice(1);
    await Promise.all(readings.filter(reading => !reading.away).map(async reading => {
      try {
        const tag = supportsWarmImageV2(reading.verbs)
          ? built.tag
          : await (v1Tag ??= ensureWarmImageV1({ root: input.root, sha: input.commit, image, run: input.run, deadline }));
        await transport.session(reading.name, words => sendInTurn(reading.name, () => input.run('sh', ['-c', `set -o pipefail 2>/dev/null; docker save ${shellQuote(tag)} | ${['ssh', ...words, `receive-image ${tag}`].map(shellQuote).join(' ')}`], { timeoutMs: remaining() })));
        pushed.push(reading.name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.push({ host: reading.name, reason: message.slice(-300) });
      }
    }));
  } finally { await transport.close(); }
  return { ...built, pushed, failed };
}

/**
 * GY-4053: an image's `docker save` to a host, and the host's `docker load` (the coordinator's own when it is a host),
 * hold the host's image lock for that command only, so a deploy build's export and an image send take turns on one Docker.
 * Waiting is no host fault: the send's timeout starts once it holds the lock.
 */
const sendInTurn = <T>(target: string, work: () => T | Promise<T>, onWait?: (reason: string | null) => unknown) => {
  let waited = false;
  return withHostLock(imageLock, async () => { if (waited) await onWait?.(null); return work(); }, {
    holder: `a warm image send to ${target}`,
    onWait: holder => { waited = true; return onWait?.(`Sending the warm image to ${target} waits for ${holder} to finish`); },
  });
};

/** GY-3745: where a running trial marks the warm image it uses (`TAG.PID.ID`, removed when it ends): the leftovers sweep keeps those images while PID lives. */
export const warmInUseDirectory = (home = homedir()) => join(home, '.graphyard', 'warm-in-use');

/**
 * One trial's remote hosts. The warm image — the trial image with the commit's locked dependencies
 * in /deps, its built CLI/server entries in /warm/dist and a filled compile cache in /warm/compile-cache —
 * is built once on this machine, so hosts never need the network. Each host is made ready once through
 * the shim: `prepare-run` answers what it lacks — the commit, sent as a pack of only what its mirror
 * lacks, or the warm image, sent once per tag — then clones the commit into a run directory. Shards run
 * there through the shim's `run-shard`; `close` cleans every run directory.
 */
export function remoteShardSession(input: { root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number; signal?: AbortSignal; transport?: ShardSshSession; hosts?: readonly Pick<HostReading, 'name' | 'verbs' | 'hotCelsiusOverride'>[]; /** GY-3907: the image every host runs, in place of the trial's warm image, in the form the host's helper takes. */ warm?: (version: 'v1' | 'v2') => Promise<string>;
  /** GY-4053: hears what an image send waits for when it starts waiting for the host's image lock, and null once it holds it. */ onWait?: (reason: string | null) => unknown; hostsFile?: string;
  /** GY-4198: silence bound before a remote shard with no CPU use and no new output is dropped (default: 3 minutes). */ silenceMs?: number;
  /** GY-4198: how often a quiet remote shard checks host CPU use. */ silencePollMs?: number;
  /** GY-4198: host reading used to check whether a quiet shard's host is using CPU. */ readHost?: (target: string) => Promise<HostReading | null>;
  /** GY-4198: one loop line when a silent remote shard is dropped. */ onLog?: (line: string) => void }) {
  const repo = mirrorName(input.root);
  const remaining = () => Math.max(1_000, input.deadline - Date.now());
  const local = async (command: string, args: string[]) => String(await input.run(command, args, { timeoutMs: remaining() })).trim();
  const transport = input.transport ?? shardSshSession(input.run);
  const verbsByHost = new Map((input.hosts ?? []).map(host => [host.name, host.verbs]));
  const hotOverrideByHost = new Map((input.hosts ?? []).flatMap(host => host.hotCelsiusOverride !== undefined ? [[host.name, host.hotCelsiusOverride] as const] : []));
  const hotOverride = (target: string) => {
    const override = hotOverrideByHost.get(target);
    return override !== undefined && supportsHeatLimit(verbsByHost.get(target)) ? { hotCelsius: override } : {};
  };
  /** GY-4160: record a missing-image or pull-denied fault on `target` by benching it with a one-line reason naming the image. */
  const noteMissingImage = async (target: string, output: string) => {
    const missing = missingImageFault(output);
    if (!missing) return null;
    await benchHost(target, `${target}: ${missing.reason}`, { ...(missing.image ? { image: missing.image } : {}), file: input.hostsFile }).catch(() => {});
    return missing;
  };
  /** One shim verb on `target`, with `source`'s output as its input; any failure turns the host away. */
  const shim = async (target: string, verb: string, source?: string) => {
    try {
      return await transport.session(target, async words => {
        const piped = () => input.run('sh', ['-c', `set -o pipefail 2>/dev/null; ${source} | ${['ssh', ...words, verb].map(shellQuote).join(' ')}`], { timeoutMs: remaining() });
        return String(!source ? await input.run('ssh', [...words, verb], { timeoutMs: remaining() })
          : source.startsWith('docker save ') ? await sendInTurn(target, piped, input.onWait) : await piped());
      });
    } catch (error) {
      const failed = error as { stderr?: unknown; message?: string; timedOut?: boolean };
      if (failed.timedOut && verb.startsWith('run-check ')) throw error;
      const detail = (String(failed.stderr ?? '').trim() || String(failed.message ?? error)).slice(-500);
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
    // GY-3936: a warm image that could not be built or failed its test database check turns the host away, so its shards run here.
    const image = await warmImage(version).catch(error => { throw new HostDroppedError(target, error instanceof Error ? error.message : String(error)); });
    for (let step = 0; step < 3; step++) {
      const answer = (await shim(target, `prepare-run ${repo} ${input.sha} ${image}`)).trim().split('\n').at(-1) ?? '';
      if (answer.startsWith('run ')) return answer.slice(4);
      if (answer.startsWith('need-pack ')) {
        // Only the objects the mirror lacks travel: the commit less what the mirror's last commit holds, when this checkout knows that commit.
        const last = answer.slice('need-pack '.length);
        const known = /^[0-9a-f]+$/.test(last) && await local('git', ['-C', input.root, 'cat-file', '-e', `${last}^{commit}`]).then(() => true, () => false);
        await shim(target, `receive-pack ${repo} ${input.sha}`, `printf '%s\\n' ${[input.sha, ...(known ? [`^${last}`] : [])].join(' ')} | git -C ${shellQuote(input.root)} pack-objects --revs --stdout -q`);
      } else if (answer === 'need-image') await shim(target, `receive-image ${image}`, `docker save ${image}`);
      else throw new HostDroppedError(target, `prepare-run answered ${answer.slice(0, 200)}`);
    }
    throw new HostDroppedError(target, 'not ready after the commit and image were sent');
  };
  const ready = new Map<string, Promise<string>>();
  return {
    /** GY-3405: the run directory on `target` holding the commit's checkout, made once: what a remote agent session runs in. */
    ready(target: string) { if (!ready.has(target)) ready.set(target, prepare(target)); return ready.get(target)!; },
    shim,
    /** Run one shard on `target` through the shim: its files, `argv(list, records)` run by the trial launcher there with `cpus` CPUs, the output and records brought back. */
    async run(target: string, index: number, files: readonly string[], argv: (list: string, records: string) => string[], cpus: number, verb: 'run-shard' | 'run-e2e' = 'run-shard'): Promise<RemoteShardEnd> {
      if (!ready.has(target)) ready.set(target, prepare(target));
      const run = await ready.get(target)!, shard = index + 1;
      // GY-3928: only helpers advertising run-shard:3 accept a per-run nonce and emit a nonce-authenticated verdict; older helpers (run-shard:2) use the previous form with fetch-records.
      const nonce = supportsRunShardNonce(verbsByHost.get(target)) ? generateTrialVerdictNonce() : null;
      const request = JSON.stringify({
        files, argv: argv('{list}', '{records}'), cpus, deadline: input.deadline,
        ...(nonce ? { nonce } : {}),
        ...hotOverride(target),
      });
      const silenceMs = input.silenceMs ?? remoteShardSilenceMs;
      const pollMs = input.silencePollMs ?? Math.min(30_000, Math.max(50, Math.floor(silenceMs / 3)));
      const readHost = input.readHost ?? (async (name: string) => (await readShardHosts([name], input.run, availableParallelism(), transport, input.hostsFile))[1] ?? null);
      const shardAbort = new AbortController();
      const onParentAbort = () => shardAbort.abort(input.signal?.reason);
      if (input.signal?.aborted) onParentAbort();
      else input.signal?.addEventListener('abort', onParentAbort, { once: true });
      let lastOutputAt = Date.now(), lastActiveAt = lastOutputAt, finished = false, silentReason: string | null = null;
      let watchTimer: NodeJS.Timeout | undefined;
      const noteOutput = (chunk: string) => { if (chunk.length) { lastOutputAt = Date.now(); lastActiveAt = lastOutputAt; } };
      const watch = silenceMs > 0 && Number.isFinite(silenceMs) ? (async () => {
        while (!finished && !input.signal?.aborted && !shardAbort.signal.aborted) {
          const wait = Math.min(pollMs, Math.max(10, lastActiveAt + silenceMs - Date.now()));
          await new Promise<void>(resolve => { watchTimer = setTimeout(resolve, wait); watchTimer.unref?.(); });
          if (finished || input.signal?.aborted || shardAbort.signal.aborted) break;
          if (Date.now() - lastOutputAt < pollMs) { lastActiveAt = Math.max(lastActiveAt, lastOutputAt); continue; }
          const reading = await readHost(target).catch(() => null);
          if (finished || input.signal?.aborted || shardAbort.signal.aborted) break;
          if (reading && !reading.away && reading.busy >= remoteHostBusyThreshold) { lastActiveAt = Date.now(); continue; }
          if (Date.now() - lastActiveAt >= silenceMs) {
            const silentFor = Date.now() - lastActiveAt;
            const duration = formatSilenceDuration(silentFor);
            silentReason = `shard ${shard} silent for ${duration} with no CPU use or output`;
            input.onLog?.(`[remote] dropped shard ${shard} on ${target} after ${duration} with no CPU use or output; re-running elsewhere and benching ${target}`);
            await benchHost(target, silentReason, { file: input.hostsFile }).catch(() => {});
            shardAbort.abort();
            break;
          }
        }
      })() : Promise.resolve();
      let end: Omit<RemoteShardEnd, 'records'>;
      try {
        end = { ok: true, out: String(await transport.session(target, words => input.run('sh', ['-c', `printf '%s' ${shellQuote(request)} | ${['ssh', ...words, `${verb} ${run} ${shard}`].map(shellQuote).join(' ')}`], { timeoutMs: remaining(), signal: shardAbort.signal, group: true, onStdout: noteOutput, onStderr: noteOutput }))), status: 0 };
      } catch (error) {
        if (silentReason !== null) throw new HostDroppedError(target, silentReason);
        const failed = error as { status?: number | null; stdout?: unknown; stderr?: unknown; timedOut?: boolean };
        if (failed.timedOut) throw error;
        end = { ok: false, out: `${String(failed.stdout ?? '')}${String(failed.stderr ?? '')}`, status: failed.status ?? null };
      } finally {
        finished = true;
        if (watchTimer) clearTimeout(watchTimer);
        input.signal?.removeEventListener('abort', onParentAbort);
        void watch;
      }
      // GY-4010: a shard running on a borrowed share that yielded to the share's owner is capacity, never a fault or a dropped host.
      if (!end.ok && /graphyard-host-shim: yielded borrowed share/i.test(end.out)) throw new HostBusyError(target);
      // SSH's own failure (255), a launcher that gave up on the host's heat or disk, or a shard that died
      // without a verdict (no records): the shard runs on another host, its output's tail kept in the trial log
      // (less the launcher's own waiting lines, which on a hot host would fill it).
      const fault = trialContainerFault(end.out);
      // A session over a shared connection that lost its host prints nothing of its own, so name that loss.
      // GY-3907: a module it could not resolve is named from Node's first error line, which the tail's stack pushes out.
      const said = /Cannot find (?:package|module) '[^'\n]+'[^\n]*/.exec(end.out)?.[0] ?? end.out.replace(/^(?:graphyard|mainworks) trial container: (waiting|starting).*\n/gm, '').slice(-500).trim();
      if (nonce === null) {
        const records = end.ok || end.status !== 255 ? await shim(target, `fetch-records ${run} ${shard}`) : '';
        if (!end.ok && (end.status === 255 || end.status === null || fault || !records.trim())) {
          await noteMissingImage(target, end.out);
          throw new HostDroppedError(target, fault ?? (said || `the SSH connection to ${target} closed mid-shard (exit ${end.status ?? 'signal'})`));
        }
        return { ...end, records };
      }
      if (!end.ok && (end.status === 255 || end.status === null || fault)) {
        await noteMissingImage(target, end.out);
        throw new HostDroppedError(target, fault ?? (said || `the SSH connection to ${target} closed mid-shard (exit ${end.status ?? 'signal'})`));
      }
      // GY-3914: take the remote shard's verdict and records from the shim's own nonce-authenticated output stream; a verdict without the right nonce fails the trial with one line saying so.
      const parsed = parseTrialVerdict<{ status?: unknown; records?: unknown }>(end.out, nonce);
      if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
        if (!end.ok && /graphyard-host-shim refuses:/i.test(end.out)) throw new HostDroppedError(target, said);
        return { ok: false, out: `${parsed.stripped ? `${parsed.stripped}\n` : ''}${trialVerdictMissingNonce}`, status: end.status || 1, records: '', verdictError: trialVerdictMissingNonce };
      }
      const records = typeof parsed.value.records === 'string' ? parsed.value.records : '';
      const status = typeof parsed.value.status === 'number' ? parsed.value.status : end.status;
      const ok = end.ok && status === 0;
      if (!ok && !records.trim()) {
        await noteMissingImage(target, end.out);
        throw new HostDroppedError(target, said || `the SSH connection to ${target} closed mid-shard (exit ${status ?? 'signal'})`);
      }
      return { ok, out: parsed.stripped, status, records };
    },
    /** GY-4176: run one trial step (install, build, scan, selection, or a non-selected check) on `target` through the existing `run-e2e` (bridge network) or `run-shard` (`--network=none`) verb in its prepared checkout. */
    async step(target: string, index: number, argv: readonly string[], cpus: number, options?: { network?: boolean }): Promise<RemoteStepEnd> {
      if (!ready.has(target)) ready.set(target, prepare(target));
      const run = await ready.get(target)!;
      const network = options?.network === true;
      if (network && !supportsNetworkedE2e(verbsByHost.get(target))) {
        throw new HostDroppedError(target, 'host helper lacks run-e2e:1 for networked trial steps');
      }
      const verb = network ? 'run-e2e' : 'run-shard';
      const nonce = supportsRunShardNonce(verbsByHost.get(target)) ? generateTrialVerdictNonce() : null;
      const request = JSON.stringify({
        files: ['-'], argv: [...argv], cpus, deadline: input.deadline,
        ...(nonce ? { nonce } : {}),
        ...hotOverride(target),
      });
      let end: { ok: boolean; out: string; status: number | null };
      try { end = { ok: true, out: String(await transport.session(target, words => input.run('sh', ['-c', `printf '%s' ${shellQuote(request)} | ${['ssh', ...words, `${verb} ${run} ${index}`].map(shellQuote).join(' ')}`], { timeoutMs: remaining(), ...(input.signal ? { signal: input.signal } : {}) }))), status: 0 }; }
      catch (error) {
        const failed = error as { status?: number | null; stdout?: unknown; stderr?: unknown; timedOut?: boolean };
        if (failed.timedOut) throw error;
        end = { ok: false, out: `${String(failed.stdout ?? '')}${String(failed.stderr ?? '')}`, status: failed.status ?? null };
      }
      if (!end.ok && /graphyard-host-shim: yielded borrowed share/i.test(end.out)) throw new HostBusyError(target);
      const fault = trialContainerFault(end.out);
      const said = /Cannot find (?:package|module) '[^'\n]+'[^\n]*/.exec(end.out)?.[0] ?? end.out.replace(/^(?:graphyard|mainworks) trial container: (waiting|starting).*\n/gm, '').slice(-500).trim();
      if (!end.ok && (end.status === 255 || end.status === null || fault)) throw new HostDroppedError(target, fault ?? (said || `the SSH connection to ${target} closed mid-step (exit ${end.status ?? 'signal'})`));
      if (nonce === null) return end;
      const parsed = parseTrialVerdict<{ status?: unknown }>(end.out, nonce);
      if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
        if (!end.ok && /graphyard-host-shim refuses:/i.test(end.out)) throw new HostDroppedError(target, said);
        return { ok: false, out: `${parsed.stripped ? `${parsed.stripped}\n` : ''}${trialVerdictMissingNonce}`, status: end.status || 1, verdictError: trialVerdictMissingNonce };
      }
      const status = typeof parsed.value.status === 'number' ? parsed.value.status : end.status;
      return { ok: end.ok && status === 0, out: parsed.stripped, status };
    },
    /** GY-3645: run a whole check on `target`: its Compose services started in the run directory, `argv` run on their network, the project removed. */
    async check(target: string, check: { file: string; services: { service: string; port: number }[]; argv: string[]; cpus: number }): Promise<RemoteCheckEnd> {
      if (!ready.has(target)) ready.set(target, prepare(target));
      const run = await ready.get(target)!;
      // GY-3825: send any Compose service image that exists in the coordinator's local Docker and not on the host, keyed by image id.
      if (supportsCheckImages(verbsByHost.get(target))) {
        const images = await checkServiceImages(input.root, input.sha, check.file, check.services.map(entry => entry.service), local);
        for (const image of images) {
          const imageId = await local('docker', ['image', 'inspect', '--format', '{{.Id}}', image]).catch(() => '');
          if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) continue;
          const answer = (await shim(target, `receive-image ${run} ${check.file} ${image} ${imageId} check`)).trim().split('\n').at(-1) ?? '';
          if (answer === 'need-image') {
            await shim(target, `receive-image ${run} ${check.file} ${image} ${imageId}`, `docker save ${shellQuote(image)}`);
          } else if (answer !== 'have') {
            throw new HostDroppedError(target, `receive-image check answered ${answer.slice(0, 200)}`);
          }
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

/** GY-3825: service image names declared in `file` at commit `sha` for `services` and their transitive `depends_on`. */
async function checkServiceImages(
  root: string,
  sha: string,
  file: string,
  services: readonly string[],
  local: (command: string, args: string[]) => Promise<string>,
): Promise<string[]> {
  const blob = await local('git', ['-C', root, 'cat-file', 'blob', `${sha}:${file}`]).catch(() => '');
  if (!blob || /\b(?:include|extends|label_file)\b|\\[xuU]/.test(blob)) return [];
  let config: { services?: Record<string, { image?: unknown; depends_on?: string[] | Record<string, unknown> }> } | null = null;
  const dir = await mkdtemp(join(tmpdir(), 'check-compose-'));
  try {
    const tempFile = join(dir, basename(file) || 'compose.yml');
    await writeFile(tempFile, blob);
    const projectDir = dirname(join(root, file));
    const resolved = await local('docker', ['compose', '--project-directory', existsSync(projectDir) ? projectDir : dir, '--env-file', '/dev/null', '-f', tempFile, 'config', '--format', 'json']).catch(() => '');
    if (resolved) {
      try { config = JSON.parse(resolved); } catch { /* fall through */ }
    }
    if (!config) {
      try { config = JSON.parse(blob); } catch { return []; }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const map = config?.services ?? {};
  const seen = new Set<string>(), queue = [...services], images: string[] = [];
  while (queue.length) {
    const name = queue.shift()!;
    if (seen.has(name) || !map[name]) continue;
    seen.add(name);
    const entry = map[name]!;
    if (typeof entry.image === 'string' && entry.image && !images.includes(entry.image)) images.push(entry.image);
    const deps = entry.depends_on;
    if (Array.isArray(deps)) queue.push(...deps);
    else if (deps && typeof deps === 'object') queue.push(...Object.keys(deps));
  }
  return images;
}

/**
 * GY-3645: a run-check's verdict from the helper's output; GY-3744: a helper prepared before the rename prints
 * its check lines under the old name, and both names' lines are the host's verdict.
 */
export function remoteCheckEnd(target: string, out: string): RemoteCheckEnd {
  const exit = /\n(?:graphyard|mainworks)-check exit (\d+)\n?$/.exec(out), fault = trialContainerFault(out);
  // No exit line, or a launcher that gave up on the host's heat or disk: the host never judged the check.
  if (!exit || fault) throw new HostDroppedError(target, fault ?? (out.slice(-300).trim() || 'the check ended without an exit code'));
  return { out: out.replace(/\n(?:(?:graphyard|mainworks)-check .*\n?)+$/, '\n'), status: Number(exit[1]), steps: [...out.matchAll(/^(?:graphyard|mainworks)-check (services|command|teardown) (\d+)$/gm)].map(match => ({ step: match[1]!, ms: Number(match[2]) })) };
}

/** One trial's shard record, for master status: what ran them, wall time, shards run and run remotely, waits while a host idled, and each host's reading. */
export interface RemoteShardRun { /** GY-3526: the worker verification that ran them; absent for a merge trial. */ label?: string; at: string; wallMs: number; shards: number; remote: number; /** GY-4002: the trial's e2e cases, and those run on a test machine. */ e2e?: { cases: number; remote: number }; queuedWhileIdle: number; host: string; celsius: number | null; hosts: { name: string; away: boolean; reason?: string; celsius: number | null; limit?: number; freeCores: number }[] }
const remoteShardRecordPath = (root: string) => join(stateDirectory(root), 'remote-shards.json');
const keptRuns = 20;

export async function recordRemoteShardRun(root: string, run: RemoteShardRun): Promise<void> {
  const path = remoteShardRecordPath(root), runs = [...readRemoteShardRuns(root), run].slice(-keptRuns);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, `${JSON.stringify(runs)}\n`);
  await rename(temporary, path);
}
export function readRemoteShardRuns(root: string): RemoteShardRun[] {
  try { const runs = JSON.parse(readFileSync(remoteShardRecordPath(root), 'utf8')); return Array.isArray(runs) ? runs : []; } catch { return []; }
}

/** GY-3948: one check or shard batch placed elsewhere because a ready compute host was over its heat limit. */
export interface HeatFallbackRecord { kind: 'check' | 'shard'; count: number; at: string; hosts: string[] }
const heatFallbackRecordPath = (root: string) => join(stateDirectory(root), 'heat-fallbacks.json');
const heatFallbackRetentionMs = 24 * 60 * 60_000;

export async function recordHeatFallback(root: string, entry: HeatFallbackRecord): Promise<void> {
  if (entry.count <= 0) return;
  const path = heatFallbackRecordPath(root);
  const cutoff = Date.now() - heatFallbackRetentionMs;
  const kept = readHeatFallbacks(root).filter(item => Date.parse(item.at) >= cutoff);
  kept.push(entry);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, `${JSON.stringify(kept)}\n`);
  await rename(temporary, path);
}
export function readHeatFallbacks(root: string): HeatFallbackRecord[] {
  try { const items = JSON.parse(readFileSync(heatFallbackRecordPath(root), 'utf8')); return Array.isArray(items) ? items : []; } catch { return []; }
}
/** GY-3948: how many checks or shards were placed elsewhere for heat in the last hour. */
export function heatFallbacksInLastHour(entries: readonly HeatFallbackRecord[], now = Date.now()): number {
  const cutoff = now - 60 * 60_000;
  return entries.reduce((sum, entry) => Date.parse(entry.at) >= cutoff && Date.parse(entry.at) <= now ? sum + entry.count : sum, 0);
}

/**
 * Master status's remote shard line over the last 20 trials, or null before any trial ran with hosts.
 * GY-3517: given the loop's latest probes, each host's state is that probe's, with when it was read,
 * never the last trial's — a host updated or re-added since reads its fresh result.
 */
export function remoteShardSummary(runs: readonly RemoteShardRun[], probes?: readonly HostProbe[], listed?: ReadonlySet<string>, factoriesByMachine?: ReadonlyMap<string, readonly string[]>) {
  if (!runs.length) return null;
  // GY-4002: the share counts a trial's e2e cases beside its test shards.
  const shards = runs.reduce((sum, run) => sum + run.shards + (run.e2e?.cases ?? 0), 0), remote = runs.reduce((sum, run) => sum + run.remote + (run.e2e?.remote ?? 0), 0);
  const walls = runs.map(run => run.wallMs).sort((a, b) => a - b), latest = runs.at(-1)!;
  const peaks = runs.map(run => run.celsius).filter((value): value is number => value !== null);
  const rawHosts = probes
    ? probes.filter(probe => !probe.local).map(probe => {
      const reason = probe.reason && listed?.has(machineName(probe.host)) ? stripHostAdd(probe.reason) : probe.reason;
      const factories = mergeFactories(probe.factories, factoriesByMachine?.get(machineName(probe.host)));
      return { name: probe.host, away: probe.away, ...(reason ? { reason } : {}), celsius: probe.celsius, ...(probe.limit === undefined ? {} : { limit: probe.limit }), ...(probe.sensor ? { sensor: probe.sensor } : {}), readAt: probe.at ?? null, state: probe.away ? 'away' : 'ready', ...(factories.length ? { factories } : {}) };
    })
    : latest.hosts.map(host => {
      const reason = host.reason && listed?.has(machineName(host.name)) ? stripHostAdd(host.reason) : host.reason;
      const factories = mergeFactories(factoriesByMachine?.get(machineName(host.name)));
      return { ...host, ...(reason ? { reason } : {}), state: host.away ? 'away' : 'ready', ...(factories.length ? { factories } : {}) };
    });
  // GY-4245: show each build machine once, merging factories across duplicate entries.
  const byMachine = new Map<string, (typeof rawHosts)[number] & { factories?: string[] }>();
  for (const host of rawHosts) {
    const key = machineName(host.name);
    const prev = byMachine.get(key);
    const factories = mergeFactories(prev?.factories, 'factories' in host ? host.factories : undefined);
    if (!prev) byMachine.set(key, { ...host, ...(factories.length ? { factories } : {}) });
    else byMachine.set(key, { ...(prev.away && !host.away ? host : prev), ...(factories.length ? { factories } : {}) });
  }
  return {
    trials: runs.length,
    shardsRemote: `${shards ? Math.round(remote / shards * 100) : 0}%`,
    trialWallSeconds: { median: Math.round(walls[Math.floor((walls.length - 1) / 2)]! / 1000), latest: Math.round(latest.wallMs / 1000) },
    queuedWhileHostIdle: runs.reduce((sum, run) => sum + run.queuedWhileIdle, 0),
    peakCelsius: { host: latest.host, celsius: peaks.length ? Math.max(...peaks) : null },
    hosts: [...byMachine.values()],
    latest: { run: latest.label ?? 'merge trial', shards: latest.shards, remote: latest.remote },
  };
}

/** GY-3476, GY-3517: one attention line for each host the latest probe reads away because its shim lacks a verb trials use, or (GY-3744) reads ready on an older helper, or (GY-4150) still runs the old per-install slot pool, or (GY-3891) was migrated without sudo; it clears with the probe. GY-4245: listed machines never ask for host add. */
export const outdatedShimAttention = (probes: readonly Pick<HostProbe, 'host' | 'away' | 'update' | 'updateError' | 'older' | 'perInstallPool' | 'e2eLocal' | 'migrated' | 'login'>[], listed?: ReadonlySet<string>) => {
  const seen = new Set<string>();
  return probes.flatMap(probe => {
    const key = machineName(probe.host);
    if (seen.has(key)) return [];
    seen.add(key);
    const isListed = listed?.has(key) ?? false;
    if (probe.away && probe.update) {
      return [{ subject: `host ${probe.host}`, text: `${probe.host} takes no trial shards: its graphyard-host-shim is older than this release`, next: isListed ? `Update the helper on ${key}` : `Run ${hostAddCommand(probe.host, probe.login)}` }];
    }
    // GY-3896: a failed update never takes a ready host out; one line names it and the reason.
    // GY-4278: a missing-signers error can never self-update; ask the owner once for host add instead of retrying hourly.
    if (!probe.away && probe.updateError) {
      const needsOwnerAdd = isMissingSignersUpdateError(probe.updateError);
      return [{
        subject: `host ${probe.host}`,
        text: `${probe.host} keeps taking shards${probe.perInstallPool ? ' with the old per-install trial-slots pool' : ''} but did not take this release's helper: ${probe.updateError}`,
        next: needsOwnerAdd
          ? `Run mainworks host add ${hostLoginTarget(probe.host, probe.login)} once (sudo asked once)`
          : isListed
            ? `Fix the helper update error on ${key}; the loop retries hourly`
            : `Run ${hostAddCommand(probe.host, probe.login)}`,
      }];
    }
    // GY-3744: a ready host on another release's helper keeps taking shards; one line says how to update it. GY-4150: note per-install trial-slots pool; GY-4140: note when e2e cases run here.
    if (!probe.away && (probe.older || probe.perInstallPool)) {
      const detail = `${probe.host} runs an older helper${probe.perInstallPool ? ' (per-install trial-slots pool)' : ''}${probe.e2eLocal ? ', so its e2e cases run on this machine' : ''}`;
      return [{ subject: `host ${probe.host}`, text: isListed ? detail : `${detail}: run ${hostAddCommand(probe.host, probe.login)} to update it`, next: isListed ? `The loop updates the helper on ${key} automatically when supported` : `Run ${hostAddCommand(probe.host, probe.login)}` }];
    }
    // GY-3891: a host migrated without sudo stays ready; one low-priority line says how to replace the root-installed helper when convenient. GY-4245: listed machines drop the host add prompt.
    if (!probe.away && probe.migrated) {
      return isListed ? [] : [{ subject: `host ${probe.host}`, text: `${probe.host}: updated without sudo; run mainworks host add ${hostLoginTarget(probe.host, probe.login)} when convenient to replace the installed helper`, next: `Run mainworks host add ${hostLoginTarget(probe.host, probe.login)} when convenient to replace the installed helper` }];
    }
    return [];
  });
};

/** GY-4160: one attention line for each host benched after a missing-image or pull-denied fault, naming the host and image. */
export const benchedHostAttention = (probes: readonly Pick<HostProbe, 'host' | 'bench'>[]) => probes.flatMap(probe =>
  probe.bench ? [{
    subject: `host ${probe.host}`,
    text: `${probe.host} is benched: ${probe.bench.image ? `missing image ${probe.bench.image}` : probe.bench.reason}`,
    next: `Send or rebuild ${probe.bench.image ?? 'the trial base image'} on ${probe.host}; the bench clears after 30 minutes`,
  }] : []);

/** GY-3534: one attention line for each host the latest trial left away because its SSH server reset the connection. */
export const connectionResetAttention = (runs: readonly RemoteShardRun[]) => (runs.at(-1)?.hosts ?? []).filter(host => host.away && /connection reset|kex_exchange_identification/i.test(host.reason ?? '')).map(host =>
  ({ subject: `host ${host.name}`, text: `${host.name} takes no trial shards: it reset the SSH connection`, next: `Check that sshd is running on ${host.name}; the next trial tries it again` }));

/** GY-3928: one attention line when two consecutive merge trials with >10 shards placed none on any ready host, naming the reason the placement gave. */
export function zeroRemoteShareAttention(
  runs: readonly RemoteShardRun[],
  probes?: readonly Pick<HostProbe, 'host' | 'local' | 'away'>[],
) {
  const large = runs.filter(run => !run.label && run.shards > 10);
  if (large.length < 2) return [];
  const [previous, latest] = large.slice(-2) as [RemoteShardRun, RemoteShardRun];
  if (previous.remote > 0 || latest.remote > 0) return [];
  const readyNames = probes
    ? new Set(probes.filter(probe => !probe.local && !probe.away).map(probe => probe.host))
    : new Set(latest.hosts.filter(host => host.name !== latest.host && (!host.away || host.freeCores > 0)).map(host => host.name));
  if (!readyNames.size) return [];
  const reasons = [...new Set(
    [...latest.hosts, ...previous.hosts]
      .filter(host => readyNames.has(host.name) && host.reason)
      .map(host => `${host.name}: ${host.reason}`),
  )];
  const detail = reasons.length
    ? reasons.join('; ')
    : latest.hosts.some(host => readyNames.has(host.name) && host.celsius !== null && host.celsius >= (host.limit ?? trialHotCelsius))
      ? 'every ready host was at or above its heat limit'
      : 'no shard was placed remotely';
  return [{
    subject: 'remote shards',
    text: `The last two merge trials (${previous.shards} and ${latest.shards} shards) placed 0 shards on ready hosts: ${detail}`,
    next: 'Inspect the host helper and placement reason above; this clears on the next merge trial that runs a shard remotely',
  }];
}

/** GY-3907: where a catalog image holds Mainworks' own E2E runner, its sources and modules, as a local catalog run mounts them at /mainworks-harness. */
const catalogHarness = `\${GRAPHYARD_WARM_DIR:-${warmDirectory}}/harness`;

/**
 * GY-3907: the image a remote catalog shard runs: a warm image (the project's locked packages in /deps)
 * with this release's E2E runner, sources and modules added, built once per warm image and release.
 * GY-4002: a trial's cases start from the warm image its test shards use (`baseTip`); a helper on the
 * older `receive-image:1`/`prepare-run:1` form takes the two-part tag it accepts.
 */
async function catalogImage(input: { root: string; commit: string; baseTip?: string; image: string; run: ChildRun; deadline: number; version: 'v1' | 'v2' }): Promise<string> {
  const remaining = () => Math.max(1_000, input.deadline - Date.now());
  const local = async (command: string, args: string[]) => String(await input.run(command, args, { timeoutMs: remaining() })).trim();
  const warm = input.version === 'v1' ? await ensureWarmImageV1({ ...input, sha: input.commit })
    : input.baseTip ? await selectWarmImage({ ...input, sha: input.commit }) : (await ensureWarmImage(input)).tag;
  const source = fileURLToPath(new URL('../..', import.meta.url));
  const release = await local('git', ['-C', source, 'rev-parse', 'HEAD']).catch(() => randomUUID());
  // Keyed by trial image and release only, so a release's catalog images are one family its prune keeps to the two newest;
  // the tag's last part is the warm image's commit (v2), and a v1 warm image is fixed per lockfile.
  const key = createHash('sha256').update(`${await local('docker', ['image', 'inspect', '--format', '{{.Id}}', input.image])}\n${release}`).digest('hex');
  const { hash } = await lockfileHash(local, input.root, input.commit), tag = warmImageTag(key, hash, input.version === 'v1' ? undefined : parseWarmImageTag(warm)?.commit ?? input.commit);
  return withHostLock(imageLock, async () => {
    if (await local('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]).then(() => true, () => false)) return tag;
    const name = `mainworks-catalog-${randomUUID().slice(0, 8)}`, files = ['src', 'bin', 'scripts/e2e-shard.mjs', 'package.json'];
    try {
      await local('sh', ['-c', `set -o pipefail 2>/dev/null; tar -cf - -C ${shellQuote(source)} ${files.join(' ')} -C ${shellQuote(dirname(harnessModules))} ${shellQuote(basename(harnessModules))} | docker run -i --name ${name} ${warmBuildDockerFlags()} --entrypoint /bin/sh ${shellQuote(warm)} -c ${shellQuote(`mkdir -p ${warmDirectory}/harness && tar -xf - -C ${warmDirectory}/harness && chmod -R a+rX ${warmDirectory}/harness`)}`]);
      await commitWarmContainer(local, ['--change', `ENV GRAPHYARD_WARM_DIR=${warmDirectory}`, name, tag]);
    } finally { await local('docker', ['rm', '-f', name]).catch(() => {}); }
    await pruneWarmImageFamily(tag, local);
    return tag;
  }, { holder: 'a warm catalog image build' });
}

/**
 * GY-3874: the ready test machines the daily e2e catalog's shards go to, read once, with a way to run
 * one shard of cases on one of them: the commit sent as a trial shard's is, this release's
 * scripts/e2e-shard.mjs run there from the catalog image over the case files (GY-3907), and each
 * case's result brought back as the trial's own e2e entries. GY-4002: a merge trial passes its own
 * host list and reads, and keeps each case's screenshot.
 */
export async function catalogHosts(input: { root: string; commit: string; baseTip?: string; run: ChildRun; deadline: number; screenshots?: boolean; image?: string;
  hosts?: readonly string[]; read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; signal?: AbortSignal }) {
  const targets = input.hosts ?? await shardHosts();
  const transport = shardSshSession(input.run);
  const read = async (named: readonly string[]) => (await (input.read ?? ((names, shared) => readShardHosts(names, input.run, availableParallelism(), shared)))(named, transport)).slice(1);
  const readings = targets.length ? await rereadHotHosts(await read(targets), read, { delayMs: input.heatRereadMs, sleep: input.heatSleep, signal: input.signal }) : [];
  const image = input.image ?? trialImage();
  const session = remoteShardSession({ root: input.root, sha: input.commit, image, run: input.run, deadline: input.deadline, signal: input.signal, transport, hosts: readings,
    warm: version => catalogImage({ root: input.root, commit: input.commit, baseTip: input.baseTip, image, run: input.run, deadline: input.deadline, version }) });
  return {
    readings,
    // GY-4140: e2e cases go only to a helper that runs them on the bridge network, as a local trial does; the rest stay here.
    hosts: readings.filter(reading => underHeatLimit(reading) && supportsNetworkedE2e(reading.verbs)),
    run: async (host: string, index: number, cases: readonly string[]): Promise<TrialE2eCase[]> => {
      const files = cases.map(proof => `e2e/cases/${proof.slice(4)}.json`), reading = readings.find(entry => entry.name === host);
      const ended = await session.run(host, index, files, (list, records) => ['sh', '-c', `exec node --import "${catalogHarness}/node_modules/tsx/dist/loader.mjs" "${catalogHarness}/scripts/e2e-shard.mjs" "$@"`, 'sh', list, records, String(Math.max(1_000, input.deadline - Date.now())), ...(input.screenshots ? ['screenshots'] : [])], Math.max(1, Math.floor(reading?.cores ?? 1)), 'run-e2e');
      if (ended.verdictError) return cases.map(proof => ({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: ended.verdictError! }));
      return ended.records.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as TrialE2eCase);
    },
    close: () => session.close(),
  };
}

/**
 * GY-4002: whether a trial's case may run on a test machine: its file is on the head, it runs in the
 * local environment, declares no secrets (the trial withholds them from hosts), needs no confined
 * runtime sandbox (tag `sandbox`, GY-4111: a trial reads no host's sandbox), is bound to no Compose
 * application (only this machine gives it Docker), and neither it nor a test it names needs what
 * only this machine has (localOnlyTestPattern, as the daily catalog splits its cases).
 */
export async function hostableTrialCase(worktree: string, name: string, read?: (path: string) => Promise<string>): Promise<boolean> {
  if (name === featureMapCaseId) return false;
  const readSource = read ?? (file => readFile(join(worktree, file), 'utf8'));
  let definition: Awaited<ReturnType<typeof loadCase>>['definition'];
  try {
    definition = read
      ? parseCase(`e2e/cases/${name}.json`, await readSource(`e2e/cases/${name}.json`))
      : (await loadCase(worktree, `e2e/cases/${name}.json`)).definition;
  } catch { return false; }
  if (definition.environment !== localEnvironment || definition.secrets.length || definition.tags.some(tag => tag === 'compose' || tag === 'fixture' || tag === 'sandbox')) return false;
  const declared = read ? declaredServeFromText(await readSource('graphyard.json').catch(() => null)) : declaredServe(worktree);
  const application = declared.applications.find(entry => entry.id === declared.bindings[name]) ?? (declared.serve ? null : declared.applications.length === 1 ? declared.applications[0]! : null);
  if (application?.kind === 'compose') return false;
  // What the case runs decides, not its prose: a step's name or the description may say Docker.
  const runs = definition.steps.flatMap(step => step.kind === 'command' ? [step.run] : []).join('\n');
  const named = [...new Set(runs.match(/tests\/[\w./-]+\.[cm]?[jt]s/g) ?? [])];
  return !localOnlyTestPattern.test(runs) && caseTestsRemoteable(named, readSource);
}

/**
 * GY-4002: a merge trial's hostable e2e cases run on test machines through the daily catalog's path,
 * one shard per ready host under its heat limit, the cases dealt across them. With no host ready,
 * every case, and otherwise every case of a shard a host dropped and every case a host could not
 * start, comes back in `here`, for the coordinator to run once as it always has; `faults` names each host fault.
 */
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
          // A case the host could not start, or one it never answered for, runs here once.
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
