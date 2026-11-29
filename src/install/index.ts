import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { link, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectScanInput, detectDeploy, detectStack, discover, proposeDelivery } from '../onboarding.js';
import { parseRepositoryConfig } from '../model-boundary/documentation.js';
import { repositoryConfigFile } from '../model/documentation.js';
import { requiredPullRequestChecks, type DeliveryPolicy } from '../model/delivery-policy.js';
import { adapterFor, carriesCredential, publishedPort, readRemote, variableMarker, type AdapterContext, type AdapterObservation, type ProviderAdapter } from './adapters.js';
import { orgDeployKeysPreflight } from './org-deploy-keys.js';
import { githubCli, type GitHubCli } from './github.js';
import { DEPLOY_KEY_FILE, ensureDeployKey } from './deploy-key.js';
import { MERGE_TOKEN_FILE, writeMergeToken } from './merge-token.js';
import { detectHerdr, detectRuntimes, masterRuntime, workerProfiles, type DetectedRuntime, type HerdrState, type ReviewerProfileDraft, type WorkerProfileDraft } from './runtimes.js';
import { generatedFilesAssignment, generatedManifestScript, type GeneratedFilesAssignment } from './generated-files.js';
import { repositoryPolicyAssignment } from '../model-boundary/repository-policy.js';
import { applicationProblems, caseIdsOf, projectDeliveryVariable } from '../project-applications.js';
import { projectDeliveryAssignment } from '../model-boundary/project-applications.js';
import { delegationLimitAssignments, delegationLimitVariables } from './limits.js';
import { assertOutsideRepository, ensureTokens, fingerprint, installDirectory, installRecordSchema, plannedPrincipals, prepareInstallDirectory, principalOfRole, principalRecords, principalsVariable, readInstallRecord, reconcileRoster, recordedRoster, tokenFile, workerPrincipals, writeInstallRecord, Vault, type InstallRecord, type RosterPrincipal } from './secrets.js';
import { herdrPluginBinding } from '../repository-setup.js';
import { sshOrigin } from '../merger-mode.js';
import { herdrViaEnv } from '../master/herdr.js';
import { localTransport, type Transport } from './transport.js';
import { pushEnvironment } from '../merge-writer/executor.js';
import { localDatabaseVariable, localSettings, type LocalSupervisor } from './local.js';
import { localPaths } from './local-runtime.js';
import { durableCheckoutPreflight } from './loop-unit.js';
import { underTestRunner } from '../runtime-environment.js';
import { deployUnitOf, perInstallUnits, proposedInstallUnits, userUnitDirectory } from './units.js';
import { unitPrefix } from './layout.js';
import { recordInstallCliPath, userLauncherPath, userLauncherState, writeUserLauncher } from './cli-release.js';
import { installIdFor, providers, REDACTED, SERVER_PORT, type EnvValue, type InstallInputs, type InstallPlan, type PlanAction, type PlanDrift, type PlanValue, type PreflightItem, type Provider } from './types.js';

export * from './types.js';
export { type ProviderAdapter } from './adapters.js';

export interface ProfileRegistration {
  repository: { connected: boolean; herdr: boolean; detail: string };
  master: { configured: boolean; kind: string | null; detail: string };
  workers: { name: string; principal: string; kind: string }[];
  reviewers: ReviewerProfileDraft[];
}

export interface InstallDependencies {
  transport?: Transport;
  fetch?: typeof fetch;
  configHome?: string;
  /** Owner home directory for the stable `~/.local/bin/mainworks` launcher (default `homedir()`). */
  home?: string;
  /** Where the image builds from (GY-2168, `--source-root`): the deployed commit's checkout; default the checkout this process's own code was loaded from. */
  sourceRoot?: string;
  cliPath?: string;
  hostId?: string;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  detectRuntimes?: (transport: Transport) => Promise<DetectedRuntime[]>;
  detectHerdr?: (transport: Transport) => Promise<HerdrState>;
  /** Generates (when absent) and registers the merge writer's deploy key; ensureDeployKey through the transport's gh by default. */
  /** The merge writer's token read from stdin (`--merge-token-stdin`, GY-3220); stored instead of generating a deploy key. */
  mergeToken?: string;
  ensureDeployKey?: (installDir: string, repository: string, gh: GitHubCli) => Promise<string>;
  registerProfiles?: (request: ProfileRequest) => Promise<ProfileRegistration>;
  runHerdr?: (args: string[]) => string;
  /** Test seam: exercise the orchestration against a scripted provider. */
  adapter?: ProviderAdapter;
  /** How the local provider keeps its runtime alive (a systemd user unit by default); a test runs it in-process. */
  localSupervisor?: LocalSupervisor;
}

export interface ProfileRequest {
  root: string; url: string; cliPath: string; hostId: string; installDirectory: string;
  coordinatorToken: string; workerTokens: { principal: string; token: string }[];
  runtimes: DetectedRuntime[]; herdr: HerdrState;
  workers: WorkerProfileDraft[]; reviewers: ReviewerProfileDraft[]; masterKind: string | null;
  runHerdr?: (args: string[]) => string;
  /** GY-3269: the merge writer pushes with the operator's gh login (`--push-auth gh`); master.json records it under run.mergeWriter. */
  pushAuth?: 'gh';
}

export interface HerdrChoice { herdr?: 'skip' }
/**
 * GY-1846: observation-only install of an existing repository (`--observe-only`). The control
 * plane may be deployed, but nothing the managed repository or its product owns is changed — no
 * release ref, branch protection, auto-merge or merge queue, App, worker principal, profile,
 * supervisor unit, master loop, Herdr link, deploy key or product deployment. Implies --no-herdr;
 * the plan lists each held action.
 */
export interface ObserveOnlyChoice { observeOnly?: boolean }
export type InstallRequest = InstallInputs & HerdrChoice;

/**
 * The install request the `install` command's flags describe. It lives beside `resumeCommand`,
 * which must print flags that parse back to the same request (GY-1413).
 */
export function installRequestFromArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    provider: { type: 'string' }, repo: { type: 'string' }, plan: { type: 'boolean' }, apply: { type: 'boolean' },
    domain: { type: 'string' }, workers: { type: 'string' }, image: { type: 'string' },
    'producer-proof': { type: 'string', multiple: true }, 'base-branch': { type: 'string' }, 'review-policy': { type: 'string' },
    'server-name': { type: 'string' },
    'source-root': { type: 'string' },
    port: { type: 'string' },
    local: { type: 'boolean' },
    'no-herdr': { type: 'boolean' },
    'observe-only': { type: 'boolean' }, 'merge-token-stdin': { type: 'boolean' },
    'push-auth': { type: 'string' },
    // GY-3232: retired by GY-3212 and ignored. A pre-GY-3212 deploy watch still passes them when it
    // restarts onto this release; the restarted watch then migrates the install to the main Herdr.
    'herdr-instance': { type: 'boolean' }, 'herdr-rebind': { type: 'boolean' },
  }, allowPositionals: false });
  if (!values.repo) throw new Error('Use --repo OWNER/NAME');
  const provider = values.provider;
  if (!provider || !providers.includes(provider as any)) throw new Error(`Use --provider ${providers.join('|')}`);
  // Observation-only (GY-1846) changes nothing the managed repository or its product owns, so
  // every flag that asks for such a change is refused; --no-herdr is implied.
  if (values['observe-only']) {
    const changes = observeOnlyConflicts(values, provider);
    if (changes.length) throw new Error(`--observe-only changes nothing the repository owns, so it cannot be combined with ${changes.join(', ')}`);
  }
  if (values.plan && values.apply) throw new Error('Choose either --plan or --apply');
  // GY-3269: the gh login is the alternative to both the deploy key and a piped token — one merge-writer credential.
  const pushAuth = values['push-auth'];
  if (pushAuth !== undefined && pushAuth !== 'gh') throw new Error('Use --push-auth gh');
  if (pushAuth && values['merge-token-stdin']) throw new Error('Choose one merge-writer credential: --push-auth gh (the gh login) or --merge-token-stdin (a fine-grained token)');
  const reviewPolicy = values['review-policy'];
  if (reviewPolicy && reviewPolicy !== 'agent') throw new Error('Use --review-policy agent');
  // A count that silently became NaN would install a control plane with no worker principal
  // or an unusable port, so a non-numeric value stops the command instead.
  const count = (flag: string, value: string) => { const parsed = Number(value); if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`--${flag} takes a whole number`); return parsed; };
  const request: InstallRequest & ObserveOnlyChoice = { repository: values.repo,
    ...(values['no-herdr'] ? { herdr: 'skip' as const } : {}), provider: provider as InstallRequest['provider'],
    ...(values['base-branch'] ? { baseBranch: values['base-branch'] } : {}),
    ...(values.domain ? { domain: values.domain } : {}), ...(values.workers ? { workers: count('workers', values.workers) } : {}),
    ...(values.port ? { port: count('port', values.port) } : {}),
    ...(values.image ? { image: values.image } : {}),
    ...(values['producer-proof']?.length ? { producerProofs: values['producer-proof'] } : {}),
    ...(reviewPolicy ? { reviewPolicy: reviewPolicy as 'agent' } : {}),
    ...(values['server-name'] ? { serverName: values['server-name'] } : {}),
    ...(values['merge-token-stdin'] ? { mergeToken: true } : {}),
    ...(pushAuth ? { pushAuth: 'gh' as const } : {}),
    ...(values['observe-only'] ? { observeOnly: true, herdr: 'skip' as const } : {}) };
  return { values, request };
}

/**
 * The `install` flags that redeploy a recorded installation's server at `image` (GY-1962, `mainworks
 * upgrade`): its repository, provider, base branch, service, domain and port, and the choices the
 * record carries — its installer-created workers and producer grants, review policy or
 * observation-only mode — so the full apply plans the roster it has and revokes nothing. An
 * installation with no installer-created worker and no own Herdr instance was applied with --observe-only.
 *
 * `sourceRoot` (GY-2168) names the checkout the image builds from, instead of the running CLI's
 * own code root: a redeploy the loop or `mainworks upgrade` starts may target another commit,
 * and the image it builds must hold the deployed commit's tree, stamped with that
 * commit, so `/healthz?strict` reports the deployed commit after the step.
 */
export function redeployArguments(record: InstallRecord, image: string, sourceRoot: string | null = null) {
  const installer = record.principals.filter(principal => principal.source !== 'principal');
  const workers = installer.filter(principal => principal.role === 'worker' && principal.id.startsWith(`${record.installId}-worker-`)).length;
  const proofs = installer.find(principal => principal.role === 'producer' && principal.id === `${record.installId}-ci`)?.proofs ?? [];
  // GY-2941: a workerless installation on its own Herdr instance was a full --workers 0 install, not an observation-only one.
  const mode = !workers && !record.herdrInstance ? ['--observe-only'] : ['--workers', String(workers), ...proofs.flatMap(proof => ['--producer-proof', proof])];
  return ['--repo', record.repository, '--provider', record.provider,
    '--base-branch', record.baseBranch, ...(record.service ? ['--server-name', record.service] : []), ...(record.domain ? ['--domain', record.domain] : []),
    ...(record.deployment?.port ? ['--port', String(record.deployment.port)] : []), '--review-policy', 'agent', ...mode, '--image', image,
    ...(record.pushAuth ? ['--push-auth', 'gh'] : []), ...(sourceRoot ? ['--source-root', sourceRoot] : []), '--apply'];
}

