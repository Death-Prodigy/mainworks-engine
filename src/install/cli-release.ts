// Deployment artifacts stay at their original paths for processes that already loaded them.
// Only current moves; neither the source tree nor node_modules of a published CLI is rebuilt.
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { directoryBytes } from '../daemon/leftovers.js';
import { livePaths } from '../session-processes.js';
import { cliCommit } from '../protocol-version.js';
import { recordCommit, recordedCommit } from '../release.js';

// GY-3214: the paths and the create-once step live in plain JavaScript, which the published npm package runs before any dependency is installed.
import { cliReleasePath, currentCliPath, installLauncherPath, prepareCliRelease } from '../../bin/cli-release.mjs';
import { stateDirectory } from './layout.js';
import { systemdCommandLineWords } from './units.js';
export { cliReleasePath, currentCliPath, installLauncherPath, prepareCliRelease };

/** Release launchers need the same stable, credential-free mount as the legacy launcher. */
export function cliMountRoot(root: string): string {
  return basename(dirname(root)) === 'cli-releases' && ['.graphyard', '.mainworks'].includes(basename(resolve(root, '../..')))
    ? resolve(root, '../../..') : root;
}

export function activeCliRoot(root: string): string {
  try { return realpathSync(join(stateDirectory(root), 'cli-current')); } catch { return root; }
}

/** A path's real self, or null when it resolves to nothing. */
const realPath = (path: string): string | null => {
  try { return realpathSync(path); } catch { return null; }
};

/**
 * What a unit's ExecStart launcher actually starts (GY-3337): the launcher file itself, then the
 * release its own checkout's `cli-current` pointer selects — the same resolution `bin/graphyard.mjs`
 * performs at start. A plain launcher under no pointer resolves to itself.
 */
export function resolvedLauncher(launcher: string): string | null {
  const direct = realPath(launcher);
  if (direct === null) return null;
  const pointer = realPath(join(stateDirectory(dirname(dirname(direct))), 'cli-current'));
  return pointer ? join(pointer, 'bin', 'graphyard.mjs') : direct;
}

/**
 * Write the install's one stable launcher (GY-3337): `<installDir>/bin/graphyard.mjs`, a symlink to
 * the published release's own launcher, so what it starts moves with every publication and a unit
 * naming it can never hold a release path that goes stale. A no-op while this install publishes no
 * release. Written here by every publication, and by the unit's install (install/loop-unit.ts).
 */
export async function writeInstallLauncher(installDir: string): Promise<string | null> {
  const launcher = installLauncherPath(installDir);
  if (!existsSync(join(currentCliPath(installDir), 'bin', 'graphyard.mjs'))) return null;
  const wanted = relative(dirname(launcher), join(currentCliPath(installDir), 'bin', 'graphyard.mjs'));
  try { if (lstatSync(launcher).isSymbolicLink() && await readlink(launcher) === wanted) return launcher; } catch { /* absent: write it */ }
  await mkdir(dirname(launcher), { recursive: true });
  const staging = `${launcher}.tmp`;
  await unlink(staging).catch(() => {});
  await symlink(wanted, staging);
  await rename(staging, launcher);
  return launcher;
}

const withinPath = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

/**
 * GY-4124: ensure an install has its own pinned CLI launcher under `installDir`, never another
 * install's. When `installDir` already serves a published release, writes its stable launcher;
 * when it has none yet and `fallbackCliPath` belongs to another install (or another install's
 * `cli-releases` store), copies that release into `installDir`'s own store and publishes it there.
 */
