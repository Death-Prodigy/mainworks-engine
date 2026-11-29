import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { existsSync, statfsSync, type Dirent } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rm, rmdir, statfs } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { stopProcessesUnder } from '../session-processes.js';
import { setting } from '../setting.js';

/**
 * The managed worktree root: the one directory on this host under which Mainworks creates every
 * ephemeral checkout — a proof producer's detached worktree of the exact head, and the checkout a
 * reviewer may read surrounding code from. They must sit outside every worktree of the repository
 * (a session that builds inside an assignment worktree would be building someone else's work),
 * and they must sit on durable storage: a temporary directory is a tmpfs on many hosts, so every
 * checkout there is paid for in memory, and its quota is shared with everything else that writes
 * there. The root defaults to the installation's data directory, is named by `run.worktreeRoot`
 * in .graphyard/master.json when the operator wants it on another volume, and is never derived
 * from the system temporary directory.
 */

export const defaultWorktreeRootMinFreeGb = 2;
type Environment = Record<string, string | undefined>;
export interface WorktreeRootSettings { repository: string; run?: { worktreeRoot?: string; worktreeRootMinFreeGb?: number } }

/**
 * Where this installation keeps data that is neither configuration nor a credential. It is never
 * read from XDG_DATA_HOME: an OpenCode session is launched with that variable pointing at its
 * account home, and a root that moved with the caller would not be one root.
 */
export function dataDirectory(environment: Environment = process.env) {
  const configured = setting('DATA_HOME', environment);
  if (configured && !isAbsolute(configured)) throw new Error('GRAPHYARD_DATA_HOME must be an absolute path');
  return resolve(configured || resolve(homedir(), '.local/share/graphyard'));
}
/** Two checkouts of one repository on one host are two installations: each reclaims only its own root. */
export function defaultWorktreeRoot(root: string, repository: string, environment: Environment = process.env) {
  const name = (repository.split('/').at(-1) ?? 'repository').replace(/[^a-zA-Z0-9._-]/g, '-');
  return resolve(dataDirectory(environment), 'worktrees', `${name}-${createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12)}`);
}
export function worktreeRoot(root: string, config: WorktreeRootSettings, environment: Environment = process.env) {
  const configured = config.run?.worktreeRoot;
  if (configured && !isAbsolute(configured)) throw new Error('run.worktreeRoot must be an absolute path');
  return configured ? resolve(configured) : defaultWorktreeRoot(root, config.repository, environment);
}
export const worktreeRootMinFreeBytes = (config: Pick<WorktreeRootSettings, 'run'>) => (config.run?.worktreeRootMinFreeGb ?? defaultWorktreeRootMinFreeGb) * 1e9;

/** Filesystems whose contents live in memory and are gone at the next boot. */
const volatileFilesystems: Record<number, string> = { 0x01021994: 'tmpfs', 0x858458f6: 'ramfs' };
/** `tmpfs` or `ramfs` when `path`'s volume is memory-backed, else null (unreadable included). */
export const volatileFilesystem = (path: string): string | null => {
  try { return volatileFilesystems[Number(statfsSync(path).type)] ?? null; } catch { return null; }
};
interface FilesystemFacts {
  /** The directory that was measured: the path itself, or its nearest existing ancestor. */
  probed: string;
  /** `tmpfs` or `ramfs` when the volume is memory-backed; null on durable storage. */
  volatile: string | null;
  freeBytes: number | null;
}
export type FilesystemProbe = (path: string) => Promise<FilesystemFacts>;
/**
 * What the kernel says about the volume a path is, or will be, created on. A root that does not
 * exist yet is judged by its nearest existing ancestor, so setup can verify it without creating it.
 */
