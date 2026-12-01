import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { link, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectScanInput, detectDeploy, detectStack, discover, proposeDelivery } from '../onboarding.js';
import { parseRepositoryConfig } from '../model-boundary/documentation.js';
import { repositoryConfigFile } from '../model/documentation.js';
import { requiredPullRequestChecks, type DeliveryPolicy } from '../model/delivery-policy.js';
import { adapterFor, carriesCredential, databaseBoundFromHeadroom, databaseVolumeFreeBytes, publishedPort, readRemote, variableMarker, type AdapterContext, type AdapterObservation, type DatabaseBound, type ProviderAdapter } from './adapters.js';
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
  home?: string;
  sourceRoot?: string;
  cliPath?: string;
  hostId?: string;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  detectRuntimes?: (transport: Transport) => Promise<DetectedRuntime[]>;
  detectHerdr?: (transport: Transport) => Promise<HerdrState>;
  mergeToken?: string;
  ensureDeployKey?: (installDir: string, repository: string, gh: GitHubCli) => Promise<string>;
  registerProfiles?: (request: ProfileRequest) => Promise<ProfileRegistration>;
  runHerdr?: (args: string[]) => string;
  adapter?: ProviderAdapter;
  localSupervisor?: LocalSupervisor;
}

export interface ProfileRequest {
  root: string; url: string; cliPath: string; hostId: string; installDirectory: string;
  coordinatorToken: string; workerTokens: { principal: string; token: string }[];
  runtimes: DetectedRuntime[]; herdr: HerdrState;
  workers: WorkerProfileDraft[]; reviewers: ReviewerProfileDraft[]; masterKind: string | null;
  runHerdr?: (args: string[]) => string;
  pushAuth?: 'gh';
}

export interface HerdrChoice { herdr?: 'skip' }
export interface ObserveOnlyChoice { observeOnly?: boolean }
export type InstallRequest = InstallInputs & HerdrChoice;

const isoNow = (now: () => number) => new Date(now()).toISOString();
const defaultWait = (ms: number) => new Promise<void>(accept => setTimeout(accept, ms));
const defaultCliPath = () => fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));
const scrubClean = <T>(vault: Vault, value: T, label: string): T => { vault.assertClean(JSON.stringify(value), label); return vault.scrub(value); };
const isMaterialized = (tokens: Map<string, string>, principals: RosterPrincipal[], databasePassword: string) => tokens.size === principals.length && !!databasePassword;
const gitIn = (root: string, ...args: string[]) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const usesDeployKeySsh = (session: InstallSession) => session.delivery.merger === 'control-plane' && !session.inputs.observeOnly && !session.inputs.pushAuth;
const adminTokenFile = (session: InstallSession) => tokenFile(session.directory, principalOfRole(session.principals, 'admin').id);

/** Parses `install` CLI flags; paired with `resumeCommand` (GY-1413). */
export function installRequestFromArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    provider: { type: 'string' }, repo: { type: 'string' }, plan: { type: 'boolean' }, apply: { type: 'boolean' },
    domain: { type: 'string' }, workers: { type: 'string' }, image: { type: 'string' },
    'producer-proof': { type: 'string', multiple: true }, 'base-branch': { type: 'string' }, 'review-policy': { type: 'string' },
    'server-name': { type: 'string' }, 'source-root': { type: 'string' }, port: { type: 'string' }, local: { type: 'boolean' },
    'no-herdr': { type: 'boolean' }, 'observe-only': { type: 'boolean' }, 'merge-token-stdin': { type: 'boolean' },
    'push-auth': { type: 'string' },
    // GY-3232: retired by GY-3212 and ignored so pre-GY-3212 deploy watches can restart onto this release.
    'herdr-instance': { type: 'boolean' }, 'herdr-rebind': { type: 'boolean' },
  }, allowPositionals: false });
  if (!values.repo) throw new Error('Use --repo OWNER/NAME');
  const provider = values.provider;
  if (!provider || !providers.includes(provider as any)) throw new Error(`Use --provider ${providers.join('|')}`);
  if (values['observe-only']) {
    const changes = observeOnlyConflicts(values, provider);
    if (changes.length) throw new Error(`--observe-only changes nothing the repository owns, so it cannot be combined with ${changes.join(', ')}`);
  }
  if (values.plan && values.apply) throw new Error('Choose either --plan or --apply');
  const pushAuth = values['push-auth'];
  if (pushAuth !== undefined && pushAuth !== 'gh') throw new Error('Use --push-auth gh');
  if (pushAuth && values['merge-token-stdin']) throw new Error('Choose one merge-writer credential: --push-auth gh (the gh login) or --merge-token-stdin (a fine-grained token)');
  const reviewPolicy = values['review-policy'];
  if (reviewPolicy && reviewPolicy !== 'agent') throw new Error('Use --review-policy agent');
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

/** `install` flags that redeploy a recorded installation at `image` and optional `sourceRoot` (GY-1962, GY-2168). */
export function redeployArguments(record: InstallRecord, image: string, sourceRoot: string | null = null) {
  const installer = record.principals.filter(principal => principal.source !== 'principal');
  const workers = installer.filter(principal => principal.role === 'worker' && principal.id.startsWith(`${record.installId}-worker-`)).length;
  const proofs = installer.find(principal => principal.role === 'producer' && principal.id === `${record.installId}-ci`)?.proofs ?? [];
  const mode = !workers && !record.herdrInstance ? ['--observe-only'] : ['--workers', String(workers), ...proofs.flatMap(proof => ['--producer-proof', proof])];
  return ['--repo', record.repository, '--provider', record.provider,
    '--base-branch', record.baseBranch, ...(record.service ? ['--server-name', record.service] : []), ...(record.domain ? ['--domain', record.domain] : []),
    ...(record.deployment?.port ? ['--port', String(record.deployment.port)] : []), '--review-policy', 'agent', ...mode, '--image', image,
    ...(record.pushAuth ? ['--push-auth', 'gh'] : []), ...(sourceRoot ? ['--source-root', sourceRoot] : []), '--apply'];
}

