// `mainworks upgrade` (GY-1962): one command moves the CLI checkout, the server, the loop and
// executors, and the managed repository's generated files to one dated release, in order.
import { heldLocksVariable, imageLock, withHostLock } from '../host-lock.js';
import { createRequire } from 'node:module';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeBackupFile } from '../backup.js';
import { Store } from '../store.js';
import { checkoutRelease, compareDateVersions, datedVersionPattern, graphyardBaseBranch, mainworksUpstreamUrl, mainworksVerifiedRef, imageRepository, installationRoot, recordCommit, recordedCommit, type Release } from '../release.js';
import { repositoryFromRemote } from '../onboarding.js';
import { installDirectory, readInstallRecord, type InstallRecord } from '../install/secrets.js';
import { installIdFor } from '../install/types.js';
import { loopUnitDirectory, loopUnitOf, repointDeployUnit, testSuiteHomeGuard, type LoopSupervisorHost } from '../install/loop-unit.js';
import { localDatabaseUrl, localPaths, readLocalEnvironment } from '../install/local-runtime.js';
import { redeployArguments } from '../install/index.js';
import type { ChildRun } from '../child-runner.js';
import { deployRecordPath, releaseHandover, watchMain, type DeployWatchPorts, type StoppedPlanePorts } from '../deploy-watch.js';
import { checkServedApp } from '../app-feature-check.js';
import { installCommand, readServeRecord, serveBaselineCheckoutPath, serveCheckoutPath, servedApplication, serveEnvironment, serveRecordPath, watchServe, type ServeDeclaration, type ServePorts } from '../serve-app.js';
import { defaultChildRun } from '../child-runner.js';
import { migrateHerdr } from '../herdr-migration.js';
import { loadMasterConfig } from '../master/config.js';
import { cliReleasePath, activeCliRoot, ensureDeployCheckout, prepareCliRelease, publishCliRelease, writeUserLauncher } from '../install/cli-release.js';
import { knownGoodState, pinKnownGood } from '../master/known-good.js';
import { heavyJobsDirectory, joinHostHeavyBudget, liveSlots, withHeavyJob } from '../master/verification-slots.js';
import { readReviewLedger } from '../reviewer.js';
import { readProducerLedger } from '../producer.js';
import { hasRunningWorker } from '../headless-session.js';
import { pullLine, readImagePulls } from '../install/image-pulls.js';
import { setting } from '../setting.js';
import { stateDirectory } from '../install/layout.js';
import { unitLauncherCheckout } from '../loop-code.js';
import { cliCommit } from '../protocol-version.js';

export type UpgradeStepId = 'checkout' | 'npm-ci' | 'backup' | 'redeploy' | 'restart' | 'refresh' | 'health';
export interface UpgradeStep { id: UpgradeStepId; title: string; command: string }
export interface UpgradeTarget { version: string; revision: string; schema: number | null }
export interface UpgradeInputs {
  cliRoot: string; repoRoot: string; current: Release; target: UpgradeTarget;
  /** The generation the database is migrated to, or null when it could not be read. */
  databaseSchema: number | null;
  install: InstallRecord | null; url: string | null; backupFile: string;
  /** Tracked files modified in the CLI checkout: checkout keeps them, so the target would run mixed source. */
  cliChanges: string[];
  /** The image the redeploy names instead of the target's published one: a compose install's own build (GY-1982). */
  image?: string;
  /** GY-3524: the database the backup reads; a credential, so no plan, record or output names it. */
  databaseUrl?: string | null;
}
export interface UpgradePlan {
  from: Release; to: UpgradeTarget; databaseSchema: number | null; steps: UpgradeStep[]; rollback: string; cliChanges: string[];
  /** When the target migrates the database: what a failure at or after the redeploy names instead of the rollback, which the migrated database would refuse. */
  rollforward: string | null;
}

/** A shell word: plain when it needs no quoting, otherwise single-quoted. */
const shellWord = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
const cli = (root: string, ...args: string[]) => ['node', JSON.stringify(join(root, 'bin/graphyard.mjs')), ...args.map(shellWord)].join(' ');
const npmCiCommand = (root: string) => `npm ci --prefix ${JSON.stringify(root)}`;
/** The command that returns to `previous`: the same upgrade towards its release, or its commit when it had none. */
export const rollbackCommand = (previous: Release, cliRoot: string) => previous.released
  ? `mainworks upgrade --to ${shellWord(previous.version)}`
  : `git -C ${JSON.stringify(cliRoot)} checkout --detach ${shellWord(previous.revision)} && npm ci --prefix ${JSON.stringify(cliRoot)}, then redeploy the image the server ran before`;

/**
 * The ordered steps from the current release to the target, acting on nothing. A target whose
 * schema generation is older than the database's is refused: its code would refuse that database.
 * npm ci follows the checkout move, so the code every later step runs has its own dependencies.
 */
