// Concern: restarting the master loop — through its supervising unit when one runs it (GY-1603), detached otherwise — and the loop's own exit once stopped.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { localDirectory } from '../onboarding.js';
import { loopStopTimeoutSeconds, loopUnitDirectory, loopUnitOf, testSuiteHomeGuard, type LoopSupervisorHost } from '../install/loop-unit.js';
import { systemdCommandLineWords } from '../install/units.js';
import type { MasterConfig } from './profiles.js';
import { atomicPrivateText } from '../private-file.js';
import { defaultChildRun } from '../child-runner.js';
import { knownGoodCli, knownGoodState } from './known-good.js';
import { installDirectory } from '../install/secrets.js';
import { installIdFor } from '../install/types.js';
import { launchdSystemctl } from '../install/launchd.js';
import { installLauncherPath, resolvedLauncher } from '../install/cli-release.js';

/** `systemctl --user ARGS`, returning stdout and throwing on a failed command; through the bounded asynchronous runner, since the loop reaches this module (GY-125). */
export type UserSystemctl = (args: string[], timeoutMs?: number) => Promise<string> | string;
const userSystemctl: UserSystemctl = (args, timeoutMs = 30_000) => process.platform === 'darwin' ? launchdSystemctl(args) : defaultChildRun('systemctl', ['--user', ...args], { timeoutMs });

type LoopLock = { pid: number; host: string; heartbeatAt: string; startedAt?: string };
/** This install's loop unit, as systemd reports it when it starts this install's loop: its name and its main process (0 while down or between restarts). */
export interface SupervisingUnit { unit: string; mainPid: number }
export interface RestartOptions { timeoutMs?: number; systemctl?: UserSystemctl; host?: LoopSupervisorHost; platform?: NodeJS.Platform; targetCli?: string }
/** This install's loop command: its configured CLI launcher and repository, whose install directory (`installDir` overrides it) may hold the known-good pin master init writes into the unit instead (GY-1529). */
export type LoopInstall = Pick<MasterConfig, 'cliPath'> & Partial<Pick<MasterConfig, 'repository'>> & { installDir?: string };

