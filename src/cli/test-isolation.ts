
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { hostMemoryVariable } from '../master/host-memory.js';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setting } from '../setting.js';
import { bwrapOnPath } from '../master/confinement.js';

/**
 * What a clean test run needs from the host, done by the tooling rather than remembered by the
 * session that runs it (GY-174). A worker, producer or master session carries its own Mainworks
 * and Herdr credentials in its environment; the project's own tests must never see them, or the CLI
 * credential tests read the session's token instead of the one they set. Each runner owns one
 * Postgres on `GRAPHYARD_TEST_PORT`, so two runs on one host must not share a base.
 *
 * `npm test` (tests/helpers/run-tests.ts), `mainworks verify` and the proof runners all start the
 * suite through `isolatedTestEnvironment` with a port window `reserveTestPorts` holds for the run.
 */

/** Harness controls a caller sets on purpose for the suite; every other GRAPHYARD_* and HERDR_* variable is withheld. */
const passedTestControls = ['GRAPHYARD_TIMING_RECORD', 'GRAPHYARD_TIMING_BASELINE_RECORDING'] as const;
/** The first base tried when nothing is reserved; the historical fixed base, so a lone run keeps its ports. */
const defaultTestPortBase = 15438;
/** One shared Postgres port and the sentinel that reserves it. */
export const testPortSpan = 2;
const highestBase = 60_000;

/**
 * The environment the project's tests run under: the caller's, without NODE_TEST_CONTEXT (which a
 * surrounding test runner sets and which turns a child's TAP stream off) and without any
 * GRAPHYARD_* or HERDR_* variable the runner did not set itself — `set` is what it does set.
 */
export function isolatedTestEnvironment(environment: NodeJS.ProcessEnv = process.env, set: Record<string, string> = {}): Record<string, string> {
  const kept = Object.entries(environment).filter((entry): entry is [string, string] => {
    const [name, value] = entry;
    if (value === undefined || name === 'NODE_TEST_CONTEXT') return false;
    return !/^(GRAPHYARD_|MAINWORKS_|HERDR_)/.test(name) || (passedTestControls as readonly string[]).includes(name.replace(/^MAINWORKS_/, 'GRAPHYARD_'));
  });
  return { ...Object.fromEntries(kept), ...set };
}

/** The base port of the runner's shared temporary Postgres cluster. */
export function testPortEnvironment(base: number): Record<string, string> {
  return { GRAPHYARD_TEST_PORT: String(base) };
}

/** The port one run's shared Postgres cluster sits on: the Node run's own base, or one window above the browser run's port. */
export const sharedClusterPort = (base: number, browser?: boolean) => browser ? base + testPortSpan : base;

/**
 * The variables one suite run hands its children (GY-3356): both suites name the run's one shared
 * Postgres cluster through GRAPHYARD_TEST_DATABASE_URL. The Node suite always did; the browser
 * suite booted one cluster per worker process instead, so every database-backed browser spec — 24
 * of them, headless-workers among it — spent its own test budget copying the template and starting
 * Postgres, the part of its boot that scales worst on a loaded host. On 15 November 2026 that blew
 * browser-tests/headless-workers.spec.ts's 120 s cap once on main, beside two other specs' own caps
 * in the same loaded run, and all three passed their re-run. With the cluster named,
 * signInDatabase and withDatabase create a database on it (tests/helpers/postgres.ts `clusterUrl`)
 * and no browser spec boots a cluster of its own.
 */
export function suiteRunEnvironment(input: { browser?: boolean; browserPort: number; clusterPort: number; clusterUrl: string; dataHome: string; tmpRoot?: string | null }): Record<string, string> {
  return {
    ...(input.browser
      ? { GRAPHYARD_BROWSER_PORT: String(input.browserPort), GRAPHYARD_TEST_DATABASE_URL: input.clusterUrl }
      : { ...testPortEnvironment(input.clusterPort), GRAPHYARD_TEST_DATABASE_URL: input.clusterUrl, [hostMemoryVariable]: 'unreadable' }),
    GRAPHYARD_DATA_HOME: input.dataHome,
    ...(input.tmpRoot ? { TMPDIR: input.tmpRoot, TMP: input.tmpRoot, TEMP: input.tmpRoot } : {}),
  };
}

/** Whether nothing on this host listens on `port` at 127.0.0.1. */
function portFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/** One free port, chosen by the kernel. */
export function freePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen({ port: 0, host, exclusive: true }, () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); });
  });
}

