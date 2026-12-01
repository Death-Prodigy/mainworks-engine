// Concern: OS-level host filesystem and coordinator confinement for every launched role.
import { PRODUCT_NAME } from '../model/product.js';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultChildRun } from '../child-runner.js';
import { heavyDrainDirectory, heavyJobsDirectory, slotsDirectoryVariable } from './verification-slots.js';
import { herdrTarget } from './herdr.js';
import { cliMountRoot } from '../install/cli-release.js';
import { configHome } from '../install/secrets.js';
import { socketConfinementWords } from './socket-confinement.js';
import { underTestRunner } from '../runtime-environment.js';
import { WorkerSandboxError } from '../worker-sandbox.js';
import { runtimeStateRoots } from './runtimes.js';
import { checkoutGitDirectory, checkoutGitProblem, checkoutWorktreeAdminDirectory, gitPointerAdminDirectory } from './checkout-git.js';
import { setting } from '../setting.js';
import { stateDirectory, defaultConfigHome } from '../install/layout.js';

// Every runtime carries the same outer read-only host namespace; only allocated work/Git/runtime
// state and private scratch are writable, with coordinator and credential masks inside that boundary.

/** How a launch keeps the coordinator checkout unwritable for the session it starts. */
export interface CoordinatorConfinement {
  mechanism: 'runtime-sandbox' | 'read-only-mount';
  wrapper: readonly string[];
  detail: string;
}

export interface ConfinementInput {
  kind: string;
  environment?: NodeJS.ProcessEnv;
  args: readonly string[];
  coordinatorRoot: string;
  /** The directory the runtime starts in (GY-888). */
  sessionDirectory: string;
  /** The directory allocated for the session's own writes; defaults to `sessionDirectory`. */
  allocatedDirectory?: string;
  platform?: string;
  writable?: readonly string[];
  /** Bubblewrap executable; null when known absent, PATH lookup when unset. */
  bwrap?: string | null;
  /** Overrides the availability probe (tests). */
  mountNamespaceWorks?: boolean;
  /** Session carries its own GitHub credential, so the session bus stays `/dev/null` (GY-1039). */
  ownGitHubCredential?: boolean;
  /** Explicit null binds no keyring proxy even without own GitHub credential (GY-1523). */
  secretsBus?: null;
  /** Install credential locations the session must not read (GY-1856). */
  credentialMask?: CredentialMask;
  /** Overrides the credential-mask read probe (tests); null runs none. */
  maskProbe?: MaskProbe | null;
}

const withinCheckout = (path: string, root: string) => { const from = relative(root, path); return from !== '' && from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from); };
const withinOrEqual = (path: string, root: string) => path === root || withinCheckout(path, root);
const isDirectoryPath = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };
export const isSocketPath = (path: string) => { try { return statSync(path).isSocket(); } catch { return false; } };
/** Canonical real path, or as given when nothing exists to resolve (bwrap resolves against its staging root). */
const canonicalPath = (path: string) => { try { return realpathSync(path); } catch { return path; } };
const existingCanonical = (paths: readonly (string | null | undefined)[] | undefined, check: (path: string) => boolean = existsSync): string[] =>
  [...new Set((paths ?? []).filter((path): path is string => !!path && isAbsolute(path) && check(path)).map(canonicalPath))];
const bindSelf = (flag: '--bind' | '--ro-bind', paths: readonly string[]): string[] => paths.flatMap(path => [flag, path, path]);

/** macOS's bwrap: the same words applied with Seatbelt (bin/seatbelt.mjs), present wherever sandbox-exec is. */
export const macosBwrap = fileURLToPath(new URL('../../bin/macos/bwrap', import.meta.url));
/** The bubblewrap executable on this PATH, or null: the synchronous lookup a spawn wrapper needs. On macOS, the Seatbelt one. */
export const bwrapOnPath = (env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | null => {
  if (platform === 'darwin') return existsSync('/usr/bin/sandbox-exec') ? macosBwrap : null;
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, 'bwrap');
    try { if (existsSync(candidate)) return candidate; } catch { /* skip unreadable PATH entry */ }
  }
  return null;
};

/**
 * The linked-worktree admin directory under the coordinator's common worktrees area for this
 * session (or its `checkout` child for managed reviewer/producer directories), or null.
 * Never returns the coordinator's own admin (GY-888, GY-957).
 */
