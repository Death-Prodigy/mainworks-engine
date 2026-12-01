// Concern: GY-3412 — a trial's test shards fanned out across hosts over SSH via graphyard-host-shim
// (src/host-shim.ts). A host that drops or turns away a shard has it re-queued elsewhere: capacity, never a fault.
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

export interface HostReading { name: string; cores: number; busy: number; steal: number; celsius: number | null; limit: number; sensor?: string; hotCelsiusOverride?: number; away: boolean; reason?: string; compose?: boolean; sandbox?: boolean; verbs?: readonly string[]; share?: HostShareProbe | null }
export interface RemoteCheckEnd { out: string; status: number; steps: { step: string; ms: number }[] }
export interface RemoteShardEnd { ok: boolean; out: string; status: number | null; records: string; verdictError?: string }
export interface RemoteStepEnd { ok: boolean; out: string; status: number | null; verdictError?: string }
export interface PlacedHost<R> { name: string; room: number; reading: HostReading; remote?: R }
export interface ShardPlacement { ran: string[]; queuedWhileIdle: number; dropped: string[] }
export interface RemoteShardRun { label?: string; at: string; wallMs: number; shards: number; remote: number; e2e?: { cases: number; remote: number }; queuedWhileIdle: number; host: string; celsius: number | null; hosts: { name: string; away: boolean; reason?: string; celsius: number | null; limit?: number; freeCores: number }[] }
export interface HeatFallbackRecord { kind: 'check' | 'shard'; count: number; at: string; hosts: string[] }

export class HostDroppedError extends Error {
  constructor(readonly host: string, readonly reason: string) { super(`host ${host} dropped a shard: ${reason}`); this.name = 'HostDroppedError'; }
}
export class HostBusyError extends Error {
  constructor(readonly host: string) { super(`host ${host} is at its heavy-job share`); this.name = 'HostBusyError'; }
}