function observeOnlyConflicts(values: Record<string, string | boolean | string[] | undefined>, provider: string) {
  const given = (name: string) => Array.isArray(values[name]) ? (values[name] as string[]).length > 0 : !!values[name];
  return [...['workers', 'producer-proof'].filter(given).map(name => `--${name}`),
    // The local provider runs the control plane as a systemd user unit on this machine, a supervisor unit observation-only never installs.
    ...(provider === 'local' ? ['--provider local'] : [])];
}

/** The reason every action an observation-only install (GY-1846) leaves to a later full install carries. */
export const OBSERVE_ONLY_HELD = 'held by observation-only (--observe-only)';
const held = (action: Omit<PlanAction, 'state' | 'held'>, reason: string): PlanAction => ({ ...action, state: 'held', held: `${OBSERVE_ONLY_HELD}: ${reason}` });

export interface InstallSession {
  root: string; inputs: Required<Pick<InstallInputs, 'repository' | 'provider' | 'baseBranch'>> & InstallRequest & ObserveOnlyChoice;
  installId: string; directory: string; adapter: ProviderAdapter; context: AdapterContext;
  /** The roster this apply deploys: the plan's principals reconciled with the recorded roster (GY-1879, `reconcileRoster`). */
  principals: RosterPrincipal[]; tokens: Map<string, string>; vault: Vault;
  record: InstallRecord | null;
  mode: 'plan' | 'apply';
  /** True once every principal credential exists on disk, so fingerprints are real. */
  materialized: boolean;
  deps: Required<Pick<InstallDependencies, 'fetch' | 'now' | 'wait' | 'log'>> & InstallDependencies;
  reviewPolicy: 'agent';
  /**
   * The managed repository's generated-file manifest, derived once at preparation: the
   * assignment the installer sets beside GRAPHYARD_PRINCIPALS (null when the repository declares
   * none), or the refusal a declared manifest that failed or did not parse produced.
   */
  generatedFiles: { assignment: GeneratedFilesAssignment | null; error: string | null };
  /**
   * The managed repository's graphyard.json `risk`, `review` and `e2e` policy (GY-1843) as the
   * GRAPHYARD_REPOSITORY_POLICY assignment the installer sets beside GRAPHYARD_PRINCIPALS: the
   * runtime image carries no repository, so without it the deployed gates judge by the generic
   * default. Or the refusal a declaration that does not parse produced. Absent on sessions built
   * before it existed.
   */
  repositoryPolicy?: { assignment: ReturnType<typeof repositoryPolicyAssignment> | null; error: string | null };
  /**
   * The repository's delivery model (GY-1102): the reviewed policy graphyard.json commits, or the
   * one a scan would propose when none is committed yet (`committed` false).
   */
  delivery: { policy: DeliveryPolicy; committed: boolean; merger?: InstallRecord['merger'] };
}

/**
 * The merger an install proposes its delivery under (GY-1833, GY-1901): a new install's control plane
 * merges; an existing one keeps the merger its record names, so a GitHub-merger install, or one whose
 * record predates the field, keeps its model. Observation-only reads none.
 */
export const installMerger = (record: InstallRecord | null, observeOnly: boolean): InstallRecord['merger'] => observeOnly ? null : record ? record.merger : 'control-plane';

/**
 * The committed delivery policy, or the one `init --scan` would propose for this checkout under
 * `merger` (GY-1901: a new install's control-plane merger proposes the local mode).
 */