function observeOnlyConflicts(values: Record<string, string | boolean | string[] | undefined>, provider: string) {
  const given = (name: string) => Array.isArray(values[name]) ? (values[name] as string[]).length > 0 : !!values[name];
  return [...['workers', 'producer-proof'].filter(given).map(name => `--${name}`),
    ...(provider === 'local' ? ['--provider local'] : [])];
}

export const OBSERVE_ONLY_HELD = 'held by observation-only (--observe-only)';
const held = (action: Omit<PlanAction, 'state' | 'held'>, reason: string): PlanAction => ({ ...action, state: 'held', held: `${OBSERVE_ONLY_HELD}: ${reason}` });

export interface InstallSession {
  root: string; inputs: Required<Pick<InstallInputs, 'repository' | 'provider' | 'baseBranch'>> & InstallRequest & ObserveOnlyChoice;
  installId: string; directory: string; adapter: ProviderAdapter; context: AdapterContext;
  principals: RosterPrincipal[]; tokens: Map<string, string>; vault: Vault;
  record: InstallRecord | null;
  mode: 'plan' | 'apply';
  materialized: boolean;
  deps: Required<Pick<InstallDependencies, 'fetch' | 'now' | 'wait' | 'log'>> & InstallDependencies;
  reviewPolicy: 'agent';
  generatedFiles: { assignment: GeneratedFilesAssignment | null; error: string | null };
  repositoryPolicy?: { assignment: ReturnType<typeof repositoryPolicyAssignment> | null; error: string | null };
  delivery: { policy: DeliveryPolicy; committed: boolean; merger?: InstallRecord['merger'] };
  /** GY-4491: the database bound measured from the database volume's free space once per session, so the plan and the apply write the same one; null when the volume could not be read. */
  databaseBound: DatabaseBound | null;
}

/** Merger an install proposes delivery under (GY-1833, GY-1901): control-plane for new installs, existing record kept, null for observe-only. */
export const installMerger = (record: InstallRecord | null, observeOnly: boolean): InstallRecord['merger'] => observeOnly ? null : record ? record.merger : 'control-plane';

/** Committed delivery policy, or what `init --scan` proposes for this checkout under `merger` (GY-1901). */
export async function repositoryDelivery(root: string, merger: string | null = null): Promise<{ policy: DeliveryPolicy; committed: boolean }> {
  let text: string | null = null;
  try { text = await readFile(resolve(root, repositoryConfigFile), 'utf8'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  let committed: DeliveryPolicy | undefined;
  try { committed = text === null ? undefined : parseRepositoryConfig(text).delivery; }
  catch (error: any) { throw new Error(Array.isArray(error?.issues) ? error.issues.map((issue: any) => `${issue.path.join('.')}: ${issue.message}`).join('; ') : error.message); }
  const input = await collectScanInput(root);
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

/** Base branch without `--base-branch`: `master` when `origin/master` exists without `origin/main`, else null (`main`). */
export function detectedBaseBranch(remoteBranches: string): 'master' | null {
  const names = new Set(remoteBranches.split('\n').flatMap(line => line.trim().split(/\s+->\s+/)).map(name => name.trim()).filter(Boolean));
  return !names.has('origin/main') && names.has('origin/master') ? 'master' : null;
}

/** Checkout mount(s) for a compose server's `/repo` (GY-1675, GY-2054): resolves linked worktrees to their main checkout. */
export function composeCheckoutMounts(root: string): { repoCheckout: string | null; repoGitDir: string | null } {
  const dotGit = resolve(root, '.git');
  if (!existsSync(dotGit)) return { repoCheckout: null, repoGitDir: null };
  if (statSync(dotGit).isDirectory()) return { repoCheckout: root, repoGitDir: null };
  let common: string;
  try { common = resolve(execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); }
  catch (error: any) { throw new Error(`${root} is a linked worktree whose main repository could not be read (${error?.message ?? 'git rev-parse failed'}); run the compose install from a checkout whose Git directory is reachable`); }
  const main = resolve(common, '..');
  if (resolve(main, '.git') === common && existsSync(common) && statSync(common).isDirectory()) return { repoCheckout: main, repoGitDir: null };
  return { repoCheckout: root, repoGitDir: common };
}

export async function prepareInstall(cwd: string, rawInputs: InstallRequest & ObserveOnlyChoice, dependencies: InstallDependencies = {}, mode: 'plan' | 'apply' = 'apply'): Promise<InstallSession> {
  const provider = rawInputs.provider;
  if (!provider) throw new Error('Use --provider compose|local');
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
  assertOutsideRepository(directory, root);
  const record = await readInstallRecord(directory);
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
  const merger = installMerger(record, !!rawInputs.observeOnly);
  const delivery = await repositoryDelivery(root, merger).catch((error: any) => { throw new Error(`${repositoryConfigFile}'s delivery policy cannot be installed: ${error.message}. Correct it, then rerun`); });
  let detectedBase = rawInputs.baseBranch ?? record?.baseBranch;
  if (!detectedBase && existsSync(resolve(root, '.git'))) detectedBase = detectedBaseBranch(gitIn(root, 'branch', '-r')) ?? undefined;
  const pushAuth = rawInputs.pushAuth ?? (rawInputs.mergeToken ? undefined : record?.pushAuth);
  const inputs = { ...rawInputs, provider, baseBranch: detectedBase ?? 'main', ...(pushAuth ? { pushAuth } : {}) };
  const { repoCheckout, repoGitDir } = provider === 'compose' ? composeCheckoutMounts(root) : { repoCheckout: null, repoGitDir: null };
  const transport = dependencies.transport ?? localTransport();
  const wait = dependencies.wait ?? defaultWait;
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
    wait, transport, fetch: dependencies.fetch ?? fetch, vault,
    log: line => (dependencies.log ?? (() => {}))(vault.scrub(line)),
  };
  return {
    root, inputs, installId, directory, adapter: dependencies.adapter ?? adapterFor(provider), context, principals, tokens, vault, record,
    mode, materialized: isMaterialized(tokens, principals, context.databasePassword), generatedFiles, repositoryPolicy,
    delivery: { ...delivery, merger }, reviewPolicy,
    databaseBound: databaseBoundFromHeadroom(await databaseVolumeFreeBytes(context)),
    deps: { fetch: dependencies.fetch ?? fetch, now: dependencies.now ?? Date.now, wait, log: dependencies.log ?? (() => {}), ...dependencies },
  };
}

/** Creates the install directory, principal tokens, and database password after preflight passes. Idempotent. */
export async function materializeInstall(session: InstallSession): Promise<InstallSession> {
  if (session.mode !== 'apply') throw new Error('Apply requires a session prepared in apply mode; --plan sessions create nothing');
  if (session.materialized) return session;
  await prepareInstallDirectory(session.directory, session.root);
  for (const [principal, token] of await ensureTokens(session.directory, session.principals, session.vault, true)) session.tokens.set(principal, token);
  session.context.databasePassword = session.vault.add(await stableDatabasePassword(session.directory, true, session.context.local?.paths.passwordFile));
  session.materialized = isMaterialized(session.tokens, session.principals, session.context.databasePassword);
  if (!session.materialized) throw new Error(`Could not generate one credential per principal under ${session.directory}`);
  return session;
}

/** Generated once and reused so re-apply never rotates a running database's password. */
async function stableDatabasePassword(directory: string, create: boolean, file = `${directory}/database.password`) {
  try { const value = (await readFile(file, 'utf8')).trim(); if (value.length >= 32) return value; }
  catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  if (!create) return '';
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const password = randomBytes(24).toString('base64url');
  await writeFile(file, `${password}\n`, { mode: 0o600 });
  return password;
}

// ---------------------------------------------------------------------------
// Variables & env writes
// ---------------------------------------------------------------------------

export function coreEnv(session: InstallSession): EnvValue[] {
  const { context, inputs } = session;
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
    ...delegationLimitVariables.map(name => ({ name, value: capacity.variables[name], secret: false })),
    ...(session.generatedFiles.assignment ? [{ name: session.generatedFiles.assignment.variable, value: session.generatedFiles.assignment.value, secret: false }] : []),
    ...(session.repositoryPolicy?.assignment ? [{ name: session.repositoryPolicy.assignment.variable, value: session.repositoryPolicy.assignment.value, secret: false }] : []),
    { name: projectDeliveryVariable, value: projectDeliveryAssignment(session.delivery.policy).value, secret: false },
    // GY-4491: the database bound from the volume's headroom, and the line lead status shows for how it was chosen.
    ...(session.databaseBound ? [
      { name: 'GRAPHYARD_DATABASE_MAX_BYTES', value: String(session.databaseBound.bytes), secret: false },
      { name: 'GRAPHYARD_DATABASE_MAX_BYTES_REASON', value: session.databaseBound.reason, secret: false },
    ] : []),
    ...(context.repoCheckout ? [{ name: 'GRAPHYARD_REPOSITORY_ROOT', value: '/repo', secret: false }] : []),
  ];
}

const LEGACY_APP_VARIABLE = /^(GITHUB_(APP_ID|INSTALLATION_ID|PRIVATE_KEY(_FILE)?|WEBHOOK_SECRET|CI_APP_IDS)|GRAPHYARD_REVERT_APPROVER_\w+)$/;

/** Reads the running Compose `server.env` so a partial env update keeps every other deployed value (dropping pre-GY-2010 App variables). */
async function deployedBundle(session: InstallSession): Promise<EnvValue[]> {
  const { context } = session;
  const text = await readRemote(context.transport, `${context.workdir}/server.env`);
  if (text === null) throw new Error(`${context.workdir}/server.env could not be read; the roster is not edited blind. Rerun mainworks install --apply`);
  const values: EnvValue[] = [];
  for (const line of text.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0 || line.startsWith('#')) continue;
    const name = line.slice(0, index).trim(), value = line.slice(index + 1);
    if (!LEGACY_APP_VARIABLE.test(name)) values.push({ name, value, secret: true });
  }
  return values;
}