export const sessionGitAdminDirectory = (sessionDirectory: string, root: string): string | null => {
  const directory = canonicalPath(resolve(sessionDirectory)), checkout = canonicalPath(resolve(root));
  if (directory === checkout) return null;
  const admin = checkoutWorktreeAdminDirectory(checkout);
  const coordinatorAdmin = admin && canonicalPath(admin);
  const shared = canonicalPath(join(checkoutGitDirectory(checkout), 'worktrees'));
  for (const candidate of [directory, join(directory, 'checkout')]) {
    const pointer = gitPointerAdminDirectory(candidate);
    const gitDir = pointer && canonicalPath(pointer);
    if (gitDir && gitDir !== coordinatorAdmin && gitDir.startsWith(`${shared}${sep}`) && isDirectoryPath(gitDir)) return gitDir;
  }
  return null;
};

/**
 * Bubblewrap words that hide host process-launch channels (systemd/dbus/docker/herdr): directories
 * become empty tmpfs, bus sockets become `secretsBus` (keyring proxy) or `/dev/null` (GY-888, GY-1039).
 * Paths are canonicalized before deduplicating so symlinks like `/var/run` resolve inside bwrap's staging root.
 */
export const processLaunchMaskWords = (
  targets: { directories?: readonly string[]; busSockets?: readonly string[]; secretsBus?: string | null },
  protect: readonly string[],
): readonly string[] => {
  const hides = (path: string) => !protect.some(p => withinOrEqual(p, path));
  const directories = existingCanonical(targets.directories, path => isDirectoryPath(path) && hides(path));
  const sockets = existingCanonical(targets.busSockets, path => existsSync(path) && !isDirectoryPath(path) && hides(path));
  const proxy = targets.secretsBus && isAbsolute(targets.secretsBus) && isSocketPath(targets.secretsBus) ? canonicalPath(targets.secretsBus) : '/dev/null';
  return [...directories.flatMap(path => ['--tmpfs', path]), ...sockets.flatMap(path => ['--ro-bind', proxy, path])];
};

const nearestExistingDirectory = (path: string): string | null => {
  for (let current = resolve(path); ; current = dirname(current)) {
    if (isDirectoryPath(current)) return current;
    if (dirname(current) === current) return null;
  }
};

/** Credential locations a confined session must not read (GY-1856), with its own kept. */
export interface CredentialMask {
  /** Operator config home, masked with an empty tmpfs. */
  configHome: string;
  /** Recorded credential paths beside it, hidden at their nearest existing directory. */
  extraPaths: readonly string[];
  /** Session's own credential locations (token file and runtime login homes), re-exposed after masks. */
  own: readonly string[];
  /** Self-deployed CLI checkout under config home, re-exposed read-only (GY-2995). */
  cli: readonly string[];
  /** Config-home paths re-exposed read-only after masks, e.g. caretaker inbox (GY-4126). */
  readonly?: readonly string[];
  /** Locations masked exactly where they exist: dirs by 0111 tmpfs, files by unreadable blank (GY-3228). */
  hostPaths?: readonly string[];
}

/** Default host user personal credentials, package-manager tokens (GY-3248), and cursor sign-in (GY-3329). */
export const hostCredentialPaths = (home = homedir()): string[] =>
  ['.config/mainworks/login-home.token', '.config/graphyard/login-home.token', '.ssh', '.config/gh', '.config/cursor', '.cursor', '.git-credentials', '.netrc', '.docker/config.json', '.aws', '.config/gcloud', '.azure', '.kube', '.railway', '.config/railway',
    '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.gem/credentials', '.cargo/credentials', '.cargo/credentials.toml'].map(path => join(home, path));

type MaskConfig = { cliPath?: string; credentialFile?: string; confinement?: { maskPaths?: readonly string[] }; environments?: readonly { home: string }[]; run?: { mergeWriter?: { deployKeyFile?: string; tokenFile?: string } }; upstream?: { url?: string; credentialFile?: string }; loginHome?: { tokenFile?: string } };

const hostPathsFor = (config: MaskConfig, runtimeHomes: readonly string[] = []) => {
  const own = runtimeHomes.map(canonicalPath);
  return [...hostCredentialPaths(), ...[config.loginHome?.tokenFile, setting('LOGIN_HOME_TOKEN_FILE')].flatMap(file => file ? [resolve(file)] : []), ...(config.confinement?.maskPaths ?? []),
    ...(config.environments ?? []).map(environment => environment.home).filter(home => !own.some(kept => withinOrEqual(canonicalPath(home), kept))),
  ].filter(isAbsolute);
};