export async function repositoryDelivery(root: string, merger: string | null = null): Promise<{ policy: DeliveryPolicy; committed: boolean }> {
  const { readFile } = await import('node:fs/promises');
  let text: string | null = null;
  try { text = await readFile(resolve(root, repositoryConfigFile), 'utf8'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  let committed: DeliveryPolicy | undefined;
  try { committed = text === null ? undefined : parseRepositoryConfig(text).delivery; }
  catch (error: any) { throw new Error(Array.isArray(error?.issues) ? error.issues.map((issue: any) => `${issue.path.join('.')}: ${issue.message}`).join('; ') : error.message); }
  const input = await collectScanInput(root);
  // A committed binding names a case file the checkout must hold, as init checks it (GY-1901).
  const unknownCases = committed ? applicationProblems(committed, caseIdsOf(input.files)) : [];
  if (unknownCases.length) throw new Error(unknownCases.join('; '));
  if (committed) return { policy: committed, committed: true };
  const stack = detectStack(input);
  return { policy: proposeDelivery(input, detectDeploy(input, stack), stack, { merger }), committed: false };
}

const CORE_HUMAN_STEPS = [
  'Authenticate the provider CLI and GitHub CLI once (the installer prints the exact command when either is missing).',
  'Approve the printed plan before rerunning with --apply.',
];

export function repositoryRoot(cwd: string) {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { throw new Error('Run mainworks install from the checkout of the repository being managed'); }
}





/**
 * The base branch an install without `--base-branch` uses: `master` when the checkout's remote has
 * `origin/master` and no `origin/main`, else null for the `main` default. `remoteBranches` is
 * `git branch -r` output, read as whole names: `origin/main-old` is not `origin/main`, and the
 * `origin/HEAD -> origin/main` line names its target.
 */
export function detectedBaseBranch(remoteBranches: string): 'master' | null {
  const names = new Set(remoteBranches.split('\n').flatMap(line => line.trim().split(/\s+->\s+/)).map(name => name.trim()).filter(Boolean));
  return !names.has('origin/main') && names.has('origin/master') ? 'master' : null;
}
/**
 * What a compose install mounts for the server to read submitted heads from (GY-1675): the checkout at
 * `/repo`. Run from a linked worktree, that is the main checkout the worktree belongs to (the parent of
 * the common Git directory), never the worktree itself: a worker's worktree is reclaimed with its
 * attempt, and a server whose /repo was reclaimed could observe no submitted head (GY-2054). A checkout
 * whose `.git` is a file naming a directory outside it that is not a linked worktree of a checkout (a
 * submodule) mounts that Git directory's common directory at its own host path too, so git inside the
 * container follows the pointer to the object store and refs. A checkout with no `.git` mounts nothing.
 */
export function composeCheckoutMounts(root: string): { repoCheckout: string | null; repoGitDir: string | null } {
  const dotGit = resolve(root, '.git');
  if (!existsSync(dotGit)) return { repoCheckout: null, repoGitDir: null };
  if (statSync(dotGit).isDirectory()) return { repoCheckout: root, repoGitDir: null };
  let common: string;
  try { common = resolve(execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); }
  catch (error: any) { throw new Error(`${root} is a linked worktree whose main repository could not be read (${error?.message ?? 'git rev-parse failed'}); run the compose install from a checkout whose Git directory is reachable`); }
  // A linked worktree's common directory is its main checkout's own .git directory.
  const main = resolve(common, '..');
  if (resolve(main, '.git') === common && existsSync(common) && statSync(common).isDirectory()) return { repoCheckout: main, repoGitDir: null };
  // A worktree's own gitdir lives under the common directory's worktrees/, so that one mount covers both.
  return { repoCheckout: root, repoGitDir: common };
}

export async function prepareInstall(cwd: string, rawInputs: InstallRequest & ObserveOnlyChoice, dependencies: InstallDependencies = {}, mode: 'plan' | 'apply' = 'apply'): Promise<InstallSession> {
  const provider = rawInputs.provider;
  if (!provider) throw new Error('Use --provider compose|local');
  // Observation-only (GY-1846) registers no deploy key and leaves Herdr untouched, whoever builds the request.
  if (rawInputs.observeOnly) {
    if (provider === 'local') throw new Error('--observe-only deploys only the control plane and installs no supervisor unit: it cannot install the local provider\'s systemd unit');
    rawInputs = { ...rawInputs, herdr: 'skip' };
  }
  const installId = installIdFor(rawInputs.repository);
  const root = repositoryRoot(cwd);
  const detected = await discover(root);
  if (detected.repository && detected.repository.toLowerCase() !== rawInputs.repository.toLowerCase()) throw new Error(`This checkout is ${detected.repository}; rerun from ${rawInputs.repository} or correct --repo`);
  const vault = new Vault();
  const directory = installDirectory(installId, dependencies.configHome);
  // Preparing inspects; it never creates, in either mode. `--apply` has to be able to refuse
  // on a failed preflight having changed nothing, so the credential directory, the tokens and
  // the database password are minted by `materializeInstall` after that gate — not here.
  assertOutsideRepository(directory, root);
  const record = await readInstallRecord(directory);
  // Observation-only plans no worker principal (nor a producer, a standing CI credential). The
  // recorded roster is reconciled in, never rewritten (GY-1879): a principal `mainworks principal
  // add` registered, or one an earlier apply registered that observation-only cannot plan, keeps
  // its entry and its credential.
  const principals = reconcileRoster(plannedPrincipals(installId, { workers: rawInputs.workers, producerProofs: rawInputs.producerProofs })
    .filter(principal => !rawInputs.observeOnly || (principal.role !== 'worker' && principal.role !== 'producer')), recordedRoster(record), { observeOnly: !!rawInputs.observeOnly });
  const tokens = await ensureTokens(directory, principals, vault, false);
  let generatedFiles: InstallSession['generatedFiles'];
  try { generatedFiles = { assignment: generatedFilesAssignment(root), error: null }; }
  catch (error: any) { generatedFiles = { assignment: null, error: error.message }; }
  let repositoryPolicy: InstallSession['repositoryPolicy'];
  try {
    const text = await readFile(resolve(root, repositoryConfigFile), 'utf8').catch((error: any) => { if (error.code === 'ENOENT') return null; throw error; });
    repositoryPolicy = { assignment: repositoryPolicyAssignment(text === null ? null : JSON.parse(text)), error: null };
  } catch (error: any) { repositoryPolicy = { assignment: null, error: `${repositoryConfigFile}'s risk, review and e2e policy does not parse: ${error.message}` }; }
  const reviewPolicy = 'agent' as const;
  // A new install, or a retry of one whose record names the control-plane merger, proposes the local mode;
  // a committed policy is its own choice and ignores this.
  const merger = installMerger(record, !!rawInputs.observeOnly);
  const delivery = await repositoryDelivery(root, merger).catch((error: any) => { throw new Error(`${repositoryConfigFile}'s delivery policy cannot be installed: ${error.message}. Correct it, then rerun`); });
  let detectedBase = rawInputs.baseBranch ?? record?.baseBranch;
  if (!detectedBase && existsSync(resolve(root, '.git'))) {
    try { detectedBase = detectedBaseBranch(execFileSync('git', ['-C', root, 'branch', '-r'], { encoding: 'utf8' })) ?? undefined; } catch {}
  }
  // A rerun without --push-auth keeps the credential the install recorded, as it keeps the base branch; a piped token replaces it.
  const pushAuth = rawInputs.pushAuth ?? (rawInputs.mergeToken ? undefined : record?.pushAuth);
  const inputs = { ...rawInputs, provider, baseBranch: detectedBase ?? 'main', ...(pushAuth ? { pushAuth } : {}) };
  // A compose server observes submitted heads from the operator's checkout, mounted at /repo; no other provider can mount it.
  const { repoCheckout, repoGitDir } = provider === 'compose' ? composeCheckoutMounts(root) : { repoCheckout: null, repoGitDir: null };
  const transport = dependencies.transport ?? localTransport();
  // A self-hosted database password is generated once and reused, so re-apply never
  // rewrites a running database's credential out from under it. An installation that already
  // exists yields its real value here, which is what keeps drift reporting exact on re-apply.
  // The local provider keeps it beside its cluster, in the 0700 postgres directory initdb reads it from.
  const passwordFile = provider === 'local' ? localPaths(directory).passwordFile : undefined;
  const databasePassword = vault.add(await stableDatabasePassword(directory, false, passwordFile));
  const context: AdapterContext = {
    provider, repository: inputs.repository, installId,
    service: inputs.serverName ?? `graphyard-${installId}`,
    domain: inputs.domain ?? null,
    image: inputs.image ?? `mainworks-local:${installId}`,
    workdir: provider === 'compose' ? `${directory}/compose` : directory,
    sourceRoot: dependencies.sourceRoot ?? fileURLToPath(new URL('../..', import.meta.url)),
    repoCheckout, repoGitDir,
    databasePassword, port: inputs.port ?? record?.deployment?.port ?? SERVER_PORT, portExplicit: inputs.port !== undefined,
    local: provider === 'local' ? await localSettings(directory, installId, dependencies.localSupervisor) : null,
    observeOnly: !!inputs.observeOnly,
    wait: dependencies.wait ?? ((ms: number) => new Promise(accept => setTimeout(accept, ms))),
    transport, fetch: dependencies.fetch ?? fetch, vault,
  };
  const materialized = tokens.size === principals.length && !!context.databasePassword;
  const adapter = dependencies.adapter ?? adapterFor(provider);
  return {
    root, inputs, installId, directory, adapter, context, principals, tokens, vault, record,
    mode, materialized, generatedFiles, repositoryPolicy,
    delivery: { ...delivery, merger },
    reviewPolicy,
    deps: { fetch: dependencies.fetch ?? fetch, now: dependencies.now ?? Date.now, wait: dependencies.wait ?? ((ms: number) => new Promise(accept => setTimeout(accept, ms))), log: dependencies.log ?? (() => {}), ...dependencies },
  };
}

/**
 * Creates what an installation owns on this machine: the credential directory, one token per
 * principal, and the self-hosted database password. It runs only after the preflight gate has
 * passed, so a refused `--apply` leaves the machine exactly as it found it. Idempotent — an
 * existing installation keeps every credential it already has.
 */
export async function materializeInstall(session: InstallSession): Promise<InstallSession> {
  if (session.mode !== 'apply') throw new Error('Apply requires a session prepared in apply mode; --plan sessions create nothing');
  if (session.materialized) return session;
  await prepareInstallDirectory(session.directory, session.root);
  for (const [principal, token] of await ensureTokens(session.directory, session.principals, session.vault, true)) session.tokens.set(principal, token);
  session.context.databasePassword = session.vault.add(await stableDatabasePassword(session.directory, true, session.context.local?.paths.passwordFile));
  session.materialized = session.tokens.size === session.principals.length && !!session.context.databasePassword;
  if (!session.materialized) throw new Error(`Could not generate one credential per principal under ${session.directory}`);
  return session;
}

/** Generated once and reused: a re-apply must not lock a running database out of itself. */
async function stableDatabasePassword(directory: string, create: boolean, file = `${directory}/database.password`) {
  const { mkdir, readFile, writeFile } = await import('node:fs/promises');
  try { const value = (await readFile(file, 'utf8')).trim(); if (value.length >= 32) return value; }
  catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  if (!create) return '';
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const password = randomBytes(24).toString('base64url');
  await writeFile(file, `${password}\n`, { mode: 0o600 });
  return password;
}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

export function coreEnv(session: InstallSession): EnvValue[] {
  const { context, inputs } = session;
  // The local provider serves loopback only, on its own port, against the cluster it runs (GY-1500).
  const local = context.provider === 'local';
  const databaseUrl = local ? localDatabaseVariable(context) : `postgres://graphyard:${context.databasePassword}@db:5432/graphyard`;
  const capacity = delegationLimitAssignments(session.principals);
  return [
    { name: 'HOST', value: local ? '127.0.0.1' : '0.0.0.0', secret: false },
    { name: 'PORT', value: String(local ? context.port : SERVER_PORT), secret: false },
    { name: 'DATABASE_URL', value: databaseUrl, secret: carriesCredential('DATABASE_URL') },
    { name: 'GRAPHYARD_PRINCIPALS', value: principalsVariable(session.principals, session.tokens), secret: true },
    { name: 'GITHUB_REPOSITORY', value: inputs.repository, secret: false },
    { name: 'GITHUB_BASE_BRANCH', value: inputs.baseBranch, secret: false },
    // The capacity limits derived from the principal set being deployed; the server derives the
    // same values when they are unset, and an explicit value keeps the install predictable
    // across upgrades. A re-run after the roster changed reports the old values as drift.
    ...delegationLimitVariables.map(name => ({ name, value: capacity.variables[name], secret: false })),
    // The generated files the repository's manifest declares, so the regression guard exempts
    // a regenerated docs index instead of refusing it as an out-of-scope rewrite. A repository
    // that declares none leaves the variable unset, which is its correct deployment state.
    ...(session.generatedFiles.assignment ? [{ name: session.generatedFiles.assignment.variable, value: session.generatedFiles.assignment.value, secret: false }] : []),
    // The repository's sensitive paths, review timing and pending-outcome rule (GY-1843): the image
    // carries no graphyard.json, so the deployed gates read them from here.
    ...(session.repositoryPolicy?.assignment ? [{ name: session.repositoryPolicy.assignment.variable, value: session.repositoryPolicy.assignment.value, secret: false }] : []),
    // The delivery defaults, applications and case bindings (GY-1901), which /api/status shows as project.delivery:
    // the committed policy when graphyard.json has one, else the scan's proposal so a fresh up serves them before
    // onboarding commits the file (the control plane image carries no checkout).
    { name: projectDeliveryVariable, value: projectDeliveryAssignment(session.delivery.policy).value, secret: false },
    ...(context.repoCheckout ? [{ name: 'GRAPHYARD_REPOSITORY_ROOT', value: '/repo', secret: false }] : []),
  ];
}

// ---------------------------------------------------------------------------
// Self-provisioning an existing installation (GY-1416)
//
// An installation deployed before the plan derived a variable never got it. A variable the plan
// derives from a credential saved on this host is never a human request.
// `master setup` finds each one the running deployment lacks and, with --apply, sets exactly those
// through the provider adapter — secrets over stdin, never printed — with one audit entry each.
// ---------------------------------------------------------------------------

/** A variable the install plan derives from a credential saved on this host, and which credential. */
export interface DerivedVariable extends EnvValue { source: string }
/** One variable `master setup --apply` set: never its value, only its fingerprint. */
export interface SelfProvisionAudit { at: string; variable: string; secret: boolean; fingerprint: string; source: string; provider: Provider; service: string }
export interface SelfProvisionReport {
  provider: Provider; service: string; mode: 'plan' | 'apply';
  /** The service and its variables were read, so `missing` is exact; false when either could not be (nothing is then applied). */
  observed: boolean;
  /** The adapter sets a subset of variables in place (`applyVariables`); without it `install --apply` sets them with the rest. */
  canApply: boolean;
  missing: (PlanValue & { source: string })[];
  set: string[];
  /** Variables an earlier run set whose redeploy failed: this run redeployed them (or, planning, owes it). */
  redeployed: string[]; pendingRedeploy: string[];
  audit: SelfProvisionAudit[]; next: string | null;
}
/**
 * What an applying run staged and has not yet finished, kept between runs: variables set on the
 * deployment whose redeploy has not succeeded, and audit entries for variables set but not yet
 * written to the audit log. The next run redeploys the one and writes the other.
 */
export interface PendingSetup { redeploy: string[]; audit: SelfProvisionAudit[] }
export interface PendingRedeploy { read(): Promise<PendingSetup>; write(staged: PendingSetup): Promise<void> }
export const derivedFrom = (values: EnvValue[], source: string): DerivedVariable[] => values.map(value => ({ ...value, source }));

/**
 * Every variable an install session derives from credentials this host holds: the core variables,
 * once every principal credential exists. No GitHub App variable is ever derived (GY-2010).
 */
export async function derivedVariables(session: InstallSession): Promise<DerivedVariable[]> {
  return session.materialized ? derivedFrom(coreEnv(session), `the install plan's credentials under ${session.directory}`) : [];
}

/** A variable is present when it, or its file-mounted twin (`…_FILE`), is set. */
const presentOn = (variables: Record<string, string>, name: string) => variables[name] !== undefined || variables[`${name}_FILE`] !== undefined;

/**
 * Plan, or with `apply` set, the derived variables the running deployment lacks. Only absent
 * variables are touched: a present one, whatever its value, is the deployment's own (drift is
 * `install --plan`'s to report). The report and every audit entry carry fingerprints, never a secret.
 */
export async function selfProvision(target: { adapter: ProviderAdapter; context: AdapterContext }, derived: DerivedVariable[],
  options: { apply: boolean; audit?: (entry: SelfProvisionAudit) => Promise<void>; now?: () => number; pending?: PendingRedeploy }): Promise<SelfProvisionReport> {
  const { adapter, context } = target, vault = context.vault;
  for (const value of derived) if (value.secret) vault.add(value.value);
  const observation = await adapter.observe(context);
  // A listing that failed reads as no variables: applying from it would overwrite every live value.
  const observed = observation.app && observation.variablesObserved === true;
  const canApply = typeof adapter.applyVariables === 'function';
  // The first occurrence of a name wins.
  const first = derived.filter((value, index) => derived.findIndex(other => other.name === value.name) === index);
  const missing = !observed ? [] : first.filter(value => value.value !== '' && !presentOn(observation.variables, value.name));
  const staged = canApply && observed ? await options.pending?.read() ?? { redeploy: [], audit: [] } : { redeploy: [], audit: [] };
  const pending = staged.redeploy;
  const report: SelfProvisionReport = {
    provider: context.provider, service: context.service, mode: options.apply ? 'apply' : 'plan', observed, canApply,
    missing: missing.map(value => ({ ...planValue(value, true), source: value.source })), set: [], redeployed: [], pendingRedeploy: pending, audit: [],
    next: !observation.app ? `The ${context.service} service was not observed on ${context.provider}; run mainworks install --provider ${context.provider} --repo ${context.repository} --apply, then rerun`
      : !observed ? `The ${context.service} service's variables could not be read on ${context.provider}; nothing is applied from an unread listing. Rerun once the provider CLI lists them`
      : !missing.length && !pending.length && !staged.audit.length ? null
      : !canApply ? `The ${context.provider} adapter rewrites the whole environment: mainworks install --provider ${context.provider} --repo ${context.repository} --apply sets these with the rest`
      : options.apply ? null : 'mainworks master setup --apply',
  };
  if (options.apply && canApply && (missing.length || pending.length || staged.audit.length)) {
    const at = new Date((options.now ?? Date.now)()).toISOString();
    const entries = missing.map((value): SelfProvisionAudit => ({ at, variable: value.name, secret: value.secret, fingerprint: fingerprint(value.value), source: value.source, provider: context.provider, service: context.service }));
    // Staged before the writes: variables set but never redeployed read as present on the next run,
    // which then redeploys them, and an audit entry not yet written is written by the next run.
    const audits = [...staged.audit, ...entries], redeploy = [...new Set([...pending, ...missing.map(value => value.name)])];
    if (redeploy.length) {
      await options.pending?.write({ redeploy, audit: audits });
      // With no values, applyVariables only redeploys.
      await adapter.applyVariables!(context, missing.map(({ name, value, secret }) => ({ name, value, secret })));
      await options.pending?.write({ redeploy: [], audit: audits });
    }
    report.redeployed = pending; report.pendingRedeploy = [];
    // Each entry leaves the staged set once written, so a failed append neither loses nor repeats one.
    for (const [index, entry] of audits.entries()) {
      await options.audit?.(entry);
      await options.pending?.write({ redeploy: [], audit: audits.slice(index + 1) });
      report.audit.push(entry);
    }
    report.set = missing.map(value => value.name);
  }
  vault.assertClean(JSON.stringify(report), 'the setup report');
  return vault.scrub(report);
}

const PENDING = 'generated on apply';
const planValue = (value: EnvValue, materialized: boolean): PlanValue => value.secret
  ? { name: value.name, value: REDACTED, secret: true, ...(materialized ? { fingerprint: fingerprint(value.value) } : { note: PENDING }) }
  : { name: value.name, value: value.value, secret: false };

function variableDrift(session: InstallSession, action: string, values: EnvValue[], observed: Record<string, string>): PlanDrift[] {
  if (!Object.keys(observed).length) return [];
  return values.flatMap(value => {
    // A credential this machine has not generated yet cannot be compared to a running one.
    if (value.secret && !session.materialized) return [];
    const expected = variableMarker(value.name, value.value);
    const current = observed[value.name];
    // Both sides are markers for anything carrying a credential, so drift is reportable
    // verbatim: an observed value only ever reaches the plan as `sha:<fingerprint>`.
    if (current === undefined) return [{ action, field: value.name, expected, observed: 'absent' }];
    return current === expected ? [] : [{ action, field: value.name, expected, observed: current }];
  });
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/**
 * The `gh` login an install needs (GY-1412, GY-2010): `repo`, on an account that administers the
 * repository, for every provider. A full install registers the merge writer's deploy key with it;
 * `--observe-only` (GY-1862) reads the release refs with it and writes nothing. A login whose
 * scopes `gh` does not list (a fine-grained token) is not refused for scopes it may hold.
 */
export const GITHUB_CLI_SCOPES = ['repo'] as const;
/**
 * GY-3269: under `--push-auth gh`, `token` is `gh auth token` run in the push child's own
 * environment (`pushEnvironment`) — where no ambient GH_TOKEN exists and a keyring-stored login
 * must reach its Secret Service over the session bus. A login the push child cannot read would
 * fail every fetch and push with an empty password while `gh auth status` in the installer's
 * fuller shell still passes, so it is refused here. Only its exit code is read; the token it
 * prints goes nowhere.
 */
export function githubCliPreflight(provider: Provider, status: { code: number; stdout: string; stderr?: string }, repository: string, pushAuth?: 'gh', token?: { code: number } | null): PreflightItem {
  const needed = [...GITHUB_CLI_SCOPES];
  if (status.code !== 0) return { name: 'GitHub CLI', ok: false, detail: 'gh is missing or not authenticated', fix: `Install GitHub CLI and run: gh auth login --scopes ${needed.join(',')} (the account must administer ${repository})` };
  const listed = /Token scopes:\s*(.*)/.exec(`${status.stdout}\n${status.stderr ?? ''}`)?.[1];
  const held = listed === undefined ? null : [...listed.matchAll(/[\w:-]+/g)].map(match => match[0]);
  const lacking = held ? needed.filter(scope => !held.includes(scope)) : [];
  if (lacking.length) return { name: 'GitHub CLI', ok: false, detail: `the gh login lacks scope ${lacking.join(', ')} (${provider} needs ${needed.join(', ')})`, fix: `Run: gh auth refresh --scopes ${needed.join(',')}` };
  if (pushAuth && token && token.code !== 0) return { name: 'GitHub CLI', ok: false, detail: 'the gh login answers here, but gh auth token fails in the push child\'s environment: a login kept in the system keyring reaches it only over the session bus, and an ambient GH_TOKEN is not inherited', fix: 'Run the install from a session whose keyring is unlocked (a desktop login), or pipe a fine-grained token instead: --merge-token-stdin' };
  return { name: 'GitHub CLI', ok: true, detail: pushAuth
    ? `the merge writer fetches and pushes ${repository} over https with this gh login, whose token reaches git only at the moment of each push`
    : `authenticated for the deploy key and the release wiring with ${held ? `scopes ${needed.join(', ')}` : 'unlisted scopes'}` };
}

/** The https origin of REPOSITORY, the fetch URL the SAML SSO fix (GY-3269) moves origin to. */
export const httpsOrigin = (repository: string) => `https://github.com/${repository}.git`;
/** The OWNER/REPOSITORY an SSH GitHub URL names, or null for any other URL. */
const sshRepositoryOf = (url: string) => /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)(.+?)(?:\.git)?$/.exec(url)?.[1];
/** GY-3269: the line of a git output in which the remote refuses with SAML/SSO, or null when it names none. */
export function samlRefusal(output: string): string | null {
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (/\b(?:SAML|SSO|single sign-?on)\b/i.test(line)) return line.slice(0, 300);
  }
  return null;
}
/**
 * GY-3269: an SSH fetch of the checkout's origin that the remote refuses with SAML/SSO — the SAML
 * organization that rejects the operator's personal SSH key. The probe is the fetch direction's own
 * (deploy-key.ts's `git-receive-pack` probe is the push's): `git-upload-pack` is what a fetch asks
 * github.com to run over ssh, read through the transport (the host's own ssh in production, BatchMode
 * so it never prompts). Null when origin does not fetch REPOSITORY over SSH, or the remote answers
 * anything else: a network failure, a missing key or a plain refusal is not SAML and changes nothing.
 */
export async function samlRefusedFetch(root: string, repository: string, transport: Pick<Transport, 'exec'>): Promise<string | null> {
  const git = (...args: string[]) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  if (sshRepositoryOf(git('remote', 'get-url', 'origin'))?.toLowerCase() !== repository.toLowerCase()) return null;
  const probe = await transport.exec('ssh', ['-o', 'BatchMode=yes', 'git@github.com', `git-upload-pack '${repository}.git'`], { allowFailure: true, timeout: 20_000 });
  return probe.code === 0 ? null : samlRefusal(`${probe.stdout}\n${probe.stderr}`);
}

/**
 * GY-2940: the URL `git push origin` uses — the pushurl when one is set, the url otherwise — which
 * the control-plane merge writer pushes OWNER/REPO through with the deploy key over SSH alone. Any
 * other URL — the https one `gh repo create --source` leaves behind, most often, or an SSH one
 * naming another repository — fails naming the exact set-url command that fixes it.
 *
 * GY-3269: a push URL that is right can still be refused on the fetch side — SAML SSO rejects the
 * operator's personal SSH key — and that preflight names the pushurl-only fix (https fetch, SSH
 * push) and `--push-auth gh`, which `--apply` sets (performInstall).
 */
export async function repositoryOriginPreflight(root: string, repository: string, transport: Pick<Transport, 'exec'>): Promise<PreflightItem> {
  const ssh = sshOrigin(repository);
  const git = (...args: string[]) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  const origin = git('remote', 'get-url', '--push', 'origin');
  if (sshRepositoryOf(origin)?.toLowerCase() === repository.toLowerCase()) {
    const saml = await samlRefusedFetch(root, repository, transport);
    if (saml) return { name: 'Repository', ok: true, detail: `origin's SSH fetch of ${repository} is refused with SAML SSO (${saml}); fetch over https and push over SSH instead`, fix: `git remote set-url origin ${httpsOrigin(repository)} && git remote set-url --push origin ${ssh} — install --apply sets both; or reinstall with --push-auth gh, which fetches and pushes over https with the gh login and no deploy key` };
    return { name: 'Repository', ok: true, detail: `origin pushes to ${origin}, which the merge writer's deploy key pushes over SSH` };
  }
  // An explicit pushurl is what set-url --push changes; set-url alone changes the url it would keep overriding.
  const flag = git('config', '--get-all', 'remote.origin.pushurl') ? ' --push' : '';
  return { name: 'Repository', ok: false, detail: origin ? `origin pushes to ${origin}, and the merge writer pushes ${repository} with the SSH deploy key alone` : `the checkout names no origin, and the merge writer pushes ${repository} with the SSH deploy key alone`, fix: `git remote set-url${flag} origin ${ssh}` };
}

/**
 * The plan's step for the merge writer's deploy key (GY-1551, GY-2010), the only credential a full
 * install gives Mainworks on GitHub: generated beside the install and registered read-write through
 * the gh login.
 */
function deployKeyAction(session: InstallSession): PlanAction {
  const { inputs } = session;
  if (inputs.mergeToken) return inputs.observeOnly ? held({ id: 'github.merge-token', target: 'github', title: 'Store the merge writer\'s token' }, 'no token is stored, so the merge writer cannot push')
    : { id: 'github.merge-token', target: 'github', state: existsSync(resolve(session.directory, MERGE_TOKEN_FILE)) ? 'update' : 'create', title: `Store the merge writer's fine-grained token piped to stdin (${resolve(session.directory, MERGE_TOKEN_FILE)}, mode 0600; Contents read/write on ${inputs.repository} only); the merge writer fetches and pushes ${inputs.baseBranch} over https with it, and no deploy key, GitHub App, webhook or branch protection is set up` };
  // GY-3269: --push-auth gh — the operator's gh login is the merge writer's credential; nothing is generated, registered or stored.
  if (inputs.pushAuth) return inputs.observeOnly ? held({ id: 'github.push-auth', target: 'github', title: `Push with the operator's gh login` }, 'no master loop is installed to push')
    : { id: 'github.push-auth', target: 'github', state: 'satisfied', title: `No deploy key: the merge writer fetches and pushes ${inputs.baseBranch} over https with the operator's gh login, whose token answers git's credential prompt at the moment of each push and is never written to disk or handed to any session` };
  const title = 'Generate the merge writer\'s deploy key';
  if (inputs.observeOnly) return held({ id: 'github.deploy-key', target: 'github', title: `${title} and register it on ${inputs.repository}` }, 'no deploy key is generated or registered, so the merge writer cannot push');
  const file = resolve(session.directory, DEPLOY_KEY_FILE);
  return { id: 'github.deploy-key', target: 'github', state: existsSync(file) ? 'update' : 'create', title: `${title} (${file}, mode 0600) when absent and register it read-write on ${inputs.repository} through the gh login unless already listed; the merge writer pushes ${inputs.baseBranch} with it, and no GitHub App, webhook or branch protection is set up` };
}

/**
 * GY-3653: an existing install whose deploy key is already registered (the deploy watch's restart
 * path) needs nothing from GitHub CLI — `record.deployment` is written only after `ensureDeployKey`
 * succeeded on an earlier install, and the key file is still on disk. A first install, or an install
 * using `--push-auth gh` / `--observe-only` / `--merge-token-stdin`, keeps the GitHub CLI preflight.
 */
function existingDeployKeyRegistered(session: Pick<InstallSession, 'record' | 'directory' | 'inputs'>): boolean {
  return !!session.record?.deployment
    && !session.inputs.observeOnly
    && !session.inputs.mergeToken
    && !session.inputs.pushAuth
    && existsSync(resolve(session.directory, DEPLOY_KEY_FILE));
}

export async function buildPlan(session: InstallSession): Promise<InstallPlan> {
  const { adapter, context, record } = session;
  const preflight = await adapter.preflight(context);
  const gh = githubCli(context.transport);
  const observeOnly = !!session.inputs.observeOnly;
  const deployKeyReady = existingDeployKeyRegistered(session);
  // gh registers the deploy key; observe-only still refuses a signed-out caller (GY-1862). It needs
  // only the `repo` scope. Under --push-auth gh the login is itself the merge writer's credential,
  // so the same check asks `gh auth token` in the push child's environment: a login that answers
  // `gh auth status` in this fuller shell but not there would push an empty password every cycle.
  // GY-3653: skip when redeploying an existing install whose deploy key is already registered.
  if (!deployKeyReady) {
    preflight.push(githubCliPreflight(context.provider, await gh(['auth', 'status'], { allowFailure: true }), session.inputs.repository, session.inputs.pushAuth,
      session.inputs.pushAuth ? await gh(['auth', 'token'], { allowFailure: true, env: pushEnvironment({ pushAuth: 'gh' }) }) : null));
    if (!observeOnly && !session.inputs.mergeToken && !session.inputs.pushAuth) { const orgKeys = await orgDeployKeysPreflight(gh, session.inputs.repository); if (orgKeys) preflight.push(orgKeys); }
  }
  // GY-2940: the control-plane merge writer pushes this checkout with the deploy key over SSH alone, so an https origin is refused before anything is installed. GY-3269: under --push-auth gh it pushes the repository's https URL with the gh login, so origin's shape is no longer its credential.
  if (session.delivery.merger === 'control-plane' && !observeOnly && !session.inputs.pushAuth) preflight.push(await repositoryOriginPreflight(session.root, session.inputs.repository, context.transport));
  // The master loop runs from this checkout and its unit refuses a temporary directory: say so
  // before anything is created (GY-1457). The test suite's checkouts are all temporary, so it
  // checks durableCheckoutPreflight directly.
  if (!underTestRunner()) preflight.push(durableCheckoutPreflight(session.root));
  // A declared manifest the installer cannot read would deploy a server whose regression guard
  // exempts nothing, so it blocks --apply like any other preflight until the script is fixed.
  preflight.push(session.generatedFiles.error
    ? { name: 'Generated-file manifest', ok: false, detail: session.generatedFiles.error, fix: `Fix ${generatedManifestScript} so \`node ${generatedManifestScript} --manifest\` prints the generated files as JSON, then rerun` }
    : { name: 'Generated-file manifest', ok: true, detail: session.generatedFiles.assignment ? `declares ${session.generatedFiles.assignment.value}` : 'the repository declares no generated files' });
  // Deploying the generic default over a declaration that does not parse would silently weaken every gate.
  if (session.repositoryPolicy?.error) preflight.push({ name: 'Repository policy', ok: false, detail: session.repositoryPolicy.error, fix: `Correct the risk, review and e2e sections of ${repositoryConfigFile}, then rerun` });
  const herdr = await observeHerdr(session);
  const observation = preflight.every(item => item.ok) ? await adapter.observe(context) : { installed: false, compute: false, database: false, app: false, url: null, variables: {}, detail: ['provider preflight is incomplete; the installation was not inspected'] } as AdapterObservation;

  // The deployed roster is reconciled, not replaced (GY-1879): an existing installation's workers
  // and producers stay in session.principals with their credentials, so observation-only revokes none.

  const core = coreEnv(session);
  const drift: PlanDrift[] = [];
  const actions: PlanAction[] = [];
  const existing = !!record || observation.installed;

  actions.push({
    id: 'local.credentials', target: 'local', state: (observeOnly ? session.materialized || !!record : !!record) ? 'satisfied' : 'create',
    title: `Generate one credential per principal under ${session.directory} (mode 0600) and never write it to the repository`,
    values: session.principals.map(principal => {
      const token = session.tokens.get(principal.id);
      // The declared kind rides beside the role: the operator row reads "(human)", the agents
      // "(ai)", and a principal the running deployment left undeclared is named as such so the
      // plan shows the repair an apply performs.
      const undeclaredDeployed = record?.principals.some(deployed => deployed.id === principal.id
        && deployed.role === 'admin' && deployed.sessionKind !== 'human');
      const role = `${principal.role}${principal.proofs?.length ? ` limited to ${principal.proofs.join(', ')}` : ''}${principal.sessionKind ? ` (${principal.sessionKind})` : ''}${undeclaredDeployed ? '; deployed without a sessionKind, this apply declares it human' : ''}`;
      return { name: principal.id, value: REDACTED, secret: true, note: token ? role : `${role}; ${PENDING}`, ...(token ? { fingerprint: fingerprint(token) } : {}) };
    }),
  });
  actions.push(...adapter.plan(context, observation));

  const coreDrift = variableDrift(session, 'provider.env.core', core, observation.variables);
  drift.push(...coreDrift);
  const namesUnknown = observation.installed && observation.variablesObserved !== true && observeOnly;
  actions.push({ id: 'provider.env.core', target: 'provider', state: !observation.installed ? 'create' : coreDrift.length || namesUnknown ? 'update' : 'satisfied', title: `Set the control-plane variables on the application service${namesUnknown ? '; the deployed variable names are unknown (observation-only reads no values), so every one is written again and no drift is reported' : ''}`, values: core.map(value => planValue(value, session.materialized)), drift: coreDrift });
  actions.push({ id: 'provider.deploy', target: 'provider', state: observation.app ? 'update' : 'create', title: 'Deploy the application and wait for it to become healthy' });
  actions.push({ id: 'provider.url', target: 'provider', state: observation.url ? 'satisfied' : 'create', title: context.domain ? `Bind ${context.domain} to the service over HTTPS` : 'Obtain the public HTTPS URL of the service', values: observation.url ? [{ name: 'url', value: observation.url, secret: false }] : [] });
  actions.push({ id: 'verify.health', target: 'graphyard', state: 'update', title: 'Verify GET /healthz returns {"ok":true}' });
  actions.push(deployKeyAction(session));

  actions.push({ id: 'verify.status', target: 'graphyard', state: 'update', title: 'Verify authenticated GET /api/status reports the admin actor and the managed repository' });
  actions.push(await ownerAction(session, existing));
  const launcher = userLauncherPath(session.deps.home);
  actions.push({
    id: 'local.launcher',
    target: 'local',
    state: userLauncherState(session.deps.home),
    title: `Install the stable mainworks launcher at ${launcher} so mainworks runs this install's current CLI from any terminal`,
    values: [{ name: 'launcher', value: launcher, secret: false }],
  });
  if (observeOnly) actions.push(
    held({ id: 'local.workers', target: 'local', title: 'Generate worker principals and their credentials' }, 'no worker principal is installed'),
    held({ id: 'local.profiles', target: 'local', title: 'Register master, reviewer, and worker profiles for authenticated agent runtimes on this machine' }, 'no profile, supervisor unit or master loop is installed or started'),
    held({ id: 'local.herdr', target: 'local', title: "Link and enable Herdr's mainworks plugin for this repository" }, 'Herdr is left untouched'));
  else {
    actions.push({ id: 'local.profiles', target: 'local', state: record?.profiles.length ? 'satisfied' : 'create', title: 'Register master, reviewer, and worker profiles for authenticated agent runtimes on this machine' });
    // GY-2877: the master loop and the continuous deploy run in two user units, both installed by master init.
    if (context.provider === 'compose' || context.provider === 'local') {
    const units = (() => { try { return proposedInstallUnits(session.root, session.inputs.repository, userUnitDirectory()); } catch { return perInstallUnits(session.inputs.repository, unitPrefix(session.root)); } })();
    actions.push({ id: 'local.units', target: 'local', state: existsSync(join(userUnitDirectory(), deployUnitOf(units))) ? 'satisfied' : 'create',
      title: 'Run the master loop under graphyard-master.service (master run) and the continuous deploy under graphyard-deploy.service (upgrade --watch: each new base tip built, restarted, health-checked, rolled back on failure); master init installs both',
      values: [{ name: 'graphyard-master.service', value: units.master, secret: false }, { name: 'graphyard-deploy.service', value: deployUnitOf(units), secret: false }] });
    }
    actions.push(herdrAction(session, herdr));
  }

  if (record && record.provider !== context.provider) drift.push({ action: 'local.credentials', field: 'provider', expected: context.provider, observed: record.provider });
  if (record && record.repository.toLowerCase() !== session.inputs.repository.toLowerCase()) drift.push({ action: 'local.credentials', field: 'repository', expected: session.inputs.repository, observed: record.repository });
  if (record && (record.domain ?? null) !== (context.domain ?? null)) drift.push({ action: 'provider.url', field: 'domain', expected: context.domain ?? 'provider-assigned', observed: record.domain ?? 'provider-assigned' });
  // An install deployed before principals declared a session kind keeps its operator undeclared,
  // and the server treats an undeclared session as never human (delegation.ts `sessionKind`):
  // its human-only requests park with nobody able to answer them. The roster this plan writes
  // declares the operator human, so --apply repairs the deployment; the plan names the drift
  // instead of silently rewriting the operator's identity.
  for (const deployed of record?.principals ?? []) {
    if (deployed.role !== 'admin') continue;
    const planned = session.principals.find(principal => principal.id === deployed.id);
    if (!planned || planned.sessionKind !== 'human' || deployed.sessionKind === 'human') continue;
    drift.push({ action: 'local.credentials', field: 'sessionKind', expected: `${planned.id} declared sessionKind human`,
      observed: `${deployed.id} declares ${deployed.sessionKind ? `sessionKind ${deployed.sessionKind}` : 'no sessionKind'}; human-only requests have no one who can answer them` });
  }

  const plan: InstallPlan = {
    version: 1, repository: session.inputs.repository, provider: context.provider, installId: session.installId,
    installDirectory: session.directory, baseBranch: session.inputs.baseBranch, reviewPolicy: session.reviewPolicy,
    domain: context.domain, url: observation.url ?? record?.url ?? null, existing, secretsRedacted: true,
    preflight, principals: session.principals, actions, drift,
    humanSteps: [...CORE_HUMAN_STEPS],
    delivery: deliverySummary(session), ...(observeOnly ? { observeOnly: true } : {}),
  };
  const serialized = JSON.stringify(plan);
  session.vault.assertClean(serialized, 'the installation plan');
  return session.vault.scrub(plan);
}

function deliverySummary(session: InstallSession): InstallPlan['delivery'] {
  const { policy, committed } = session.delivery;
  return { mode: policy.mode, committed, preMerge: requiredPullRequestChecks(policy),
    perCandidate: policy.mode === 'per-pr' ? [] : policy.mergeGate.perCandidate.map(entry => entry.check) };
}



/** Herdr on this machine and the server its mainworks plugin is bound to, when it is. */
async function observeHerdr(session: InstallSession) {
  const { deps, context } = session;
  const state = await (deps.detectHerdr ?? detectHerdr)(context.transport);
  if (!state.available || session.inputs.herdr === 'skip') return { state, binding: null };
  const run = deps.runHerdr ?? (async (args: string[]) => { const call = herdrViaEnv(args, null); const result = await context.transport.exec(call.command, call.args, { allowFailure: true, timeout: 30_000 }); return result.code === 0 ? result.stdout : ''; });
  return { state, binding: await herdrPluginBinding(run, undefined, session.installId) };
}

/** The plan line for Herdr: link, keep, relink (named, with the server it is bound to now), or leave alone. */
function herdrAction(session: InstallSession, herdr: Awaited<ReturnType<typeof observeHerdr>> | null): PlanAction {
  const steps = 'herdr plugin link, write the plugin config.json installs entry, herdr plugin enable';
  if (session.inputs.herdr === 'skip') return { id: 'local.herdr', target: 'local', state: 'satisfied', title: 'Leave Herdr untouched (--no-herdr): the mainworks plugin is neither linked nor reconfigured' };
  if (!herdr?.state.available) return { id: 'local.herdr', target: 'local', state: 'satisfied', title: 'Herdr is not installed on this machine; nothing to link, and workers start from the CLI' };
  if (herdr.binding) return { id: 'local.herdr', target: 'local', state: 'satisfied', title: `Herdr's mainworks plugin is already bound to ${herdr.binding.bound}; it keeps that server` };
  return { id: 'local.herdr', target: 'local', state: 'create', title: `Link and enable Herdr's mainworks plugin for this repository (${steps})` };
}


// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface InstallSummary {
  repository: string; provider: Provider; installId: string; installDirectory: string;
  url: string;
  principals: { id: string; role: string; fingerprint: string; tokenFile: string }[];
  /** The merge writer's deploy key (GY-2010): its private key file; null for --observe-only. */
  deployKey: string | null;
  /** Which credential the merge writer pushes with (GY-3220, GY-3269); a token's value is never recorded. */
  mergeCredential: 'deploy-key' | 'token' | 'gh' | null;
  health: boolean; status: { actor: string; role: string; repository: string };
  profiles: ProfileRegistration; drift: PlanDrift[]; nextSteps: string[];
  release: { mode: 'local' | 'release-candidate' | 'per-pr' };
  /** `--observe-only` (GY-1846): every action the plan held, which a later full install performs. */
  held?: { id: string; title: string; held: string }[];
}