export const shardHosts = async () => (await readHosts().catch(() => [])).map(host => host.target);
export const realFreeCores = (reading: HostReading) => Math.max(0, reading.cores - reading.busy - reading.steal * reading.cores);
export const underHeatLimit = (reading: HostReading) => !reading.away && (reading.celsius === null || reading.celsius < reading.limit);
export const underLoadLimit = (reading: HostReading) => !reading.away && reading.busy <= reading.cores;
export const isOverloadedHost = (reading: HostReading) => !reading.away && reading.cores > 0 && reading.busy > reading.cores;
export const overloadedHostReason = (reading: HostReading) => `overloaded (load ${reading.busy} on ${reading.cores} cores)`;
const isHotHost = (reading: HostReading) => !reading.away && reading.celsius !== null && reading.celsius >= reading.limit;
export const heatRereadDelayMs = 10_000;
export const remoteShardSilenceMs = 3 * 60_000;
export const remoteHostBusyThreshold = 0.25;
export const staleHostReadingMs = 10 * 60_000;
const formatSilenceDuration = (ms: number) => ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1_000).toFixed(1)}s`;
const sleepMs = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** GY-3948: re-read hot hosts with free cores once after `delayMs` before falling back elsewhere. */
export async function rereadHotHosts(
  readings: readonly HostReading[],
  read: (targets: readonly string[]) => Promise<HostReading[]>,
  options: { delayMs?: number; eligible?: (reading: HostReading) => boolean; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {},
): Promise<HostReading[]> {
  const hot = readings.filter(reading => isHotHost(reading) && realFreeCores(reading) > 0 && (options.eligible?.(reading) ?? true));
  if (!hot.length || options.signal?.aborted) return [...readings];
  const delayMs = options.delayMs ?? heatRereadDelayMs;
  await (options.sleep ? options.sleep(delayMs) : sleepMs(delayMs, options.signal));
  if (options.signal?.aborted) return [...readings];
  const second = new Map((await read(hot.map(entry => entry.name))).map(entry => [entry.name, entry]));
  return readings.map(first => {
    const reread = second.get(first.name);
    if (!reread) return first;
    return isHotHost(reread) ? { ...reread, reason: `too hot (${first.celsius}°C, then ${reread.celsius}°C; limit ${reread.limit}°C)${reread.sensor ? ` (${reread.sensor})` : ''}` } : reread;
  });
}

/** GY-3419/3522/3612/4036: words naming capabilities a remote shard lacks. */
export const localOnlyTestPattern = /docker|bwrap|unshare|landlock|hard-math|delivery-pipeline|npm exec|\/var\/tmp|npm_config_cache|worktreeRoot|setupMaster/i;
export const hostSafeMarker = '// mainworks: runs on a test machine; its local-only words are text, not use.';
/** GY-4315: load-generating test files; at most one runs on any machine at a time. */
export const loadTestFiles: readonly string[] = [
  'tests/browser-specs-stable-under-load.test.ts', 'tests/db-speed-tests-assert-plans.test.ts',
  'tests/events-retention-bounded.test.ts', 'tests/image-lock-step-under-load.test.ts',
  'tests/locked-read-holds-under-db-load.test.ts', 'tests/master-page-ux-pane-change-under-load.test.ts',
  'tests/master-page-ux-stable.test.ts', 'tests/reconcile-contention.test.ts', 'tests/session-fair-share-live.test.ts',
];
const loadTestFileSet = new Set(loadTestFiles);
export const isLoadTestFile = (file: string) => loadTestFileSet.has(file);
export const remoteableTestFile = (text: string) => text.includes(hostSafeMarker) || !localOnlyTestPattern.test(text);

export async function testFileRemoteable(file: string, read: (file: string) => Promise<string>): Promise<boolean> {
  const text = await read(file).catch(() => null);
  if (text === null) return false;
  const helpers = [...text.matchAll(/from '\.\/(helpers\/[\w.-]+)\.js'/g)].map(match => `tests/${match[1]}.ts`);
  return [text, ...await Promise.all(helpers.map(helper => read(helper).catch(() => '')))].every(remoteableTestFile);
}

export async function caseTestsRemoteable(files: readonly string[], read: (file: string) => Promise<string>): Promise<boolean> {
  for (const file of files) if (!await testFileRemoteable(file, path => read(path).catch(() => ''))) return false;
  return true;
}

const isBrowserTestFile = (file: string, text: string) =>
  /^browser-tests\/.*\.spec\.[cm]?[jt]sx?$/i.test(file) || /playwright|chromium|projectCaseSuite/i.test(text);

export async function trialImageHasBrowser(image: string, run: ChildRun): Promise<boolean> {
  try {
    const out = String(await run('docker', ['image', 'inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', image], { timeoutMs: 10_000 }));
    return /^PLAYWRIGHT_BROWSERS_PATH=\S+/m.test(out) || /^sha256:[0-9a-f]{64}$/.test(out.trim());
  } catch { return false; }
}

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
    if (options.remoteBrowser !== undefined && isBrowserTestFile(file, await read(file).catch(() => ''))) {
      browserChecked ??= await (options.remoteBrowser as () => Promise<boolean>)();
      if (!browserChecked) { localOnly.push(file); browserLocalOnly = true; continue; }
    }
    remoteable.push(file);
  }
  return browserLocalOnly ? { remoteable, localOnly, browserLocalOnly: true } : { remoteable, localOnly };
}

/** Read this machine and every remote host once through the shim's probe; benched or unreachable hosts are away. */
export async function readShardHosts(targets: readonly string[], run: ChildRun, cores: number, transport?: ShardSshSession, hostsFile?: string): Promise<HostReading[]> {
  const ssh = transport ?? shardSshSession(run);
  const overrides = new Map((await readHosts(hostsFile).catch(() => [])).flatMap(host => typeof host.hotCelsius === 'number' && Number.isFinite(host.hotCelsius) ? [[host.target, host.hotCelsius] as const] : []));
  const awayReading = (name: string, hostCores: number, limit: number, away: boolean, reason?: string): HostReading =>
    ({ name, cores: hostCores, busy: 0, steal: 0, celsius: null, limit, away, ...(reason ? { reason } : {}) });
  try {
    return await Promise.all([null, ...targets].map(async target => {
      const name = target ?? hostname(), override = target ? overrides.get(target) : undefined;
      const bench = target ? await hostBench(target, hostsFile) : null;
      if (bench) return awayReading(name, 0, override ?? trialHotCelsius, true, bench.reason);
      const probe = await probeHost(target, async (program, args, options) => target && program === 'ssh' ? ssh.session(target, words => run(program, [...words, args.at(-1)!], options)) : run(program, args, options));
      if (!probe.ok) return awayReading(name, target ? 0 : cores, override ?? trialHotCelsius, target !== null, target ? probe.reason : undefined);
      const verbs = target ? probeShimVerbs(probe) : undefined;
      return {
        name, cores: probe.cores ?? cores, busy: probe.load ?? 0, steal: probe.stat?.total ? probe.stat.steal / probe.stat.total : 0,
        celsius: probe.celsius, limit: override ?? probe.limit, away: false,
        ...(probe.sensor ? { sensor: probe.sensor } : {}), ...(override !== undefined ? { hotCelsiusOverride: override } : {}),
        ...(target && probe.compose ? { compose: true } : {}), ...(target && probe.sandbox ? { sandbox: true } : {}),
        ...(verbs && (!supportsWarmImageV2(verbs) || !supportsCheckImages(verbs) || !supportsRunShardNonce(verbs) || !supportsNetworkedE2e(verbs) || !supportsHeatLimit(verbs)) ? { verbs } : {}),
        ...(target && probe.share ? { share: probe.share } : {}),
      };
    }));
  } finally { if (!transport) await ssh.close(); }
}

/** Place `count` shards across `hosts` (local first), preferring cool remote hosts with room and most free CPU; isolates `pinned` and `load` shards. */
export async function runShardsOnHosts<R>(input: { count: number; hosts: readonly PlacedHost<R>[]; breadth: number; run: (host: PlacedHost<R>, index: number) => Promise<void>; stopped?: () => boolean; pinned?: readonly boolean[]; load?: readonly boolean[] }): Promise<ShardPlacement> {
  const local = input.hosts[0], queue = Array.from({ length: input.count }, (_, index) => index), ran: string[] = [], dropped = new Set<string>(), busy = new Set<string>();
  const slots = new Map(input.hosts.map(host => [host.name, { run: 0, load: 0 }])), inFlight = new Set<Promise<void>>();
  let queuedWhileIdle = 0, failure: { error: unknown } | null = null;
  const usable = (host: PlacedHost<R>) => host === local || !dropped.has(host.name) && !busy.has(host.name) && underHeatLimit(host.reading) && underLoadLimit(host.reading);
  const left = (host: PlacedHost<R>) => realFreeCores(host.reading) - slots.get(host.name)!.run * input.breadth;
  const pick = (index: number) => {
    const isLoad = Boolean(input.load?.[index]);
    const open = input.hosts.filter(host => usable(host) && (!input.pinned?.[index] || host === local) && slots.get(host.name)!.run < host.room && (!isLoad || slots.get(host.name)!.load === 0));
    const others = open.filter(host => host !== local);
    return (others.length ? others : open).reduce<PlacedHost<R> | undefined>((best, host) => !best || left(host) > left(best) ? host : best, undefined);
  };
  const start = (host: PlacedHost<R>, index: number) => {
    const isLoad = Boolean(input.load?.[index]), slot = slots.get(host.name)!;
    slot.run++; if (isLoad) slot.load++;
    const flight: Promise<void> = input.run(host, index).then(() => { ran[index] = host.name; busy.clear(); }, error => {
      if (error instanceof HostBusyError && host !== local) { busy.add(host.name); queue.unshift(index); }
      else if (error instanceof HostDroppedError && host !== local) { dropped.add(host.name); busy.clear(); queue.unshift(index); }
      else failure ??= { error };
    }).finally(() => { slot.run--; if (isLoad) slot.load--; inFlight.delete(flight); });
    inFlight.add(flight);
  };
  while (queue.length || inFlight.size) {
    if (queue.length && !failure && !input.stopped?.()) {
      let host: PlacedHost<R> | undefined;
      const pos = queue.findIndex(index => Boolean(host = pick(index)));
      if (pos >= 0) { start(host!, queue.splice(pos, 1)[0]!); continue; }
      if (queue.some(index => !input.pinned?.[index]) && input.hosts.some(other => usable(other) && slots.get(other.name)!.run === 0)) queuedWhileIdle++;
    }
    if (!inFlight.size) {
      if (!busy.size || failure || input.stopped?.()) break;
      busy.clear(); await sleepMs(25); continue;
    }
    await Promise.race(inFlight);
  }
  if (failure) throw (failure as { error: unknown }).error;
  return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...dropped] };
}

const sessionsPerConnection = 10, connectionsPerHost = 3;

/** Multiplexed SSH session pool per host (up to 3 ControlMaster connections, 10 sessions each), cleaned up on `close`. */
export function shardSshSession(run: ChildRun, knownHosts = hostKnownHostsFile()) {
  let directory: Promise<string> | undefined, opened = 0;
  type Connection = { path: string; open: Promise<unknown>; sessions: number };
  const hosts = new Map<string, { config: Promise<string>; connections: Connection[]; waiting: (() => void)[] }>();
  const host = (target: string) => {
    let entry = hosts.get(target);
    if (!entry) hosts.set(target, entry = { connections: [], waiting: [], config: (async () => {
      if (!existsSync(dirname(knownHosts))) await mkdir(dirname(knownHosts), { recursive: true }).catch(() => {});
      const userConfig = join(homedir(), '.ssh', 'config');
      const resolved = String(await run('ssh', ['-G', '-F', existsSync(userConfig) ? userConfig : '/dev/null', ...sshTarget(target)], { timeoutMs: 5_000 }));
      const settings = resolved.split('\n').filter(line => /^(hostname|user|port|identityfile|certificatefile|globalknownhostsfile|hostkeyalias) /i.test(line));
      const path = join(await (directory ??= mkdtemp(join(tmpdir(), 'mainworks-shard-ssh-'))), `${randomUUID()}.conf`);
      await writeFile(path, ['Host *', 'BatchMode yes', 'ConnectTimeout 10', 'IdentitiesOnly yes', 'ControlPersist 15m',
        `UserKnownHostsFile ${knownHosts.includes(' ') ? `"${knownHosts}"` : knownHosts}`, 'StrictHostKeyChecking accept-new', ...settings, ''].join('\n'), { mode: 0o600 });
      return path;
    })() });
    return entry;
  };
  return {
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
        catch (error) {
          const detail = `${String((error as { stderr?: unknown }).stderr ?? '')}\n${String((error as { message?: unknown }).message ?? '')}`;
          if (attempt < 3 && /Control socket connect\([^)]*\): (?:No such file or directory|Connection refused)/.test(detail)) {
            const idx = entry.connections.indexOf(connection);
            if (idx >= 0) entry.connections.splice(idx, 1);
            continue;
          }
          if (attempt >= 50 || !/Session open refused by peer/.test(detail)) throw error;
        }
        finally { connection.sessions--; entry.waiting.shift()?.(); }
        await sleepMs(100);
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

type LocalRun = (command: string, args: string[]) => Promise<string>;
const remainingMs = (deadline: number) => Math.max(1_000, deadline - Date.now());
const localRunner = (run: ChildRun, deadline: number): LocalRun => async (command, args) => String(await run(command, args, { timeoutMs: remainingMs(deadline) })).trim();
const imageId = (local: LocalRun, image: string) => local('docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
const hasImage = (local: LocalRun, image: string) => imageId(local, image).then(() => true, () => false);
const listWarmImages = async (local: LocalRun) => (await local('docker', ['images', 'graphyard-warm', '--format', '{{.Repository}}:{{.Tag}}']).catch(() => '')).split('\n').map(line => line.trim()).filter(Boolean);
const sshPipe = (source: string, words: readonly string[], verb: string, pipefail = true) => `${pipefail ? 'set -o pipefail 2>/dev/null; ' : ''}${source} | ${['ssh', ...words, verb].map(shellQuote).join(' ')}`;
const readRemoteHosts = async (targets: readonly string[], run: ChildRun, transport: ShardSshSession, read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>, hostsFile?: string) =>
  (await (read ? read(targets, transport) : readShardHosts(targets, run, availableParallelism(), transport, hostsFile))).slice(1);
const errorTail = (error: unknown, limit = 300) => {
  const detail = error as { stderr?: unknown; message?: string } | null;
  return (String(detail?.stderr ?? '').trim() || String(detail?.message ?? error)).slice(-limit);
};

export const mirrorName = (root: string) => `${createHash('sha1').update(root).digest('hex').slice(0, 8)}-${basename(root).replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 100);
const warmDepsDirectory = '/home/node/deps', warmDirectory = '/home/node/warm', warmCompileCacheDirectory = `${warmDirectory}/compile-cache`;
const warmBuildDockerFlags = () => `--user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges${allowedCpus() ? ` --cpuset-cpus=${allowedCpus()}` : ''}`;
const warmDatabaseChecks = [
  { command: 'postgres --version', script: '"$bin/postgres" --version' },
  { command: 'postgres start-and-stop', script: 'd=$(mktemp -d) && "$bin/initdb" -D "$d/data" -U check --auth=trust --no-sync >/dev/null && "$bin/pg_ctl" -D "$d/data" -o "-c listen_addresses= -k $d" -w -t 60 start >/dev/null && "$bin/pg_ctl" -D "$d/data" -w stop >/dev/null' },
].map(check => ({ ...check, script: `bin=; for d in ${warmDepsDirectory}/node_modules/@embedded-postgres/*/native/bin /deps/node_modules/@embedded-postgres/*/native/bin; do if [ -x "$d/postgres" ]; then bin=$d; fi; done; [ -n "$bin" ] || exit 0; ${check.script}` }));

