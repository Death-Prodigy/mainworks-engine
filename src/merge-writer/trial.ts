import { trialCpuMonitor, trialOverloadFault, type TrialCpuReading } from './trial-cpu.js';
// Concern: the merge writer's trial merge — the exact merge commit of a head onto main, and its build and affected tests in a credential-free checkout.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { availableParallelism, constants, homedir, hostname, tmpdir } from 'node:os';
import { benchHost, localBenchKey } from '../hosts.js';
import { basename, delimiter, dirname, join, matchesGlob, relative, isAbsolute, resolve } from 'node:path';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { allocateSessionCheckout, defaultWorktreeRootMinFreeGb, removeSessionCheckout, removeTree, verifyWorktreeRoot, volatileFilesystem, type FilesystemProbe } from '../install/worktree-root.js';
import { isolatedTestEnvironment, npmCiEnvironment } from '../cli/test-isolation.js';
import { affectedPackages, affectedPackagesFrom, buildArgv, buildStepFailure, declaredBuildArgvFromText, installArgv, packageManager, packageManagerFrom, pnpm, testArgv, type PackageManager } from '../package-manager.js';
import { pinnedNodePath } from '../node-pin.js';
import { readTempOwner, tempOwnerGone, tempOwnerMarker, writeTempOwner } from '../tmp-reclaim.js';
import { gitleaksIgnorePath, runSecretScan, secretScanArgv, secretScanCacheDirectory, type SecretScanInput, type SecretScanResult } from './secret-scan.js';
import { machineName } from '../model/machine-load.js';
import type { TrialE2eCase } from './e2e-trial.js';
import { underTestRunner } from '../runtime-environment.js';
import type { HostMemoryReading } from '../master/host-memory.js';
import { parseFailedTests } from '../model/base-failure.js';
import { readOnlyTrialBlocker } from '../model/merge-queue.js';
import { trialAssertionBound } from '../model/merge-ledger.js';
import { assertIsolatableHostControlEndpoints, bwrapOnPath, credentialMaskWords, hostFilesystemWords, hostProcessLaunchTargets, processLaunchMaskWords } from '../master/confinement.js';
import { socketConfinementWords } from '../master/socket-confinement.js';
import { configHome } from '../install/secrets.js';
import { mergeGateSchema } from '../model-boundary/delivery-policy.js';
import type { GateCheck } from '../model/delivery-policy.js';
import { containerTrialE2e, trialContainerBoundary, trialContainerDependencies, trialImage } from './trial-container.js';
import { cachedPasses, commitDependencies, dependencyKey, recordPasses, testResultKeys, testResultKeysFromGit, warmDependencies } from './trial-caches.js';
import { shellQuote } from '../shell-quote.js';
import { recordTestSelection, selectionCounts } from './test-selection.js';
import { supportsCheckImages, supportsNetworkedE2e } from '../host-shim.js';
import type { HeldSlot } from '../master/verification-slots.js';
import { HostBusyError, HostDroppedError, isBrowserTestFile, isLoadTestFile, isOverloadedHost, overloadedHostReason, readShardHosts, recordHeatFallback, rereadHotHosts, shardSshSession, type ShardSshSession, runShardsOnHosts, realFreeCores, recordRemoteShardRun, remoteShardSession, shardHosts, hostableTrialCase, trialE2eOnHosts, splitLocalOnlyTests, trialImageHasBrowser, underHeatLimit, underLoadLimit, readyHost, hostNotReadyReason, type HostReading, type PlacedHost } from './remote-shards.js';
import { repositoryTrialImage, trialDockerfile, TrialRepositoryImageError } from './repository-trial-image.js';
import { addressPoolsSpent, checkServiceVariables, dockerEnvironment, previewNetworkCount, startCheckServices, tcpAcceptProbe, type CheckServices } from '../compose-preview.js';
import { diskFloorBytes, gateTrialKey, trialFileTimeoutMs, heatWaitSeconds, TrialHeatError, trialContainerFault, missingImageFault, trialLoad, trialShardLanes, trialStartOwner } from './trial-load.js';
import { nestedSandboxDenied, trialAppArmorFix } from './trial-apparmor.js';
import { maskSecrets } from '../redaction.js';
import { setting } from '../setting.js';
import { loopAuthorEnvironment } from '../check-in-author.js';
import { stateDirectory } from '../install/layout.js';
import { recordTrialTimings, type LastShardTiming } from './trial-timings.js';

/** One git call in the coordinator's object store: the arguments after `git -C <root>`, the child's stdout. */
export type TrialGit = (args: string[], env?: Record<string, string>) => Promise<string>;
export type TrialMergeResult = { mergeSha: string; tree: string } | { conflict: string[] };

/** GY-3872: the merge writer commits as Mainworks; history and branches made before keep 'graphyard-merge-writer', which no gate reads. */
export const trialAuthor = 'mainworks-merge-writer';
export const trialRef = (head: string) => `refs/graphyard/trial/${head}`;
/** A trial's test outcome as the merge record accepts it (src/server/merge-record.ts): at most 100 failed files of at most 300 characters, so a mass failure is still recorded instead of refused. */
export const recordedTests = (tests: { passed: number; failed: string[]; files: number }) => ({ ...tests, failed: tests.failed.slice(0, 100).map(file => file.slice(0, 300)) });
const fullSha = /^[0-9a-f]{40}$/;

// A trial keeps FORCE_COLOR, so the runner's summary may carry ANSI escapes before every line it prints.
export const ansiEscape = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/**
 * The line a trial's log tail puts where it cut a failing group's output (GY-1639): what follows may
 * be the middle of a `failing tests:` summary whose heading was cut, so it reopens summary reading.
 */
const trialCutLine = "… (this group's earlier output was cut)";
/**
 * The runner's last `failing tests:` summary in one group's output (GY-1645): its heading through
 * the last line of its entries (each `test at` line, its `✖` test and the indented error), or null
 * when the output carries none. ANSI escapes are ignored when reading where it starts and ends.
 */
function failingSummary(output: string): string | null {
  const lines = output.split('\n'), plain = lines.map(line => line.replace(ansiEscape, ''));
  // Only the runner's own heading, at column zero: a child run's summary a failing test printed is indented under it.
  const start = plain.findLastIndex(line => /^✖ failing tests:\s*$/.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (!plain[end]!.trim() || /^\s/.test(plain[end]!) || /^(test at |✖ )/.test(plain[end]!))) end++;
  return lines.slice(start, end).join('\n').replace(/\n+$/, '');
}
const exitOf = (error: unknown) => error as { status?: number | null; stdout?: unknown };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const dropOwned = async (directory: string) => { await rm(directory, { recursive: true, force: true }).catch(() => {}); await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); };

/**
 * Whether `ref`'s first-parent history holds `sha`, exactly and unbounded: the first-parent walk
 * from `ref` down to the first ancestor of `sha` (`git rev-list --first-parent REF ^SHA`) ends
 * right above `sha` when, and only when, `sha` is on that chain — then the oldest commit listed
 * has `sha` as its first parent, or nothing is listed because the tip is `sha` itself. A commit
 * merged in as a second parent, or unknown to the checkout, is not held. The executor reconciles
 * open intents with it (AC-5), and `trialMerge` reads a head's own chain with it.
 */
export async function firstParentHolds(git: (args: string[]) => Promise<string>, ref: string, sha: string): Promise<boolean> {
  const wanted = sha.toLowerCase();
  let listed: string[];
  try { listed = (await git(['rev-list', '--first-parent', ref, `^${wanted}`])).split('\n').map(line => line.trim().toLowerCase()).filter(Boolean); }
  catch { return false; }
  if (!listed.length) return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim().toLowerCase() === wanted;
  try { return (await git(['rev-parse', '--verify', '--quiet', `${listed[listed.length - 1]}^1`])).trim().toLowerCase() === wanted; }
  catch { return false; }
}

/** The subject of a head's merge commit: `Merge GY-N: <title>`, or `Merge GY-N` for an item whose title is not at hand. */
export const mergeSubject = (item: { key: string; title?: string | null }) => `Merge ${item.key}${item.title ? `: ${item.title}` : ''}`;

/**
 * The exact commit the trial tests and the push lands for `head` on `baseTip`, made without a
 * worktree. A head whose own first-parent chain already holds the base tip (the worker merged
 * nothing in, or merged origin/BASE in by fast-forward) is that commit itself: main fast-forwards
 * to it, so every commit the base's first-parent history held stays on it, and no merge commit
 * wraps a tree with no new change. Any other head gets the merge commit of head onto baseTip:
 * `git merge-tree --write-tree` computes the merged tree, `git commit-tree` (committed by
 * mainworks-merge-writer and authored by the owner (GY-3850), subject `input.subject`, dated by its parents so a repeat is identical) makes the commit with parents baseTip and head.
 * Either way the only ref written is `refs/graphyard/trial/<head>`. Nothing under `refs/heads/*`,
 * no remote and no checkout is touched. A conflicting merge gives the conflicted paths and writes
 * no commit. Retention: one ref per tried head, overwritten by that head's next trial and never
 * pruned here, so a recorded verdict's mergeSha keeps resolving, and nothing deletes them.
 */
export async function trialMerge(git: TrialGit, input: { head: string; baseTip: string; subject?: string }): Promise<TrialMergeResult> {
  const head = input.head.toLowerCase(), baseTip = input.baseTip.toLowerCase();
  if (!fullSha.test(head) || !fullSha.test(baseTip)) throw new Error('A trial merge names the head and the base tip by their full 40-hex shas');
  if (await firstParentHolds(args => git(args), head, baseTip)) {
    const tree = (await git(['rev-parse', `${head}^{tree}`])).trim().toLowerCase();
    await git(['update-ref', trialRef(head), head]);
    return { mergeSha: head, tree };
  }
  let out: string;
  try { out = String(await git(['merge-tree', '--write-tree', '--name-only', '-z', baseTip, head])); }
  catch (error) {
    // Exit 1 is a conflicted merge: the tree id, then the conflicted paths, then the informational messages.
    if (exitOf(error).status !== 1 || typeof exitOf(error).stdout !== 'string') throw error;
    const [, ...rest] = String(exitOf(error).stdout).split('\0');
    const end = rest.indexOf('');
    return { conflict: [...new Set(rest.slice(0, end < 0 ? rest.length : end))].filter(Boolean) };
  }
  const tree = out.split('\0')[0]!.trim();
  if (!fullSha.test(tree)) throw new Error(`git merge-tree answered no tree for ${head} onto ${baseTip}`);
  const email = `${trialAuthor}@users.noreply.invalid`;
  // GY-3159: the dates are the later committer date of its two parents, not the clock, so merging
  // the same head onto the same tip again (the loop adopting a trial after a restart) makes the same commit.
  const date = `${Math.max(...(await git(['show', '-s', '--format=%ct', baseTip, head])).split(/\s+/).filter(Boolean).map(Number))} +0000`;
  // The environment names the author, so a caller's own GIT_AUTHOR_* never decides it. GY-3850: the
  // author is the owner's 'NAME (Mainworks)'; the committer stays the merge writer, which gates read.
  const mergeSha = (await git(['commit-tree', tree, '-p', baseTip, '-p', head, '-m', input.subject ?? `Merge ${head.slice(0, 12)}`],
    { ...loopAuthorEnvironment(), GIT_COMMITTER_NAME: trialAuthor, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })).trim().toLowerCase();
  await git(['update-ref', trialRef(head), mergeSha]);
  return { mergeSha, tree };
}

/**
 * The variables a trial child never sees by name, besides every GRAPHYARD_* and HERDR_* one and
 * every credential-bearing name (`credentialTrialVariable`): the gh/ssh helpers, and the host's
 * temporary-directory overrides (GY-1549: the loop's systemd unit inherits TMPDIR=/var/tmp from
 * environment.d). runTrial sets its own in their place (`trialTemporaryRoot`).
 */
export const withheldTrialVariables = ['GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR', 'TMP', 'TEMP'] as const;
/**
 * Whether a variable name is credential-bearing and must not reach the trial child (GY-1548): the
 * named helpers above, plus any name carrying a token, secret, password, private key, API key,
 * access key or credential (so AWS_SECRET_ACCESS_KEY, NPM_TOKEN and the like never ride into the
 * child or its diagnostic record when a runner echoes its environment).
 */