const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
const activeUnitStates = new Set(['active', 'activating', 'reloading', 'deactivating']);
const canEditUnitDirectory = (unitDirectory: string) => {
  try { testSuiteHomeGuard(unitDirectory); return true; } catch { return false; }
};
function unitWord(value: string) {
  if (/[\r\n\0"\\]/.test(value)) throw new Error(`The loop's CLI path cannot be written as a systemd setting: ${value}`);
  return /\s/.test(value) ? `"${value}"` : value;
}
async function writeUnitFile(unitPath: string, text: string) {
  const temporary = `${unitPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { mode: 0o644, flag: 'wx' });
  await rename(temporary, unitPath);
}
function resolveInstallDir(install: LoopInstall) {
  if (install.installDir) return install.installDir;
  if (!install.repository) return null;
  try { return installDirectory(installIdFor(install.repository)); } catch { return null; }
}
function preferredCli(install: LoopInstall) {
  const directory = resolveInstallDir(install);
  if (directory && existsSync(installLauncherPath(directory))) return installLauncherPath(directory);
  if (directory && knownGoodState(directory)) return knownGoodCli(directory);
  return install.cliPath;
}
/**
 * The CLIs this install's unit may run: config.cliPath, the install's one stable launcher (GY-3337,
 * which starts the release the install serves), and the known-good pin master init writes instead
 * while one is promoted (loopUnitText, GY-1529). A pin that was never promoted is not this
 * install's CLI.
 */
function installClis(install: LoopInstall, targetCli?: string) {
  const directory = resolveInstallDir(install);
  const clis = directory
    ? [install.cliPath, ...(existsSync(installLauncherPath(directory)) ? [installLauncherPath(directory)] : []), ...(knownGoodState(directory) ? [knownGoodCli(directory)] : [])]
    : [install.cliPath];
  if (targetCli && !clis.some(cli => canonical(cli) === canonical(targetCli))) clis.push(targetCli);
  return clis;
}
/**
 * Why the unit's effective ExecStart (drop-ins applied: `{ path=… ; argv[]=NODE CLI master run ; … }`)
 * does not start this install's loop, or null when it does: exactly a Node interpreter running one of
 * this install's CLIs (installClis) with `master run`. Any other executable or CLI — an unpromoted
 * pin included, and even one whose arguments end in `master run` — would let a restart report a new MainPID while no coordinator loop runs.
 */
function execStartMismatch(execStart: string, install: LoopInstall, targetCli?: string): string | null {
  const path = /(?:^|[{;\s])path=([^;\s]+)/.exec(execStart)?.[1];
  const argv = /argv\[\]=([^;]*)/.exec(execStart)?.[1].trim().split(/\s+/).filter(Boolean) ?? [];
  const command = argv.join(' ') || '(none)';
  if (argv.length !== 4 || argv[2] !== 'master' || argv[3] !== 'run') return `its effective ExecStart runs ${command}, not exactly NODE CLI master run`;
  const node = (file: string) => /^node(js)?(\d[\d.]*)?$/.test(basename(file));
  const foreign = [path, argv[0]].find(file => file && !node(file));
  if (foreign) return `its effective ExecStart executable ${foreign} is not node`;
  const clis = installClis(install, targetCli);
  if (!clis.some(cli => canonical(cli) === canonical(argv[1]))) return `its effective ExecStart runs the CLI ${argv[1]}, not this install's ${clis.join(' or ')}`;
  return null;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };

async function unitProperties(systemctl: UserSystemctl, unit: string) {
  const text = await systemctl(['show', '--property=LoadState', '--property=ActiveState', '--property=MainPID', '--property=WorkingDirectory', '--property=ExecStart', unit]);
  return Object.fromEntries(text.split(/\r?\n/).filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));
}
/**
 * The unit this install's checkout owns on this host, when one is installed for it: loaded and
 * rooted in exactly ROOT. `mismatch` says why its effective ExecStart does not start this install's
 * loop (GY-1616); null when it does, in which case the unit is the loop's supervisor whatever its
 * active state, because `systemctl restart` starts it (GY-3337: a detached `master run` beside an
 * installed unit is the crash-looping fault this module exists to prevent). A unit of the same name
 * rooted in another checkout is another install's loop and never this one's. Null when there is
 * none; throws when systemd cannot be asked but this checkout's unit file is installed, since
 * spawning a second, unsupervised loop beside a unit that may be running must not happen.
 */
interface LoopUnitInspection { unit: string; mainPid: number; activeState: string; mismatch: string | null }
async function inspectLoopUnit(root: string, install: LoopInstall, options: Pick<RestartOptions, 'systemctl' | 'host' | 'platform' | 'targetCli'>): Promise<LoopUnitInspection | null> {
  if (!['linux', 'darwin'].includes(options.platform ?? process.platform)) return null;
  const systemctl = options.systemctl ?? userSystemctl, host = options.host ?? {};
  const unit = loopUnitOf(root, loopUnitDirectory(host), host.home);
  let properties: Record<string, string>;
  try { await systemctl(['show-environment']); properties = await unitProperties(systemctl, unit); }
  catch (error) {
    // Only a unit file rooted in this checkout is this install's loop; any other leaves the detached restart.
    const file = join(loopUnitDirectory(host), unit), home = host.home ?? homedir();
    const rooted = existsSync(file) && readFileSync(file, 'utf8').split(/\r?\n/).find(line => line.startsWith('WorkingDirectory='))?.slice('WorkingDirectory='.length).replace(/^[-!+]+/, '').replace(/%h/g, home).trim();
    if (!rooted || canonical(rooted) !== canonical(root)) return null;
    throw new Error(`The systemd user manager could not be asked about ${unit}, which is installed for this loop, so it was not restarted (a second, unsupervised loop is never started beside it): ${error instanceof Error ? error.message.split('\n')[0] : String(error)}. From a host shell: systemctl --user restart ${unit}`);
  }
  if (properties.LoadState !== 'loaded') return null;
  const directory = (properties.WorkingDirectory ?? '').replace(/^[-!+]+/, '');
  if (!directory || canonical(directory) !== canonical(root)) return null;
  // A unit whose effective command was overridden to anything but this install's `master run` is
  // not this loop's supervisor, and restarting it would report a restart while no loop runs.
  return { unit, mainPid: Number(properties.MainPID) || 0, activeState: properties.ActiveState ?? '', mismatch: execStartMismatch(properties.ExecStart ?? '', install, options.targetCli) };
}

/** This install's loop unit as systemd reports it, when its unit is installed for this checkout and starts this install's loop: its name, whether it is up (MainPID 0 between restarts) and its main process. */
export async function supervisingUnit(root: string, install: LoopInstall, options: Pick<RestartOptions, 'systemctl' | 'host' | 'platform'> = {}): Promise<SupervisingUnit | null> {
  const found = await inspectLoopUnit(root, install, options);
  return found && !found.mismatch ? { unit: found.unit, mainPid: found.mainPid } : null;
}

/** SIGTERM PID and wait for it to exit; ESRCH means it is already stopped; past the bound it is killed. */
async function stopProcess(pid: number, timeoutMs: number) {
  try { process.kill(pid, 'SIGTERM'); }
  catch (error: any) { if (error?.code === 'ESRCH') return 'stopped' as const; throw error; }
  const deadline = Date.now() + timeoutMs;
  while (alive(pid)) {
    if (Date.now() > deadline) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } return 'killed' as const; }
    await new Promise(done => setTimeout(done, 200));
  }
  return 'stopped' as const;
}

