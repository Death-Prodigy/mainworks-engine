// Concern: GY-3418 — two caches keyed by content that spare trials work they already did. A miss
// runs exactly as before; nothing here decides a verdict.
// The warm dependency image: the node_modules an `npm ci` installed, committed in the repository's
// git directory by the trial image and the lockfile, so a later trial of another head with the same two
// reuses it read-only instead of installing again. The test-result cache: a test file that passed
// in a trial (a merge trial or the batch gate, never a worker's own run) is not run again while
// its own content, the local sources it imports (transitively), the files it reads as data and the
// dependency key are the same. GY-3639: every trial consults it, whatever else the change touches.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { cp, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';

const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** The dependency key: the image the trial runs in and its lockfile's content. */
export const dependencyKey = (image: string, lockfile: string) => sha(`${image}\0${lockfile}`);

/** Where the committed dependency images live in the cache root (the repository's git directory, never the worktree root a trial must leave empty). */
export const dependencyImagesDirectory = (cacheRoot: string) => resolve(cacheRoot, 'mainworks-dependency-images');
/** How many dependency images stay: a lockfile change commits a new one and the oldest goes. */
const keptDependencyImages = 3;

/** The committed node_modules for `key`, or null when none is committed yet. Reuse marks it newest, so a later commit's eviction never removes an image a running trial links to (GY-4203). */
export function warmDependencies(cacheRoot: string, key: string): string | null {
  const image = join(dependencyImagesDirectory(cacheRoot), key), modules = join(image, 'node_modules');
  if (!existsSync(modules)) return null;
  const now = new Date();
  utimesSync(image, now, now);
  return modules;
}