/**
 * The roster this apply reconciled was read before it took the lock. A `mainworks principal` edit that
 * held the lock in between changed install.json, so this apply refuses rather than deploy a roster
 * missing that edit's entry (GY-1879); planning again reconciles with it.
 */
async function refuseMovedRoster(session: InstallSession) {
  const roster = (record: InstallRecord | null) => JSON.stringify(record?.principals ?? []);
  const current = await readInstallRecord(session.directory).catch(() => null);
  if (roster(current) !== roster(session.record ?? null)) throw new Error(`The principal roster in ${session.directory}/install.json changed after this apply was planned (a mainworks principal add or remove ran); this apply wrote nothing. Run install --apply again to reconcile with it`);
}

/**
 * A provider command that fails now carries the provider's own diagnostic, which may quote a
 * value the installer piped into it, so the failure is scrubbed on the way out like every log
 * line and the summary.
 */
export async function applyInstall(session: InstallSession, plan: InstallPlan): Promise<InstallSummary> {
  try {
    refuseUnready(session, plan);
    await prepareInstallDirectory(session.directory, session.root);
    const release = await acquireApplyLock(session.directory, session.deps.now());
    try { await refuseMovedRoster(session); return await performInstall(session, plan); } finally { await release(); }
  } catch (error: any) {
    const message = session.vault.scrub(String(error?.message ?? error));
    throw message === error?.message ? error : new Error(message);
  }
}