/**
 * Restart this host's master loop. Under this install's unit (GY-1603, GY-3337, GY-4235) the restart
 * rewrites the unit's ExecStart to the target release when needed, reloads systemd, and restarts
 * through `systemctl --user restart UNIT` — restoring the previous unit and leaving it running if
 * the new one cannot start. A missing recorded process (ESRCH) is treated as already stopped. Only
 * where no unit of this install answers — no systemd user manager, or a unit rooted in another
 * checkout — is the running loop stopped and a fresh one started detached, logging beside the config.
 */
export async function restartMasterLoop(root: string, config: MasterConfig, lock: LoopLock | null, options: RestartOptions = {}) {
  if (lock && lock.host !== config.hostId && Date.now() - Date.parse(lock.heartbeatAt) < 3 * config.run.intervalSeconds * 1000) throw new Error(`The master loop runs on ${lock.host} (pid ${lock.pid}); restart it on that host`);
  const timeoutMs = options.timeoutMs ?? 30_000, systemctl = options.systemctl ?? userSystemctl;
  const holder = lock && lock.host === config.hostId && alive(lock.pid) ? lock.pid : null;
  const found = await inspectLoopUnit(root, config, options);
  const unitDirectory = loopUnitDirectory(options.host ?? {});
  const unitPath = found ? join(unitDirectory, found.unit) : null;
  const desiredCli = options.targetCli ?? (found?.mismatch ? preferredCli(config) : undefined);
  let previousText: string | null = null;
  let rewritten = false;
  if (found && unitPath && desiredCli && canEditUnitDirectory(unitDirectory) && existsSync(unitPath)) {
    const currentText = await readFile(unitPath, 'utf8');
    const line = /^ExecStart=(.*)$/m.exec(currentText);
    const words = line ? systemdCommandLineWords(line[1]!) : [];
    const isNodeLoop = words.length === 4 && /^node(js)?(\d[\d.]*)?$/.test(basename(words[0]!)) && words[2] === 'master' && words[3] === 'run';
    const currentLauncher = words[1] ?? '';
    const resolvedCurrent = currentLauncher ? resolvedLauncher(currentLauncher) : null;
    const needsRewrite = isNodeLoop && (
      canonical(currentLauncher) !== canonical(desiredCli)
      || (resolvedCurrent !== null && canonical(resolvedCurrent) !== canonical(desiredCli))
    );
    if (needsRewrite) {
      previousText = currentText;
      const nextText = currentText.replace(line![0], `ExecStart=${unitWord(words[0]!)} ${unitWord(desiredCli)} master run`);
      await writeUnitFile(unitPath, nextText);
      rewritten = true;
      try {
        await systemctl(['daemon-reload']);
        const reloaded = await unitProperties(systemctl, found.unit);
        found.mainPid = Number(reloaded.MainPID) || 0;
        found.activeState = reloaded.ActiveState ?? found.activeState;
        found.mismatch = execStartMismatch(reloaded.ExecStart ?? '', config, options.targetCli);
      } catch (error) {
        await writeUnitFile(unitPath, previousText).catch(() => {});
        await Promise.resolve(systemctl(['daemon-reload'])).catch(() => {});
        const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
        throw new Error(`Could not start ${found.unit}: ${reason}`);
      }
    }
  }
  if (found && !found.mismatch) {
    const wasActive = activeUnitStates.has(found.activeState);
    const unsupervised = holder !== null && holder !== found.mainPid ? { pid: holder, result: await stopProcess(holder, timeoutMs) } : null;
    // Blocking: systemd stops the loop (SIGTERM, SIGKILL past TimeoutStopSec) and starts the next before it returns.
    try {
      await systemctl(['restart', found.unit], (loopStopTimeoutSeconds + 60) * 1000);
      const after = await unitProperties(systemctl, found.unit);
      const started = Number(after.MainPID) || null;
      const active = activeUnitStates.has(after.ActiveState ?? '');
      if (!active || !started) throw new Error(`${found.unit} is ${after.ActiveState || 'inactive'} after restart`);
      return { supervisor: found.unit, stopped: found.mainPid || null, unsupervised, started, log: null, mismatch: null };
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
      if (rewritten && previousText !== null && unitPath) {
        await writeUnitFile(unitPath, previousText).catch(() => {});
        await Promise.resolve(systemctl(['daemon-reload'])).catch(() => {});
      }
      if (wasActive) {
        const current = await Promise.resolve(unitProperties(systemctl, found.unit)).catch(() => null);
        if (!current || !activeUnitStates.has(current.ActiveState ?? '')) {
          await Promise.resolve(systemctl(['start', found.unit], (loopStopTimeoutSeconds + 60) * 1000)).catch(() => {});
        }
      }
      throw new Error(`Could not start ${found.unit}: ${reason}`);
    }
  }
  if (rewritten && previousText !== null && unitPath) {
    await writeUnitFile(unitPath, previousText).catch(() => {});
    await Promise.resolve(systemctl(['daemon-reload'])).catch(() => {});
  }
  const mismatch = found
    ? `${found.unit} was not restarted: ${found.mismatch}; the unit was stopped first, so systemd does not bring its loop back beside the detached one (fix: mainworks master init --token-stdin --replace-supervisor rewrites it onto this install's launcher); the loop was restarted detached instead`
    : null;
  if (found) await systemctl(['stop', found.unit], (loopStopTimeoutSeconds + 60) * 1000);
  let stopped: number | null = null;
  if (holder !== null) {
    try {
      process.kill(holder, 'SIGTERM'); stopped = holder;
      const deadline = Date.now() + timeoutMs;
      while (alive(holder)) {
        if (Date.now() > deadline) throw new Error(`Master loop pid ${holder} did not stop within ${Math.round(timeoutMs / 1000)} seconds; it was not restarted`);
        await new Promise(done => setTimeout(done, 200));
      }
    } catch (error: any) {
      if (error?.code !== 'ESRCH') throw error;
    }
  }
  const log = resolve(await localDirectory(root), 'master-run.log');
  const { openSync } = await import('node:fs'); const { spawn } = await import('node:child_process');
  const output = openSync(log, 'a', 0o600);
  const child = spawn(process.execPath, [config.cliPath, 'master', 'run'], { cwd: root, detached: true, stdio: ['ignore', output, output] });
  child.unref();
  return { supervisor: null, stopped, unsupervised: null, started: child.pid ?? null, log, mismatch };
}