export function upgradePlan(inputs: UpgradeInputs): UpgradePlan {
  const { cliRoot, target, databaseSchema } = inputs;
  if (target.schema !== null && databaseSchema !== null && target.schema < databaseSchema)
    throw new Error(`Refusing ${target.version}: its schema generation ${target.schema} is older than the database's (${databaseSchema}); that release would refuse this database. Upgrade to a release at generation ${databaseSchema} or newer`);
  const image = inputs.image ?? (datedVersionPattern.test(target.version) ? `${imageRepository}:${target.version}` : `mainworks-local:${target.revision.slice(0, 12)}`);
  // The install preview runs first, so the redeploy prints what it changes before it applies it.
  // GY-2168: the redeploy builds the image from this checkout — the one the checkout step moved to
  // the target (or deployTip moved to the deployed commit) — never from whatever root the running
  // CLI's own code was loaded from, which a held pin may hold at another commit.
  const install = inputs.install && redeployArguments(inputs.install, image, inputs.cliRoot);
  const redeploy = install ? `${cli(cliRoot, 'install', ...install.slice(0, -1), '--plan')} && ${cli(cliRoot, 'install', ...install)}` : `no install record for this repository: redeploy ${shellWord(image)} by hand`;
  const url = inputs.url ? ['--url', inputs.url] : [];
  const steps: UpgradeStep[] = [
    // GY-3538: the backup runs first, with the running release's CLI, before the checkout moves the code.
    { id: 'backup', title: `Back up the database at generation ${databaseSchema ?? 'unknown'} (DATABASE_URL) with the running release, before anything changes`, command: `mainworks db backup ${shellWord(inputs.backupFile)}` },
    { id: 'checkout', title: `Check out ${target.version} (${target.revision.slice(0, 12)}) detached in the CLI checkout`, command: `git -C ${JSON.stringify(cliRoot)} checkout --detach ${shellWord(target.revision)}` },
    { id: 'npm-ci', title: 'Install the dependencies the target\'s lockfile names', command: npmCiCommand(cliRoot) },
    { id: 'redeploy', title: `Redeploy the server at ${image} through the install adapter`, command: redeploy },
    { id: 'restart', title: 'Restart the master loop on the target code', command: cli(cliRoot, 'master', 'restart') },
    { id: 'refresh', title: 'Refresh the generated workflows and the AGENTS.md managed block', command: `${cli(cliRoot, 'init', '--scan', ...url)} && ${cli(cliRoot, 'init', '--scan', '--apply', ...url)}` },
    { id: 'health', title: `Check that /healthz answers healthy at ${target.version}`, command: `GET ${inputs.url ?? 'GRAPHYARD_URL'}/healthz` },
  ];
  const migrates = target.schema !== null && databaseSchema !== null && target.schema > databaseSchema;
  const currentSchema = databaseSchema !== null ? revisionSchema(cliRoot, inputs.current.revision) : null;
  const behind = currentSchema !== null && databaseSchema !== null && databaseSchema < currentSchema;
  const databaseRelease = behind ? releaseAtSchema(cliRoot, inputs.current.revision, databaseSchema) : null;
  const previous = behind && databaseRelease ? databaseRelease : inputs.current;
  const restoreRelease = behind ? (databaseRelease?.version ?? `a release at schema generation ${databaseSchema}`) : inputs.current.version;
  return { from: inputs.current, to: target, databaseSchema, steps, rollback: rollbackCommand(previous, cliRoot), cliChanges: inputs.cliChanges,
    rollforward: migrates ? `the server migrates the database from generation ${databaseSchema} to ${target.schema} when it redeploys, and ${restoreRelease} refuses it after that: fix the failing step and rerun mainworks upgrade --to ${shellWord(target.version)}, or restore ${shellWord(inputs.backupFile)} with mainworks db restore into an empty database migrated by ${restoreRelease} before rolling back` : null };
}

export interface UpgradeEffects {
  /** Record the release being left, before any step changes anything. */
  record(entry: { previous: Release; target: UpgradeTarget; rollback: string }): Promise<void>;
  run(step: UpgradeStep): Promise<void>;
}
export type UpgradeResult = { ok: true; steps: UpgradeStepId[] } | { ok: false; steps: UpgradeStepId[]; failed: UpgradeStepId; error: string; rollback: string };
const migratedFrom: UpgradeStepId[] = ['redeploy', 'restart', 'refresh', 'health'];

/** The one-line failure the command prints: nothing to roll back when the first step failed. */
export const upgradeFailure = (result: Extract<UpgradeResult, { ok: false }>) =>
  result.steps.length ? `upgrade stopped at ${result.failed}: ${result.error}\nrollback: ${result.rollback}` : `upgrade stopped at ${result.failed}: ${result.error}; nothing was changed`;

async function backupTo(databaseUrl: string, file: string) {
  const store = new Store(databaseUrl);
  try { await mkdir(resolve(file, '..'), { recursive: true }); await writeBackupFile(store.pool, file); }
  finally { await store.close(); }
}

/** Run the plan's steps in order, stopping at the first that fails with its name and the rollback command. */
export async function runUpgrade(plan: UpgradePlan, effects: UpgradeEffects): Promise<UpgradeResult> {
  if (plan.databaseSchema === null) throw new Error('Refusing to upgrade: the database\'s schema generation could not be read (set DATABASE_URL or GRAPHYARD_URL), so a downgrade across a generation cannot be ruled out');
  if (plan.cliChanges.length) throw new Error(`Refusing to upgrade: the CLI checkout has modified tracked files (${plan.cliChanges.join(', ')}), which checkout would carry into the target release; commit or discard them first. Nothing was changed`);
  await effects.record({ previous: plan.from, target: plan.to, rollback: plan.rollback });
  const done: UpgradeStepId[] = [];
  for (const step of plan.steps) {
    try { await effects.run(step); } catch (error: any) {
      return { ok: false, steps: done, failed: step.id, error: String(error?.message ?? error), rollback: plan.rollforward && migratedFrom.includes(step.id) ? plan.rollforward : plan.rollback };
    }
    done.push(step.id);
  }
  return { ok: true, steps: done };
}

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(run.stderr || run.stdout).trim()}`);
  return run.stdout.trim();
};

/** Tracked files with uncommitted changes in the CLI checkout. */
export const cliChangesOf = (cliRoot: string) => git(cliRoot, 'diff', '--name-only', 'HEAD').split('\n').filter(Boolean);

/** The schema generation a revision's code expects, read from its lineage source; null when it names none. */
export function schemaAt(source: string): number | null {
  const lineage = /schemaGenerations:[^=]*=\s*\[([\s\S]*?)\];/.exec(source);
  if (lineage) return (lineage[1].match(/null|'sha256:[0-9a-f]+'/g) ?? []).length - 1;
  const fixed = /export const schemaVersion\s*=\s*(\d+)/.exec(source);
  return fixed ? Number(fixed[1]) : null;
}

/** Read today's store lineage or the release source carried by older revisions. */
function revisionSchema(cliRoot: string, revision: string): number | null {
  for (const file of ['src/store/schema-lineage.ts', 'src/release.ts']) {
    try { return schemaAt(git(cliRoot, 'show', `${revision}:${file}`)); } catch { /* the older layout may not have this file */ }
  }
  return null;
}

/** The latest release in `cliRoot` before `fromRevision` at schema generation `generation`, or null when history does not reach it. */
function releaseAtSchema(cliRoot: string, fromRevision: string, generation: number): Release | null {
  let commits: string[];
  try { commits = git(cliRoot, 'log', '--format=%H', fromRevision, '--', 'src/store/schema-lineage.ts', 'src/release.ts').split('\n').filter(Boolean); }
  catch { return null; }
  for (const commit of commits) {
    let parent: string;
    try { parent = git(cliRoot, 'rev-parse', '--verify', '--quiet', `${commit}^`); } catch { continue; }
    if (revisionSchema(cliRoot, parent) !== generation) continue;
    const { version, revision } = releaseOfCommit(cliRoot, parent);
    return { version, revision, released: datedVersionPattern.test(version) };
  }
  return null;
}

/** The dated release `--to` names, or without one Mainworks's fetched origin/main tip, from the CLI checkout's refs. */
export function resolveTarget(cliRoot: string, to?: string): UpgradeTarget {
  if (to !== undefined && !datedVersionPattern.test(to)) throw new Error('Use upgrade --to VERSION (a dated release such as 2026.10.17), or no --to for Mainworks\'s main');
  const ref = to === undefined ? `refs/remotes/origin/${graphyardBaseBranch}` : `refs/tags/${to}`;
  let revision: string;
  try { revision = git(cliRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`); }
  catch { throw new Error(`The CLI checkout has no ${ref}; run git -C ${JSON.stringify(cliRoot)} fetch --tags origin ${graphyardBaseBranch} (upgrade without --plan fetches it)`); }
  const version = to ?? releaseOfCommit(cliRoot, revision).version;
  return { version, revision, schema: revisionSchema(cliRoot, revision) };
}