/** Credential mask for a session of this install, keeping its own token and runtime homes readable (GY-1856). */
export function credentialMaskFor(
  config: MaskConfig,
  own: { credentialFile?: string | null; runtimeHomes?: readonly string[]; readonly?: readonly string[] },
  home?: string,
): CredentialMask {
  const recorded = (path: string | undefined) => !!path && isAbsolute(path) ? [path] : [];
  const operatorHome = configHome(home);
  return {
    configHome: operatorHome,
    extraPaths: [...recorded(config.credentialFile), ...recorded(config.run?.mergeWriter?.deployKeyFile), ...recorded(config.run?.mergeWriter?.tokenFile), ...recorded(config.upstream?.credentialFile), ...(config.confinement?.maskPaths ?? []).flatMap(recorded)],
    own: [own.credentialFile ?? null, ...(own.runtimeHomes ?? [])].filter((path): path is string => !!path && isAbsolute(path)),
    cli: keptCli(config, operatorHome),
    ...(own.readonly?.length ? { readonly: own.readonly.filter((path): path is string => !!path && isAbsolute(path)) } : {}),
    hostPaths: hostPathsFor(config, own.runtimeHomes),
  };
}

// GY-2995, GY-4248: re-expose self-deployed CLI root under config home, comparing both sides resolved.
const keptCli = (config: MaskConfig, operatorHome: string): string[] =>
  config.cliPath && isAbsolute(config.cliPath) && (withinCheckout(config.cliPath, operatorHome) || withinCheckout(canonicalPath(config.cliPath), canonicalPath(operatorHome))) ? [cliMountRoot(dirname(dirname(config.cliPath)))] : [];

export function reviewerCredentialDirectory(config?: { credentialFile: string }, input?: string) {
  if (input) return resolve(input);
  return config ? resolve(config.credentialFile, '../..', 'reviewers') : resolve(setting('CONFIG_HOME') ?? defaultConfigHome(), 'reviewers');
}

const namedPaths = (value: unknown): string[] => typeof value === 'string' ? (isAbsolute(value) ? [value] : [])
  : value && typeof value === 'object' ? Object.values(value).flatMap(namedPaths) : [];

/** Master session mask: hides host credentials, other installs, and unnamed tokens in its own install (GY-3228, GY-3514). */
export function masterCredentialMask(config: MaskConfig, runtimeHomes: readonly string[] = [], home?: string): CredentialMask {
  const operatorHome = configHome(home), named = namedPaths({ ...config, cliPath: undefined, peers: (config as { peers?: { tokenFile: string }[] }).peers?.map(peer => peer.tokenFile),
    reviewers: config.credentialFile && reviewerCredentialDirectory({ credentialFile: config.credentialFile }) }).map(canonicalPath);
  let installs: string[] = [];
  try { installs = readdirSync(operatorHome).map(name => join(operatorHome, name)); } catch { /* no config home */ }
  const keeps = (path: string) => { const real = canonicalPath(path); return named.some(kept => withinOrEqual(kept, real)); };
  const tokens = installs.filter(keeps).flatMap(path => { try { return readdirSync(join(path, 'tokens')).map(name => join(path, 'tokens', name)); } catch { return []; } })
    .filter(file => !named.includes(canonicalPath(file)));
  return { configHome: '', extraPaths: [], own: [], cli: keptCli(config, operatorHome),
    hostPaths: [...hostPathsFor(config, runtimeHomes), ...installs.filter(path => !keeps(path)), ...tokens] };
}

export const peerTokenDirectory = (installDirectory: string) => join(installDirectory, 'peers');

/** Ensures this install's and each peer's `peers` directories exist and returns the peer directories to grant writable (GY-3385). */
export function preparePeerExchange(config: { credentialFile: string; peers?: readonly { configDirectory?: string }[] | null }): string[] {
  const foreign = [...new Set((config.peers ?? []).flatMap(peer => peer.configDirectory ? [peer.configDirectory] : []))];
  for (const directory of [peerTokenDirectory(dirname(dirname(resolve(config.credentialFile)))), ...foreign.map(peerTokenDirectory)])
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  return foreign.map(peerTokenDirectory);
}

/** Bubblewrap words hiding credential locations: tmpfs (0111 for exact host dirs) and unreadable blank over files (GY-1856, GY-3228). */
export const credentialMaskWords = (mask: CredentialMask | undefined, protect: readonly string[], blank?: string): readonly string[] => {
  const { directories, files, unreadable } = credentialMasks(mask, protect);
  return [...directories.flatMap(path => [...(unreadable.includes(path) ? ['--perms', '0111'] : []), '--tmpfs', path]), ...(blank ? files.flatMap(path => ['--ro-bind', blank, path]) : [])];
};