const commitWarmContainer = (local: LocalRun, args: string[]) => withHostLock(imageLock, async () => {
  try { await local('docker', ['commit', ...args]); }
  catch (error) {
    const detail = error as { stderr?: unknown; message?: string } | null;
    if (!/\bNotFound\b.*\blease does not exist\b|\blease does not exist\b.*\bnot found\b/i.test(`${String(detail?.stderr ?? '')}\n${detail?.message ?? String(error)}`)) throw error;
    await local('docker', ['commit', ...args]);
  }
}, { holder: 'a warm test image commit' });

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

export const warmImageTag = (digest: string, lockHash: string, commit?: string) =>
  `graphyard-warm:${digest.replace(/^sha256:/, '').slice(0, 12)}-${lockHash.slice(0, 12)}${commit ? `-${commit.slice(0, 12)}` : ''}`;
const parseWarmImageTag = (tag: string) => {
  const match = /^graphyard-warm:([0-9a-f]{12})-([0-9a-f]{12}|none)(?:-([0-9a-f]{12}))?$/.exec(tag);
  return match ? { digest: match[1]!, lock: match[2]!, commit: match[3] ?? null } : null;
};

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
  for (const image of (await listWarmImages(local)).filter(image => image.startsWith(family) && image !== tag).slice(1)) {
    if (!inUse.has(image)) await local('docker', ['image', 'rm', image]).catch(() => {});
  }
}