/** A listening socket this process holds on `port`; the kernel frees it when the process exits, however it exits. */
function holdPort(port: number, host = '127.0.0.1'): Promise<{ close(): void } | null> {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(null));
    server.listen({ port, host, exclusive: true }, () => { server.unref(); resolve({ close: () => { server.close(); } }); });
  });
}

export interface TestPortReservation { base: number; span: number; sentinel: number; release(): void }
export interface ReserveOptions {
  span?: number; first?: number; last?: number;
  probe?: (port: number) => Promise<boolean>;
  hold?: typeof holdPort;
}

/**
 * Reserve a window of `span` ports for one test run. The window's last port is its sentinel: the
 * run listens on it until `release`, so taking the window is one exclusive bind the kernel decides
 * between concurrent runs — of any user on the host — and a run that exits, even killed, leaves no
 * lock behind to reclaim. No test listens on the sentinel. With the sentinel held, every other port of the window must be free now, so
 * a leftover test Postgres from an earlier run moves this run to the next window.
 */
export async function reserveTestPorts(options: ReserveOptions = {}): Promise<TestPortReservation> {
  const span = options.span ?? testPortSpan, first = options.first ?? defaultTestPortBase, last = options.last ?? highestBase;
  const probe = options.probe ?? portFree, hold = options.hold ?? holdPort;
  if (!Number.isInteger(span) || span < 2) throw new Error(`A test port window needs its ports and a sentinel: span ${span} is below 2`);
  for (let base = first; base + span - 1 <= last; base += span) {
    const sentinel = base + span - 1;
    const held = await hold(sentinel);
    if (!held) continue;
    let free = true;
    for (let port = base; port < sentinel && free; port++) free = await probe(port);
    if (!free) { held.close(); continue; }
    return { base, span, sentinel, release: () => held.close() };
  }
  throw new Error(`No free window of ${span} test ports between ${first} and ${last}; stop a leftover test Postgres (ss -ltnp) and retry`);
}

/** Failures a test case or suite reports of its own code; any other `not ok` is a hook, a file or the process failing. */
const caseFailures: Record<string, string[]> = { test: ['testCodeFailure', 'testTimeoutFailure'], suite: ['subtestsFailed'] };

/**
 * Why a node:test run that proof runners judge by case title must not pass, or null. A proof's
 * files run whole, so another case of the same file failing is that case's business and leaves the
 * exit status nonzero on its own. Anything else behind a nonzero exit — a failing before/after
 * hook, an unhandled rejection or a crash after the last case (reported against the file, with
 * the child's exit code), or a signal — means the run did not complete normally, and no case it
 * reported passing is trusted.
 */
export function abnormalTestExit(tap: string, status: number | null, signal: NodeJS.Signals | string | null): string | null {
  if (signal) return `the test process was stopped by ${signal}`;
  if (status === 0) return null;
  const lines = tap.split('\n'), failures: { title: string; type?: string; failureType?: string; exited: boolean }[] = [];
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^(\s*)not ok \d+ - (.*?)(?: # (?:SKIP|TODO)\b.*)?$/);
    if (!match) continue;
    const failure: (typeof failures)[number] = { title: match[2], exited: false };
    // The case's YAML diagnostics follow it, indented two more spaces, between `---` and `...`.
    const indent = `${match[1]}  `;
    if (lines[index + 1] === `${indent}---`) for (let next = index + 2; next < lines.length && lines[next] !== `${indent}...`; next++) {
      const field = lines[next].slice(indent.length).match(/^(type|failureType|exitCode|signal): '?([^']*)'?$/);
      if (!field || lines[next].slice(0, indent.length) !== indent) continue;
      if (field[1] === 'type') failure.type = field[2];
      else if (field[1] === 'failureType') failure.failureType = field[2];
      else failure.exited = true;
    }
    failures.push(failure);
  }
  if (!failures.length) return `the test process exited with ${status} and reported no failing case`;
  const abnormal = failures.find(failure => failure.exited || !failure.type || !caseFailures[failure.type]?.includes(failure.failureType ?? ''));
  return abnormal ? `the test process exited with ${status} after "${abnormal.title}" failed as ${abnormal.failureType ?? 'an unclassified failure'}, not as a test case` : null;
}