const credentialMasks = (mask: CredentialMask | undefined, protect: readonly string[]): { directories: string[]; files: string[]; unreadable: string[] } => {
  if (!mask) return { directories: [], files: [], unreadable: [] };
  const home = canonicalPath(homedir());
  const hides = (path: string) => path !== '/' && ![...protect, home].some(p => withinOrEqual(p, path));
  const exact = existingCanonical(mask.hostPaths).filter(hides);
  const candidates = [isDirectoryPath(mask.configHome) ? mask.configHome : null, ...mask.extraPaths.filter(path => isAbsolute(path) && existsSync(path))];
  const unhidden = [...new Set([...candidates.filter((path): path is string => !!path)
    .map(nearestExistingDirectory)
    .filter((path): path is string => !!path && path !== '/')
    .map(canonicalPath)
    .filter(path => isDirectoryPath(path) && !protect.some(p => withinOrEqual(p, path)) && path !== '/'), ...exact.filter(isDirectoryPath)])];
  const directories = unhidden.filter(path => !unhidden.some(other => other !== path && withinCheckout(path, other)));
  return { directories, unreadable: exact, files: exact.filter(path => !isDirectoryPath(path) && !directories.some(directory => withinCheckout(path, directory))) };
};

export type MaskProbe = (command: string, args: string[]) => Promise<string> | string;
const hostMaskProbe: MaskProbe = (command, args) => defaultChildRun(command, args, { timeoutMs: 20_000 });

export class CredentialMaskError extends WorkerSandboxError {
  constructor(path: string) {
    super('session', path, 'readable');
    this.name = 'CredentialMaskError';
    this.message = `Host, not the item: the session's sandbox can still read ${path}, a credential location its mask must hide, so the launch was refused. Something re-exposes it — a writable grant over it, or a mask path inside the checkout; remove that, then unblock and relaunch.`;
  }
}

/** Refuses the launch when the sandbox can still read an existing masked credential location (GY-3228). */
export async function assertCredentialsMasked(wrapper: readonly string[], input: { coordinatorRoot: string; sessionDirectory: string; credentialMask?: CredentialMask; maskProbe?: MaskProbe | null }): Promise<void> {
  const run = input.maskProbe === undefined ? (underTestRunner() ? null : hostMaskProbe) : input.maskProbe;
  const root = canonicalPath(resolve(input.coordinatorRoot)), mask = sessionMask(root, input.credentialMask);
  if (!mask || !run) return;
  const { directories, files, unreadable } = credentialMasks(mask, [root, canonicalPath(resolve(input.sessionDirectory))]);
  const kept = [...keptCredentialPaths(mask), ...mask.cli, ...existingCanonical(mask.readonly)];
  const masked = (path: string) => [...directories, ...files].some(target => withinOrEqual(path, target)) && !kept.some(own => withinOrEqual(path, own))
    && !(directories.includes(path) && !unreadable.includes(path));
  const paths = existingCanonical([mask.configHome, ...mask.extraPaths, ...(mask.hostPaths ?? [])]).filter(masked);
  if (!paths.length) return;
  let output = '';
  try { output = await run(wrapper[0], [...wrapper.slice(1), '/bin/sh', '-c', 'for p do if test -r "$p"; then printf "readable\\t%s\\n" "$p"; fi; done', 'sh', ...paths]); } catch { return; }
  const readable = /^readable\t(.+)$/m.exec(output);
  if (readable) throw new CredentialMaskError(readable[1]);
}

const sessionMask = (root: string, mask: CredentialMask | undefined): CredentialMask | undefined =>
  mask && { ...mask, hostPaths: [...(mask.hostPaths ?? []), ...repositoryConfinementPaths(root, 'maskPaths')] };

/** Absolute or `~/` paths declared under `confinement.<key>` in the repository's `graphyard.json`; unreadable adds none (GY-3228, GY-3384). */
const repositoryConfinementPaths = (root: string, key: 'maskPaths' | 'readonlyPaths'): string[] => {
  try {
    const declared = JSON.parse(readFileSync(join(root, 'graphyard.json'), 'utf8'))?.confinement?.[key];
    return (Array.isArray(declared) ? declared : []).filter((path): path is string => typeof path === 'string')
      .map(path => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path).filter(isAbsolute);
  } catch { return []; }
};