/**
 * The gate comes before anything is written, so "changed nothing" is literally true: at this point
 * not even the install directory, its lock or a credential file exists yet for a first install.
 */
function refuseUnready(session: InstallSession, plan: InstallPlan) {
  if (session.mode !== 'apply') throw new Error('Apply requires a session prepared in apply mode; --plan sessions create nothing');
  const blocked = plan.preflight.filter(item => !item.ok);
  if (blocked.length) throw new Error(`Preflight is incomplete; the installer changed nothing.\n${blocked.map(item => `- ${item.name}: ${item.detail}${item.fix ? `\n  ${item.fix.startsWith('HUMAN:') ? '' : 'Run: '}${item.fix}` : ''}`).join('\n')}`);
}

/** The exclusive lock an `install --apply` holds on its installation directory for the whole apply (GY-1876). */
export const applyLockFile = (directory: string) => resolve(directory, 'apply.lock');
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };
/**
 * Which process runs under `pid` now, so a pid the system has since reused names a different one:
 * the boot and the kernel's start tick on Linux, the start time `ps` reports elsewhere; null when
 * neither can be read.
 */
export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (ticks) return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`;
  } catch {}
  if (process.platform === 'linux') return null;
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim() || null; } catch { return null; }
}
/**
 * A holder on another machine cannot be probed, so only one on this machine whose process is gone
 * is stale: its pid runs nothing, or runs a process started after the one that took the lock.
 */
function liveHolder(text: string): { pid: number; host: string; startedAt: string } | null {
  let holder: any;
  try { holder = JSON.parse(text); } catch { return null; }
  if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0 || typeof holder.host !== 'string') return null;
  if (holder.host !== hostname()) return holder;
  if (!processAlive(holder.pid)) return null;
  if (typeof holder.process !== 'string') return holder;
  const running = processStart(holder.pid);
  return running === null || running === holder.process ? holder : null;
}

/** Pauses for tests between the steps that race: after the standing lock is read, and after the reclaim token is taken. */
export type ApplyLockPauses = { readStale?: () => Promise<void>; tookToken?: () => Promise<void> };

/**
 * Takes the apply lock, or refuses naming the pid that holds it, before this apply writes anything
 * under the directory or to GitHub, the vault or the provider. The lock is published whole with
 * link(), which never replaces. A lock left by a process that is gone is reclaimed under a token
 * named by that lock's own bytes and taken with link(), so exactly one apply reclaims each stale
 * lock; the token's holder re-reads the lock and only then renames its own over it, so the lock
 * path is never absent and no live holder's lock is ever moved (a token whose holder is gone is
 * superseded by one named for both). Answers the release, which removes only this apply's own lock.
 */
export async function acquireApplyLock(directory: string, now: number, pauses: ApplyLockPauses = {}): Promise<() => Promise<void>> {
  const file = applyLockFile(directory);
  const content = `${JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date(now).toISOString(), process: processStart(process.pid) ?? undefined, nonce: randomBytes(8).toString('hex') })}\n`;
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const release = async () => { if (await readFile(file, 'utf8').catch(() => null) === content) await unlink(file).catch(() => {}); };
  const refuse = (holder: { pid: number; host: string; startedAt: string }, what: string) =>
    new Error(`Another install --apply (pid ${holder.pid} on ${holder.host}, since ${holder.startedAt}) ${what} the lock ${file}, so this apply wrote nothing; let it finish, then apply again`);
  await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await link(temporary, file); return release; } catch (error: any) { if (error?.code !== 'EEXIST') throw error; }
      const standing = await readFile(file, 'utf8').catch(() => null);
      if (standing === null) continue;
      const holder = liveHolder(standing);
      if (holder) throw refuse(holder, 'holds');
      await pauses.readStale?.();
      // The reclaim token for exactly this stale lock; a token whose holder is gone is superseded.
      const chain = [standing], superseded: string[] = [];
      let token: string | null = null;
      for (let generation = 0; generation < 5 && !token; generation++) {
        const name = `${file}.${createHash('sha256').update(chain.join('\0')).digest('hex').slice(0, 16)}.reclaim`;
        try { await link(temporary, name); token = name; break; } catch (error: any) { if (error?.code !== 'EEXIST') throw error; }
        const claimed = await readFile(name, 'utf8').catch(() => null);
        if (claimed === null) continue;
        const reclaimer = liveHolder(claimed);
        if (reclaimer) throw refuse(reclaimer, 'is reclaiming');
        chain.push(claimed);
        superseded.push(name);
      }
      if (!token) continue;
      try {
        await pauses.tookToken?.();
        // Only this token's holder may replace the stale lock, and its dead owner cannot, so it is
        // still exactly what was read unless another apply already reclaimed it.
        if (await readFile(file, 'utf8').catch(() => null) !== standing) continue;
        await rename(temporary, file);
        for (const name of superseded) await unlink(name).catch(() => {});
        return release;
      } finally { await unlink(token).catch(() => {}); }
    }
  } finally { await unlink(temporary).catch(() => {}); }
  throw new Error(`Could not take the lock ${file}: other applies kept taking it; apply again`);
}

async function performInstall(session: InstallSession, plan: InstallPlan): Promise<InstallSummary> {
  const { adapter, context, deps, vault } = session;
  const log = (line: string) => deps.log(vault.scrub(line));
  const observeOnly = !!session.inputs.observeOnly;
  await materializeInstall(session);

  // GY-3269: the SAML preflight's fix, applied. An SSH fetch the remote refuses with SAML/SSO keeps
  // its SSH pushurl — the deploy key pushes over it — and moves the fetch to https, which the
  // operator's own git credentials serve. Idempotent: once set, the fetch is no longer SSH and the
  // preflight stops naming it.
  if (session.delivery.merger === 'control-plane' && !observeOnly && !session.inputs.pushAuth && await samlRefusedFetch(session.root, session.inputs.repository, context.transport)) {
    await context.transport.exec('git', ['-C', session.root, 'remote', 'set-url', 'origin', httpsOrigin(session.inputs.repository)]);
    await context.transport.exec('git', ['-C', session.root, 'remote', 'set-url', '--push', 'origin', sshOrigin(session.inputs.repository)]);
    log(`origin now fetches ${httpsOrigin(session.inputs.repository)} and pushes ${sshOrigin(session.inputs.repository)}: SAML SSO refused the SSH fetch`);
  }

  const observation = await adapter.observe(context);
  log(`Provisioning ${context.provider} for ${session.inputs.repository}`);
  await adapter.provision(context, observation);
  await adapter.setEnv(context, coreEnv(session));
  await adapter.deploy(context);
  const url = await adapter.url(context);
  log(`Service URL: ${url}`);
  const health = await waitForHealth(session, url);
  if (!health) throw new Error(`The service at ${url} did not become healthy. Inspect the ${context.provider} provider logs.`);

  let record = session.record ?? emptyRecord(session, url);
  record = { ...record, url, domain: context.domain, service: context.service, provider: context.provider, baseBranch: session.inputs.baseBranch, reviewPolicy: session.reviewPolicy, merger: session.delivery.merger ?? record.merger, pushAuth: session.inputs.pushAuth, principals: principalRecords(session.principals, session.tokens), updatedAt: new Date(deps.now()).toISOString() };
  await writeInstallRecord(session.directory, record, vault);

  const gh = githubCli(context.transport);
  // The merge writer's deploy key (GY-2010): the only credential Mainworks holds on GitHub — unless
  // the merge writer pushes with a piped token (GY-3220) or the operator's gh login (GY-3269).
  const ensure = deps.ensureDeployKey ?? ((installDir: string, repository: string, cli: GitHubCli) => ensureDeployKey(installDir, repository, cli));
  const token = !observeOnly && session.inputs.mergeToken;
  const ghLogin = !observeOnly && session.inputs.pushAuth;
  if (token && !deps.mergeToken) throw new Error('--merge-token-stdin requires a nonempty token on stdin');
  if (token) { await writeMergeToken(session.directory, deps.mergeToken!); log(`Merge writer token stored at ${resolve(session.directory, MERGE_TOKEN_FILE)}`); }
  const deployKey = observeOnly || token || ghLogin ? null
    : existingDeployKeyRegistered(session) ? resolve(session.directory, DEPLOY_KEY_FILE)
    : await ensure(session.directory, session.inputs.repository, gh);
  if (deployKey) log(`Deploy key ${deployKey} is registered read-write on ${session.inputs.repository} for the merge writer`);
  if (ghLogin) log(`The merge writer pushes with the operator's gh login (--push-auth gh); no deploy key is registered`);

  const release: InstallSummary['release'] = { mode: session.delivery.policy.mode };

  const status = await authenticatedStatus(session, url);
  await recordOwner(session, url, plan);
  const profiles = observeOnly ? observedProfiles() : await registerProfiles(session, url);
  record = installRecordSchema.parse({
    ...record,
    deployment: { local: false, port: context.port, image: session.inputs.image ?? null },
    profiles: [
      ...(profiles.master.configured ? [{ name: 'master', principal: principalOfRole(session.principals, 'coordinator').id, kind: profiles.master.kind ?? 'unknown', role: 'master' as const }] : []),
      ...profiles.workers.map(worker => ({ name: worker.name, principal: worker.principal, kind: worker.kind, role: 'worker' as const })),
      ...profiles.reviewers.map(reviewer => ({ name: reviewer.name, principal: reviewer.name, kind: reviewer.runtime, role: 'reviewer' as const })),
    ],
    updatedAt: new Date(deps.now()).toISOString(),
  });
  await writeInstallRecord(session.directory, record, vault);
  const cliPath = deps.cliPath ?? fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));
  await recordInstallCliPath(session.directory, cliPath);
  await writeUserLauncher({ ...(deps.home ? { home: deps.home } : {}) });

  const summary: InstallSummary = {
    repository: session.inputs.repository, provider: context.provider, installId: session.installId, installDirectory: session.directory,
    url,
    principals: session.principals.map(principal => ({ id: principal.id, role: principal.role, fingerprint: fingerprint(session.tokens.get(principal.id)!), tokenFile: tokenFile(session.directory, principal.id) })),
    deployKey, mergeCredential: observeOnly ? null : token ? 'token' : ghLogin ? 'gh' : 'deploy-key',
    health, status, profiles, drift: plan.drift,
    nextSteps: observeOnly ? observeOnlySteps(session, url, plan) : nextSteps(session, url, profiles),
    release,
    ...(observeOnly ? { held: plan.actions.filter(action => action.state === 'held').map(action => ({ id: action.id, title: action.title, held: action.held! })) } : {}),
  };
  const serialized = JSON.stringify(summary);
  vault.assertClean(serialized, 'the installation summary');
  return vault.scrub(summary);
}