/** Shared env-write path for full deploys (`replace`) and partial updates (`merge`, e.g. roster edits). */
async function writeDeploymentEnv(session: InstallSession, values: EnvValue[], mode: 'replace' | 'merge'): Promise<{ rewritten: boolean }> {
  const { adapter, context } = session;
  if (mode === 'replace') {
    await adapter.setEnv(context, values);
    await adapter.deploy(context);
    return { rewritten: true };
  }
  if (context.provider === 'compose') context.port = publishedPort(await readRemote(context.transport, `${context.workdir}/compose.yaml`)) ?? context.port;
  if (typeof adapter.applyVariables === 'function') {
    await adapter.applyVariables(context, values);
    return { rewritten: false };
  }
  const names = new Set(values.map(value => value.name));
  await adapter.setEnv(context, [...(await deployedBundle(session)).filter(value => !names.has(value.name)), ...values]);
  await adapter.deploy(context);
  return { rewritten: true };
}

// ---------------------------------------------------------------------------
// Self-provisioning an existing installation (GY-1416)
// ---------------------------------------------------------------------------

export interface DerivedVariable extends EnvValue { source: string }
export interface SelfProvisionAudit { at: string; variable: string; secret: boolean; fingerprint: string; source: string; provider: Provider; service: string }
export interface SelfProvisionReport {
  provider: Provider; service: string; mode: 'plan' | 'apply';
  observed: boolean; canApply: boolean;
  missing: (PlanValue & { source: string })[];
  set: string[]; redeployed: string[]; pendingRedeploy: string[];
  audit: SelfProvisionAudit[]; next: string | null;
}
export interface PendingSetup { redeploy: string[]; audit: SelfProvisionAudit[] }
export interface PendingRedeploy { read(): Promise<PendingSetup>; write(staged: PendingSetup): Promise<void> }
export const derivedFrom = (values: EnvValue[], source: string): DerivedVariable[] => values.map(value => ({ ...value, source }));

export async function derivedVariables(session: InstallSession): Promise<DerivedVariable[]> {
  return session.materialized ? derivedFrom(coreEnv(session), `the install plan's credentials under ${session.directory}`) : [];
}