export const credentialTrialVariable = (name: string) =>
  (withheldTrialVariables as readonly string[]).includes(name)
  || /(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i.test(name);
/** The trial child's environment: the isolated test one, with every credential and Mainworks control removed and git's global configuration off. */
export function trialEnvironment(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(isolatedTestEnvironment(environment)).filter(([name]) => !/^(GRAPHYARD_|MAINWORKS_|HERDR_|LC_)/.test(name) && name !== 'LANG' && !credentialTrialVariable(name)));
  // Use the running Node installation before host version-manager shims: the trial's empty
  // home intentionally cannot supply the host's mise trust/configuration to those shims.
  // The private image supplies C.UTF-8, not the service manager's host locales.
  // Normalize every inherited category before builds, tests and E2E start.
  return { ...kept, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PATH: [dirname(process.execPath), kept.PATH].filter(Boolean).join(delimiter), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}

/**
 * GY-2997: the trial child's home and caches belong to its allocation. The
 * installed Chromium lives in the read-only image, while its profiles use scratch. Preserve
 * explicit host mise resolution for launcher tooling; candidate commands use the
 * private container's toolchain without mounting the host home.
 */
export function trialHomeVariables(home: string, host: NodeJS.ProcessEnv = process.env, installedBrowsers = existsSync('/etc/graphyard-trial')): Record<string, string> {
  const shared: Record<string, string> = {};
  for (const [kind, base, fallback] of [
    ['CONFIG', 'XDG_CONFIG_HOME', '.config'], ['CACHE', 'XDG_CACHE_HOME', '.cache'],
    ['DATA', 'XDG_DATA_HOME', '.local/share'], ['STATE', 'XDG_STATE_HOME', '.local/state'],
  ] as const) {
    const name = `MISE_${kind}_DIR`;
    const directory = host[base] ?? (host.HOME ? join(host.HOME, fallback) : undefined);
    if (host[name] !== undefined) shared[name] = host[name];
    else if (directory) shared[name] = join(directory, 'mise');
  }
  return { ...shared, npm_config_cache: join(home, '.npm'), PLAYWRIGHT_BROWSERS_PATH: installedBrowsers ? '/opt/graphyard-browsers' : join(home, '.cache', 'ms-playwright'), HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state') };
}
/** GY-3269: the operator's gh config directory (GH_CONFIG_DIR, else XDG_CONFIG_HOME/gh, else ~/.config/gh) — the gh login that, under --push-auth gh, is itself the merge writer's credential, and is no trial's to read even when a deploy key is. */
export const ghConfigDirectory = (environment: NodeJS.ProcessEnv = process.env) =>
  environment.GH_CONFIG_DIR || join(environment.XDG_CONFIG_HOME || join(environment.HOME ?? homedir(), '.config'), 'gh');
/** GY-2997: what a trial child must not read by its absolute path: the operator config home (coordinator credentials, the deploy key's default place), the operator's gh config directory (the gh login), the deploy key wherever it is configured, and the loop's runtime directory (its session bus and sockets). */
export const trialHiddenPaths = (credentialFile: string | undefined, environment: NodeJS.ProcessEnv = process.env, uid = process.getuid?.()): string[] =>
  [...new Set([configHome(setting('CONFIG_HOME', environment)), ghConfigDirectory(environment), credentialFile, environment.XDG_RUNTIME_DIR, uid === undefined ? undefined : `/run/user/${uid}`].filter((path): path is string => !!path && isAbsolute(path)))];
/**
 * The bubblewrap words every trial child runs under: a read-only host, private devices and
 * scratch, host launch sockets hidden, credential masks, then only the trial's allocated
 * directories bound writable. The child sees only
 * its own processes and dies with the runner, so a killed trial leaves nothing behind.
 */
export function trialConfinement(hidden: readonly string[], reexposed: readonly (string | null)[], bwrap = bwrapOnPath() ?? 'bwrap', readable: readonly string[] = [], environment: NodeJS.ProcessEnv = process.env): string[] {
  const masks = credentialMaskWords({ configHome: '', extraPaths: hidden, own: [], cli: [] }, []);
  const binds = [...new Set(reexposed.filter((path): path is string => !!path && existsSync(path)).map(path => realpathSync(path)))];
  // Its own PID namespace and a fresh /proc, so no host process's /proc/<pid>/root leads back past the masks.
  const scratch = binds.at(-1);
  if (!scratch) throw new Error('A trial sandbox requires an allocated writable directory');
  // Keep the short allocated temporary path in the child: nested trials and cleanup
  // must refer to their own allocation, including through the namespace aliases.
  return [bwrap, '--die-with-parent', ...hostFilesystemWords(scratch, environment, binds),
    ...masks, ...readable.filter(existsSync).map(path => realpathSync(path)).flatMap(path => ['--ro-bind', path, path]),
    ...binds.flatMap(path => ['--bind', path, path]),
    ...processLaunchMaskWords({ ...hostProcessLaunchTargets(undefined, environment), secretsBus: null }, []), '--',
    ...socketConfinementWords(binds)];
}

export const trialLookupEntries = ['node_modules', '.git', 'package.json'] as const;
export const durableTemporaryRoot = (home = homedir()) => join(home, '.gy', 'tmp');
export const trialTemporaryRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', own, durableTemporaryRoot(home)])];
export function lookupPoisoned(directory: string, exists: (path: string) => boolean = existsSync): boolean {
  for (let at = directory; ; at = dirname(at)) {
    if (trialLookupEntries.some(entry => exists(join(at, entry)))) return true;
    if (dirname(at) === at) return false;
  }
}
export const trialTemporaryRoot = (sessionDirectory: string, roots: readonly string[] = trialTemporaryRoots(), exists: (path: string) => boolean = existsSync,
  volatile: (path: string) => string | null = volatileFilesystem) =>
  roots.find(root => exists(root) && !volatile(root) && !lookupPoisoned(root, exists)) ?? sessionDirectory;
export function trialTemporaryRootReport(root: string, { roots = trialTemporaryRoots(), exists = existsSync, volatile = volatileFilesystem,
  size = path => { try { const info = statfsSync(path); return Number(info.blocks) * Number(info.bsize); } catch { return null; } } }: {
  roots?: readonly string[]; exists?: (path: string) => boolean; volatile?: (path: string) => string | null; size?: (path: string) => number | null } = {}) {
  const floor = diskFloorBytes({ run: (() => { try { return JSON.parse(readFileSync(join(stateDirectory(root), 'master.json'), 'utf8')).run ?? {}; } catch { return {}; } })() });
  const chosen = trialTemporaryRoot('the trial session directory', roots, exists, volatile);
  const skipped = roots.filter(path => exists(path) && volatile(path)).map(path => `${path} is a ${volatile(path)}, so trials do not use it`);
  const bytes = exists(chosen) ? size(chosen) : null;
  const fits = bytes === null || bytes >= floor;
  return { path: chosen, skipped, status: fits ? 'pass' as const : 'fail' as const,
    ...(fits ? {} : { fix: `${chosen} holds ${(bytes! / 1e9).toFixed(1)} GB in all, under the ${(floor / 1e9).toFixed(1)} GB disk floor, so trials there would wait forever: move ${durableTemporaryRoot()} to a larger durable volume, or lower run.diskFloorGb in .graphyard/master.json` }) };
}
export const trialCheckoutRoots = (home = homedir()): string[] => [join(home, '.gy', 'trials')];
export const trialExcludedRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', '/var/tmp', own, durableTemporaryRoot(home)])];
const within = (path: string, root: string) => { const to = relative(root, path); return to === '' || !to.startsWith('..') && !isAbsolute(to); };
export async function trialCheckoutRoot(roots: readonly string[], minFreeBytes: number, probe?: FilesystemProbe, excluded: readonly string[] = trialExcludedRoots(),
  reclaim: (root: string) => Promise<string[]> = reclaimTrialCheckouts): Promise<string | null> {
  for (const root of roots) {
    if (excluded.some(temporary => within(root, temporary))) continue;
    try {
      const taking = reclaim(root);
      const choose = async (): Promise<string | null> => {
        await verifyWorktreeRoot(root, { minFreeBytes, ...(probe ? { probe } : {}) });
        await mkdir(root, { recursive: true });
        return lookupPoisoned(root) ? null : root;
      };
      const first = await choose().catch(() => null);
      if (first) return first;
      await taking.catch(() => []);
      const retried = await choose().catch(() => null);
      if (retried) return retried;
    } catch { /* the next root */ }
  }
  return null;
}
const abandonedTrialCheckouts = new Set<string>();
export async function reclaimTrialCheckouts(root: string, prefixes: readonly string[] = [trialCheckoutPrefix]): Promise<string[]> {
  const removed: string[] = [];
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (!prefixes.some(prefix => name.startsWith(prefix)) || name.endsWith('.owner')) continue;
    const directory = join(root, name), owner = await readTempOwner(directory).catch(() => null);
    if (!owner || !(abandonedTrialCheckouts.has(directory) || tempOwnerGone(owner))) continue;
    try { await removeTree(directory); await rm(tempOwnerMarker(directory), { force: true }); abandonedTrialCheckouts.delete(directory); removed.push(directory); } catch { /* the next */ }
  }
  return removed;
}
export async function clearTrialCheckout(directory: string, remove: (path: string) => Promise<void> = removeTree): Promise<void> {
  try { await remove(directory); } catch (error) { abandonedTrialCheckouts.add(directory); throw error; }
  await rm(tempOwnerMarker(directory), { force: true }).catch(() => {});
}
export const trialTemporaryPrefix = 'gy-t';
export const trialCheckoutPrefix = 'gy-c';
/** GY-3589/GY-3640: commit-keyed kept built tree under the trial worktree root, reused across passes. */
const keptBaseBuildPrefix = 'mainworks-base-build-';
const keptBuildPlacePrefix = 'gy-b';
export const keptBuildLimit = 4;
export const keptBaseBuild = (base: string, sha: string) => join(base, `${keptBaseBuildPrefix}${sha.toLowerCase()}`);
export const keptBaseBuildMarker = (directory: string) => `${directory}.built`;
export const keptBaseBuildSha = (name: string): string | null =>
  new RegExp(`^${keptBaseBuildPrefix}([0-9a-f]{40})(?:\\.built|(?:\\.lock|\\.use-[0-9a-f-]+)(?:\\.owner)?)?$`).exec(name)?.[1] ?? null;
const ownerLive = async (directory: string) => { const owner = await readTempOwner(directory).catch(() => null); return !owner || !tempOwnerGone(owner); };
const lockLive = async (entry: string) => existsSync(`${entry}.lock`) && await ownerLive(`${entry}.lock`);
const claimKeptUse = async (entry: string) => {
  const use = `${entry}.use-${randomUUID()}`;
  try { await mkdir(use, { recursive: true }); await writeTempOwner(use); } catch (error) { await dropOwned(use); throw error; }
  return { use, release: () => dropOwned(use) };
};
const takeKeptLock = async (entry: string): Promise<string | null> => {
  const lock = `${entry}.lock`;
  try { await mkdir(lock); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await ownerLive(lock)) return null;
    await dropOwned(lock);
    try { await mkdir(lock); } catch { return null; }
  }
  await writeTempOwner(lock).catch(() => {});
  return lock;
};
async function keptBuildUses(entry: string, own: string | null = null): Promise<string[]> {
  const live: string[] = [];
  for (const name of await readdir(dirname(entry)).catch(() => [] as string[])) {
    const use = join(dirname(entry), name);
    if (!name.startsWith(`${basename(entry)}.use-`) || name.endsWith('.owner') || use === own) continue;
    if (await ownerLive(use)) live.push(use);
    else await dropOwned(use);
  }
  return live;
}
/** GY-3679: hold commit `sha`'s kept built tree for a preview, or null if not built and idle. */
export async function useKeptBaseBuild(base: string, sha: string): Promise<{ tree: string; release(): Promise<void> } | null> {
  const entry = keptBaseBuild(base, sha);
  if (!existsSync(keptBaseBuildMarker(entry))) return null;
  const held = await claimKeptUse(entry);
  if (!existsSync(keptBaseBuildMarker(entry)) || await lockLive(entry)) { await held.release(); return null; }
  return { tree: await realpath(entry), release: held.release };
}
async function acquireKeptBaseBuild(options: {
  base: string; sha: string; entry: string; needsExclusive: boolean; deadline: number; now: () => number; signal?: AbortSignal;
  nearRoot: () => Promise<string | null>; gitAt: (cwd: string, args: string[], signal?: AbortSignal) => Promise<string>; gitRoot: (args: string[], signal?: AbortSignal) => Promise<string>;
  onTimeout: (detail: string) => Error;
}): Promise<{ tree: string; reused: boolean; releaseLock(): Promise<void>; releaseUse(): Promise<void> } | null> {
  const { base, sha, entry, needsExclusive, deadline, now, signal, nearRoot, gitAt, gitRoot, onTimeout } = options;
  const takeBack = async (target: string) => {
    await rm(keptBaseBuildMarker(target), { force: true }).catch(() => {});
    const tree = await readlink(target).catch(() => target);
    try { await gitRoot(['worktree', 'remove', '--force', tree]); } catch { /* not registered or gone */ }
    await removeTree(tree === target ? tree : dirname(tree)).catch(() => {});
    await rm(target, { recursive: true, force: true }).catch(() => {});
  };
  const shas = new Set((await readdir(base).catch(() => [] as string[])).flatMap(name => { const found = keptBaseBuildSha(name); return found && found !== sha ? [found] : []; }));
  const idle: { entry: string; usedAt: number }[] = [];
  for (const other of shas) {
    const target = keptBaseBuild(base, other);
    if (await lockLive(target) || (await keptBuildUses(target)).length) continue;
    idle.push({ entry: target, usedAt: await stat(keptBaseBuildMarker(target)).then(found => found.mtimeMs, () => 0) });
  }
  for (const { entry: target } of [...idle.filter(tree => tree.usedAt).sort((a, b) => b.usedAt - a.usedAt).slice(keptBuildLimit), ...idle.filter(tree => !tree.usedAt)]) {
    await takeBack(target);
    await dropOwned(`${target}.lock`);
  }
  let lock: string | null = null, heldUse: { use: string; release: () => Promise<void> } | null = null, reused = false;
  const releaseLock = async () => { if (lock) await dropOwned(lock); lock = null; };
  const releaseUse = async () => { if (heldUse) await heldUse.release(); heldUse = null; };
  const ready = async () => {
    if (!existsSync(keptBaseBuildMarker(entry)) || (lock === null && await lockLive(entry))) return false;
    try { return (await gitAt(entry, ['rev-parse', 'HEAD'])).trim().toLowerCase() === sha && (await gitAt(entry, ['status', '--porcelain'])).trim() === ''; }
    catch { return false; }
  };
  try {
    for (;;) {
      if (!needsExclusive && existsSync(keptBaseBuildMarker(entry)) && !await lockLive(entry)) {
        heldUse = await claimKeptUse(entry);
        if (await ready()) { reused = true; break; }
        await releaseUse();
      }
      if ((lock = await takeKeptLock(entry))) {
        if (!needsExclusive && await ready()) { heldUse = await claimKeptUse(entry); await releaseLock(); reused = true; break; }
        if ((await keptBuildUses(entry)).length) { await releaseLock(); return null; }
        heldUse = await claimKeptUse(entry);
        if (await ready()) { if (!needsExclusive) await releaseLock(); reused = true; break; }
        await takeBack(entry);
        const near = await nearRoot();
        if (near) await symlink(join(await mkdtemp(join(near, keptBuildPlacePrefix)), 'checkout'), entry);
        await gitRoot(['worktree', 'add', '--detach', near ? await readlink(entry) : entry, sha], signal);
        break;
      }
      if (now() >= deadline) throw onTimeout(`waited for another pass to build ${sha.slice(0, 12)}`);
      signal?.throwIfAborted();
      await new Promise(next => setTimeout(next, 500));
    }
    const tree = await realpath(entry);
    if (reused) { const at = new Date(); await utimes(keptBaseBuildMarker(entry), at, at).catch(() => {}); }
    return { tree, reused, releaseLock, releaseUse };
  } catch (error) { await releaseLock(); await releaseUse(); throw error; }
}
export const trialTemporaryMode = 0o1700;
export const trialTemporaryVariables = (directory: string) => ({ TMPDIR: directory, TMP: directory, TEMP: directory, TURBO_CACHE_DIR: join(directory, 'turbo') });

export interface TrialRun {
  build: 'pass' | 'fail'; tests: { passed: number; failed: string[]; files: number }; durationMs: number; logTail: string; runnerExit?: number | null; groups?: TrialGroup[];
  slowest?: { file: string; durationMs: number };
  phases?: TrialPhaseDurations;
  retried?: TrialNoVerdict[];
  failingCase?: string;
  timedOut?: boolean;
  e2e?: TrialE2eCase[];
  checks?: Record<string, 'pass' | 'fail'>;
  testCache?: { cached: number; ran: number };
}
export const trialPhases = ['install', 'build', 'selection', 'tests'] as const;
export type TrialPhase = typeof trialPhases[number];
export type TrialPhaseDurations = Record<TrialPhase, number>;
export type TrialNoVerdictOutcome = 'timeout' | 'cancelled' | 'host-failure';
export interface TrialNoVerdict { outcome: TrialNoVerdictOutcome; phase: TrialPhase; reason: string; phases: TrialPhaseDurations }
const trialCancelSignals: readonly string[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
export class TrialCancelledError extends Error {
  constructor(readonly reason: string) { super(`The trial was cancelled: ${reason}`); this.name = 'TrialCancelledError'; }
}
const trialRetries = 1;
interface TrialGroup { files: string[]; status: number | null; signal: string | null; failed: string[] }
export const trialTestGroupSize = 40;
export function groupTestFiles(files: readonly string[], size = trialTestGroupSize): string[][] {
  const bound = Math.max(1, Math.floor(size)), groups: string[][] = [];
  for (let at = 0; at < files.length; at += bound) groups.push(files.slice(at, at + bound));
  return groups;
}
export { trialShardLanes };
export function trialShardBreadth(cores: number, shards: number, affordableFiles: number | null = null): { lanes: number; breadth: number } {
  let lanes = Math.max(1, Math.min(trialShardLanes(cores), shards));
  let breadth = Math.max(1, Math.floor(cores / lanes));
  if (affordableFiles !== null && Number.isFinite(affordableFiles)) {
    const files = Math.max(1, Math.floor(affordableFiles));
    lanes = Math.min(lanes, files);
    breadth = Math.max(1, Math.min(breadth, Math.floor(files / lanes)));
  }
  return { lanes, breadth };
}
export async function trialAffordableFiles(read?: () => Promise<HostMemoryReading | null>): Promise<number | null> {
  const resources = await import('../master/host-memory.js'), { bytesPerSuiteFile } = await import('../master/verification-slots.js');
  const reading = await (read ?? resources.readHostMemory)();
  if (!reading) return null;
  return Math.floor((reading.availableBytes - resources.hostMemoryFloor(reading.totalBytes) - resources.memoryRecoveryMarginBytes) / bytesPerSuiteFile);
}
export async function declareTrialFiles(directory: string | undefined, key: string, files: number): Promise<() => Promise<void>> {
  if (!(files >= 1) || !directory || !existsSync(directory)) return async () => {};
  try {
    const { acquireVerificationSlot, declarationSlot } = await import('../master/verification-slots.js');
    const held = await acquireVerificationSlot({ directory, slots: 1000, firstSlot: declarationSlot, label: `merge trial ${key}`, files: Math.floor(files) });
    return async () => held.release();
  } catch { /* budget sharing only */ }
  return async () => {};
}
export function shardTestFiles(files: readonly string[], lanes: number, durations: Readonly<Record<string, number>> = {}, size = trialTestGroupSize): string[][] {
  const unique = [...new Set(files)], bound = Math.max(1, Math.floor(size));
  if (!unique.length) return [];
  const count = Math.min(unique.length, Math.max(Math.max(1, Math.floor(lanes)), Math.ceil(unique.length / bound)));
  const known = Object.values(durations).filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)]! : 1000, weight = (file: string) => Number.isFinite(durations[file]) ? durations[file]! : fallback;
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], durationMs: 0 }));
  for (const file of unique.sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const lightest = shards.filter(shard => shard.files.length < bound).reduce((best, shard) => shard.durationMs < best.durationMs ? shard : best);
    lightest.files.push(file); lightest.durationMs += weight(file);
  }
  return shards.map(shard => shard.files).filter(shard => shard.length);
}
export const refreshedDurationsPath = (root: string, path: string) => join(stateDirectory(root), basename(path));
const durationsIn = (text: string): Record<string, number> => { try { const files = (JSON.parse(text) as { files?: unknown } | null)?.files; return files && typeof files === 'object' ? files as Record<string, number> : {}; } catch { return {}; } };
function durationRecords(records: string): { file: string; durationMs: number }[] {
  const entries: { file: string; durationMs: number }[] = [];
  for (const line of records.split('\n')) {
    try { const record = JSON.parse(line) as { file?: unknown; durationMs?: unknown }; if (typeof record.file === 'string' && typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)) entries.push({ file: record.file, durationMs: record.durationMs }); } catch { /* not a record */ }
  }
  return entries;
}
const checkoutDurations = async (worktree: string | null, root: string, path?: string, options?: { baseTip?: string; mergeSha?: string; selectorApproved?: boolean; run?: ChildRun }): Promise<Record<string, number>> => {
  if (!path) return {};
  const gitRev = options?.baseTip && !options.selectorApproved ? options.baseTip : !worktree ? options?.mergeSha : undefined;
  const baselinePromise = gitRev && options?.run
    ? Promise.resolve(options.run('git', ['-C', root, 'show', `${gitRev}:${path}`])).then(text => durationsIn(String(text)), () => ({}))
    : worktree ? readFile(join(worktree, path), 'utf8').then(durationsIn, () => ({})) : Promise.resolve({});
  const refreshedPromise = readFile(refreshedDurationsPath(root, path), 'utf8').then(durationsIn, () => ({}));
  return Object.assign({}, ...await Promise.all([baselinePromise, refreshedPromise]));
};
async function refreshDurations(root: string, path: string, records: string, ran: readonly string[]): Promise<void> {
  const file = refreshedDurationsPath(root, path), files = durationsIn(await readFile(file, 'utf8').catch(() => ''));
  for (const record of durationRecords(records)) if (ran.includes(record.file)) files[record.file] = record.durationMs;
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, `${JSON.stringify({ files }, null, 2)}\n`);
  await rename(temporary, file);
}
export function slowestFile(records: string): { file: string; durationMs: number } | null {
  let slowest: { file: string; durationMs: number } | null = null;
  for (const record of durationRecords(records)) {
    if (record.durationMs > (slowest?.durationMs ?? -1)) slowest = { file: record.file.slice(0, 300), durationMs: Math.round(record.durationMs) };
  }
  return slowest;
}
interface TrialCounts { passed: number; failed: number; files: number; slowest?: { file: string; durationMs: number } }
export interface TrialStepReport { output?: string; tests?: TrialCounts }
export const runnerDiagnosticTailLength = 1200;
export class TrialTimeoutError extends Error {
  constructor(readonly phase: 'install' | 'build' | 'selection' | 'tests', readonly durationMs: number, readonly logTail: string) {
    super(`The trial timed out during its ${phase} after ${Math.round(durationMs / 1000)}s`); this.name = 'TrialTimeoutError';
  }
}
export class TrialRunnerError extends Error {
  constructor(readonly phase: 'install' | 'build' | 'selection' | 'tests', readonly status: number | null, readonly signal: string | null, readonly files: string[], readonly finished: number, readonly outputTail: string, readonly mergeSha: string, readonly durationMs: number) {
    super(`The trial's ${phase} runner exited (${signal ? `signal ${signal}` : `status ${status ?? 'unknown'}`}) naming no failing test${files.length ? `; ${finished} of its ${files.length} file(s) finished` : ''}`); this.name = 'TrialRunnerError';
  }
}
export class TrialReadOnlyError extends Error {
  constructor(phase: string, readonly path: string) {
    super(`${readOnlyTrialBlocker}: the trial's ${phase} could not write ${path}. This is a host or checkout-layout fault, not the head's: make it writable, then unblock the item`); this.name = 'TrialReadOnlyError';
  }
}
export const trialHostFaultPrefix = 'Trial-host fault';
export class TrialHostFaultError extends Error {
  constructor(readonly phase: string, readonly host: string | null, reading?: string) {
    super(host ? `${trialHostFaultPrefix}: the trial's ${phase} step could not fetch from ${host}, rerun included; this is the trial host's network, not the head's`
      : `${trialHostFaultPrefix}: the trial's ${phase} step could not start its container: ${reading}; this is the trial host's load, not the head's`); this.name = 'TrialHostFaultError';
  }
}
const trialSandboxFaultLead = `${trialHostFaultPrefix}: a nested sandbox could not start in the trial container`;
export class TrialSandboxFaultError extends Error {
  constructor(readonly phase: string, readonly line: string) {
    super(`${trialSandboxFaultLead} during the ${phase} step (${line}); this is the trial host's AppArmor, not the head's: ${trialAppArmorFix}`); this.name = 'TrialSandboxFaultError';
  }
}
export const trialSandboxFault = (error: unknown) => error instanceof Error && error.message.startsWith(trialSandboxFaultLead);
export const trialHostFaultHost = (error: unknown): string | null =>
  new RegExp(`^${trialHostFaultPrefix}: .* could not fetch from (\\S+), rerun included`).exec(error instanceof Error ? error.message : '')?.[1] ?? null;
