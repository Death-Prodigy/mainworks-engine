import { readInstallLoopCode } from './loop-code.js';
import { access, lstat, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { checkAgentEnvironment, discoverAgentEnvironments } from './master/environments.js';
import type { AgentEnvironment } from './master/profiles.js';
import { sharedGitPaths, workerPaths } from './worker-sandbox.js';
import type { LoopCodeReading } from './repository-setup.js';
import { installUnitsFile, installUnitsPath, parseInstallUnits, systemdCommandLineWords, unitCheckout, userUnitDirectory } from './install/units.js';
import { installDirectory } from './install/secrets.js';
import { installIdFor } from './install/types.js';
import { unitLauncherFault } from './install/cli-release.js';
import { underTestRunner } from './runtime-environment.js';
import { readLockRefusal, type LockRefusal, type UserSystemctl } from './master/loop-restart.js';
import { defaultChildRun } from './child-runner.js';
import { herdrInstaller, herdrServerUnit } from './herdr-host.js';
import { readServeRecord, serveRecordPath } from './serve-app.js';
import { deployCheckoutOf } from './install/loop-unit.js';
import { repositoryFromRemote } from './onboarding.js';
import { landlockRefusal } from './landlock.js';
import { launchdSystemctl } from './install/launchd.js';
import { bwrapOnPath } from './master/confinement.js';
import { MINIMUM_NODE_MAJOR } from './install/local.js';
import { appArmorEnabled, trialAppArmorFix, trialAppArmorProfile } from './merge-writer/trial-apparmor.js';
import { trialContainerLaunch, trialImage } from './merge-writer/trial-container.js';
import { setting } from './setting.js';
import { stateDirectory } from './install/layout.js';

/**
 * The prerequisites that `mainworks doctor` can check from this machine (GY-1352).
 * Each is a named pass/fail line naming the command that fixes it, so an
 * agent setting Mainworks up from nothing reads the next step off doctor's output instead of guessing.
 */
export const setupSteps = {
  install: 'run mainworks up from this checkout',
  environments: 'run mainworks up and connect agent accounts at the Setup link it prints',
  sandbox: 'install bubblewrap: sudo apt install bubblewrap (Debian/Ubuntu) or sudo pacman -S bubblewrap (Arch)',
  herdr: `install Herdr as the README's Herdr prerequisite says: ${herdrInstaller}`,
  kernel: 'boot Linux 7.0 or later, which offers Landlock ABI 9 (Ubuntu 26.04: sudo apt install linux-image-oem-7.3, then reboot)',
  trialAppArmor: trialAppArmorFix,
  loopCode: 'rerun mainworks up --agent from this checkout',
  unitOverrides: 'remove the conflicting systemd drop-in this line names, then rerun mainworks up --agent',
  loopUnitRelease: 'run mainworks master init --token-stdin --replace-supervisor from this checkout so the unit starts the release this install serves',
  loopLock: 'run mainworks master restart on that host: it restarts the loop through its unit, or stops the unit before a detached one, so a single loop remains',
  deploySource: 'restart this install\'s deploy unit (mainworks upgrade --watch), which replaces the worktree with a standalone clone at the same commit',
  node: `install Node ${MINIMUM_NODE_MAJOR} or newer (the README prerequisites give the command for your distribution), then rerun doctor with it`,
  serve: 'restart this install\'s deploy unit so it checks main out, builds and serves it again (mainworks upgrade --watch)',
} as const;

export interface SetupCheck { id: string; status: 'pass' | 'fail'; detail: string; step: string }

export interface SetupFromZeroInput {
  /** The managed repository's checkout doctor runs in. */
  root: string;
  /** This install's directory, whose deploy checkout doctor judges (GY-3350); defaults to the one for the root's origin repository. */
  installDir?: string;
  env?: NodeJS.ProcessEnv;
  /** The server's GET /api/status answer, or null with the failure when it did not answer. */
  status: any | null;
  failure?: string;
  /** Whether the plane's unauthenticated /healthz answered, so a missing or refused credential is not read as an unreachable plane. */
  reachable?: boolean;
  /** The master credential file doctor read with (`masterCredential`), when GRAPHYARD_TOKEN(_FILE) is unset. */
  masterCredential?: string | null;
  /** Where the agent environments live (`~/.coding_agents` unless GRAPHYARD_AGENT_ENVIRONMENTS). */
  environments: string;
  /** Probes that the worker confinement can write PATHS; null when it can, else the reason. */
  sandbox?: (paths: string[]) => string | null;
  /** GY-1859: what the install's loop and executor units run against this CLI; read beside the install when unset here. */
  loopCode?: LoopCodeReading | null;
  /** GY-2159: `systemctl --user ARGS` for the unit-overrides line; the user manager when unset here. */
  systemctl?: UserSystemctl;
  platform?: NodeJS.Platform;
  /** GY-3169: the host's Landlock ABI reader; the landlock line appears only when given. */
  landlockAbi?: () => number;
  /** GY-3325: the Node version doctor runs under; process.versions.node when unset here. */
  nodeVersion?: string;
  /** GY-3339: starts a nested sandbox in a trial container; null when it starts, else its output. Asked only on an AppArmor host. */
  trialSandbox?: () => string | null;
  /** GY-3337: the loop-lock refusal doctor reads; the record beside the config when unset here. */
  lockRefusal?: LockRefusal | null;
}

const writable = async (path: string) => { try { await access(path, constants.W_OK); return true; } catch { return false; } };
const readJson = async (file: string) => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } };
/** A config file the launcher must rewrite (folder trust) is writable, or absent from a writable home. */
const rewritable = async (file: string) => { try { await stat(file); return writable(file); } catch { return writable(dirname(file)); } };