const presentOn = (variables: Record<string, string>, name: string) => variables[name] !== undefined || variables[`${name}_FILE`] !== undefined;

export async function selfProvision(target: { adapter: ProviderAdapter; context: AdapterContext }, derived: DerivedVariable[],
  options: { apply: boolean; audit?: (entry: SelfProvisionAudit) => Promise<void>; now?: () => number; pending?: PendingRedeploy }): Promise<SelfProvisionReport> {
  const { adapter, context } = target, vault = context.vault;
  for (const value of derived) if (value.secret) vault.add(value.value);
  const observation = await adapter.observe(context);
  const observed = observation.app && observation.variablesObserved === true;
  const canApply = typeof adapter.applyVariables === 'function';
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
    const at = isoNow(options.now ?? Date.now);
    const entries = missing.map((value): SelfProvisionAudit => ({ at, variable: value.name, secret: value.secret, fingerprint: fingerprint(value.value), source: value.source, provider: context.provider, service: context.service }));
    const audits = [...staged.audit, ...entries], redeploy = [...new Set([...pending, ...missing.map(value => value.name)])];
    if (redeploy.length) {
      await options.pending?.write({ redeploy, audit: audits });
      await adapter.applyVariables!(context, missing.map(({ name, value, secret }) => ({ name, value, secret })));
      await options.pending?.write({ redeploy: [], audit: audits });
    }
    report.redeployed = pending; report.pendingRedeploy = [];
    for (const [index, entry] of audits.entries()) {
      await options.audit?.(entry);
      await options.pending?.write({ redeploy: [], audit: audits.slice(index + 1) });
      report.audit.push(entry);
    }
    report.set = missing.map(value => value.name);
  }
  return scrubClean(vault, report, 'the setup report');
}

const PENDING = 'generated on apply';
const planValue = (value: EnvValue, materialized: boolean): PlanValue => value.secret
  ? { name: value.name, value: REDACTED, secret: true, ...(materialized ? { fingerprint: fingerprint(value.value) } : { note: PENDING }) }
  : { name: value.name, value: value.value, secret: false };

function variableDrift(session: InstallSession, action: string, values: EnvValue[], observed: Record<string, string>): PlanDrift[] {
  if (!Object.keys(observed).length) return [];
  return values.flatMap(value => {
    if (value.secret && !session.materialized) return [];
    const expected = variableMarker(value.name, value.value), current = observed[value.name];
    if (current === undefined) return [{ action, field: value.name, expected, observed: 'absent' }];
    return current === expected ? [] : [{ action, field: value.name, expected, observed: current }];
  });
}

// ---------------------------------------------------------------------------
// Preflight & Plan
// ---------------------------------------------------------------------------

export const GITHUB_CLI_SCOPES = ['repo'] as const;

/** Validates the `gh` login and (under `--push-auth gh`, GY-3269) that `gh auth token` works in `pushEnvironment`. */
export function githubCliPreflight(provider: Provider, status: { code: number; stdout: string; stderr?: string }, repository: string, pushAuth?: 'gh', token?: { code: number } | null): PreflightItem {
  const needed = [...GITHUB_CLI_SCOPES];
  if (status.code !== 0) return { name: 'GitHub CLI', ok: false, detail: 'gh is missing or not authenticated', fix: `Install GitHub CLI and run: gh auth login --scopes ${needed.join(',')} (the account must administer ${repository})` };
  const listed = /Token scopes:\s*(.*)/.exec(`${status.stdout}\n${status.stderr ?? ''}`)?.[1];
  const heldScopes = listed === undefined ? null : [...listed.matchAll(/[\w:-]+/g)].map(match => match[0]);
  const lacking = heldScopes ? needed.filter(scope => !heldScopes.includes(scope)) : [];
  if (lacking.length) return { name: 'GitHub CLI', ok: false, detail: `the gh login lacks scope ${lacking.join(', ')} (${provider} needs ${needed.join(', ')})`, fix: `Run: gh auth refresh --scopes ${needed.join(',')}` };
  if (pushAuth && token && token.code !== 0) return { name: 'GitHub CLI', ok: false, detail: 'the gh login answers here, but gh auth token fails in the push child\'s environment: a login kept in the system keyring reaches it only over the session bus, and an ambient GH_TOKEN is not inherited', fix: 'Run the install from a session whose keyring is unlocked (a desktop login), or pipe a fine-grained token instead: --merge-token-stdin' };
  return { name: 'GitHub CLI', ok: true, detail: pushAuth
    ? `the merge writer fetches and pushes ${repository} over https with this gh login, whose token reaches git only at the moment of each push`
    : `authenticated for the deploy key and the release wiring with ${heldScopes ? `scopes ${needed.join(', ')}` : 'unlisted scopes'}` };
}

export const httpsOrigin = (repository: string) => `https://github.com/${repository}.git`;
const sshRepositoryOf = (url: string) => /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)(.+?)(?:\.git)?$/.exec(url)?.[1];

export function samlRefusal(output: string): string | null {
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (/\b(?:SAML|SSO|single sign-?on)\b/i.test(line)) return line.slice(0, 300);
  }
  return null;
}

/** GY-3269: probes whether an SSH fetch of `origin` is refused with SAML/SSO. */
export async function samlRefusedFetch(root: string, repository: string, transport: Pick<Transport, 'exec'>): Promise<string | null> {
  if (sshRepositoryOf(gitIn(root, 'remote', 'get-url', 'origin'))?.toLowerCase() !== repository.toLowerCase()) return null;
  const probe = await transport.exec('ssh', ['-o', 'BatchMode=yes', 'git@github.com', `git-upload-pack '${repository}.git'`], { allowFailure: true, timeout: 20_000 });
  return probe.code === 0 ? null : samlRefusal(`${probe.stdout}\n${probe.stderr}`);
}