/** A shell word: plain when it needs no quoting, otherwise single-quoted. */
const shellWord = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The exact command that resumes this install: every input it was given, rerun with --apply, so the
 * rerun targets the same server and installation choices (GY-1413). `installRequestFromArgs`
 * parses it back to the same request; the record below makes a new input a compile error until it is
 * serialized here.
 */
export function resumeCommand(session: Pick<InstallSession, 'inputs'>) {
  const { inputs } = session;
  const value = (name: string, given: string | number | undefined | null) => given === undefined || given === null || given === '' ? [] : [`--${name}`, shellWord(String(given))];
  const values = (name: string, given: string[] | undefined) => (given ?? []).flatMap(item => value(name, item));
  const flag = (name: string, given: boolean | undefined) => given ? [`--${name}`] : [];
  const flags: Partial<Record<keyof InstallRequest, string[]>> = {
    provider: ['--provider', inputs.provider],
    repository: value('repo', inputs.repository),
    baseBranch: inputs.baseBranch !== 'main' ? value('base-branch', inputs.baseBranch) : [],
    domain: value('domain', inputs.domain), workers: value('workers', inputs.workers), port: value('port', inputs.port),
    producerProofs: values('producer-proof', inputs.producerProofs),
    reviewPolicy: value('review-policy', inputs.reviewPolicy),
    image: value('image', inputs.image), serverName: value('server-name', inputs.serverName),
    herdr: inputs.herdr === 'skip' ? ['--no-herdr'] : [],
    pushAuth: inputs.pushAuth ? ['--push-auth', 'gh'] : [],
  };
  return ['mainworks', 'install', ...Object.values(flags).flat(), ...flag('observe-only', inputs.observeOnly), '--apply'].join(' ');
}