export class TrialNetworkPoolError extends Error {
  constructor(readonly networks: number | null) {
    super(`${trialHostFaultPrefix}: Docker could not create the trial's network (${addressPoolsSpent}); ${networks ?? 'an unknown number of'} Mainworks preview networks are on the trial host`); this.name = 'TrialNetworkPoolError';
  }
}
export const trialNetworkPoolFault = (error: unknown): string | null =>
  new RegExp(`^${trialHostFaultPrefix}: Docker could not create the trial's network .*; (.+) Mainworks preview networks`).exec(error instanceof Error ? error.message : '')?.[1] ?? null;
const networkPoolFault = async (error: unknown, env: Record<string, string>) => (error instanceof Error ? error.message : String(error)).includes(addressPoolsSpent)
  ? new TrialNetworkPoolError((error as { previewNetworks?: number | null }).previewNetworks ?? await previewNetworkCount(dockerEnvironment(env, { DOCKER_HOST: 'unix:///var/run/docker.sock' }))) : null;
const localHost = /^(?:localhost|127\.[\d.]+|0\.0\.0\.0|::1|\[::1\])$/i;
export function networkFaultHost(out: string): string | null {
  const flat = out.replace(ansiEscape, '');
  const marker = /\b(?:ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED)\b|Failed to fetch|An error occurred in `next\/font`\.[^]{0,120}?\bTypeError:/.exec(flat);
  if (!marker) return null;
  const named = /\b(?:ENOTFOUND|EAI_AGAIN)\s+([\w.-]+)|\b(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET)\s+([\w.-]+|\[[\da-f:]+\]):\d+/i.exec(flat);
  const nearest = [...flat.matchAll(/https?:\/\/([\w.-]+)/g)].sort((a, b) => Math.abs(a.index! - marker.index) - Math.abs(b.index! - marker.index))[0]?.[1];
  const host = named?.[1] ?? named?.[2] ?? (/Google Fonts|next\/font/.test(flat) ? 'fonts.googleapis.com' : nearest);
  return host && !localHost.test(host) ? host : null;
}
export function readOnlyPath(out: string): string | null {
  const flat = out.replace(ansiEscape, '').replace(/\n[ \t]*[|`]?(?:->)?[ \t]*/g, '');
  const at = flat.search(/read-only file system/i);
  if (at < 0) return null;
  const from = Math.max(0, at - 600), phraseFrom = at - from, phraseTo = phraseFrom + 'read-only file system'.length;
  return [...flat.slice(from, at + 300).matchAll(/[`'"](\/[^`'"\s]+)[`'"]/g)]
    .map(match => ({ path: match[1]!, distance: match.index! + match[0].length <= phraseFrom ? phraseFrom - (match.index! + match[0].length) : match.index! - phraseTo }))
    .sort((a, b) => a.distance - b.distance)[0]?.path ?? null;
}
export class TrialCleanupError extends Error {
  constructor(readonly directory: string, readonly verdict: TrialRun | null, readonly cause: unknown, outcome: string) {
    super(`The trial checkout ${directory} was not removed (${cause instanceof Error ? cause.message : String(cause)}); ${outcome}`); this.name = 'TrialCleanupError';
  }
}
export class TrialEnvironmentError extends Error {
  constructor(readonly root: string) {
    super(`The trial's temporary root ${root} gained a node_modules, .git or package.json in or above it during the trial, so the trial's answer is no verdict`); this.name = 'TrialEnvironmentError';
  }
}
export const noTestCheckConfigured = 'no test check configured';
export type TrialCheckDeclaration = Pick<GateCheck, 'check' | 'command' | 'paths' | 'selection' | 'services'>;
export type RepositoryTrialCheck = { check: string; argv: string[]; paths?: string[]; selection?: GateCheck['selection']; services?: GateCheck['services'] };
const touchesPaths = (files: readonly string[], paths: readonly string[]) =>
  files.some(file => paths.some(path => file === path || (path.endsWith('/') && file.startsWith(path))));