export async function ensureInstallLauncher(installDir: string, fallbackCliPath?: string): Promise<string | null> {
  const existing = await writeInstallLauncher(installDir);
  if (existing || !fallbackCliPath) return existing;
  const ownDir = resolve(installDir);
  const configHome = resolve(dirname(ownDir));
  const named = realPath(fallbackCliPath) ?? resolve(fallbackCliPath);
  const foreign = !withinPath(named, ownDir) && (withinPath(named, configHome) || releaseOfPath(named) !== null);
  if (!foreign) return null;
  const sourceLauncher = resolvedLauncher(fallbackCliPath) ?? named;
  const sourceRoot = dirname(dirname(sourceLauncher));
  if (!existsSync(join(sourceRoot, 'bin', 'graphyard.mjs'))) return null;
  const commit = releaseOfPath(sourceRoot) ?? cliCommit(sourceRoot) ?? recordedCommit(sourceRoot) ?? 'pinned';
  const target = cliReleasePath(ownDir, commit);
  if (!existsSync(join(target, 'bin', 'graphyard.mjs'))) {
    await mkdir(dirname(target), { recursive: true });
    const staging = `${target}.${randomUUID()}.tmp`;
    try {
      // The copy is a standalone repository (its own objects, the source's origin), so the deploy
      // unit can clone its checkout from it; the overlay brings the built files along.
      if (existsSync(join(sourceRoot, '.git'))) await ensureDeployCheckout(staging, sourceRoot, defaultChildRun);
      await cp(sourceRoot, staging, {
        recursive: true,
        force: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
        filter: src => basename(src) !== '.git',
      });
      await unlink(join(staging, '.graphyard', 'cli-current')).catch(() => {});
      await unlink(join(staging, '.mainworks', 'cli-current')).catch(() => {});
      await rename(staging, target).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
        await rm(staging, { recursive: true, force: true });
      });
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      await rm(`${staging}.clone`, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  const current = currentCliPath(ownDir);
  await mkdir(dirname(current), { recursive: true });
  const next = `${current}.${randomUUID()}.tmp`;
  await symlink(target, next);
  await rename(next, current);
  await mkdir(stateDirectory(target), { recursive: true });
  const pointer = join(stateDirectory(target), 'cli-current');
  await unlink(pointer).catch(() => {});
  await symlink(current, pointer);
  return writeInstallLauncher(ownDir);
}

/**
 * The install's own deploy checkout (GY-2942, GY-3350): a standalone repository with its own object
 * store, never a worktree of another checkout, so moving or deleting the launcher's checkout (or
 * another install's) cannot break this deploy. The first run fetches the source's HEAD into a fresh
 * repository; a checkout left as a linked worktree (its .git a file) is replaced by one at the same
 * commit. origin and its URL rewrites stay the source's, so the watch fetches main as before.
 */
export async function ensureDeployCheckout(checkout: string, source: string, run: ChildRun) {
  const dotGit = join(checkout, '.git');
  if (existsSync(dotGit) && statSync(dotGit).isDirectory()) return;
  const linked = existsSync(dotGit), from = linked ? checkout : source, next = `${checkout}.clone`;
  const git = async (...args: string[]) => String(await run('git', args, { timeoutMs: 1_800_000 })).trim();
  // Raw, as servedRepository reads it: get-url would expand an insteadOf rewrite, which comes along as config.
  const origin = await git('-C', from, 'config', '--get', 'remote.origin.url').catch(() => null);
  const rewrites = (await git('-C', from, 'config', '--local', '--get-regexp', '^url\\.').catch(() => '')).split('\n').filter(Boolean);
  await rm(next, { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  await git('-C', next, 'init', '--quiet');
  await git('-C', next, 'fetch', '--quiet', resolve(from), 'HEAD');
  await git('-C', next, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  for (const line of rewrites) { const at = line.indexOf(' '); await git('-C', next, 'config', '--add', line.slice(0, at), line.slice(at + 1)); }
  if (origin) await git('-C', next, 'remote', 'add', 'origin', origin);
  if (linked) {
    // The release pointer publishCliRelease left beside the old checkout stays with the install.
    if (existsSync(stateDirectory(checkout))) await rename(stateDirectory(checkout), stateDirectory(next));
    await rm(checkout, { recursive: true, force: true });
    console.log(`Replaced the deploy checkout ${checkout}, a worktree of another checkout, with a standalone clone at ${await git('-C', next, 'rev-parse', 'HEAD')}`);
  }
  await rename(next, checkout);
}

/** Publish after health. The legacy build path remains loadable, including on the first handover. */
export async function publishCliRelease(directory: string, source: string, commit: string) {
  const target = cliReleasePath(directory, commit), current = currentCliPath(directory);
  const next = `${current}.tmp`;
  // A prior interrupted publication may have left its temporary symlink.
  await unlink(next).catch(error => { if (error.code !== 'ENOENT') throw error; });
  await symlink(target, next);
  await rename(next, current);
  for (const root of new Set([source, join(directory, 'deploy', 'build'), target])) {
    if (!existsSync(join(root, 'bin', 'graphyard.mjs'))) continue;
    // Bring old launchers onto the pointer protocol without replacing their dependencies or code.
    // GY-3742: the release's whole bin set, graphyard.mjs last, so a shim never lands without the entry it imports.
    if (root !== target) {
      const names = (await readdir(join(target, 'bin'), { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name)
        .sort((a, b) => Number(a === 'graphyard.mjs') - Number(b === 'graphyard.mjs'));
      for (const name of names) {
        const file = join(root, 'bin', name);
        await copyFile(join(target, 'bin', name), `${file}.tmp`);
        await rename(`${file}.tmp`, file);
      }
    }
    await mkdir(stateDirectory(root), { recursive: true });
    const pointer = join(stateDirectory(root), 'cli-current');
    if (!existsSync(pointer)) await symlink(current, pointer);
  }
  // GY-3337: every publication rewrites the install's stable launcher beside the pointer it moves.
  await writeInstallLauncher(directory).catch(() => {});
}

/** The release a path names: the commit under a `cli-releases` store, null when it names none. */
export const releaseOfPath = (path: string): string | null => /\/cli-releases\/([0-9a-f]{6,40})(\/|$)/.exec(path)?.[1] ?? null;

/**
 * GY-4223: the install's stable launcher for a CLI path, never a versioned `cli-releases/<SHA>`
 * copy that a later deploy and reclaim can remove. Resolves a release-tree path (or a deploy/build
 * launcher whose install has written its stable launcher) to `<installDir>/bin/graphyard.mjs`,
 * which follows `cli-published` to the served release.
 */
export function stableCliPath(cliPath: string): string {
  const release = /^(.*)\/(\.graphyard|\.mainworks)\/cli-releases\/[0-9a-f]{6,40}(\/.*)?$/i.exec(cliPath);
  if (release) {
    const [, root, stateDir] = release;
    if (basename(root!) === 'build' && basename(dirname(root!)) === 'deploy') {
      const installDir = resolve(root!, '../..');
      const launcher = installLauncherPath(installDir);
      if (existsSync(launcher)) return launcher;
      const published = join(root!, stateDir!, 'cli-published', 'bin', 'graphyard.mjs');
      if (existsSync(published)) return published;
      return launcher;
    }
    return join(root!, stateDir!, 'cli-published', 'bin', 'graphyard.mjs');
  }
  const published = /^(.*)\/deploy\/build\/(?:\.graphyard|\.mainworks)\/cli-published\/bin\/(?:graphyard|mainworks)\.mjs$/.exec(cliPath);
  if (published) {
    const launcher = installLauncherPath(published[1]!);
    if (existsSync(launcher)) return launcher;
  }
  const build = /^(.*)\/deploy\/build\/bin\/(?:graphyard|mainworks)\.mjs$/.exec(cliPath);
  if (build) {
    const launcher = installLauncherPath(build[1]!);
    if (existsSync(launcher)) return launcher;
  }
  return cliPath;
}

/** A fault a loop unit's ExecStart holds against the release its install serves, with the fix; null when it starts the serving release (or nothing comparable). */
export interface UnitLauncherFault { unit: string; detail: string; fix: string }
export function unitLauncherFault(input: { unit: string; launcher: string | null; installDir: string; configHome?: string }): UnitLauncherFault | null {
  if (!input.launcher) return null;
  const fix = `mainworks master init --token-stdin --replace-supervisor from this checkout rewrites ${input.unit} onto this install's launcher, which always starts the release it serves`;
  const installDir = resolve(input.installDir), configHome = resolve(input.configHome ?? dirname(installDir));
  const within = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);
  // The launcher's own spelling, its symlinks followed (the install launcher is one, into the
  // release it serves); a release tree's pointer protocol is not, because the fault is the stale
  // spelling itself — a unit naming an old release tree names a path a later publication may remove,
  // and one naming another install's names code that install serves, not this one's.
  const named = realPath(input.launcher) ?? resolve(input.launcher);
  if (within(named, configHome) && !within(named, installDir))
    return { unit: input.unit, detail: `${input.unit}'s ExecStart runs the CLI ${input.launcher}, which belongs to another install under ${configHome}, never this one's (${installDir})`, fix };
  const serving = realPath(currentCliPath(installDir));
  const running = releaseOfPath(named);
  if (running && (!serving || releaseOfPath(serving) !== running))
    return { unit: input.unit, detail: `${input.unit}'s ExecStart names the release ${running.slice(0, 12)} (${named}), not the release this install serves${serving ? ` (${basename(serving).slice(0, 12)})` : ' (none published)'}`, fix };
  return null;
}

/** Paths named by ExecStart in any systemd user service unit on this machine (GY-4124). */
async function unitReferencedPaths(unitDirectory?: string): Promise<string[]> {
  const home = process.env.HOME?.trim() || homedir();
  const dir = unitDirectory ?? join(process.env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'systemd', 'user');
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const paths: string[] = [];
  for (const entry of entries) {
    if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith('.service')) continue;
    const text = await readFile(join(dir, entry.name), 'utf8').catch(() => '');
    for (const match of text.matchAll(/^ExecStart=(.+)$/gm)) {
      const line = match[1]!.replace(/%%|%h/g, specifier => specifier === '%%' ? '%' : home);
      for (const word of systemdCommandLineWords(line)) {
        if (!word.startsWith('/')) continue;
        paths.push(resolve(word));
        const real = realPath(word);
        if (real) paths.push(real);
        const resolved = resolvedLauncher(word);
        if (resolved) paths.push(resolved);
      }
    }
  }
  return paths;
}

/**
 * GY-3334: removes the install's release copies nothing uses. Kept: the one served, every one readied
 * after it (a deploy in flight or a failed tip), the newest readied before it (the previous release),
 * any a live process names, and (GY-4124) any a systemd unit on this machine names. A copy goes only
 * through `git worktree remove` in the checkout whose worktree entry points back at it, so no other
 * entry is touched and nothing is pruned; a copy whose owner cannot be established (a clone, a broken
 * link) or whose removal fails stays, answered in `left`.
 */
export async function sweepCliReleases(directory: string, run: ChildRun, procRoot = '/proc', unitDirectory?: string) {
  const swept = { removed: [] as string[], bytes: 0, left: [] as string[] };
  const store = dirname(cliReleasePath(directory, 'x'));
  let serving: string;
  try { serving = realpathSync(currentCliPath(directory)); } catch { return swept; }
  const readyAt = (path: string) => stat(join(stateDirectory(path), 'cli-ready')).catch(() => stat(path)).then(info => info.mtimeMs, () => 0);
  const copies = await Promise.all((await readdir(store, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory()).map(async entry => ({ path: realpathSync(join(store, entry.name)), at: await readyAt(join(store, entry.name)) })));
  const served = copies.find(copy => copy.path === serving);
  if (!served) return swept;
  const previous = copies.filter(copy => copy.at < served.at).sort((a, b) => b.at - a.at)[0];
  const referenced = [...livePaths(procRoot), ...(await unitReferencedPaths(unitDirectory))];
  for (const copy of copies) {
    if (copy.at >= served.at || copy === previous || referenced.some(path => path === copy.path || path.startsWith(`${copy.path}/`))) continue;
    const link = /^gitdir: (.+)$/m.exec(await readFile(join(copy.path, '.git'), 'utf8').catch(() => ''))?.[1]?.trim();
    const entry = link && resolve(copy.path, link);
    const back = entry && await readFile(join(entry, 'gitdir'), 'utf8').then(text => realpathSync(resolve(entry, text.trim())), () => null);
    if (!entry || back !== join(copy.path, '.git')) { swept.left.push(`${copy.path} (no checkout's worktree entry points at it)`); continue; }
    const bytes = await directoryBytes(copy.path) ?? 0;
    try { await run('git', ['--git-dir', resolve(entry, '../..'), 'worktree', 'remove', '--force', copy.path], { timeoutMs: 300_000 }); }
    catch (error) { swept.left.push(`${copy.path} (${error instanceof Error ? error.message : String(error)})`); continue; }
    swept.removed.push(copy.path);
    swept.bytes += bytes;
  }
  return swept;
}

/** GY-3553: the served release's tree and the commit checked out in it (the directory's own name when Git cannot read it); null when none is served. */
export function servedCliRelease(directory: string) {
  let root: string;
  try { root = realpathSync(currentCliPath(directory)); } catch { return null; }
  const commit = cliCommit(root) ?? recordedCommit(root) ?? (/^[0-9a-f]{40}$/i.test(basename(root)) ? basename(root).toLowerCase() : null);
  return commit ? { root, commit } : null;
}

/**
 * GY-3553: the served release's commit stamp, restored to the commit checked out in it, as
 * `upgrade --repair-identity` does by hand. A stamp naming another commit makes every CLI command
 * refuse its server. Null when the stamp is right.
 */
export async function repairCliStamp(directory: string) {
  const served = servedCliRelease(directory), was = served && recordedCommit(served.root);
  if (!served || was === served.commit) return null;
  return { file: recordCommit(served.root, served.commit), commit: served.commit, was };
}

/** GY-3836: the stable owner launcher on PATH (`~/.local/bin/mainworks`). */
export const userLauncherPath = (home = homedir()) => join(home, '.local', 'bin', 'mainworks');

const userLauncherScript = `#!/usr/bin/env node
// Stable owner launcher installed by Mainworks (GY-3836): runs the current CLI
// for the checkout in the working directory, or the only install on this machine.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const home = homedir();

function configHomes() {
  const override = ['MAINWORKS_CONFIG_HOME', 'GRAPHYARD_CONFIG_HOME'].map(name => process.env[name]).find(value => value !== undefined);
  if (override) return [resolve(override)];
  return [join(home, '.config', 'mainworks'), join(home, '.config', 'graphyard')].filter(existsSync);
}

function repoFromArgs(argv) {
  const index = argv.findIndex(arg => arg === '--repo' || arg.startsWith('--repo='));
  if (index < 0) return '';
  return argv[index].startsWith('--repo=') ? argv[index].slice(7) : argv[index + 1] ?? '';
}

function repoFromCwd() {
  try {
    const url = execFileSync('git', ['config', '--get', 'remote.origin.url'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /[:/]([\\w.-]+\\/[\\w.-]+?)(?:\\.git)?\\/?$/.exec(url)?.[1] ?? '';
  } catch { return ''; }
}

function gitRoot() {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
}

function installIdOf(repository) {
  const match = /^([\\w.-]+)\\/([\\w.-]+)$/.exec(repository.trim());
  return match ? \`\${match[1]}-\${match[2]}\`.toLowerCase().replace(/[^a-z0-9._-]/g, '-') : '';
}

function cliInInstall(installDir) {
  for (const file of [
    join(installDir, 'deploy', 'build', '.graphyard', 'cli-published', 'bin', 'graphyard.mjs'),
    join(installDir, 'bin', 'graphyard.mjs'),
    join(installDir, 'bin', 'mainworks.mjs'),
  ]) {
    if (existsSync(file)) return realpathSync(file);
  }
  try {
    const recorded = readFileSync(join(installDir, 'cli-path'), 'utf8').trim();
    if (recorded && existsSync(recorded)) return recorded;
  } catch {}
  return null;
}

function cliInCheckout(root) {
  if (!root) return null;
  for (const dir of ['.mainworks', '.graphyard']) {
    try {
      const connection = JSON.parse(readFileSync(join(root, dir, 'connection.json'), 'utf8'));
      if (typeof connection?.cliPath === 'string' && existsSync(connection.cliPath)) return connection.cliPath;
    } catch {}
  }
  for (const file of [join(root, 'bin', 'mainworks.mjs'), join(root, 'bin', 'graphyard.mjs')]) {
    if (existsSync(file)) return file;
  }
  return null;
}

function listInstalls() {
  const found = [];
  for (const base of configHomes()) {
    let entries = [];
    try { entries = readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'machine') continue;
      const dir = join(base, entry.name);
      if (existsSync(join(dir, 'install.json')) || cliInInstall(dir)) found.push(dir);
    }
  }
  return found;
}

function resolveCli() {
  const repository = repoFromArgs(args) || repoFromCwd();
  const id = repository ? installIdOf(repository) : '';
  if (id) {
    for (const base of configHomes()) {
      const cli = cliInInstall(join(base, id));
      if (cli) return cli;
    }
  }
  const fromCheckout = cliInCheckout(gitRoot());
  if (fromCheckout) return fromCheckout;
  const installs = listInstalls();
  if (installs.length === 1) {
    const cli = cliInInstall(installs[0]);
    if (cli) return cli;
  }
  if (installs.length > 1) {
    console.error('Multiple Mainworks installs found on this machine: run mainworks from a repository checkout or pass --repo OWNER/NAME.');
    process.exit(1);
  }
  console.error('No Mainworks install found on this machine: run mainworks install --apply in a repository checkout.');
  process.exit(1);
}

const target = resolveCli();
const child = spawn(process.execPath, [target, ...args], { stdio: 'inherit', env: process.env });
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error(error.message); process.exit(1); });
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
`;

/** Whether `~/.local/bin/mainworks` needs creating, updating, or already matches this release. */
export function userLauncherState(home = homedir()): 'create' | 'update' | 'satisfied' {
  const file = userLauncherPath(home);
  if (!existsSync(file)) return 'create';
  try { return readFileSync(file, 'utf8') === userLauncherScript ? 'satisfied' : 'update'; } catch { return 'update'; }
}

/**
 * GY-3836: install or update the stable `mainworks` launcher in `~/.local/bin` and ensure login
 * shells have `~/.local/bin` on PATH. Never hardcodes a release commit, so deploys to new releases
 * work without rewriting it.
 */
export async function writeUserLauncher(options: { home?: string } = {}): Promise<string> {
  const home = options.home ?? homedir();
  const file = userLauncherPath(home);
  await mkdir(dirname(file), { recursive: true });
  if (userLauncherState(home) !== 'satisfied') {
    const staging = `${file}.${process.pid}.tmp`;
    await writeFile(staging, userLauncherScript, { mode: 0o755 });
    await chmod(staging, 0o755);
    await rename(staging, file);
  }
  const profile = existsSync(join(home, '.bash_profile')) ? join(home, '.bash_profile') : join(home, '.profile');
  const existing = await readFile(profile, 'utf8').catch(() => '');
  if (!existing.includes('.local/bin')) {
    const snippet = 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac\n';
    await writeFile(profile, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${snippet}`);
  }
  return file;
}

/** Record an install's fallback CLI path (before its first `cli-published` deploy) under its install directory. */
export async function recordInstallCliPath(installDir: string, cliPath: string): Promise<void> {
  const file = join(installDir, 'cli-path');
  const staging = `${file}.${process.pid}.tmp`;
  await writeFile(staging, `${resolve(cliPath)}\n`, { mode: 0o600 });
  await rename(staging, file);
}