/**
 * GY-3524: the database the install's own server runs on — DATABASE_URL when set, else the install's
 * recorded deploy settings, read as its server reads them: a local install's runtime variables or its
 * cluster's password and port, a compose install's server.env with the db service's container address.
 * Null when no install is recorded.
 */
export async function installDatabaseUrl(directory: string | null, install: InstallRecord | null, run: ChildRun = defaultChildRun): Promise<string | null> {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (!directory || !install) return null;
  if (install.provider === 'local') {
    const paths = localPaths(directory);
    const recorded = (await readLocalEnvironment(paths))?.DATABASE_URL;
    if (recorded) return recorded;
    const [password, port] = await Promise.all([readFile(paths.passwordFile, 'utf8'), readFile(paths.portFile, 'utf8')]);
    return localDatabaseUrl(password.trim(), Number(port.trim()));
  }
  const compose = join(directory, 'compose');
  const line = (await readFile(join(compose, 'server.env'), 'utf8')).split('\n').find(entry => entry.startsWith('DATABASE_URL='));
  if (!line) return null;
  const container = String(await run('docker', ['compose', 'ps', '--quiet', 'db'], { cwd: compose })).trim();
  const address = String(await run('docker', ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', container])).trim().split(' ')[0];
  const url = new URL(line.slice('DATABASE_URL='.length));
  url.hostname = address;
  return url.href;
}

async function databaseSchemaOf(url: string | null): Promise<number | null> {
  if (process.env.DATABASE_URL) { const store = new Store(process.env.DATABASE_URL); try { return await store.schema(); } finally { await store.close(); } }
  if (!url) return null;
  try { const body = await (await fetch(`${url}/healthz`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(5_000) })).json() as { schema?: unknown }; return typeof body.schema === 'number' ? body.schema : null; }
  catch { return null; }
}

/**
 * The stamp the deployed commit's image builds with (GY-2167): the dated tag on it, else
 * `unreleased <short>` — named explicitly for the build, so the tree's untracked files or a git
 * read that fails under a loaded machine cannot leave the image unstamped.
 */
const releaseOfCommit = (cliRoot: string, commit: string): { version: string; revision: string } => {
  let tags = '';
  try { tags = git(cliRoot, 'tag', '--points-at', commit); } catch {}
  const version = tags.split('\n').filter(tag => datedVersionPattern.test(tag)).sort(compareDateVersions).at(-1);
  return { version: version ?? `unreleased ${commit.slice(0, 12)}`, revision: commit };
};

/** The commit of the CLI the install's loop unit ExecStart runs; undefined when no loop unit is installed, null when its commit cannot be determined. */
export async function loopUnitCliCommit(repoRoot: string, host: LoopSupervisorHost = {}): Promise<string | null | undefined> {
  const unitDirectory = loopUnitDirectory(host);
  try { testSuiteHomeGuard(unitDirectory); } catch { return undefined; }
  const home = host.home ?? ((host.env ?? process.env).HOME?.trim() || homedir());
  const unitPath = join(unitDirectory, loopUnitOf(repoRoot, unitDirectory, home));
  let text: string;
  try { text = await readFile(unitPath, 'utf8'); } catch (error: any) { if (error?.code === 'ENOENT') return undefined; throw error; }
  const checkout = unitLauncherCheckout(text, home);
  if (!checkout) return null;
  const active = activeCliRoot(checkout);
  return (cliCommit(active) ?? recordedCommit(active))?.toLowerCase() ?? null;
}

/** The real effect of each step. */
export function liveEffects(inputs: UpgradeInputs, recordFile: string, fetchHealth: (url: string) => Promise<Pick<Response, 'ok' | 'status' | 'json'>> = url => fetch(url, { signal: AbortSignal.timeout(10_000) }), options: { host?: LoopSupervisorHost } = {}): UpgradeEffects {
  const shell = (command: string, cwd: string) => {
    const run = spawnSync(command, { cwd, shell: true, stdio: 'inherit' });
    if (run.status !== 0) throw new Error(`\`${command}\` exited ${run.status ?? run.signal}`);
  };
  return {
    async record(entry) { await mkdir(resolve(recordFile, '..'), { recursive: true }); await writeFile(recordFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry }, null, 2)}\n`); },
    async run(step) {
      if (step.id === 'backup') {
        const databaseUrl = inputs.databaseUrl === undefined ? process.env.DATABASE_URL : inputs.databaseUrl;
        if (!databaseUrl) throw new Error('Set DATABASE_URL to the Mainworks database so the upgrade can back it up before the server migrates it');
        // Back up with this CLI's code, which backs up any generation at or below its own and records it.
        await mkdir(resolve(inputs.backupFile, '..'), { recursive: true });
        const launcher = join(installationRoot, 'bin', 'graphyard.mjs');
        const argv = existsSync(launcher) && existsSync(join(installationRoot, 'dist', 'cli.mjs'))
          ? [launcher, 'db', 'backup', inputs.backupFile]
          : ['--import', createRequire(join(installationRoot, 'package.json')).resolve('tsx'), join(installationRoot, 'src', 'cli.ts'), 'db', 'backup', inputs.backupFile];
        const run = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(done =>
          execFile(process.execPath, argv, { cwd: installationRoot, encoding: 'utf8', maxBuffer: 64_000_000, env: { ...process.env, DATABASE_URL: databaseUrl } },
            (error, stdout, stderr) => done({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, signal: (error as NodeJS.ErrnoException & { signal?: NodeJS.Signals } | null)?.signal ?? null, stdout: String(stdout), stderr: String(stderr) })));
        if (run.status !== 0) throw new Error((run.stderr || run.stdout).trim().split('\n').at(-1) || `the backup exited ${run.status ?? run.signal}`);
      } else if (step.id === 'health') {
        if (!inputs.url) throw new Error('Set GRAPHYARD_URL so the upgrade can read /healthz');
        await healthVerdict(await fetchHealth(`${inputs.url}/healthz?strict`), inputs.target.version, await loopUnitCliCommit(inputs.repoRoot, options.host));
      } else if (step.id === 'redeploy' && !inputs.install) throw new Error(step.command);
      else shell(step.command, step.id === 'checkout' || step.id === 'npm-ci' ? inputs.cliRoot : inputs.repoRoot);
      // GY-3569: the release records the commit it now holds, which a sandboxed caller without git reads.
      if (step.id === 'checkout') recordCommit(inputs.cliRoot, git(inputs.cliRoot, 'rev-parse', 'HEAD'));
    },
  };
}

/** The health step passes only on a successful answer whose verdict is healthy at the target version (and, when a loop unit is installed, whose commit matches the loop's CLI). */
export async function healthVerdict(response: Pick<Response, 'ok' | 'status' | 'json'>, version: string, loopCliCommit?: string | null) {
  if (!response.ok) throw new Error(`/healthz answered HTTP ${response.status}`);
  const body = await response.json() as { ok?: unknown; healthy?: unknown; version?: unknown; commit?: unknown; causes?: unknown };
  if (body.ok !== true || body.healthy !== true) throw new Error(`/healthz reports the server unhealthy${Array.isArray(body.causes) && body.causes.length ? `: ${body.causes.join('; ')}` : ''}`);
  if (body.version !== version) throw new Error(`/healthz reports ${String(body.version)}, not ${version}`);
  const serverCommit = typeof body.commit === 'string' && /^[0-9a-f]{40}$/i.test(body.commit) ? body.commit.toLowerCase() : null;
  if (loopCliCommit !== undefined && serverCommit && loopCliCommit !== serverCommit) {
    throw new Error(`the loop unit runs CLI commit ${loopCliCommit ? loopCliCommit.slice(0, 12) : 'unknown'}, not the server's ${serverCommit.slice(0, 12)}`);
  }
}

