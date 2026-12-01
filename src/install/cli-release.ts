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

const realPath = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };
const withinPath = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

async function swapSymlink(linkPath: string, target: string) {
  await mkdir(dirname(linkPath), { recursive: true });
  const staging = `${linkPath}.${randomUUID()}.tmp`;
  await symlink(target, staging);
  await rename(staging, linkPath);
}

async function writeAtomic(file: string, content: string, mode: number) {
  await mkdir(dirname(file), { recursive: true });
  const staging = `${file}.${process.pid}.tmp`;
  await writeFile(staging, content, { mode });
  await chmod(staging, mode);
  await rename(staging, file);
}

/** Release launchers need the same stable, credential-free mount as the legacy launcher. */
export function cliMountRoot(root: string): string {
  return basename(dirname(root)) === 'cli-releases' && ['.graphyard', '.mainworks'].includes(basename(resolve(root, '../..')))
    ? resolve(root, '../../..') : root;
}

export const activeCliRoot = (root: string): string => realPath(join(stateDirectory(root), 'cli-current')) ?? root;

/** What a unit's ExecStart launcher actually starts (GY-3337): the launcher, then its checkout's `cli-current` pointer. */
export function resolvedLauncher(launcher: string): string | null {
  const direct = realPath(launcher);
  if (direct === null) return null;
  const pointer = realPath(join(stateDirectory(dirname(dirname(direct))), 'cli-current'));
  return pointer ? join(pointer, 'bin', 'graphyard.mjs') : direct;
}

/** Write `<installDir>/bin/graphyard.mjs` as a symlink to the install's published release (GY-3337); no-op until one is published. */
export async function writeInstallLauncher(installDir: string): Promise<string | null> {
  const launcher = installLauncherPath(installDir), target = join(currentCliPath(installDir), 'bin', 'graphyard.mjs');
  if (!existsSync(target)) return null;
  const wanted = relative(dirname(launcher), target);
  try { if (lstatSync(launcher).isSymbolicLink() && await readlink(launcher) === wanted) return launcher; } catch { /* absent: write it */ }
  await swapSymlink(launcher, wanted);
  return launcher;
}

/**
 * GY-4124: ensure an install has its own pinned CLI launcher under `installDir`, never another
 * install's. When it has no published release yet and `fallbackCliPath` belongs to another install,
 * copies that release into `installDir`'s own store and publishes it there.
 */
export async function ensureInstallLauncher(installDir: string, fallbackCliPath?: string): Promise<string | null> {
  const existing = await writeInstallLauncher(installDir);
  if (existing || !fallbackCliPath) return existing;
  const ownDir = resolve(installDir), configHome = resolve(dirname(ownDir));
  const named = realPath(fallbackCliPath) ?? resolve(fallbackCliPath);
  if (withinPath(named, ownDir) || (!withinPath(named, configHome) && releaseOfPath(named) === null)) return null;
  const sourceRoot = dirname(dirname(resolvedLauncher(fallbackCliPath) ?? named));
  if (!existsSync(join(sourceRoot, 'bin', 'graphyard.mjs'))) return null;
  const commit = releaseOfPath(sourceRoot) ?? cliCommit(sourceRoot) ?? recordedCommit(sourceRoot) ?? 'pinned';
  const target = cliReleasePath(ownDir, commit);
  if (!existsSync(join(target, 'bin', 'graphyard.mjs'))) {
    await mkdir(dirname(target), { recursive: true });
    const staging = `${target}.${randomUUID()}.tmp`;
    try {
      // Standalone repository (own objects, source's origin) so the deploy unit can clone from it; overlay brings built files.
      if (existsSync(join(sourceRoot, '.git'))) await ensureDeployCheckout(staging, sourceRoot, defaultChildRun);
      await cp(sourceRoot, staging, {
        recursive: true, force: true, preserveTimestamps: true, verbatimSymlinks: true,
        filter: src => basename(src) !== '.git',
      });
      for (const state of ['.graphyard', '.mainworks']) await unlink(join(staging, state, 'cli-current')).catch(() => {});
      await rename(staging, target).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
        await rm(staging, { recursive: true, force: true });
      });
    } catch (error) {
      for (const dir of [staging, `${staging}.clone`]) await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  const current = currentCliPath(ownDir);
  await swapSymlink(current, target);
  await swapSymlink(join(stateDirectory(target), 'cli-current'), current);
  return writeInstallLauncher(ownDir);
}