const buildingWarmImages = new Map<string, Promise<{ tag: string; built: boolean }>>();

/** GY-3932: recreate embedded-postgres native symlinks skipped by `npm ci --ignore-scripts`. */
export const linkNativeLibraries = `node -e 'const fs = require("fs"), path = require("path"), root = "node_modules/@embedded-postgres";
for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
  const dir = path.join(root, name), list = path.join(dir, "native", "pg-symlinks.json");
  for (const link of fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, "utf8")) : []) try { fs.symlinkSync(path.basename(link.source), path.join(dir, link.target)); } catch {}
}'`;
export const warmLockHash = (lock: string) => createHash('sha256').update(lock).update('\nnative-links').digest('hex');
const lockfileHash = async (local: LocalRun, root: string, commit: string) => {
  const lock = await local('git', ['-C', root, 'show', `${commit}:package-lock.json`]).catch(() => null);
  return { lock, hash: lock === null ? 'none' : warmLockHash(lock) };
};

async function buildWarmImage(input: { root: string; commit: string; image: string; run: ChildRun; deadline: number; v1?: boolean }): Promise<{ tag: string; built: boolean }> {
  const local = localRunner(input.run, input.deadline), digest = await imageId(local, input.image);
  const { lock, hash } = await lockfileHash(local, input.root, input.commit), tag = warmImageTag(digest, hash, input.v1 ? undefined : input.commit);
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
    const installDeps = `npm ci --ignore-scripts --no-audit --no-fund >/dev/null && ${linkNativeLibraries}`;
    const linkDeps = `([ -w /deps ] && ln -sfn ${warmDepsDirectory}/node_modules /deps/node_modules || true)`;
    const archive = `git -C ${shellQuote(input.root)} archive ${shellQuote(input.commit)}${input.v1 ? ' package.json package-lock.json' : ''}`;
    const script = input.v1
      ? `mkdir -p ${warmDepsDirectory} && cd ${warmDepsDirectory} && tar -xf - && HOME=/tmp ${installDeps} && ${linkDeps}`
      : [
        'set -e', 'export HOME=/tmp',
        `mkdir -p ${warmDepsDirectory} ${warmDirectory}/build ${warmDirectory}/dist ${warmCompileCacheDirectory}`,
        `cd ${warmDirectory}/build && tar -xf -`,
        `if [ -f package-lock.json ]; then cp package.json package-lock.json ${warmDepsDirectory}/ && (cd ${warmDepsDirectory} && ${installDeps}) && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/build/node_modules && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/node_modules && ${linkDeps}; fi`,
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

const ensureWarmImageV1 = async (input: { root: string; sha: string; image: string; run: ChildRun; deadline: number }) => (await buildWarmImage({ ...input, commit: input.sha, v1: true })).tag;
export const ensureWarmImage = (input: { root: string; commit: string; image: string; run: ChildRun; deadline: number }) => buildWarmImage(input);

async function selectWarmImage(input: { root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number }): Promise<string> {
  const local = localRunner(input.run, input.deadline), digest = await imageId(local, input.image);
  const { lock, hash } = await lockfileHash(local, input.root, input.sha), prefix = warmImageTag(digest, hash);
  if (input.baseTip && await hasImage(local, warmImageTag(digest, hash, input.baseTip))) return warmImageTag(digest, hash, input.baseTip);
  const existing = (await listWarmImages(local)).filter(tag => tag.startsWith(`${prefix}-`));
  if (existing.length) {
    const target = input.baseTip ?? input.sha;
    for (const tag of existing) {
      const commit = parseWarmImageTag(tag)?.commit;
      if (commit && await local('git', ['-C', input.root, 'merge-base', '--is-ancestor', commit, target]).then(() => true, () => false)) return tag;
    }
    return existing[0]!;
  }
  const commit = input.baseTip && (await lockfileHash(local, input.root, input.baseTip)).lock === lock ? input.baseTip : input.sha;
  return (await ensureWarmImage({ root: input.root, commit, image: input.image, run: input.run, deadline: input.deadline })).tag;
}

export async function warmCommitOnHosts(input: {
  root: string; commit: string; image?: string; hosts?: readonly string[];
  read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>;
  run: ChildRun; deadline?: number;
}): Promise<{ tag: string; built: boolean; pushed: string[]; failed: { host: string; reason: string }[] }> {
  const deadline = input.deadline ?? Date.now() + 10 * 60_000, image = input.image ?? trialImage();
  const built = await ensureWarmImage({ root: input.root, commit: input.commit, image, run: input.run, deadline });
  const targets = input.hosts ? [...input.hosts] : await shardHosts();
  if (!targets.length) return { ...built, pushed: [], failed: [] };
  const transport = shardSshSession(input.run), pushed: string[] = [], failed: { host: string; reason: string }[] = [];
  let v1Tag: Promise<string> | null = null;
  try {
    const readings = await readRemoteHosts(targets, input.run, transport, input.read);
    await Promise.all(readings.filter(reading => !reading.away).map(async reading => {
      try {
        const tag = supportsWarmImageV2(reading.verbs) ? built.tag : await (v1Tag ??= ensureWarmImageV1({ root: input.root, sha: input.commit, image, run: input.run, deadline }));
        await transport.session(reading.name, words => sendInTurn(reading.name, () => input.run('sh', ['-c', sshPipe(`docker save ${shellQuote(tag)}`, words, `receive-image ${tag}`)], { timeoutMs: remainingMs(deadline) })));
        pushed.push(reading.name);
      } catch (error) { failed.push({ host: reading.name, reason: (error instanceof Error ? error.message : String(error)).slice(-300) }); }
    }));
  } finally { await transport.close(); }
  return { ...built, pushed, failed };
}

const sendInTurn = <T>(target: string, work: () => T | Promise<T>, onWait?: (reason: string | null) => unknown) => {
  let waited = false;
  return withHostLock(imageLock, async () => { if (waited) await onWait?.(null); return work(); }, {
    holder: `a warm image send to ${target}`,
    onWait: holder => { waited = true; return onWait?.(`Sending the warm image to ${target} waits for ${holder} to finish`); },
  });
};

export const warmInUseDirectory = (home = homedir()) => join(home, '.graphyard', 'warm-in-use');

/** GY-4198: abort a remote shard and bench its host when it goes silent with no CPU activity for `silenceMs`. */
function watchShardSilence(
  target: string, id: number, silenceMs: number, pollMs: number,
  readHost: (target: string) => Promise<HostReading | null>,
  signal?: AbortSignal, hostsFile?: string, onLog?: (line: string) => void,
) {
  const abort = new AbortController(), onAbort = () => abort.abort(signal?.reason);
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  let lastOutputAt = Date.now(), lastActiveAt = lastOutputAt, finished = false, silentReason: string | null = null, timer: NodeJS.Timeout | undefined;
  const active = () => !finished && !signal?.aborted && !abort.signal.aborted;
  if (silenceMs > 0 && Number.isFinite(silenceMs)) void (async () => {
    while (active()) {
      await new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(pollMs, Math.max(10, lastActiveAt + silenceMs - Date.now()))); timer.unref?.(); });
      if (!active()) break;
      if (Date.now() - lastOutputAt < pollMs) { lastActiveAt = Math.max(lastActiveAt, lastOutputAt); continue; }
      const reading = await readHost(target).catch(() => null);
      if (!active()) break;
      if (reading && !reading.away && reading.busy >= remoteHostBusyThreshold) { lastActiveAt = Date.now(); continue; }
      if (Date.now() - lastActiveAt >= silenceMs) {
        const duration = formatSilenceDuration(Date.now() - lastActiveAt);
        silentReason = `shard ${id} silent for ${duration} with no CPU use or output`;
        onLog?.(`[remote] dropped shard ${id} on ${target} after ${duration} with no CPU use or output; re-running elsewhere and benching ${target}`);
        await benchHost(target, silentReason, { file: hostsFile }).catch(() => {});
        abort.abort();
        break;
      }
    }
  })();
  const noteOutput = (chunk: string) => { if (chunk.length) lastOutputAt = lastActiveAt = Date.now(); };
  return { opts: { signal: abort.signal, group: true, onStdout: noteOutput, onStderr: noteOutput }, reason: () => silentReason, stop: () => { finished = true; if (timer) clearTimeout(timer); signal?.removeEventListener('abort', onAbort); } };
}