// The deploy and serve halves of one watch fetch on their own schedules, often into the same
// repository; concurrent fetches there race for ref locks and fail a pass for a whole interval.
let fetching: Promise<unknown> = Promise.resolve();
const oneFetchAtATime = <T>(fetch: () => Promise<T>) => {
  const next = fetching.then(fetch, fetch); fetching = next.catch(() => {}); return next;
};

/**
 * The git half of the deploy unit's ports: fetch Mainworks's own main (GY-2982) — never the managed
 * repository's base branch, which Mainworks's origin may not have — read HEAD, check a commit out detached.
 */
export function gitWatchPorts(cliRoot: string, run: ChildRun): Pick<DeployWatchPorts, 'fetch' | 'head' | 'checkout' | 'contains'> {
  const git = async (...args: string[]) => String(await run('git', ['-C', cliRoot, ...args])).trim();
  return {
    fetch: async () => { await oneFetchAtATime(() => git('fetch', '--quiet', 'origin', graphyardBaseBranch)); return git('rev-parse', `refs/remotes/origin/${graphyardBaseBranch}`); },
    head: () => git('rev-parse', 'HEAD'),
    contains: async (ancestor, commit) => { try { await git('merge-base', '--is-ancestor', ancestor, commit); return true; } catch { return false; } },
    checkout: async commit => { await git('checkout', '--detach', '--quiet', commit); recordCommit(cliRoot, commit); },
  };
}

/**
 * GY-3199: the latest batch-gate-verified Mainworks commit, fetched from Mainworks's canonical
 * upstream — a constant in the code, never the install's own origin — with the host's existing git
 * access. The ref lands in the checkout's own refs so the pass may build and compare against it;
 * null when it resolves to no commit.
 */
export async function fetchVerifiedRef(git: (...args: string[]) => Promise<string>, url: string = mainworksUpstreamUrl): Promise<string | null> {
  await git('fetch', '--quiet', '--no-tags', '--force', url, `${mainworksVerifiedRef}:${mainworksVerifiedRef}`);
  const sha = (await git('rev-parse', '--verify', mainworksVerifiedRef)).trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * The deploy's health step (GY-2942): /healthz?strict until it answers healthy at the release the
 * deployed commit's image was stamped with — never the checkout's HEAD, which another install's
 * deploy or a person may have moved — or the attempts run out.
 */
export const deployHealth = (cliRoot: string, url: string, attempts = 36, pauseMs = 5_000) => async (commit: string) => {
  const { version } = releaseOfCommit(cliRoot, commit);
  for (let attempt = 1; ; attempt++) {
    try { return await healthVerdict(await fetch(`${url}/healthz?strict`, { signal: AbortSignal.timeout(10_000) }), version); }
    catch (error) { if (attempt >= attempts) throw error; await new Promise(done => setTimeout(done, pauseMs)); }
  }
};

/** How long an install or build step of the served application may run. */
const serveInstallTimeoutMs = 1_800_000;

/** The kernel start time of the process named `pid`, or null when none runs under it (or /proc is absent, off Linux). */
const startedAt = (pid: number): string | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[19] ?? null;
  } catch { return null; }
};