/** Bubblewrap's own probe, as the worker confinement runs it, with PATHS bound writable. */
function bubblewrapProbe(paths: string[]): string | null {
  const binds = paths.flatMap(path => ['--bind', path, path]);
  try {
    execFileSync(bwrapOnPath() ?? 'bwrap', ['--ro-bind', '/', '/', ...binds, '--dev', '/dev', '--proc', '/proc', '--unshare-all', '--share-net', '--die-with-parent', '--', 'sh', '-c', paths.map(path => `test -w '${path.replace(/'/g, `'\\''`)}'`).join(' && ')], { stdio: 'ignore', timeout: 20_000 });
    return null;
  } catch (error: any) { return error.code === 'ENOENT' ? 'bubblewrap (bwrap) is not installed' : `bwrap could not write them: ${error.message.split('\n')[0]}`; }
}

/** GY-3339: a trial container, as merge trials create it, starting the nested sandbox its tests start. */
function trialSandboxProbe(): string | null {
  const [command, ...args] = trialContainerLaunch({ image: trialImage(), mounts: [], network: 'none' });
  try {
    execFileSync(command!, [...args, 'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-user', '--unshare-pid', 'true'], { cwd: '/', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    return null;
  } catch (error: any) { return `${error.stderr ?? ''}${error.stdout ?? ''}`.trim().split('\n').slice(-2).join(' ') || String(error.message).split('\n')[0]; }
}

/**
 * The master (coordinator) credential `install --apply` or `master init` recorded in
 * .graphyard/master.json for this server (GY-1412): the identity a setup agent drives doctor with,
 * so no step hands an agent the human operator's credential. Null when GRAPHYARD_TOKEN(_FILE)
 * already chose a credential, or no 0600 master credential is recorded for this server.
 */
export async function masterCredential(root: string, base: string, env: NodeJS.ProcessEnv = process.env): Promise<{ file: string; token: string } | null> {
  if (setting('TOKEN_FILE', env) || setting('TOKEN', env)) return null;
  try {
    const config = JSON.parse(await readFile(resolve(stateDirectory(root), 'master.json'), 'utf8'));
    if (new URL(config.url).origin !== new URL(base).origin) return null;
    const file = resolve(config.credentialFile), info = await lstat(file);
    const token = (await readFile(file, 'utf8')).trim();
    return info.isFile() && !(info.mode & 0o077) && token.length >= 32 ? { file, token } : null;
  } catch { return null; }
}

/** An authenticated GET against the control plane, as the CLI's own requests make it. */
export const planeRequest = (base: string, token: string) => async (path: string) => {
  const response = await fetch(`${base}/api/${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  const body = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(body));
  return body;
};

/** Whether the plane's unauthenticated /healthz answers: reachable, whatever the credential. */
export async function planeAnswers(base: string): Promise<boolean> {
  try { return (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(10_000) })).ok; } catch { return false; }
}

/**
 * Doctor's next action (GY-1412): the readiness checklist's, except that while the control plane
 * itself fails, the line naming the step that installs or connects it comes first, so a fresh
 * machine is never sent to `init --url SERVER --token-stdin` before any server exists.
 */
export function setupNext(readiness: { next: string; items: { id: string; status: string }[] }, checks: SetupCheck[]) {
  const firstGap = readiness.items.find(item => item.status !== 'ready');
  const plane = checks.find(check => check.status === 'fail' && check.step === setupSteps.install);
  return plane && firstGap && ['server', 'credential-role'].includes(firstGap.id) ? setupLine(plane) : readiness.next;
}

async function credentialsCheck(root: string, env: NodeJS.ProcessEnv, master?: string | null): Promise<SetupCheck> {
  if (master) return { id: 'credentials-file', status: 'pass', step: setupSteps.install, detail: `the master credential ${master} (.graphyard/master.json) is present with mode 0600` };
  const named = setting('TOKEN_FILE', env) ? resolve(setting('TOKEN_FILE', env)!) : null;
  const file = named ?? resolve(stateDirectory(root), 'connection.json');
  const check = (status: SetupCheck['status'], detail: string): SetupCheck => ({ id: 'credentials-file', status, detail, step: setupSteps.install });
  let info;
  try { info = await lstat(file); } catch {
    return check('fail', named ? `GRAPHYARD_TOKEN_FILE ${file} does not exist` : setting('TOKEN', env) ? 'the credential is only in GRAPHYARD_TOKEN; no credentials file holds it' : `${file} does not exist and GRAPHYARD_TOKEN_FILE is unset`);
  }
  if (!info.isFile()) return check('fail', `${file} is not a regular file`);
  if (info.mode & 0o077) return check('fail', `${file} has mode 0${(info.mode & 0o777).toString(8)}; it must be 0600`);
  if (!named && !(await readJson(file))?.token) return check('fail', `${file} holds no credential; store one with init --url SERVER --token-stdin`);
  return check('pass', `${file} is present with mode 0600`);
}

async function environmentChecks(directory: string): Promise<SetupCheck[]> {
  let found: AgentEnvironment[];
  try { found = await discoverAgentEnvironments(directory); } catch (error: any) { return [{ id: 'agent-environments', status: 'fail', detail: `${directory} is unreadable: ${error.message}`, step: setupSteps.environments }]; }
  if (!found.length) return [{ id: 'agent-environments', status: 'fail', detail: `no agent environment (claude-a, codex-a, ...) under ${directory}`, step: setupSteps.environments }];
  return Promise.all(found.map(async environment => {
    const gaps: string[] = [];
    const health = await checkAgentEnvironment(environment, { quota: false, cacheMs: 0 });
    if (!health.loggedIn) gaps.push('not logged in');
    if (environment.kind === 'claude') {
      if ((await readJson(resolve(environment.home, 'settings.json')))?.skipDangerousModePermissionPrompt !== true) gaps.push('the bypass-permissions consent is not recorded (settings.json skipDangerousModePermissionPrompt)');
      if ((await readJson(resolve(environment.home, '.claude.json')))?.hasCompletedOnboarding !== true) gaps.push('first-run onboarding is not complete (.claude.json hasCompletedOnboarding)');
      if (!(await rewritable(resolve(environment.home, '.claude.json')))) gaps.push('.claude.json is not writable, so folder trust cannot be recorded at launch');
    }
    if (environment.kind === 'codex' && !(await rewritable(resolve(environment.home, 'config.toml')))) gaps.push('config.toml is not writable, so folder trust cannot be recorded at launch');
    return { id: `agent-environment:${environment.name}`, status: gaps.length ? 'fail' : 'pass', step: setupSteps.environments,
      detail: gaps.length ? `${environment.kind} at ${environment.home}: ${gaps.join('; ')}` : `${environment.kind} at ${environment.home} is logged in and past its first-run prompts` } satisfies SetupCheck;
  }));
}

async function sandboxCheck(root: string, probe: (paths: string[]) => string | null): Promise<SetupCheck> {
  const check = (status: SetupCheck['status'], detail: string): SetupCheck => ({ id: 'worker-sandbox', status, detail, step: setupSteps.sandbox });
  const paths = workerPaths(root);
  if (!paths.commonDir) return check('fail', `${root} is not a Git checkout`);
  const shared = sharedGitPaths(paths.commonDir);
  const existing = (await Promise.all(shared.map(async path => (await stat(path).then(entry => entry.isDirectory(), () => false)) ? path : null))).filter((path): path is string => !!path);
  const unwritable = (await Promise.all(existing.map(async path => (await writable(path)) ? null : path))).filter(Boolean);
  if (unwritable.length) return check('fail', `this user cannot write ${unwritable.join(', ')}`);
  const refused = probe(existing);
  return refused ? check('fail', `the worker confinement cannot write the shared Git paths: ${refused}`) : check('pass', `the worker confinement writes ${existing.length} shared Git paths under ${paths.commonDir}`);
}

/** One printable line per check: `PASS id: detail`, or `FAIL id: detail (fix: step)`. */
export const setupLine = (check: SetupCheck) => check.status === 'pass' ? `PASS ${check.id}: ${check.detail}` : `FAIL ${check.id}: ${check.detail} (fix: ${check.step})`;

/**
 * GY-1859: the loop-code line. A loop or executor unit on another checkout or commit — a slot's
 * own registration commit included — is one FAIL naming both paths and the rerun that rewrites the
 * units to this CLI; an install whose units record is unreadable fails too, and a host holding no
 * unit of this install records no line at all, since there is nothing on it to judge.
 */
async function loopCodeCheck(root: string, injected: LoopCodeReading | null | undefined): Promise<SetupCheck | null> {
  // Read where the units run (up's readInstallLoopCode): a self-contained host's on that host, never this machine's.
  const code = injected !== undefined ? injected : await readInstallLoopCode(root).catch(() => null);
  const check = (status: SetupCheck['status'], detail: string): SetupCheck => ({ id: 'loop-code', status, step: setupSteps.loopCode, detail });
  if (!code) return check('fail', 'the units this install runs could not be read');
  if (code.error) return check('fail', `the units this install records are unreadable: ${code.error}`);
  if (!code.loop) return null;
  const stale = code.loopStale;
  if (stale) return check('fail', `${stale}: rerun mainworks up${code.repository ? ` --repo ${code.repository}` : ''} --agent from this checkout (${code.cli.root}); its master-loop step rewrites the units to it and restarts them`);
  return check('pass', `the loop${code.loop ? ` (${code.loop.unit} at ${code.loop.path})` : ''}${code.loopCommit ? ` at ${code.loopCommit.slice(0, 12)}` : ''} runs this checkout (${code.cli.root})`);
}

/**
 * GY-2159: the unit-overrides line. The install renders its loop and Herdr units whole and writes
 * no drop-in, so every drop-in systemd applies to one of them — a stopgap a person left on the host —
 * is one FAIL naming its path, the unit and the Environment it sets; none is one PASS. A checkout
 * recording no units (or not on Linux) prints no line; a manager that cannot be asked fails.
 */
async function unitOverridesChecks(root: string, systemctl: UserSystemctl, platform: NodeJS.Platform): Promise<SetupCheck[]> {
  if (platform !== 'linux') return [];
  let units;
  try { units = parseInstallUnits(await readFile(installUnitsPath(root), 'utf8'), installUnitsFile, () => { throw new Error('absent'); }); } catch { return []; }
  const check = (status: SetupCheck['status'], detail: string): SetupCheck => ({ id: 'unit-overrides', status, step: setupSteps.unitOverrides, detail });
  const herdr = herdrServerUnit(null);
  const overrides = new Map<string, string>();
  try {
    for (const unit of [units.master, herdr]) {
      const shown = String(await systemctl(['show', '--property=LoadState', '--property=DropInPaths', unit]));
      if (/^LoadState=not-found$/m.test(shown)) continue;
      for (const path of /^DropInPaths=(.*)$/m.exec(shown)?.[1].trim().split(/\s+/).filter(Boolean) ?? []) if (!overrides.has(path)) overrides.set(path, unit);
    }
  } catch (error: any) { return [check('fail', `systemctl --user could not be asked for the drop-ins on ${units.master} and ${herdr}: ${String(error.message).split('\n')[0]}`)]; }
  if (!overrides.size) return [check('pass', `no drop-in overrides ${units.master} or ${herdr}`)];
  return Promise.all([...overrides].map(async ([path, unit]) => {
    const sets = (await readFile(path, 'utf8').catch(() => '')).split(/\r?\n/).filter(line => /^\s*Environment(File)?=/.test(line)).map(line => line.trim());
    return check('fail', `${path} overrides ${unit}, which the install did not write${sets.length ? ` (${sets.join('; ')})` : ''}: rm ${path} && systemctl --user daemon-reload && systemctl --user restart ${unit}`);
  }));
}
const userManager: UserSystemctl = (args, timeoutMs = 30_000) => process.platform === 'darwin' ? launchdSystemctl(args) : defaultChildRun('systemctl', ['--user', ...args], { timeoutMs });

/** Under the test runner only a unit directory under the system temporary directory is read, as loop-code guards it: the operator's real units belong to no checkout a test made. */
const readableUnitDirectory = (directory: string) => {
  if (!underTestRunner()) return true;
  try { const temporary = realpathSync(tmpdir()); return `${realpathSync(directory)}${sep}`.startsWith(`${temporary}${sep}`); } catch { return false; }
};

/** The launcher a loop unit's ExecStart names, worded by systemd's own quoting rules, null when it names none. */
const unitLauncher = (text: string, home: string): string | null => {
  const start = unitCheckout(text, home).execStart;
  return start ? systemdCommandLineWords(start).find(part => /(?:bin\/(?:graphyard|mainworks)\.mjs|dist\/cli\.js)$/.test(part)) ?? null : null;
};

/**
 * GY-3337: the loop unit's release line. The unit's ExecStart must resolve to the release this
 * install serves — never a release that has gone stale, never another install's launcher. One FAIL
 * names the unit and the init that rewrites it; a healthy unit records one PASS. A checkout
 * recording no units, a host holding no unit file, or a unit naming no Mainworks launcher records
 * no line: those are other lines' facts (loop-code, unit-overrides).
 */
async function loopUnitReleaseChecks(root: string, env: NodeJS.ProcessEnv): Promise<SetupCheck[]> {
  const check = (status: SetupCheck['status'], detail: string): SetupCheck => ({ id: 'loop-unit-release', status, step: setupSteps.loopUnitRelease, detail });
  let units, repository;
  try { units = parseInstallUnits(await readFile(installUnitsPath(root), 'utf8'), installUnitsFile, () => { throw new Error('absent'); }); } catch { return []; }
  try { repository = JSON.parse(await readFile(resolve(stateDirectory(root), 'master.json'), 'utf8'))?.repository; } catch { /* no configuration: nothing to judge against */ }
  if (typeof repository !== 'string' || !repository) return [];
  let installDir: string;
  try { installDir = installDirectory(installIdFor(repository), setting('CONFIG_HOME', env)); } catch { return []; }
  const unitDirectory = userUnitDirectory(env);
  if (!readableUnitDirectory(unitDirectory)) return [];
  const text = await readFile(join(unitDirectory, units.master), 'utf8').catch(() => null);
  if (text === null) return [];
  const home = env.HOME?.trim() || homedir();
  const launcher = unitLauncher(text, home);
  if (!launcher) return [];
  const fault = unitLauncherFault({ unit: units.master, launcher, installDir });
  return [fault ? check('fail', fault.detail) : check('pass', `${units.master}'s ExecStart starts the release this install serves (${launcher})`)];
}

/** GY-3337: how recent a lock refusal doctor still blames; a crash-looping war refreshes it every RestartSec. */
const loopCrashLoopWindowMs = 5 * 60_000;

/**
 * GY-3337: the loop-lock line. A `master run` that keeps exiting on another live loop's lock is a
 * unit crash-looping beside it — the fault `master restart` now resolves — so doctor names it while
 * it is happening. No refusals, one, or only old ones record no line.
 */
async function loopLockChecks(root: string, injected: LockRefusal | null | undefined): Promise<SetupCheck[]> {
  const record = injected !== undefined ? injected : await readLockRefusal(root).catch(() => null);
  if (!record || record.count < 2 || Date.now() - Date.parse(record.refusedAt) > loopCrashLoopWindowMs) return [];
  return [{ id: 'loop-lock', status: 'fail', step: setupSteps.loopLock,
    detail: `the master loop is crash-looping on the lock pid ${record.holder.pid} on ${record.holder.host} holds (${record.count} refusals, latest ${record.refusedAt}): a unit restarts a loop that exits at once on another live loop every RestartSec` }];
}

/**
 * GY-2976: the declared serve's line. A repository whose main declares a node application and
 * whose deploy pass has run carries a serve record; the URL it names must answer. A serve that is
 * not answering is one FAIL line naming the URL, so doctor names the product that stopped being
 * served; a repository that declares nothing records no line at all.
 */
async function serveCheck(root: string): Promise<SetupCheck | null> {
  const record = readServeRecord(serveRecordPath(root));
  if (!record?.url) return null;
  const answered = await fetch(record.url, { signal: AbortSignal.timeout(5_000) }).then(response => { void response.body?.cancel().catch(() => {}); return true; }, () => false);
  const check = (status: SetupCheck['status'], detail: string): SetupCheck => ({ id: 'serve', status, step: setupSteps.serve, detail });
  return answered ? check('pass', `${record.url} answers${record.commit ? ` at ${record.commit.slice(0, 12)}` : ''}`)
    : check('fail', `the declared serve does not answer ${record.url}${record.failed ? `; the build of ${record.failed.slice(0, 12)} failed last: ${(record.reason ?? '').slice(0, 200)}` : ''}`);
}

/** GY-3350: an install's deploy checkout must be its own clone; a linked worktree (its .git a file) breaks when the checkout it belongs to moves or is deleted. Null when the install has none. */
export async function deploySourceCheck(installDir: string): Promise<SetupCheck | null> {
  const checkout = deployCheckoutOf(installDir);
  const dotGit = await stat(join(checkout, '.git')).catch(() => null);
  if (!dotGit) return null;
  return dotGit.isDirectory() ? { id: 'deploy-source', status: 'pass', step: setupSteps.deploySource, detail: `${checkout} is a standalone clone` }
    : { id: 'deploy-source', status: 'fail', step: setupSteps.deploySource, detail: `the deploy source ${checkout} is a worktree of another checkout, so moving or deleting that checkout breaks this install's deploy` };
}

/** The install directory for the checkout's origin repository, or null when it has none. */
function installDirOf(root: string): string | null {
  try {
    const repository = repositoryFromRemote(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    return repository ? installDirectory(installIdFor(repository)) : null;
  } catch { return null; }
}

/** Whether herdr, which the master window runs in, is on PATH (GY-3324). */
async function herdrCheck(path: string): Promise<SetupCheck> {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const binary = join(directory, 'herdr');
    if (await access(binary, constants.X_OK).then(() => true, () => false)) return { id: 'herdr', status: 'pass', step: setupSteps.herdr, detail: `herdr is on PATH at ${binary}` };
  }
  return { id: 'herdr', status: 'fail', step: setupSteps.herdr, detail: 'herdr is not on PATH' };
}

/** Every setup-from-zero line for this machine and installation, in checklist order. */
export async function setupFromZeroChecks(input: SetupFromZeroInput): Promise<SetupCheck[]> {
  const env = input.env ?? process.env, status = input.status;
  const lines: SetupCheck[] = [];
  // Reachable and authenticated are separate facts (GY-1412): a plane whose /healthz answered is
  // never reported as unreachable because the credential is missing or refused.
  const credential = setting('TOKEN_FILE', env) || setting('TOKEN', env) || input.masterCredential ? 'refused' : 'missing';
  lines.push({ id: 'control-plane', status: status ? 'pass' : 'fail', step: setupSteps.install,
    detail: status ? `answered as role ${status.actor?.role ?? 'unknown'}` : `${input.reachable ? `reachable, credential ${credential}` : 'not reachable'}: ${input.failure ?? 'no answer'}` });
  const node = input.nodeVersion ?? process.versions.node;
  lines.push({ id: 'node', status: Number(node.split('.')[0]) >= MINIMUM_NODE_MAJOR ? 'pass' : 'fail', step: setupSteps.node, detail: `Node ${node}; Mainworks needs Node ${MINIMUM_NODE_MAJOR} or newer` });
  lines.push(await credentialsCheck(input.root, env, input.masterCredential));
  lines.push(...await environmentChecks(input.environments));
  lines.push(await sandboxCheck(input.root, input.sandbox ?? bubblewrapProbe));
  lines.push(await herdrCheck(env.PATH ?? ''));
  if (input.landlockAbi) {
    const read = input.landlockAbi; let abi = 0;
    const refusal = landlockRefusal(() => (abi = read()));
    lines.push({ id: 'landlock', status: refusal ? 'fail' : 'pass', step: setupSteps.kernel, detail: refusal ?? `Landlock ABI ${abi} confines sessions` });
  }
  if (appArmorEnabled()) {
    const refused = (input.trialSandbox ?? trialSandboxProbe)();
    lines.push({ id: 'trial-apparmor', status: refused ? 'fail' : 'pass', step: setupSteps.trialAppArmor,
      detail: refused ? `AppArmor denies a nested sandbox in a merge-trial container, so trials of tests that start one cannot run: ${refused}` : `merge-trial containers start nested sandboxes under the ${trialAppArmorProfile} AppArmor profile` });
  }
  const loopCode = await loopCodeCheck(input.root, input.loopCode);
  if (loopCode) lines.push(loopCode);
  lines.push(...await unitOverridesChecks(input.root, input.systemctl ?? userManager, input.platform ?? process.platform));
  lines.push(...await loopUnitReleaseChecks(input.root, env));
  lines.push(...await loopLockChecks(input.root, input.lockRefusal));
  const installDir = input.installDir ?? installDirOf(input.root);
  const deploySource = installDir ? await deploySourceCheck(installDir) : null;
  if (deploySource) lines.push(deploySource);
  const serve = await serveCheck(input.root);
  if (serve) lines.push(serve);
  return lines;
}