export const probeFilesystem: FilesystemProbe = async path => {
  for (let probed = resolve(path); ; probed = dirname(probed)) {
    try {
      const info = await statfs(probed);
      return { probed, volatile: volatileFilesystems[Number(info.type)] ?? null, freeBytes: Number(info.bavail) * Number(info.bsize) };
    } catch (error: any) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' || dirname(probed) === probed) return { probed, volatile: null, freeBytes: null };
    }
  }
};

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
export interface WorktreeRootVerification { path: string; probed: string; freeBytes: number | null; minFreeBytes: number }
/**
 * The preflight `master init` and every session launch run. A tmpfs is refused outright — the
 * root exists so that checkouts stop being paid for in memory — and so is a volume that cannot
 * hold the configured minimum, because a checkout that fails half-way through an install is the
 * failure this root is here to prevent.
 */
export async function verifyWorktreeRoot(path: string, options: { minFreeBytes: number; probe?: FilesystemProbe }): Promise<WorktreeRootVerification> {
  if (!isAbsolute(path)) throw new Error('The managed worktree root must be an absolute path');
  const facts = await (options.probe ?? probeFilesystem)(path);
  if (facts.volatile) throw new Error(`The managed worktree root ${path} is on a ${facts.volatile} (${facts.probed}): every checkout there is held in memory and lost at the next boot. Set run.worktreeRoot in .graphyard/master.json (or GRAPHYARD_DATA_HOME) to a directory on durable storage, then rerun`);
  if (facts.freeBytes !== null && facts.freeBytes < options.minFreeBytes) throw new Error(`The managed worktree root ${path} has ${gigabytes(facts.freeBytes)} free, below the required ${gigabytes(options.minFreeBytes)}. Free space on that volume, point run.worktreeRoot at a larger one, or lower run.worktreeRootMinFreeGb in .graphyard/master.json`);
  return { path, probed: facts.probed, freeBytes: facts.freeBytes, minFreeBytes: options.minFreeBytes };
}

/*
 * One directory per session, named for what it holds and for the session record that owns it:
 * the detached worktree is `checkout` inside it, and whatever else the session writes — evidence
 * files, an install's cache — sits beside that, so removing the directory removes all of it.
 */
// `approval` is a headless approver's own working directory (GY-391): no checkout is made in it.
// `trial` is the merge writer's detached checkout of a trial merge commit (GY-1524).
export const checkoutKinds = ['proof', 'review', 'approval', 'trial'] as const;
export type CheckoutKind = typeof checkoutKinds[number];
const managedName = /^graphyard-(proof|review|approval|trial)-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{7}-[0-9a-f]{8}$/;
export interface SessionCheckout { directory: string; worktree: string }
export const sessionCheckoutName = (kind: CheckoutKind, key: string, sha: string, id: string) => `graphyard-${kind}-${key.toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${sha.slice(0, 7).toLowerCase()}-${id.replace(/-/g, '').slice(0, 8).toLowerCase()}`;
export function sessionCheckout(base: string, kind: CheckoutKind, key: string, sha: string, id: string): SessionCheckout {
  const directory = resolve(base, sessionCheckoutName(kind, key, sha, id));
  return { directory, worktree: resolve(directory, 'checkout') };
}
/** The only thing ever removed: a session directory, by its managed name, directly inside the root. */
function assertManaged(base: string, directory: string) {
  if (dirname(resolve(directory)) !== resolve(base) || !managedName.test(basename(directory)))
    throw new Error(`Refusing to remove ${directory}: only a Mainworks session checkout directly inside ${base} is ever removed`);
}
export async function allocateSessionCheckout(base: string, kind: CheckoutKind, key: string, sha: string, id: string): Promise<SessionCheckout> {
  const checkout = sessionCheckout(base, kind, key, sha, id);
  assertManaged(base, checkout.directory);
  await mkdir(base, { recursive: true, mode: 0o700 });
  await mkdir(checkout.directory, { mode: 0o700 });
  return checkout;
}

type Run = ChildRun;
const git = (repository: string): Run => (command, args) => defaultChildRun(command, args, { cwd: repository });
/** GY-3343: a path that vanished while a removal worked — another remover is taking the same tree, as the trial image's own tooling takes a compile cache under the trial's temporary directory. */
const vanished = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Give the owner write access to `directory` and every directory below it; a symlink is never
 * followed. A path that vanished while the walk ran is skipped, never an error: the removal the
 * walk serves finishes the tree whatever the other remover took.
 */