/** Sibling entries beside `root` to mask when `confinement.readonlyPaths` is declared; skips home/`/`/tmp, symlinks, and mounted/declared paths (GY-3384). */
const siblingMaskEntries = (root: string, declared: readonly string[], mounted: readonly string[]): string[] => {
  const parent = dirname(root);
  if (parent === '/' || parent === '/tmp' || parent === '/var/tmp' || canonicalPath(parent) === canonicalPath(homedir())) return [];
  let names: string[];
  try { names = readdirSync(parent); } catch { return []; }
  return names.filter(name => name !== basename(root)).map(name => join(parent, name))
    .filter(path => !((p): boolean => { try { return lstatSync(p).isSymbolicLink(); } catch { return true; } })(path))
    .filter(path => ![root, ...declared, ...mounted].some(other => withinOrEqual(other, path) || withinCheckout(path, other)));
};

const keptCredentialPaths = (mask: CredentialMask | undefined): string[] => existingCanonical(mask?.own);

export const secretsBusPath = (uid: number | undefined = process.getuid?.(), env: NodeJS.ProcessEnv = process.env): string | null =>
  setting('SECRETS_BUS', env) || (env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'graphyard-secrets-bus') : uid === undefined ? null : `/run/user/${uid}/graphyard-secrets-bus`);

/** Host process-launch channels (systemd, dbus, docker, herdr, ssh-agent) to mask in the namespace. */
export const hostProcessLaunchTargets = (uid: number | undefined = process.getuid?.(), env: NodeJS.ProcessEnv = process.env): { directories: string[]; busSockets: string[]; secretsBus: string | null } => {
  const runtimeDirectories = [...new Set([uid === undefined ? null : `/run/user/${uid}`, process.env.XDG_RUNTIME_DIR || null, env.XDG_RUNTIME_DIR || null]
    .filter((path): path is string => !!path && isAbsolute(path)).map(canonicalPath))];
  const directories = [...runtimeDirectories.flatMap(directory => [directory, join(directory, 'systemd')]), '/run/dbus', '/var/run/dbus',
    ...[...new Set([process.env.HOME, env.HOME])].filter((home): home is string => !!home).flatMap(home => [
      join(home, '.config', 'herdr', 'sessions'), join(home, '.docker', 'run'), join(home, '.docker', 'desktop'), join(home, '.local', 'share', 'docker')]),
    ...[
      env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, 'herdr', 'sessions'),
      setting('HERDR_CONFIG_HOME', env) && join(setting('HERDR_CONFIG_HOME', env)!, 'herdr', 'sessions'),
      herdrTarget()?.configHome && join(herdrTarget()!.configHome, 'herdr', 'sessions')].filter((path): path is string => !!path)];
  return { directories, busSockets: [...runtimeDirectories.map(directory => join(directory, 'bus')),
    ...[env.DOCKER_HOST, env.CONTAINER_HOST, env.BUILDKIT_HOST].flatMap(value => value?.startsWith('unix://') ? [value.slice(7)] : []),
    ...[env.SSH_AUTH_SOCK, env.HERDR_SOCKET_PATH].filter((path): path is string => !!path)], secretsBus: secretsBusPath(uid, env) };
};

/** Refuse non-unix remote host executor endpoints that filesystem mounts cannot isolate. */
export function assertIsolatableHostControlEndpoints(environment: NodeJS.ProcessEnv = process.env): void {
  for (const variable of ['DOCKER_HOST', 'CONTAINER_HOST', 'BUILDKIT_HOST']) {
    const endpoint = environment[variable];
    if (endpoint && !endpoint.startsWith('unix:///'))
      throw new Error(`${PRODUCT_NAME} refuses the sandbox launch: ${variable} declares a host command endpoint that filesystem mounts cannot isolate. Use a local unix:/// socket, which the sandbox masks. No command was started.`);
  }
}