/**
 * The install's own deploy checkout (GY-2942, GY-3350): a standalone repository with its own object
 * store, never a worktree of another checkout. Replaces a linked worktree at the same commit while
 * preserving `origin` and its URL rewrites.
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
    if (existsSync(stateDirectory(checkout))) await rename(stateDirectory(checkout), stateDirectory(next));
    await rm(checkout, { recursive: true, force: true });
    console.log(`Replaced the deploy checkout ${checkout}, a worktree of another checkout, with a standalone clone at ${await git('-C', next, 'rev-parse', 'HEAD')}`);
  }
  await rename(next, checkout);
}

/** Publish after health. The legacy build path remains loadable, including on the first handover. */
export async function publishCliRelease(directory: string, source: string, commit: string) {
  const target = cliReleasePath(directory, commit), current = currentCliPath(directory);
  await swapSymlink(current, target);
  for (const root of new Set([source, join(directory, 'deploy', 'build'), target])) {
    if (!existsSync(join(root, 'bin', 'graphyard.mjs'))) continue;
    // GY-3742: copy the release's whole bin set, graphyard.mjs last, so a shim never lands without the entry it imports.
    if (root !== target) {
      const names = (await readdir(join(target, 'bin'), { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name)
        .sort((a, b) => Number(a === 'graphyard.mjs') - Number(b === 'graphyard.mjs'));
      for (const name of names) {
        const file = join(root, 'bin', name);
        await copyFile(join(target, 'bin', name), `${file}.tmp`);
        await rename(`${file}.tmp`, file);
      }
    }
    const pointer = join(stateDirectory(root), 'cli-current');
    if (!existsSync(pointer)) await swapSymlink(pointer, current);
  }
  await writeInstallLauncher(directory).catch(() => {});
}

/** The release a path names: the commit under a `cli-releases` store, null when it names none. */
export const releaseOfPath = (path: string): string | null => /\/cli-releases\/([0-9a-f]{6,40})(\/|$)/.exec(path)?.[1] ?? null;

/** GY-4223: resolve a versioned `cli-releases/<SHA>` or deploy/build CLI path to the install's stable launcher. */
export function stableCliPath(cliPath: string): string {
  const release = /^(.*)\/(\.graphyard|\.mainworks)\/cli-releases\/[0-9a-f]{6,40}(\/.*)?$/i.exec(cliPath);
  if (release) {
    const [, root, stateDir] = release;
    const published = join(root!, stateDir!, 'cli-published', 'bin', 'graphyard.mjs');
    if (basename(root!) !== 'build' || basename(dirname(root!)) !== 'deploy') return published;
    const launcher = installLauncherPath(resolve(root!, '../..'));
    return !existsSync(launcher) && existsSync(published) ? published : launcher;
  }
  const deploy = /^(.*)\/deploy\/build\/(?:(?:\.graphyard|\.mainworks)\/cli-published\/)?bin\/(?:graphyard|mainworks)\.mjs$/.exec(cliPath);
  const launcher = deploy && installLauncherPath(deploy[1]!);
  return launcher && existsSync(launcher) ? launcher : cliPath;
}

/** A fault a loop unit's ExecStart holds against the release its install serves, with the fix; null when aligned. */
export interface UnitLauncherFault { unit: string; detail: string; fix: string }
export function unitLauncherFault(input: { unit: string; launcher: string | null; installDir: string; configHome?: string }): UnitLauncherFault | null {
  if (!input.launcher) return null;
  const fix = `mainworks master init --token-stdin --replace-supervisor from this checkout rewrites ${input.unit} onto this install's launcher, which always starts the release it serves`;
  const installDir = resolve(input.installDir), configHome = resolve(input.configHome ?? dirname(installDir));
  const named = realPath(input.launcher) ?? resolve(input.launcher);
  if (withinPath(named, configHome) && !withinPath(named, installDir))
    return { unit: input.unit, detail: `${input.unit}'s ExecStart runs the CLI ${input.launcher}, which belongs to another install under ${configHome}, never this one's (${installDir})`, fix };
  const serving = realPath(currentCliPath(installDir)), running = releaseOfPath(named);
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
      const line = match[1]!.replace(/%%|%h/g, s => s === '%%' ? '%' : home);
      for (const word of systemdCommandLineWords(line)) {
        if (!word.startsWith('/')) continue;
        for (const p of [resolve(word), realPath(word), resolvedLauncher(word)]) if (p) paths.push(p);
      }
    }
  }
  return paths;
}

/**
 * GY-3334 / GY-4124: remove unused CLI release copies through `git worktree remove`. Keeps the
 * served release, any readied after it, the newest before it, and any named by a live process or
 * systemd user unit; copies that cannot be safely removed stay in `left`.
 */