/** One trial's remote hosts: prepares each host once via `prepare-run`, runs shards/steps/checks, and cleans up on `close`. */
export function remoteShardSession(input: { root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number; signal?: AbortSignal; transport?: ShardSshSession; hosts?: readonly Pick<HostReading, 'name' | 'verbs' | 'hotCelsiusOverride'>[]; warm?: (version: 'v1' | 'v2') => Promise<string>; onWait?: (reason: string | null) => unknown; hostsFile?: string; silenceMs?: number; silencePollMs?: number; readHost?: (target: string) => Promise<HostReading | null>; onLog?: (line: string) => void }) {
  const repo = mirrorName(input.root), local = localRunner(input.run, input.deadline), transport = input.transport ?? shardSshSession(input.run);
  const verbsByHost = new Map((input.hosts ?? []).map(host => [host.name, host.verbs]));
  const hotOverrideByHost = new Map((input.hosts ?? []).flatMap(host => host.hotCelsiusOverride !== undefined ? [[host.name, host.hotCelsiusOverride] as const] : []));
  const hotOverride = (target: string) => {
    const override = hotOverrideByHost.get(target);
    return override !== undefined && supportsHeatLimit(verbsByHost.get(target)) ? { hotCelsius: override } : {};
  };
  const noteMissingImage = async (target: string, output: string) => {
    const missing = missingImageFault(output);
    if (missing) await benchHost(target, `${target}: ${missing.reason}`, { ...(missing.image ? { image: missing.image } : {}), file: input.hostsFile }).catch(() => {});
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
      const detail = errorTail(error, 500), missing = await noteMissingImage(target, detail);
      throw new HostDroppedError(target, missing ? missing.reason : detail);
    }
  };
  const warmByVersion = new Map<'v1' | 'v2', Promise<string>>(), markers: string[] = [];
  const warmImage = (version: 'v1' | 'v2') => {
    let pending = warmByVersion.get(version);
    if (!pending) warmByVersion.set(version, pending = (input.warm ? input.warm(version)
      : version === 'v2' ? selectWarmImage({ root: input.root, sha: input.sha, baseTip: input.baseTip, image: input.image, run: input.run, deadline: input.deadline })
        : ensureWarmImageV1({ root: input.root, sha: input.sha, image: input.image, run: input.run, deadline: input.deadline })
    ).then(async tag => {
      await mkdir(warmInUseDirectory(), { recursive: true });
      const path = join(warmInUseDirectory(), `${tag.slice('graphyard-warm:'.length)}.${process.pid}.${randomUUID().slice(0, 8)}`);
      markers.push(path); await writeFile(path, ''); return tag;
    }));
    return pending;
  };
  const prepare = async (target: string) => {
    const bench = await hostBench(target, input.hostsFile);
    if (bench) throw new HostDroppedError(target, bench.reason);
    const image = await warmImage(supportsWarmImageV2(verbsByHost.get(target)) ? 'v2' : 'v1').catch(error => { throw new HostDroppedError(target, error instanceof Error ? error.message : String(error)); });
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
  const readHost = input.readHost ?? (async (name: string) => (await readRemoteHosts([name], input.run, transport, undefined, input.hostsFile))[0] ?? null);
  const executeRemote = async (target: string, verb: 'run-shard' | 'run-e2e', id: number, files: readonly string[], argv: string[], cpus: number, kind: 'shard' | 'step', withRecords: boolean): Promise<RemoteShardEnd> => {
    const run = await ensureReady(target), nonce = supportsRunShardNonce(verbsByHost.get(target)) ? generateTrialVerdictNonce() : null;
    const request = JSON.stringify({ files, argv, cpus, deadline: input.deadline, ...(nonce ? { nonce } : {}), ...hotOverride(target) });
    const silenceMs = input.silenceMs ?? remoteShardSilenceMs, pollMs = input.silencePollMs ?? Math.min(30_000, Math.max(50, Math.floor(silenceMs / 3)));
    const watcher = kind === 'shard' ? watchShardSilence(target, id, silenceMs, pollMs, readHost, input.signal, input.hostsFile, input.onLog) : null;
    let end: Omit<RemoteShardEnd, 'records'>;
    try {
      const opts = watcher ? { timeoutMs: remainingMs(input.deadline), ...watcher.opts } : { timeoutMs: remainingMs(input.deadline), ...(input.signal ? { signal: input.signal } : {}) };
      end = { ok: true, out: String(await transport.session(target, words => input.run('sh', ['-c', sshPipe(`printf '%s' ${shellQuote(request)}`, words, `${verb} ${run} ${id}`, false)], opts))), status: 0 };
    } catch (error) {
      if (watcher?.reason() != null) throw new HostDroppedError(target, watcher.reason()!);
      const failed = error as { status?: number | null; stdout?: unknown; stderr?: unknown; timedOut?: boolean };
      if (failed.timedOut) throw error;
      end = { ok: false, out: `${String(failed.stdout ?? '')}${String(failed.stderr ?? '')}`, status: failed.status ?? null };
    } finally { watcher?.stop(); }
    if (!end.ok && /graphyard-host-shim: yielded borrowed share/i.test(end.out)) throw new HostBusyError(target);
    const fault = trialContainerFault(end.out);
    const said = /Cannot find (?:package|module) '[^'\n]+'[^\n]*/.exec(end.out)?.[0] ?? end.out.replace(/^(?:graphyard|mainworks) trial container: (waiting|starting).*\n/gm, '').slice(-500).trim();
    const drop = async (reason: string): Promise<never> => { if (withRecords) await noteMissingImage(target, end.out); throw new HostDroppedError(target, reason); };
    const closed = (code: number | null) => `the SSH connection to ${target} closed mid-${kind} (exit ${code ?? 'signal'})`;
    const hardDrop = !end.ok && (end.status === 255 || end.status === null || Boolean(fault));
    if (nonce === null) {
      const records = withRecords && (end.ok || end.status !== 255) ? await shim(target, `fetch-records ${run} ${id}`) : '';
      if (hardDrop || (!end.ok && withRecords && !records.trim())) await drop(fault ?? (said || closed(end.status)));
      return { ...end, records };
    }
    if (hardDrop) await drop(fault ?? (said || closed(end.status)));
    const parsed = parseTrialVerdict<{ status?: unknown; records?: unknown }>(end.out, nonce);
    if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
      if (!end.ok && /graphyard-host-shim refuses:/i.test(end.out)) throw new HostDroppedError(target, said);
      return { ok: false, out: `${parsed.stripped ? `${parsed.stripped}\n` : ''}${trialVerdictMissingNonce}`, status: end.status || 1, records: '', verdictError: trialVerdictMissingNonce };
    }
    const records = typeof parsed.value.records === 'string' ? parsed.value.records : '';
    const status = typeof parsed.value.status === 'number' ? parsed.value.status : end.status, ok = end.ok && status === 0;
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
      catch (error) { if (error instanceof HostDroppedError) await noteMissingImage(target, out); throw error; }
    },
    async close() {
      await Promise.all([...ready.entries()].map(async ([target, prepared]) => { const run = await prepared.catch(() => null); if (run) await shim(target, `clean ${run}`).catch(() => {}); }));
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

export function remoteCheckEnd(target: string, out: string): RemoteCheckEnd {
  const exit = /\n(?:graphyard|mainworks)-check exit (\d+)\n?$/.exec(out), fault = trialContainerFault(out);
  if (!exit || fault) throw new HostDroppedError(target, fault ?? (out.slice(-300).trim() || 'the check ended without an exit code'));
  return { out: out.replace(/\n(?:(?:graphyard|mainworks)-check .*\n?)+$/, '\n'), status: Number(exit[1]), steps: [...out.matchAll(/^(?:graphyard|mainworks)-check (services|command|teardown) (\d+)$/gm)].map(match => ({ step: match[1]!, ms: Number(match[2]) })) };
}

const readStateArray = <T>(root: string, file: string): T[] => {
  try { const items = JSON.parse(readFileSync(join(stateDirectory(root), file), 'utf8')); return Array.isArray(items) ? items : []; } catch { return []; }
};
const writeStateArray = async (root: string, file: string, items: readonly unknown[]) => {
  const path = join(stateDirectory(root), file), temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}`;
  await mkdir(dirname(path), { recursive: true }); await writeFile(temporary, `${JSON.stringify(items)}\n`); await rename(temporary, path);
};

export const readRemoteShardRuns = (root: string) => readStateArray<RemoteShardRun>(root, 'remote-shards.json');
export const recordRemoteShardRun = (root: string, run: RemoteShardRun) => writeStateArray(root, 'remote-shards.json', [...readRemoteShardRuns(root), run].slice(-20));
export const readHeatFallbacks = (root: string) => readStateArray<HeatFallbackRecord>(root, 'heat-fallbacks.json');
export async function recordHeatFallback(root: string, entry: HeatFallbackRecord): Promise<void> {
  if (entry.count <= 0) return;
  await writeStateArray(root, 'heat-fallbacks.json', [...readHeatFallbacks(root).filter(item => Date.parse(item.at) >= Date.now() - 24 * 60 * 60_000), entry]);
}
export const heatFallbacksInLastHour = (entries: readonly HeatFallbackRecord[], now = Date.now()) =>
  entries.reduce((sum, entry) => Date.parse(entry.at) >= now - 60 * 60_000 && Date.parse(entry.at) <= now ? sum + entry.count : sum, 0);

/** Master status's remote shard summary over the last 20 trials, or the loop's latest recorded host probes. */
export function remoteShardSummary(runs: readonly RemoteShardRun[], probes?: readonly HostProbe[], listed?: ReadonlySet<string>, factoriesByMachine?: ReadonlyMap<string, readonly string[]>, now = Date.now()) {
  const nonLocalProbes = probes?.filter(probe => !probe.local) ?? [];
  if (!runs.length && !nonLocalProbes.length) return null;
  const shards = runs.reduce((sum, run) => sum + run.shards + (run.e2e?.cases ?? 0), 0), remote = runs.reduce((sum, run) => sum + run.remote + (run.e2e?.remote ?? 0), 0);
  const walls = runs.map(run => run.wallMs).sort((a, b) => a - b), latest = runs.at(-1) ?? null;
  const peaks = runs.map(run => run.celsius).filter((value): value is number => value !== null);
  const cleanReason = (name: string, reason?: string) => reason && listed?.has(machineName(name)) ? stripHostAdd(reason) : reason;
  const rawHosts = (probes ? nonLocalProbes.map(probe => {
    const parsedAt = probe.at ? Date.parse(probe.at) : NaN, stale = Number.isFinite(parsedAt) && now - parsedAt > staleHostReadingMs;
    return { name: probe.host, away: probe.away, reason: probe.reason, celsius: probe.celsius, ...(probe.limit === undefined ? {} : { limit: probe.limit }), ...(probe.sensor ? { sensor: probe.sensor } : {}), readAt: probe.at ?? null, ...(stale ? { stale: true } : {}), state: stale ? 'stale' : probe.away ? 'away' : 'ready', factories: probe.factories };
  }) : latest!.hosts.map(host => ({ ...host, state: host.away ? 'away' : 'ready', factories: undefined as readonly string[] | undefined }))).map(({ reason: rawReason, factories: rawFactories, ...rest }) => {
    const reason = cleanReason(rest.name, rawReason), factories = mergeFactories(rawFactories, factoriesByMachine?.get(machineName(rest.name)));
    return { ...rest, ...(reason ? { reason } : {}), ...(factories.length ? { factories } : {}) };
  });
  const byMachine = new Map<string, (typeof rawHosts)[number] & { factories?: string[] }>();
  for (const host of rawHosts) {
    const key = machineName(host.name), prev = byMachine.get(key), factories = mergeFactories(prev?.factories, 'factories' in host ? host.factories : undefined);
    byMachine.set(key, { ...(prev && (!prev.away || host.away) ? prev : host), ...(factories.length ? { factories } : {}) });
  }
  return {
    trials: runs.length, shardsRemote: `${shards ? Math.round(remote / shards * 100) : 0}%`,
    trialWallSeconds: latest ? { median: Math.round(walls[Math.floor((walls.length - 1) / 2)]! / 1000), latest: Math.round(latest.wallMs / 1000) } : { median: 0, latest: 0 },
    queuedWhileHostIdle: runs.reduce((sum, run) => sum + run.queuedWhileIdle, 0),
    peakCelsius: latest ? { host: latest.host, celsius: peaks.length ? Math.max(...peaks) : null } : { host: '', celsius: null },
    hosts: [...byMachine.values()],
    latest: latest ? { run: latest.label ?? 'merge trial', shards: latest.shards, remote: latest.remote } : { run: 'none', shards: 0, remote: 0 },
  };
}

export const outdatedShimAttention = (probes: readonly Pick<HostProbe, 'host' | 'away' | 'update' | 'updateError' | 'older' | 'perInstallPool' | 'memoryCapped' | 'e2eLocal' | 'migrated' | 'login'>[], listed?: ReadonlySet<string>) => {
  const seen = new Set<string>();
  return probes.flatMap(probe => {
    const key = machineName(probe.host);
    if (seen.has(key)) return [];
    seen.add(key);
    const isListed = listed?.has(key) ?? false, subject = `host ${probe.host}`, add = hostAddCommand(probe.host, probe.login);
    const notes = (prefix = '') => [probe.perInstallPool ? `${prefix}per-install trial-slots pool` : '', probe.memoryCapped ? 'still memory-capped' : ''].filter(Boolean).join(', ');
    if (probe.away && probe.update) return [{ subject, text: `${probe.host} takes no trial shards: its graphyard-host-shim is older than this release`, next: isListed ? `Update the helper on ${key}` : `Run ${add}` }];
    if (!probe.away && probe.updateError) {
      const next = isMissingSignersUpdateError(probe.updateError) ? `Run mainworks host add ${hostLoginTarget(probe.host, probe.login)} once (sudo asked once)` : isListed ? `Fix the helper update error on ${key}; the loop retries hourly` : `Run ${add}`;
      const caveats = notes('with the old ');
      return [{ subject, text: `${probe.host} keeps taking shards${caveats ? ` (${caveats})` : ''} but did not take this release's helper: ${probe.updateError}`, next }];
    }
    if (!probe.away && (probe.older || probe.perInstallPool || probe.memoryCapped)) {
      const detail = `${probe.host} runs an older helper${notes() ? ` (${notes()})` : ''}${probe.e2eLocal ? ', so its e2e cases run on this machine' : ''}`;
      return [{ subject, text: isListed ? detail : `${detail}: run ${add} to update it`, next: isListed ? `The loop updates the helper on ${key} automatically when supported` : `Run ${add}` }];
    }
    return !probe.away && probe.migrated && !isListed ? [{ subject, text: `${probe.host}: updated without sudo (running current helper)`, next: 'No owner action needed; helper updates automatically without sudo' }] : [];
  });
};