/** Read-only host with private devices, processes, scratch and host runtime sockets hidden. */
export function hostFilesystemWords(scratch: string, environment: NodeJS.ProcessEnv = process.env, writable: readonly string[] = []): string[] {
  assertIsolatableHostControlEndpoints(environment);
  const variable = (name: string, fallback: string) => {
    const value = environment[name];
    return ['--setenv', name, value && isAbsolute(value) && writable.some(path => withinOrEqual(value, path)) ? value : fallback];
  };
  const resolver = existsSync('/etc/resolv.conf') ? realpathSync('/etc/resolv.conf') : null;
  // GY-3384, GY-3470: hide system ssh_config includes whose root owner maps to nobody inside userns.
  const sshConfig = existsSync('/etc/ssh/ssh_config') ? ['--ro-bind', '/dev/null', '/etc/ssh/ssh_config'] : [];
  // GY-3108: agy reads login only from `$HOME/.gemini/antigravity-cli`, ignoring AGY_CONFIG_DIR.
  const home = variable('HOME', '/tmp/home'), agy = variable('AGY_CONFIG_DIR', '')[2];
  const agyHome = agy && join(home[2], '.gemini', 'antigravity-cli') !== agy ? ['--bind', agy, join(home[2], '.gemini', 'antigravity-cli')] : [];
  // GY-4115: keep host mise data read-only when HOME moves.
  const operatorHome = environment.HOME;
  const mise = environment.MISE_DATA_DIR || (operatorHome || environment.XDG_DATA_HOME ? resolve(environment.XDG_DATA_HOME || join(operatorHome!, '.local', 'share'), 'mise') : null);
  const miseData = home[2] !== operatorHome && mise && isAbsolute(mise) && existsSync(mise) ? ['--ro-bind', mise, mise, '--setenv', 'MISE_DATA_DIR', mise] : [];
  return ['--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...sshConfig,
    '--tmpfs', '/run', ...(resolver?.startsWith('/run/') ? ['--ro-bind', resolver, resolver] : []), '--bind', scratch, '/tmp', '--bind', scratch, '/var/tmp',
    ...variable('TMPDIR', '/tmp'), ...variable('TMP', '/tmp'), ...variable('TEMP', '/tmp'),
    '--dir', '/tmp/home', ...home, ...agyHome, ...miseData,
    '--dir', '/tmp/runtime', ...variable('XDG_RUNTIME_DIR', '/tmp/runtime'),
    ...variable('XDG_CACHE_HOME', '/tmp/cache'), ...variable('npm_config_cache', '/tmp/npm-cache')];
}

/**
 * Bubblewrap wrapper keeping the coordinator checkout unwritable while re-exposing the session's
 * own directory, common Git dir (with coordinator Git state re-bound read-only, GY-2967), writable
 * grants, and kept credentials/CLI/Herdr paths after masks; ends with `--` and socket confinement.
 */