export async function sweepCliReleases(directory: string, run: ChildRun, procRoot = '/proc', unitDirectory?: string) {
  const swept = { removed: [] as string[], bytes: 0, left: [] as string[] };
  const store = dirname(cliReleasePath(directory, 'x'));
  const serving = realPath(currentCliPath(directory));
  if (!serving) return swept;
  const readyAt = (path: string) => stat(join(stateDirectory(path), 'cli-ready')).catch(() => stat(path)).then(info => info.mtimeMs, () => 0);
  const copies = await Promise.all((await readdir(store, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory()).map(async entry => ({ path: realpathSync(join(store, entry.name)), at: await readyAt(join(store, entry.name)) })));
  const served = copies.find(copy => copy.path === serving);
  if (!served) return swept;
  const previous = copies.filter(copy => copy.at < served.at).sort((a, b) => b.at - a.at)[0];
  const referenced = [...livePaths(procRoot), ...(await unitReferencedPaths(unitDirectory))];
  for (const copy of copies) {
    if (copy.at >= served.at || copy === previous || referenced.some(path => withinPath(path, copy.path))) continue;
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

/** GY-3553: the served release's tree and commit (falling back to the directory name); null when none is served. */
export function servedCliRelease(directory: string) {
  const root = realPath(currentCliPath(directory));
  const commit = root && (cliCommit(root) ?? recordedCommit(root) ?? (/^[0-9a-f]{40}$/i.test(basename(root)) ? basename(root).toLowerCase() : null));
  return root && commit ? { root, commit } : null;
}

/** GY-3553: restore the served release's commit stamp to the commit checked out in it; null when already right. */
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

const args = process.argv.slice(2), home = homedir();
const override = ['MAINWORKS_CONFIG_HOME', 'GRAPHYARD_CONFIG_HOME'].map(name => process.env[name]).find(value => value !== undefined);
const homes = override ? [resolve(override)] : [join(home, '.config', 'mainworks'), join(home, '.config', 'graphyard')].filter(existsSync);
const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

function cliInInstall(dir) {
  for (const f of ['deploy/build/.graphyard/cli-published/bin/graphyard.mjs', 'bin/graphyard.mjs', 'bin/mainworks.mjs']) {
    if (existsSync(join(dir, f))) return realpathSync(join(dir, f));
  }
  try { const p = readFileSync(join(dir, 'cli-path'), 'utf8').trim(); return p && existsSync(p) ? p : null; } catch { return null; }
}

function cliInCheckout(root) {
  if (!root) return null;
  for (const d of ['.mainworks', '.graphyard']) {
    try { const p = JSON.parse(readFileSync(join(root, d, 'connection.json'), 'utf8'))?.cliPath; if (typeof p === 'string' && existsSync(p)) return p; } catch {}
  }
  return ['bin/mainworks.mjs', 'bin/graphyard.mjs'].map(f => join(root, f)).find(existsSync) ?? null;
}

function resolveCli() {
  const ri = args.findIndex(a => a === '--repo' || a.startsWith('--repo='));
  const repo = (ri >= 0 ? (args[ri].startsWith('--repo=') ? args[ri].slice(7) : args[ri + 1] ?? '') : '')
    || /[:/]([\\w.-]+\\/[\\w.-]+?)(?:\\.git)?\\/?$/.exec(git('config', '--get', 'remote.origin.url'))?.[1] || '';
  const m = /^([\\w.-]+)\\/([\\w.-]+)$/.exec(repo.trim());
  const id = m ? \`\${m[1]}-\${m[2]}\`.toLowerCase().replace(/[^a-z0-9._-]/g, '-') : '';
  const direct = (id && homes.map(b => cliInInstall(join(b, id))).find(Boolean)) || cliInCheckout(git('rev-parse', '--show-toplevel'));
  if (direct) return direct;
  const installs = homes.flatMap(base => {
    try { return readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== 'machine').map(e => join(base, e.name)).filter(d => existsSync(join(d, 'install.json')) || cliInInstall(d)); }
    catch { return []; }
  });
  const sole = installs.length === 1 ? cliInInstall(installs[0]) : null;
  if (sole) return sole;
  console.error(installs.length > 1
    ? 'Multiple Mainworks installs found on this machine: pass --repo OWNER/NAME or invoke from a repository checkout.'
    : 'No Mainworks install found on this machine: run mainworks install --apply in a repository checkout.');
  process.exit(1);
}

const child = spawn(process.execPath, [resolveCli(), ...args], { stdio: 'inherit', env: process.env });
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

/** GY-3836: install or update `~/.local/bin/mainworks` and ensure login shells have `~/.local/bin` on PATH. */
export async function writeUserLauncher(options: { home?: string } = {}): Promise<string> {
  const home = options.home ?? homedir(), file = userLauncherPath(home);
  if (userLauncherState(home) !== 'satisfied') await writeAtomic(file, userLauncherScript, 0o755);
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
  await writeAtomic(join(installDir, 'cli-path'), `${resolve(cliPath)}\n`, 0o600);
}