/** GY-2940 / GY-3269: checks that `origin` pushes to `repository` over SSH and probes SAML SSO fetch refusal. */
export async function repositoryOriginPreflight(root: string, repository: string, transport: Pick<Transport, 'exec'>): Promise<PreflightItem> {
  const ssh = sshOrigin(repository);
  const origin = gitIn(root, 'remote', 'get-url', '--push', 'origin');
  if (sshRepositoryOf(origin)?.toLowerCase() === repository.toLowerCase()) {
    const saml = await samlRefusedFetch(root, repository, transport);
    if (saml) return { name: 'Repository', ok: true, detail: `origin's SSH fetch of ${repository} is refused with SAML SSO (${saml}); fetch over https and push over SSH instead`, fix: `git remote set-url origin ${httpsOrigin(repository)} && git remote set-url --push origin ${ssh} — install --apply sets both; or reinstall with --push-auth gh, which fetches and pushes over https with the gh login and no deploy key` };
    return { name: 'Repository', ok: true, detail: `origin pushes to ${origin}, which the merge writer's deploy key pushes over SSH` };
  }
  const flag = gitIn(root, 'config', '--get-all', 'remote.origin.pushurl') ? ' --push' : '';
  return { name: 'Repository', ok: false, detail: origin ? `origin pushes to ${origin}, and the merge writer pushes ${repository} with the SSH deploy key alone` : `the checkout names no origin, and the merge writer pushes ${repository} with the SSH deploy key alone`, fix: `git remote set-url${flag} origin ${ssh}` };
}

function deployKeyAction(session: InstallSession): PlanAction {
  const { inputs } = session;
  if (inputs.mergeToken) return inputs.observeOnly ? held({ id: 'github.merge-token', target: 'github', title: 'Store the merge writer\'s token' }, 'no token is stored, so the merge writer cannot push')
    : { id: 'github.merge-token', target: 'github', state: existsSync(resolve(session.directory, MERGE_TOKEN_FILE)) ? 'update' : 'create', title: `Store the merge writer's fine-grained token piped to stdin (${resolve(session.directory, MERGE_TOKEN_FILE)}, mode 0600; Contents read/write on ${inputs.repository} only); the merge writer fetches and pushes ${inputs.baseBranch} over https with it, and no deploy key, GitHub App, webhook or branch protection is set up` };
  if (inputs.pushAuth) return inputs.observeOnly ? held({ id: 'github.push-auth', target: 'github', title: `Push with the operator's gh login` }, 'no master loop is installed to push')
    : { id: 'github.push-auth', target: 'github', state: 'satisfied', title: `No deploy key: the merge writer fetches and pushes ${inputs.baseBranch} over https with the operator's gh login, whose token answers git's credential prompt at the moment of each push and is never written to disk or handed to any session` };
  const title = 'Generate the merge writer\'s deploy key';
  if (inputs.observeOnly) return held({ id: 'github.deploy-key', target: 'github', title: `${title} and register it on ${inputs.repository}` }, 'no deploy key is generated or registered, so the merge writer cannot push');
  const file = resolve(session.directory, DEPLOY_KEY_FILE);
  return { id: 'github.deploy-key', target: 'github', state: existsSync(file) ? 'update' : 'create', title: `${title} (${file}, mode 0600) when absent and register it read-write on ${inputs.repository} through the gh login unless already listed; the merge writer pushes ${inputs.baseBranch} with it, and no GitHub App, webhook or branch protection is set up` };
}

/** GY-3653: true for an existing install whose deploy key is already registered and on disk. */
function existingDeployKeyRegistered(session: Pick<InstallSession, 'record' | 'directory' | 'inputs'>): boolean {
  return !!session.record?.deployment && !session.inputs.observeOnly && !session.inputs.mergeToken && !session.inputs.pushAuth && existsSync(resolve(session.directory, DEPLOY_KEY_FILE));
}

/** Single preflight pass shared by `buildPlan` and `applyInstall`. */
async function collectPreflight(session: InstallSession): Promise<PreflightItem[]> {
  const { adapter, context } = session;
  const preflight = await adapter.preflight(context);
  const gh = githubCli(context.transport);
  if (!existingDeployKeyRegistered(session)) {
    preflight.push(githubCliPreflight(context.provider, await gh(['auth', 'status'], { allowFailure: true }), session.inputs.repository, session.inputs.pushAuth,
      session.inputs.pushAuth ? await gh(['auth', 'token'], { allowFailure: true, env: pushEnvironment({ pushAuth: 'gh' }) }) : null));
    if (!session.inputs.observeOnly && !session.inputs.mergeToken && !session.inputs.pushAuth) {
      const orgKeys = await orgDeployKeysPreflight(gh, session.inputs.repository);
      if (orgKeys) preflight.push(orgKeys);
    }
  }
  if (usesDeployKeySsh(session)) preflight.push(await repositoryOriginPreflight(session.root, session.inputs.repository, context.transport));
  if (!underTestRunner()) preflight.push(durableCheckoutPreflight(session.root));
  preflight.push(session.generatedFiles.error
    ? { name: 'Generated-file manifest', ok: false, detail: session.generatedFiles.error, fix: `Fix ${generatedManifestScript} so \`node ${generatedManifestScript} --manifest\` prints the generated files as JSON, then rerun` }
    : { name: 'Generated-file manifest', ok: true, detail: session.generatedFiles.assignment ? `declares ${session.generatedFiles.assignment.value}` : 'the repository declares no generated files' });
  if (session.repositoryPolicy?.error) preflight.push({ name: 'Repository policy', ok: false, detail: session.repositoryPolicy.error, fix: `Correct the risk, review and e2e sections of ${repositoryConfigFile}, then rerun` });
  return preflight;
}