export function readOnlyMountWrapper(input: { coordinatorRoot: string; sessionDirectory: string; bwrap?: string | null; ownGitHubCredential?: boolean; secretsBus?: null; writable?: readonly string[]; credentialMask?: CredentialMask; environment?: NodeJS.ProcessEnv;
  drainWritable?: boolean;
  herdrPaths?: readonly string[] }): readonly string[] {
  const root = canonicalPath(resolve(input.coordinatorRoot)), directory = canonicalPath(resolve(input.sessionDirectory));
  const gitDir = canonicalPath(checkoutGitDirectory(root));
  const adminDirectory = sessionGitAdminDirectory(directory, root);
  const sharedDirectories = [
    join(gitDir, 'objects'), ...(adminDirectory ? [adminDirectory] : [join(gitDir, 'worktrees')]), join(gitDir, 'refs', 'remotes'), join(gitDir, 'logs', 'refs', 'remotes'),
    join(gitDir, 'refs', 'heads', 'graphyard'), join(gitDir, 'logs', 'refs', 'heads', 'graphyard'),
  ].filter(isDirectoryPath);
  const fetchHead = join(checkoutWorktreeAdminDirectory(root) ?? gitDir, 'FETCH_HEAD');
  const shared = [...sharedDirectories, ...(existsSync(fetchHead) && !isDirectoryPath(fetchHead) ? [fetchHead] : [])];
  const own = directory !== root ? [directory] : [];
  const writable = [...(input.writable ?? []), ...(setting(slotsDirectoryVariable) ? [setting(slotsDirectoryVariable)!] : [])].filter(existsSync);
  const writableDirectories = writable.filter(isDirectoryPath);
  const scratch = join(stateDirectory(directory), 'scratch');
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const bwrap = input.bwrap ?? (process.platform === 'darwin' ? macosBwrap : 'bwrap');
  const mask = sessionMask(root, input.credentialMask);
  const kept = keptCredentialPaths(mask);
  const cli = existingCanonical(input.credentialMask?.cli);
  const readonly = existingCanonical(input.credentialMask?.readonly);
  const herdr = existingCanonical(input.herdrPaths, isDirectoryPath);
  const blank = join(stateDirectory(directory), 'masked');
  if (mask && !existsSync(blank)) writeFileSync(blank, '', { mode: 0 });
  const masks = credentialMaskWords(mask, [root, directory], blank);
  const environment = { ...process.env, ...input.environment };
  const drain = input.drainWritable ? [] : writable.filter(path => path === heavyJobsDirectory(environment)).map(heavyDrainDirectory);
  for (const path of drain) mkdirSync(path, { recursive: true });
  const launchTargets = hostProcessLaunchTargets(undefined, environment);
  const busSockets = launchTargets.busSockets.filter(socket => !herdr.some(dir => withinOrEqual(socket, dir)));
  const channels = processLaunchMaskWords({ ...launchTargets, busSockets, ...(input.ownGitHubCredential || input.secretsBus === null ? { secretsBus: null } : {}) }, [root, directory, ...herdr]);
  // GY-2967: bind common gitDir writable for packed-refs.lock, then re-bind coordinator-only Git state read-only.
  const ownGitState = [join(gitDir, 'config'), join(gitDir, 'HEAD'), join(gitDir, 'index'), join(gitDir, 'refs', 'heads'), join(gitDir, 'logs', 'refs', 'heads'), join(gitDir, 'refs', 'tags'), join(gitDir, 'hooks'), ...(adminDirectory ? [join(gitDir, 'worktrees')] : [])]
    .filter(existsSync);
  const commonGitDir = isDirectoryPath(gitDir) ? [gitDir] : [];
  const coordinatorAdmin = checkoutWorktreeAdminDirectory(root);
  const protectAdmin = !adminDirectory && coordinatorAdmin && sharedDirectories.some(path => withinCheckout(coordinatorAdmin, path)) ? [coordinatorAdmin] : [];
  const mounted = [...writable, ...commonGitDir, ...sharedDirectories, ...own, ...shared, ...kept, ...cli, ...readonly, ...herdr, ...busSockets].filter(isAbsolute);
  const declared = repositoryConfinementPaths(root, 'readonlyPaths');
  const siblings = declared.length ? siblingMaskEntries(root, declared, mounted) : [];
  if (siblings.length && !existsSync(blank)) writeFileSync(blank, '', { mode: 0 });
  const siblingMasks = siblings.length ? credentialMaskWords({ configHome: '', extraPaths: [], own: [], cli: [], hostPaths: siblings }, [root, directory], blank) : [];
  return [bwrap, ...hostFilesystemWords(scratch, environment, [...writableDirectories, ...kept.filter(isDirectoryPath)]), ...masks, ...siblingMasks,
    ...bindSelf('--bind', writable.filter(path => !withinCheckout(path, root))),
    ...bindSelf('--ro-bind', [...drain, root]),
    ...bindSelf('--bind', commonGitDir),
    ...bindSelf('--ro-bind', ownGitState),
    ...bindSelf('--bind', [...sharedDirectories, ...own, ...writable.filter(path => withinCheckout(path, root))]),
    ...bindSelf('--ro-bind', protectAdmin),
    ...bindSelf('--bind', shared.filter(path => !sharedDirectories.includes(path))),
    ...kept.flatMap(path => [isDirectoryPath(path) ? '--bind' : '--ro-bind', path, path]),
    ...bindSelf('--ro-bind', [...cli, ...readonly, ...herdr]), ...channels, '--',
    ...socketConfinementWords([...own, ...writableDirectories, ...herdr, ...kept.filter(isDirectoryPath), ...commonGitDir, ...sharedDirectories],
      channels.flatMap((word, index) => word === '--ro-bind' && channels[index + 1] !== '/dev/null' ? [channels[index + 2]] : []))];
}

/** Single refusal text for a launch whose coordinator confinement cannot be applied (GY-888). */
export const confinementRefusalText = (kind: string, coordinatorRoot: string, problem: { platform?: string; bwrapMissing?: boolean; seatbeltMissing?: boolean; namespaces?: boolean; undetermined?: string; gitDirectory?: string }): string => {
  const head = `A ${kind} session cannot be launched with the coordinator checkout at ${coordinatorRoot} unwritable at the OS level`;
  if (problem.gitDirectory) return `${head}: the Git directory it writes through cannot be resolved — ${problem.gitDirectory}. Mainworks never starts a session unconfined; repair the checkout (git worktree repair) so its .git names its Git directory.`;
  if (problem.undetermined) return `${head}: ${problem.undetermined} Mainworks never starts a session unconfined; run the launcher through its own bin/graphyard.mjs from the checkout it serves, so every launch carries the confinement.`;
  const own = 'the outer filesystem and socket boundary is required for every runtime';
  if (problem.platform) return `${head}: the read-only mount namespace it would run in needs Linux or macOS, this host is ${problem.platform}, ${own}. Mainworks never starts a session unconfined; run sessions on a Linux host with bubblewrap available or on macOS.`;
  if (problem.seatbeltMissing) return `${head}: /usr/bin/sandbox-exec (Seatbelt) is missing ${own}. Mainworks never starts a session unconfined; run sessions on a macOS that ships sandbox-exec.`;
  if (problem.bwrapMissing) return `${head}: bubblewrap (bwrap) is not installed ${own}. Mainworks never starts a session unconfined; install bubblewrap (e.g. apt install bubblewrap) with bubblewrap available.`;
  return `${head}: this host refuses the unprivileged namespaces bubblewrap needs, ${own}. Mainworks never starts a session unconfined; allow unprivileged user namespaces on this host with bubblewrap available.`;
};

