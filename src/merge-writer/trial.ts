import { trialCpuMonitor, trialOverloadFault, type TrialCpuReading } from './trial-cpu.js';
// Concern: the merge writer's trial merge — the exact merge commit of a head onto main, and its build and affected tests in a credential-free checkout.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { availableParallelism, constants, homedir, hostname, tmpdir } from 'node:os';
import { benchHost, localBenchKey } from '../hosts.js';
import { basename, delimiter, dirname, join, relative, isAbsolute, resolve } from 'node:path';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { allocateSessionCheckout, defaultWorktreeRootMinFreeGb, removeSessionCheckout, removeTree, verifyWorktreeRoot, volatileFilesystem, type FilesystemProbe } from '../install/worktree-root.js';
import { isolatedTestEnvironment, npmCiEnvironment } from '../cli/test-isolation.js';
import { affectedPackages, buildArgv, buildStepFailure, declaredBuildArgv, declaredBuildArgvFromText, installArgv, packageManager, pnpm, testArgv, type PackageManager } from '../package-manager.js';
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
import { HostBusyError, HostDroppedError, readShardHosts, recordHeatFallback, rereadHotHosts, shardSshSession, type ShardSshSession, runShardsOnHosts, realFreeCores, recordRemoteShardRun, remoteShardSession, shardHosts, hostableTrialCase, trialE2eOnHosts, splitLocalOnlyTests, trialImageHasBrowser, underHeatLimit, type HostReading, type PlacedHost } from './remote-shards.js';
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

/** What an upward lookup from a fixture resolves first: a directory holding one of these shadows the fixture's own. */
export const trialLookupEntries = ['node_modules', '.git', 'package.json'] as const;
/**
 * The suite's own durable temporary root (shared with its durableTestTmpdir): short and on disk. It is the trial's fallback so the suite never runs under the
 * session directory: a tmpdir three levels deep in the managed root is what pushed unix sockets
 * past the kernel's 108-byte `sun_path` (listen EINVAL) and typed launch lines past
 * `launchCommandLimit`, and that failed main's own fifteen registry and confinement files on every
 * base run once two empty stray .git directories had poisoned /tmp and the coordinator's tmpdir
 * alike (GY-2954).
 */
export const durableTemporaryRoot = (home = homedir()) => join(home, '.gy', 'tmp');
/**
 * Where a trial's temporary directory and short checkout may go, in order: the platform's own, then
 * the coordinator's, then the suite's short durable root (GY-2954), and only when every one of
 * them is lookup-poisoned does the trial fall back to its session directory.
 */
export const trialTemporaryRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', own, durableTemporaryRoot(home)])];
/** Whether `directory` or a folder above it, the filesystem root included, holds an entry an upward lookup would resolve. */
export function lookupPoisoned(directory: string, exists: (path: string) => boolean = existsSync): boolean {
  for (let at = directory; ; at = dirname(at)) {
    if (trialLookupEntries.some(entry => exists(join(at, entry)))) return true;
    if (dirname(at) === at) return false;
  }
}
/**
 * The folder the trial's own temporary directory is made in (GY-1565): the first root no stray
 * node_modules, .git or package.json sits in or above, else the trial's session directory. The
 * host's shared /tmp is not CI's empty one: vishrog's /tmp/node_modules is what
 * the worktree reclaim test's upward install lookup found first, so its dependency mirror
 * shared nothing. The directory stays short, as CI's is: a socket path or a typed launch line the
 * suite builds under it has a length bound. A root clean when chosen is checked again once the
 * trial ends (`TrialEnvironmentError`): no point-in-time check keeps a shared folder clean.
 */
export const trialTemporaryRoot = (sessionDirectory: string, roots: readonly string[] = trialTemporaryRoots(), exists: (path: string) => boolean = existsSync,
  volatile: (path: string) => string | null = volatileFilesystem) =>
  roots.find(root => exists(root) && !volatile(root) && !lookupPoisoned(root, exists)) ?? sessionDirectory;
/**
 * GY-3332: the temporary root trials use on this host, for doctor: a memory-backed root is passed over
 * (a trial's scratch would compete with workers for RAM, and a tmpfs smaller than the disk floor
 * would hold every start forever), and the chosen one fails when its volume is too small ever to keep the floor free.
 */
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
/**
 * Where a trial's short checkout may go (GY-2020): a short folder on disk in the coordinator's home,
 * made on demand. Never /tmp, /var/tmp or the tmpdir: the suite treats a checkout under any of them
 * as a test fixture (seven self-upgrade tests failed every trial on a host whose /tmp is a tmpfs and
 * whose loop unit's TMPDIR is /var/tmp), and no service override is needed to keep it out.
 */
export const trialCheckoutRoots = (home = homedir()): string[] => [join(home, '.gy', 'trials')];
/** The folders a trial's checkout never goes under (GY-2020): /tmp, /var/tmp, the process tmpdir and the suite's durable root (GY-2954) — every temporary root, since the suite treats a checkout under any of them as a test fixture. */
export const trialExcludedRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', '/var/tmp', own, durableTemporaryRoot(home)])];
const within = (path: string, root: string) => { const to = relative(root, path); return to === '' || !to.startsWith('..') && !isAbsolute(to); };
/**
 * The folder a trial's short checkout is made in (GY-1565, GY-2020): the first of `roots` under none
 * of `excluded` that passes the managed worktree root's own guard (`verifyWorktreeRoot`: durable
 * storage, not a tmpfs, with `minFreeBytes` free), so a checkout and its `npm ci` tree never fill a
 * memory-backed volume, is made if missing, and that no stray node_modules, .git or package.json sits
 * in or above (`lookupPoisoned`), so a module the checkout's own install lacks never resolves upward
 * into a stray tree; null when none does, and the checkout stays in the managed session directory.
 * Each root's leftovers are taken back (`reclaimTrialCheckouts`) beside the choice — awaited only
 * when the space check fails, so they are re-measured once gone — so a crashed checkout that left
 * the volume short never keeps its own space from being reclaimed, and never delays the checkout (GY-2963).
 */