export async function buildPlan(session: InstallSession): Promise<InstallPlan> {
  const { adapter, context, record } = session;
  const observeOnly = !!session.inputs.observeOnly;
  const preflight = await collectPreflight(session);
  const herdr = await observeHerdr(session);
  const observation = preflight.every(item => item.ok) ? await adapter.observe(context) : { installed: false, compute: false, database: false, app: false, url: null, variables: {}, detail: ['provider preflight is incomplete; the installation was not inspected'] } as AdapterObservation;

  const core = coreEnv(session);
  const drift: PlanDrift[] = [];
  const actions: PlanAction[] = [];
  const existing = !!record || observation.installed;

  actions.push({
    id: 'local.credentials', target: 'local', state: (observeOnly ? session.materialized || !!record : !!record) ? 'satisfied' : 'create',
    title: `Generate one credential per principal under ${session.directory} (mode 0600) and never write it to the repository`,
    values: session.principals.map(principal => {
      const token = session.tokens.get(principal.id);
      const undeclaredDeployed = record?.principals.some(deployed => deployed.id === principal.id && deployed.role === 'admin' && deployed.sessionKind !== 'human');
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
    id: 'local.launcher', target: 'local', state: userLauncherState(session.deps.home),
    title: `Install the stable mainworks launcher at ${launcher} so mainworks runs this install's current CLI from any terminal`,
    values: [{ name: 'launcher', value: launcher, secret: false }],
  });
  if (observeOnly) actions.push(
    held({ id: 'local.workers', target: 'local', title: 'Generate worker principals and their credentials' }, 'no worker principal is installed'),
    held({ id: 'local.profiles', target: 'local', title: 'Register master, reviewer, and worker profiles for authenticated agent runtimes on this machine' }, 'no profile, supervisor unit or master loop is installed or started'),
    held({ id: 'local.herdr', target: 'local', title: "Link and enable Herdr's mainworks plugin for this repository" }, 'Herdr is left untouched'));
  else {
    actions.push({ id: 'local.profiles', target: 'local', state: record?.profiles.length ? 'satisfied' : 'create', title: 'Register master, reviewer, and worker profiles for authenticated agent runtimes on this machine' });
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
  return scrubClean(session.vault, plan, 'the installation plan');
}

function deliverySummary(session: InstallSession): InstallPlan['delivery'] {
  const { policy, committed } = session.delivery;
  return { mode: policy.mode, committed, preMerge: requiredPullRequestChecks(policy),
    perCandidate: policy.mode === 'per-pr' ? [] : policy.mergeGate.perCandidate.map(entry => entry.check) };
}

async function observeHerdr(session: InstallSession) {
  const { deps, context } = session;
  const state = await (deps.detectHerdr ?? detectHerdr)(context.transport);
  if (!state.available || session.inputs.herdr === 'skip') return { state, binding: null };
  const run = deps.runHerdr ?? (async (args: string[]) => { const call = herdrViaEnv(args, null); const result = await context.transport.exec(call.command, call.args, { allowFailure: true, timeout: 30_000 }); return result.code === 0 ? result.stdout : ''; });
  return { state, binding: await herdrPluginBinding(run, undefined, session.installId) };
}

function herdrAction(session: InstallSession, herdr: Awaited<ReturnType<typeof observeHerdr>> | null): PlanAction {
  const steps = 'herdr plugin link, write the plugin config.json installs entry, herdr plugin enable';
  if (session.inputs.herdr === 'skip') return { id: 'local.herdr', target: 'local', state: 'satisfied', title: 'Leave Herdr untouched (--no-herdr): the mainworks plugin is neither linked nor reconfigured' };
  if (!herdr?.state.available) return { id: 'local.herdr', target: 'local', state: 'satisfied', title: 'Herdr is not installed on this machine; nothing to link, and workers start from the CLI' };
  if (herdr.binding) return { id: 'local.herdr', target: 'local', state: 'satisfied', title: `Herdr's mainworks plugin is already bound to ${herdr.binding.bound}; it keeps that server` };
  return { id: 'local.herdr', target: 'local', state: 'create', title: `Link and enable Herdr's mainworks plugin for this repository (${steps})` };
}

// ---------------------------------------------------------------------------
// Apply & Lock
// ---------------------------------------------------------------------------

export interface InstallSummary {
  repository: string; provider: Provider; installId: string; installDirectory: string;
  url: string;
  principals: { id: string; role: string; fingerprint: string; tokenFile: string }[];
  deployKey: string | null;
  mergeCredential: 'deploy-key' | 'token' | 'gh' | null;
  health: boolean; status: { actor: string; role: string; repository: string };
  profiles: ProfileRegistration; drift: PlanDrift[]; nextSteps: string[];
  release: { mode: 'local' | 'release-candidate' | 'per-pr' };
  held?: { id: string; title: string; held: string }[];
}

async function refuseMovedRoster(session: InstallSession) {
  const roster = (record: InstallRecord | null) => JSON.stringify(record?.principals ?? []);
  const current = await readInstallRecord(session.directory).catch(() => null);
  if (roster(current) !== roster(session.record ?? null)) throw new Error(`The principal roster in ${session.directory}/install.json changed after this apply was planned (a mainworks principal add or remove ran); this apply wrote nothing. Run install --apply again to reconcile with it`);
}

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

function refuseUnready(session: InstallSession, plan: InstallPlan) {
  if (session.mode !== 'apply') throw new Error('Apply requires a session prepared in apply mode; --plan sessions create nothing');
  const blocked = plan.preflight.filter(item => !item.ok);
  if (blocked.length) throw new Error(`Preflight is incomplete; the installer changed nothing.\n${blocked.map(item => `- ${item.name}: ${item.detail}${item.fix ? `\n  ${item.fix.startsWith('HUMAN:') ? '' : 'Run: '}${item.fix}` : ''}`).join('\n')}`);
}

export const applyLockFile = (directory: string) => resolve(directory, 'apply.lock');
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };

export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (ticks) return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`;
  } catch {}
  if (process.platform === 'linux') return null;
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim() || null; } catch { return null; }
}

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

export type ApplyLockPauses = { readStale?: () => Promise<void>; tookToken?: () => Promise<void> };

/** Takes the exclusive `apply.lock` (GY-1876) with atomic `link()` and token-guarded stale-lock reclaim. */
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

  if (usesDeployKeySsh(session) && await samlRefusedFetch(session.root, session.inputs.repository, context.transport)) {
    await context.transport.exec('git', ['-C', session.root, 'remote', 'set-url', 'origin', httpsOrigin(session.inputs.repository)]);
    await context.transport.exec('git', ['-C', session.root, 'remote', 'set-url', '--push', 'origin', sshOrigin(session.inputs.repository)]);
    log(`origin now fetches ${httpsOrigin(session.inputs.repository)} and pushes ${sshOrigin(session.inputs.repository)}: SAML SSO refused the SSH fetch`);
  }

  const observation = await adapter.observe(context);
  log(`Provisioning ${context.provider} for ${session.inputs.repository}`);
  await adapter.provision(context, observation);
  log(`Writing environment and starting ${context.provider} for ${session.inputs.repository}`);
  await writeDeploymentEnv(session, coreEnv(session), 'replace');
  const url = await adapter.url(context);
  log(`Service URL: ${url}`);
  log(`Waiting for health at ${url}`);
  const health = await waitForHealth(session, url);
  if (!health) throw new Error(`The service at ${url} did not become healthy. Inspect the ${context.provider} provider logs.`);

  let record = session.record ?? emptyRecord(session, url);
  record = { ...record, url, domain: context.domain, service: context.service, provider: context.provider, baseBranch: session.inputs.baseBranch, reviewPolicy: session.reviewPolicy, merger: session.delivery.merger ?? record.merger, pushAuth: session.inputs.pushAuth, principals: principalRecords(session.principals, session.tokens), updatedAt: isoNow(deps.now) };
  await writeInstallRecord(session.directory, record, vault);

  const gh = githubCli(context.transport);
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
    updatedAt: isoNow(deps.now),
  });
  await writeInstallRecord(session.directory, record, vault);
  await recordInstallCliPath(session.directory, deps.cliPath ?? defaultCliPath());
  await writeUserLauncher({ ...(deps.home ? { home: deps.home } : {}) });

  const summary: InstallSummary = {
    repository: session.inputs.repository, provider: context.provider, installId: session.installId, installDirectory: session.directory, url,
    principals: session.principals.map(principal => ({ id: principal.id, role: principal.role, fingerprint: fingerprint(session.tokens.get(principal.id)!), tokenFile: tokenFile(session.directory, principal.id) })),
    deployKey, mergeCredential: observeOnly ? null : token ? 'token' : ghLogin ? 'gh' : 'deploy-key',
    health, status, profiles, drift: plan.drift,
    nextSteps: observeOnly ? observeOnlySteps(session, url, plan) : nextSteps(session, url, profiles),
    release: { mode: session.delivery.policy.mode },
    ...(observeOnly ? { held: plan.actions.filter(action => action.state === 'held').map(action => ({ id: action.id, title: action.title, held: action.held! })) } : {}),
  };
  return scrubClean(vault, summary, 'the installation summary');
}

const shellWord = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

/** Exact `mainworks install ... --apply` command that resumes this install (GY-1413). */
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

/** `mainworks principal add|remove` (GY-1879): updates GRAPHYARD_PRINCIPALS and reads back the served roster as admin. */
export async function applyRosterChange(session: InstallSession, record: InstallRecord, roster: RosterPrincipal[], change: { id: string; changed: boolean; entry: RosterPrincipal | null }) {
  const { context, deps, vault } = session;
  if (!record.url) throw new Error(`The installation record under ${session.directory} names no server URL; rerun mainworks install --apply first`);
  const standing = change.changed ? roster.filter(principal => principal.id !== change.id) : roster;
  for (const [principal, token] of await ensureTokens(session.directory, standing, vault, false)) session.tokens.set(principal, token);
  if (change.entry && !change.changed && !session.tokens.has(change.id)) throw new Error(`No credential is saved for ${change.id} under ${session.directory}, though the deployment serves it unchanged; nothing was minted or written. To issue it a new credential, run mainworks principal remove ${change.id}, then add it again`);
  const missing = standing.filter(principal => !session.tokens.has(principal.id));
  if (missing.length) throw new Error(`No credential is saved for ${missing.map(principal => principal.id).join(', ')} under ${session.directory}; rerun mainworks install --apply before editing the roster`);
  if (change.entry && change.changed) for (const [principal, token] of await ensureTokens(session.directory, [change.entry], vault, true)) session.tokens.set(principal, token);
  session.principals = roster;
  let deployment: { provider: Provider; service: string; variables: string[]; rewritten: boolean } | null = null;
  if (change.changed) {
    const principals = coreEnv(session).filter(value => value.name === 'GRAPHYARD_PRINCIPALS');
    const { rewritten } = await writeDeploymentEnv(session, principals, 'merge');
    deployment = { provider: context.provider, service: context.service, variables: ['GRAPHYARD_PRINCIPALS'], rewritten };
    await writeInstallRecord(session.directory, { ...record, principals: principalRecords(roster, session.tokens), updatedAt: isoNow(deps.now) }, vault);
    if (!change.entry) await rm(tokenFile(session.directory, change.id), { force: true });
  }
  const target = `${record.url.replace(/\/$/, '')}/api/principals`;
  const proofs = change.entry?.proofs ?? [];
  const readback = await pollUntil(40, deps.wait, async () => {
    const response = await adminRequest(session, record.url!, '/api/principals', { timeoutMs: 15_000 }).catch(() => null);
    const served = response?.ok ? (await response.json().catch(() => null))?.principals : null;
    if (!Array.isArray(served)) return null;
    const listed = served.find((principal: { id: string }) => principal.id === change.id);
    const servedProofs: string[] | undefined = proofs.length && listed ? listed.proofs ?? [] : undefined;
    if (change.entry ? listed && servedAs(listed, change.entry) && (!proofs.length || proofs.every(pattern => servedProofs!.includes(pattern))) : !listed) {
      return { url: target, principal: listed ? { id: listed.id, role: listed.role, sessionKind: listed.sessionKind ?? null, grants: listed.grants ?? [] } : null, principals: served.length, ...(servedProofs ? { proofAuthority: servedProofs } : {}) };
    }
    return null;
  });
  if (!readback) throw new Error(`${target} still ${change.entry ? `does not list ${change.id} as ${change.entry.role} with grants ${(change.entry.grants ?? []).join(', ') || 'none'}${change.entry.proofs?.length ? ` and proofs ${change.entry.proofs.join(', ')}` : ''}` : `lists ${change.id}`} after two minutes; the redeploy may still be in progress. Rerun the same command: it changes nothing and reads the roster back again`);
  return vault.scrub({ action: change.entry ? 'add' as const : 'remove' as const, repository: record.repository, installDirectory: session.directory, principal: change.entry ? { id: change.entry.id, role: change.entry.role, sessionKind: change.entry.sessionKind ?? null, grants: change.entry.grants ?? [], ...(change.entry.proofs?.length ? { proofs: change.entry.proofs } : {}) } : { id: change.id }, changed: change.changed, deployment, readback,
    ...(change.entry ? { tokenFile: tokenFile(session.directory, change.entry.id) } : {}) });
}

const servedAs = (listed: { role?: string; sessionKind?: string | null; grants?: string[] }, entry: RosterPrincipal) => listed.role === entry.role
  && (listed.sessionKind ?? null) === (entry.sessionKind ?? null) && [...(listed.grants ?? [])].sort().join(',') === [...(entry.grants ?? [])].sort().join(',');

function emptyRecord(session: InstallSession, url: string): InstallRecord {
  const at = isoNow(session.deps.now);
  return installRecordSchema.parse({ version: 1, installId: session.installId, repository: session.inputs.repository, provider: session.context.provider, baseBranch: session.inputs.baseBranch, reviewPolicy: session.reviewPolicy, domain: session.context.domain, url, principals: [], github: null, reviewers: [], profiles: [], createdAt: at, updatedAt: at });
}

// ---------------------------------------------------------------------------
// Authenticated control-plane readback & polling
// ---------------------------------------------------------------------------

async function adminRequest(session: InstallSession, baseUrl: string, path: string, options: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {}) {
  const token = session.tokens.get(principalOfRole(session.principals, 'admin').id)!;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  return session.deps.fetch(`${baseUrl.replace(/\/$/, '')}${path}`, {
    ...(options.method ? { method: options.method } : {}),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });
}

async function pollUntil<T>(attempts: number, wait: (ms: number) => Promise<void>, check: () => Promise<T | null>): Promise<T | null> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await check();
    if (result !== null) return result;
    await wait(3_000);
  }
  return null;
}

async function waitForHealth(session: InstallSession, url: string, attempts = 40) {
  return (await pollUntil(attempts, session.deps.wait, async () => (await session.adapter.health(session.context, url)) ? true : null)) === true;
}

/** GY-3850: records the git config owner on a first install; existing installs keep theirs. */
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
  const response = await adminRequest(session, url, '/api/owner', { method: 'POST', body: { name, email } });
  if (!response.ok) throw new Error(`Recording the owner failed (${response.status}); run mainworks config owner "${name}" ${email}`);
}

async function authenticatedStatus(session: InstallSession, url: string) {
  const response = await adminRequest(session, url, '/api/status');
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
    root: session.root, url, cliPath: deps.cliPath ?? defaultCliPath(),
    hostId: deps.hostId ?? hostname(), installDirectory: session.directory,
    coordinatorToken: session.tokens.get(principalOfRole(session.principals, 'coordinator').id)!,
    workerTokens: workerIds.map(principal => ({ principal, token: session.tokens.get(principal)! })),
    runtimes, herdr, workers, reviewers: [], masterKind: master?.kind ?? null,
    ...(deps.runHerdr ? { runHerdr: deps.runHerdr } : {}),
    ...(session.inputs.pushAuth ? { pushAuth: session.inputs.pushAuth } : {}),
  };
  return deps.registerProfiles ? deps.registerProfiles(request) : (await import('./profiles.js')).registerLocalProfiles(request);
}

function observedProfiles(): ProfileRegistration {
  return { repository: { connected: false, herdr: false, detail: `${OBSERVE_ONLY_HELD}: the repository is not connected and Herdr is left untouched` },
    master: { configured: false, kind: null, detail: `${OBSERVE_ONLY_HELD}: no master profile, supervisor unit or master loop is installed` }, workers: [], reviewers: [] };
}

export function fullPlanCommand(session: Pick<InstallSession, 'inputs'>) {
  const { observeOnly: _observeOnly, herdr: _herdr, ...inputs } = session.inputs;
  return resumeCommand({ inputs: inputs as InstallSession['inputs'] }).replace(/ --apply$/, ' --plan');
}

function observeOnlySteps(session: InstallSession, url: string, plan: InstallPlan) {
  const heldIds = plan.actions.filter(action => action.state === 'held').map(action => action.id);
  return [
    `Open ${url} and sign in with the credential in ${adminTokenFile(session)}.`,
    `Observation-only: the control plane is deployed and nothing ${session.inputs.repository} or its product owns was changed. Held for a later full install: ${heldIds.join(', ')}.`,
    `Rerun "${fullPlanCommand(session)}" (this install's inputs without --observe-only) to see what the full install would change before applying it.`,
  ];
}

function nextSteps(session: InstallSession, url: string, profiles: ProfileRegistration) {
  const steps = [
    `Open ${url} and sign in with the credential in ${adminTokenFile(session)}.`,
    'State the first goal on Home (New task); the supervised master loop plans, dispatches, reviews and merges it.',
    `The merge writer trial-merges each submitted head and pushes ${session.inputs.baseBranch} with ${session.inputs.pushAuth ? "the operator's gh login (--push-auth gh)" : 'the deploy key alone'}; no GitHub App, webhook, pull request or branch protection is involved, and reviews run as control-plane reviewer sessions (mainworks master environments --apply writes their profiles).`,
  ];
  if (!profiles.workers.length) steps.push('No authenticated agent runtime was found on this machine; sign in to a supported runtime and rerun --apply, or add a worker profile with "mainworks master worker add".');
  if (!session.principals.some(principal => principal.role === 'producer')) steps.push('No proof producer was created. Add one with --producer-proof NAME for each proof that CI may submit; a producer must never be given to an implementation worker.');
  steps.push('Never copy an admin, coordinator, or producer credential into a worker session.');
  return steps;
}