export const masterConfinementVariable = 'GRAPHYARD_CONFINEMENT';
export const insideMasterConfinement = (env: NodeJS.ProcessEnv = process.env) => setting(masterConfinementVariable, env) === 'master';

/** Whether bubblewrap can build the mount namespace here; probed once per executable and cached. */
export async function sessionMountNamespaceWorks(bwrap = 'bwrap'): Promise<boolean> {
  // GY-3237: inside master confinement Landlock forbids nesting bwrap; sessions launch outside it via Herdr.
  if (insideMasterConfinement()) return true;
  if (!mountNamespaceProbes.has(bwrap)) {
    const probe = defaultChildRun(bwrap, ['--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', 'true'], { timeoutMs: 20_000 })
      .then(() => { mountNamespaceAnswers.set(bwrap, true); return true; }, () => { mountNamespaceAnswers.set(bwrap, false); return false; });
    mountNamespaceProbes.set(bwrap, probe);
  }
  return mountNamespaceProbes.get(bwrap)!;
}
const mountNamespaceProbes = new Map<string, Promise<boolean>>();
const mountNamespaceAnswers = new Map<string, boolean>();
export const mountNamespaceProbeResult = (bwrap = 'bwrap'): boolean | undefined => mountNamespaceAnswers.get(bwrap);

/** Why a launch of `kind` cannot keep the coordinator checkout unwritable at the OS level, or null. */
export async function coordinatorConfinementRefusal(input: ConfinementInput): Promise<string | null> {
  const gitDirectory = checkoutGitProblem(input.coordinatorRoot);
  if (gitDirectory) return confinementRefusalText(input.kind, input.coordinatorRoot, { gitDirectory });
  const platform = input.platform ?? process.platform;
  const bwrap = input.bwrap !== undefined ? input.bwrap : bwrapOnPath(process.env, platform);
  if (platform !== 'linux' && platform !== 'darwin') return confinementRefusalText(input.kind, input.coordinatorRoot, { platform });
  if (!bwrap) return confinementRefusalText(input.kind, input.coordinatorRoot, platform === 'darwin' ? { seatbeltMissing: true } : { bwrapMissing: true });
  if (!(input.mountNamespaceWorks ?? await sessionMountNamespaceWorks(bwrap))) return confinementRefusalText(input.kind, input.coordinatorRoot, { namespaces: true });
  return null;
}

/** Confinement a launch of `kind` carries, or throws the refusal reason; never starts unconfined. */
export async function coordinatorConfinement(input: ConfinementInput): Promise<CoordinatorConfinement | null> {
  const refusal = await coordinatorConfinementRefusal(input);
  if (refusal) throw new Error(refusal);
  const root = resolve(input.coordinatorRoot), directory = resolve(input.allocatedDirectory ?? input.sessionDirectory);
  const state = runtimeStateRoots(input.kind, { ...process.env, ...input.environment });
  for (const path of state.writable) mkdirSync(path, { recursive: true, mode: 0o700 });
  const [bwrap, ...words] = readOnlyMountWrapper({ coordinatorRoot: root, sessionDirectory: directory, writable: [...(input.writable ?? []), ...state.writable], environment: input.environment, bwrap: input.bwrap ?? (input.platform === 'darwin' ? macosBwrap : undefined), ownGitHubCredential: input.ownGitHubCredential, ...(input.secretsBus === null ? { secretsBus: null } : {}), ...(input.credentialMask ? { credentialMask: input.credentialMask } : {}) });
  const wrapper = [bwrap, ...Object.entries(state.variables).flatMap(([name, value]) => ['--setenv', name, value]), ...words];
  await assertCredentialsMasked(wrapper, { coordinatorRoot: root, sessionDirectory: directory, credentialMask: input.credentialMask, maskProbe: input.maskProbe });
  const reexposed = wrapper.filter((word, index) => index > 0 && wrapper[index - 1] === '--bind');
  return { mechanism: 'read-only-mount', wrapper,
    detail: `the coordinator checkout at ${root} is bind-mounted read-only for the session in a bubblewrap namespace whose /proc shows only the session's own processes; only ${reexposed.join(', ') || 'nothing'} are re-exposed writable, so no shell command can write, commit in or switch the checkout` };
}