export async function trialCheckoutRoot(roots: readonly string[], minFreeBytes: number, probe?: FilesystemProbe, excluded: readonly string[] = trialExcludedRoots(),
  reclaim: (root: string) => Promise<string[]> = reclaimTrialCheckouts): Promise<string | null> {
  for (const root of roots) {
    if (excluded.some(temporary => within(root, temporary))) continue;
    try {
      // GY-2963: a crashed trial's leftover is taken back beside this choice, never before it — the
      // taking-back starts here and is awaited only when the space check fails, so removing a prior
      // trial's whole installed tree (the eleven minutes of GY-101's queue wait) never delays this
      // trial's checkout, and a checkout that left the volume short still never keeps its space from
      // being measured (GY-2020).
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
/** This process's trial checkouts whose removal failed (GY-2020): kept marked as its own, and taken back by the next trial though it lives. */
const abandonedTrialCheckouts = new Set<string>();
/**
 * Takes back the short checkouts a crashed trial left in `root` (GY-2020): a `gy-c` directory here
 * whose owner marker names a process that is gone, or
 * one this process failed to remove (`clearTrialCheckout`), is removed, with its marker, before the
 * next trial makes its own. Best effort: nothing here fails a trial. The disk headroom step
 * (GY-3122) takes back a crashed trial's temporary and home directories the same way, by `prefixes`.
 */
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
/**
 * Removes a trial's short checkout directory (GY-2020). Its owner marker goes only once the directory
 * has: a removal that fails keeps the marker and is remembered as abandoned, and the next trial
 * (or any trial once this process is gone) takes it back. The failure is rethrown.
 */
export async function clearTrialCheckout(directory: string, remove: (path: string) => Promise<void> = removeTree): Promise<void> {
  try { await remove(directory); } catch (error) { abandonedTrialCheckouts.add(directory); throw error; }
  await rm(tempOwnerMarker(directory), { force: true }).catch(() => {});
}
/**
 * The name prefix of a trial's temporary directory. It stays this short, as CI's /tmp is
 * (`mainworks-trial-` lengthened master-agent-envs' and master-loop-resilience's launch lines past
 * their bound).
 */
export const trialTemporaryPrefix = 'gy-t';
/**
 * The name prefix of the short directory a trial's checkout is made in, beside its temporary one
 * (GY-1565). The managed session directory's path (~/.local/share/graphyard/worktrees/<repo>/
 * mainworks-trial-<key>-<sha>-<id>/checkout, 116 bytes on vishrog) put the launch lines
 * master-agent-envs and master-loop-resilience type past `launchCommandLimit`, which CI's
 * 37-byte checkout never reaches: two of GY-1535's ten shadow-only-fails. The session directory
 * still holds the trial's lists and records, and is removed and reclaimed as before.
 */
export const trialCheckoutPrefix = 'gy-c';
/**
 * GY-3589, GY-3640: a commit's kept built tree — one entry per commit under the trial's worktree
 * root, named by the commit's full sha. The first caching pass on a commit checks it out, installs
 * and builds it once; every later pass on that commit — a rerun of failing tests, a base pass, the
 * release check — runs in that tree without installing or building again, and a
 * pass that arrives while the first still builds waits for it. The entry is a link to a short
 * directory beside the trial checkouts (`keptBuildPlacePrefix`; the entry itself when no short root
 * is free). `<entry>.built` marks a tree whose install and build both passed, `<entry>.lock` is held
 * by the pass building it, and each pass using it holds `<entry>.use-<id>`. The `keptBuildLimit`
 * most recently used idle trees stay; older ones are taken back.
 */
const keptBaseBuildPrefix = 'mainworks-base-build-';
const keptBuildPlacePrefix = 'gy-b';
export const keptBuildLimit = 4;
/** The kept built tree's entry for commit `sha` under the trial worktree root `base`. */
export const keptBaseBuild = (base: string, sha: string) => join(base, `${keptBaseBuildPrefix}${sha.toLowerCase()}`);
/** Sibling marker: the kept tree's install and build both passed, so a later pass may run in it. */
export const keptBaseBuildMarker = (directory: string) => `${directory}.built`;
/** The commit a kept-tree entry under the trial worktree root names: its entry, built marker, lock, use or an owner marker of one. */
export const keptBaseBuildSha = (name: string): string | null =>
  new RegExp(`^${keptBaseBuildPrefix}([0-9a-f]{40})(?:\\.built|(?:\\.lock|\\.use-[0-9a-f-]+)(?:\\.owner)?)?$`).exec(name)?.[1] ?? null;
const ownerLive = async (directory: string) => { const owner = await readTempOwner(directory).catch(() => null); return !owner || !tempOwnerGone(owner); };
/** The live uses of the kept tree `entry` other than `own`; a use whose pass is gone is removed. */
async function keptBuildUses(entry: string, own: string | null = null): Promise<string[]> {
  const live: string[] = [];
  for (const name of await readdir(dirname(entry)).catch(() => [] as string[])) {
    const use = join(dirname(entry), name);
    if (!name.startsWith(`${basename(entry)}.use-`) || name.endsWith('.owner') || use === own) continue;
    if (await ownerLive(use)) live.push(use);
    else { await rm(use, { recursive: true, force: true }).catch(() => {}); await rm(tempOwnerMarker(use), { force: true }).catch(() => {}); }
  }
  return live;
}
/**
 * GY-3679: commit `sha`'s kept built tree, held for a preview that serves it, or null when no trial
 * left one built and idle. Held by a `.use-<id>` marker owned by this process until `release`, so no
 * pass takes the tree back or mutates it while the preview serves it.
 */
export async function useKeptBaseBuild(base: string, sha: string): Promise<{ tree: string; release(): Promise<void> } | null> {
  const entry = keptBaseBuild(base, sha), lock = `${entry}.lock`;
  if (!existsSync(keptBaseBuildMarker(entry))) return null;
  const use = `${entry}.use-${randomUUID()}`;
  await mkdir(use); await writeTempOwner(use);
  const release = async () => { await rm(use, { recursive: true, force: true }); await rm(tempOwnerMarker(use), { force: true }); };
  // A pass that took the tree back, or holds it to rebuild or overlay it, leaves nothing to serve.
  if (!existsSync(keptBaseBuildMarker(entry)) || existsSync(lock) && await ownerLive(lock)) { await release(); return null; }
  return { tree: await realpath(entry), release };
}
/**
 * The mode of a trial's own temporary directory (GY-1639): sticky, as CI's /tmp is, so a suite that
 * holds `tmpdir()` to the sticky-shared-parent rule (the runner executor’s attested cases)
 * sees the parent CI gives it, yet private to this account, so nothing else can plant a lookup entry
 * in it. mkdtemp's own 0700 is not sticky: every merged head failed runner-executor on it.
 */
export const trialTemporaryMode = 0o1700;
/**
 * The variables that point the trial child's temporary files at `directory`, turbo's cache among them
 * (GY-3229): in a linked worktree turbo otherwise writes the main checkout's `.turbo/cache`, which
 * the trial and worker verification mount read-only.
 */
export const trialTemporaryVariables = (directory: string) => ({ TMPDIR: directory, TMP: directory, TEMP: directory, TURBO_CACHE_DIR: join(directory, 'turbo') });

/**
 * A trial's verdict. `runnerExit` is how the test runner process ended: its exit status, 128 plus the
 * signal number when a signal ended it, -1 when it could not be started or outgrew the capture, and
 * null (or absent, from a trial stub) when no runner ran: a failed install or build, a failed
 * selection, or an empty one.
 */
export interface TrialRun {
  build: 'pass' | 'fail'; tests: { passed: number; failed: string[]; files: number }; durationMs: number; logTail: string; runnerExit?: number | null; groups?: TrialGroup[];
  /** GY-3599: the test file that ran longest, from the runner's records, for the Task page; absent when no record named one. */
  slowest?: { file: string; durationMs: number };
  /** How long each phase took (GY-1832), so the slow one is named; absent only from a trial stub. */
  phases?: TrialPhaseDurations;
  /** The attempts before this one that reached no verdict (GY-1832): a verdict on the retry carries the first attempt's outcome. */
  retried?: TrialNoVerdict[];
  /**
   * GY-2960: the first failing case a repository check's output named (node:test / TAP), so the
   * refusal reason can name it beside the failing files; absent when the check named none.
   */
  failingCase?: string;
  /**
   * GY-2960: the check's named failures are only test time-outs (browser tests under load): the
   * refusal still fails the head but says `timed out` so the operator can tell load from regression.
   */
  timedOut?: boolean;
  /** GY-2965: how every bound E2E case ran against the served head; present when the item names e2e: proofs. */
  e2e?: TrialE2eCase[];
  /** GY-3837: each declared preMerge check that ran in this trial and whether it passed or failed. */
  checks?: Record<string, 'pass' | 'fail'>;
  /** GY-3639: of the selected test files, how many an earlier trial's pass served and how many ran; present when any was selected under the cache. */
  testCache?: { cached: number; ran: number };
}
/** A trial's phases, in order (GY-1832): the checkout and its install, the build, the test selection, the test run. */
export const trialPhases = ['install', 'build', 'selection', 'tests'] as const;
export type TrialPhase = typeof trialPhases[number];
export type TrialPhaseDurations = Record<TrialPhase, number>;
/**
 * How a trial that reached no verdict ended (GY-1832): it outran its deadline, a runner child was
 * cancelled from outside (`trialCancelSignals`), or the host failed it (a runner exit naming no
 * test, a child the host could not start, a poisoned temporary root, a checkout that could not be
 * made or removed). Each names the phase it was in and why, and none is pending.
 */
export type TrialNoVerdictOutcome = 'timeout' | 'cancelled' | 'host-failure';
export interface TrialNoVerdict { outcome: TrialNoVerdictOutcome; phase: TrialPhase; reason: string; phases: TrialPhaseDurations }
/** The signals that end a runner child as cancelled rather than failed: a stop, an interrupt or a hangup sent from outside the trial. */
const trialCancelSignals: readonly string[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
/** GY-3099: a trial the merge writer stopped because a head it carries was refused or replaced; it is never retried and its heads stay queued. */
export class TrialCancelledError extends Error {
  constructor(readonly reason: string) { super(`The trial was cancelled: ${reason}`); this.name = 'TrialCancelledError'; }
}
/** How many times a trial that reached no verdict is tried again before its outcome is final (GY-1832). */
const trialRetries = 1;
/** One runner process of a trial (GY-1548): the files it ran, how it ended, and the failing files its records or log named. */
interface TrialGroup { files: string[]; status: number | null; signal: string | null; failed: string[] }
/**
 * How many test files one runner process of a trial runs at most (GY-1548). A full selection of
 * 486 files in one `node --test` process outgrew the child runner's 16 MiB output capture, so the
 * runner was killed with every file passing and the verdict named only the declared test runner.
 */
export const trialTestGroupSize = 40;
/** The groups a selection runs in when a caller fixes the group size: its own order, cut every `size` files, so every file runs once and a failing group is a short list. */
export function groupTestFiles(files: readonly string[], size = trialTestGroupSize): string[][] {
  const bound = Math.max(1, Math.floor(size)), groups: string[][] = [];
  for (let at = 0; at < files.length; at += bound) groups.push(files.slice(at, at + bound));
  return groups;
}
export { trialShardLanes };
/**
 * The lanes a trial's shards run in and each runner's test concurrency (GY-1832): `trialShardLanes`
 * lanes, never more than the shards, each at its share of the cores. A shard's own
 * `--test-concurrency` overrides the declared test runner's memory-derived breadth, so where the
 * host's memory is read the files in flight across every lane stay within `affordableFiles` (what
 * that memory affords beyond its floor and recovery margin, `bytesPerSuiteFile` a file): fewer
 * files per runner first, then fewer lanes, never below one of each. An unread host is sized by
 * its cores alone.
 */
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
/**
 * The files the host's memory affords a trial's shards at once (GY-1832), or null when it cannot be
 * read: available memory less the floor and the recovery margin, `bytesPerSuiteFile` a file. Files
 * other runs declared on the host's verification slots are not deducted (GY-3184): available memory
 * already shows what running suites hold, and a worker's declaration taken again cut a trial to one lane.
 */
export async function trialAffordableFiles(read?: () => Promise<HostMemoryReading | null>): Promise<number | null> {
  const resources = await import('../master/host-memory.js'), { bytesPerSuiteFile } = await import('../master/verification-slots.js');
  const reading = await (read ?? resources.readHostMemory)();
  if (!reading) return null;
  return Math.floor((reading.availableBytes - resources.hostMemoryFloor(reading.totalBytes) - resources.memoryRecoveryMarginBytes) / bytesPerSuiteFile);
}
/** Declare trial breadth through the same kernel-owned reservation as ordinary suites. */
export async function declareTrialFiles(directory: string | undefined, key: string, files: number): Promise<() => Promise<void>> {
  if (!(files >= 1) || !directory || !existsSync(directory)) return async () => {};
  try {
    const { acquireVerificationSlot, declarationSlot } = await import('../master/verification-slots.js');
    const held = await acquireVerificationSlot({ directory, slots: 1000, firstSlot: declarationSlot,
      label: `merge trial ${key}`, files: Math.floor(files) });
    return async () => held.release();
  } catch { /* the trial runs as it would have; only the budget sharing is lost */ }
  return async () => {};
}
/**
 * The shards a selection runs in (GY-1832): as many as the lanes, never more than the files, and
 * never fewer than keep every shard within `size` files (one runner process per shard, so none
 * outgrows the capture, GY-1548). Files go longest first, by the merge's own timing baseline
 * (`durations`, the declared timing baseline; a file it lacks counts as its median file),
 * each onto the shard with the least time so far that has room, as CI's `--shard` does, and each
 * shard keeps its files longest first. Every file runs once; the split is deterministic.
 */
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
/** Where a passing trial saves its per-file durations (GY-3542): beside the install's other local state, never in a checkout. */
export const refreshedDurationsPath = (root: string, path: string) => join(stateDirectory(root), basename(path));
const durationsIn = (text: string): Record<string, number> => { try { const files = (JSON.parse(text) as { files?: unknown } | null)?.files; return files && typeof files === 'object' ? files as Record<string, number> : {}; } catch { return {}; } };
/** The timings a trial plans its shards from: the base commit's baseline when selectorApproved is false (GY-3635) or the merge's own baseline in its checkout when approved, under what passing trials on this install measured since; `{}` when neither exists. */
const checkoutDurations = async (worktree: string, root: string, path?: string, options?: { baseTip?: string; selectorApproved?: boolean; run?: ChildRun }): Promise<Record<string, number>> => {
  if (!path) return {};
  const baselinePromise = options?.baseTip && !options.selectorApproved && options.run
    ? Promise.resolve(options.run('git', ['-C', root, 'show', `${options.baseTip}:${path}`])).then(text => durationsIn(String(text)), () => ({}))
    : readFile(join(worktree, path), 'utf8').then(durationsIn, () => ({}));
  const refreshedPromise = readFile(refreshedDurationsPath(root, path), 'utf8').then(durationsIn, () => ({}));
  return Object.assign({}, ...await Promise.all([baselinePromise, refreshedPromise]));
};
/** A passing trial's durations for the files it ran (`ran`), from its runner records, laid over those saved before. */
async function refreshDurations(root: string, path: string, records: string, ran: readonly string[]): Promise<void> {
  const file = refreshedDurationsPath(root, path), files = durationsIn(await readFile(file, 'utf8').catch(() => ''));
  for (const line of records.split('\n')) {
    try { const record = JSON.parse(line) as { file?: unknown; durationMs?: unknown }; if (typeof record.file === 'string' && typeof record.durationMs === 'number' && ran.includes(record.file)) files[record.file] = record.durationMs; } catch { /* not a record */ }
  }
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, `${JSON.stringify({ files }, null, 2)}\n`);
  await rename(temporary, file);
}
/** The file that ran longest among the runner's per-file records (GY-3599); null when they name none. */
export function slowestFile(records: string): { file: string; durationMs: number } | null {
  let slowest: { file: string; durationMs: number } | null = null;
  for (const line of records.split('\n')) {
    try { const record = JSON.parse(line) as { file?: unknown; durationMs?: unknown }; if (typeof record.file === 'string' && typeof record.durationMs === 'number' && record.durationMs > (slowest?.durationMs ?? -1)) slowest = { file: record.file.slice(0, 300), durationMs: Math.round(record.durationMs) }; } catch { /* not a record */ }
  }
  return slowest;
}
/**
 * GY-3599: a trial's test counts so far, as each test shard's end reports them while the trial runs:
 * of every file the trial runs, those that have passed and those that have failed so far, and the
 * file that has run longest so far.
 */
interface TrialCounts { passed: number; failed: number; files: number; slowest?: { file: string; durationMs: number } }
/** GY-3599: what a trial sends beside its step as each test shard ends: its counts so far, and what it printed so far. */
export interface TrialStepReport { output?: string; tests?: TrialCounts }
/** How much of a failing runner child's output its diagnostic record keeps: enough to read the exit, little enough for one daemon action. */
export const runnerDiagnosticTailLength = 1200;
/**
 * A trial that outran `timeoutMs` measures the host, not the merge: it is no verdict, so runTrial
 * rejects with this (the phase it was in and the log so far) instead of answering a fail.
 */
export class TrialTimeoutError extends Error {
  constructor(readonly phase: 'install' | 'build' | 'selection' | 'tests', readonly durationMs: number, readonly logTail: string) {
    super(`The trial timed out during its ${phase} after ${Math.round(durationMs / 1000)}s`);
    this.name = 'TrialTimeoutError';
  }
}
/**
 * A runner child that ended without naming a failing test (GY-1548): a test group whose process
 * exited non-zero or on a signal while its records and log name no failing file, or an install or
 * build child a signal ended or the host could not start. That measures the host or the runner,
 * not the merge, so it is no verdict: runTrial rejects with this, carrying the exit status or
 * signal, the phase, the files of the failing group (how many of them finished, by the runner's
 * records), the last `runnerDiagnosticTailLength` characters of that child's output, and the
 * trial merge sha. The child ran under `trialEnvironment`, so the tail holds no credential.
 */
export class TrialRunnerError extends Error {
  constructor(readonly phase: 'install' | 'build' | 'selection' | 'tests', readonly status: number | null, readonly signal: string | null, readonly files: string[], readonly finished: number, readonly outputTail: string, readonly mergeSha: string, readonly durationMs: number) {
    super(`The trial's ${phase} runner exited (${signal ? `signal ${signal}` : `status ${status ?? 'unknown'}`}) naming no failing test${files.length ? `; ${finished} of its ${files.length} file(s) finished` : ''}`);
    this.name = 'TrialRunnerError';
  }
}
/**
 * GY-3229: a trial step failed writing a read-only file system — a host or checkout-layout fault,
 * not the head's. It reaches no verdict and is not retried; the control plane records it as the
 * item's one blocker (server/merge-record.ts) and the queue holds the head until it is unblocked.
 */
export class TrialReadOnlyError extends Error {
  constructor(phase: string, readonly path: string) {
    super(`${readOnlyTrialBlocker}: the trial's ${phase} could not write ${path}. This is a host or checkout-layout fault, not the head's: make it writable, then unblock the item`);
    this.name = 'TrialReadOnlyError';
  }
}
/**
 * GY-3249: a trial step that could not fetch from an external host, on its rerun too — the trial
 * host's network, not the head's. It reaches no verdict and is not retried: the head is neither
 * refused nor reworked, and the loop reports the fault upstream (daemon/control-plane.ts).
 */
export const trialHostFaultPrefix = 'Trial-host fault';
export class TrialHostFaultError extends Error {
  /** `host` the fetch failed from; null for a launcher that gave up waiting on the host's load (GY-3332), whose `reading` names why. */
  constructor(readonly phase: string, readonly host: string | null, reading?: string) {
    super(host ? `${trialHostFaultPrefix}: the trial's ${phase} step could not fetch from ${host}, rerun included; this is the trial host's network, not the head's`
      : `${trialHostFaultPrefix}: the trial's ${phase} step could not start its container: ${reading}; this is the trial host's load, not the head's`);
    this.name = 'TrialHostFaultError';
  }
}
/**
 * GY-3339: a trial step whose nested sandbox AppArmor denied — the trial host's AppArmor, not the
 * head's. Like a fetch fault it reaches no verdict, is not retried, and the loop reports it upstream.
 */
const trialSandboxFaultLead = `${trialHostFaultPrefix}: a nested sandbox could not start in the trial container`;
export class TrialSandboxFaultError extends Error {
  constructor(readonly phase: string, readonly line: string) {
    super(`${trialSandboxFaultLead} during the ${phase} step (${line}); this is the trial host's AppArmor, not the head's: ${trialAppArmorFix}`);
    this.name = 'TrialSandboxFaultError';
  }
}
/** Whether an error, or the message it crossed a process boundary as, is a nested-sandbox trial-host fault. */
export const trialSandboxFault = (error: unknown) => error instanceof Error && error.message.startsWith(trialSandboxFaultLead);
/** The host a trial-host fault names, from the error or the message it crossed a process boundary as; null for any other error. */
export const trialHostFaultHost = (error: unknown): string | null =>
  new RegExp(`^${trialHostFaultPrefix}: .* could not fetch from (\\S+), rerun included`).exec(error instanceof Error ? error.message : '')?.[1] ?? null;
/**
 * GY-3316: Docker refused the trial's network because leaked networks spent its address pools — the
 * trial host, not the head. Like a fetch fault it reaches no verdict and is not retried: the head
 * stays queued and the loop reports the fault, naming how many preview networks the host holds.
 */
export class TrialNetworkPoolError extends Error {
  constructor(readonly networks: number | null) {
    super(`${trialHostFaultPrefix}: Docker could not create the trial's network (${addressPoolsSpent}); ${networks ?? 'an unknown number of'} Mainworks preview networks are on the trial host`);
    this.name = 'TrialNetworkPoolError';
  }
}
/** The preview-network count a network-pool fault names, from the error or the message it crossed a process boundary as; null for any other error. */
export const trialNetworkPoolFault = (error: unknown): string | null =>
  new RegExp(`^${trialHostFaultPrefix}: Docker could not create the trial's network .*; (.+) Mainworks preview networks`).exec(error instanceof Error ? error.message : '')?.[1] ?? null;
/** `error` as a network-pool fault when Docker refused a network for spent address pools, else null. */
const networkPoolFault = async (error: unknown, env: Record<string, string>) => (error instanceof Error ? error.message : String(error)).includes(addressPoolsSpent)
  ? new TrialNetworkPoolError((error as { previewNetworks?: number | null }).previewNetworks ?? await previewNetworkCount(dockerEnvironment(env, { DOCKER_HOST: 'unix:///var/run/docker.sock' }))) : null;
const localHost = /^(?:localhost|127\.[\d.]+|0\.0\.0\.0|::1|\[::1\])$/i;
/**
 * The external host a failed step's output shows a network fetch failure to, or null: a resolver or
 * socket error (ENOTFOUND, EAI_AGAIN, ETIMEDOUT, ECONNRESET, ECONNREFUSED), a 'Failed to fetch', or
 * next/font crashing on what Google Fonts answered (the Huck trials of 11-10; its
 * validation errors stay the head's). The host is the one
 * the error names, else the URL nearest it; a loopback host is the build's own, never the trial host's.
 */
export function networkFaultHost(out: string): string | null {
  const flat = out.replace(ansiEscape, '');
  const marker = /\b(?:ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED)\b|Failed to fetch|An error occurred in `next\/font`\.[^]{0,120}?\bTypeError:/.exec(flat);
  if (!marker) return null;
  const named = /\b(?:ENOTFOUND|EAI_AGAIN)\s+([\w.-]+)|\b(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET)\s+([\w.-]+|\[[\da-f:]+\]):\d+/i.exec(flat);
  const nearest = [...flat.matchAll(/https?:\/\/([\w.-]+)/g)].sort((a, b) => Math.abs(a.index! - marker.index) - Math.abs(b.index! - marker.index))[0]?.[1];
  const host = named?.[1] ?? named?.[2] ?? (/Google Fonts|next\/font/.test(flat) ? 'fonts.googleapis.com' : nearest);
  return host && !localHost.test(host) ? host : null;
}
/** The path a 'Read-only file system' failure names in `out` — the quoted absolute path nearest the failure, for Node's EROFS names it after the phrase and turbo's wrapped report before it — or null when it names none. */
export function readOnlyPath(out: string): string | null {
  const flat = out.replace(ansiEscape, '').replace(/\n[ \t]*[|`]?(?:->)?[ \t]*/g, '');
  const at = flat.search(/read-only file system/i);
  if (at < 0) return null;
  const from = Math.max(0, at - 600), phraseFrom = at - from, phraseTo = phraseFrom + 'read-only file system'.length;
  return [...flat.slice(from, at + 300).matchAll(/[`'"](\/[^`'"\s]+)[`'"]/g)]
    .map(match => ({ path: match[1]!, distance: match.index! + match[0].length <= phraseFrom ? phraseFrom - (match.index! + match[0].length) : match.index! - phraseTo }))
    .sort((a, b) => a.distance - b.distance)[0]?.path ?? null;
}
/**
 * A trial directory could not be removed afterwards, so it is left behind: the session directory
 * under the managed root (the orphan reclaim removes it later), or the temporary or short checkout
 * directory, its owner marker dropped (GY-1565).
 * `directory` is the one that failed. The verdict the trial reached, if it reached one, rides
 * along so the failure is recorded beside it rather than in place of it.
 */
export class TrialCleanupError extends Error {
  constructor(readonly directory: string, readonly verdict: TrialRun | null, readonly cause: unknown, outcome: string) {
    super(`The trial checkout ${directory} was not removed (${cause instanceof Error ? cause.message : String(cause)}); ${outcome}`);
    this.name = 'TrialCleanupError';
  }
}
/**
 * The folder the trial's temporary directory was made in was clean when chosen but holds a stray
 * node_modules, .git or package.json in or above it once the trial ends (GY-1565): an upward lookup
 * from the trial may have resolved it, so whatever the trial answered measures the host, and it is
 * no verdict. The next trial chooses its root afresh.
 */
export class TrialEnvironmentError extends Error {
  constructor(readonly root: string) {
    super(`The trial's temporary root ${root} gained a node_modules, .git or package.json in or above it during the trial, so the trial's answer is no verdict`);
    this.name = 'TrialEnvironmentError';
  }
}
/** A repository without a declared or conventional test check never silently passes. */
export const noTestCheckConfigured = 'no test check configured';
export type TrialCheckDeclaration = Pick<GateCheck, 'check' | 'command' | 'paths' | 'selection' | 'services'>;
export type RepositoryTrialCheck = { check: string; argv: string[]; paths?: string[]; selection?: GateCheck['selection']; services?: GateCheck['services'] };
const touchesPaths = (files: readonly string[], paths: readonly string[]) =>
  files.some(file => paths.some(path => file === path || (path.endsWith('/') && file.startsWith(path))));
/** `npm run test` → `['npm','run','test']`; empty or whitespace-only commands yield null. */
const checkCommandArgv = (command: string): string[] | null => {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  return parts.length ? parts : null;
};
/**
 * The pre-merge checks a head's graphyard.json declares, or why the head's declaration is unusable:
 * malformed JSON, a check the delivery schema refuses, an empty selection command or a pattern that
 * is no regular expression. The trial refuses such a head naming the policy, never retries it.
 */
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
/** Declared checks, with the package manager's conventional scripts as the fallback. Build runs in its own phase. */
export function repositoryTrialChecks(input: {
  preMerge?: readonly TrialCheckDeclaration[] | null;
  scripts?: Record<string, unknown> | null;
  /** GY-3200: the package manager's test check and script runner; npm's unless named. */
  manager?: { test: string[]; run: string[] };
}): RepositoryTrialCheck[] {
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
export function trialTestGateStatus(root: string):
  | { configured: true; via: 'checks'; checks: string[] }
  | { configured: false; detail: typeof noTestCheckConfigured } {
  let preMerge: TrialCheckDeclaration[] | null = null, scripts: Record<string, unknown> | null = null;
  try {
    const delivery = (JSON.parse(readFileSync(join(root, 'graphyard.json'), 'utf8')) as { delivery?: { mergeGate?: { preMerge?: TrialCheckDeclaration[] } } }).delivery;
    preMerge = delivery?.mergeGate?.preMerge ?? null;
  } catch { /* absent or unreadable: fall through to package.json */ }
  try { scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? null; }
  catch { /* absent */ }
  const checks = repositoryTrialChecks({ preMerge, scripts });
  if (checks.length) return { configured: true, via: 'checks', checks: checks.map(entry => entry.check) };
  return { configured: false, detail: noTestCheckConfigured };
}
export interface TrialRunMetrics {
  shardsPerHost: Record<string, number>;
  hostTemperatures: Record<string, number | null>;
  fileDurations: { file: string; durationMs: number }[];
}
export interface RunTrialInput {
  /** GY-4160: provisions the trial image on this host when a step finds it missing (install/trial-image.ts `ensureTrialImage`); absent, the step only reruns. */
  ensureTrialImage?: () => Promise<void>;
  /** The coordinator checkout whose object store holds the merge commit. */
  root: string;
  /** The managed worktree root the trial checkout is made under. */
  base: string;
  mergeSha: string;
  /** The tip the merge was made on, where the base run of GY-1834 runs and after which the secret scan reads commits: a fast-forwarded head's first parent is its own earlier commit, never the tip. Absent, the merge commit's first parent. */
  baseTip?: string;
  changedFiles: readonly string[];
  timeoutMs: number;
  /** GY-3635: whether the candidate's changes to the test selector and timing baseline were approved in review; false/absent uses the base commit's copy. */
  selectorApproved?: boolean;
  /** GY-3418: keep the dependency image and test-result caches in the repository's git directory (the detached merge trial and batch gate do); absent, a trial caches nothing. */
  caches?: boolean;
  key?: string;
  /** GY-3750: a rerun of failing files or of proofs on the base tip, which neither narrows its selection nor counts as a trial's. */
  rerun?: boolean;
  /**
   * GY-3921: the reproduce-on-base rerun starts only the `check:` proofs' checks and those that run its
   * bound test files; `'tests'` says the item has unit proofs, whose files a check with no selection may run.
   */
  boundOnly?: boolean | 'tests';
  run?: ChildRun;
  /** GY-3787: the files a rerun runs, in place of a selection of its own. */
  files?: readonly string[];
  /** GY-3787: each check's selection, made by the first attempt that reached one and reused by every retry. */
  selections?: Map<string, { selected: string[]; cached: Set<string> }>;
  /** Add criterion files to a declared selector's output before sharding. */
  selectFiles?: (files: string[], timeoutMs: number) => Promise<string[]>;
  environment?: NodeJS.ProcessEnv;
  now?: () => number;
  /** GY-3343: the detached trial run's directory, where a serve command's whole output is kept. */
  runDirectory?: string;
  /** Removes the trial checkout afterwards; the managed-root removal unless a test injects one. */
  remove?: typeof removeSessionCheckout;
  /** The most files one runner process runs; `trialTestGroupSize` unless a test narrows it. A caller's own size cuts the selection in its order instead of sharding it by the timing baseline. */
  groupSize?: number;
  /** The host's CPUs the shards are sized to (GY-1832); `availableParallelism()` unless a test names a count. */
  cores?: number;
  /** Host counters around each step; tests can supply /proc/stat readings. */
  cpu?: () => TrialCpuReading | null;
  /** The host's memory the shards' files in flight are bounded by (GY-1832); `readHostMemory` unless a test names a reading. */
  memory?: () => Promise<HostMemoryReading | null>;
  /** How many times a trial that reached no verdict is tried again; `trialRetries` unless a test names another. */
  retries?: number;
  /** Called as each attempt starts, before it runs anything (GY-1832): a caller keeping attempt-scoped evidence starts it afresh. */
  onAttempt?: (attempt: number) => void;
  /** GY-2963: called at each step's start — checkout, install, build, selection, the tests, each repository check by name — so the merge writer records where the trial is. GY-3599: called again under the same step as each test shard ends, with the trial's counts so far and what it printed so far. */
  onStep?: (step: string, report?: TrialStepReport) => void;
  onTiming?: (step: string, durationMs: number) => void;
  /** GY-4198: one loop line when a remote shard is dropped for silence. */
  onLog?: (line: string) => void;
  /** GY-3099: aborting it kills the trial's install, build and test children and starts no more, rejecting with its reason (`TrialCancelledError`), never retried. */
  signal?: AbortSignal;
  /** Where the trial's temporary directory may go; `trialTemporaryRoots()` unless a test names others. */
  temporaryRoots?: readonly string[];
  /** Where the trial's short checkout may go; `trialCheckoutRoots()`, kept out of `trialExcludedRoots()`, unless a test names others, taken as named. */
  checkoutRoots?: readonly string[];
  /** The free space a short checkout's root must have, and how it is measured: the managed worktree root's default and probe unless given. */
  minFreeBytes?: number;
  probe?: FilesystemProbe;
  /**
   * GY-2009: the pinned gitleaks secret scan. Production runs `runSecretScan`; the test runner
   * skips it unless a test injects a scan (or `false` to force a skip outside the suite).
   */
  secretScan?: ((input: SecretScanInput) => Promise<SecretScanResult>) | false;
  /** GY-2965: the item's `e2e:` proofs; each binds e2e/cases/NAME.json, which the trial runs against the served head. */
  e2eProofs?: readonly string[];
  /** GY-3837: the item's `check:` proofs; each names a declared preMerge check that must run and pass in this trial. */
  checkProofs?: readonly string[];
  /**
   * GY-3267: the candidate whose bound cases run here (the base-tip run's): the files it adds — its new
   * cases and their specs — are laid over this checkout before the cases run, so a case new on the
   * candidate is run against the base tip and keeps its before screenshot.
   */
  e2eFrom?: string;
  /** GY-3982: the proof files the base-tip run takes from `e2eFrom` where the candidate edited them, so a case it adds to an existing file runs there. */
  candidateProofFiles?: readonly string[];
  /** GY-3296: case id → URL of the named app environment the batch gate provisioned for it; such a case runs against that URL. */
  e2eOrigins?: Record<string, string>;
  /** GY-3170: called once the repository's checks have answered, whatever they said, with the checkout still in place, so a caller can count proofs with the repository's own runner. */
  countProofs?: (checkout: { root: string; rev?: string; scratch: string; runner: (command: string, args: string[]) => Promise<unknown>; readReport?: (report: string) => Promise<string | null>; git: ChildRun }) => Promise<void>;
  /** GY-2997: paths every child that runs the merge's code — install, build, tests, the E2E serve — must not read (`trialHiddenPaths`); they run under `trialConfinement`. */
  hidden?: readonly string[];
  /** GY-3209: starts a check's declared Compose services; `startCheckServices` unless a test injects a fake. */
  services?: typeof startCheckServices;
  /** GY-3577: the merge trial's proof count: every test shard, on this machine or a host, runs with `args` before its file list, and its output goes to `output`. */
  reporter?: { args: readonly string[]; output: (out: string) => void };
  /** GY-3283: run only the declared check of this name, whatever paths it is limited to (a worker's `mainworks check NAME`). */
  only?: string;
  /** GY-3412: the hosts a selection's shards fan out to — those `mainworks host add` recorded unless a test names others — and how they are read. */
  remote?: { hosts: readonly string[]; read?: (hosts: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; transport?: ShardSshSession; heatRereadMs?: number; /** GY-3953: the heat reread's wait, a fake clock in tests. */ heatSleep?: (ms: number) => Promise<void>; /** GY-4198: silence bound before a quiet idle remote shard is dropped. */ silenceMs?: number; /** GY-4198: host CPU poll interval for quiet remote shards. */ silencePollMs?: number; /** GY-4198: hosts file whose directory holds shard cooldown markers. */ hostsFile?: string };
  /** GY-4176: the ready build machine this trial is placed whole on (checkout, install, build, scan, selection and shards), holding that machine's heavy-job slot; absent, runs on this machine. */
  trialHost?: string;
  /** GY-3704: a check with services ran on `host`, or fell back from it to this machine for `fallback` (at most 500 characters). */
  onHostCheck?: (entry: { check: string; host: string; fallback?: string }) => void;
  /** GY-3526: a worker verification's label: it holds a host heavy-job slot under it only while a test shard or check runs on this machine, never while its shards run on other hosts. */
  localSlot?: string;
  /** GY-3634: optional benchmark metrics callback receiving shards per host, host temperatures at start, and per-file durations. */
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
  const phases = context?.phases ?? { install: 0, build: 0, selection: 0, tests: 0 }, reason = (error instanceof Error ? error.message : String(error)).slice(0, 900);
  if (error instanceof TrialTimeoutError) return { outcome: 'timeout', phase: error.phase, reason, phases };
  if (error instanceof TrialCancelledError) return { outcome: 'cancelled', phase: context?.phase ?? 'tests', reason, phases };
  if (error instanceof TrialRunnerError) return { outcome: error.signal && trialCancelSignals.includes(error.signal) ? 'cancelled' : 'host-failure', phase: error.phase, reason, phases };
  return { outcome: 'host-failure', phase: context?.phase ?? 'install', reason, phases };
}
/** Every attempt of a trial that ended with `error` and reached no verdict, oldest first (GY-1832); one entry for an error no retry wrapped. */
export const trialAttempts = (error: unknown): TrialNoVerdict[] => (typeof error === 'object' && error ? attemptContext.get(error)?.attempts : undefined) ?? [trialNoVerdict(error)];
/**
 * GY-3159: attaches `attempts` to an error a detached trial run recorded and a watcher rebuilt, so
 * the trial's record carries every attempt the run made, exactly as an in-process trial's would.
 */
export function setTrialAttempts(error: unknown, attempts: TrialNoVerdict[]): void {
  if (typeof error !== 'object' || !error || !attempts.length) return;
  const last = attempts.at(-1)!;
  attemptContext.set(error, { ...(attemptContext.get(error) ?? { phase: last.phase, phases: last.phases }), attempts });
}

/**
 * The trial of a merge commit (`runTrialAttempt`), tried again once (`trialRetries`) when it
 * reaches no verdict (GY-1832): a timeout, a cancelled runner child or a host failure measures the
 * host, not the merge, so a fresh checkout and deadline get one more go. A verdict on the retry
 * carries the first attempt's outcome as `retried`. When the retry reaches none either, it rejects
 * with the last attempt's error, whose every attempt (`trialAttempts`) names its outcome, phase,
 * reason and phase times, so the trial's record is that outcome and never left pending. A checkout
 * that would not go after a verdict (TrialCleanupError with a verdict) is that verdict, not retried.
 */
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
        if (typeof error === 'object' && error) attemptContext.set(error, { ...(attemptContext.get(error) ?? { phase: attempts.at(-1)!.phase, phases: attempts.at(-1)!.phases }), attempts });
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
  const phases: TrialPhaseDurations = { install: 0, build: 0, selection: 0, tests: 0 };
  let phase: TrialPhase = 'install', phaseAt = startedAt;
  /** Closes the running phase's time and opens `next`'s; with no `next`, answers every phase's time so far. */
  const enter = (next: TrialPhase = phase) => { const at = now(); phases[phase] += Math.max(0, at - phaseAt); phase = next; phaseAt = at; return { ...phases }; };
  // GY-2963: the step the trial is in, reported to the caller at each start, and each step's
  // duration written into the trial's log, so a slow start is named by its slowest step.
  let stepLabel = 'checkout', stepAt = startedAt, stepClosed = false;
  const closeStep = () => {
    if (!stepClosed) input.onTiming?.(stepLabel, Math.max(0, now() - stepAt));
    stepClosed = true;
  };
  const stepSeconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;
  input.onStep?.(stepLabel);
  // GY-4053: an image send waiting for the host's image lock says so in the trial's status, then the step resumes.
  const imageWait = (reason: string | null) => {
    if (reason) log.push(`[remote] ${reason}`);
    input.onStep?.(reason ?? stepLabel);
  };
  const enterStep = (label: string) => {
    const at = now();
    log.push(`[step] ${stepLabel} took ${stepSeconds(at - stepAt)}`);
    closeStep();
    stepClosed = false;
    stepLabel = label;
    stepAt = at;
    input.onStep?.(label);
  };
  let checkout: Awaited<ReturnType<typeof allocateSessionCheckout>> | null = null;
  // A fresh, empty temporary directory made for this trial alone, and a short one its checkout goes in on a durable root
  // with room outside every temporary root (else the session directory's checkout), each removed with the session and marked as this process's.
  const roots = input.temporaryRoots ?? trialTemporaryRoots();
  let home: string | null = null, temporary: string | null = null, place: string | null = null, worktree = '', guarded: string | null = null;
  let env: Record<string, string>, wrapper: string[], unqueued: string[] | undefined, boundary: ReturnType<typeof trialContainerBoundary>, runImage: string | undefined;
  let dependencies: string | null = null, warm: string | null = null, caches = '';
  let localPrepared = false, localDepsReady = false, localBuilt = false;
  let localFallbackSlot: HeldSlot | null = null;
  let localFallbackSlotDepth = 0;
  let localFallbackSlotWait: Promise<void> | null = null;
  // GY-4176: step indices start at 9001 (within the shim's 1..9999 INDEX range) so step record
  // files (`tests-9001.jsonl`..) never collide with test shard files (`tests-1.jsonl`..).
  const firstRemoteStepIndex = 9001;
  let remoteTrial: { host: string; shortHost: string; reading: HostReading; transport: ShardSshSession; session: ReturnType<typeof remoteShardSession>; stepIndex: number } | null = null;
  // GY-3640: a caching trial runs in its commit's kept built tree (keptBaseBuild), built by the
  // first pass on the commit and reused by every later one.
  const keptSha = input.caches ? input.mergeSha.toLowerCase() : null;
  const keptEntry = keptSha ? keptBaseBuild(input.base, keptSha) : null;
  let kept: string | null = null, keptLock: string | null = null, keptUse: string | null = null, reused = false;
  let e2eOverlay: string[] = [], proofOverlay: string[] = [], needsExclusive = false;
  const editedProofFiles = async (cwd: string) => input.e2eFrom && input.candidateProofFiles?.length
    ? String(await run('git', ['-C', cwd, 'diff', '--name-only', '-z', '--diff-filter=M', input.mergeSha, input.e2eFrom, '--', ...input.candidateProofFiles], { timeoutMs: remaining() })).split('\0').filter(Boolean)
    : [];
  const dropOwned = async (directory: string) => { await rm(directory, { recursive: true, force: true }).catch(() => {}); await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); };
  const claimKeptUse = async () => {
    keptUse = `${keptEntry}.use-${randomUUID()}`;
    await mkdir(keptUse, { recursive: true }); await writeTempOwner(keptUse);
  };
  const releaseKeptUse = async () => { if (keptUse) await dropOwned(keptUse); keptUse = null; };
  /** Takes the kept tree's build lock: one pass builds or mutates a commit, and a lock whose owner is gone (a killed pass) is taken back. */
  const takeKeptLock = async (): Promise<boolean> => {
    const lock = `${keptEntry}.lock`;
    try { await mkdir(lock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await ownerLive(lock)) return false;
      await dropOwned(lock);
      try { await mkdir(lock); } catch { return false; }
    }
    keptLock = lock;
    await writeTempOwner(lock).catch(() => {});
    return true;
  };
  const releaseKeptLock = async () => { if (keptLock) await dropOwned(keptLock); keptLock = null; };
  /** Takes a kept tree away: its built marker first, then its worktree registration, the tree and its entry. */
  const takeBackKeptTree = async (entry: string): Promise<void> => {
    await rm(keptBaseBuildMarker(entry), { force: true }).catch(() => {});
    const tree = await readlink(entry).catch(() => entry);
    try { await run('git', ['-C', input.root, 'worktree', 'remove', '--force', tree], { timeoutMs: remaining() }); } catch { /* never registered, or already gone */ }
    await removeTree(tree === entry ? tree : dirname(tree)).catch(() => {});
    await rm(entry, { recursive: true, force: true }).catch(() => {});
  };
  /** Whether the kept tree is built, unlocked by any other pass, and clean at its commit — git's own word decides. */
  const keptTreeReady = async (): Promise<boolean> => {
    if (!existsSync(keptBaseBuildMarker(keptEntry!))) return false;
    const lock = `${keptEntry!}.lock`;
    if (keptLock !== lock && existsSync(lock) && await ownerLive(lock)) return false;
    try {
      const head = String(await run('git', ['-C', keptEntry!, 'rev-parse', 'HEAD'], { timeoutMs: remaining() })).trim().toLowerCase();
      if (head !== keptSha) return false;
      return String(await run('git', ['-C', keptEntry!, 'status', '--porcelain'], { timeoutMs: remaining() })).trim() === '';
    } catch { return false; }
  };
  /** The `keptBuildLimit` most recently used idle built trees of other commits stay; the rest are taken back. */
  const reclaimKeptTrees = async (): Promise<void> => {
    const shas = new Set((await readdir(input.base).catch(() => [] as string[])).flatMap(name => { const sha = keptBaseBuildSha(name); return sha && sha !== keptSha ? [sha] : []; }));
    const idle: { entry: string; usedAt: number }[] = [];
    for (const sha of shas) {
      const entry = keptBaseBuild(input.base, sha), lock = `${entry}.lock`;
      if (existsSync(lock) && await ownerLive(lock) || (await keptBuildUses(entry)).length) continue;
      idle.push({ entry, usedAt: await stat(keptBaseBuildMarker(entry)).then(found => found.mtimeMs, () => 0) });
    }
    // A tree with no built marker is a build that failed or was killed: it goes at once.
    for (const { entry } of [...idle.filter(tree => tree.usedAt).sort((a, b) => b.usedAt - a.usedAt).slice(keptBuildLimit), ...idle.filter(tree => !tree.usedAt)]) {
      await takeBackKeptTree(entry);
      await dropOwned(`${entry}.lock`);
    }
  };
  /** Runs this pass in its commit's kept tree: the built one, waited for while another pass builds or mutates it, else a fresh checkout this pass builds under the lock; false when the tree is in use and this pass needs it alone. */
  const enterKeptTree = async (): Promise<boolean> => {
    e2eOverlay = input.e2eProofs?.length && input.e2eFrom
      ? String(await run('git', ['-C', input.root, 'diff', '--name-only', '-z', input.mergeSha, input.e2eFrom, '--', 'e2e/', 'tests/'], { timeoutMs: remaining() })).split('\0').filter(Boolean)
      : [];
    proofOverlay = await editedProofFiles(input.root);
    needsExclusive = e2eOverlay.length > 0 || proofOverlay.length > 0;
    await reclaimKeptTrees();
    const lock = `${keptEntry!}.lock`;
    for (;;) {
      if (!needsExclusive && existsSync(keptBaseBuildMarker(keptEntry!)) && !(existsSync(lock) && await ownerLive(lock))) {
        await claimKeptUse();
        if (await keptTreeReady()) { reused = true; break; }
        await releaseKeptUse();
      }
      if (await takeKeptLock()) {
        // A tree another pass or a preview still uses is never rebuilt or mutated: this pass builds its own checkout instead.
        if ((await keptBuildUses(keptEntry!)).length) { await releaseKeptLock(); needsExclusive = false; e2eOverlay = []; proofOverlay = []; return false; }
        await claimKeptUse();
        if (await keptTreeReady()) {
          if (!needsExclusive) await releaseKeptLock();
          reused = true;
          break;
        }
        await takeBackKeptTree(keptEntry!);
        const near = await trialCheckoutRoot(input.checkoutRoots ?? trialCheckoutRoots(), input.minFreeBytes ?? defaultWorktreeRootMinFreeGb * 1e9, input.probe, input.checkoutRoots ? [] : undefined);
        if (near) await symlink(join(await mkdtemp(join(near, keptBuildPlacePrefix)), 'checkout'), keptEntry!);
        const tree = near ? await readlink(keptEntry!) : keptEntry!;
        await run('git', ['-C', input.root, 'worktree', 'add', '--detach', tree, input.mergeSha], { timeoutMs: remaining(), ...(input.signal ? { signal: input.signal } : {}) });
        break;
      }
      if (now() >= deadline) throw new TrialTimeoutError('install', Math.max(0, now() - startedAt), `waited for another pass to build ${keptSha!.slice(0, 12)}`);
      input.signal?.throwIfAborted();
      await new Promise(next => setTimeout(next, 500));
    }
    worktree = kept = await realpath(keptEntry!);
    if (reused) { const at = new Date(); await utimes(keptBaseBuildMarker(keptEntry!), at, at).catch(() => {}); }
    return true;
  };
  const clear = async (directory: string) => {
    if (directory === place) return clearTrialCheckout(directory);
    try { await removeTree(directory); } finally { await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); }
  };
  // GY-4176: a trial placed on a build machine holds that host's slot, not a Lead machine slot.
  // When a local-only part (or a full host-drop fallback) must run on the Lead machine, acquire a
  // Lead heavy-job slot only for the duration of that local part and release it immediately after.
  const withLocalFallbackSlot = async <T>(part: () => Promise<T>): Promise<T> => {
    if (!input.trialHost) return part();
    while (localFallbackSlotWait) await localFallbackSlotWait;
    if (localFallbackSlotDepth === 0) {
      const slots = await import('../master/verification-slots.js');
      const directory = setting(slots.slotsDirectoryVariable);
      if (directory) {
        let done!: () => void;
        localFallbackSlotWait = new Promise<void>(resolve => { done = resolve; });
        try {
          let waited = false;
          localFallbackSlot = await slots.acquireVerificationSlot({
            directory,
            label: slots.testMergeLabel(input.key ?? input.mergeSha.slice(0, 12)),
            project: setting(slots.projectVariable),
            onWait: () => {
              const reason = slots.waitStep(directory);
              if (remoteTrial) log.push(`[remote] local part waiting: ${reason}`);
              else { waited = true; input.onStep?.(reason); }
            },
            signal: input.signal,
            drainable: true,
          });
          if (waited) input.onStep?.(stepLabel);
        } finally {
          localFallbackSlotWait = null;
          done();
        }
      }
    }
    localFallbackSlotDepth++;
    try {
      return await part();
    } finally {
      localFallbackSlotDepth--;
      if (localFallbackSlotDepth === 0 && localFallbackSlot) {
        localFallbackSlot.release();
        localFallbackSlot = null;
      }
    }
  };
  const prepare = async () => {
    if (localPrepared) return;
    checkout ??= await allocateSessionCheckout(input.base, 'trial', input.key ?? 'trial', input.mergeSha, randomUUID());
    worktree = checkout.worktree;
    // GY-2954: the short durable fallback may not exist yet on a host that has not run the suite;
    // make it, or the trial would land its temporary directory in the session directory.
    if (!input.temporaryRoots) await mkdir(durableTemporaryRoot(), { recursive: true }).catch(() => {});
    const root = trialTemporaryRoot(checkout.directory, roots);
    if (root !== checkout.directory) guarded = root;
    temporary = await mkdtemp(join(root, trialTemporaryPrefix)); await chmod(temporary, trialTemporaryMode); await writeTempOwner(temporary);
    // HOME stays beside the short tempdir: nested tests derive socket paths from it.
    home = await mkdtemp(join(root, 'gy-h')); await writeTempOwner(home);
    const { XDG_RUNTIME_DIR: _runtime, DBUS_SESSION_BUS_ADDRESS: _bus, ...hostEnv } = trialEnvironment(input.environment);
    env = { ...hostEnv, ...trialTemporaryVariables(temporary!), ...trialHomeVariables(home, input.environment, true) };
    assertIsolatableHostControlEndpoints({ ...process.env, ...input.environment });
    if (!keptEntry || !await enterKeptTree()) {
      const near = await trialCheckoutRoot(input.checkoutRoots ?? trialCheckoutRoots(), input.minFreeBytes ?? defaultWorktreeRootMinFreeGb * 1e9, input.probe, input.checkoutRoots ? [] : undefined);
      if (near) { place = await mkdtemp(join(near, trialCheckoutPrefix)); await writeTempOwner(place); worktree = join(place, 'checkout'); }
      await run('git', ['-C', input.root, 'worktree', 'add', '--detach', worktree, input.mergeSha], { timeoutMs: remaining(), ...(input.signal ? { signal: input.signal } : {}) });
    }
    localPrepared = true;
  };
  // GY-3275: a repository that commits graphyard.trial.Dockerfile runs its trials in its own image,
  // built from the base tip over the image the trials would otherwise run in; a candidate's edits to
  // the file apply only once they merge. A head that changes the file builds its own copy first: a
  // build that fails is that head's red verdict, and when the base tip's copy cannot build the head
  // that replaces it runs in its own image, so a fix always lands through an ordinary merge.
  // GY-3420: the image follows the file at the trialled commit: one that deletes it runs the standard
  // image without building the base tip's copy, and one that first adds it runs in its own image.
  const image = async (options?: { keepStep?: boolean }): Promise<TrialRun | undefined> => {
    const build = (tip: string) => repositoryTrialImage({ root: input.root, tip, scratch: temporary!, env, run, timeoutMs: remaining(),
      log: line => log.push(line), ...(options?.keepStep ? {} : { onStep: (label: string) => enterStep(label) }) });
    const changed = input.changedFiles.includes(trialDockerfile);
    let own: string | null = null;
    if (changed) {
      try { own = await build(input.mergeSha); }
      catch (error) {
        if (!(error instanceof TrialRepositoryImageError)) throw error;
        log.push(`this head's ${trialDockerfile} does not build: ${error.detail}`);
        enter('build');
        return finish('fail', { passed: 0, failed: [trialDockerfile], files: 0 });
      }
    }
    const deleted = changed && own === null; // the trialled commit deletes the file: the standard image
    // GY-3566: a gate verifies the commit it gates, so its image is that commit's own, never its parent's.
    let imageTip = input.key === gateTrialKey ? input.mergeSha : deleted ? null : input.baseTip ?? null;
    if (imageTip === null && !deleted) {
      try { imageTip = String(await run('git', ['-C', input.root, 'rev-parse', '--verify', '--quiet', `${input.mergeSha}^1`], { timeoutMs: remaining() })).trim().toLowerCase() || null; }
      catch { imageTip = null; } // a root commit names no base to read the file from
    }
    let chosen: string | null = null;
    try { chosen = (imageTip ? await build(imageTip) : null) ?? own; }
    catch (error) {
      if (!changed || !(error instanceof TrialRepositoryImageError)) throw error;
      log.push(`the base tip's ${trialDockerfile} does not build and this head replaces it: the trial runs in this head's image`);
      chosen = own;
    }
    // GY-3418: the dependency key — the image and the lockfile — names the committed dependency image a
    // later head with the same two reuses, and keys the test-result cache; a checkout with no lockfile has neither.
    const show = (path: string) => Promise.resolve().then(() => run('git', ['-C', input.root, 'show', `${input.mergeSha}:${path}`], { timeoutMs: remaining() })).then(String);
    const lockfile = input.caches ? await show('package-lock.json').catch(() => show('pnpm-lock.yaml')).catch(() => null) : null;
    if (lockfile !== null) {
      // The caches live in the repository's git directory beside its objects, never in the worktree root a trial leaves empty.
      caches = resolve(input.root, String(await run('git', ['-C', input.root, 'rev-parse', '--git-common-dir'], { timeoutMs: remaining() })).trim());
      dependencies = dependencyKey(chosen ?? trialImage(), lockfile); warm = warmDependencies(caches, dependencies);
    }
    // GY-4226: concurrent local trials sharing a kept built tree (such as the daily catalog's local
    // lanes) each run e2e-serve on 127.0.0.1:4391 inside their own container network namespace, so
    // they would overwrite and delete each other's .graphyard/e2e-serve-4391.json on the shared tree.
    // Give each trial its own private .graphyard bind mount over the shared kept tree.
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
  const log: string[] = [];
  // GY-2965: how the item's bound E2E cases ran against the served head, filled once the build has passed and riding every verdict after it.
  const e2e: TrialE2eCase[] = [];
  /** GY-4002: how many of the trial's e2e cases ran, and how many on a test machine, for master status's remote share. */
  let e2eShare: { cases: number; remote: number } | undefined;
  let testCache = { cached: 0, ran: 0 };
  const remaining = () => Math.max(1000, deadline - now());
  const tail = () => log.join('\n').slice(-tailLength);
  const output = (error: unknown) => {
    const failed = error as { stdout?: unknown; stderr?: unknown; message?: string };
    return `${typeof failed.stdout === 'string' ? failed.stdout : ''}${typeof failed.stderr === 'string' ? failed.stderr : ''}` || String(failed.message ?? error);
  };
  // A child killed at the deadline, or one that ended past it, ends the trial as a timeout, never as a fail.
  // How a failed child ended, as the log's last line for that command: the status or signal, and the
  // runner's own reason when it could not be started or outgrew the capture (its output alone would not say).
  const ending = (error: unknown) => {
    const failed = error as { status?: number | null; signal?: string | null; cause?: unknown };
    const cause = failed.cause instanceof Error ? failed.cause.message : failed.cause === undefined ? null : String(failed.cause);
    return `[exit ${failed.signal ? `signal ${failed.signal}` : `status ${failed.status ?? 'unknown'}`}${cause ? `: ${cause}` : ''}]`;
  };
  /** How a failed child ended, as the verdict's `runnerExit` counts it: the status, 128 plus the signal's number, or -1 when it never ran to an exit of its own. */
  const exitCode = (ended: { status: number | null; signal: string | null; cause: unknown }) => {
    if (ended.cause !== undefined) return -1;
    if (typeof ended.status === 'number') return ended.status;
    return ended.signal ? 128 + (constants.signals[ended.signal as NodeJS.Signals] ?? 0) : -1;
  };
  type Ended = { ok: boolean; out: string; status: number | null; signal: string | null; cause: unknown };
  /** How a failed child ended: npm and shells often report a signal kill as status 128+N with no signal field; recover the name so a host kill is a runner failure, never a merge fail. */
  const endedOf = (error: unknown, out: string): Ended => {
    const failed = error as { status?: number | null; signal?: string | null; cause?: unknown };
    let status = typeof failed.status === 'number' ? failed.status : null;
    let signal: string | null = failed.signal ?? null;
    if (signal === null && status !== null && status > 128 && status < 160) {
      const number = status - 128;
      const name = (Object.entries(constants.signals) as [string, number][]).find(([, value]) => value === number)?.[0] ?? null;
      if (name) { signal = name; status = null; }
    }
    return { ok: false, out, status, signal, cause: failed.cause };
  };
  // A shard's output goes to its own `entries` while the shards run, so the log keeps shard order whichever finishes first.
  const child = async (phase: TrialTimeoutError['phase'], command: string, args: string[], options: { env?: NodeJS.ProcessEnv; entries?: string[]; wrapper?: string[]; imageResent?: boolean } = {}): Promise<Ended> => {
    const entries = options.entries ?? log;
    let out: string;
    const cpuBefore = cpu.sample();
    if (input.signal?.aborted) throw input.signal.reason;
    try { out = String(await run(command, args, { cwd: worktree, env: (options.env ?? env) as Record<string, string>, timeoutMs: remaining(), ...(options.wrapper ?? wrapper ? { wrapper: options.wrapper ?? wrapper } : {}), ...(input.signal ? { signal: input.signal } : {}) })); }
    catch (error) {
      const out = output(error);
      const ended = endedOf(error, out);
      const timedOut = !!(error as { timedOut?: boolean }).timedOut || now() >= deadline || repositoryCheckFailure(out).timedOut || /Timed out waiting \d+ms from config\.webServer|file timed out|file timeout/i.test(out);
      cpu.finish(stepLabel, cpuBefore, timedOut, line => entries.push(line));
      // GY-3535: a step that timed out while its containers waited over a minute for the CPU to cool measures the heat, not the head.
      if (timedOut && heatWaitSeconds(out) > 60) { entries.push(`$ ${command} ${args.join(' ')}\n${out}`); throw new TrialHeatError(stepLabel, heatWaitSeconds(out)); }
      entries.push(`$ ${command} ${args.join(' ')}\n${out}\n${ending({ status: ended.status, signal: ended.signal, cause: ended.cause })}`);
      if ((error as { timedOut?: boolean }).timedOut || now() >= deadline) throw new TrialTimeoutError(phase, Math.max(0, now() - startedAt), tail());
      // GY-3332: a container start that gave up waiting on host pressure is no verdict on the head.
      // GY-4160: a step whose image went missing here re-provisions it and runs once more in this trial; missing again, it is a host fault, never the head's.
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
    if (now() >= deadline) throw new TrialTimeoutError(phase, Math.max(0, now() - startedAt), tail());
    return { ok: true, out, status: 0, signal: null, cause: undefined };
  };
  // A child a signal ended, or one the host could not start or capture, says nothing about the merge.
  const hostEnded = (ended: Ended) => !ended.ok && (ended.signal !== null || ended.cause !== undefined);
  // Bubblewrap can start successfully but fail to exec npm: a plain nonzero exit without a
  // spawn cause or signal. Its diagnostic still means the host toolchain never started.
  const wrapperExecFailed = /^bwrap: execvp (?:node|npm|npx): No such file or directory\s*$/m;
  // Only known mise shim startup diagnostics belong to the host; project mise task errors remain build failures.
  const toolchainStartFailed = (ended: Ended) => {
    if (ended.ok) return false;
    const diagnostic = ended.out.replace(ansiEscape, '');
    return wrapperExecFailed.test(diagnostic) || /^(?:mise ERROR (?:Config files in .+ are not trusted|No version is set for tool (?:node|npm|npx))\s*$|.*(?:env:|sh:)\s+(?:(?:line )?\d+:\s+)?['‘"]?(?:node|npm|npx)['’"]?:\s+(?:command not found|not found|No such file or directory)\s*$)/m.test(diagnostic);
  };
  // GY-3229: a read-only failure is the host's fault only when it blocks a directory the trial itself
  // grants writable — the checkout (with its worktree and git dir), its short place, its temporary
  // directory and its home, exactly what the boundary mounts writable. A write past them is the trial's
  // own containment refusing the candidate (GY-1565 keeps the parent of the temporary directory
  // read-only on purpose), a failed build like any other, so the head still gets its verdict.
  const readOnly = (phase: string, ended: Ended) => {
    if (ended.ok) return;
    const path = readOnlyPath(ended.out);
    const granted = [checkout?.directory ?? null, place, kept, temporary, home].filter((directory): directory is string => !!directory);
    if (path && granted.some(directory => path === directory || path.startsWith(`${directory}/`))) throw new TrialReadOnlyError(phase, path);
  };
  // GY-3249: a step whose output shows a failed fetch from an external host runs once more; failing so again, it is a trial-host fault.
  const fetching = async (phase: string, step: () => Promise<Ended>): Promise<Ended> => {
    const first = await step();
    if (first.ok || !networkFaultHost(first.out)) return first;
    log.push(`[rerun] the ${phase} step failed fetching from ${networkFaultHost(first.out)}; running it once more`);
    const again = await step(), host = again.ok ? null : networkFaultHost(again.out);
    if (host) throw new TrialHostFaultError(phase, host);
    return again;
  };
  const runnerFailure = (phase: TrialRunnerError['phase'], ended: Ended, files: string[] = [], finished = 0) =>
    new TrialRunnerError(phase, ended.status, ended.signal, files, finished, failureTail([`${ended.out}\n${ending({ status: ended.status, signal: ended.signal, cause: ended.cause })}`], runnerDiagnosticTailLength), input.mergeSha, Math.max(0, now() - startedAt));
  const finish = (build: TrialRun['build'], tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail?: string, detail?: { failingCase?: string | null; timedOut?: boolean }): TrialRun => {
    closeStep();
    const closed = enter();
    const line = `[step] ${stepLabel} took ${stepSeconds(now() - stepAt)}`;
    log.push(line);
    // GY-3535, GY-3803: a failure while its containers waited over a minute for the CPU to cool measures the heat, not the head.
    const failedE2e = e2e.some(entry => entry.failed > 0 || entry.missing || entry.executed === 0);
    const heat = build === 'fail' || tests.failed.length ? heatWaitSeconds(log.join('\n')) : 0;
    if (heat > 60) throw new TrialHeatError(stepLabel, heat, build === 'fail' || failedE2e ? [] : tests.failed);
    return { build, tests, durationMs: Math.max(0, now() - startedAt), logTail: logTail === undefined ? tail() : `${logTail}\n${line}`, runnerExit, ...(groups ? { groups } : {}), phases: closed,
      ...(detail?.failingCase ? { failingCase: detail.failingCase } : {}),
      ...(detail?.timedOut ? { timedOut: true } : {}),
      ...(testCache.cached + testCache.ran ? { testCache } : {}),
      ...(e2e.length ? { e2e } : {}) };
  };
  const holds = async (path: string) => {
    try { await run('git', ['-C', input.root, 'cat-file', '-e', `${input.mergeSha}:${path}`], { timeoutMs: remaining() }); return true; }
    catch { /* absent, or unreadable: the listing below tells them apart */ }
    let listing: string;
    try { listing = String(await run('git', ['-C', input.root, 'ls-tree', '--name-only', input.mergeSha, '--', path], { timeoutMs: remaining() })); }
    catch (error) {
      const out = output(error);
      log.push(`$ git ls-tree --name-only ${input.mergeSha} -- ${path}\n${out}\n${ending(error)}`);
      if ((error as { timedOut?: boolean }).timedOut || now() >= deadline) throw new TrialTimeoutError('install', Math.max(0, now() - startedAt), tail());
      const ended = endedOf(error, out);
      throw runnerFailure('install', { ...ended, cause: ended.cause ?? `could not read ${path} from ${input.mergeSha.slice(0, 12)}` });
    }
    return listing.split('\n').some(line => line.trim() === path);
  };
  const gitShow = (path: string) => Promise.resolve().then(() => run('git', ['-C', input.root, 'show', `${input.mergeSha}:${path}`], { timeoutMs: remaining() })).then(String);
  const remoteStep = async (stepPhase: TrialTimeoutError['phase'], argv: readonly string[], extraEnv?: Record<string, string>, options?: { network?: boolean }): Promise<Ended> => {
    const active = remoteTrial!;
    const fullArgv = extraEnv && Object.keys(extraEnv).length
      ? ['/usr/bin/env', ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`), ...argv]
      : argv;
    for (;;) {
      if (input.signal?.aborted) throw input.signal.reason;
      try {
        const ended = await active.session.step(active.host, active.stepIndex++, fullArgv, Math.max(1, Math.floor(active.reading.cores)), options);
        log.push(`$ [${active.shortHost}] ${argv.join(' ')}\n${ended.out}`);
        if (ended.verdictError) throw runnerFailure(stepPhase, { ok: false, out: ended.out, status: ended.status, signal: null, cause: ended.verdictError });
        if (now() >= deadline) throw new TrialTimeoutError(stepPhase, Math.max(0, now() - startedAt), tail());
        return { ok: ended.ok, out: ended.out, status: ended.status, signal: null, cause: undefined };
      } catch (error) {
        if (error instanceof HostBusyError) {
          if (now() >= deadline) throw new TrialTimeoutError(stepPhase, Math.max(0, now() - startedAt), tail());
          await new Promise(done => setTimeout(done, 250));
          continue;
        }
        if ((error as { timedOut?: boolean }).timedOut || now() >= deadline) throw new TrialTimeoutError(stepPhase, Math.max(0, now() - startedAt), tail());
        throw error;
      }
    }
  };
  const prepareRemote = async (): Promise<TrialRun | boolean> => {
    const target = input.trialHost!;
    const shortHost = machineName(target);
    enterStep(`checkout on ${shortHost}`);
    const transport = input.remote?.transport ?? shardSshSession(run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    try {
      const readHosts = (named: readonly string[]) => (input.remote?.read ?? ((targets, shared) => readShardHosts(targets, run, cpu.cores(), shared)))(named, transport);
      const readings = await readHosts([target]);
      const reading = readings[1];
      if (!reading || reading.away || !underHeatLimit(reading) || !supportsNetworkedE2e(reading.verbs)) {
        const why = !reading ? 'away' : reading.away ? (reading.reason ?? 'away') : !underHeatLimit(reading) ? `too hot (${reading.sensor ? `${reading.sensor} ` : ''}${reading.celsius}°C, limit ${reading.limit}°C)` : 'helper lacks run-e2e:1';
        log.push(`[remote] trial host ${target} is not ready (${why}); falling back to this machine`);
        if (!input.remote?.transport) await transport.close().catch(() => {});
        return false;
      }
      if (input.changedFiles.includes(trialDockerfile) || await holds(trialDockerfile)) {
        const imaged = await withLocalFallbackSlot(async () => {
          await prepare();
          return image();
        });
        if (imaged) { if (!input.remote?.transport) await transport.close().catch(() => {}); return imaged; }
      } else if (input.caches) {
        const lockfile = await gitShow('package-lock.json').catch(() => gitShow('pnpm-lock.yaml')).catch(() => null);
        if (lockfile !== null) {
          caches = resolve(input.root, String(await run('git', ['-C', input.root, 'rev-parse', '--git-common-dir'], { timeoutMs: remaining() })).trim());
          dependencies = dependencyKey(runImage ?? trialImage(), lockfile);
        }
      }
      session = remoteShardSession({ root: input.root, sha: input.mergeSha, baseTip: input.baseTip, image: runImage ?? trialImage(), run, deadline, signal: input.signal, transport, hosts: [reading], onWait: imageWait,
        // GY-4198: a silent shard on the trial host is dropped and its host benched; it re-runs on this machine.
        silenceMs: input.remote?.silenceMs, silencePollMs: input.remote?.silencePollMs, hostsFile: input.remote?.hostsFile,
        onLog: line => { log.push(line); input.onLog?.(line); } });
      await session.ready(target);
      remoteTrial = { host: target, shortHost, reading, transport, session, stepIndex: firstRemoteStepIndex };
      return true;
    } catch (error) {
      if (error instanceof HostDroppedError) {
        log.push(`[remote] trial host ${target} dropped checkout (${error.reason}); falling back to this machine`);
        await (session ? session.close() : !input.remote?.transport ? transport.close() : Promise.resolve()).catch(() => {});
        return false;
      }
      await (session ? session.close() : !input.remote?.transport ? transport.close() : Promise.resolve()).catch(() => {});
      throw error;
    }
  };
  const scan = async (): Promise<TrialRun | undefined> => {
    // GY-2009: the merge writer's trial runs the secret scan (formerly the Actions secrets job).
    const scanFn = input.secretScan === false ? null
      : input.secretScan ?? (underTestRunner() ? null : runSecretScan);
    if (scanFn) {
      enterStep(remoteTrial ? `scan on ${remoteTrial.shortHost}` : 'scan');
      if (remoteTrial && scanFn === runSecretScan) {
        const ignore = await holds(gitleaksIgnorePath);
        const args = secretScanArgv('.', 'gitleaks', ignore, input.baseTip);
        // Scan runs in the install phase on the build host (pinned gitleaks is in the trial image);
        // a findings exit (1) fails the build verdict.
        const remote = await remoteStep('install', ['/bin/sh', '-c', 'command -v gitleaks >/dev/null 2>&1 || exit 127; exec "$@"', 'sh', ...args]);
        if (remote.ok) return;
        if (remote.status === 1) { enter('build'); return finish('fail', { passed: 0, failed: ['secret-scan'], files: 0 }); }
        if (remote.status !== 127) throw runnerFailure('install', { ...remote, cause: remote.cause ?? `gitleaks exited with status ${remote.status ?? 'unknown'}, not its findings status` });
      }
      // The binary is cached under the managed root, so only the first trial on a host downloads it.
      const scanned = await scanFn({ worktree: remoteTrial && !localPrepared ? input.root : worktree, ...(remoteTrial && !localPrepared ? { head: input.mergeSha } : {}), cacheDirectory: secretScanCacheDirectory(input.base), run, timeoutMs: remaining(), ...(input.baseTip ? { baseTip: input.baseTip } : {}) });
      if (!scanned.ok) {
        log.push(`$ ${secretScanArgv(remoteTrial && !localPrepared ? input.root : worktree, undefined, undefined, input.baseTip, remoteTrial && !localPrepared ? input.mergeSha : 'HEAD').join(' ')}\n${scanned.detail}`);
        // A binary the host could not obtain says nothing about the merge: no verdict, tried again.
        if (scanned.unavailable) throw runnerFailure('install', { ok: false, out: scanned.detail, status: null, signal: null, cause: scanned.detail });
        // A scan the deadline killed is the trial's timeout, and one a signal, the runner or an error exit ended is
        // a runner failure: neither is a finding, so neither fails the merge (only gitleaks' findings status does).
        if (scanned.execution) {
          if (scanned.execution.timedOut || now() >= deadline) throw new TrialTimeoutError('install', Math.max(0, now() - startedAt), tail());
          const ended = endedOf(scanned.execution, scanned.detail);
          throw runnerFailure('install', { ...ended, cause: ended.cause ?? (ended.signal ? undefined : `gitleaks exited with status ${ended.status ?? 'unknown'}, not its findings status`) });
        }
        enter('build');
        return finish('fail', { passed: 0, failed: ['secret-scan'], files: 0 });
      }
    }
  };
  let packageScripts: Record<string, unknown> | undefined;
  let nodePackage = false;
  let manager: PackageManager = { name: 'npm' };
  // GY-3250: the pnpm workspace packages the candidate's own changes affect; null builds and tests all.
  let affected: string[] | null = null;
  const installLocal = async (options?: { keepStep?: boolean }): Promise<TrialRun | undefined> => {
    if (localDepsReady) return;
    if (!options?.keepStep) enterStep('install');
    nodePackage = await holds('package.json');
    if (nodePackage) {
      manager = packageManager(worktree);
      if (manager.name === 'pnpm' && manager.workspace) {
        const selected = affectedPackages(worktree, input.changedFiles);
        log.push(`affected packages: ${selected.summary}`);
        affected = selected.packages;
      }
      // GY-3207: every child from here on (install, build, selection, tests) runs under the Node
      // major the checkout declares, fetched into the trial's own npm cache inside the install step.
      env = { ...env, PATH: (await pinnedNodePath(worktree, env.PATH, async (command, args) => {
        const ran = await child('install', command, args, { env: npmCiEnvironment(env) });
        if (!ran.ok) throw runnerFailure('install', ran);
        return ran.out;
      }))! };
      if (reused) {
        // GY-3589: the commit's kept built tree answered ready, so this pass installs and builds nothing.
        log.push(`build of ${input.mergeSha.slice(0, 12)} reused: an earlier pass already built this commit`);
        if (!options?.keepStep) {
          enter('build');
          enterStep('build: reused');
        }
        localBuilt = true;
      } else {
        const lockfile = (dir: string) => readFile(join(dir, 'package-lock.json'), 'utf8').catch(() => null);
        const [own, merged] = await Promise.all([lockfile(input.root), lockfile(worktree)]);
        // GY-3200: a pnpm checkout always installs afresh, never through the root's node_modules.
        // GY-3589: a kept tree never links the coordinator root's node_modules — that tree outlives
        // this pass while the root's install may change under it — so it takes the immutable
        // dependency image, or a real install, instead.
        if (manager.name === 'npm' && !kept && existsSync(join(input.root, 'node_modules')) && own !== null && own === merged) await symlink(join(input.root, 'node_modules'), join(worktree, 'node_modules'));
        else if (manager.name === 'npm' && warm) {
          // A kept tree outlives this pass while the image may be evicted, so it takes its own copy.
          if (kept) await cp(warm, join(worktree, 'node_modules'), { recursive: true, verbatimSymlinks: true });
          else await symlink(warm, join(worktree, 'node_modules'));
          log.push(`dependency image ${dependencies!.slice(0, 12)} reused: the same trial image and lockfile installed before, so nothing is installed`);
        } else if (manager.name === 'pnpm' || await holds('package-lock.json')) {
          const [command, ...args] = installArgv(manager);
          const installed = await fetching('install', () => child('install', command!, args, { env: npmCiEnvironment(env) }));
          if (hostEnded(installed) || toolchainStartFailed(installed)) throw runnerFailure('install', installed);
          readOnly('install', installed);
          if (!installed.ok) return finish('fail', { passed: 0, failed: [], files: 0 });
          if (manager.name === 'npm' && dependencies) {
            await commitDependencies(caches, dependencies, join(worktree, 'node_modules'))
              .then(() => log.push(`dependency image ${dependencies!.slice(0, 12)} committed for later trials with the same trial image and lockfile`),
                error => log.push(`the dependency image was not committed (the next trial installs again): ${error instanceof Error ? error.message : String(error)}`));
          }
        }
      }
      const manifest = await readFile(join(worktree, 'package.json'), 'utf8').catch(() => undefined);
      // An unreadable package.json builds as before; one the merge broke is its failed build, never the host's (PRRT_kwDOUZby-s6tZsNG); only one that declares no build script skips it.
      try { packageScripts = manifest === undefined ? undefined : JSON.parse(manifest)?.scripts; } catch { enter('build'); return finish('fail', { passed: 0, failed: [], files: 0 }); }
    }
    localDepsReady = true;
  };
  const buildLocal = async (options?: { keepStep?: boolean }): Promise<TrialRun | undefined> => {
    if (localBuilt) return;
    if (nodePackage && !reused) {
      // GY-3589: populating a kept base tree in a pnpm workspace must build the whole workspace,
      // not only the packages affected by this first pass's changedFiles, so later base passes
      // for other packages reuse a fully built tree.
      // GY-4247: run the build graphyard.json declares when one is declared, falling back to today's build otherwise.
      const declaredBuild = declaredBuildArgv(worktree, manager);
      const argv = declaredBuild ?? buildArgv(manager, kept ? null : affected);
      if (argv && (declaredBuild || packageScripts === undefined || packageScripts?.build || (manager.name === 'pnpm' && manager.workspace))) {
        if (!options?.keepStep) {
          enter('build');
          enterStep('build');
        }
        const [command, ...args] = argv;
        const built = await fetching('build', () => child('build', command!, args));
        if (hostEnded(built) || toolchainStartFailed(built)) throw runnerFailure('build', built);
        readOnly('build', built);
        if (!built.ok) return finish('fail', { passed: 0, failed: [], files: 0 }, null, undefined, undefined, { failingCase: buildStepFailure(`the build step ${argv.join(' ')}`, built).failingStep });
      }
    }
    // GY-3589: this pass reached the end of the commit's install and build, so the tree it leaves is
    // the built tree later passes on the same commit reuse (a failed step returned above), and a
    // pass waiting on the build lock goes on (unless this pass still holds the lock for an e2eFrom overlay).
    if (kept && !reused) {
      await writeFile(keptBaseBuildMarker(keptEntry!), `${new Date().toISOString()}\n`).catch(() => {});
      if (!needsExclusive) await releaseKeptLock();
    }
    localBuilt = true;
  };
  const build = async (): Promise<TrialRun | undefined> => {
    if (remoteTrial) {
      enterStep(`install on ${remoteTrial.shortHost}`);
      nodePackage = await holds('package.json');
      if (nodePackage) {
        const manifest = await gitShow('package.json').catch(() => undefined);
        try { packageScripts = manifest === undefined ? undefined : JSON.parse(manifest)?.scripts; } catch { enter('build'); return finish('fail', { passed: 0, failed: [], files: 0 }); }
        const hasPnpmLock = await holds('pnpm-lock.yaml');
        const hasPnpmWorkspace = hasPnpmLock && await holds('pnpm-workspace.yaml');
        if (hasPnpmLock) {
          let version = '10';
          try { const pm = typeof (manifest ? JSON.parse(manifest)?.packageManager : undefined) === 'string' ? JSON.parse(manifest!).packageManager as string : ''; version = /^pnpm@(.+)$/.exec(pm)?.[1] ?? '10'; } catch { /* ignore */ }
          manager = { name: 'pnpm', version, workspace: hasPnpmWorkspace, turbo: await holds('turbo.json') };
        } else {
          manager = { name: 'npm' };
        }
        if (manager.name === 'npm' && await holds('package-lock.json')) {
          // Reuse /deps/node_modules linked from the warm image when present; otherwise run npm ci on the bridge network as a local trial does.
          const installed = await fetching('install', () => remoteStep('install', ['/bin/sh', '-c', 'if [ -e node_modules ] || [ -L node_modules ]; then echo "dependency image reused in warm image"; else exec "$@"; fi', 'sh', ...installArgv(manager)], undefined, { network: true }));
          if (!installed.ok) return finish('fail', { passed: 0, failed: [], files: 0 });
        } else if (manager.name === 'pnpm') {
          const installed = await fetching('install', () => remoteStep('install', installArgv(manager), undefined, { network: true }));
          if (!installed.ok) return finish('fail', { passed: 0, failed: [], files: 0 });
        }
        const declaredBuild = declaredBuildArgvFromText(await gitShow('graphyard.json').catch(() => null), manager);
        const argv = declaredBuild ?? buildArgv(manager, affected);
        if (argv && (declaredBuild || packageScripts === undefined || packageScripts?.build || (manager.name === 'pnpm' && manager.workspace))) {
          enter('build');
          enterStep(`build on ${remoteTrial.shortHost}`);
          const built = await fetching('build', () => remoteStep('build', argv, undefined, { network: true }));
          if (!built.ok) return finish('fail', { passed: 0, failed: [], files: 0 }, null, undefined, undefined, { failingCase: buildStepFailure(`the build step ${argv.join(' ')}`, built).failingStep });
        }
      }
      return;
    }
    return await installLocal() ?? await buildLocal();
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
      await installLocal({ keepStep });
      if (wantBuild) await buildLocal({ keepStep });
    } finally {
      localReadyWait = null;
      done();
    }
  };
  const finishTests = async (...verdict: Parameters<typeof finish>) => {
    if (input.countProofs) {
      if (remoteTrial) {
        const reports = new Map<string, string>();
        await input.countProofs({
          root: input.root,
          rev: input.mergeSha,
          scratch: '/tmp',
          git: (command, args) => run(command, args, { timeoutMs: remaining() }),
          readReport: async report => reports.get(report) ?? null,
          runner: async (command, args) => {
            enterStep(`tests: proof runner on ${remoteTrial!.shortHost}`);
            const reportArg = args.find(arg => arg.startsWith('--outputFile=') || arg.startsWith('--junitxml='));
            const reportPath = reportArg ? reportArg.slice(reportArg.indexOf('=') + 1) : '';
            const marker = `GY-PROOF-REPORT-${randomUUID()}`;
            const start = `---${marker}-START---`;
            const end = `---${marker}-END---`;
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
          root: worktree, scratch: temporary!, git: (command, args) => run(command, args, { timeoutMs: remaining() }),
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
  // GY-3209: a check that declares services runs beside them: one Compose project for the whole check, so every
  // shard of a selection shares it, its children joined to its network with the services' variables, and the
  // project removed whatever the check answered. Services that never start or accept fail the check, naming why.
  const withServices = async <T>(check: RepositoryTrialCheck, body: () => Promise<T>): Promise<T | { services: string }> => {
    if (!check.services?.length) return body();
    enterStep(`services: ${check.check}`);
    let started: CheckServices;
    try { started = await (input.services ?? startCheckServices)({ checkout: worktree, services: check.services, scratch: temporary!, env, key: input.key ?? 'trial', timeoutMs: remaining() }); }
    catch (error) {
      const fault = await networkPoolFault(error, env);
      if (fault) throw fault;
      const why = `the services of check ${check.check} did not start: ${error instanceof Error ? error.message : String(error)}`;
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
    } finally {
      ({ env, wrapper } = outer);
      await started.close();
    }
  };
  // GY-3645: a check with Compose services and no selection runs whole on the ready compute host with the most free CPU:
  // the commit sent as a shard's is, the services started there, the command run on their network. With no host
  // ready, or one that drops the check, null: the check runs on this machine as before, the reason in the log.
  const onHost = async (check: RepositoryTrialCheck): Promise<Ended | null> => {
    const here = (reason: string, from: readonly string[] = []) => {
      log.push(`[remote] check ${check.check} runs on this machine: ${reason}`);
      for (const host of from) input.onHostCheck?.({ check: check.check, host, fallback: reason.slice(0, 500) });
      return null;
    };
    if (remoteTrial?.reading.compose) {
      try {
        enterStep(`tests: ${check.check} on ${remoteTrial.shortHost}`);
        const probe = tcpAcceptProbe(check.services!.map(({ service, port }) => ({ host: service, port })), 120_000);
        const ended = await remoteTrial.session.check(remoteTrial.host, { file: check.services![0]!.file, services: check.services!.map(({ service, port }) => ({ service, port })), cpus: Math.max(1, remoteTrial.reading.cores),
          argv: ['/bin/sh', '-c', `${probe.map(shellQuote).join(' ')} && exec ${check.argv.map(shellQuote).join(' ')}`] });
        input.onHostCheck?.({ check: check.check, host: remoteTrial.host });
        for (const { step, ms } of ended.steps) input.onTiming?.(`${step}: ${check.check} on ${remoteTrial.host}`, ms);
        log.push(`[remote] check ${check.check} ran on ${remoteTrial.host}: ${ended.steps.map(({ step, ms }) => `${step} ${stepSeconds(ms)}`).join(', ')}`, `$ [${remoteTrial.host}] ${check.argv.join(' ')}\n${ended.out}`);
        return { ok: ended.status === 0, out: ended.out, status: ended.status, signal: null, cause: undefined };
      } catch (error) {
        if (error instanceof HostDroppedError) {
          if (/CPU sensor|too hot/i.test(error.reason)) await recordHeatFallback(input.root, { kind: 'check', count: 1, at: new Date().toISOString(), hosts: [error.host] }).catch(() => {});
          return here(error.message, [error.host]);
        }
        if ((error as { timedOut?: boolean }).timedOut) throw new TrialTimeoutError('tests', Math.max(0, now() - startedAt), tail());
        throw error;
      }
    }
    const hosts = input.remote?.hosts ?? await shardHosts();
    if (!hosts.length) return here('no compute host is added');
    const transport = input.remote?.transport ?? shardSshSession(run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    try {
      const readHosts = (named: readonly string[]) => (input.remote?.read ?? ((targets, shared) => readShardHosts(targets, run, cpu.cores(), shared)))(named, transport);
      const initial = (await readHosts(hosts)).slice(1);
      const readings = await rereadHotHosts(initial, async named => (await readHosts(named)).slice(1), {
        delayMs: input.remote?.heatRereadMs,
        sleep: input.remote?.heatSleep,
        eligible: reading => Boolean(reading.compose),
        signal: input.signal,
      });
      session = remoteShardSession({ root: input.root, sha: input.mergeSha, baseTip: input.baseTip, image: runImage ?? trialImage(), run, deadline, signal: input.signal, transport, hosts: readings, onWait: imageWait });
      const host = readings.filter(reading => underHeatLimit(reading) && reading.compose)
        .sort((a, b) => Number(supportsCheckImages(b.verbs)) - Number(supportsCheckImages(a.verbs)) || realFreeCores(b) - realFreeCores(a))[0];
      if (!host) {
        const hotHosts = readings.filter(reading => !reading.away && reading.compose && !underHeatLimit(reading)).map(reading => reading.name);
        if (hotHosts.length) await recordHeatFallback(input.root, { kind: 'check', count: 1, at: new Date().toISOString(), hosts: hotHosts }).catch(() => {});
        return here(`no host is ready (${readings.map(reading => `${reading.name}: ${reading.away ? reading.reason ?? 'away' : !reading.compose ? 'no Docker Compose plugin: install docker-compose-plugin there' : reading.reason ?? 'too hot'}`).join('; ')})`, readings.map(reading => reading.name));
      }
      enterStep(`tests: ${check.check} on ${host.name}`);
      const probe = tcpAcceptProbe(check.services!.map(({ service, port }) => ({ host: service, port })), 120_000);
      const ended = await session.check(host.name, { file: check.services![0]!.file, services: check.services!.map(({ service, port }) => ({ service, port })), cpus: Math.max(1, host.cores),
        argv: ['/bin/sh', '-c', `${probe.map(shellQuote).join(' ')} && exec ${check.argv.map(shellQuote).join(' ')}`] });
      input.onHostCheck?.({ check: check.check, host: host.name });
      for (const { step, ms } of ended.steps) input.onTiming?.(`${step}: ${check.check} on ${host.name}`, ms);
      log.push(`[remote] check ${check.check} ran on ${host.name}: ${ended.steps.map(({ step, ms }) => `${step} ${stepSeconds(ms)}`).join(', ')}`, `$ [${host.name}] ${check.argv.join(' ')}\n${ended.out}`);
      return { ok: ended.status === 0, out: ended.out, status: ended.status, signal: null, cause: undefined };
    } catch (error) {
      if (error instanceof HostDroppedError) {
        if (/CPU sensor|too hot/i.test(error.reason)) await recordHeatFallback(input.root, { kind: 'check', count: 1, at: new Date().toISOString(), hosts: [error.host] }).catch(() => {});
        return here(error.message, [error.host]);
      }
      if ((error as { timedOut?: boolean }).timedOut) throw new TrialTimeoutError('tests', Math.max(0, now() - startedAt), tail());
      throw error;
    } finally { await (session ? session.close() : transport.close()); }
  };
  // GY-3526: a worker verification's tests on this machine run on one shared host slot; a merge trial already holds its own.
  const onThisMachine = input.localSlot ? (await import('../master/verification-slots.js')).sharedHeavyJob(input.localSlot, { strictOnly: true }) : <T>(part: () => Promise<T>) => part();
  const runChecks = async (checks: RepositoryTrialCheck[]): Promise<TrialRun> => {
    // GY-2965: the item's bound E2E cases run against the head served here in the trial checkout, whatever test checks follow; a missing or failing case refuses the head (trialFailureReason).
    if (input.e2eProofs?.length) {
      enter('tests');
      enterStep(remoteTrial ? `tests: e2e on ${remoteTrial.shortHost}` : 'tests: e2e');
      // Run the candidate's proof against the base application, including edited cases and assertion scripts.
      const overlay = kept ? e2eOverlay : (input.e2eFrom ? String(await run('git', ['-C', localPrepared ? worktree : input.root, 'diff', '--name-only', '-z', input.mergeSha, input.e2eFrom, '--', 'e2e/', 'tests/'], { timeoutMs: remaining() })).split('\0').filter(Boolean) : []);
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
      const runE2e = async () => {
        if (overlay.length) {
          await ensureLocalReady({ build: true });
          await run('git', ['-C', worktree, 'restore', '--source', input.e2eFrom!, '--staged', '--worktree', '--', ...overlay], { timeoutMs: remaining() });
        }
        try {
          // GY-4002: the head's cases that may run on a test machine run there as the daily catalog's do, the rest here at
          // the same time; a case a host faulted on, or no host took, runs here once after them, its fault in the log. Base proof runs (an overlay) stay here.
          const hosts = overlay.length ? [] : remoteTrial ? [remoteTrial.host] : (input.remote?.hosts ?? await shardHosts());
          const hostable: string[] = [], stay: string[] = [];
          for (const proof of hosts.length ? input.e2eProofs! : []) (await hostableTrialCase(worktree, proof.slice(4), localPrepared ? undefined : gitShow) ? hostable : stay).push(proof);
          if (!hostable.length) return await here(input.e2eProofs!);
          const [remote, local] = await Promise.all([
            trialE2eOnHosts({ root: input.root, commit: input.mergeSha, baseTip: input.baseTip, proofs: hostable, run, deadline, image: runImage, hosts, read: input.remote?.read, heatRereadMs: input.remote?.heatRereadMs, heatSleep: input.remote?.heatSleep, signal: input.signal })
              .catch(error => { log.push(`[remote] e2e cases run on this machine: ${error instanceof Error ? error.message : String(error)}`); return { cases: [], here: hostable, faults: [] }; }),
            here(stay),
          ]);
          e2eShare = { cases: input.e2eProofs!.length, remote: remote.cases.length };
          for (const entry of remote.cases) log.push(`[remote] ${entry.proof} ran on ${entry.host}`);
          for (const fault of remote.faults) log.push(`[remote] host fault: ${fault}; it runs on this machine`);
          local.push(...await here(remote.here));
          const order = new Map(input.e2eProofs!.map((proof, index) => [proof, index]));
          return [...remote.cases, ...local].sort((a, b) => (order.get(a.proof) ?? 0) - (order.get(b.proof) ?? 0));
        } finally {
          // Restore both edited and added proof files before any later base checks or concurrent passes.
          try { if (overlay.length) await run('git', ['-C', worktree, 'restore', '--source', input.mergeSha, '--staged', '--worktree', '--', ...overlay], { timeoutMs: remaining() }); }
          finally { if (needsExclusive && !proofOverlay.length) await releaseKeptLock(); }
        }
      };
      const ran = overlay.length ? await withLocalFallbackSlot(runE2e) : await runE2e();
      const failures = ran.filter(entry => entry.failed);
      cpu.finish(stepLabel, cpuBefore, failures.length > 0 && failures.every(entry => /timed?\s*out|did not answer .* within \d+s|timeout/i.test(entry.failingStep ?? '')), line => log.push(line));
      // GY-3180: a browser or runner that could not start judged nothing, so unless a case failed a step the trial ends with no verdict, as any host failure does.
      const host = ran.find(entry => entry.hostFailure);
      if (host && !ran.some(entry => entry.executed && entry.failed)) throw runnerFailure('tests', { ok: false, out: '', status: null, signal: null, cause: `e2e case ${host.case}: ${host.failingStep}` });
      // Bounded so the trial record the merge writer posts stays within its schema.
      e2e.push(...ran.filter(entry => !entry.hostFailure).map(entry => entry.failingStep ? { ...entry, failingStep: entry.failingStep.slice(0, 1000) } : entry));
    }
    const edited = kept ? proofOverlay : await editedProofFiles(localPrepared ? worktree : input.root);
    if (!edited.length) return testChecks(checks);
    return withLocalFallbackSlot(async () => {
      await ensureLocalReady({ build: true });
      await run('git', ['-C', worktree, 'restore', '--source', input.e2eFrom!, '--staged', '--worktree', '--', ...edited], { timeoutMs: remaining() });
      try { return await testChecks(checks, true); }
      finally {
        try { await run('git', ['-C', worktree, 'restore', '--source', input.mergeSha, '--staged', '--worktree', '--', ...edited], { timeoutMs: remaining() }); }
        finally { if (needsExclusive) await releaseKeptLock(); }
      }
    });
  };
  const testChecks = async (checks: RepositoryTrialCheck[], localOnly = false): Promise<TrialRun> => {
    if (!checks.length) {
      if (!nodePackage) return finishTests('pass', { passed: 0, failed: [], files: 0 });
      enter('tests');
      log.push(noTestCheckConfigured);
      return finishTests('pass', { passed: 0, failed: [noTestCheckConfigured], files: 0 });
    }
    enter('tests');
    const failed: string[] = [];
    let passed = 0, files = 0, runnerExit: number | null = 0;
    const groups: TrialGroup[] = [];
    let detail: { failingCase?: string | null; timedOut?: boolean } | undefined;
    let failingOutput: string | undefined;
    // GY-3599: the file that ran longest over every check, for the verdict and the Task page.
    let slowest: { file: string; durationMs: number } | undefined;
    const checkResults: Record<string, 'pass' | 'fail'> = {};
    const requestedChecks = new Set((input.checkProofs ?? []).map(proof => proof.slice('check:'.length)));
    const boundFiles = input.files ?? input.changedFiles;
    const withMeta = (verdict: TrialRun): TrialRun => ({
      ...verdict,
      ...(slowest ? { slowest } : {}),
      ...(Object.keys(checkResults).length ? { checks: checkResults } : {}),
    });
    const covers = (check: RepositoryTrialCheck) => !!check.selection && boundFiles.some(file => new RegExp(check.selection!.pattern).test(file));
    // GY-3921: with no selected check covering the bound test files, a test runner with no selection is what runs them.
    const viaRunner = (boundFiles.length > 0 || input.boundOnly === 'tests') && !checks.some(covers);
    for (const check of checks) {
      if (check.paths && !touchesPaths(input.changedFiles, check.paths) && !requestedChecks.has(check.check)) continue;
      // GY-3921: a bound-only run starts a check for a check: proof or to run its bound test files, never one nobody reads.
      if (input.boundOnly && !requestedChecks.has(check.check) && !covers(check) && !(viaRunner && !check.selection && (check.check === 'test' || check.argv.includes('test')))) continue;
      if (check.selection) {
        const selected = await withServices(check, () => runSelected(check, localOnly));
        if ('services' in selected) { checkResults[check.check] = 'fail'; failed.push(check.check); detail = { failingCase: selected.services }; runnerExit = null; break; }
        passed += selected.tests.passed; files += selected.tests.files;
        failed.push(...selected.tests.failed); groups.push(...(selected.groups ?? []));
        runnerExit = selected.runnerExit ?? null;
        if (selected.slowest && selected.slowest.durationMs > (slowest?.durationMs ?? -1)) slowest = selected.slowest;
        checkResults[check.check] = failed.length ? 'fail' : 'pass';
        if (failed.length) return withMeta(await finishTests('pass', { passed, failed, files }, runnerExit, groups, selected.logTail));
        continue;
      }
      files++;
      enterStep(remoteTrial && !localOnly ? `tests: ${check.check} on ${remoteTrial.shortHost}` : `tests: ${check.check}`);
      const ran = (!localOnly && remoteTrial && !check.services?.length)
        ? await remoteStep('tests', check.argv, undefined, { network: true })
        : (!localOnly && check.services?.length ? await onHost(check) : null) ?? await withLocalFallbackSlot(async () => { await ensureLocalReady({ build: true }); return withServices(check, () => onThisMachine(() => child('tests', check.argv[0]!, check.argv.slice(1)))); });
      if ('services' in ran) { checkResults[check.check] = 'fail'; failed.push(check.check); detail = { failingCase: ran.services }; runnerExit = null; break; }
      if (hostEnded(ran)) throw runnerFailure('tests', ran);
      if (!ran.ok) {
        checkResults[check.check] = 'fail';
        // GY-2960: name the failing test files and first case from the check's output, not only the check.
        const parsed = repositoryCheckFailure(ran.out);
        failed.push(...(parsed.files.length ? parsed.files : [check.check]));
        detail = { failingCase: parsed.firstCase, timedOut: parsed.timedOut };
        failingOutput = log.at(-1);
        runnerExit = exitCode({ status: ran.status, signal: ran.signal, cause: ran.cause });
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
    const strategy = check.selection!;
    const selector = checkCommandArgv(strategy.command)!, pattern = new RegExp(strategy.pattern);
    const select = async () => {
      // A selection child the host killed or could not start is no verdict (GY-1832); only one that exits non-zero fails the selection.
      // GY-3787: it takes no container slot and waits on no sensor: it is one short process, and every test waits on it.
      // GY-3192: the base tip lets the selection narrow each changed file to the declarations its diff touches.
      // GY-3635, GY-3914: unless the candidate's change to the selector was approved in review, write the base commit's copy of the selector script into the trial's own temporary directory and run it from there — never write inside the candidate's tree.
      const selectorArgs = selector.slice(1);
      const selectorIndex = input.baseTip && !input.selectorApproved
        ? selectorArgs.findIndex(arg => !arg.startsWith('-') && /\.(?:[cm]?js|ts)$/.test(arg))
        : -1;
      const selectorScript = selectorIndex >= 0 ? selectorArgs[selectorIndex] : undefined;
      let selectorDirectory: string | null = null;
      let selection: Ended;
      // GY-3866: an item's trial narrows to the direct importers of its changed files; the batch gate and reruns keep the transitive selection.
      const narrow = input.key !== gateTrialKey && !input.rerun;
      const runSelectorRemotely = !!remoteTrial && !localOnly && !(selectorScript && await (async () => {
        const baseSelector = await Promise.resolve(run('git', ['-C', input.root, 'show', `${input.baseTip}:${selectorScript}`], { timeoutMs: remaining() })).then(String, () => null);
        if (baseSelector === null) return false;
        const headSelector = await gitShow(selectorScript).catch(() => null);
        return headSelector !== baseSelector;
      })());
      if (runSelectorRemotely) {
        selection = await remoteStep('selection', [selector[0]!, ...selectorArgs, ...input.changedFiles], input.baseTip ? { GRAPHYARD_SELECTION_BASE: input.baseTip, ...(narrow ? { GRAPHYARD_SELECTION_IMPORTERS: '1' } : {}) } : undefined, { network: true });
      } else {
        selection = await withLocalFallbackSlot(async () => {
          await ensureLocalReady({ build: false });
          if (selectorScript) {
            const baseSelector = await Promise.resolve(run('git', ['-C', input.root, 'show', `${input.baseTip}:${selectorScript}`], { timeoutMs: remaining() })).then(String, () => null);
            if (baseSelector !== null) {
              const segments = selectorScript.split('/').filter(part => part && part !== '.');
              let safeInTree = segments.length > 0;
              for (let depth = 1; safeInTree && depth <= segments.length; depth++) {
                const info = await lstat(join(worktree, ...segments.slice(0, depth))).catch(() => null);
                safeInTree = !!info && !info.isSymbolicLink() && (depth < segments.length ? info.isDirectory() : info.isFile());
              }
              const matchesBase = safeInTree && await readFile(join(worktree, ...segments), 'utf8').catch(() => null) === baseSelector;
              if (!matchesBase) {
                selectorDirectory = await mkdtemp(join(temporary!, 'selector-'));
                for (let depth = 0; depth < segments.length; depth++) {
                  const sourceDirectory = join(worktree, ...segments.slice(0, depth));
                  const targetDirectory = join(selectorDirectory, ...segments.slice(0, depth));
                  await mkdir(targetDirectory, { recursive: true });
                  const info = await lstat(sourceDirectory).catch(() => null);
                  if (!info?.isDirectory()) continue;
                  for (const entry of await readdir(sourceDirectory).catch(() => [] as string[])) {
                    if (entry !== segments[depth]) await symlink(join(sourceDirectory, entry), join(targetDirectory, entry));
                  }
                }
                const copiedSelector = join(selectorDirectory, ...segments);
                await writeFile(copiedSelector, baseSelector, 'utf8');
                selectorArgs[selectorIndex] = copiedSelector;
              }
            }
          }
          try {
            return await child('selection', selector[0]!, [...selectorArgs, ...input.changedFiles], input.baseTip ? { wrapper: unqueued, env: { ...env, GRAPHYARD_SELECTION_BASE: input.baseTip, ...(narrow ? { GRAPHYARD_SELECTION_IMPORTERS: '1' } : {}) } } : { wrapper: unqueued });
          } finally {
            if (selectorDirectory) await rm(selectorDirectory, { recursive: true, force: true }).catch(() => {});
          }
        });
      }
      if (hostEnded(selection)) throw runnerFailure('selection', selection);
      if (!selection.ok) return null;
      const counts = narrow ? selectionCounts(selection.out.split('\n')[0] ?? '') : null;
      let selected = selection.out.split('\n').map(line => line.trim()).filter(line => pattern.test(line));
      if (counts) {
        const all = String(await Promise.resolve(run('git', ['-C', input.root, 'ls-tree', '-r', '--name-only', input.mergeSha], { timeoutMs: remaining() })).catch(() => '')).split('\n').filter(line => pattern.test(line)).length;
        await recordTestSelection(input.root, { ...counts, ...(all ? { all } : {}), key: input.key, files: selected }).catch(() => {});
      }
      // GY-3418: a selected file that passed in an earlier trial with the same content, imports, data
      // files and dependencies is not run again; the proof files the caller adds always run. GY-3639:
      // each file's key decides alone, so a doc or a case edited beside code leaves the others cached.
      const cached = dependencies
        ? cachedPasses(caches, localPrepared ? testResultKeys(worktree, selected, dependencies) : testResultKeysFromGit(input.root, input.mergeSha, selected, dependencies))
        : new Set<string>();
      if (cached.size) {
        log.push(`test-result cache: ${cached.size} file(s) passed in an earlier trial with the same content, imports and dependencies, so they are not run again: ${[...cached].join(', ')}`);
        selected = selected.filter(file => !cached.has(file));
      }
      return { selected, cached };
    };
    // GY-3787: one selection per trial. A rerun runs the files it was given, and a retry the ones the first attempt selected;
    // a rerun given no test file of this check (another check failed first) selects as a trial does.
    const given = input.files?.filter(file => pattern.test(file));
    const reruns = given && (given.length || !input.files!.length);
    let chosen = reruns ? { selected: given, cached: new Set<string>() } : input.selections?.get(check.check);
    if (!chosen) {
      enter('selection');
      enterStep(remoteTrial ? `selection on ${remoteTrial.shortHost}` : 'selection');
      chosen = await select() ?? undefined;
      if (!chosen) return result({ passed: 0, failed: [strategy.command], files: 0 });
      input.selections?.set(check.check, chosen);
    }
    const { selected, cached } = chosen;
    let files = selected;
    try { if (input.selectFiles && !reruns) files = await input.selectFiles(selected, remaining()); }
    catch (error) {
      if ((error as { timedOut?: boolean }).timedOut) throw new TrialTimeoutError('selection', Math.max(0, now() - startedAt), tail());
      throw runnerFailure('selection', endedOf(error, output(error)));
    }
    // A cached pass counts in the verdict as the pass it was; a file selectFiles runs anyway counts once.
    const counted = new Set([...files, ...cached]).size;
    if (dependencies) testCache = { cached: testCache.cached + counted - files.length, ran: testCache.ran + files.length };
    // An affected selection of nothing runs nothing.
    if (!files.length) return result({ passed: counted, failed: [], files: counted });
    enter('tests');
    enterStep(remoteTrial ? `tests on ${remoteTrial.shortHost}` : 'tests');
    // Each shard is one runner process over the same checkout, `lanes` of them at once. Failing per-file
    // records decide which files failed; the human-readable log is read when those records name none —
    // including a partial-record run that finished some files and printed a named failure for another
    // (GY-1548). A shard that ends non-zero naming no failing file is a runner failure, unless another
    // shard named one: a named failing test is the merge's, and stays a failing verdict.
    const cores = cpu.cores();
    // GY-4176: a trial placed whole on a build machine runs its remoteable shards in that machine's already-prepared checkout.
    const wholeRemote = remoteTrial && !localOnly ? remoteTrial : null;
    // GY-3412: with added hosts, every host is read once and the selection is cut for this machine's
    // lanes plus the real free cores of every remote host under its heat limit.
    const hosts = localOnly ? [] : wholeRemote ? [wholeRemote.host] : (input.remote?.hosts ?? await shardHosts());
    // GY-3534: one SSH transport carries the probe and every shard, over a few multiplexed connections per host.
    const transport = wholeRemote ? wholeRemote.transport : hosts.length ? shardSshSession(run) : undefined;
    const readHosts = (named: readonly string[]) => (input.remote?.read ?? ((targets, shared) => readShardHosts(targets, run, cores, shared, input.remote?.hostsFile)))(named, transport!);
    const initialReadings = wholeRemote
      ? [{ name: hostname(), cores, busy: 0, steal: 0, celsius: null, limit: Infinity, away: false }, wholeRemote.reading]
      : hosts.length ? await readHosts(hosts) : [];
    const readings = wholeRemote
      ? initialReadings
      : hosts.length
        ? [initialReadings[0]!, ...(await rereadHotHosts(initialReadings.slice(1), async named => (await readHosts(named)).slice(1), { delayMs: input.remote?.heatRereadMs, sleep: input.remote?.heatSleep, signal: input.signal }))]
        : [];
    const remoteLanes = readings.slice(1).filter(underHeatLimit).reduce((sum, reading) => sum + Math.floor(realFreeCores(reading)), 0);
    // GY-3419, GY-3612: test files naming Docker or host-pinned confinement stay local-only;
    // database and browser tests run on remote shards (browser tests stay local when the trial image
    // lacks a browser, recorded once). Each pool is cut into its own shards, so a local-only file
    // never pins a whole shared shard to this machine, and placement keeps local-only shards here.
    const readTestSource = (file: string) => localPrepared ? readFile(join(worktree, file), 'utf8') : gitShow(file);
    const split = await splitLocalOnlyTests(files, readTestSource,
      hosts.length ? { remoteBrowser: () => trialImageHasBrowser(runImage ?? trialImage(), run) } : {});
    if (split.browserLocalOnly) log.push('browser tests stay on this machine: the trial image lacks a browser');
    const durations = localPrepared
      ? await checkoutDurations(worktree, input.root, strategy.durations, { baseTip: input.baseTip, selectorApproved: input.selectorApproved, run })
      : strategy.durations
        ? Object.assign({}, ...await Promise.all([
          Promise.resolve(run('git', ['-C', input.root, 'show', `${input.baseTip && !input.selectorApproved ? input.baseTip : input.mergeSha}:${strategy.durations}`])).then(text => durationsIn(String(text)), () => ({})),
          readFile(refreshedDurationsPath(input.root, strategy.durations), 'utf8').then(durationsIn, () => ({})),
        ]))
        : {};
    const shards: string[][] = [], pinned: boolean[] = [];
    for (const pool of [{ files: split.remoteable, lanes: wholeRemote ? Math.max(1, remoteLanes) : trialShardLanes(cores) + remoteLanes, local: false }, { files: split.localOnly, lanes: trialShardLanes(cores), local: true }])
      for (const group of input.groupSize === undefined ? shardTestFiles(pool.files, pool.lanes, durations) : groupTestFiles(pool.files, input.groupSize)) { shards.push(group); pinned.push(pool.local); }
    const slots = await import('../master/verification-slots.js');
    const slotsDirectory = setting(slots.slotsDirectoryVariable);
    const { lanes, breadth } = trialShardBreadth(wholeRemote ? wholeRemote.reading.cores : cores, shards.length, wholeRemote ? null : await trialAffordableFiles(input.memory));
    input.onTiming?.(`tests: ${lanes} lanes, breadth ${breadth}`, 0);
    const settledShards: ({ group: TrialGroup; entries: string[]; unattributed: TrialRunnerError | null; passed: string[]; records: string; machine: string; durationMs: number; finishedAt: number } | undefined)[] = [];
    const localMachine = machineName(readings[0]?.name ?? hostname());
    let stopped: unknown = null;
    // GY-3599: each shard's end sends the trial's counts so far with the running step, so the Task page shows them while the trial runs. What it printed so far goes with the first shard that ends and with each failing shard, so a report stays small.
    let outputShown = false;
    // A shard a host turned away is noted after every shard's output, so the note stays in the log tail kept on the item.
    const dropped = new Map<string, HostDroppedError>();
    const session = wholeRemote ? wholeRemote.session : hosts.length ? remoteShardSession({ root: input.root, sha: input.mergeSha, baseTip: input.baseTip, image: runImage ?? trialImage(), run, deadline, signal: input.signal, transport, hosts: readings, onWait: imageWait,
      silenceMs: input.remote?.silenceMs, silencePollMs: input.remote?.silencePollMs, hostsFile: input.remote?.hostsFile,
      readHost: async target => (await readHosts([target]))[1] ?? null,
      onLog: line => { log.push(line); input.onLog?.(line); } }) : null;
    // One shard on this machine, or on `remote`; a remote host that turned it away rethrows, so it runs elsewhere.
    const shard = async (index: number, remote?: string) => {
      const group = shards[index]!, entries: string[] = [];
      try {
        const argv = (list: string, records: string) => [...check.argv.slice(1), ...input.reporter?.args ?? [], '--files-from', list, '--durations', records, `--test-concurrency=${breadth}`, `--file-timeout=${trialFileTimeoutMs}`];
        const shardAt = now();
        let tests: Ended, recordText: string, verdictError: string | undefined;
        let shardDurationMs = 0, shardFinishedAt = shardAt;
        try {
          if (remote) {
            // GY-3528: a shard placed on a host takes a slot on that host's share, never this machine's; a spent share tries another host until one frees.
            // GY-4176: a trial placed whole on a build machine already holds that machine's heavy-job trial slot.
            const held = !wholeRemote && slotsDirectory ? await slots.takeHostSlot(slotsDirectory, remote, `${slots.testMergeLabel(input.key ?? input.mergeSha.slice(0, 12))} shard ${index + 1}`, setting(slots.projectVariable)) : null;
            if (!wholeRemote && slotsDirectory && !held) throw new HostBusyError(remote);
            // GY-3910: the shard may use the host's cores, as a shard on this machine does; held to its breadth (one CPU), a file running four browsers took 60 s.
            const cpus = Math.max(breadth, Math.floor(readings[hosts.indexOf(remote) + 1]?.cores ?? 0));
            const ended = await session!.run(remote, index, group, (list, records) => [check.argv[0]!, ...argv(list, records)], cpus).finally(() => held?.release());
            entries.push(`$ [${remote}] ${check.argv.join(' ')} (shard ${index + 1})\n${ended.out}`);
            tests = { ok: ended.ok, out: ended.out, status: ended.status, signal: null, cause: undefined };
            recordText = ended.records;
            verdictError = ended.verdictError;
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
        // Only the shard's own files count: the records and the log may name a file a test ran or printed itself (GY-1645).
        const namedByRecords = recorded.filter(record => !record.passed && group.includes(record.file)).map(record => record.file);
        const reportedPassing = recorded.filter(record => record.passed && group.includes(record.file)).map(record => record.file);
        const failing = verdictError ? [verdictError]
          : [...new Set(namedByRecords.length ? namedByRecords : tests.ok ? [] : failingFilesInLog(tests.out, group))];
        // GY-3418: the files that passed — the whole shard when it exited 0 naming none, else those its records name passing (never when the verdict lacked a valid nonce or the shard failed without naming a file).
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
        // A remote shard past the deadline ends the trial as a timeout, as a local one does.
        stopped ??= (error as { timedOut?: boolean }).timedOut ? new TrialTimeoutError('tests', Math.max(0, now() - startedAt), tail()) : error;
      }
    };
    // The shards' files stay declared on the host's verification slots until every shard stops, so a suite that starts meanwhile deducts them before they allocate.
    const release = wholeRemote ? async () => {} : await declareTrialFiles(slotsDirectory, input.key ?? input.mergeSha.slice(0, 12), lanes * breadth);
    try {
      // A lane takes the next shard until none is left or another lane's shard ended the trial; a running shard is always awaited, never orphaned.
      // GY-3706: a host takes as many shards as it has free cores, less two.
      const hostShare = (host: string) => wholeRemote ? Infinity : slotsDirectory ? slots.hostShardRoom(slotsDirectory, host) : Infinity;
      const local: PlacedHost<string> = { name: readings[0]?.name ?? 'local', room: lanes, reading: readings[0] ?? { name: 'local', cores, busy: 0, steal: 0, celsius: null, limit: Infinity, away: false } };
      const placed = [local, ...hosts.map((host, index) => {
        const reading = readings[index + 1]!;
        const byCores = Math.max(wholeRemote ? 1 : 0, Math.floor(realFreeCores(reading) / breadth));
        const byShare = reading.share ? Math.min(reading.share.shardsTotal, Math.max(reading.share.shards, Math.min(Math.max(0, reading.share.shardsTotal - reading.share.shardsOthers), byCores))) : byCores;
        return { name: host, remote: host, reading, room: Math.min(byShare, hostShare(host)) };
      })];
      const placement = await (async () => {
        if (!wholeRemote) {
          return runShardsOnHosts({ count: shards.length, hosts: placed, breadth, pinned, stopped: () => stopped !== null,
            run: (host, index) => shard(index, host.remote) });
        }
        // GY-4176: keep remoteable shards on the build host (never spilling onto the Lead while the
        // host is up), and run local-only shards concurrently under a scoped Lead slot that releases
        // immediately once the local-only shards finish — without running a second build on the Lead.
        const remoteIndices = shards.map((_, index) => index).filter(index => !pinned[index]);
        const localIndices = shards.map((_, index) => index).filter(index => pinned[index]);
        const ran: string[] = [];
        const droppedHosts = new Set<string>();
        let queuedWhileIdle = 0;
        const runRemotePool = async () => {
          if (!remoteIndices.length) return;
          const remoteOnly = [{ ...local, room: 0 }, ...placed.slice(1)];
          const res = await runShardsOnHosts({
            count: remoteIndices.length,
            hosts: remoteOnly,
            breadth,
            stopped: () => stopped !== null,
            run: (host, pos) => shard(remoteIndices[pos]!, host.remote),
          });
          queuedWhileIdle += res.queuedWhileIdle;
          for (const host of res.dropped) droppedHosts.add(host);
          const unfinished: number[] = [];
          remoteIndices.forEach((shardIndex, pos) => {
            if (settledShards[shardIndex]) ran[shardIndex] = res.ran[pos] ?? wholeRemote.host;
            else if (stopped === null) unfinished.push(shardIndex);
          });
          if (unfinished.length) {
            await withLocalFallbackSlot(async () => {
              await ensureLocalReady({ build: true });
              const fallback = await runShardsOnHosts({
                count: unfinished.length,
                hosts: [local],
                breadth,
                stopped: () => stopped !== null,
                run: (_host, pos) => shard(unfinished[pos]!),
              });
              unfinished.forEach((shardIndex, pos) => { if (fallback.ran[pos]) ran[shardIndex] = fallback.ran[pos]!; });
            });
          }
        };
        const runLocalPool = async () => {
          if (!localIndices.length) return;
          await withLocalFallbackSlot(async () => {
            await ensureLocalReady({ build: false });
            const localOnlyRes = await runShardsOnHosts({
              count: localIndices.length,
              hosts: [local],
              breadth,
              stopped: () => stopped !== null,
              run: (_host, pos) => shard(localIndices[pos]!),
            });
            localIndices.forEach((shardIndex, pos) => { if (localOnlyRes.ran[pos]) ran[shardIndex] = localOnlyRes.ran[pos]!; });
          });
        };
        await Promise.all([runRemotePool(), runLocalPool()]);
        return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...droppedHosts] };
      })();
      const fileDurations: { file: string; durationMs: number }[] = [];
      let lastShard: LastShardTiming | undefined;
      let lastFinishedAt = -Infinity;
      for (let index = 0; index < settledShards.length; index++) {
        const settled = settledShards[index];
        if (!settled) continue;
        const shardFiles: { file: string; durationMs: number }[] = [];
        for (const line of settled.records.split('\n')) {
          try {
            const record = JSON.parse(line) as { file?: unknown; durationMs?: unknown };
            if (typeof record.file === 'string' && typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)) {
              fileDurations.push({ file: record.file, durationMs: record.durationMs });
              if (settled.group.files.includes(record.file)) shardFiles.push({ file: record.file, durationMs: record.durationMs });
            }
          } catch { /* ignore non-JSON lines */ }
        }
        if (settled.finishedAt > lastFinishedAt || (settled.finishedAt === lastFinishedAt && settled.durationMs > (lastShard?.durationMs ?? -1))) {
          lastFinishedAt = settled.finishedAt;
          shardFiles.sort((a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file));
          lastShard = {
            shard: index + 1,
            machine: settled.machine,
            durationMs: Math.round(settled.durationMs),
            files: Object.fromEntries(shardFiles.map(entry => [entry.file, Math.round(entry.durationMs)])),
          };
        }
      }
      // GY-3838, GY-4285: a merge trial's or release check's per-file durations and last-finishing shard, for lead status and the planner; a rerun or a worker's verification is neither.
      if (fileDurations.length && !input.rerun && !input.localSlot) await recordTrialTimings(input.root, { at: new Date().toISOString(), run: input.key === gateTrialKey ? 'release check' : 'merge trial', commit: input.mergeSha,
        files: Object.fromEntries(fileDurations.map(entry => [entry.file, Math.round(entry.durationMs)])), ...(lastShard ? { lastShard } : {}) }).catch(() => {});
      if (input.onMetrics) {
        const shardsPerHost: Record<string, number> = {};
        for (const host of placement.ran) {
          const name = host === 'local' ? hostname() : host;
          shardsPerHost[name] = (shardsPerHost[name] ?? 0) + 1;
        }
        const hostTemperatures: Record<string, number | null> = readings.length
          ? Object.fromEntries(readings.map(reading => [reading.name, reading.celsius]))
          : {};
        input.onMetrics({ shardsPerHost, hostTemperatures, fileDurations });
      }
      if (hosts.length) {
        const hotHosts = [
          ...readings.slice(1).filter(reading => !reading.away && !underHeatLimit(reading)).map(reading => reading.name),
          ...[...dropped.entries()].filter(([, error]) => /CPU sensor|too hot/i.test(error.reason)).map(([name]) => name),
        ];
        if (hotHosts.length) {
          const fallbackShards = placement.ran.filter((name, index) => name === local.name && !pinned[index]).length;
          if (fallbackShards > 0) await recordHeatFallback(input.root, { kind: 'shard', count: fallbackShards, at: new Date().toISOString(), hosts: [...new Set(hotHosts)] }).catch(() => {});
        }
        await recordRemoteShardRun(input.root, { ...(input.localSlot ? { label: input.localSlot } : {}), at: new Date().toISOString(), wallMs: Math.max(0, now() - startedAt), shards: placement.ran.length, remote: placement.ran.filter(name => name !== local.name).length, ...(e2eShare ? { e2e: e2eShare } : {}),
          queuedWhileIdle: placement.queuedWhileIdle, host: local.name, celsius: local.reading.celsius,
          hosts: readings.map(reading => ({ name: reading.name, away: reading.away || placement.dropped.includes(reading.name), reason: dropped.get(reading.name)?.reason ?? reading.reason, celsius: reading.celsius, freeCores: Math.round(realFreeCores(reading) * 10) / 10 })) }).catch(() => {});
      }
    } finally { await release(); if (!wholeRemote) await session?.close(); }
    const ran = settledShards.filter(shard => shard !== undefined);
    for (const shard of ran) log.push(...shard.entries);
    log.push(...[...dropped.values()].map(error => `[remote] ${error.message}; its shard runs on another host`));
    // A shard past the deadline ends the trial as a timeout once every shard has stopped, its log holding what the others printed.
    if (stopped instanceof TrialTimeoutError) throw new TrialTimeoutError('tests', Math.max(0, now() - startedAt), tail());
    if (stopped !== null) throw stopped;
    const groups = ran.map(shard => shard.group);
    // GY-3418: a trial's passing files key the test-result cache (a worker's own run never reaches here).
    const passedFiles = ran.flatMap(shard => shard.passed);
    if (dependencies && passedFiles.length) {
      const keys = localPrepared ? testResultKeys(worktree, passedFiles, dependencies) : testResultKeysFromGit(input.root, input.mergeSha, passedFiles, dependencies);
      await recordPasses(caches, [...keys.values()]).catch(() => {});
    }
    const failingOutput = ran.filter(shard => shard.group.failed.length).map(shard => shard.entries.at(-1)!);
    const unattributed = ran.find(shard => shard.unattributed)?.unattributed ?? null;
    const failed = [...new Set(groups.flatMap(group => group.failed))];
    if (!failed.length && unattributed) throw unattributed;
    // GY-3542: a passing trial's own timings balance the next trial's shards.
    if (!failed.length && strategy.durations) await refreshDurations(input.root, strategy.durations, ran.map(shard => shard.records).join('\n'), files).catch(() => {});
    const worst = groups.find(group => group.status !== 0);
    const slowest = slowestFile(ran.map(shard => shard.records).join('\n'));
    return { ...result({ passed: Math.max(0, counted - failed.length), failed, files: counted }, worst ? exitCode({ status: worst.status, signal: worst.signal, cause: undefined }) : 0, groups,
      failingOutput.length && log.join('\n').length > tailLength ? failureTail(failingOutput) : tail()), ...(slowest ? { slowest } : {}) };
  };
  const runBody = async (): Promise<TrialRun> => {
    const scanned = await scan();
    if (scanned) return scanned;
    const built = await build();
    if (built) return built;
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
            await remoteTrial!.session.close().catch(() => {});
            remoteTrial = null;
          }
        }
      }
      return await withLocalFallbackSlot(async () => {
        await prepare();
        const imaged = await image();
        if (imaged) return imaged;
        return await runBody();
      });
    } catch (error) {
      if (error instanceof TrialTimeoutError || error instanceof TrialRunnerError || trialOverloadFault(error)) throw error;
      log.push(`trial checkout failed: ${error instanceof Error ? error.message : String(error)}`);
      if ((error as { timedOut?: boolean }).timedOut || now() >= deadline) throw new TrialTimeoutError(phase, Math.max(0, now() - startedAt), tail());
      // A checkout git could not make, a list or link the host could not write: the host's failure, not the merge's (GY-1832), so no verdict.
      throw error;
    }
  };
  // The checkout goes whatever the trial did; a removal that fails is reported, never swallowed.
  const cpu = trialCpuMonitor(input.cpu, input.cores);
  let settled: { verdict: TrialRun } | { error: unknown };
  try { settled = { verdict: await trial() }; } catch (error) { settled = { error }; } finally {
    cpu.close();
    closeStep();
    const activeRemote = remoteTrial as { session: ReturnType<typeof remoteShardSession> } | null;
    if (activeRemote) { await activeRemote.session.close().catch(() => {}); remoteTrial = null; }
    const activeFallback = localFallbackSlot as HeldSlot | null;
    if (activeFallback) { activeFallback.release(); localFallbackSlot = null; }
  }
  // An attempt that reached no verdict keeps the phase it ended in and every phase's time (GY-1832).
  if ('error' in settled && typeof settled.error === 'object' && settled.error) attemptContext.set(settled.error, { phase, phases: enter() });
  // A root that was clean when chosen and is not now may have shadowed the trial's lookups: whatever it answered is no verdict.
  if (guarded && lookupPoisoned(guarded)) { settled = { error: new TrialEnvironmentError(guarded) }; attemptContext.set(settled.error as object, { phase, phases: enter() }); }
  // The temporary directory goes with it: a failure to remove any is the cleanup's, naming the directory, and none stops the others.
  // The short checkout's files go first, so the session's removal prunes its registration in the repository.
  const failures: { directory: string; cause: unknown }[] = [];
  for (const directory of [temporary, home, place]) if (directory) await clear(directory).catch(cause => { failures.push({ directory, cause }); });
  const activeCheckout = checkout as Awaited<ReturnType<typeof allocateSessionCheckout>> | null;
  if (activeCheckout) await (input.remove ?? removeSessionCheckout)(input.root, input.base, activeCheckout.directory, input.run).catch(cause => { failures.push({ directory: activeCheckout.directory, cause }); });
  // GY-3589: the kept built tree stays for the next pass on the same commit; this pass's lock and use go.
  await releaseKeptLock();
  await releaseKeptUse();
  const failure = failures[0];
  if (failure) {
    const outcome = 'verdict' in settled ? `the trial itself answered build ${settled.verdict.build}, ${settled.verdict.tests.failed.length} failing test file(s)` : `the trial itself failed: ${settled.error instanceof Error ? settled.error.message : String(settled.error)}`;
    const cleanup = new TrialCleanupError(failure.directory, 'verdict' in settled ? settled.verdict : null, failure.cause, outcome);
    attemptContext.set(cleanup, { phase, phases: enter() });
    throw cleanup;
  }
  if ('error' in settled) throw settled.error;
  return settled.verdict;
}