export const benchedHostAttention = (probes: readonly Pick<HostProbe, 'host' | 'bench'>[]) => probes.flatMap(probe => probe.bench ? [{
  subject: `host ${probe.host}`, text: `${probe.host} is benched: ${probe.bench.image ? `missing image ${probe.bench.image}` : probe.bench.reason}`,
  next: `Send or rebuild ${probe.bench.image ?? 'the trial base image'} on ${probe.host}; the bench clears after 30 minutes`,
}] : []);

export const connectionResetAttention = (runs: readonly RemoteShardRun[]) => (runs.at(-1)?.hosts ?? []).filter(host => host.away && /connection reset|kex_exchange_identification/i.test(host.reason ?? '')).map(host =>
  ({ subject: `host ${host.name}`, text: `${host.name} takes no trial shards: it reset the SSH connection`, next: `Check that sshd is running on ${host.name}; the next trial tries it again` }));

export function zeroRemoteShareAttention(runs: readonly RemoteShardRun[], probes?: readonly Pick<HostProbe, 'host' | 'local' | 'away'>[]) {
  const large = runs.filter(run => !run.label && run.shards > 10);
  if (large.length < 2) return [];
  const [previous, latest] = large.slice(-2) as [RemoteShardRun, RemoteShardRun];
  if (previous.remote > 0 || latest.remote > 0) return [];
  const readyNames = new Set(probes ? probes.filter(probe => !probe.local && !probe.away).map(probe => probe.host) : latest.hosts.filter(host => host.name !== latest.host && (!host.away || host.freeCores > 0)).map(host => host.name));
  if (!readyNames.size) return [];
  const reasons = [...new Set([...latest.hosts, ...previous.hosts].filter(host => readyNames.has(host.name) && host.reason).map(host => `${host.name}: ${host.reason}`))];
  const detail = reasons.length ? reasons.join('; ') : latest.hosts.some(host => readyNames.has(host.name) && host.celsius !== null && host.celsius >= (host.limit ?? trialHotCelsius)) ? 'every ready host was at or above its heat limit' : 'no shard was placed remotely';
  return [{ subject: 'remote shards', text: `The last two merge trials (${previous.shards} and ${latest.shards} shards) placed 0 shards on ready hosts: ${detail}`, next: 'Inspect the host helper and placement reason above; this clears on the next merge trial that runs a shard remotely' }];
}