/** Whether a tracked serve process still runs: a pid recorded before a reboot may name another process now, and a kill must never reach one of those. Linux answers by the kernel start time recorded beside the pid — a reused pid never matches; without /proc the pid is trusted. */
const tracksLiveProcess = (tracked: { pid?: number | null; started?: string | null }) => {
  if (!tracked.pid) return false;
  if (!existsSync('/proc')) return true;
  return startedAt(tracked.pid) === (tracked.started ?? null);
};

/** Stops the tracked process group, waiting for it to be gone, as the serve and the baseline serve are stopped before a replacement starts. */
async function stopTrackedServe(tracked: { pid?: number | null; started?: string | null }) {
  if (!tracked.pid || !tracksLiveProcess(tracked)) return;
  // The serve runs detached as its own process group, so the signal reaches the wrapper and
  // the children it left holding the port, not the wrapper alone.
  try { process.kill(-tracked.pid, 'SIGTERM'); } catch { /* already gone */ }
  for (let wait = 0; wait < 20; wait++) {
    try { process.kill(-tracked.pid, 0); } catch { return; }
    await new Promise(accept => setTimeout(accept, 100));
  }
  try { process.kill(-tracked.pid, 'SIGKILL'); } catch { /* already gone */ }
  for (let wait = 0; wait < 20; wait++) {
    try { process.kill(-tracked.pid, 0); } catch { return; }
    await new Promise(accept => setTimeout(accept, 100));
  }
}

/** The inodes of the TCP sockets listening on `port`, from the kernel's tables (Linux). */
const listeningInodes = (port: number): Set<string> => {
  const inodes = new Set<string>();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines: string[] = [];
    try { lines = readFileSync(table, 'utf8').split('\n'); } catch { continue; }
    for (const line of lines.slice(1)) {
      const field = line.trim().split(/\s+/);
      // The kernel prints the port %04X-padded (3000 as 0BB8), so compare it numerically.
      if (field[3] === '0A' && Number.parseInt(field[1]?.split(':')[1] ?? '', 16) === port && field[9]) inodes.add(field[9]);
    }
  }
  return inodes;
};