/**
 * `mainworks principal add|remove` (GY-1879): deploy `roster`, the installation's recorded roster
 * with one entry upserted or removed, as the one variable it renders. The deployment is handed
 * GRAPHYARD_PRINCIPALS alone where its adapter merges (`applyVariables`: local); the Compose
 * bundle is rewritten with every other value as it stands. The record then
 * keeps the roster, a removed principal's credential leaves this machine, and the served control
 * plane's roster is read back, as the admin, until it shows the change. With `changed` false
 * nothing is written and the roster is only read back.
 */
export async function applyRosterChange(session: InstallSession, record: InstallRecord, roster: RosterPrincipal[], change: { id: string; changed: boolean; entry: RosterPrincipal | null }) {
  const { adapter, context, deps, vault } = session;
  if (!record.url) throw new Error(`The installation record under ${session.directory} names no server URL; rerun mainworks install --apply first`);
  // An unchanged add mints nothing: the deployment keeps the credential it holds, so a lost token file is refused, not replaced.
  const standing = change.changed ? roster.filter(principal => principal.id !== change.id) : roster;
  for (const [principal, token] of await ensureTokens(session.directory, standing, vault, false)) session.tokens.set(principal, token);
  if (change.entry && !change.changed && !session.tokens.has(change.id)) throw new Error(`No credential is saved for ${change.id} under ${session.directory}, though the deployment serves it unchanged; nothing was minted or written. To issue it a new credential, run mainworks principal remove ${change.id}, then add it again`);
  const missing = standing.filter(principal => !session.tokens.has(principal.id));
  if (missing.length) throw new Error(`No credential is saved for ${missing.map(principal => principal.id).join(', ')} under ${session.directory}; rerun mainworks install --apply before editing the roster`);
  if (change.entry && change.changed) for (const [principal, token] of await ensureTokens(session.directory, [change.entry], vault, true)) session.tokens.set(principal, token);
  session.principals = roster;
  const merges = typeof adapter.applyVariables === 'function';
  let deployment: { provider: Provider; service: string; variables: string[]; rewritten: boolean } | null = null;
  if (change.changed) {
    const principals = coreEnv(session).filter(value => value.name === 'GRAPHYARD_PRINCIPALS');
    // A Compose bundle keeps the port its server publishes; an older record does not name it.
    if (context.provider === 'compose') context.port = publishedPort(await readRemote(context.transport, `${context.workdir}/compose.yaml`)) ?? context.port;
    if (merges) await adapter.applyVariables!(context, principals);
    else { await adapter.setEnv(context, [...(await deployedBundle(session)).filter(value => value.name !== 'GRAPHYARD_PRINCIPALS'), ...principals]); await adapter.deploy(context); }
    deployment = { provider: context.provider, service: context.service, variables: ['GRAPHYARD_PRINCIPALS'], rewritten: !merges };
    await writeInstallRecord(session.directory, { ...record, principals: principalRecords(roster, session.tokens), updatedAt: new Date(deps.now()).toISOString() }, vault);
    if (!change.entry) await rm(tokenFile(session.directory, change.id), { force: true });
  }
  const admin = principalOfRole(roster, 'admin');
  const target = `${record.url.replace(/\/$/, '')}/api/principals`;
  const read = async (url: string) => {
    const response = await deps.fetch(url, { headers: { Authorization: `Bearer ${session.tokens.get(admin.id)}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    return response?.ok ? await response.json().catch(() => null) : null;
  };
  const proofs = change.entry?.proofs ?? [];
  let readback: { url: string; principal: { id: string; role: string; sessionKind: string | null; grants: string[] } | null; principals: number; proofAuthority?: string[] } | null = null;
  for (let attempt = 0; attempt < 40 && !readback; attempt++) {
    const served = (await read(target))?.principals;
    const listed = Array.isArray(served) ? served.find((principal: { id: string }) => principal.id === change.id) : undefined;
    // --proof counts as served once the roster entry the plane authorizes from lists every pattern (GY-2876: proof authority is the roster's).
    const servedProofs: string[] | undefined = proofs.length && listed ? listed.proofs ?? [] : undefined;
    if (Array.isArray(served) && (change.entry ? listed && servedAs(listed, change.entry) && (!proofs.length || proofs.every(pattern => servedProofs!.includes(pattern))) : !listed)) readback = { url: target, principal: listed ? { id: listed.id, role: listed.role, sessionKind: listed.sessionKind ?? null, grants: listed.grants ?? [] } : null, principals: served.length, ...(servedProofs ? { proofAuthority: servedProofs } : {}) };
    else await deps.wait(3000);
  }
  if (!readback) throw new Error(`${target} still ${change.entry ? `does not list ${change.id} as ${change.entry.role} with grants ${(change.entry.grants ?? []).join(', ') || 'none'}${change.entry.proofs?.length ? ` and proofs ${change.entry.proofs.join(', ')}` : ''}` : `lists ${change.id}`} after two minutes; the redeploy may still be in progress. Rerun the same command: it changes nothing and reads the roster back again`);
  return vault.scrub({ action: change.entry ? 'add' as const : 'remove' as const, repository: record.repository, installDirectory: session.directory, principal: change.entry ? { id: change.entry.id, role: change.entry.role, sessionKind: change.entry.sessionKind ?? null, grants: change.entry.grants ?? [], ...(change.entry.proofs?.length ? { proofs: change.entry.proofs } : {}) } : { id: change.id }, changed: change.changed, deployment, readback,
    ...(change.entry ? { tokenFile: tokenFile(session.directory, change.entry.id) } : {}) });
}

/** The served entry carries the requested role, session kind and grants: an entry still served from before the change does not count as read back. */
const servedAs = (listed: { role?: string; sessionKind?: string | null; grants?: string[] }, entry: RosterPrincipal) => listed.role === entry.role
  && (listed.sessionKind ?? null) === (entry.sessionKind ?? null) && [...(listed.grants ?? [])].sort().join(',') === [...(entry.grants ?? [])].sort().join(',');

/** The GitHub App and revert-approver variables a deployment from before GY-2010 may still carry. */
const LEGACY_APP_VARIABLE = /^(GITHUB_(APP_ID|INSTALLATION_ID|PRIVATE_KEY(_FILE)?|WEBHOOK_SECRET|CI_APP_IDS)|GRAPHYARD_REVERT_APPROVER_\w+)$/;
/**
 * The environment the Compose deployment runs now, read from its server.env, so a roster edit
 * rewrites the bundle with every other value as deployed (any operator setting included) and
 * without a pull-request-era App's variables.
 */
async function deployedBundle(session: InstallSession): Promise<EnvValue[]> {
  const { context } = session;
  const text = await readRemote(context.transport, `${context.workdir}/server.env`);
  if (text === null) throw new Error(`${context.workdir}/server.env could not be read; the roster is not edited blind. Rerun mainworks install --apply`);
  const values: EnvValue[] = [];
  for (const line of text.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0 || line.startsWith('#')) continue;
    const name = line.slice(0, index).trim(), value = line.slice(index + 1);
    // A pull-request-era App's variables are dropped, never carried into the rewrite (GY-2010).
    if (!LEGACY_APP_VARIABLE.test(name)) values.push({ name, value, secret: true });
  }
  return values;
}

function emptyRecord(session: InstallSession, url: string): InstallRecord {
  const at = new Date(session.deps.now()).toISOString();
  return installRecordSchema.parse({ version: 1, installId: session.installId, repository: session.inputs.repository, provider: session.context.provider, baseBranch: session.inputs.baseBranch, reviewPolicy: session.reviewPolicy, domain: session.context.domain, url, principals: [], github: null, reviewers: [], profiles: [], createdAt: at, updatedAt: at });
}


async function waitForHealth(session: InstallSession, url: string, attempts = 40) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await session.adapter.health(session.context, url)) return true;
    await session.deps.wait(3_000);
  }
  return false;
}

/**
 * GY-3850: the owner every commit is authored by, from the git config of the person running a first
 * install. An existing install keeps what it has: nothing is guessed on a re-run or an upgrade.
 */
async function ownerAction(session: InstallSession, existing: boolean): Promise<PlanAction> {
  const change = 'change it with mainworks config owner "NAME" EMAIL';
  if (existing) return { id: 'graphyard.owner', target: 'graphyard', state: 'satisfied', title: `Keep the owner commits are authored by; ${change}` };
  const read = async (key: string) => (await session.context.transport.exec('git', ['config', '--global', key], { allowFailure: true })).stdout.trim();
  const [name, email] = [await read('user.name'), await read('user.email')];
  if (!name || !email) return { id: 'graphyard.owner', target: 'graphyard', state: 'held', held: 'git config names no user.name and user.email', title: `Author commits as Mainworks until the owner is named: ${change}` };
  return { id: 'graphyard.owner', target: 'graphyard', state: 'create', title: `Author every commit as '${name} (Mainworks) <${email}>'; ${change}`,
    values: [{ name: 'owner name', value: name, secret: false }, { name: 'owner email', value: email, secret: false }] };
}
async function recordOwner(session: InstallSession, url: string, plan: InstallPlan) {
  const action = plan.actions.find(entry => entry.id === 'graphyard.owner');
  if (action?.state !== 'create') return;
  const [name, email] = ['owner name', 'owner email'].map(field => action.values?.find(value => value.name === field)?.value);
  const token = session.tokens.get(principalOfRole(session.principals, 'admin').id)!;
  const response = await session.deps.fetch(`${url}/api/owner`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, email }), signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Recording the owner failed (${response.status}); run mainworks config owner "${name}" ${email}`);
}

async function authenticatedStatus(session: InstallSession, url: string) {
  const admin = principalOfRole(session.principals, 'admin');
  const token = session.tokens.get(admin.id)!;
  const response = await session.deps.fetch(`${url}/api/status`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Authenticated /api/status failed (${response.status}); the server did not accept the generated admin credential`);
  const body = await response.json() as any;
  if (body?.actor?.role !== 'admin') throw new Error('The generated admin credential did not authenticate as an admin actor');
  if (String(body?.repository ?? '').toLowerCase() !== session.inputs.repository.toLowerCase()) throw new Error('The server is bound to a different repository than the one being installed');
  return { actor: String(body.actor.id), role: String(body.actor.role), repository: String(body.repository) };
}




async function registerProfiles(session: InstallSession, url: string): Promise<ProfileRegistration> {
  const { context, deps } = session;
  const runtimes = await (deps.detectRuntimes ?? detectRuntimes)(context.transport);
  const herdr = session.inputs.herdr === 'skip' ? { available: false, version: null, reason: '--no-herdr: Herdr was left untouched' } : await (deps.detectHerdr ?? detectHerdr)(context.transport);
  const workerIds = workerPrincipals(session.principals).map(principal => principal.id);
  const workers = workerProfiles(session.installId, workerIds, runtimes, principal => tokenFile(session.directory, principal));
  const master = masterRuntime(runtimes);
  const request: ProfileRequest = {
    root: session.root, url, cliPath: deps.cliPath ?? fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url)),
    hostId: deps.hostId ?? hostname(), installDirectory: session.directory,
    coordinatorToken: session.tokens.get(principalOfRole(session.principals, 'coordinator').id)!,
    workerTokens: workerIds.map(principal => ({ principal, token: session.tokens.get(principal)! })),
    runtimes, herdr, workers, reviewers: [], masterKind: master?.kind ?? null,
    ...(deps.runHerdr ? { runHerdr: deps.runHerdr } : {}),
    ...(session.inputs.pushAuth ? { pushAuth: session.inputs.pushAuth } : {}),
  };
  return deps.registerProfiles ? deps.registerProfiles(request) : (await import('./profiles.js')).registerLocalProfiles(request);
}

/** Observation-only registers no profile and touches no Herdr (GY-1846). */
function observedProfiles(): ProfileRegistration {
  return { repository: { connected: false, herdr: false, detail: `${OBSERVE_ONLY_HELD}: the repository is not connected and Herdr is left untouched` },
    master: { configured: false, kind: null, detail: `${OBSERVE_ONLY_HELD}: no master profile, supervisor unit or master loop is installed` }, workers: [], reviewers: [] };
}

/** This install's own command with --observe-only and the flags it implied dropped, as a --plan (GY-1846). */
export function fullPlanCommand(session: Pick<InstallSession, 'inputs'>) {
  const { observeOnly: _observeOnly, herdr: _herdr, ...inputs } = session.inputs;
  return resumeCommand({ inputs: inputs as InstallSession['inputs'] }).replace(/ --apply$/, ' --plan');
}

function observeOnlySteps(session: InstallSession, url: string, plan: InstallPlan) {
  const heldIds = plan.actions.filter(action => action.state === 'held').map(action => action.id);
  return [
    `Open ${url} and sign in with the credential in ${tokenFile(session.directory, principalOfRole(session.principals, 'admin').id)}.`,
    `Observation-only: the control plane is deployed and nothing ${session.inputs.repository} or its product owns was changed. Held for a later full install: ${heldIds.join(', ')}.`,
    `Rerun "${fullPlanCommand(session)}" (this install's inputs without --observe-only) to see what the full install would change before applying it.`,
  ];
}

function nextSteps(session: InstallSession, url: string, profiles: ProfileRegistration) {
  const steps = [
    `Open ${url} and sign in with the credential in ${tokenFile(session.directory, principalOfRole(session.principals, 'admin').id)}.`,
    'Create the first work item: write it like examples/work.json and run "mainworks master create FILE"; the supervised master loop dispatches, reviews and merges it.',
  ];
  steps.push(`The merge writer trial-merges each submitted head and pushes ${session.inputs.baseBranch} with ${session.inputs.pushAuth ? "the operator's gh login (--push-auth gh)" : 'the deploy key alone'}; no GitHub App, webhook, pull request or branch protection is involved, and reviews run as control-plane reviewer sessions (mainworks master environments --apply writes their profiles).`);
  if (!profiles.workers.length) steps.push('No authenticated agent runtime was found on this machine; sign in to a supported runtime and rerun --apply, or add a worker profile with "mainworks master worker add".');
  if (!session.principals.some(principal => principal.role === 'producer')) steps.push('No proof producer was created. Add one with --producer-proof NAME for each proof that CI may submit; a producer must never be given to an implementation worker.');
  steps.push('Never copy an admin, coordinator, or producer credential into a worker session.');
  return steps;
}