const catalogHarness = `\${GRAPHYARD_WARM_DIR:-${warmDirectory}}/harness`;

async function catalogImage(input: { root: string; commit: string; baseTip?: string; image: string; run: ChildRun; deadline: number; version: 'v1' | 'v2' }): Promise<string> {
  const local = localRunner(input.run, input.deadline);
  const warm = input.version === 'v1' ? await ensureWarmImageV1({ ...input, sha: input.commit }) : input.baseTip ? await selectWarmImage({ ...input, sha: input.commit }) : (await ensureWarmImage(input)).tag;
  const source = fileURLToPath(new URL('../..', import.meta.url)), release = await local('git', ['-C', source, 'rev-parse', 'HEAD']).catch(() => randomUUID());
  const key = createHash('sha256').update(`${await imageId(local, input.image)}\n${release}`).digest('hex'), { hash } = await lockfileHash(local, input.root, input.commit);
  const tag = warmImageTag(key, hash, input.version === 'v1' ? undefined : parseWarmImageTag(warm)?.commit ?? input.commit);
  return withHostLock(imageLock, async () => {
    if (await hasImage(local, tag)) return tag;
    const tar = `tar -cf - -C ${shellQuote(source)} src bin scripts/e2e-shard.mjs package.json -C ${shellQuote(dirname(harnessModules))} ${shellQuote(basename(harnessModules))}`;
    await runBuildContainer(local, 'mainworks-catalog', warm, tar, `mkdir -p ${warmDirectory}/harness && tar -xf - -C ${warmDirectory}/harness && chmod -R a+rX ${warmDirectory}/harness`, name => commitWarmContainer(local, ['--change', `ENV GRAPHYARD_WARM_DIR=${warmDirectory}`, name, tag]));
    await pruneWarmImageFamily(tag, local);
    return tag;
  }, { holder: 'a warm catalog image build' });
}