/** Whether the served port is still held by the serve's own process group: the kernel names every listening socket and the group of whoever owns one, so an answer from a process the restart did not start — a foreign holder the serve could not bind over — is told from the serve's own listener (GY-2993). Null when this cannot be checked (no tracked pid, no /proc, off Linux): the pass then trusts the answer. */
const answersFromRestart = (port: number, tracked: { pid?: number | null }): boolean | null => {
  if (!tracked.pid || !existsSync('/proc')) return null;
  const inodes = listeningInodes(port);
  if (!inodes.size) return false;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    if (stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[2] !== String(tracked.pid)) continue;
    let fds: string[] = [];
    try { fds = readdirSync(`/proc/${name}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link: string;
      try { link = readlinkSync(`/proc/${name}/fd/${fd}`); } catch { continue; } // closed since the listing
      const socket = link.match(/^socket:\[(\d+)\]$/)?.[1];
      if (socket && inodes.has(socket)) return true;
    }
  }
  return false;
};

/** The ports the deploy unit's serve pass (GY-2976, GY-3201) runs against the managed repository's main: git in the install's own checkout (whose remote-tracking ref master status reads too), the npm install at its serve checkout's root and the node application's build in its directory, and its start command spawned detached there with PORT set. */
export function managedServePorts(input: { root: string; baseBranch: string; run: ChildRun }): ServePorts {
  const checkout = serveCheckoutPath(input.root);
  const baselineCheckout = serveBaselineCheckoutPath(input.root);
  const ref = `refs/remotes/origin/${input.baseBranch}`;
  const gitIn = (at: string) => async (...args: string[]) => String(await input.run('git', ['-C', at, ...args], { timeoutMs: 120_000 })).trim();
  const git = gitIn(checkout), baselineGit = gitIn(baselineCheckout);
  const rootGit = async (...args: string[]) => String(await input.run('git', ['-C', input.root, ...args], { timeoutMs: 120_000 })).trim();
  const ensureCheckout = async () => {
    if (existsSync(join(checkout, '.git'))) return;
    await mkdir(resolve(checkout, '..'), { recursive: true });
    await rootGit('worktree', 'add', '--detach', '--quiet', checkout, 'HEAD');
  };
  // The install runs once at the repository root, where a workspace's lockfile is (GY-3200's package manager); a repository with no package.json builds without one.
  // GY-3207: install, build and serve run under the Node major the checkout declares.
  const environment = (at: string) => serveEnvironment(at, async (command, args) => String(await input.run(command, args, { cwd: at, timeoutMs: serveInstallTimeoutMs })));
  const installIn = async (at: string) => {
    const [command, ...args] = installCommand(at) ?? [];
    if (command) await input.run(command, args, { cwd: at, timeoutMs: serveInstallTimeoutMs, env: await environment(at) });
  };
  const buildIn = (at: string) => async (application: ServeDeclaration) => {
    if (application.build) await input.run('sh', ['-c', application.build], { cwd: join(at, application.directory), timeoutMs: serveInstallTimeoutMs, env: await environment(at) });
  };
  const start = async (at: string, application: ServeDeclaration, port: number) => {
    const child = spawn('sh', ['-c', application.start], { cwd: join(at, application.directory), env: { ...await environment(at), PORT: String(port) }, detached: true, stdio: 'ignore' });
    // A start that cannot spawn must not crash the watch; the pass records it as a serve that never answered.
    child.on('error', () => {});
    child.unref();
    const pid = child.pid ?? null;
    return { pid, started: pid ? startedAt(pid) : null };
  };
  return {
    // The fetch lands in the managed root — the serve checkout is its worktree and shares its refs —
    // so declaration() reads the root's remote-tracking ref before any serve checkout exists: a
    // repository that declares no node application never gets one created (or fetched into).
    fetch: async () => {
      await oneFetchAtATime(() => rootGit('fetch', '--quiet', 'origin', input.baseBranch));
      return rootGit('rev-parse', ref);
    },
    declaration: async () => {
      const shown = await rootGit('show', `${ref}:graphyard.json`).catch(() => null);
      return shown === null ? null : servedApplication(shown);
    },
    checkout: async commit => { await ensureCheckout(); await git('checkout', '--detach', '--quiet', commit); },
    // GY-3290: the served application's install and build are heavy jobs of the host budget; the running serve holds no slot.
    install: () => withHeavyJob('serve install', () => installIn(checkout)),
    build: application => withHeavyJob('serve build', () => buildIn(checkout)(application)),
    restart: async (application, port) => {
      await stopTrackedServe(readServeRecord(serveRecordPath(input.root)) ?? {});
      return start(checkout, application, port);
    },
    // GY-2993: the answer the pass waits for must be this serve's own, so a commit whose serve could not bind a held port is recorded as the failure it is, never as served against the holder.
    answersFromRestart: (port, tracked) => answersFromRestart(port, tracked),
    // GY-2985: what was live keeps serving on a free port of its own, in its own baseline
    // checkout, so a compare case judges a new build against what users had.
    baseline: async (commit, application, port) => {
      if (existsSync(join(baselineCheckout, '.git'))) await baselineGit('checkout', '--detach', '--quiet', commit);
      else {
        await mkdir(resolve(baselineCheckout, '..'), { recursive: true });
        await rootGit('worktree', 'add', '--detach', '--quiet', baselineCheckout, commit);
      }
      await installIn(baselineCheckout);
      await withHeavyJob('serve baseline build', () => buildIn(baselineCheckout)(application));
      await stopTrackedServe(readServeRecord(serveRecordPath(input.root))?.baseline ?? {});
      return start(baselineCheckout, application, port);
    },
    // The served commit is live-verified (GY-2983): the required cases the served commit itself
    // declares under e2e/cases/ run against the URL it serves, in its own serve checkout, and the
    // pass records the verdict for that exact commit. No cases, nothing to fail. A malformed case
    // file refuses the whole read and the pass records nothing, so a broken case directory reads
    // as not yet run rather than as a verdict no case earned. The cases' bearer token is
    // GRAPHYARD_TOKEN; a case that needs the install's own credentials declares secrets, which the
    // runner resolves from the install's e2e-secrets env as in every other run.
    check: (url, baselineUrl) => checkServedApp(checkout, url, setting('TOKEN') ?? '', baselineUrl ?? undefined),
  };
}

/**
 * The repository the deploy watch serves (GY-2955): its checkout's origin's owner/name, null when it
 * names none. The configured URL is read raw — `git remote get-url` expands an insteadOf transport
 * rewrite (a local mirror), and the record keeps the repository the checkout is configured to
 * serve, never the mirror that moves it. The deploy record keeps it, so a control-plane upgrade
 * installed for one repository cannot pass for another repository's deployment.
 */
export const servedRepository = (cliRoot: string): string | null => {
  try { return repositoryFromRemote(git(cliRoot, 'config', '--get', 'remote.origin.url')); } catch { return null; }
};

/**
 * Removes every per-commit image `mainworks-local:<sha12>` (or the older `previous-<sha12>`) but the kept
 * commits', one `docker image rm` each; docker refuses one a container uses, and each failure is one
 * logged line, never the deploy's. It waits for the host's image lock, so it never runs during another install's build (GY-3718).
 */
export function pruneImages(run: ChildRun, keep: string[], log: (line: string) => void = line => console.error(line)) {
  return withHostLock(imageLock, () => removeImages(run, keep, log), { onWait: holder => log(`[mainworks-deploy] waiting for image lock${holder ? ` (${holder})` : ''}`) });
}

async function removeImages(run: ChildRun, keep: string[], log: (line: string) => void) {
  const kept = new Set(keep.map(sha => sha.slice(0, 12)));
  const failed = (what: string) => (error: unknown) => log(`[mainworks-deploy] ${what}: ${error instanceof Error ? error.message : String(error)}`);
  const tags = await Promise.resolve(run('docker', ['image', 'ls', 'mainworks-local', '--format', '{{.Tag}}'])).then(String, failed('could not list the per-commit images'));
  for (const tag of (tags ?? '').split('\n').map(line => line.trim())) {
    const sha = /^(?:previous-)?([0-9a-f]{12})$/.exec(tag)?.[1];
    if (sha && !kept.has(sha)) await Promise.resolve(run('docker', ['image', 'rm', `mainworks-local:${tag}`])).catch(failed(`could not remove mainworks-local:${tag}`));
  }
}

/** GY-3347: the compose stack's stopped-plane recovery, as the watch drives it: one real /healthz
 * probe of the server, `docker compose up -d` in the install's compose directory — the stack's own
 * image is the commit the record serves — and the down-then-up recreate after a failure meaning
 * the old Docker network id is gone. The database volume is never touched.
 */
export function stoppedPlanePorts(url: string, composeDirectory: string, run: ChildRun): StoppedPlanePorts {
  const compose = async (args: string[], timeoutMs = 300_000) => String(await run('docker', ['compose', ...args], { cwd: composeDirectory, timeoutMs }));
  return {
    health: async () => {
      const response = await fetch(`${url.replace(/\/+$/, '')}/healthz`, { signal: AbortSignal.timeout(10_000) });
      const body = await response.json().catch(() => null) as { ok?: unknown } | null;
      if (!response.ok || body?.ok !== true) throw new Error(`/healthz ${response.ok ? 'reports the server unhealthy' : `answered HTTP ${response.status}`}`);
    },
    up: async () => (await compose(['up', '-d'])).trim(),
    recreate: async () => `${await compose(['down'])}${await compose(['up', '-d'])}`.trim(),
  };
}

/**
 * GY-3746, GY-3785: what is in flight on this install, as the deploy watch's wait names it: a review
 * session, a merge trial holding a heavy-job slot, a proof producer's acceptance run, or a running
 * builder session; null when nothing is. GY-3791: only a slot of this install's own repository counts,
 * so the followed project's trials on the same host never hold its update.
 */
export async function installInFlight(root: string, repository: string, slots: string = heavyJobsDirectory()): Promise<string | null> {
  if ((await readReviewLedger(root)).reviews.some(record => record.state === 'pending')) return 'a review is running';
  const own = (project: string | undefined) => project?.toLowerCase() === repository.toLowerCase();
  if ((await liveSlots(slots)).some(({ owner }) => owner && own(owner.project) && /^(?:merge trial|test merge) /.test(owner.label))) return 'a merge trial is running';
  if ((await readProducerLedger(root)).producers.some(record => record.state === 'pending')) return 'an acceptance run is running';
  if (hasRunningWorker(root)) return 'a builder is running';
  return null;
}

/** The deploy watch builds isolated per-commit CLI artifacts, redeploys through the existing install
 * plan/apply flow, and publishes the launcher pointer only after strict health passes. Published
 * artifacts (including the legacy build checkout) are retained for in-flight CLI/server processes.
 */
export async function watchPorts(input: { cliRoot: string; repoRoot: string; repository: string; url: string; run: ChildRun; herdrInstance?: boolean }): Promise<DeployWatchPorts | string> {
  const { cliRoot, repoRoot, url } = input, directory = installDirectory(installIdFor(input.repository));
  const recorded = await readInstallRecord(directory).catch(() => null);
  const install = recorded && input.herdrInstance ? { ...recorded, herdrInstance: true } : recorded;
  if (install?.provider !== 'compose' && install?.provider !== 'local') return `the deploy unit needs a compose or local install; ${install ? `this one runs on ${install.provider}` : 'no install record names this repository'}, so releases reach it only through mainworks upgrade`;
  const run = (command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise.resolve(input.run(command, args, { cwd, timeoutMs: 1_800_000, ...(env ? { env } : {}) })).then(String);
  // Local servers and redeploy commands load the candidate's exact source. Published trees
  // are never checked out or npm-ci'd again, including when rollback reuses an older release.
  const buildFor = (commit: string) => cliReleasePath(directory, commit);
  const inputsFor = (commit: string): UpgradeInputs => {
    const current = checkoutRelease(cliRoot);
    return { cliRoot: buildFor(commit), repoRoot, current, target: { version: releaseOfCommit(cliRoot, commit).version, revision: commit, schema: null }, databaseSchema: null, install, url, cliChanges: [],
      image: install.provider === 'compose' ? `mainworks-local:${commit.slice(0, 12)}` : install.deployment?.image ?? `mainworks-local:${install.installId}`, backupFile: join(directory, 'backups', `before-${commit.slice(0, 12)}-${Date.now()}.json`) };
  };
  const tree = gitWatchPorts(cliRoot, input.run);
  const gitIn = async (...args: string[]) => String(await input.run('git', ['-C', cliRoot, ...args], { timeoutMs: 120_000 })).trim();
  return {
    ...tree,
    // GY-3199: the verified ref from Mainworks's canonical upstream — the only commit an install for
    // another repository adopts, at least once a day, without a command or a new setting.
    verifiedUpstream: () => oneFetchAtATime(() => fetchVerifiedRef(gitIn)),
    // GY-3746: a following install takes a newer build only when nothing is in flight, unless it carries a hotfix.
    busy: () => installInFlight(repoRoot, input.repository),
    hotfix: async (from, to) => /\bhotfix:/i.test(await gitIn('log', '--first-parent', '--format=%s', `${from}..${to}`)),
    // GY-3450: the deploy build and restart take the deploy path's reserved slot, never waiting behind item work or a drain.
    build: async commit => {
      await withHeavyJob(`deploy build ${commit.slice(0, 12)}`, () => prepareCliRelease(directory, cliRoot, commit, input.run), { reserved: true });
    },
    restart: (commit, options) => withHeavyJob(`deploy restart ${commit.slice(0, 12)}`, async () => {
      const inputs = inputsFor(commit);
      // The watch's own code is the release that matches the database; inputs.cliRoot is the new build.
      if (process.env.DATABASE_URL) await backupTo(process.env.DATABASE_URL, inputs.backupFile);
      // Every redeploy builds with the stamp of the commit it deploys (GY-2167), so /healthz names that commit.
      const stamp = releaseOfCommit(cliRoot, commit);
      const build = buildFor(commit);
      const loader = createRequire(join(build, 'package.json')).resolve('tsx');
      const args = redeployArguments(install, inputs.image!, build);
      // GY-4030: the deploy watch holds the host's image lock over this restart; the install it runs builds under it.
      const invoke = (flags: string[]) => run(process.execPath, ['--import', loader, join(build, 'src', 'cli.ts'), 'install', ...flags], repoRoot, { ...process.env, GRAPHYARD_VERSION: stamp.version, GRAPHYARD_BUILD_REVISION: stamp.revision, [heldLocksVariable]: imageLock, MAINWORKS_BUILD_NO_CACHE: options?.noCache ? '1' : '' });
      await invoke([...args.slice(0, -1), '--plan']);
      const started = Date.now();
      await invoke(args);
      // GY-3733: one line naming how long each image pull of this restart took.
      const pulled = pullLine(readImagePulls(), started);
      if (pulled) console.error(`[graphyard-deploy] ${pulled}`);
    }, { reserved: true }),
    head: async () => git(activeCliRoot(cliRoot), 'rev-parse', 'HEAD'),
    checkout: commit => publishCliRelease(directory, cliRoot, commit),
    health: deployHealth(cliRoot, url),
    serves: commit => deployHealth(cliRoot, url, 1)(commit).then(() => true, () => false),
    prune: keep => pruneImages(input.run, keep),
    pin: async commit => { if (knownGoodState(directory)) await pinKnownGood({ installDir: directory, repository: repoRoot }, commit, input.run); },
    schema: async commit => revisionSchema(cliRoot, commit),
    database: () => databaseSchemaOf(url),
    // GY-3347: the compose stack this install's control plane runs as, brought back up when its
    // health fails and the pass has nothing to deploy.
    ...(install.provider === 'compose' ? { stoppedPlane: stoppedPlanePorts(url, join(directory, 'compose'), input.run) } : {}),
    // GY-3676: one deploy at a time for this install, whichever checkout a watcher runs from.
    lockFile: join(directory, 'deploy', 'deploy.lock'),
    install: input.repository,
  };
}

export const renderPlan = (plan: UpgradePlan) => [`upgrade ${plan.from.version} -> ${plan.to.version} (schema ${plan.to.schema ?? 'unknown'}; database ${plan.databaseSchema ?? 'unknown'})`,
  ...(plan.cliChanges.length ? [`refused until the CLI checkout is clean: ${plan.cliChanges.join(', ')}`] : []), ...plan.steps.map((step, index) => `${index + 1}. ${step.id.padEnd(8)} ${step.title}\n   ${step.command}`), `rollback: ${plan.rollback}`, ...(plan.rollforward ? [`from the redeploy on: ${plan.rollforward}`] : [])].join('\n');

export { upgradeCommands } from './upgrade-commands.js';

export async function runUpgradeCommand(context: Parameters<import('./registry.js').CliCommand['run']>[0]) {
    const flags = [context.id, ...context.args].filter((arg): arg is string => !!arg);
    if (flags.includes('--repair-identity')) {
      const root = resolve(installationRoot), commit = basename(root);
      if (basename(dirname(root)) !== 'cli-releases' || !/^[0-9a-f]{40}$/i.test(commit)) {
        throw new Error('Identity repair requires an installed cli-releases/<commit> directory; run mainworks upgrade from a readable Mainworks checkout');
      }
      const file = recordCommit(root, commit);
      console.log(`Restored CLI release identity: ${file}`);
      return;
    }
    if (flags.includes('--watch')) {
      const repoRoot = context.repositoryRoot();
      await migrateHerdr(repoRoot);
      const master = await loadMasterConfig(repoRoot);
      // GY-2942: the unit names the install's own checkout; one without it deploys from the launcher's.
      const checkoutIndex = flags.indexOf('--checkout'), cliRoot = checkoutIndex >= 0 ? resolve(flags[checkoutIndex + 1] ?? '') : installationRoot;
      if (cliRoot !== installationRoot) await ensureDeployCheckout(cliRoot, installationRoot, defaultChildRun);
      joinHostHeavyBudget(master.repository);
      const ports = await watchPorts({ cliRoot, repoRoot, repository: master.repository, url: master.url, run: defaultChildRun, herdrInstance: !!master.herdrInstance });
      if (typeof ports === 'string') throw new Error(ports);
      const stopping = new AbortController();
      for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stopping.abort());
      // GY-3123: the watch runs the code it deploys. A pass that served a commit this process is
      // not the code of ends with the release handover: the launcher restarts this command on the
      // code the checkout published (a plain exit beside the launcher lets the unit's restart do
      // the same), so a rule the new code enforces — the batch gate's serve-only-verified — is in
      // force from the next pass, not from the next reboot. The deploy record was written before
      // the handover, so the successor continues from it and nothing redeploys.
      const runningRoot = fileURLToPath(new URL('../../', import.meta.url));
      const runningCommit = () => {
        try { return git(runningRoot, 'rev-parse', 'HEAD'); } catch { return recordedCommit(runningRoot) ?? null; } // a tree with no git history falls back to its recorded release commit
      };
      const handover = releaseHandover(runningCommit, () => stopping.abort(), // the serve half stops after the pass it is in; nothing is torn mid-flight
      // GY-3756: the unit this watch runs under is pointed at the served release before the restart.
      async () => {
        let unit: string | undefined;
        try { unit = /^0::\/.*\/((?:graphyard|mainworks)-deploy[^/\s]*\.service)(?:\/.*)?$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1]; } catch { /* no cgroup: no unit to point */ }
        return unit ? repointDeployUnit({ unitPath: join(loopUnitDirectory(), unit), installDir: installDirectory(installIdFor(master.repository)) }) : null;
      });
      // The managed repository's own serving (GY-2976, GY-3201): the first node application main's
      // graphyard.json declares is checked out into the install's own serve checkout, built and served
      // by the same unit's pass; a repository that declares none gives the serve pass nothing to do.
      const intervalMs = master.run.intervalSeconds * 1000, once = flags.includes('--once');
      return Promise.all([
        watchMain(deployRecordPath(repoRoot), ports, { intervalMs, once, signal: stopping.signal, repository: servedRepository(cliRoot), handover, release: runningCommit() }),
        watchServe(serveRecordPath(repoRoot), managedServePorts({ root: repoRoot, baseBranch: master.baseBranch, run: defaultChildRun }), { intervalMs, once, signal: stopping.signal }),
      ]).then(() => undefined);
    }
    const toIndex = flags.indexOf('--to');
    const to = toIndex >= 0 ? flags[toIndex + 1] ?? '' : undefined;
    const cliRoot = installationRoot, repoRoot = context.repositoryRoot();
    if (!flags.includes('--plan')) git(cliRoot, 'fetch', '--tags', '--force', 'origin', graphyardBaseBranch);
    const repository = repositoryFromRemote(git(repoRoot, 'remote', 'get-url', 'origin'));
    const directory = repository ? installDirectory(installIdFor(repository)) : null;
    const url = setting('URL') || context.connection?.url ? context.base : null;
    const current = checkoutRelease(cliRoot);
    const target = resolveTarget(cliRoot, to);
    const install = directory ? await readInstallRecord(directory) : null;
    const inputs: UpgradeInputs = { cliRoot, repoRoot, current, target, cliChanges: cliChangesOf(cliRoot), databaseSchema: await databaseSchemaOf(url), url, install,
      backupFile: join(directory ?? stateDirectory(repoRoot), 'backups', `before-${target.version}-${Date.now()}.json`) };
    const plan = upgradePlan(inputs);
    console.log(renderPlan(plan));
    if (flags.includes('--plan')) return;
    // The plan needs no credential: the install's database is resolved only for a real upgrade.
    const databaseUrl = inputs.databaseUrl = await installDatabaseUrl(directory, install);
    // Every precondition a later step needs is checked before the record and the checkout move.
    if (!databaseUrl) throw new Error('Set DATABASE_URL to the Mainworks database so the upgrade can back it up before the server migrates it; nothing was changed');
    if (!url) throw new Error('Set GRAPHYARD_URL so the upgrade can read /healthz after the redeploy; nothing was changed');
    const result = await runUpgrade(plan, liveEffects(inputs, join(stateDirectory(repoRoot), 'upgrade.json')));
    if (result.ok) { await migrateHerdr(repoRoot); await writeUserLauncher().catch(() => {}); console.log(`upgraded to ${target.version}`); return; }
    process.exitCode = 1;
    console.error(upgradeFailure(result));
}