/**
 * A stopped loop's process exits (GY-1603). The loop logs its stop and prints its summary, but a
 * handle nobody closed — a keep-alive socket, a timer, a child's pipe — kept the process alive, so
 * the unit stayed active with no cycle running and no restart coming. Once stopped the process exits
 * after `graceMs` (stdout flushes first); from the signal on it exits within the unit's stop bound
 * whatever the shutdown is still waiting on. Both timers are unreferenced, so a process that would
 * exit anyway is never held for them.
 */
export function exitWhenStopped(proc: Pick<NodeJS.Process, 'once' | 'exit'> & { exitCode?: number | string | null | undefined } = process, options: { graceMs?: number; boundMs?: number; signals?: NodeJS.Signals[] } = {}) {
  const exit = () => proc.exit(Number(proc.exitCode ?? 0) || 0);
  const arm = (ms: number) => setTimeout(exit, ms).unref();
  for (const signal of options.signals ?? ['SIGTERM', 'SIGINT'] as NodeJS.Signals[]) proc.once(signal, () => arm(options.boundMs ?? (loopStopTimeoutSeconds - 10) * 1000));
  return { stopped: () => arm(options.graceMs ?? 2_000) };
}

/**
 * What a `master run` refused on the lock records, beside the config, for `master status` (GY-1603).
 * Published by rename, never rewritten in place: a status read during a refusal sees the previous
 * record or the new one, never an empty or partial file that would drop the holder's attention item,
 * and a refusal interrupted mid-write leaves the previous record readable.
 */
export interface LockRefusal { holder: { pid: number; host: string; startedAt: string | null }; refusedAt: string; count: number }
const refusalFile = async (root: string) => resolve(await localDirectory(root), 'master-lock-refusal.json');
export async function recordLockRefusal(root: string, holder: LoopLock, at = new Date()) {
  const previous = await readLockRefusal(root);
  const same = previous && previous.holder.pid === holder.pid && previous.holder.host === holder.host;
  const record: LockRefusal = { holder: { pid: holder.pid, host: holder.host, startedAt: holder.startedAt ?? null }, refusedAt: at.toISOString(), count: same ? previous.count + 1 : 1 };
  await atomicPrivateText(await refusalFile(root), `${JSON.stringify(record)}\n`);
  return record;
}
/**
 * A `master run` (RUN), with its refusal on another live loop's lock recorded for `master status`
 * when HELD is that lock as the run read it. The refusal is rethrown: the run still fails, and its
 * supervisor restarts it into the same refusal, each one counted.
 */
export async function recordingLockRefusal<T>(root: string, held: LoopLock | null, run: Promise<T>): Promise<T> {
  try { return await run; }
  catch (error) {
    if (held && String((error as Error)?.message).startsWith('Another Mainworks master loop holds')) await recordLockRefusal(root, held).catch(() => {});
    throw error;
  }
}
export async function readLockRefusal(root: string): Promise<LockRefusal | null> {
  try { return JSON.parse(await readFile(await refusalFile(root), 'utf8')) as LockRefusal; } catch { return null; }
}