const checkCommandArgv = (command: string): string[] | null => {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  return parts.length ? parts : null;
};
export function declaredPreMerge(text: string): { preMerge: TrialCheckDeclaration[] | null } | { refusal: string } {
  let config: { delivery?: { mergeGate?: { preMerge?: unknown } } };
  try { config = JSON.parse(text); } catch (error) { return { refusal: `graphyard.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }; }
  const declared = config?.delivery?.mergeGate?.preMerge;
  if (declared === undefined || declared === null) return { preMerge: null };
  const parsed = mergeGateSchema.shape.preMerge.safeParse(declared);
  if (!parsed.success) return { refusal: `graphyard.json delivery.mergeGate.preMerge is invalid: ${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}` };
  for (const entry of parsed.data) {
    if (!entry.selection) continue;
    if (!checkCommandArgv(entry.selection.command)) return { refusal: `graphyard.json check ${entry.check} declares an empty selection command` };
    try { new RegExp(entry.selection.pattern); } catch { return { refusal: `graphyard.json check ${entry.check} declares selection pattern ${JSON.stringify(entry.selection.pattern)}, which is no regular expression` }; }
  }
  return { preMerge: parsed.data };
}
export function repositoryTrialChecks(input: { preMerge?: readonly TrialCheckDeclaration[] | null; scripts?: Record<string, unknown> | null; manager?: { test: string[]; run: string[] } }): RepositoryTrialCheck[] {
  const fromPolicy = (input.preMerge ?? [])
    .filter(entry => entry.command && !/^(?:build|compile)$/i.test(entry.check))
    .flatMap(entry => {
      const argv = checkCommandArgv(entry.command!);
      return argv ? [{ check: entry.check, argv, ...(entry.paths ? { paths: entry.paths } : {}), ...(entry.selection ? { selection: entry.selection } : {}), ...(entry.services ? { services: entry.services } : {}) }] : [];
    });
  if (fromPolicy.length) return fromPolicy;
  const scripts = input.scripts ?? {}, fallback: RepositoryTrialCheck[] = [];
  const { test, run } = input.manager ?? { test: ['npm', 'test'], run: ['npm', 'run'] };
  if (typeof scripts.test === 'string') fallback.push({ check: 'test', argv: test });
  if (typeof scripts.typecheck === 'string') fallback.push({ check: 'typecheck', argv: [...run, 'typecheck'] });
  if (typeof scripts['test:browser'] === 'string') fallback.push({ check: 'test:browser', argv: [...run, 'test:browser'] });
  return fallback;
}
export function trialTestGateStatus(root: string): { configured: true; via: 'checks'; checks: string[] } | { configured: false; detail: typeof noTestCheckConfigured } {
  let preMerge: TrialCheckDeclaration[] | null = null, scripts: Record<string, unknown> | null = null;
  try { preMerge = (JSON.parse(readFileSync(join(root, 'graphyard.json'), 'utf8')) as { delivery?: { mergeGate?: { preMerge?: TrialCheckDeclaration[] } } }).delivery?.mergeGate?.preMerge ?? null; } catch { /* absent */ }
  try { scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? null; } catch { /* absent */ }
  const checks = repositoryTrialChecks({ preMerge, scripts });
  return checks.length ? { configured: true, via: 'checks', checks: checks.map(entry => entry.check) } : { configured: false, detail: noTestCheckConfigured };
}
export interface TrialRunMetrics {
  shardsPerHost: Record<string, number>;
  hostTemperatures: Record<string, number | null>;
  fileDurations: { file: string; durationMs: number }[];
}
export interface RunTrialInput {
  ensureTrialImage?: () => Promise<void>;
  root: string;
  base: string;
  mergeSha: string;
  baseTip?: string;
  changedFiles: readonly string[];
  timeoutMs: number;
  selectorApproved?: boolean;
  caches?: boolean;
  key?: string;
  rerun?: boolean;
  boundOnly?: boolean | 'tests';
  run?: ChildRun;
  files?: readonly string[];
  selections?: Map<string, { selected: string[]; cached: Set<string> }>;
  selectFiles?: (files: string[], timeoutMs: number) => Promise<string[]>;
  environment?: NodeJS.ProcessEnv;
  now?: () => number;
  runDirectory?: string;
  remove?: typeof removeSessionCheckout;
  groupSize?: number;
  cores?: number;
  cpu?: () => TrialCpuReading | null;
  memory?: () => Promise<HostMemoryReading | null>;
  retries?: number;
  onAttempt?: (attempt: number) => void;
  onStep?: (step: string, report?: TrialStepReport) => void;
  onTiming?: (step: string, durationMs: number) => void;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
  temporaryRoots?: readonly string[];
  checkoutRoots?: readonly string[];
  minFreeBytes?: number;
  probe?: FilesystemProbe;
  secretScan?: ((input: SecretScanInput) => Promise<SecretScanResult>) | false;
  e2eProofs?: readonly string[];
  checkProofs?: readonly string[];
  e2eFrom?: string;
  candidateProofFiles?: readonly string[];
  e2eOrigins?: Record<string, string>;
  countProofs?: (checkout: { root: string; rev?: string; scratch: string; runner: (command: string, args: string[]) => Promise<unknown>; readReport?: (report: string) => Promise<string | null>; git: ChildRun }) => Promise<void>;
  hidden?: readonly string[];
  services?: typeof startCheckServices;
  reporter?: { args: readonly string[]; output: (out: string) => void };
  only?: string;
  remote?: { hosts: readonly string[]; read?: (hosts: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; transport?: ShardSshSession; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; silenceMs?: number; silencePollMs?: number; hostsFile?: string };
  trialHost?: string;
  slotsDirectory?: string;
  onHostCheck?: (entry: { check: string; host: string; fallback?: string }) => void;
  localSlot?: string;
  onMetrics?: (metrics: TrialRunMetrics) => void;
}
const tailLength = 4000;
/**
 * The log tail of a trial whose test groups named failing files and whose whole log outgrew the
 * tail (GY-1639): each failing group's own output, its command line and the end of what it printed
 * (the runner's `failing tests:` summary and the exit) after `trialCutLine`, sharing `tailLength` evenly. The whole
 * log's last characters are the last group's, and in a full selection that group passed, so they
 * named no failing cause. A group whose output carries a summary keeps that summary and its exit
 * line, not whatever it printed after (GY-1645), and a summary cut to its share starts at a whole
 * entry, its `test at` line, so the first test it names keeps its file whatever the command's length.
 */
export function failureTail(outputs: readonly string[], length = tailLength): string {
  const share = Math.floor((length - (outputs.length - 1)) / Math.max(1, outputs.length)), cut = `${trialCutLine}\n`;
  return outputs.map(output => {
    if (output.length <= share) return output;
    const line = output.slice(0, output.indexOf('\n') + 1), command = line.length < share / 2 ? line : '';
    const summary = failingSummary(output), exit = /\n(\[exit [^\n]*\])\s*$/.exec(output)?.[1];
    const end = exit ? `\n${exit}` : '', room = Math.max(0, share - command.length - cut.length - end.length);
    if (summary && summary.length <= room) return `${command}${cut}${summary}${end}`;
    // Keep each test's name and first assertion/child error, before its long stack.
    // Taking the end of the summary loses exactly the asset-startup diagnosis we need.
    if (summary) {
      const entries = summary.replace(ansiEscape, '').split(/(?=^test at )/m).filter(entry => /^test at /m.test(entry));
      const perEntry = Math.floor((room - Math.max(0, entries.length - 1)) / Math.max(1, entries.length));
      return `${command}${cut}${entries.map(entry => {
        // node's spec reporter prints ChildProcessError's entire invocation before its
        // stderr, then repeats the arguments in inspected properties after the stack.
        // Read the stderr property independently so inline scripts cannot consume the share.
        const childAt = entry.search(/\n  (?:ChildProcessError|Error \[ChildProcessError\]):/);
        const stderr = /^    stderr: (?!'',?$)([\s\S]*?)(?=^    \w+:|^  }\s*$)/m.exec(entry)?.[1];
        const useful = childAt >= 0 && stderr
          ? `${entry.slice(0, childAt)}\n  ChildProcessError stderr: ${stderr.trim()}`
          : entry;
        return useful.slice(0, Math.max(0, perEntry)).trimEnd();
      }).join('\n')}${end}`;
    }
    // GY-3305: a Playwright run keeps each failing test's heading, its error's first line and the
    // run's counts — never the end of its output, which the web server's teardown noise owns. Whole
    // entries in failure order, the earliest cut only when it alone outgrows the share.
    const browser = playwrightFailures(output);
    if (browser.length) {
      const counts = output.split('\n').map(line => line.replace(ansiEscape, '')).findLast(line => playwrightCounts.test(line))?.trim() ?? '';
      const entries = browser.map(failure => `${failure.file}:${failure.line} › ${failure.title}${failure.error ? `\n  ${failure.error.replace(/\n/g, '\n  ')}` : ''}`);
      const roomForEntries = share - command.length - cut.length - end.length - (counts ? counts.length + 1 : 0);
      const kept: string[] = [];
      let used = 0;
      for (const entry of entries) {
        const left = roomForEntries - used - kept.length;
        if (left <= 0) break;
        kept.push(entry.length <= left ? entry : entry.slice(0, left - 1).trimEnd());
        used += Math.min(entry.length, left);
        if (entry.length > left) break;
      }
      return `${command}${cut}${kept.join('\n')}${counts ? `\n${counts}` : ''}${end}`;
    }
    const errorAt = output.search(/^.*(?:Error(?: \[[^\]]+\])?:|error:|bwrap:).*$/m);
    if (errorAt >= 0) {
      const first = output.slice(errorAt, errorAt + Math.floor(room / 2));
      const last = output.slice(-Math.max(0, room - first.length - 1));
      return `${command}${cut}${first}\n${last}`;
    }
    const kept = output.slice(-room), whole = kept.slice(kept.indexOf('\n') + 1);
    return `${command}${cut}${whole}${end}`;
  }).join('\n').slice(-length);
}
const testFile = /[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?/g;
/** A Playwright failure summary heading: `  2) [chromium] › browser-tests/x.spec.ts:10:1 › title`. */
const playwrightHeading = /^\s*\d+\)\s+(?:\[[^\]]+\]\s+›\s+)?([\w./-]+\.(?:spec|test)\.[cm]?[jt]sx?):(\d+):\d+\s+›\s+(.+?)\s*$/;
/** Playwright's end-of-run count line: `  89 passed, 2 failed (2.1m)`. */
const playwrightCounts = /^\s*\d+ (?:passed|failed|flaky|skipped|interrupted|did not run)\b/;
/**
 * One failure a Playwright run's output names (GY-3305): the spec file and line its summary heading
 * carries, the test title, and the first line of the error block that follows the heading — the
 * identity a browser run must keep in its verdict and records when its teardown noise (web-server
 * shutdown warnings, pool-end errors) crowds the log's tail. Only the numbered summary headings
 * name the file; the run's `✘` progress lines carry the title alone.
 */
interface PlaywrightFailure { file: string; line: number; title: string; error: string | null }
/** Every failure a Playwright run's output names, in log order, deduplicated by file, line and title. */
function playwrightFailures(log: string): PlaywrightFailure[] {
  const lines = log.split('\n').map(line => line.replace(ansiEscape, ''));
  const failures: PlaywrightFailure[] = [];
  for (let at = 0; at < lines.length; at++) {
    const heading = playwrightHeading.exec(lines[at]!);
    if (!heading) continue;
    // The error block sits between the heading and the next heading or the counts line; keep the
    // full multiline assertion message (Error, Locator, Expected, Received, spec line) up to the cap (GY-4089).
    const block: string[] = [];
    for (let next = at + 1; next < lines.length; next++) {
      const line = lines[next]!;
      if (playwrightHeading.test(line) || playwrightCounts.test(line)) break;
      block.push(line.trimEnd());
    }
    const first = block.findIndex(line => line.trim().length > 0);
    let error: string | null = null;
    if (first >= 0) {
      let last = block.length - 1;
      while (last > first && !block[last]!.trim()) last--;
      const slice = block.slice(first, last + 1);
      const baseIndent = Math.min(...slice.filter(line => line.trim()).map(line => line.length - line.trimStart().length));
      error = slice.map(line => (line ? line.slice(baseIndent) : '')).join('\n').slice(0, trialAssertionBound).trimEnd();
    }
    const failure = { file: heading[1]!, line: Number(heading[2]), title: heading[3]!, error };
    if (!failures.some(seen => seen.file === failure.file && seen.line === failure.line && seen.title === failure.title)) failures.push(failure);
  }
  return failures;
}
/**
 * The failing files a runner log names, for a runner whose records are missing. A file-level
 * failure is a `not ok`/`✖` line carrying the path; a failing case inside a file is reported as
 * `✖ <case title>` and its file only on the `test at example.test.ts:line:col` line that follows,
 * so both are read (GY-1549: reading only the first kind counted every such file as passed). Given
 * the files the runner ran, only those count (GY-1645): a name printed inside a test's own output,
 * such as a fixture's `test at example.test.ts:1:1` in an assertion message, is no failing file.
 */
function failingFilesInLog(out: string, ran?: readonly string[]): string[] {
  const files = new Set<string>();
  for (const line of out.split('\n')) {
    if (/not ok|✖|FAIL/.test(line)) for (const file of line.match(testFile) ?? []) files.add(file);
    const located = /^\s*test at ([\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?):\d+:\d+/.exec(line);
    if (located) files.add(located[1]!);
  }
  return [...new Set([...files].flatMap(file => ran ? ran.filter(path => file === path || file.endsWith(`/${path}`)) : [file]))];
}
const fileLevelFailure = /^[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const timeoutFailure = /timed?\s*out|Timeout of \d+m?s exceeded/i;
/**
 * GY-2960: the failing files and cases a repository check's node:test / TAP output names — up to
 * ten files (`test at file:line`, `✖`/`not ok` carrying a path), the first failing case in log
 * order, and whether every named case's nearby output is only a time-out (load, not a regression).
 */
export function repositoryCheckFailure(log: string): { files: string[]; cases: string[]; firstCase: string | null; timedOut: boolean } {
  // GY-3305: a browser run's failures arrive as Playwright's summary headings, each with its error
  // block — read as test identities, so the failing spec and its error ride in the verdict's own
  // fields and survive whatever the log's tail ends up holding.
  const browser = playwrightFailures(log);
  const files = [...new Set([...failingFilesInLog(log), ...browser.map(failure => failure.file)])].slice(0, 10);
  const node = parseFailedTests(log).filter(name => !fileLevelFailure.test(name));
  const cases = [...new Set([...node, ...browser.map(failure => `${failure.file}:${failure.line} › ${failure.title}`)])];
  let firstCase: string | null = null;
  for (const raw of log.split('\n')) {
    const line = raw.replace(ansiEscape, '').trimEnd();
    const spec = /^\s*✖ (.+?) \(\d+(?:\.\d+)?m?s\)(?:\s+#.*)?$/.exec(line);
    const tap = /^\s*not ok \d+ - (.+?)(\s+#\s+(?:TODO|SKIP)\b.*)?$/i.exec(line);
    const name = (spec?.[1] ?? (tap && !tap[2] ? tap[1] : null))?.trim() ?? null;
    if (name && name.length <= 500 && !fileLevelFailure.test(name)) { firstCase = name; break; }
  }
  if (firstCase === null && browser.length) {
    const first = browser[0]!;
    firstCase = `${first.file}:${first.line} › ${first.title}${first.error ? `: ${first.error}` : ''}`.slice(0, trialAssertionBound);
  }
  // A browser failure is a time-out only when its own error block says so: an assertion whose call
  // log merely mentions a wait timeout is a failure, not load.
  const timedOut = (node.length > 0 || browser.length > 0)
    && node.every(name => {
      const at = log.indexOf(name);
      return timeoutFailure.test(at < 0 ? name : log.slice(Math.max(0, at - 80), at + 400));
    })
    && browser.every(failure => failure.error !== null && timeoutFailure.test(failure.error.split('\n')[0]!));
  return { files, cases, firstCase, timedOut };
}
/** The runner's per-file records (`--durations FILE`, the runner records): one JSON line per file that ran, with whether it passed. */
export function runnerRecords(text: string): { file: string; passed: boolean }[] {
  return text.split('\n').flatMap(line => {
    try { const record = JSON.parse(line) as { file?: unknown; passed?: unknown }; return typeof record.file === 'string' ? [{ file: record.file, passed: record.passed !== false }] : []; }
    catch { return []; }
  });
}

/** What a failed attempt's error was, beyond its own fields: the phase it ended in and every phase's time so far (GY-1832). */
const attemptContext = new WeakMap<object, { phase: TrialPhase; phases: TrialPhaseDurations; attempts?: TrialNoVerdict[] }>();
/**
 * The outcome of a trial attempt that rejected (GY-1832): a timeout, a cancelled runner child or a
 * host failure, with the phase it was in, the reason and the phases' times. A runner child ended
 * by `trialCancelSignals` is cancelled; every other rejection, whatever its class, is the host's.
 */
function trialNoVerdict(error: unknown): TrialNoVerdict {
  const context = typeof error === 'object' && error ? attemptContext.get(error) : undefined;
  const phases = context?.phases ?? { install: 0, build: 0, selection: 0, tests: 0 }, reason = errorMessage(error).slice(0, 900);
  if (error instanceof TrialTimeoutError) return { outcome: 'timeout', phase: error.phase, reason, phases };
  if (error instanceof TrialCancelledError) return { outcome: 'cancelled', phase: context?.phase ?? 'tests', reason, phases };
  if (error instanceof TrialRunnerError) return { outcome: error.signal && trialCancelSignals.includes(error.signal) ? 'cancelled' : 'host-failure', phase: error.phase, reason, phases };
  return { outcome: 'host-failure', phase: context?.phase ?? 'install', reason, phases };
}
/** Every attempt of a trial that ended with `error` and reached no verdict, oldest first (GY-1832); one entry for an error no retry wrapped. */
export const trialAttempts = (error: unknown): TrialNoVerdict[] => (typeof error === 'object' && error ? attemptContext.get(error)?.attempts : undefined) ?? [trialNoVerdict(error)];
/** Attaches `attempts` to a trial error so its record carries every attempt the run made (GY-3159). */
export function setTrialAttempts(error: unknown, attempts: TrialNoVerdict[]): void {
  if (typeof error !== 'object' || !error || !attempts.length) return;
  const last = attempts.at(-1)!;
  attemptContext.set(error, { ...(attemptContext.get(error) ?? { phase: last.phase, phases: last.phases }), attempts });
}

/** Runs `runTrialAttempt`, retrying once (`trialRetries`) on host/timeout/cancel no-verdict errors (GY-1832). */
export async function runTrial(input: RunTrialInput): Promise<TrialRun> {
  const attempts: TrialNoVerdict[] = [], retries = Math.max(0, Math.floor(input.retries ?? trialRetries)), selections = input.selections ?? new Map();
  for (let attempt = 0; ; attempt++) {
    try {
      input.onAttempt?.(attempt);
      const verdict = await runTrialAttempt({ ...input, selections });
      return attempts.length ? { ...verdict, retried: attempts } : verdict;
    } catch (error) {
      if (error instanceof TrialCleanupError && error.verdict) { if (attempts.length) error.verdict.retried = attempts; throw error; }
      attempts.push(trialNoVerdict(error));
      if (attempt >= retries || input.signal?.aborted || error instanceof TrialReadOnlyError || error instanceof TrialHostFaultError || error instanceof TrialNetworkPoolError || trialOverloadFault(error) || error instanceof TrialSandboxFaultError || error instanceof TrialRepositoryImageError) {
        setTrialAttempts(error, attempts);
        throw error;
      }
    }
  }
}

/** Prepare a detached checkout, scan it, build it, and run its declared checks under one deadline.
 * Selected files run in bounded shards; cleanup runs for both verdicts and host failures.
 */
export async function runTrialAttempt(input: RunTrialInput): Promise<TrialRun> {
  const run = input.run ?? defaultChildRun, now = input.now ?? Date.now, startedAt = now(), deadline = startedAt + input.timeoutMs;
  const log: string[] = [];
  const e2e: TrialE2eCase[] = [];
  let e2eDone = false;
  let e2eShare: { cases: number; remote: number } | undefined;
  let testCache = { cached: 0, ran: 0 };
  const remaining = () => Math.max(1000, deadline - now());
  const tail = () => log.join('\n').slice(-tailLength);
  const isTimedOut = (error: unknown) => !!(error as { timedOut?: boolean }).timedOut;
  const phases: TrialPhaseDurations = { install: 0, build: 0, selection: 0, tests: 0 };
  let phase: TrialPhase = 'install', phaseAt = startedAt;
  const enter = (next: TrialPhase = phase) => { const at = now(); phases[phase] += Math.max(0, at - phaseAt); phase = next; phaseAt = at; return { ...phases }; };
  const timeoutError = (targetPhase: TrialPhase = phase, detail = tail()) => new TrialTimeoutError(targetPhase, Math.max(0, now() - startedAt), detail);
  // GY-2963: report step starts and log each step's duration.
  let stepLabel = 'checkout', stepAt = startedAt, stepClosed = false;
  const closeStep = () => { if (!stepClosed) input.onTiming?.(stepLabel, Math.max(0, now() - stepAt)); stepClosed = true; };
  const stepSeconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;
  input.onStep?.(stepLabel);
  const imageWait = (reason: string | null) => { if (reason) log.push(`[remote] ${reason}`); input.onStep?.(reason ?? stepLabel); };
  const enterStep = (label: string) => {
    const at = now();
    log.push(`[step] ${stepLabel} took ${stepSeconds(at - stepAt)}`);
    closeStep();
    stepClosed = false; stepLabel = label; stepAt = at;
    input.onStep?.(label);
  };
  let checkout: Awaited<ReturnType<typeof allocateSessionCheckout>> | null = null;
  const roots = input.temporaryRoots ?? trialTemporaryRoots();
  let home: string | null = null, temporary: string | null = null, place: string | null = null, worktree = '', guarded: string | null = null;
  let env: Record<string, string>, wrapper: string[], unqueued: string[] | undefined, boundary: ReturnType<typeof trialContainerBoundary>, runImage: string | undefined;
  let dependencies: string | null = null, warm: string | null = null, caches = '';
  let localPrepared = false, localDepsReady = false, localBuilt = false;
  let localFallbackSlot: HeldSlot | null = null, localFallbackSlotDepth = 0, localFallbackSlotWait: Promise<void> | null = null;
  // GY-4176: step indices start at 9001 (within 1..9999) so step record files never collide with shard files.
  const firstRemoteStepIndex = 9001;
  let remoteTrial: { host: string; shortHost: string; reading: HostReading; transport: ShardSshSession; session: ReturnType<typeof remoteShardSession>; stepIndex: number } | null = null;
  const stepLabelFor = (label: string, localOnly = false) => remoteTrial && !localOnly ? `${label} on ${remoteTrial.shortHost}` : label;
  const onRemoteLog = (line: string) => { log.push(line); input.onLog?.(line); };
  const readHostsFor = (transport: ShardSshSession, cores = cpu.cores(), hostsFile?: string) =>
    (named: readonly string[]) => (input.remote?.read ?? ((targets, shared) => readShardHosts(targets, run, cores, shared, hostsFile)))(named, transport);
  const openRemoteSession = (transport: ShardSshSession | undefined, hosts: HostReading[], extra: Partial<Parameters<typeof remoteShardSession>[0]> = {}) =>
    remoteShardSession({ root: input.root, sha: input.mergeSha, baseTip: input.baseTip, image: runImage ?? trialImage(), run, deadline, signal: input.signal, transport, hosts, onWait: imageWait, ...extra });
  const recordHeat = (kind: 'check' | 'shard', count: number, hosts: string[]) =>
    recordHeatFallback(input.root, { kind, count, at: new Date().toISOString(), hosts }).catch(() => {});
  const gitAt = (cwd: string, args: string[], signal?: AbortSignal) =>
    Promise.resolve(run('git', ['-C', cwd, ...args], { timeoutMs: remaining(), ...(signal ? { signal } : {}) })).then(String);
  const gitRoot = (args: string[], signal?: AbortSignal) => gitAt(input.root, args, signal);
  const gitShowAt = (rev: string, path: string) => gitRoot(['show', `${rev}:${path}`]);
  const gitShow = (path: string) => gitShowAt(input.mergeSha, path);
  const initDependencyCache = async (chosenImage: string, withWarm: boolean) => {
    if (!input.caches) return;
    const lockfile = await gitShow('package-lock.json').catch(() => gitShow('pnpm-lock.yaml')).catch(() => null);
    if (lockfile === null) return;
    caches = resolve(input.root, (await gitRoot(['rev-parse', '--git-common-dir'])).trim());
    dependencies = dependencyKey(chosenImage, lockfile);
    if (withWarm) warm = warmDependencies(caches, dependencies);
  };
  // GY-3640: a caching trial runs in its commit's kept built tree (keptBaseBuild), reused by later passes.
  const keptSha = input.caches ? input.mergeSha.toLowerCase() : null;
  const keptEntry = keptSha ? keptBaseBuild(input.base, keptSha) : null;
  let kept: string | null = null, reused = false, releaseKeptLock = async () => {}, releaseKeptUse = async () => {};
  let e2eOverlay: string[] = [], proofOverlay: string[] = [], needsExclusive = false;
  const diffFromE2e = async (cwd: string, paths: readonly string[], filter?: string) => input.e2eFrom && paths.length
    ? (await gitAt(cwd, ['diff', '--name-only', '-z', ...(filter ? [`--diff-filter=${filter}`] : []), input.mergeSha, input.e2eFrom, '--', ...paths])).split('\0').filter(Boolean)
    : [];
  const editedProofFiles = (cwd: string) => diffFromE2e(cwd, input.candidateProofFiles ?? [], 'M');
  const nearCheckoutRoot = () => trialCheckoutRoot(input.checkoutRoots ?? trialCheckoutRoots(), input.minFreeBytes ?? defaultWorktreeRootMinFreeGb * 1e9, input.probe, input.checkoutRoots ? [] : undefined);
  const enterKeptTree = async (): Promise<boolean> => {
    e2eOverlay = input.e2eProofs?.length ? await diffFromE2e(input.root, ['e2e/', 'tests/']) : [];
    proofOverlay = await editedProofFiles(input.root);
    needsExclusive = e2eOverlay.length > 0 || proofOverlay.length > 0;
    const held = await acquireKeptBaseBuild({ base: input.base, sha: keptSha!, entry: keptEntry!, needsExclusive, deadline, now, signal: input.signal, nearRoot: nearCheckoutRoot, gitAt, gitRoot, onTimeout: detail => timeoutError('install', detail) });
    if (!held) { needsExclusive = false; e2eOverlay = []; proofOverlay = []; return false; }
    ({ tree: worktree, reused, releaseLock: releaseKeptLock, releaseUse: releaseKeptUse } = held);
    kept = worktree;
    return true;
  };
  const clear = async (directory: string) => {
    if (directory === place) return clearTrialCheckout(directory);
    try { await removeTree(directory); } finally { await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); }
  };
  // GY-4176: acquire a Lead heavy-job slot only for local-only parts or host-drop fallbacks of a remote trial.
  const withLocalFallbackSlot = async <T>(part: () => Promise<T>): Promise<T> => {
    if (!input.trialHost) return part();
    while (localFallbackSlotWait) await localFallbackSlotWait;
    if (localFallbackSlotDepth === 0) {
      const slots = await import('../master/verification-slots.js');
      const directory = input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
      if (directory) {
        let done!: () => void;
        localFallbackSlotWait = new Promise<void>(resolve => { done = resolve; });
        try {
          let waited = false;
          localFallbackSlot = await slots.acquireVerificationSlot({
            directory, label: slots.testMergeLabel(input.key ?? input.mergeSha.slice(0, 12)), project: setting(slots.projectVariable),
            onWait: () => { const reason = slots.waitStep(directory); if (remoteTrial) log.push(`[remote] local part waiting: ${reason}`); else { waited = true; input.onStep?.(reason); } },
            signal: input.signal, drainable: true,
          });
          if (waited) input.onStep?.(stepLabel);
        } finally { localFallbackSlotWait = null; done(); }
      }
    }
    localFallbackSlotDepth++;
    try { return await part(); }
    finally { if (--localFallbackSlotDepth === 0 && localFallbackSlot) { localFallbackSlot.release(); localFallbackSlot = null; } }
  };
  const prepare = async () => {
    if (localPrepared) return;
    checkout ??= await allocateSessionCheckout(input.base, 'trial', input.key ?? 'trial', input.mergeSha, randomUUID());
    worktree = checkout.worktree;
    if (!input.temporaryRoots) await mkdir(durableTemporaryRoot(), { recursive: true }).catch(() => {});
    const root = trialTemporaryRoot(checkout.directory, roots);
    if (root !== checkout.directory) guarded = root;
    temporary = await mkdtemp(join(root, trialTemporaryPrefix)); await chmod(temporary, trialTemporaryMode); await writeTempOwner(temporary);
    home = await mkdtemp(join(root, 'gy-h')); await writeTempOwner(home);
    const { XDG_RUNTIME_DIR: _runtime, DBUS_SESSION_BUS_ADDRESS: _bus, ...hostEnv } = trialEnvironment(input.environment);
    env = { ...hostEnv, ...trialTemporaryVariables(temporary!), ...trialHomeVariables(home, input.environment, true) };
    assertIsolatableHostControlEndpoints({ ...process.env, ...input.environment });
    if (!keptEntry || !await enterKeptTree()) {
      const near = await nearCheckoutRoot();
      if (near) { place = await mkdtemp(join(near, trialCheckoutPrefix)); await writeTempOwner(place); worktree = join(place, 'checkout'); }
      await gitRoot(['worktree', 'add', '--detach', worktree, input.mergeSha], input.signal);
    }
    localPrepared = true;
  };
  // GY-3275, GY-3420: build repository trial Dockerfile image (base tip, or head when introducing/replacing/gating).
  const image = async (options?: { keepStep?: boolean }): Promise<TrialRun | undefined> => {
    const buildImg = (tip: string) => repositoryTrialImage({ root: input.root, tip, scratch: temporary!, env, run, timeoutMs: remaining(),
      log: line => log.push(line), ...(options?.keepStep ? {} : { onStep: (label: string) => enterStep(label) }) });
    const changed = input.changedFiles.includes(trialDockerfile);
    let own: string | null = null;
    if (changed) {
      try { own = await buildImg(input.mergeSha); }
      catch (error) {
        if (!(error instanceof TrialRepositoryImageError)) throw error;
        log.push(`this head's ${trialDockerfile} does not build: ${error.detail}`);
        enter('build');
        return failBuild([trialDockerfile]);
      }
    }
    const deleted = changed && own === null;
    let imageTip = input.key === gateTrialKey ? input.mergeSha : deleted ? null : input.baseTip ?? null;
    if (imageTip === null && !deleted) imageTip = (await gitRoot(['rev-parse', '--verify', '--quiet', `${input.mergeSha}^1`]).catch(() => '')).trim().toLowerCase() || null;
    let chosen: string | null = null;
    try { chosen = (imageTip ? await buildImg(imageTip) : null) ?? own; }
    catch (error) {
      if (!changed || !(error instanceof TrialRepositoryImageError)) throw error;
      log.push(`the base tip's ${trialDockerfile} does not build and this head replaces it: the trial runs in this head's image`);
      chosen = own;
    }
    await initDependencyCache(chosen ?? trialImage(), true);
    // GY-4226: give concurrent local trials sharing a kept tree their own private .graphyard bind mount.
    const keptOverlays: [string, string][] = [];
    if (kept) {
      const privateState = await mkdtemp(join(checkout!.directory, 'state-'));
      await mkdir(join(kept, '.graphyard'), { recursive: true });
      keptOverlays.push([privateState, join(kept, '.graphyard')]);
    }
    boundary = trialContainerBoundary([checkout!.directory, place, kept, temporary, home], [...trialContainerDependencies(input.root), ...(warm ? [warm] : [])], Date.now() + remaining(), { ...await trialLoad(input.root, input.key === gateTrialKey ? 'gate' : 'merge', cpu.cores(), input.cores ?? availableParallelism()), owner: trialStartOwner(input.root, input.mergeSha) }, chosen ?? undefined, keptOverlays);
    wrapper = boundary();
    unqueued = boundary(undefined, false);
    runImage = chosen ?? undefined;
  };
  const output = (error: unknown) => {
    const failed = error as { stdout?: unknown; stderr?: unknown; message?: string };
    return `${typeof failed.stdout === 'string' ? failed.stdout : ''}${typeof failed.stderr === 'string' ? failed.stderr : ''}` || String(failed.message ?? error);
  };
  const ending = (error: unknown) => {
    const failed = error as { status?: number | null; signal?: string | null; cause?: unknown };
    const cause = failed.cause instanceof Error ? failed.cause.message : failed.cause === undefined ? null : String(failed.cause);
    return `[exit ${failed.signal ? `signal ${failed.signal}` : `status ${failed.status ?? 'unknown'}`}${cause ? `: ${cause}` : ''}]`;
  };
  const exitCode = (ended: { status: number | null; signal: string | null; cause: unknown }) =>
    ended.cause !== undefined ? -1 : typeof ended.status === 'number' ? ended.status : ended.signal ? 128 + (constants.signals[ended.signal as NodeJS.Signals] ?? 0) : -1;
  type Ended = { ok: boolean; out: string; status: number | null; signal: string | null; cause: unknown };
  const endedOf = (error: unknown, out: string): Ended => {
    const failed = error as { status?: number | null; signal?: string | null; cause?: unknown };
    let status = typeof failed.status === 'number' ? failed.status : null, signal: string | null = failed.signal ?? null;
    if (signal === null && status !== null && status > 128 && status < 160) {
      const name = (Object.entries(constants.signals) as [string, number][]).find(([, value]) => value === status! - 128)?.[0] ?? null;
      if (name) { signal = name; status = null; }
    }
    return { ok: false, out, status, signal, cause: failed.cause };
  };
  const child = async (phase: TrialTimeoutError['phase'], command: string, args: string[], options: { env?: NodeJS.ProcessEnv; entries?: string[]; wrapper?: string[]; imageResent?: boolean } = {}): Promise<Ended> => {
    const entries = options.entries ?? log;
    let out: string;
    const cpuBefore = cpu.sample();
    if (input.signal?.aborted) throw input.signal.reason;
    try { out = String(await run(command, args, { cwd: worktree, env: (options.env ?? env) as Record<string, string>, timeoutMs: remaining(), ...(options.wrapper ?? wrapper ? { wrapper: options.wrapper ?? wrapper } : {}), ...(input.signal ? { signal: input.signal } : {}) })); }
    catch (error) {
      const out = output(error), ended = endedOf(error, out);
      const timedOut = isTimedOut(error) || now() >= deadline || repositoryCheckFailure(out).timedOut || /Timed out waiting \d+ms from config\.webServer|file timed out|file timeout/i.test(out);
      cpu.finish(stepLabel, cpuBefore, timedOut, line => entries.push(line));
      if (timedOut && heatWaitSeconds(out) > 60) { entries.push(`$ ${command} ${args.join(' ')}\n${out}`); throw new TrialHeatError(stepLabel, heatWaitSeconds(out)); }
      entries.push(`$ ${command} ${args.join(' ')}\n${out}\n${ending(ended)}`);
      if (isTimedOut(error) || now() >= deadline) throw timeoutError(phase);
      const missing = missingImageFault(out);
      if (missing && !options.imageResent) {
        entries.push(`[rerun] the ${phase} step found ${missing.reason}; provisioning it and running the step once more`);
        await input.ensureTrialImage?.().catch(() => {});
        return child(phase, command, args, { ...options, imageResent: true });
      }
      if (missing) {
        const reason = `${missing.reason} on ${hostname()}`;
        await benchHost(localBenchKey, reason, missing.image ? { image: missing.image } : {}).catch(() => {});
        throw new TrialHostFaultError(phase, null, reason);
      }
      const fault = trialContainerFault(out);
      if (fault) throw new TrialHostFaultError(phase, null, fault.slice(fault.indexOf(': ') + 2));
      const denied = nestedSandboxDenied.exec(out.replace(ansiEscape, ''));
      if (denied) throw new TrialSandboxFaultError(phase, denied[0]);
      return ended;
    }
    cpu.finish(stepLabel, cpuBefore, now() >= deadline, line => entries.push(line));
    entries.push(`$ ${command} ${args.join(' ')}\n${out}`);
    if (now() >= deadline) throw timeoutError(phase);
    return { ok: true, out, status: 0, signal: null, cause: undefined };
  };
  const hostEnded = (ended: Ended) => !ended.ok && (ended.signal !== null || ended.cause !== undefined);
  const wrapperExecFailed = /^bwrap: execvp (?:node|npm|npx): No such file or directory\s*$/m;
  const toolchainStartFailed = (ended: Ended) => {
    if (ended.ok) return false;
    const diagnostic = ended.out.replace(ansiEscape, '');
    return wrapperExecFailed.test(diagnostic) || /^(?:mise ERROR (?:Config files in .+ are not trusted|No version is set for tool (?:node|npm|npx))\s*$|.*(?:env:|sh:)\s+(?:(?:line )?\d+:\s+)?['‘"]?(?:node|npm|npx)['’"]?:\s+(?:command not found|not found|No such file or directory)\s*$)/m.test(diagnostic);
  };
  const readOnly = (phase: string, ended: Ended) => {
    if (ended.ok) return;
    const path = readOnlyPath(ended.out);
    const granted = [checkout?.directory ?? null, place, kept, temporary, home].filter((directory): directory is string => !!directory);
    if (path && granted.some(directory => path === directory || path.startsWith(`${directory}/`))) throw new TrialReadOnlyError(phase, path);
  };
  const fetching = async (phase: string, step: () => Promise<Ended>): Promise<Ended> => {
    const first = await step();
    if (first.ok || !networkFaultHost(first.out)) return first;
    log.push(`[rerun] the ${phase} step failed fetching from ${networkFaultHost(first.out)}; running it once more`);
    const again = await step(), host = again.ok ? null : networkFaultHost(again.out);
    if (host) throw new TrialHostFaultError(phase, host);
    return again;
  };
  const runnerFailure = (phase: TrialRunnerError['phase'], ended: Ended, files: string[] = [], finished = 0) =>
    new TrialRunnerError(phase, ended.status, ended.signal, files, finished, failureTail([`${ended.out}\n${ending(ended)}`], runnerDiagnosticTailLength), input.mergeSha, Math.max(0, now() - startedAt));
  const finish = (build: TrialRun['build'], tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail?: string, detail?: { failingCase?: string | null; timedOut?: boolean }): TrialRun => {
    closeStep();
    const closed = enter();
    const line = `[step] ${stepLabel} took ${stepSeconds(now() - stepAt)}`;
    log.push(line);
    const failedE2e = e2e.some(entry => entry.failed > 0 || entry.missing || entry.executed === 0);
    const heat = build === 'fail' || tests.failed.length ? heatWaitSeconds(log.join('\n')) : 0;
    if (heat > 60) throw new TrialHeatError(stepLabel, heat, build === 'fail' || failedE2e ? [] : tests.failed);
    return { build, tests, durationMs: Math.max(0, now() - startedAt), logTail: logTail === undefined ? tail() : `${logTail}\n${line}`, runnerExit, ...(groups ? { groups } : {}), phases: closed,
      ...(detail?.failingCase ? { failingCase: detail.failingCase } : {}),
      ...(detail?.timedOut ? { timedOut: true } : {}),
      ...(testCache.cached + testCache.ran ? { testCache } : {}),
      ...(e2e.length ? { e2e } : {}) };
  };
  const failBuild = (failed: string[] = [], detail?: { failingCase?: string | null; timedOut?: boolean }) =>
    finish('fail', { passed: 0, failed, files: 0 }, null, undefined, undefined, detail);
  const holds = async (path: string) => {
    try { await gitRoot(['cat-file', '-e', `${input.mergeSha}:${path}`]); return true; }
    catch { /* absent, or unreadable: the listing below tells them apart */ }
    let listing: string;
    try { listing = await gitRoot(['ls-tree', '--name-only', input.mergeSha, '--', path]); }
    catch (error) {
      const out = output(error);
      log.push(`$ git ls-tree --name-only ${input.mergeSha} -- ${path}\n${out}\n${ending(error)}`);
      if (isTimedOut(error) || now() >= deadline) throw timeoutError('install');
      const ended = endedOf(error, out);
      throw runnerFailure('install', { ...ended, cause: ended.cause ?? `could not read ${path} from ${input.mergeSha.slice(0, 12)}` });
    }
    return listing.split('\n').some(line => line.trim() === path);
  };
  const remoteStep = async (stepPhase: TrialTimeoutError['phase'], argv: readonly string[], extraEnv?: Record<string, string>, options?: { network?: boolean }): Promise<Ended> => {
    const active = remoteTrial!;
    const fullArgv = extraEnv && Object.keys(extraEnv).length ? ['/usr/bin/env', ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`), ...argv] : argv;
    for (;;) {
      if (input.signal?.aborted) throw input.signal.reason;
      try {
        const ended = await active.session.step(active.host, active.stepIndex++, fullArgv, Math.max(1, Math.floor(active.reading.cores)), options);
        log.push(`$ [${active.shortHost}] ${argv.join(' ')}\n${ended.out}`);
        if (ended.verdictError) throw runnerFailure(stepPhase, { ok: false, out: ended.out, status: ended.status, signal: null, cause: ended.verdictError });
        if (now() >= deadline) throw timeoutError(stepPhase);
        return { ok: ended.ok, out: ended.out, status: ended.status, signal: null, cause: undefined };
      } catch (error) {
        if (error instanceof HostBusyError) {
          if (now() >= deadline) throw timeoutError(stepPhase);
          await new Promise(done => setTimeout(done, 250));
          continue;
        }
        if (isTimedOut(error) || now() >= deadline) throw timeoutError(stepPhase);
        throw error;
      }
    }
  };
  const prepareRemote = async (): Promise<TrialRun | boolean> => {
    const target = input.trialHost!, shortHost = machineName(target);
    enterStep(`checkout on ${shortHost}`);
    const transport = input.remote?.transport ?? shardSshSession(run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    const closeTransport = () => (session ? session.close() : !input.remote?.transport ? transport.close() : Promise.resolve()).catch(() => {});
    try {
      const reading = (await readHostsFor(transport)([target]))[1];
      if (!reading || !readyHost(reading) || !supportsNetworkedE2e(reading.verbs)) {
        const why = !reading ? 'away' : !readyHost(reading) ? hostNotReadyReason(reading) : 'helper lacks run-e2e:1';
        log.push(`[remote] trial host ${target} is not ready (${why}); falling back to this machine`);
        if (reading && isOverloadedHost(reading)) input.onTiming?.(`placement: skipped ${shortHost} (${overloadedHostReason(reading)})`, 0);
        await closeTransport();
        return false;
      }
      if (input.changedFiles.includes(trialDockerfile) || await holds(trialDockerfile)) {
        const imaged = await withLocalFallbackSlot(async () => { await prepare(); return image(); });
        if (imaged) { await closeTransport(); return imaged; }
      } else {
        await initDependencyCache(runImage ?? trialImage(), false);
      }
      session = openRemoteSession(transport, [reading], { silenceMs: input.remote?.silenceMs, silencePollMs: input.remote?.silencePollMs, hostsFile: input.remote?.hostsFile, onLog: onRemoteLog });
      await session.ready(target);
      remoteTrial = { host: target, shortHost, reading, transport, session, stepIndex: firstRemoteStepIndex };
      return true;
    } catch (error) {
      await closeTransport();
      if (error instanceof HostDroppedError) {
        log.push(`[remote] trial host ${target} dropped checkout (${error.reason}); falling back to this machine`);
        return false;
      }
      throw error;
    }
  };
  const scan = async (): Promise<TrialRun | undefined> => {
    const scanFn = input.secretScan === false ? null : input.secretScan ?? (underTestRunner() ? null : runSecretScan);
    if (!scanFn) return;
    enterStep(stepLabelFor('scan'));
    if (remoteTrial && scanFn === runSecretScan) {
      const args = secretScanArgv('.', 'gitleaks', await holds(gitleaksIgnorePath), input.baseTip);
      const remote = await remoteStep('install', ['/bin/sh', '-c', 'command -v gitleaks >/dev/null 2>&1 || exit 127; exec "$@"', 'sh', ...args]);
      if (remote.ok) return;
      if (remote.status === 1) { enter('build'); return failBuild(['secret-scan']); }
      if (remote.status !== 127) throw runnerFailure('install', { ...remote, cause: remote.cause ?? `gitleaks exited with status ${remote.status ?? 'unknown'}, not its findings status` });
    }
    const useRoot = !!(remoteTrial && !localPrepared), scanCwd = useRoot ? input.root : worktree;
    const scanned = await scanFn({ worktree: scanCwd, ...(useRoot ? { head: input.mergeSha } : {}), cacheDirectory: secretScanCacheDirectory(input.base), run, timeoutMs: remaining(), ...(input.baseTip ? { baseTip: input.baseTip } : {}) });
    if (!scanned.ok) {
      log.push(`$ ${secretScanArgv(scanCwd, undefined, undefined, input.baseTip, useRoot ? input.mergeSha : 'HEAD').join(' ')}\n${scanned.detail}`);
      if (scanned.unavailable) throw runnerFailure('install', { ok: false, out: scanned.detail, status: null, signal: null, cause: scanned.detail });
      if (scanned.execution) {
        if (scanned.execution.timedOut || now() >= deadline) throw timeoutError('install');
        const ended = endedOf(scanned.execution, scanned.detail);
        throw runnerFailure('install', { ...ended, cause: ended.cause ?? (ended.signal ? undefined : `gitleaks exited with status ${ended.status ?? 'unknown'}, not its findings status`) });
      }
      enter('build');
      return failBuild(['secret-scan']);
    }
  };
  let packageScripts: Record<string, unknown> | undefined;
  let nodePackage = false;
  let manager: PackageManager = { name: 'npm' };
  let affected: string[] | null = null;
  const cachedPnpmBin = (version: string): string | null => {
    for (const cache of [env.npm_config_cache, ...(input.run ? [input.environment?.npm_config_cache] : [])]) {
      if (!cache) continue;
      const npx = join(cache, '_npx');
      try {
        for (const entry of readdirSync(npx)) {
          const bin = join(npx, entry, 'node_modules', '.bin', 'pnpm');
          const pkg = join(npx, entry, 'node_modules', 'pnpm', 'package.json');
          if (existsSync(bin) && existsSync(pkg) && JSON.parse(readFileSync(pkg, 'utf8')).version === version) return bin;
        }
      } catch { /* cache missing or unreadable */ }
    }
    return null;
  };
  const resolvePnpmArgv = (argv: readonly string[], baseEnv: NodeJS.ProcessEnv = env, allowTurbo = false) => {
    if (manager.name === 'pnpm' && argv[0] === 'npm' && argv[1] === 'exec' && argv[2] === '--yes' && argv[3] === '--' && argv[4] === `pnpm@${manager.version}`) {
      const cached = cachedPnpmBin(manager.version);
      if (cached) {
        const rest = argv.slice(5), nextEnv = { ...baseEnv, PATH: `${dirname(cached)}${delimiter}${baseEnv.PATH}` };
        const turboBin = allowTurbo && rest[0] === 'exec' && rest[1] === 'turbo' ? join(worktree, 'node_modules', '.bin', 'turbo') : null;
        return turboBin && existsSync(turboBin) ? { command: turboBin, args: rest.slice(2), env: nextEnv } : { command: cached, args: rest, env: nextEnv };
      }
    }
    return { command: argv[0]!, args: argv.slice(1), env: baseEnv };
  };
  const affectedFromGit = async () => {
    const yaml = await gitShow('pnpm-workspace.yaml').catch(() => '');
    const tree = (await gitRoot(['ls-tree', '-r', '--name-only', input.mergeSha]).catch(() => '')).split('\n').filter(f => f === 'package.json' || f.endsWith('/package.json'));
    let pkgDirs: string[] = [];
    const manifests = new Map<string, Record<string, unknown>>();
    const initial = affectedPackagesFrom(input.changedFiles, yaml, patterns => {
      const pos = patterns.filter(p => !p.startsWith('!')).map(p => `${p.replace(/\/+$/, '')}/package.json`);
      const neg = ['**/node_modules/**', ...patterns.filter(p => p.startsWith('!')).map(p => `${p.slice(1).replace(/\/+$/, '')}/package.json`)];
      return (pkgDirs = tree.filter(f => pos.some(p => matchesGlob(f, p)) && !neg.some(n => matchesGlob(f, n))).map(dirname));
    }, dir => manifests.get(dir) ?? {});
    if (!pkgDirs.length) return initial;
    await Promise.all(pkgDirs.map(async dir => { try { manifests.set(dir, JSON.parse(await gitShow(`${dir}/package.json`)) ?? {}); } catch { manifests.set(dir, {}); } }));
    return affectedPackagesFrom(input.changedFiles, yaml, () => pkgDirs, dir => manifests.get(dir) ?? {});
  };
  const installAndBuild = async (options: { remote?: boolean; build?: boolean; keepStep?: boolean } = {}): Promise<TrialRun | undefined> => {
    const remote = !!options.remote, wantBuild = options.build !== false, keepStep = !!options.keepStep;
    const runChecked = async (stepPhase: 'install' | 'build', displayArgv: readonly string[], runStep: () => Promise<Ended>) => {
      const ran = await fetching(stepPhase, runStep);
      if (!remote) {
        if (hostEnded(ran) || toolchainStartFailed(ran)) throw runnerFailure(stepPhase, ran);
        readOnly(stepPhase, ran);
      }
      if (!ran.ok) return failBuild([], { failingCase: buildStepFailure(`the ${stepPhase} step ${displayArgv.join(' ')}`, ran).failingStep });
    };
    if (remote || !localDepsReady) {
      if (!keepStep) enterStep(stepLabelFor('install', !remote));
      nodePackage = await holds('package.json');
      if (nodePackage) {
        const manifest = remote ? await gitShow('package.json').catch(() => undefined) : await readFile(join(worktree, 'package.json'), 'utf8').catch(() => undefined);
        manager = remote
          ? packageManagerFrom({ pnpmLock: await holds('pnpm-lock.yaml'), workspace: await holds('pnpm-workspace.yaml'), turboJson: await holds('turbo.json'), manifest })
          : packageManager(worktree);
        if (manager.name === 'pnpm' && manager.workspace) {
          const selected = remote ? await affectedFromGit() : affectedPackages(worktree, input.changedFiles);
          log.push(`affected packages: ${selected.summary}`);
          affected = selected.packages;
        }
        const scriptsParsed = () => { try { packageScripts = manifest === undefined ? undefined : JSON.parse(manifest)?.scripts; return true; } catch { enter('build'); return false; } };
        if (remote && !scriptsParsed()) return failBuild();
        if (!remote) {
          env = { ...env, PATH: (await pinnedNodePath(worktree, env.PATH, async (command, args) => {
            const ran = await child('install', command, args, { env: npmCiEnvironment(env) });
            if (!ran.ok) throw runnerFailure('install', ran);
            return ran.out;
          }))! };
        }
        if (!remote && reused) {
          log.push(`build of ${input.mergeSha.slice(0, 12)} reused: an earlier pass already built this commit`);
          if (!keepStep) { enter('build'); enterStep('build: reused'); }
          localBuilt = true;
        } else {
          const hasNpmLock = manager.name === 'npm' && await holds('package-lock.json');
          let skippedLocal = false;
          if (!remote && manager.name === 'npm') {
            const lockfile = (dir: string) => readFile(join(dir, 'package-lock.json'), 'utf8').catch(() => null);
            const [own, merged] = await Promise.all([lockfile(input.root), lockfile(worktree)]);
            if (!kept && existsSync(join(input.root, 'node_modules')) && own !== null && own === merged) { await symlink(join(input.root, 'node_modules'), join(worktree, 'node_modules')); skippedLocal = true; }
            else if (warm) {
              if (kept) await cp(warm, join(worktree, 'node_modules'), { recursive: true, verbatimSymlinks: true });
              else await symlink(warm, join(worktree, 'node_modules'));
              log.push(`dependency image ${dependencies!.slice(0, 12)} reused: the same trial image and lockfile installed before, so nothing is installed`);
              skippedLocal = true;
            }
          }
          if (remote && hasNpmLock) {
            log.push('dependency image reused in warm image');
          } else if (!skippedLocal && (manager.name === 'pnpm' || hasNpmLock)) {
            const argv = installArgv(manager);
            const execInstall = remote
              ? () => remoteStep('install', argv, undefined, { network: true })
              : () => { const resolved = resolvePnpmArgv(argv, npmCiEnvironment(env)); return child('install', resolved.command, resolved.args, { env: resolved.env }); };
            const failed = await runChecked('install', argv, execInstall);
            if (failed) return failed;
            if (!remote && manager.name === 'npm' && dependencies) {
              await commitDependencies(caches, dependencies, join(worktree, 'node_modules'))
                .then(() => log.push(`dependency image ${dependencies!.slice(0, 12)} committed for later trials with the same trial image and lockfile`),
                  error => log.push(`the dependency image was not committed (the next trial installs again): ${errorMessage(error)}`));
            }
          }
        }
        if (!remote && !scriptsParsed()) return failBuild();
      }
      if (!remote) localDepsReady = true;
    }
    if (!wantBuild || (!remote && localBuilt)) return;
    if (nodePackage && (remote || !reused)) {
      const declaredBuild = declaredBuildArgvFromText(remote ? await gitShow('graphyard.json').catch(() => null) : await readFile(join(worktree, 'graphyard.json'), 'utf8').catch(() => null), manager);
      const argv = declaredBuild ?? buildArgv(manager, !remote && kept ? null : affected);
      if (argv && (declaredBuild || packageScripts === undefined || packageScripts?.build || (manager.name === 'pnpm' && manager.workspace))) {
        if (!keepStep) { enter('build'); enterStep(stepLabelFor('build', !remote)); }
        const failed = await runChecked('build', argv, remote
          ? () => remoteStep('build', argv, undefined, { network: true })
          : () => { const resolved = resolvePnpmArgv(argv, env, true); return child('build', resolved.command, resolved.args, { env: resolved.env }); });
        if (failed) return failed;
      }
    }
    if (!remote) {
      if (kept && !reused) {
        await writeFile(keptBaseBuildMarker(keptEntry!), `${new Date().toISOString()}\n`).catch(() => {});
        if (!needsExclusive) await releaseKeptLock();
      }
      localBuilt = true;
    }
  };
  let localReadyWait: Promise<void> | null = null;
  const ensureLocalReady = async (options?: { build?: boolean }) => {
    const wantBuild = options?.build !== false;
    if (localDepsReady && (!wantBuild || localBuilt)) return;
    while (localReadyWait) await localReadyWait;
    if (localDepsReady && (!wantBuild || localBuilt)) return;
    let done!: () => void;
    localReadyWait = new Promise<void>(resolve => { done = resolve; });
    try {
      const keepStep = remoteTrial !== null;
      await prepare();
      if (!boundary) await image({ keepStep });
      await installAndBuild({ remote: false, build: wantBuild, keepStep });
    } finally { localReadyWait = null; done(); }
  };
  const finishTests = async (...verdict: Parameters<typeof finish>) => {
    if (input.countProofs) {
      const proofGit: ChildRun = (command, args) => run(command, args, { timeoutMs: remaining() });
      if (remoteTrial) {
        const reports = new Map<string, string>();
        await input.countProofs({
          root: input.root, rev: input.mergeSha, scratch: '/tmp', git: proofGit,
          readReport: async report => reports.get(report) ?? null,
          runner: async (command, args) => {
            enterStep(stepLabelFor('tests: proof runner'));
            const reportArg = args.find(arg => arg.startsWith('--outputFile=') || arg.startsWith('--junitxml='));
            const reportPath = reportArg ? reportArg.slice(reportArg.indexOf('=') + 1) : '';
            const marker = `GY-PROOF-REPORT-${randomUUID()}`, start = `---${marker}-START---`, end = `---${marker}-END---`;
            const script = 'report="$1"; start="$2"; end="$3"; shift 3; if [ -n "$report" ]; then rm -f "$report"; fi; "$@"; status=$?; if [ -n "$report" ] && [ -f "$report" ]; then printf "\\n%s\\n" "$start"; cat "$report"; printf "\\n%s\\n" "$end"; fi; exit "$status"';
            const ran = await remoteStep('tests', ['/bin/sh', '-c', script, 'sh', reportPath, start, end, command, ...args]);
            if (reportPath) {
              const from = ran.out.indexOf(`${start}\n`);
              const to = from >= 0 ? ran.out.indexOf(`\n${end}`, from + start.length + 1) : -1;
              if (from >= 0 && to >= 0) reports.set(reportPath, ran.out.slice(from + start.length + 1, to));
            }
          },
        });
      } else {
        await input.countProofs({
          root: worktree, scratch: temporary!, git: proofGit,
          runner: async (command, args) => {
            enterStep('tests: proof runner');
            const ran = await child('tests', command, args);
            if (hostEnded(ran)) throw runnerFailure('tests', ran);
          },
        });
      }
    }
    return finish(...verdict);
  };
  // GY-3209: run a check beside its declared Compose services, tearing the project down afterwards.
  const withServices = async <T>(check: RepositoryTrialCheck, body: () => Promise<T>): Promise<T | { services: string }> => {
    if (!check.services?.length) return body();
    enterStep(`services: ${check.check}`);
    let started: CheckServices;
    try { started = await (input.services ?? startCheckServices)({ checkout: worktree, services: check.services, scratch: temporary!, env, key: input.key ?? 'trial', timeoutMs: remaining() }); }
    catch (error) {
      const fault = await networkPoolFault(error, env);
      if (fault) throw fault;
      const why = `the services of check ${check.check} did not start: ${errorMessage(error)}`;
      log.push(why);
      return { services: why };
    }
    const outer = { env, wrapper };
    try {
      env = { ...env, ...checkServiceVariables(check.services) };
      wrapper = boundary(started.network);
      const [command, ...args] = tcpAcceptProbe(check.services.map(({ service, port }) => ({ host: service, port })), Math.min(120_000, remaining()));
      const ready = await child('tests', command!, args);
      if (hostEnded(ready)) throw runnerFailure('tests', ready);
      if (!ready.ok) return { services: `the services of check ${check.check} accepted no TCP connection: ${ready.out.trim().slice(-300)}` };
      return await body();
    } finally { ({ env, wrapper } = outer); await started.close(); }
  };
  const remoteTrialReady = async (checkLabel: string): Promise<boolean> => {
    if (!remoteTrial) return false;
    const fresh = (await readHostsFor(remoteTrial.transport)([remoteTrial.host]))[1];
    if (!fresh || fresh.away || !underHeatLimit(fresh) || !underLoadLimit(fresh)) {
      const why = !fresh ? 'away' : fresh.away ? (fresh.reason ?? 'away') : !underHeatLimit(fresh) ? `too hot (${fresh.sensor ? `${fresh.sensor} ` : ''}${fresh.celsius}°C, limit ${fresh.limit}°C)` : overloadedHostReason(fresh);
      log.push(`[remote] check ${checkLabel} runs on this machine: ${remoteTrial.host} is ${why}`);
      if (fresh && isOverloadedHost(fresh)) input.onTiming?.(`placement: skipped ${remoteTrial.shortHost} (${overloadedHostReason(fresh)})`, 0);
      return false;
    }
    remoteTrial.reading = fresh;
    return true;
  };
  // GY-3645: run a Compose-service check without selection whole on a ready compute host, else fall back locally.
  const onHost = async (check: RepositoryTrialCheck): Promise<Ended | null> => {
    const here = (reason: string, from: readonly string[] = []) => {
      log.push(`[remote] check ${check.check} runs on this machine: ${reason}`);
      for (const host of from) input.onHostCheck?.({ check: check.check, host, fallback: reason.slice(0, 500) });
      return null;
    };
    const runCheckOnHost = async (session: ReturnType<typeof remoteShardSession>, hostName: string, stepHost: string, hostCores: number): Promise<Ended | null> => {
      try {
        enterStep(`tests: ${check.check} on ${stepHost}`);
        const services = check.services!.map(({ service, port }) => ({ service, port }));
        const probe = tcpAcceptProbe(services.map(({ service, port }) => ({ host: service, port })), 120_000);
        const ended = await session.check(hostName, { file: check.services![0]!.file, services, cpus: Math.max(1, hostCores),
          argv: ['/bin/sh', '-c', `${probe.map(shellQuote).join(' ')} && exec ${check.argv.map(shellQuote).join(' ')}`] });
        input.onHostCheck?.({ check: check.check, host: hostName });
        for (const { step, ms } of ended.steps) input.onTiming?.(`${step}: ${check.check} on ${hostName}`, ms);
        log.push(`[remote] check ${check.check} ran on ${hostName}: ${ended.steps.map(({ step, ms }) => `${step} ${stepSeconds(ms)}`).join(', ')}`, `$ [${hostName}] ${check.argv.join(' ')}\n${ended.out}`);
        return { ok: ended.status === 0, out: ended.out, status: ended.status, signal: null, cause: undefined };
      } catch (error) {
        if (error instanceof HostDroppedError) {
          if (/CPU sensor|too hot/i.test(error.reason)) await recordHeat('check', 1, [error.host]);
          return here(error.message, [error.host]);
        }
        if (isTimedOut(error)) throw timeoutError('tests');
        throw error;
      }
    };
    if (remoteTrial?.reading.compose) {
      if (!await remoteTrialReady(check.check)) return null;
      return runCheckOnHost(remoteTrial.session, remoteTrial.host, remoteTrial.shortHost, remoteTrial.reading.cores);
    }
    const hosts = input.remote?.hosts ?? await shardHosts();
    if (!hosts.length) return here('no compute host is added');
    const transport = input.remote?.transport ?? shardSshSession(run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    try {
      const readHosts = readHostsFor(transport);
      const initial = (await readHosts(hosts)).slice(1);
      const readings = await rereadHotHosts(initial, async named => (await readHosts(named)).slice(1), {
        delayMs: input.remote?.heatRereadMs, sleep: input.remote?.heatSleep, eligible: reading => Boolean(reading.compose), signal: input.signal,
      });
      session = openRemoteSession(transport, readings);
      const host = readings.filter(reading => readyHost(reading) && reading.compose)
        .sort((a, b) => Number(supportsCheckImages(b.verbs)) - Number(supportsCheckImages(a.verbs)) || realFreeCores(b) - realFreeCores(a))[0];
      if (!host) {
        const hotHosts = readings.filter(reading => !reading.away && reading.compose && !underHeatLimit(reading)).map(reading => reading.name);
        if (hotHosts.length) await recordHeat('check', 1, hotHosts);
        return here(`no host is ready (${readings.map(reading => `${reading.name}: ${reading.away ? reading.reason ?? 'away' : !reading.compose ? 'no Docker Compose plugin: install docker-compose-plugin there' : isOverloadedHost(reading) ? overloadedHostReason(reading) : reading.reason ?? 'too hot'}`).join('; ')})`, readings.map(reading => reading.name));
      }
      return await runCheckOnHost(session, host.name, host.name, host.cores);
    } finally { await (session ? session.close() : transport.close()); }
  };
  const onThisMachine = input.localSlot ? (await import('../master/verification-slots.js')).sharedHeavyJob(input.localSlot, { strictOnly: true }) : <T>(part: () => Promise<T>) => part();
  const withRestoredOverlay = async <T>(files: readonly string[], releaseLock: boolean, body: () => Promise<T>): Promise<T> => {
    if (!files.length) return body();
    await ensureLocalReady({ build: true });
    await gitAt(worktree, ['restore', '--source', input.e2eFrom!, '--staged', '--worktree', '--', ...files]);
    try { return await body(); }
    finally {
      try { await gitAt(worktree, ['restore', '--source', input.mergeSha, '--staged', '--worktree', '--', ...files]); }
      finally { if (releaseLock) await releaseKeptLock(); }
    }
  };
  const runChecks = async (checks: RepositoryTrialCheck[]): Promise<TrialRun> => {
    if (input.e2eProofs?.length && !e2eDone) {
      enter('tests');
      enterStep(stepLabelFor('tests: e2e'));
      const overlay = kept ? e2eOverlay : await diffFromE2e(localPrepared ? worktree : input.root, ['e2e/', 'tests/']);
      const cpuBefore = cpu.sample();
      const here = async (proofs: readonly string[]) => {
        if (!proofs.length) return [];
        return withLocalFallbackSlot(async () => {
          await ensureLocalReady({ build: true });
          return containerTrialE2e({
            worktree, mergeSha: input.mergeSha, proofs, env, wrapper, origins: input.e2eOrigins,
            networkWrapper: boundary, runDirectory: input.runDirectory,
            scratch: temporary ?? checkout!.directory, budgetMs: remaining(), run, log: line => log.push(line),
          }).catch(async error => { throw await networkPoolFault(error, env) ?? error; });
        });
      };
      const runE2e = () => withRestoredOverlay(overlay, needsExclusive && !proofOverlay.length, async () => {
        const hosts = overlay.length ? [] : remoteTrial ? [remoteTrial.host] : (input.remote?.hosts ?? await shardHosts());
        const hostable: string[] = [], stay: string[] = [];
        for (const proof of hosts.length ? input.e2eProofs! : []) (await hostableTrialCase(worktree, proof.slice(4), localPrepared ? undefined : gitShow) ? hostable : stay).push(proof);
        if (!hostable.length) return await here(input.e2eProofs!);
        const [remote, local] = await Promise.all([
          trialE2eOnHosts({ root: input.root, commit: input.mergeSha, baseTip: input.baseTip, proofs: hostable, run, deadline, image: runImage, hosts, read: input.remote?.read, heatRereadMs: input.remote?.heatRereadMs, heatSleep: input.remote?.heatSleep, signal: input.signal })
            .catch(error => { log.push(`[remote] e2e cases run on this machine: ${errorMessage(error)}`); return { cases: [], here: hostable, faults: [] }; }),
          here(stay),
        ]);
        e2eShare = { cases: input.e2eProofs!.length, remote: remote.cases.length };
        for (const entry of remote.cases) log.push(`[remote] ${entry.proof} ran on ${entry.host}`);
        for (const fault of remote.faults) log.push(`[remote] host fault: ${fault}; it runs on this machine`);
        local.push(...await here(remote.here));
        const order = new Map(input.e2eProofs!.map((proof, index) => [proof, index]));
        return [...remote.cases, ...local].sort((a, b) => (order.get(a.proof) ?? 0) - (order.get(b.proof) ?? 0));
      });
      const ran = overlay.length ? await withLocalFallbackSlot(runE2e) : await runE2e();
      const failures = ran.filter(entry => entry.failed);
      cpu.finish(stepLabel, cpuBefore, failures.length > 0 && failures.every(entry => /timed?\s*out|did not answer .* within \d+s|timeout/i.test(entry.failingStep ?? '')), line => log.push(line));
      const host = ran.find(entry => entry.hostFailure);
      if (host && !ran.some(entry => entry.executed && entry.failed)) throw runnerFailure('tests', { ok: false, out: '', status: null, signal: null, cause: `e2e case ${host.case}: ${host.failingStep}` });
      e2e.push(...ran.filter(entry => !entry.hostFailure).map(entry => entry.failingStep ? { ...entry, failingStep: entry.failingStep.slice(0, 1000) } : entry));
      e2eDone = true;
    }
    const edited = kept ? proofOverlay : await editedProofFiles(localPrepared ? worktree : input.root);
    if (!edited.length) return testChecks(checks);
    return withLocalFallbackSlot(() => withRestoredOverlay(edited, needsExclusive, () => testChecks(checks, true)));
  };
  const testChecks = async (checks: RepositoryTrialCheck[], localOnly = false): Promise<TrialRun> => {
    if (!checks.length) {
      if (!nodePackage) return finishTests('pass', { passed: 0, failed: [], files: 0 });
      enter('tests');
      log.push(noTestCheckConfigured);
      return finishTests('pass', { passed: 0, failed: [noTestCheckConfigured], files: 0 });
    }
    enter('tests');
    const failed: string[] = [], groups: TrialGroup[] = [], checkResults: Record<string, 'pass' | 'fail'> = {};
    let passed = 0, files = 0, runnerExit: number | null = 0;
    let detail: { failingCase?: string | null; timedOut?: boolean } | undefined, failingOutput: string | undefined;
    let slowest: { file: string; durationMs: number } | undefined;
    const requestedChecks = new Set((input.checkProofs ?? []).map(proof => proof.slice('check:'.length)));
    const boundFiles = input.files ?? input.changedFiles;
    const withMeta = (verdict: TrialRun): TrialRun => ({
      ...verdict, ...(slowest ? { slowest } : {}), ...(Object.keys(checkResults).length ? { checks: checkResults } : {}),
    });
    const covers = (check: RepositoryTrialCheck) => !!check.selection && boundFiles.some(file => new RegExp(check.selection!.pattern).test(file));
    const viaRunner = (boundFiles.length > 0 || input.boundOnly === 'tests') && !checks.some(covers);
    const failServices = (name: string, why: string) => { checkResults[name] = 'fail'; failed.push(name); detail = { failingCase: why }; runnerExit = null; };
    for (const check of checks) {
      if (check.paths && !touchesPaths(input.changedFiles, check.paths) && !requestedChecks.has(check.check)) continue;
      if (input.boundOnly && !requestedChecks.has(check.check) && !covers(check) && !(viaRunner && !check.selection && (check.check === 'test' || check.argv.includes('test')))) continue;
      if (check.selection) {
        const selected = await withServices(check, () => runSelected(check, localOnly));
        if ('services' in selected) { failServices(check.check, selected.services); break; }
        passed += selected.tests.passed; files += selected.tests.files;
        failed.push(...selected.tests.failed); groups.push(...(selected.groups ?? []));
        runnerExit = selected.runnerExit ?? null;
        if (selected.slowest && selected.slowest.durationMs > (slowest?.durationMs ?? -1)) slowest = selected.slowest;
        checkResults[check.check] = failed.length ? 'fail' : 'pass';
        if (failed.length) return withMeta(await finishTests('pass', { passed, failed, files }, runnerExit, groups, selected.logTail));
        continue;
      }
      files++;
      const useRemoteCheck = !localOnly && !!remoteTrial && !check.services?.length && await remoteTrialReady(check.check);
      enterStep(stepLabelFor(`tests: ${check.check}`, localOnly || !useRemoteCheck));
      const ran = useRemoteCheck
        ? await remoteStep('tests', check.argv, undefined, { network: true })
        : (!localOnly && check.services?.length ? await onHost(check) : null) ?? await withLocalFallbackSlot(async () => { await ensureLocalReady({ build: true }); return withServices(check, () => onThisMachine(() => child('tests', check.argv[0]!, check.argv.slice(1)))); });
      if ('services' in ran) { failServices(check.check, ran.services); break; }
      if (hostEnded(ran)) throw runnerFailure('tests', ran);
      if (!ran.ok) {
        checkResults[check.check] = 'fail';
        const parsed = repositoryCheckFailure(ran.out);
        failed.push(...(parsed.files.length ? parsed.files : [check.check]));
        detail = { failingCase: parsed.firstCase, timedOut: parsed.timedOut };
        failingOutput = log.at(-1);
        runnerExit = exitCode(ran);
        break;
      }
      checkResults[check.check] = 'pass';
      passed++;
    }
    const logTail = failingOutput && log.join('\n').length > tailLength ? failureTail([failingOutput]) : tail();
    return withMeta(await finishTests('pass', { passed, failed, files }, runnerExit, groups.length ? groups : undefined, logTail, detail));
  };
  const runSelected = async (check: RepositoryTrialCheck, localOnly = false): Promise<Pick<TrialRun, 'tests' | 'runnerExit' | 'groups' | 'logTail' | 'slowest'>> => {
    const result = (tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail = tail()) => ({ tests, runnerExit, groups, logTail });
    const strategy = check.selection!, selector = checkCommandArgv(strategy.command)!, pattern = new RegExp(strategy.pattern);
    const select = async () => {
      const selectorArgs = selector.slice(1);
      const selectorIndex = input.baseTip && !input.selectorApproved ? selectorArgs.findIndex(arg => !arg.startsWith('-') && /\.(?:[cm]?js|ts)$/.test(arg)) : -1;
      const selectorScript = selectorIndex >= 0 ? selectorArgs[selectorIndex] : undefined;
      const narrow = input.key !== gateTrialKey && !input.rerun;
      const selectionEnv = input.baseTip ? { GRAPHYARD_SELECTION_BASE: input.baseTip, ...(narrow ? { GRAPHYARD_SELECTION_IMPORTERS: '1' } : {}) } : undefined;
      let baseSelectorCache: string | null | undefined;
      const readBaseSelector = async () => baseSelectorCache !== undefined ? baseSelectorCache : (baseSelectorCache = await gitShowAt(input.baseTip!, selectorScript!).catch(() => null));
      const runSelectorRemotely = !!remoteTrial && !localOnly && !(selectorScript && await (async () => {
        const baseSelector = await readBaseSelector();
        return baseSelector !== null && await gitShow(selectorScript).catch(() => null) !== baseSelector;
      })());
      const selection = runSelectorRemotely
        ? await remoteStep('selection', [selector[0]!, ...selectorArgs, ...input.changedFiles], selectionEnv, { network: true })
        : await withLocalFallbackSlot(async () => {
            await ensureLocalReady({ build: false });
            let selectorDirectory: string | null = null;
            if (selectorScript) {
              const baseSelector = await readBaseSelector();
              if (baseSelector !== null) {
                const segments = selectorScript.split('/').filter(part => part && part !== '.');
                let safeInTree = segments.length > 0;
                for (let depth = 1; safeInTree && depth <= segments.length; depth++) {
                  const info = await lstat(join(worktree, ...segments.slice(0, depth))).catch(() => null);
                  safeInTree = !!info && !info.isSymbolicLink() && (depth < segments.length ? info.isDirectory() : info.isFile());
                }
                if (!(safeInTree && await readFile(join(worktree, ...segments), 'utf8').catch(() => null) === baseSelector)) {
                  selectorDirectory = await mkdtemp(join(temporary!, 'selector-'));
                  for (let depth = 0; depth < segments.length; depth++) {
                    const sourceDirectory = join(worktree, ...segments.slice(0, depth)), targetDirectory = join(selectorDirectory, ...segments.slice(0, depth));
                    await mkdir(targetDirectory, { recursive: true });
                    if (!(await lstat(sourceDirectory).catch(() => null))?.isDirectory()) continue;
                    for (const entry of await readdir(sourceDirectory).catch(() => [] as string[])) if (entry !== segments[depth]) await symlink(join(sourceDirectory, entry), join(targetDirectory, entry));
                  }
                  const copiedSelector = join(selectorDirectory, ...segments);
                  await writeFile(copiedSelector, baseSelector, 'utf8');
                  selectorArgs[selectorIndex] = copiedSelector;
                }
              }
            }
            try {
              return await child('selection', selector[0]!, [...selectorArgs, ...input.changedFiles], selectionEnv ? { wrapper: unqueued, env: { ...env, ...selectionEnv } } : { wrapper: unqueued });
            } finally {
              if (selectorDirectory) await rm(selectorDirectory, { recursive: true, force: true }).catch(() => {});
            }
          });
      if (hostEnded(selection)) throw runnerFailure('selection', selection);
      if (!selection.ok) return null;
      const counts = narrow ? selectionCounts(selection.out.split('\n')[0] ?? '') : null;
      let selected = selection.out.split('\n').map(line => line.trim()).filter(line => pattern.test(line));
      if (counts) {
        const all = (await gitRoot(['ls-tree', '-r', '--name-only', input.mergeSha]).catch(() => '')).split('\n').filter(line => pattern.test(line)).length;
        await recordTestSelection(input.root, { ...counts, ...(all ? { all } : {}), key: input.key, files: selected }).catch(() => {});
      }
      const cached = dependencies
        ? cachedPasses(caches, localPrepared ? testResultKeys(worktree, selected, dependencies) : testResultKeysFromGit(input.root, input.mergeSha, selected, dependencies))
        : new Set<string>();
      if (cached.size) {
        log.push(`test-result cache: ${cached.size} file(s) passed in an earlier trial with the same content, imports and dependencies, so they are not run again: ${[...cached].join(', ')}`);
        selected = selected.filter(file => !cached.has(file));
      }
      return { selected, cached };
    };
    const given = input.files?.filter(file => pattern.test(file));
    const reruns = given && (given.length || !input.files!.length);
    let chosen = reruns ? { selected: given, cached: new Set<string>() } : input.selections?.get(check.check);
    if (!chosen) {
      enter('selection');
      enterStep(stepLabelFor('selection'));
      chosen = await select() ?? undefined;
      if (!chosen) return result({ passed: 0, failed: [strategy.command], files: 0 });
      input.selections?.set(check.check, chosen);
    }
    const { selected, cached } = chosen;
    let files = selected;
    try { if (input.selectFiles && !reruns) files = await input.selectFiles(selected, remaining()); }
    catch (error) {
      if (isTimedOut(error)) throw timeoutError('selection');
      throw runnerFailure('selection', endedOf(error, output(error)));
    }
    const counted = new Set([...files, ...cached]).size;
    if (dependencies) testCache = { cached: testCache.cached + counted - files.length, ran: testCache.ran + files.length };
    if (!files.length) return result({ passed: counted, failed: [], files: counted });
    enter('tests');
    enterStep(stepLabelFor('tests'));
    const cores = cpu.cores();
    const wholeRemote = remoteTrial && !localOnly ? remoteTrial : null;
    const hosts = localOnly ? [] : wholeRemote ? [wholeRemote.host] : (input.remote?.hosts ?? await shardHosts());
    const transport = wholeRemote ? wholeRemote.transport : hosts.length ? shardSshSession(run) : undefined;
    const readHosts = transport ? readHostsFor(transport, cores, input.remote?.hostsFile) : null;
    const freshWholeReading = wholeRemote ? ((await readHosts!([wholeRemote.host]))[1] ?? wholeRemote.reading) : null;
    if (wholeRemote && freshWholeReading) wholeRemote.reading = freshWholeReading;
    const initialReadings = wholeRemote
      ? [{ name: hostname(), cores, busy: 0, steal: 0, celsius: null, limit: Infinity, away: false }, wholeRemote.reading]
      : hosts.length ? await readHosts!(hosts) : [];
    const readings = wholeRemote || !hosts.length
      ? initialReadings
      : [initialReadings[0]!, ...(await rereadHotHosts(initialReadings.slice(1), async named => (await readHosts!(named)).slice(1), { delayMs: input.remote?.heatRereadMs, sleep: input.remote?.heatSleep, signal: input.signal }))];
    const overloaded = readings.slice(1).filter(isOverloadedHost);
    for (const reading of overloaded) {
      const reason = overloadedHostReason(reading);
      reading.reason ??= reason;
      log.push(`[remote] skipped ${reading.name}: ${reason}`);
    }
    const remoteLanes = readings.slice(1).filter(readyHost).reduce((sum, reading) => sum + Math.floor(realFreeCores(reading)), 0);
    const fileTexts = new Map<string, Promise<string>>();
    const readTestFile = (file: string) => {
      let text = fileTexts.get(file);
      if (!text) fileTexts.set(file, text = localPrepared ? readFile(join(worktree, file), 'utf8') : gitShow(file));
      return text;
    };
    const split = await splitLocalOnlyTests(files, readTestFile,
      hosts.length ? { remoteBrowser: () => trialImageHasBrowser(runImage ?? trialImage(), run) } : {});
    if (split.browserLocalOnly) log.push('browser tests stay on this machine: the trial image lacks a browser');
    const durations = await checkoutDurations(localPrepared ? worktree : null, input.root, strategy.durations, { baseTip: input.baseTip, mergeSha: input.mergeSha, selectorApproved: input.selectorApproved, run });
    const browserSet = new Set((await Promise.all(files.map(async file => isBrowserTestFile(file, await readTestFile(file).catch(() => '')) ? file : null))).filter((file): file is string => file !== null));
    const shards: string[][] = [], pinned: boolean[] = [], load: boolean[] = [], browser: boolean[] = [];
    for (const pool of [{ files: split.remoteable, lanes: wholeRemote ? Math.max(1, remoteLanes || trialShardLanes(cores)) : trialShardLanes(cores) + remoteLanes, local: false }, { files: split.localOnly, lanes: trialShardLanes(cores), local: true }]) {
      const loadFiles = pool.files.filter(isLoadTestFile).sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const browserFiles = pool.files.filter(file => !isLoadTestFile(file) && browserSet.has(file)).sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const regularFiles = pool.files.filter(file => !isLoadTestFile(file) && !browserSet.has(file));
      for (const file of loadFiles) { shards.push([file]); pinned.push(pool.local); load.push(true); browser.push(false); }
      for (const file of browserFiles) { shards.push([file]); pinned.push(pool.local); load.push(false); browser.push(true); }
      for (const group of input.groupSize === undefined ? shardTestFiles(regularFiles, pool.lanes, durations) : groupTestFiles(regularFiles, input.groupSize)) { shards.push(group); pinned.push(pool.local); load.push(false); browser.push(false); }
    }
    const slots = await import('../master/verification-slots.js');
    const slotsDirectory = input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
    const { lanes, breadth } = trialShardBreadth(wholeRemote ? wholeRemote.reading.cores : cores, shards.length, wholeRemote ? null : await trialAffordableFiles(input.memory));
    const skippedOverloaded = overloaded.map(reading => `${machineName(reading.name)} (load ${reading.busy} on ${reading.cores} cores)`);
    input.onTiming?.(`tests: ${lanes} lanes, breadth ${breadth}${skippedOverloaded.length ? `; skipped overloaded ${skippedOverloaded.join(', ')}` : ''}`, 0);
    const settledShards: ({ group: TrialGroup; entries: string[]; unattributed: TrialRunnerError | null; passed: string[]; records: string; machine: string; durationMs: number; finishedAt: number } | undefined)[] = [];
    const localMachine = machineName(readings[0]?.name ?? hostname());
    let stopped: unknown = null, outputShown = false;
    const dropped = new Map<string, HostDroppedError>();
    const session = wholeRemote ? wholeRemote.session : hosts.length
      ? openRemoteSession(transport, readings, { silenceMs: input.remote?.silenceMs, silencePollMs: input.remote?.silencePollMs, hostsFile: input.remote?.hostsFile, readHost: async target => (await readHosts!([target]))[1] ?? null, onLog: onRemoteLog })
      : null;
    const shard = async (index: number, remote?: string) => {
      const group = shards[index]!, entries: string[] = [];
      try {
        const argv = (list: string, records: string) => [...check.argv.slice(1), ...input.reporter?.args ?? [], '--files-from', list, '--durations', records, `--test-concurrency=${breadth}`, `--file-timeout=${trialFileTimeoutMs}`];
        const shardAt = now();
        let tests: Ended, recordText: string, verdictError: string | undefined, shardDurationMs = 0, shardFinishedAt = shardAt;
        try {
          if (remote) {
            const held = !wholeRemote && slotsDirectory ? await slots.takeHostSlot(slotsDirectory, remote, `${slots.testMergeLabel(input.key ?? input.mergeSha.slice(0, 12))} shard ${index + 1}`, setting(slots.projectVariable)) : null;
            if (!wholeRemote && slotsDirectory && !held) throw new HostBusyError(remote);
            const cpus = Math.max(breadth, Math.floor(readings[hosts.indexOf(remote) + 1]?.cores ?? 0));
            const ended = await session!.run(remote, index, group, (list, records) => [check.argv[0]!, ...argv(list, records)], cpus).finally(() => held?.release());
            entries.push(`$ [${remote}] ${check.argv.join(' ')} (shard ${index + 1})\n${ended.out}`);
            tests = { ok: ended.ok, out: ended.out, status: ended.status, signal: null, cause: undefined };
            recordText = ended.records; verdictError = ended.verdictError;
          } else {
            await ensureLocalReady({ build: !wholeRemote });
            const list = join(checkout!.directory, `tests-${index + 1}.txt`), records = join(checkout!.directory, `tests-${index + 1}.jsonl`);
            await writeFile(list, `${group.join('\n')}\n`);
            tests = await onThisMachine(() => child('tests', check.argv[0]!, argv(list, records), { entries }));
            recordText = await readFile(records, 'utf8').catch(() => '');
          }
        } finally {
          shardFinishedAt = now();
          shardDurationMs = Math.max(0, shardFinishedAt - shardAt);
          input.onTiming?.(`tests: shard ${index + 1}${remote ? ` on ${remote}` : ''}`, shardDurationMs);
        }
        input.reporter?.output(tests.out);
        const recorded = runnerRecords(recordText);
        const namedByRecords = recorded.filter(record => !record.passed && group.includes(record.file)).map(record => record.file);
        const reportedPassing = recorded.filter(record => record.passed && group.includes(record.file)).map(record => record.file);
        const failing = verdictError ? [verdictError] : [...new Set(namedByRecords.length ? namedByRecords : tests.ok ? [] : failingFilesInLog(tests.out, group))];
        const passed = verdictError || (!tests.ok && !failing.length) ? [] : tests.ok && !failing.length ? group : reportedPassing.filter(file => !failing.includes(file));
        settledShards[index] = { group: { files: group, status: tests.status, signal: tests.signal, failed: failing }, entries, passed, records: recordText,
          machine: remote ? machineName(remote) : localMachine, durationMs: shardDurationMs, finishedAt: shardFinishedAt,
          unattributed: !tests.ok && !failing.length ? runnerFailure('tests', tests, group, recorded.filter(record => group.includes(record.file)).length) : null };
        const ended = settledShards.filter(shard => shard !== undefined), slowest = slowestFile(ended.map(shard => shard.records).join('\n'));
        const shown = !outputShown || !tests.ok;
        outputShown = true;
        input.onStep?.(stepLabel, { tests: { passed: cached.size + ended.reduce((sum, shard) => sum + shard.passed.length, 0), failed: new Set(ended.flatMap(shard => shard.group.failed)).size, files: counted, ...(slowest ? { slowest } : {}) },
          ...(shown ? { output: maskSecrets(entries.join('\n')).slice(-4000) } : {}) });
      } catch (error) {
        if (error instanceof HostBusyError) throw error;
        if (error instanceof HostDroppedError) { if (!dropped.has(error.host)) dropped.set(error.host, error); throw error; }
        log.push(...entries);
        stopped ??= isTimedOut(error) ? timeoutError('tests') : error;
      }
    };
    const release = wholeRemote ? async () => {} : await declareTrialFiles(slotsDirectory, input.key ?? input.mergeSha.slice(0, 12), lanes * breadth);
    try {
      const hostShare = (host: string) => wholeRemote ? Infinity : slotsDirectory ? slots.hostShardRoom(slotsDirectory, host) : Infinity;
      const local: PlacedHost<string> = { name: readings[0]?.name ?? 'local', room: lanes, reading: readings[0] ?? { name: 'local', cores, busy: 0, steal: 0, celsius: null, limit: Infinity, away: false } };
      const placed = [local, ...hosts.map((host, index) => {
        const reading = readings[index + 1]!;
        if (!underLoadLimit(reading)) return { name: host, remote: host, reading, room: 0 };
        const byCores = Math.max(wholeRemote ? 1 : 0, Math.floor(realFreeCores(reading) / breadth));
        const byShare = reading.share ? Math.min(reading.share.shardsTotal, Math.max(reading.share.shards, Math.min(Math.max(0, reading.share.shardsTotal - reading.share.shardsOthers), byCores))) : byCores;
        return { name: host, remote: host, reading, room: Math.min(byShare, hostShare(host)) };
      })];
      const placement = await (async () => {
        if (!wholeRemote) return runShardsOnHosts({ count: shards.length, hosts: placed, breadth, pinned, load, browser, stopped: () => stopped !== null, run: (host, index) => shard(index, host.remote) });
        const remoteIndices = shards.map((_, index) => index).filter(index => !pinned[index]);
        const localIndices = shards.map((_, index) => index).filter(index => pinned[index]);
        const ran: string[] = [], droppedHosts = new Set<string>();
        let queuedWhileIdle = 0;
        const runLocalSubset = async (indices: number[], build: boolean) => {
          if (!indices.length) return;
          await withLocalFallbackSlot(async () => {
            await ensureLocalReady({ build });
            const res = await runShardsOnHosts({ count: indices.length, hosts: [local], breadth, load: indices.map(index => load[index]!), browser: indices.map(index => browser[index]!), stopped: () => stopped !== null, run: (_host, pos) => shard(indices[pos]!) });
            indices.forEach((shardIndex, pos) => { if (res.ran[pos]) ran[shardIndex] = res.ran[pos]!; });
          });
        };
        const runRemotePool = async () => {
          if (!remoteIndices.length) return;
          const res = await runShardsOnHosts({ count: remoteIndices.length, hosts: [{ ...local, room: 0 }, ...placed.slice(1)], breadth, load: remoteIndices.map(index => load[index]!), browser: remoteIndices.map(index => browser[index]!), stopped: () => stopped !== null, run: (host, pos) => shard(remoteIndices[pos]!, host.remote) });
          queuedWhileIdle += res.queuedWhileIdle;
          for (const host of res.dropped) droppedHosts.add(host);
          const unfinished: number[] = [];
          remoteIndices.forEach((shardIndex, pos) => { if (settledShards[shardIndex]) ran[shardIndex] = res.ran[pos] ?? wholeRemote.host; else if (stopped === null) unfinished.push(shardIndex); });
          await runLocalSubset(unfinished, true);
        };
        await Promise.all([runRemotePool(), runLocalSubset(localIndices, false)]);
        return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...droppedHosts] };
      })();
      const fileDurations: { file: string; durationMs: number }[] = [];
      let lastShard: LastShardTiming | undefined, lastFinishedAt = -Infinity;
      for (let index = 0; index < settledShards.length; index++) {
        const settled = settledShards[index];
        if (!settled) continue;
        const shardFiles: { file: string; durationMs: number }[] = [];
        for (const record of durationRecords(settled.records)) {
          fileDurations.push(record);
          if (settled.group.files.includes(record.file)) shardFiles.push(record);
        }
        if (settled.finishedAt > lastFinishedAt || (settled.finishedAt === lastFinishedAt && settled.durationMs > (lastShard?.durationMs ?? -1))) {
          lastFinishedAt = settled.finishedAt;
          shardFiles.sort((a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file));
          lastShard = { shard: index + 1, machine: settled.machine, durationMs: Math.round(settled.durationMs), files: Object.fromEntries(shardFiles.map(entry => [entry.file, Math.round(entry.durationMs)])) };
        }
      }
      if (fileDurations.length && !input.rerun && !input.localSlot) await recordTrialTimings(input.root, { at: new Date().toISOString(), run: input.key === gateTrialKey ? 'release check' : 'merge trial', commit: input.mergeSha,
        files: Object.fromEntries(fileDurations.map(entry => [entry.file, Math.round(entry.durationMs)])), ...(lastShard ? { lastShard } : {}) }).catch(() => {});
      if (input.onMetrics) {
        const shardsPerHost: Record<string, number> = {};
        for (const host of placement.ran) { const name = host === 'local' ? hostname() : host; shardsPerHost[name] = (shardsPerHost[name] ?? 0) + 1; }
        input.onMetrics({ shardsPerHost, hostTemperatures: readings.length ? Object.fromEntries(readings.map(reading => [reading.name, reading.celsius])) : {}, fileDurations });
      }
      if (hosts.length) {
        const hotHosts = [
          ...readings.slice(1).filter(reading => !reading.away && !underHeatLimit(reading)).map(reading => reading.name),
          ...[...dropped.entries()].filter(([, error]) => /CPU sensor|too hot/i.test(error.reason)).map(([name]) => name),
        ];
        if (hotHosts.length) {
          const fallbackShards = placement.ran.filter((name, index) => name === local.name && !pinned[index]).length;
          if (fallbackShards > 0) await recordHeat('shard', fallbackShards, [...new Set(hotHosts)]);
        }
        await recordRemoteShardRun(input.root, { ...(input.localSlot ? { label: input.localSlot } : {}), at: new Date().toISOString(), wallMs: Math.max(0, now() - startedAt), shards: placement.ran.length, remote: placement.ran.filter(name => name !== local.name).length, ...(e2eShare ? { e2e: e2eShare } : {}),
          queuedWhileIdle: placement.queuedWhileIdle, host: local.name, celsius: local.reading.celsius,
          hosts: readings.map(reading => ({ name: reading.name, away: reading.away || placement.dropped.includes(reading.name), reason: dropped.get(reading.name)?.reason ?? reading.reason, celsius: reading.celsius, freeCores: Math.round(realFreeCores(reading) * 10) / 10 })) }).catch(() => {});
      }
    } finally { await release(); if (!wholeRemote) await session?.close(); }
    const ran = settledShards.filter(shard => shard !== undefined);
    for (const shard of ran) log.push(...shard.entries);
    log.push(...[...dropped.values()].map(error => `[remote] ${error.message}; its shard runs on another host`));
    if (stopped instanceof TrialTimeoutError) throw timeoutError('tests');
    if (stopped !== null) throw stopped;
    const groups = ran.map(shard => shard.group);
    const passedFiles = ran.flatMap(shard => shard.passed);
    if (dependencies && passedFiles.length) {
      const keys = localPrepared ? testResultKeys(worktree, passedFiles, dependencies) : testResultKeysFromGit(input.root, input.mergeSha, passedFiles, dependencies);
      await recordPasses(caches, [...keys.values()]).catch(() => {});
    }
    const failingOutput = ran.filter(shard => shard.group.failed.length).map(shard => shard.entries.at(-1)!);
    const unattributed = ran.find(shard => shard.unattributed)?.unattributed ?? null;
    const failed = [...new Set(groups.flatMap(group => group.failed))];
    if (!failed.length && unattributed) throw unattributed;
    const allRecords = ran.map(shard => shard.records).join('\n');
    if (!failed.length && strategy.durations) await refreshDurations(input.root, strategy.durations, allRecords, files).catch(() => {});
    const worst = groups.find(group => group.status !== 0), slowest = slowestFile(allRecords);
    return { ...result({ passed: Math.max(0, counted - failed.length), failed, files: counted }, worst ? exitCode({ status: worst.status, signal: worst.signal, cause: undefined }) : 0, groups,
      failingOutput.length && log.join('\n').length > tailLength ? failureTail(failingOutput) : tail()), ...(slowest ? { slowest } : {}) };
  };
  const runBody = async (): Promise<TrialRun> => {
    const early = await scan() ?? await installAndBuild({ remote: remoteTrial !== null });
    if (early) return early;
    let preMerge: TrialCheckDeclaration[] | null = null;
    if (await holds('graphyard.json')) {
      const declared = declaredPreMerge(remoteTrial ? await gitShow('graphyard.json') : await readFile(join(worktree, 'graphyard.json'), 'utf8'));
      if ('refusal' in declared) {
        log.push(declared.refusal);
        return finish('pass', { passed: 0, failed: ['graphyard.json'], files: 0 }, null, undefined, undefined, { failingCase: declared.refusal });
      }
      preMerge = declared.preMerge;
    }
    const checks = repositoryTrialChecks({ preMerge, scripts: packageScripts, manager: { test: testArgv(manager, affected), run: manager.name === 'pnpm' ? pnpm(manager.version, 'run') : ['npm', 'run'] } });
    if (input.only === undefined) return await runChecks(checks);
    const named = checks.find(entry => entry.check === input.only);
    if (!named) throw new Error(`No pre-merge check named ${input.only}; this head declares: ${checks.map(entry => entry.check).join(', ') || 'none'}`);
    const { paths: _paths, ...only } = named;
    return await runChecks([only]);
  };
  const closeRemoteTrial = async () => {
    const activeRemote = remoteTrial as { session: ReturnType<typeof remoteShardSession> } | null;
    if (activeRemote) { await activeRemote.session.close().catch(() => {}); remoteTrial = null; }
  };
  const trial = async (): Promise<TrialRun> => {
    try {
      if (input.trialHost) {
        const prepared = await prepareRemote();
        if (typeof prepared === 'object') return prepared;
        if (prepared) {
          try { return await runBody(); }
          catch (error) {
            if (!(error instanceof HostDroppedError)) throw error;
            log.push(`[remote] trial host ${remoteTrial!.host} dropped (${error.reason}); falling back to this machine`);
            await closeRemoteTrial();
          }
        }
      }
      return await withLocalFallbackSlot(async () => {
        await prepare();
        return await image() ?? await runBody();
      });
    } catch (error) {
      if (error instanceof TrialTimeoutError || error instanceof TrialRunnerError || trialOverloadFault(error)) throw error;
      log.push(`trial checkout failed: ${errorMessage(error)}`);
      if (isTimedOut(error) || now() >= deadline) throw timeoutError();
      throw error;
    }
  };
  const cpu = trialCpuMonitor(input.cpu, input.cores);
  let settled: { verdict: TrialRun } | { error: unknown };
  try { settled = { verdict: await trial() }; } catch (error) { settled = { error }; } finally {
    cpu.close();
    closeStep();
    await closeRemoteTrial();
    const activeFallback = localFallbackSlot as HeldSlot | null;
    if (activeFallback) { activeFallback.release(); localFallbackSlot = null; }
  }
  const setAttemptContext = (error: unknown) => { if (typeof error === 'object' && error) attemptContext.set(error, { phase, phases: enter() }); };
  if ('error' in settled) setAttemptContext(settled.error);
  if (guarded && lookupPoisoned(guarded)) { settled = { error: new TrialEnvironmentError(guarded) }; setAttemptContext(settled.error); }
  const failures: { directory: string; cause: unknown }[] = [];
  for (const directory of [temporary, home, place]) if (directory) await clear(directory).catch(cause => { failures.push({ directory, cause }); });
  const activeCheckout = checkout as Awaited<ReturnType<typeof allocateSessionCheckout>> | null;
  if (activeCheckout) await (input.remove ?? removeSessionCheckout)(input.root, input.base, activeCheckout.directory, input.run).catch(cause => { failures.push({ directory: activeCheckout.directory, cause }); });
  await releaseKeptLock();
  await releaseKeptUse();
  const failure = failures[0];
  if (failure) {
    const outcome = 'verdict' in settled ? `the trial itself answered build ${settled.verdict.build}, ${settled.verdict.tests.failed.length} failing test file(s)` : `the trial itself failed: ${errorMessage(settled.error)}`;
    const cleanup = new TrialCleanupError(failure.directory, 'verdict' in settled ? settled.verdict : null, failure.cause, outcome);
    setAttemptContext(cleanup);
    throw cleanup;
  }
  if ('error' in settled) throw settled.error;
  return settled.verdict;
}