/**
 * `npm ci` arguments and environment for an install a build and its tests run against: the full
 * tree always. An inherited NODE_ENV=production or npm_config_omit=dev would otherwise skip the
 * devDependencies (typescript, tsx, playwright) while npm still exits 0, an omit=optional in an
 * .npmrc would skip the platform packages (esbuild's binary for tsx, @embedded-postgres/*) that
 * the lockfile check tolerates as missing, and an inherited
 * npm_config_dry_run (or dry-run in an .npmrc) would install nothing and exit 0. An
 * ignore-scripts or bin-links=false setting would likewise exit 0 with a matching hidden lockfile
 * while skipping install scripts (esbuild, embedded Postgres) or node_modules/.bin (tsc, tsx).
 */
export const npmCiArgs = ['ci', '--include=dev', '--include=optional', '--no-dry-run', '--ignore-scripts=false', '--bin-links', '--no-audit', '--no-fund'];
export function npmCiEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!/^(npm_config_(omit|only|production|also|dev|include|dry_run|dry-run|ignore_scripts|ignore-scripts|bin_links|bin-links)|NODE_ENV)$/i.test(name) && !withheldFromInstall.test(name)) clean[name] = value;
  return clean;
}
/**
 * The install runs the checkout's lifecycle scripts and its dependencies' outside any agent
 * sandbox, before a session starts, so it inherits none of the launcher's authority: no Mainworks
 * or Herdr variable (GRAPHYARD_TOKEN_FILE and every other credential or control among them) and no
 * GitHub token. npm's own registry settings stay: they are what the install needs.
 */
const withheldFromInstall = /^(GRAPHYARD_|MAINWORKS_|HERDR_|GH_TOKEN$|GITHUB_TOKEN$|GH_ENTERPRISE_TOKEN$|GITHUB_ENTERPRISE_TOKEN$)/;

/** Whether `path` is `parent` or lies inside it. */
const within = (path: string, parent: string) => { const from = relative(parent, path); return from !== '..' && !from.startsWith('../') && !isAbsolute(from); };
/** An executable named `name` on the PATH `env` carries, or null. */
function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const directory of (env.PATH ?? '').split(delimiter)) if (directory && existsSync(join(directory, name))) return join(directory, name);
  return null;
}

/** The real executable a mise shim at `shim` runs for `name`, or null when `shim` is not a mise shim. */
function miseInstall(shim: string | null, name: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const mise = shim && realpathSync(shim);
    if (!mise || basename(mise) !== 'mise') return null;
    return execFileSync(mise, ['which', name], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }).trim() || null;
  } catch { return null; }
}

export interface ContainedInstall { command: string; args: string[] }
/**
 * The install `argv` (npm ci, or pnpm's frozen install) for a checkout whose lifecycle scripts must not reach this host's authority. The
 * install runs the checkout's scripts and its dependencies' as the caller's user, outside any agent
 * sandbox, and an environment without the launcher's variables is not enough: the scripts could
 * open ~/.config/graphyard/<install>/tokens/*.token, a GitHub CLI login or an SSH key by path,
 * rewrite the coordinator checkout (or the trusted harness) that later runs with credentials, read
 * another process's credentials through /proc/<pid>/root or /proc/<pid>/environ, or leave a process
 * behind that changes files after the install was judged. So npm runs under bubblewrap with:
 *
 * - the whole filesystem read-only, a fresh /dev, and only the checkout and npm's content cache
 *   (verified by integrity on every read) writable;
 * - every namespace but the network unshared, so its /proc shows only its own processes and, when
 *   the install ends, the kernel kills every process it started (a PID namespace ends with its
 *   first process): nothing it spawned outlives the call;
 * - the home directory, /tmp, the user's runtime directory (the session bus, through which
 *   `systemd-run --user` would start a process outside) and every credential location replaced by
 *   empty ones, TMPDIR pointing at the empty /tmp; only what runs npm (node, the PATH, ~/.npmrc for
 *   the registry) is put back, read-only.
 *
 * A host without bubblewrap installs nothing rather than install uncontained: the caller reports
 * the failed install, with this reason.
 */