export async function catalogHosts(input: { root: string; commit: string; baseTip?: string; run: ChildRun; deadline: number; screenshots?: boolean; image?: string; hosts?: readonly string[]; read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; signal?: AbortSignal }) {
  const targets = input.hosts ?? await shardHosts(), transport = shardSshSession(input.run), image = input.image ?? trialImage();
  const read = (named: readonly string[]) => readRemoteHosts(named, input.run, transport, input.read);
  const readings = targets.length ? await rereadHotHosts(await read(targets), read, { delayMs: input.heatRereadMs, sleep: input.heatSleep, signal: input.signal }) : [];
  const session = remoteShardSession({ root: input.root, sha: input.commit, image, run: input.run, deadline: input.deadline, signal: input.signal, transport, hosts: readings, warm: version => catalogImage({ root: input.root, commit: input.commit, baseTip: input.baseTip, image, run: input.run, deadline: input.deadline, version }) });
  return {
    readings,
    hosts: readings.filter(reading => underHeatLimit(reading) && underLoadLimit(reading) && supportsNetworkedE2e(reading.verbs)),
    run: async (host: string, index: number, cases: readonly string[]): Promise<TrialE2eCase[]> => {
      const files = cases.map(proof => `e2e/cases/${proof.slice(4)}.json`), reading = readings.find(entry => entry.name === host);
      const ended = await session.run(host, index, files, (list, records) => ['sh', '-c', `exec node --import "${catalogHarness}/node_modules/tsx/dist/loader.mjs" "${catalogHarness}/scripts/e2e-shard.mjs" "$@"`, 'sh', list, records, String(remainingMs(input.deadline)), ...(input.screenshots ? ['screenshots'] : [])], Math.max(1, Math.floor(reading?.cores ?? 1)), 'run-e2e');
      return ended.verdictError ? cases.map(proof => ({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: ended.verdictError! })) : ended.records.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as TrialE2eCase);
    },
    close: () => session.close(),
  };
}

export async function hostableTrialCase(worktree: string, name: string, read?: (path: string) => Promise<string>): Promise<boolean> {
  if (name === featureMapCaseId) return false;
  const readSource = read ?? (file => readFile(join(worktree, file), 'utf8'));
  let definition: Awaited<ReturnType<typeof loadCase>>['definition'];
  try { definition = read ? parseCase(`e2e/cases/${name}.json`, await readSource(`e2e/cases/${name}.json`)) : (await loadCase(worktree, `e2e/cases/${name}.json`)).definition; } catch { return false; }
  if (definition.environment !== localEnvironment || definition.secrets.length || definition.tags.some(tag => tag === 'compose' || tag === 'fixture' || tag === 'sandbox')) return false;
  const declared = read ? declaredServeFromText(await readSource('graphyard.json').catch(() => null)) : declaredServe(worktree);
  const application = declared.applications.find(entry => entry.id === declared.bindings[name]) ?? (declared.serve ? null : declared.applications.length === 1 ? declared.applications[0]! : null);
  if (application?.kind === 'compose') return false;
  const runs = definition.steps.flatMap(step => step.kind === 'command' ? [step.run] : []).join('\n');
  return !localOnlyTestPattern.test(runs) && caseTestsRemoteable([...new Set(runs.match(/tests\/[\w./-]+\.[cm]?[jt]s/g) ?? [])], readSource);
}

export async function trialE2eOnHosts(input: { root: string; commit: string; baseTip?: string; proofs: readonly string[]; run: ChildRun; deadline: number; image?: string; hosts: readonly string[]; read?: (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; signal?: AbortSignal }) {
  const here: string[] = [], faults: string[] = [], cases: TrialE2eCase[] = [], remote = await catalogHosts({ ...input, screenshots: true });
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