/** Commit an installed node_modules under `key` (copied, then renamed into place whole), keeping the newest few. */
export async function commitDependencies(cacheRoot: string, key: string, nodeModules: string): Promise<void> {
  const directory = dependencyImagesDirectory(cacheRoot), target = join(directory, key);
  if (existsSync(target)) return;
  const staging = join(directory, `.staging-${randomUUID()}`);
  await mkdir(staging, { recursive: true });
  try {
    await cp(nodeModules, join(staging, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    await rename(staging, target).catch(() => {}); // another trial committed the same key first
  } finally { await rm(staging, { recursive: true, force: true }); }
  const entries = await Promise.all((await readdir(directory)).map(async name => ({ name, at: (await stat(join(directory, name))).mtimeMs })));
  // A copy a killed trial left half-staged goes after an hour; of the committed images the newest few
  // stay, and so does any a trial committed or reused within the hour: its node_modules may link there (GY-4203).
  const hourAgo = Date.now() - 3_600_000;
  const stale = entries.filter(entry => entry.name.startsWith('.staging-') && entry.at < hourAgo);
  const old = entries.filter(entry => !entry.name.startsWith('.')).sort((a, b) => b.at - a.at).slice(keptDependencyImages).filter(entry => entry.at < hourAgo);
  for (const entry of [...stale, ...old]) await rm(join(directory, entry.name), { recursive: true, force: true });
}

const importPattern = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const stringPattern = /['"`]([^'"`\n]*)['"`]/g;
const skipped = new Set(['.git', 'node_modules']);

interface TreeReader {
  read(relPath: string): string | null;
  isDir(relPath: string): boolean;
  listDir(relPath: string): { name: string; isDir: boolean }[];
}

function computeTestResultKeys(reader: TreeReader, files: readonly string[], dependencies: string): Map<string, string> {
  const contents = new Map<string, string | null>(), trees = new Map<string, string>();
  const norm = (relPath: string) => {
    const normalized = posix.normalize(relPath).replace(/^\.\/+/, '').replace(/\/+$/, '');
    return normalized === '.' ? '' : normalized;
  };
  const inside = (relPath: string) => relPath !== '' && !relPath.startsWith('..') && !relPath.startsWith('/');
  const read = (relPath: string) => {
    const key = norm(relPath);
    if (!inside(key)) return null;
    if (!contents.has(key)) contents.set(key, reader.read(key));
    return contents.get(key)!;
  };
  const exists = (relPath: string) => {
    const key = norm(relPath);
    return inside(key) && (read(key) !== null || reader.isDir(key));
  };
  const resolveImport = (from: string, specifier: string) => {
    const base = norm(posix.join(posix.dirname(from), specifier));
    if (!inside(base)) return undefined;
    return [base, base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), base.replace(/\.mjs$/, '.mts'), `${base}.ts`, `${base}/index.ts`].find(path => read(path) !== null);
  };
  const tree = (directory: string): string => {
    const key = norm(directory);
    if (!trees.has(key)) {
      const hash = createHash('sha256');
      for (const entry of [...reader.listDir(key)].sort((a, b) => a.name < b.name ? -1 : 1)) {
        if (skipped.has(entry.name)) continue;
        const child = key ? `${key}/${entry.name}` : entry.name;
        hash.update(`\0${entry.name}\0${entry.isDir ? tree(child) : read(child) ?? ''}`);
      }
      trees.set(key, hash.digest('hex'));
    }
    return trees.get(key)!;
  };
  const topEntries = reader.listDir('');
  const tops = topEntries.map(entry => entry.name).filter(name => name.length > 1 && !skipped.has(name)).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pathPattern = new RegExp(`(?<![\\w@.-])((?:\\.{1,2}/)*)((?:${tops.join('|')})(?:/[\\w.@-]+)*)(?![\\w@-])`, 'g');
  /** The data `path`'s text names: `[relative path, content or tree digest]` per file or listed directory. */
  const named = new Map<string, [string, string][]>();
  const data = (relPath: string, text: string) => {
    if (named.has(relPath)) return named.get(relPath)!;
    const lists = /\breaddir(?:Sync)?\b|\bglob\b/.test(text), found: [string, string][] = [], here = posix.dirname(relPath);
    const add = (target: string | undefined) => {
      if (!target) return;
      const key = norm(target);
      if (!inside(key)) return;
      const content = read(key);
      if (content !== null) found.push([key, content]);
      else if (lists && reader.isDir(key)) found.push([`${key}/`, tree(key)]);
    };
    for (const [, string] of text.matchAll(stringPattern)) {
      // A path from the worktree's root or up from the file, anywhere in the string; or the whole string, beside the file.
      for (const [, up, matchPath] of string!.matchAll(pathPattern)) {
        const candidates = [...(up ? [norm(posix.join(here, up + matchPath!))] : []), norm(matchPath!)];
        add(candidates.find(candidate => exists(candidate)));
      }
      if (/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(string!)) {
        const beside = norm(posix.join(here, string!));
        if (exists(beside)) add(beside);
      }
    }
    named.set(relPath, found);
    return found;
  };
  // The configuration every test runs under is in every key: a change to it runs them all again.
  const configuration = tops.length
    ? topEntries.map(entry => entry.name).filter(name => /^(?:package\.json|\.npmrc|tsconfig[\w.-]*\.json)$/.test(name)).sort().map(name => `\0${name}\0${read(name) ?? ''}`).join('')
    : '';
  // GY-3787: each file is parsed and hashed once per call, however many tests reach it.
  const parsed = new Map<string, { digest: string; imports: string[] }>();
  const parse = (relPath: string) => {
    if (!parsed.has(relPath)) {
      const text = read(relPath), found = text === null ? [] : [...text.matchAll(importPattern)].map(match => resolveImport(relPath, match[1]!));
      parsed.set(relPath, { digest: sha(text ?? ''), imports: [...new Set(found.filter((target): target is string => !!target && inside(target)))] });
    }
    return parsed.get(relPath)!;
  };
  const digests = new Map<string, string>();
  const digest = (content: string) => { if (!digests.has(content)) digests.set(content, sha(content)); return digests.get(content)!; };
  const keys = new Map<string, string>();
  for (const file of files) {
    const start = norm(file), seen = new Set<string>([start]), queue = [start], hash = createHash('sha256').update(dependencies).update(configuration);
    const own = `${start.split('/')[0]}/`, reads = new Map<string, string>();
    while (queue.length) {
      const relPath = queue.shift()!, text = read(relPath);
      const { digest: content, imports } = parse(relPath);
      hash.update(`\0${relPath}\0${content}`);
      if (text === null) continue;
      for (const found of imports) if (!seen.has(found)) { seen.add(found); queue.push(found); }
      if (tops.length && (relPath === start || relPath.startsWith(own))) for (const [name, content] of data(relPath, text)) reads.set(name, content);
    }
    for (const name of [...reads.keys()].sort()) hash.update(`\0data\0${name}\0${digest(reads.get(name)!)}`);
    keys.set(file, hash.digest('hex').slice(0, 40));
  }
  return keys;
}

/**
 * Each test file's result key in `worktree`: its content, every local source it imports
 * transitively (relative specifiers, `.js` resolving to `.ts` as tsc emits them), the files it reads
 * as data, the root configuration (package.json, .npmrc, tsconfig) and `dependencies`. Data is a path a string names — relative to the file or to the
 * worktree — in the test or in a helper under the test's own top-level directory: a file's content
 * (a fixture, a doc, an e2e case), and a directory's whole tree where the naming file lists
 * directories. A file no test imports or names is in no key. Contents are read once per call.
 */
export function testResultKeys(worktree: string, files: readonly string[], dependencies: string): Map<string, string> {
  return computeTestResultKeys({
    read: relPath => {
      const full = join(worktree, relPath);
      try { return statSync(full).isFile() ? readFileSync(full, 'utf8') : null; } catch { return null; }
    },
    isDir: relPath => {
      const full = relPath ? join(worktree, relPath) : worktree;
      try { return statSync(full).isDirectory(); } catch { return false; }
    },
    listDir: relPath => {
      const full = relPath ? join(worktree, relPath) : worktree;
      try { return readdirSync(full, { withFileTypes: true }).map(entry => ({ name: entry.name, isDir: entry.isDirectory() })); } catch { return []; }
    },
  }, files, dependencies);
}

/**
 * GY-4176: the same per-file test-result keys read directly from git commit `sha` in `root`, so a
 * trial placed whole on a build machine consults and updates the exact same cache without checking
 * out a local worktree on the Lead machine.
 */
export function testResultKeysFromGit(root: string, sha: string, files: readonly string[], dependencies: string): Map<string, string> {
  const blobs = new Map<string, string>();
  const dirs = new Map<string, Map<string, boolean>>();
  const ensureDir = (dir: string) => {
    let entries = dirs.get(dir);
    if (!entries) { entries = new Map(); dirs.set(dir, entries); }
    return entries;
  };
  ensureDir('');
  try {
    const raw = execFileSync('git', ['-C', root, 'ls-tree', '-r', '-z', sha], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    for (const entry of raw.split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const meta = entry.slice(0, tab).split(' ');
      if (meta[1] !== 'blob' || !meta[2]) continue;
      const path = entry.slice(tab + 1);
      blobs.set(path, meta[2]);
      const parts = path.split('/');
      let parent = '';
      for (let i = 0; i < parts.length - 1; i++) {
        const name = parts[i]!;
        ensureDir(parent).set(name, true);
        parent = parent ? `${parent}/${name}` : name;
        ensureDir(parent);
      }
      ensureDir(parent).set(parts[parts.length - 1]!, false);
    }
  } catch { /* unreadable commit: no cached keys */ }
  return computeTestResultKeys({
    read: relPath => {
      const blob = blobs.get(relPath);
      if (!blob) return null;
      try { return execFileSync('git', ['-C', root, 'cat-file', 'blob', blob], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }); } catch { return null; }
    },
    isDir: relPath => dirs.has(relPath),
    listDir: relPath => {
      const entries = dirs.get(relPath);
      return entries ? [...entries.entries()].map(([name, isDir]) => ({ name, isDir })) : [];
    },
  }, files, dependencies);
}

/** Where passing results live: one directory per UTC day, the last seven read and kept. */
const testResultsDirectory = (cacheRoot: string) => resolve(cacheRoot, 'graphyard-test-results');
const keptDays = 7;
const days = (now: number) => Array.from({ length: keptDays }, (_, index) => new Date(now - index * 86_400_000).toISOString().slice(0, 10));

/** The files whose key passed in a trial within the last seven days. */
export function cachedPasses(cacheRoot: string, keys: ReadonlyMap<string, string>, now = Date.now()): Set<string> {
  const directory = testResultsDirectory(cacheRoot), recent = days(now);
  return new Set([...keys].filter(([, key]) => recent.some(day => existsSync(join(directory, day, key)))).map(([file]) => file));
}

/** Record each passing file's key under today, and drop days older than seven. */
export async function recordPasses(cacheRoot: string, keys: readonly string[], now = Date.now()): Promise<void> {
  if (!keys.length) return;
  const directory = testResultsDirectory(cacheRoot), recent = days(now);
  await mkdir(join(directory, recent[0]!), { recursive: true });
  await Promise.all(keys.map(key => writeFile(join(directory, recent[0]!, key), '')));
  for (const day of await readdir(directory)) if (!recent.includes(day)) await rm(join(directory, day), { recursive: true, force: true });
}