export function containedInstall(cwd: string, argv: readonly string[], env: NodeJS.ProcessEnv = process.env, options: { bwrap?: string | null; node?: string; uid?: number } = {}): ContainedInstall {
  const bwrap = options.bwrap === undefined ? (process.platform === 'darwin' ? bwrapOnPath(env) : onPath('bwrap', env)) : options.bwrap;
  if (!bwrap) throw new Error('bubblewrap (bwrap) is not installed, and dependencies are never installed without it: the checkout\'s install scripts would run with this host\'s authority. Install bubblewrap (e.g. apt install bubblewrap) and recreate the worktree');
  const home = resolve(env.HOME || homedir());
  const uid = options.uid ?? process.getuid?.();
  const directory = (path: string) => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
  // Emptied first, then what the install needs is put back inside them; paths are only ever
  // re-exposed inside one of these, never elsewhere (the rest of the filesystem stays as it is, read-only).
  const hidden = [...new Set([home, '/tmp', uid === undefined ? null : `/run/user/${uid}`, env.XDG_RUNTIME_DIR]
    .filter((path): path is string => !!path && isAbsolute(path)).map(path => resolve(path)))].filter(path => path === '/tmp' || directory(path))
    .sort((a, b) => a.length - b.length);
  const credentials = [...new Set([
    setting('CONFIG_HOME', env), env.XDG_CONFIG_HOME, join(home, '.config'), join(home, '.ssh'),
    setting('TOKEN_FILE', env) ? dirname(setting('TOKEN_FILE', env)!) : undefined,
  ].filter((path): path is string => !!path && isAbsolute(path)).map(path => resolve(path)))].filter(directory);
  // npm's content cache: its entries are addressed and verified by integrity. npx's installs are
  // writable too, for a manager npm exec runs (pnpm, GY-3200); the rest (logs) stays out of reach.
  const caches = ['_cacache', '_npx'].map(folder => join(resolve(env.npm_config_cache || join(home, '.npm')), folder));
  for (const cache of caches) mkdirSync(cache, { recursive: true });
  // node and npm are often installed under the home directory (nvm, mise, fnm): the folder above
  // each one's real executable holds the rest of it (node's prefix; npm's package, for npm-cli.js).
  // GY-4115: a mise shim cannot find its installs once the home is emptied, so it would download node;
  // `mise which` names the real install, whose folder goes first on the sandbox's PATH.
  const real = ['node', 'npm'].map(name => miseInstall(onPath(name, env), name, cwd, env));
  const shimless = [...new Set(real.filter((path): path is string => !!path).map(path => dirname(path)))];
  const tools = [options.node ?? process.execPath, ...real.map((path, index) => path ?? onPath(['node', 'npm'][index]!, env))].flatMap(path => { try { return path ? [dirname(dirname(realpathSync(path)))] : []; } catch { return []; } });
  const readable = [...tools, ...shimless, ...(env.PATH ?? '').split(delimiter).filter(isAbsolute), join(home, '.npmrc'), env.npm_config_userconfig]
    .filter((path): path is string => !!path).map(path => resolve(path));
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-all', '--share-net', '--die-with-parent', '--new-session'];
  for (const path of hidden) args.push('--tmpfs', path); // parents first, or a later one would bury an earlier
  args.push('--setenv', 'TMPDIR', '/tmp');
  if (shimless.length) args.push('--setenv', 'PATH', [...shimless, env.PATH ?? ''].join(delimiter));
  const made = new Set<string>();
  const hiddenRoot = (path: string) => hidden.filter(root => within(path, root)).sort((a, b) => b.length - a.length)[0];
  // A path put back inside an emptied folder keeps the symlinks on its way (mise's installs/node/26
  // -> 26.10.0, from which npm's own links resolve), each recreated and followed to what it names.
  const expose = (path: string, flag: string, depth = 0): void => {
    const root = hiddenRoot(path);
    if (depth > 16 || !root || path === root || !existsSync(path) || credentials.some(parent => within(path, parent))) return;
    for (let at = path; at !== root; at = dirname(at)) {
      if (!lstatSync(at).isSymbolicLink()) continue;
      const target = readlinkSync(at);
      if (!made.has(at)) { made.add(at); args.push('--symlink', target, at); }
      return expose(join(resolve(dirname(at), target), relative(at, path)), flag, depth + 1);
    }
    if (!made.has(path)) { made.add(path); args.push(flag, path, path); }
  };
  for (const path of readable) expose(path, '--ro-bind');
  const writable = [...caches, resolve(cwd)];
  for (const path of writable) args.push('--bind', path, path);
  // Emptied last, so no folder put back above re-exposes one, whether or not it lies in an emptied folder.
  for (const path of credentials) if (!hiddenRoot(path) || [...made, ...writable].some(exposed => within(path, exposed))) args.push('--tmpfs', path);
  args.push('--chdir', resolve(cwd), '--', ...argv);
  return { command: bwrap, args };
}