export async function writableDirectories(directory: string): Promise<void> {
  const info = await lstat(directory).catch(error => { if (!vanished(error)) throw error; return null; });
  if (info && (info.mode & 0o700) !== 0o700) await chmod(directory, info.mode | 0o700).catch(error => { if (!vanished(error)) throw error; });
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => { if (!vanished(error)) throw error; return [] as Dirent[]; });
  for (const entry of entries) if (entry.isDirectory()) await writableDirectories(join(directory, entry.name));
}

/** GY-3343: removes `path` whole; a refused removal (a read-only tree, as Go's module cache leaves) makes its directories writable and retries, and a path another remover already took counts as removed. */
export async function removeTree(path: string): Promise<void> {
  try { return await rm(path, { recursive: true, force: true }); }
  catch (error) { if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  await writableDirectories(path);
  await rm(path, { recursive: true, force: true });
}

/**
 * Remove one session's checkout: whatever still runs under it, the worktree's registration in the repository, then the whole
 * session directory with its dependency tree and evidence files. Git is asked first so the
 * registration goes with the files; a worktree the session never created, or already removed, is
 * not an error, and the prune afterwards drops whatever registration is left pointing at nothing.
 */
/** Whether `repository` may hold a stale worktree registration needing `git worktree prune`. */
async function needsWorktreePrune(repository: string): Promise<boolean> {
  const gitPath = join(repository, '.git');
  const gitStat = await lstat(gitPath).catch(() => null);
  // Bare repo or linked worktree (.git is a file): let git decide.
  if (!gitStat?.isDirectory()) return true;
  const worktreesDir = join(gitPath, 'worktrees');
  const entries = await readdir(worktreesDir).catch(() => null);
  if (!entries?.length) return false;
  for (const entry of entries) {
    const entryDir = join(worktreesDir, entry);
    const gitdir = (await readFile(join(entryDir, 'gitdir'), 'utf8').catch(() => '')).trim();
    if (!gitdir || !existsSync(resolve(entryDir, gitdir))) return true;
  }
  return false;
}

export async function removeSessionCheckout(repository: string, base: string, directory: string, run?: Run) {
  assertManaged(base, directory);
  await stopProcessesUnder(directory);
  const execute = run ?? git(repository);
  const checkout = resolve(directory, 'checkout');
  const hadCheckout = existsSync(checkout);
  if (hadCheckout) {
    try { await execute('git', ['-C', repository, 'worktree', 'remove', '--force', checkout]); } catch { /* never created, or already gone */ }
  }
  await removeTree(directory);
  if (hadCheckout || await needsWorktreePrune(repository)) {
    try { await execute('git', ['-C', repository, 'worktree', 'prune']); } catch { /* a stale registration is harmless and pruned next time */ }
  }
  // An installation with no session leaves nothing behind, not even its empty root.
  await rmdir(base).catch(() => {});
}

/**
 * Remove every managed directory under `base` that no live session owns and that is older than
 * `graceMs`: what a session that died before settling left, or a settlement whose removal failed.
 * A launch allocates its directory before it records the session, hence the grace.
 */
export async function removeUnownedCheckouts(repository: string, base: string, live: Iterable<string>, options: { now?: number; graceMs: number; run?: Run }) {
  const now = options.now ?? Date.now(), owned = new Set([...live].map(path => resolve(path)));
  const removed: string[] = [], errors: string[] = [];
  for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    const directory = resolve(base, entry.name);
    if (!entry.isDirectory() || !managedName.test(entry.name) || owned.has(directory)) continue;
    const info = await lstat(directory).catch(() => null);
    if (!info || now - info.mtimeMs < options.graceMs) continue;
    try { await removeSessionCheckout(repository, base, directory, options.run); removed.push(directory); }
    catch (error) { errors.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return { removed, errors };
}
