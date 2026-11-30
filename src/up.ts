import { machineDirectory, readTailnet, recordMachineNode } from './team-access.js';
export { readTailnet };
import { readSecretFromStdin } from './cli/context.js';
import { archiveDaemonCursor, daemonStatePath } from './daemon/state.js';
import { loadStoredMasterConfig } from './master/config.js';
import { supervisingUnit } from './master/loop-restart.js';
import { loopStopTimeoutSeconds } from './install/loop-unit.js';
import { defaultChildRun } from './child-runner.js';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setupAddress, setupChecklist, type SetupItem, type SetupItemId } from './model/setup-checklist.js';
import { masterCredential, planeRequest, setupSteps } from './setup-from-zero.js';
import { sshOrigin } from './merger-mode.js';
import { fileOnboardingWork, onboardingChecks, onboardingFirstCase } from './onboarding.js';
import { findOnboardingWork, onboardingBranch, onboardingCasePath, onboardingWait, waitedFor, type OnboardingWait } from './model/onboarding-work.js';
import { coordinatorCheckoutRefusal, coordinatorCheckoutRoot, dirtyCheckoutPaths, readCoordinatorCheckout } from './master/profiles.js';
import { redactString } from './redaction.js';
import { checkoutTrustLine, checkoutTrustRefusals, type CheckoutTrustRefusal } from './harness.js';
import { landlockRefusal, readLandlockAbi } from './landlock.js';
import { recordSupervision } from './master/config.js';
import { installIdFor } from './install/types.js';
import { installDirectory, readInstallRecord } from './install/secrets.js';
import { mergeWriterSettings } from './master/merge-writer-settings.js';
import { mergeWriterRemote, pushEnvironment } from './merge-writer/executor.js';
import { settleWorkerCredentials } from './install/worker-credentials.js';
import { ensureDeployKey } from './install/deploy-key.js';
import type { GitHubCli } from './install/github.js';
import { herdrAttachCommand } from './master/herdr.js';
import { ensureHerdrBinary, ensureHerdrServer, ensureHerdrWorkspace, HerdrSetupFailure, herdrSync, hostHerdrDeps, withLocalBin, type HerdrHostDeps } from './herdr-host.js';
import { herdrPluginBinding, herdrPluginEnabled, serverOrigin, readLoopCode, liftLoopPins, removeHeldCliPin, type LoopCodeReading } from './repository-setup.js';
import { loopCodeRoot } from './daemon/checkout-state.js';
import { recordHerdrWorkspace } from './master/config.js';
import { chooseInstallLayout, stateDirectory } from './install/layout.js';
import { authorEnvironment } from './check-in-author.js';
import { containedInstall, npmCiEnvironment } from './cli/test-isolation.js';
import { installArgv, packageManager } from './package-manager.js';

/**
 * `mainworks up`: runs every machine step of an installation in order and waits on the setup
 * checklist wherever a person must act. A step is skipped only when its real result answers
 * (`.graphyard/up.json` records progress but never decides a skip). `up --local` sets up supervised
 * mode; every `up` uses the control plane as the merge writer (no GitHub App).
 */

export const upSupervised = (request: Pick<UpRequest, 'provider'>) => request.provider === 'local';
export const upSteps = ['preflight', 'control-plane', 'host-supervisor', 'deploy-key', 'dependencies', 'master-autonomy', 'onboarding', 'accounts', 'harness', 'master-loop'] as const;
export type UpStep = typeof upSteps[number];

export interface UpRequest {
  repository: string;
  baseBranch?: string;
  port?: number;
  provider: string;
  agent: boolean;
  master: string;
  waitMs?: number | null;
  url?: string | null;
  mergeToken?: string;
  pushAuth?: 'gh';
}
export const upAgentWaitMs = 1_200_000;
export const upWaitMs = (request: Pick<UpRequest, 'agent' | 'waitMs'>) => request.waitMs ?? (request.agent ? upAgentWaitMs : Infinity);

export type UpEvent =
  | { kind: 'step'; step: UpStep; state: 'start' | 'done' | 'skipped' | 'waiting'; detail?: string }
  | { kind: 'step-failed'; step: UpStep; exitCode: number; argv: string[] | null; stderr: string | null; detail: string }
  | { kind: 'waiting'; setupUrl: string; waitingFor: SetupItemId[]; sentence: string }
  | { kind: 'handoff'; step: UpStep; sentence: string; url: string | null; code: string | null }
  | { kind: 'onboarding'; wait: OnboardingWait }
  | { kind: 'note'; text: string };

export type Handoff = (sentence: string, link: { url?: string | null; code?: string | null }) => void;

export interface UpDependencies {
  root: string;
  cli(args: string[], options?: { stdin?: string; env?: Record<string, string>; onLine?: (line: string) => void; signal?: AbortSignal }): Promise<{ code: number; stdout: string; stderr?: string; firstStderr?: string }>;
  status(): Promise<any | null>;
  serverUrl(): Promise<string | null>;
  masterToken(): Promise<string | null>;
  signIn?(operatorTokenFile: string | null, token?: string): Promise<string | null>;
  redeemClaim?(claim: string): Promise<string | null>;
  operatorToken?(operatorTokenFile: string | null): Promise<string | null>;
  emit(event: UpEvent): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  publishOnboarding(workflows: string[]): Promise<{ commit: string } | null>;
  fileOnboarding?(commit: string, operatorTokenFile: string | null, requestId: string): Promise<{ key: string } | null>;
  work?(): Promise<any[] | null>;
  cliCheckout?(): Promise<{ root: string; dirty: string[] }>;
  landlockAbi?(): number;
  loopRefusal?(): Promise<string | null>;
  supervise?(): Promise<{ operatorLogin: string | null }>;
  loopCode?(): Promise<LoopCodeReading | null>;
  liftLoopPins?(): Promise<string[]>;
  removeHeldCliPin?(): Promise<void>;
  tailnet?(): Promise<Tailnet | null>;
  applyTailnet?(command: string[]): Promise<{ ok: boolean; detail?: string }>;
  machineDir?: string;
  herdr?: UpHerdr;
  gh?(args: string[], input?: string): Promise<{ code: number; stdout: string; stderr?: string }>;
  git?(args: string[]): Promise<{ code: number; stdout: string; stderr?: string }>;
  installDirectory?(): string;
  ensureDeployKey?(installDir: string, repository: string): Promise<string>;
  controlPlaneAnswers?(): Promise<boolean>;
  npmCi?(cwd: string): Promise<{ code: number; command: string; stderr?: string }>;
  checkoutTrust?(root: string): Promise<CheckoutTrustRefusal[]>;
  credentialAnswers?(adminToken: string | null): Promise<{ identity: string; status: number; listed?: boolean | null }[]>;
  stopLoop?(): Promise<{ unit: string | null }>;
  startUnit?(unit: string): Promise<void>;
  pollMs?: number;
  humanWaitMs?: number;
  machineWaitMs?: number;
}

export interface UpHerdr {
  binary(): Promise<{ binary: string; installed: boolean }>;
  server(binary: string, installId: string): Promise<{ started: boolean; unit: string | null; workspace: string | null }>;
  record(workspace: string | null): Promise<void>;
  plugin(): Promise<{ url: string; enabled: boolean } | null>;
  enable(): Promise<void>;
}

export interface UpResult {
  ok: boolean;
  exitCode: number;
  herdrAttach?: string | null;
  setupUrl: string | null;
  completed: UpStep[];
  prompts: number;
  handoffs: { step: UpStep; sentence: string; url: string | null; code: string | null }[];
  checklist: { id: SetupItemId; done: boolean; line: string }[];
  onboarding: OnboardingWait | null;
  signIn: string | null;
  reachableUrl: string | null;
  next: string;
}

/** Exit codes: 0 green, 1 a step failed, 2 a machine prerequisite needs a person, 3 still waiting on a person (rerun resumes). */
export const upExitCodes = { green: 0, failed: 1, prerequisite: 2, waiting: 3 } as const;

class UpStop extends Error { constructor(message: string, readonly exitCode: number, readonly stderr: string | null = null) { super(message); } }
class ChildStop extends UpStop { constructor(message: string, exitCode: number, readonly argv: string[], stderr: string | null) { super(message, exitCode, stderr); } }
interface UpState {
  version: 1; repository: string; provider: string; completed: UpStep[]; noHerdr: boolean;
  operatorTokenFile?: string | null;
  onboardingWork?: string | null;
  onboardingRequest?: string | null;
  tailnetUrl?: string | null;
  herdrFailure?: string | null;
  reissue?: string[] | null;
  pushAuth?: 'gh' | null;
}
export const upStateFile = (root: string) => resolve(stateDirectory(root), 'up.json');
const knownUpSteps = upSteps as readonly string[];

async function readState(root: string, request: UpRequest): Promise<UpState> {
  try {
    const state = JSON.parse(await readFile(upStateFile(root), 'utf8'));
    // A run for another repository or provider starts over: its steps say nothing about this one.
    if (state?.version === 1 && state.repository === request.repository && state.provider === request.provider) {
      const { merger: _merger, mergerRequest: _request, mergerRequestFor: _for, ...kept } = state;
      return { ...kept, completed: (state.completed ?? []).filter((step: string) => knownUpSteps.includes(step)) };
    }
  } catch (error: any) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  return { version: 1, repository: request.repository, provider: request.provider, completed: [], noHerdr: false };
}
async function writeState(root: string, state: UpState) {
  const file = upStateFile(root);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

const parseJson = (text: string) => { try { return JSON.parse(text); } catch { return null; } };
const firstLine = (value: unknown, max = 400) => String((value as any)?.message ?? value).split('\n')[0].slice(0, max);
const readToken = async (file: string | null | undefined, read: (path: string) => Promise<string> = path => readFile(path, 'utf8')) => {
  if (!file) return null;
  const token = (await read(file).catch(() => '')).trim();
  return token.length >= 32 ? token : null;
};

function installSignIn(stdout: string) {
  const output = parseJson(stdout);
  if (!output || typeof output !== 'object') return { claim: null, operatorTokenFile: null };
  const admin = Array.isArray(output.principals) ? output.principals.find((principal: any) => principal?.role === 'admin') : null;
  const operatorTokenFile = typeof admin?.tokenFile === 'string' ? admin.tokenFile as string
    : typeof output.installDirectory === 'string' && typeof admin?.id === 'string' ? resolve(output.installDirectory, 'tokens', `${admin.id}.token`) : null;
  return { claim: typeof output.signIn === 'string' && /#claim=[A-Za-z0-9_-]{16,200}$/.test(output.signIn) ? output.signIn as string : null, operatorTokenFile };
}

export interface Tailnet { dnsName: string | null; ip: string | null; deviceId?: string | null }
const loopbackHosts = ['127.0.0.1', 'localhost', '[::1]'];
export function tailnetShare(server: string, tailnet: Tailnet | null, socket: string | null = null): { command: string[]; url: string } | null {
  let url: URL;
  try { url = new URL(server); } catch { return null; }
  if (url.protocol !== 'http:' || !loopbackHosts.includes(url.hostname)) return null;
  const host = tailnet?.dnsName?.replace(/\.$/, '') || tailnet?.ip;
  if (!host) return null;
  const port = url.port || '80';
  return { command: ['tailscale', 'serve', '--bg', `--http=${port}`, socket ? `unix:${socket}` : `http://127.0.0.1:${port}`], url: `http://${host}${port === '80' ? '' : `:${port}`}` };
}
export const tailscaleMissingNote = 'Tailscale is not running here, so this install stays on this machine. To share it: install Tailscale (https://tailscale.com/download), sign in, and rerun mainworks up.';
export async function applyTailnetCommand(command: string[]): Promise<{ ok: boolean; detail?: string }> {
  try { execFileSync(command[0], command.slice(1), { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }); return { ok: true }; }
  catch (error: any) { return { ok: false, detail: String(error?.stderr || error?.stdout || error?.message || error).trim() }; }
}
export const childTailLines = 20;
export function childTail(result: { stdout: string; stderr?: string }, lines = childTailLines) {
  const text = [result.stdout, result.stderr ?? ''].map(part => part.trim()).filter(Boolean).join('\n');
  return text ? text.split('\n').slice(-lines).map(line => redactLine(line)).join('\n') : '';
}
const childFailure = (step: string, args: string[], result: { code: number; stdout: string; stderr?: string }, more = '') => {
  const tail = childTail(result);
  return `${step}: mainworks ${args[0]}${args[1] && !args[1].startsWith('-') ? ` ${args[1]}` : ''} exited ${result.code}${more}${tail ? `; its last output:\n${tail}` : ''}`;
};
const redactLine = (line: string) => redactString(line).replace(/#(sign-in|claim)=[^\s"']+/g, '#$1=[redacted]');
export const childFirstStderr = (result: { stderr?: string; firstStderr?: string }) => {
  const line = (result.firstStderr ?? result.stderr ?? '').split('\n').map(text => text.trim()).find(Boolean);
  return line ? redactLine(line).slice(0, 500) : null;
};
const childStop = (step: string, args: string[], result: { code: number; stdout: string; stderr?: string; firstStderr?: string }, more = '', exitCode: number = upExitCodes.failed) =>
  new ChildStop(childFailure(step, args, result, more), exitCode, args.map(redactLine), childFirstStderr(result));

export const signInAt = (link: string, base: string) => { const at = link.indexOf('#'); return at < 0 ? link : `${base.replace(/\/+$/, '')}/${link.slice(at)}`; };
const masterJson = (root: string) => readFile(resolve(stateDirectory(root), 'master.json'), 'utf8').then(parseJson, () => null);
async function credentialAnswersFrom(config: any, read: (file: string) => Promise<string>, server: string, fetcher: typeof fetch, admin: string | null) {
  const recorded = [['coordinator', null, config?.credentialFile], ['operator-agent', config?.operatorAgent?.id, config?.operatorAgent?.credentialFile]] as const;
  const call = (path: string, token: string) => fetcher(`${server.replace(/\/+$/, '')}/api/${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  const answers: { identity: string; status: number; listed?: boolean | null }[] = [];
  let listing: unknown[] | null | undefined;
  for (const [identity, id, file] of recorded) {
    const token = typeof file === 'string' ? await readToken(file, read) : null;
    if (!token) continue;
    const status = await call('status', token).then(response => response.status, () => null);
    if (status === null) continue;
    if (status === 401 && typeof id === 'string') {
      if (admin) listing ??= await call('operator-agents', admin).then(async response => response.ok ? await response.json().catch(() => null) as unknown[] | null : null, () => null);
      answers.push({ identity, status, listed: Array.isArray(listing) ? listing.some((entry: any) => entry?.id === id) : null });
      continue;
    }
    answers.push({ identity, status });
  }
  return answers;
}
export async function recordedCredentialAnswers(root: string, server: string, fetcher: typeof fetch = fetch, admin: string | null = null) {
  return credentialAnswersFrom(await masterJson(root), file => readFile(resolve(file), 'utf8'), server, fetcher, admin);
}
const recordedCursor = async (root: string) => { const file = (await masterJson(root))?.credentialFile; return typeof file === 'string' ? { credentialFile: resolve(file) } : null; };
export async function archiveRecordedCursor(root: string) {
  const config = await recordedCursor(root);
  return config ? archiveDaemonCursor(config) : null;
}
const recordedCursorExists = async (root: string) => { const config = await recordedCursor(root); return !!config && existsSync(daemonStatePath(config as any)); };
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };
export async function stopRecordedLoop(root: string): Promise<{ unit: string | null }> {
  const config = await loadStoredMasterConfig(root);
  const unit = (await supervisingUnit(root, config))?.unit ?? null;
  if (unit) await defaultChildRun('systemctl', ['--user', 'stop', unit], { timeoutMs: (loopStopTimeoutSeconds + 60) * 1000 });
  const cursor = await recordedCursor(root);
  const lock = cursor ? parseJson(await readFile(daemonStatePath(cursor as any), 'utf8').catch(() => ''))?.lock : null;
  if (lock && lock.host !== config.hostId && Date.now() - Date.parse(lock.heartbeatAt) < 3 * config.run.intervalSeconds * 1000) throw new Error(`the master loop runs on ${lock.host} (pid ${lock.pid}); stop it there before its cursor is archived`);
  if (lock && lock.host === config.hostId && Number.isInteger(lock.pid) && lock.pid !== process.pid && processAlive(lock.pid)) {
    process.kill(lock.pid, 'SIGTERM');
    const deadline = Date.now() + loopStopTimeoutSeconds * 1000;
    while (processAlive(lock.pid)) {
      if (Date.now() > deadline) { try { process.kill(lock.pid, 'SIGKILL'); } catch { /* gone */ } }
      await new Promise(done => setTimeout(done, 200));
    }
  }
  return { unit };
}

async function provisioned(root: string) {
  const file = (await masterJson(root))?.operatorAgent?.credentialFile;
  return typeof file === 'string' && !!(await readToken(file));
}

export const branchNamespace = 'graphyard';
export function baseBranchNamespaceRefusal(branch: string): string | null {
  return branch === branchNamespace || branch.startsWith(`${branchNamespace}/`)
    ? `--base-branch ${branch} is Mainworks's own branch namespace: ${onboardingBranch} and the worker branches (${branchNamespace}/gy-N-EPOCH) live under ${branchNamespace}/, and GitHub refuses to create those refs beside it, so the onboarding push and every worker branch would fail. Pass a --base-branch outside ${branchNamespace}/` : null;
}

export async function runUp(request: UpRequest, deps: UpDependencies): Promise<UpResult> {
  const state = await readState(deps.root, request);
  state.pushAuth = request.pushAuth ?? (request.mergeToken === undefined ? state.pushAuth : null) ?? null;
  request = { ...request, ...(state.pushAuth ? { pushAuth: state.pushAuth } : {}) };
  const pollMs = deps.pollMs ?? 5_000;
  const humanWaitMs = deps.humanWaitMs ?? upWaitMs(request);
  const machineWaitMs = deps.machineWaitMs ?? 600_000;
  const supervised = upSupervised(request);
  const installDir = deps.installDirectory?.() ?? installDirectory(installIdFor(request.repository));
  const masterFile = resolve(stateDirectory(deps.root), 'master.json');
  let herdrAttach: string | null = null, setupUrl: string | null = null, prompts = 0, last: SetupItem[] = setupChecklist(null);
  let claim: string | null = null, operator: string | null = null, onboarding: OnboardingWait | null = null, signIn: string | null = null;
  const handoffs: UpResult['handoffs'] = [];
  const handedOff = new Set<string>();
  const note = (text: string) => deps.emit({ kind: 'note', text });
  const emitStep = (step: UpStep, stepState: 'start' | 'done' | 'skipped' | 'waiting', detail?: string) =>
    deps.emit({ kind: 'step', step, state: stepState, ...(detail ? { detail } : {}) });
  const skip = (step: UpStep, detail: string) => emitStep(step, 'skipped', detail);
  const persist = async (patch?: Partial<UpState>) => {
    if (patch) Object.assign(state, patch);
    await writeState(deps.root, state);
  };
  const rememberSignIn = async (stdout: string) => {
    const { claim: found, operatorTokenFile } = installSignIn(stdout);
    if (operatorTokenFile && operatorTokenFile !== state.operatorTokenFile) await persist({ operatorTokenFile });
    return found;
  };
  const adminToken = () => deps.operatorToken?.(state.operatorTokenFile ?? null).catch(() => null) ?? Promise.resolve(null);
  const handoff = (step: UpStep): Handoff => (sentence, link) => {
    const key = `${step}:${sentence}`;
    if (handedOff.has(key)) return;
    handedOff.add(key);
    const entry = { step, sentence, url: link.url ?? null, code: link.code ?? null };
    handoffs.push(entry); deps.emit({ kind: 'handoff', ...entry });
  };
  let writtenProfiles: { workers: number; reviewers: number } | null = null;
  const profileMissing = () => !!writtenProfiles && (writtenProfiles.workers === 0 || writtenProfiles.reviewers === 0);
  const withWrittenProfiles = (items: SetupItem[]) => !profileMissing() ? items : items.map(item =>
    (item.id === 'account:worker' || item.id === 'account:reviewer') && item.done
      ? { ...item, done: false, action: null, line: 'The account is connected, but the coordinator has no agent profile for it yet; setup writes one once the account is signed in where the coordinator runs.' } : item);
  const checklist = async () => (last = withWrittenProfiles(setupChecklist(await deps.status().catch(() => null))));
  let reached = false;
  const reach = async () => {
    if (reached) return state.tailnetUrl ?? null;
    const server = await deps.serverUrl();
    if (!server) return null;
    reached = true;
    const tailnet = await deps.tailnet?.().catch(() => null) ?? null;
    if (deps.tailnet && !tailnet) note(tailscaleMissingNote);
    const socket = join(installDir, 'compose', 'serve', 'serve.sock');
    const share = tailnetShare(server, tailnet, existsSync(socket) ? socket : null);
    if (!share) return state.tailnetUrl ?? null;
    const shell = share.command.join(' ');
    if (!deps.applyTailnet) {
      note(`The dashboard listens on this machine only. To open it from your phone or other devices on your tailnet (never publicly), run ${shell} and open ${share.url}.`);
      return state.tailnetUrl ?? null;
    }
    const applied = await deps.applyTailnet(share.command).catch((error: any) => ({ ok: false, detail: String(error?.message ?? error) }));
    if (!applied.ok) {
      note(`${shell} did not finish${applied.detail ? ` (${firstLine(applied.detail, 300)})` : ''}; the dashboard stays on this machine only. Run it yourself once Tailscale allows serve, then open ${share.url}.`);
      return null;
    }
    await persist({ tailnetUrl: share.url });
    if (deps.machineDir && tailnet) await recordMachineNode(deps.machineDir, { dnsName: tailnet.dnsName, ip: tailnet.ip, deviceId: tailnet.deviceId ?? null });
    note(`The dashboard is served on your tailnet only (${shell}): open ${share.url} from your other devices.`);
    return share.url;
  };
  const mint = async () => {
    if (claim && !operator && deps.redeemClaim) { operator = await deps.redeemClaim(claim).catch(() => null); if (operator) claim = null; }
    if (operator) return await deps.signIn?.(null, operator).catch(() => null) ?? null;
    const minted = claim ?? await deps.signIn?.(state.operatorTokenFile ?? null).catch(() => null) ?? null;
    claim = null;
    return minted;
  };
  const linkBase = async () => await reach() ?? await deps.serverUrl();
  const resolveSetupUrl = async () => { const url = await linkBase(); if (url) setupUrl = setupAddress(url); return setupUrl; };
  const announce = async (ids: SetupItemId[]) => {
    if (prompts > 0 || request.agent) return;
    const server = await linkBase();
    if (!server) return;
    await resolveSetupUrl();
    const minted = await mint();
    const link = minted && signInAt(minted, server);
    const url = setupAddress(server, link);
    prompts++;
    deps.emit({ kind: 'waiting', setupUrl: url, waitingFor: ids, sentence: link
      ? `Open ${url} to sign in to the Setup page and follow the checklist (the link works once, within 10 minutes); this command carries on as each step turns green.`
      : `Open ${url}, sign in with the link mainworks login prints, and follow the checklist; this command carries on as each step turns green.` });
  };
  const pollUntil = async (timeoutMs: number, check: (polls: number) => Promise<boolean>, onTimeout: () => UpStop) => {
    const deadline = deps.now() + timeoutMs;
    for (let polls = 0; ; polls++) {
      if (await check(polls)) return;
      if (deps.now() >= deadline) throw onTimeout();
      await deps.sleep(pollMs);
    }
  };
  const waitGreen = async (ids: SetupItemId[], human: boolean, whilePending?: (pending: SetupItemId[], polls: number) => Promise<void>, quietPolls = 0) => {
    let items: SetupItem[] = last, pending: SetupItemId[] = [];
    await pollUntil(human ? humanWaitMs : machineWaitMs, async polls => {
      items = await checklist();
      pending = ids.filter(id => !items.find(entry => entry.id === id)?.done);
      if (!pending.length) return true;
      if (human && polls >= quietPolls) await announce(pending);
      if (whilePending) await whilePending(pending, polls);
      return false;
    }, () => new UpStop(`Still waiting on ${pending.map(id => items.find(item => item.id === id)!.title).join(', ')}; rerun mainworks up${request.agent ? ' --agent' : ''} to resume`, human ? upExitCodes.waiting : upExitCodes.failed));
  };
  const child = async (args: string[], options: { stdin?: string; env?: Record<string, string>; onLine?: (line: string) => void; signal?: AbortSignal } = {}) => {
    const server = args[0] === 'install' ? null : await deps.serverUrl();
    return deps.cli(args, server ? { ...options, env: { GRAPHYARD_URL: server, MAINWORKS_URL: server, ...options.env } } : options);
  };
  const run = async (step: UpStep, args: string[], options: { stdin?: string; env?: Record<string, string>; onLine?: (line: string) => void } = {}) => {
    const result = await child(args, options);
    if (result.code !== 0) throw childStop(step, args, result);
    return result.stdout;
  };
  const installArgs = (mode: '--plan' | '--apply') => ['install', '--provider', request.provider, '--repo', request.repository, ...(request.baseBranch ? ['--base-branch', request.baseBranch] : []), ...(request.port ? ['--port', String(request.port)] : []), mode, ...(state.noHerdr ? ['--no-herdr'] : []), ...(request.mergeToken ? ['--merge-token-stdin'] : []), ...(request.pushAuth ? ['--push-auth', 'gh'] : [])];
  const installInput = request.mergeToken ? { stdin: request.mergeToken } : {};
  const applyInstall = async () => {
    const result = await deps.cli(installArgs('--apply'), installInput);
    claim = await rememberSignIn(result.stdout) ?? claim;
    if (result.code !== 0) throw childStop('control-plane', installArgs('--apply'), result);
  };
  const rerun = () => `mainworks up --repo ${request.repository} --provider ${request.provider}${request.baseBranch ? ` --base-branch '${request.baseBranch}'` : ''}${request.port ? ` --port ${request.port}` : ''}${request.pushAuth ? ' --push-auth gh' : ''}${request.agent ? ' --agent' : ''}`;
  const ensureRepository = async () => {
    if (!deps.gh || !deps.git) throw new UpStop('preflight: control-plane merger needs gh and git on this machine to create the repository when it is missing', upExitCodes.prerequisite);
    if ((await deps.gh(['repo', 'view', request.repository, '--json', 'name'])).code === 0) return;
    const created = await deps.gh(['repo', 'create', request.repository, '--private', '--source', '.', '--push']);
    if (created.code !== 0) throw new UpStop(`preflight: gh repo create ${request.repository} --source . --push exited ${created.code}${created.stderr ? `: ${firstLine(created.stderr, 300)}` : ''}; create it under the operator's gh login, then rerun ${rerun()}`, upExitCodes.prerequisite, childFirstStderr(created));
    const ssh = sshOrigin(request.repository);
    const set = await deps.git(['remote', 'set-url', 'origin', ssh]);
    if (set.code !== 0) throw new UpStop(`preflight: setting origin to ${ssh} failed: ${firstLine(set.stderr || set.stdout || 'no output', 300)}; run git remote set-url origin ${ssh} in ${deps.root}, then rerun ${rerun()}`, upExitCodes.failed, childFirstStderr({ stderr: set.stderr || set.stdout || '' }));
    note(`Created private repository ${request.repository} with gh repo create (operator's gh login); origin is ${ssh} for the merge writer's deploy key.`);
  };
  /** GY-4123: INPLACE reads the step's real result; only a result that answers skips it, never the recorded step. */
  const step = async (name: UpStep, body: () => Promise<string | void>, inPlace?: () => Promise<boolean>) => {
    if (inPlace && await inPlace().catch(() => false)) {
      if (!state.completed.includes(name)) { state.completed.push(name); await persist(); }
      skip(name, 'already in place');
      return false;
    }
    emitStep(name, 'start');
    state.completed = state.completed.filter(entry => entry !== name);
    try {
      const detail = (await body()) || undefined;
      if (!state.completed.includes(name)) state.completed.push(name);
      await persist();
      emitStep(name, 'done', detail);
      return true;
    } catch (error) {
      const stop = error instanceof UpStop ? error : new UpStop(`${name}: ${firstLine(error, 500)}`, upExitCodes.failed);
      await persist().catch(() => {});
      if (stop.exitCode === upExitCodes.waiting) emitStep(name, 'waiting', stop.message.split('\n')[0]);
      else deps.emit({ kind: 'step-failed', step: name, exitCode: stop.exitCode, argv: stop instanceof ChildStop ? stop.argv : null, stderr: stop.stderr, detail: stop.message.split('\n')[0] });
      throw stop;
    }
  };
  const probeCredentials = async () => {
    if (state.reissue?.length || !deps.credentialAnswers) return;
    const admin = await adminToken();
    const answers = await deps.credentialAnswers(admin).catch((error: any) => {
      note(`The recorded credentials could not be checked against the control plane (${firstLine(error, 300)}), so nothing is judged stale on this run.`);
      return [];
    });
    const by = (pred: (a: { status: number; listed?: boolean | null }) => boolean) => answers.filter(pred).map(a => a.identity);
    const refused = by(a => a.status === 401), listed = by(a => a.status === 401 && a.listed === true), unknown = by(a => a.status === 401 && a.listed === null);
    const plural = (ids: string[]) => `${ids.join(', ')} credential${ids.length > 1 ? 's' : ''}`;
    if (listed.length) note(`The control plane refused the recorded ${plural(listed)} (401) but still lists the identit${listed.length > 1 ? 'ies' : 'y'}: its database is not fresh (a revoked or rotated identity), so nothing is re-issued; restore it through the operator-agent API or choose another identity in .graphyard/master.json.`);
    else if (unknown.length) note(`The control plane refused the recorded ${plural(unknown)} (401), but its operator-agent listing could not be read (${admin ? 'GET /api/operator-agents failed' : "the operator's admin credential is not on this machine"}), so nothing confirms a fresh database and nothing is re-issued; rerun mainworks up once the listing answers.`);
    else if (refused.length) {
      await persist({ reissue: refused, onboardingWork: null, onboardingRequest: null });
      note(`The control plane refused the recorded ${plural(refused)} (401): it serves a fresh database, so this run re-issues the coordinator and operator-agent credentials and starts the master loop on a fresh cursor, archiving the old one beside itself.`);
    }
  };

  try {
    if (request.baseBranch) {
      const namespace = baseBranchNamespaceRefusal(request.baseBranch);
      if (namespace) throw new UpStop(`preflight: ${namespace}`, upExitCodes.prerequisite);
    }

    const cleanCli = async (name: UpStep) => {
      const checkout = await deps.cliCheckout?.();
      if (checkout?.dirty.length) throw new UpStop(`${name}: the Mainworks CLI checkout the master loop runs from (${checkout.root}) holds uncommitted work, and the loop refuses to start from it: ${checkout.dirty.slice(0, 20).join(', ')}${checkout.dirty.length > 20 ? ` and ${checkout.dirty.length - 20} more` : ''}. Commit or discard these paths, then rerun ${rerun()}; nothing further was installed.`, upExitCodes.prerequisite);
    };
    await cleanCli('preflight');

    const herdrHost = deps.herdr ?? null;
    let herdrBinary: string | null = null;
    let reinstall = false;
    const planeAnswers = async () => !!deps.controlPlaneAnswers && await deps.controlPlaneAnswers().catch(() => false);
    const leaveHerdrOut = async (error: unknown) => {
      if (!(error instanceof HerdrSetupFailure)) throw error;
      await persist({ noHerdr: true, herdrFailure: error.message });
      note(`Herdr is left out of this install: ${error.message}. Workers start from the CLI; fix it and rerun ${rerun()} to set Herdr up.`);
    };
    if (herdrHost) {
      try {
        const found = await herdrHost.binary();
        herdrBinary = found.binary;
        if (found.installed) note(`herdr was not installed; Herdr's own installer put it at ${found.binary}`);
      } catch (error) { await leaveHerdrOut(error); }
      if (herdrBinary && state.noHerdr) { reinstall = true; await persist({ noHerdr: false, herdrFailure: null }); }
    }

    await step('preflight', async () => {
      const landlock = deps.landlockAbi ? landlockRefusal(deps.landlockAbi) : null;
      if (landlock) throw new UpStop(`preflight: ${landlock}. Fix: ${setupSteps.kernel}, then rerun ${rerun()}; nothing was installed.`, upExitCodes.prerequisite);
      await ensureRepository();
      const planned = await run('preflight', installArgs('--plan'), installInput);
      const plan = parseJson(planned);
      await rememberSignIn(planned);
      const failed: { name: string; detail?: string; fix?: string }[] = (plan?.preflight ?? []).filter((check: any) => check && check.ok === false);
      if (failed.length) throw new UpStop(`Preflight needs a person on this machine: ${failed.map(check => `${check.name}: ${check.detail ?? 'failed'}${check.fix ? ` (fix: ${check.fix})` : ''}`).join('; ')}. Fix it, then rerun mainworks up.`, upExitCodes.prerequisite);
      return `${(plan?.preflight ?? []).length} checks passed`;
    });

    let herdrWorkspace: string | null = null;
    if (herdrHost && herdrBinary && !state.noHerdr) {
      try {
        const server = await herdrHost.server(herdrBinary, installIdFor(request.repository));
        herdrWorkspace = server.workspace;
        if (herdrWorkspace) await herdrHost.record(herdrWorkspace).catch(() => {});
        if (server.started) note(`The Herdr server was not running; it now runs as the user unit ${server.unit}, which restarts it after a failure or a reboot.`);
      } catch (error) { await leaveHerdrOut(error); }
    }

    const controlPlane = () => step('control-plane', async () => {
      await applyInstall();
      return 'control plane installed without a GitHub App';
    }, async () => !reinstall && !state.reissue?.length && await planeAnswers());
    await probeCredentials();
    const installedNow = await controlPlane();
    const deployEnv = join(installDir, 'deploy.env');
    if (!existsSync(deployEnv)) {
      await mkdir(installDir, { recursive: true, mode: 0o700 });
      await writeFile(deployEnv, '# Deploy variables for this install, one NAME=value per line; only you can read this file.\n', { mode: 0o600, flag: 'wx' });
    }
    await resolveSetupUrl();
    await reach();
    if (herdrHost && herdrBinary && !state.noHerdr) {
      const server = await deps.serverUrl();
      const where = " in the host's main Herdr";
      const disabled = 'bound to this install\'s server but not enabled';
      const unbound = async () => {
        const plugin = await herdrHost.plugin().catch(() => null);
        if (!plugin) return 'not configured';
        if (!server || plugin.url !== server) return `bound to ${plugin.url}`;
        return plugin.enabled ? null : disabled;
      };
      let wrong = await unbound();
      if (wrong && wrong !== disabled && !installedNow) {
        note(`Herdr's mainworks plugin is ${wrong}, not this install's server; running the install again to link it`);
        reinstall = true;
        await controlPlane();
        wrong = await unbound();
      }
      let refused: HerdrSetupFailure | null = null;
      if (wrong === disabled) {
        note(`Herdr's mainworks plugin is ${disabled}; enabling it`);
        try { await herdrHost.enable(); wrong = await unbound(); } catch (error) { if (!(error instanceof HerdrSetupFailure)) throw error; refused = error; }
      }
      if (refused) await leaveHerdrOut(refused);
      else if (wrong === disabled) await leaveHerdrOut(new HerdrSetupFailure('plugin', `the mainworks plugin${where} is bound to ${server} but Herdr still reports it disabled after enabling it`));
      else if (wrong) await leaveHerdrOut(new HerdrSetupFailure('plugin', `the mainworks plugin${where} is ${wrong} after the install linked it, not to ${server ?? 'this install\'s server'}`));
    }
    if (herdrHost && !state.noHerdr) {
      await herdrHost.record(herdrWorkspace);
      herdrAttach = herdrAttachCommand(null);
      note(`Watch this install's agents in Herdr: ${herdrAttach}`);
    }

    await step('host-supervisor', async () => {
      const token = await deps.masterToken();
      if (!token) throw new UpStop('host-supervisor: no master credential is recorded for the installed control plane', upExitCodes.failed);
      const server = await deps.serverUrl();
      await run('host-supervisor', ['master', 'init', '--token-stdin', ...(server ? ['--url', server] : [])], { stdin: token });
    }, async () => !state.reissue?.length && existsSync(masterFile) && !!await deps.status());
    if (supervised && deps.supervise) {
      const { operatorLogin } = await deps.supervise();
      note(`Supervised mode: an agent reviewer reviews each head and the control plane merges it; no operator-agent runs, so you${operatorLogin ? ` (${operatorLogin})` : ''} answer each decision.`);
    }

    {
      const gh: GitHubCli | null = deps.gh ? async (args, options) => {
        const result = await deps.gh!(args, options?.input);
        if (result.code !== 0 && !options?.allowFailure) throw new Error(`gh ${args.join(' ')} exited ${result.code}${result.stderr ? `: ${firstLine(result.stderr, 200)}` : ''}`);
        return { stdout: result.stdout, stderr: result.stderr ?? '', code: result.code };
      } : null;
      if (request.mergeToken) skip('deploy-key', 'the merge writer uses the fine-grained token the install stored');
      else if (request.pushAuth) skip('deploy-key', 'the merge writer pushes with the operator\'s gh login (--push-auth gh); no deploy key is registered');
      else await step('deploy-key', async () => {
        const ensure = deps.ensureDeployKey ?? (async (dir, repository) => {
          if (!gh) throw new UpStop('deploy-key: the merge writer needs gh on this machine to register the deploy key', upExitCodes.prerequisite);
          return ensureDeployKey(dir, repository, gh);
        });
        const keyFile = await ensure(installDir, request.repository);
        if (!deps.git) throw new UpStop('deploy-key: the merge writer needs git on this machine to fetch through the deploy key', upExitCodes.prerequisite);
        const ssh = sshOrigin(request.repository);
        const hasOrigin = (await deps.git(['remote', 'get-url', 'origin'])).code === 0;
        const sshCommand = `ssh -i '${keyFile}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes`;
        for (const args of [['remote', hasOrigin ? 'set-url' : 'add', 'origin', ssh], ['config', 'core.sshCommand', sshCommand], ['fetch', 'origin']]) {
          const result = await deps.git(args);
          if (result.code === 0) continue;
          const raw = (result.stderr || result.stdout || '').trim();
          const said = firstLine(raw || `exit ${result.code}`, 300);
          const fetchFix = () => {
            if (/host key verification failed|remote host identification has changed/i.test(raw)) return `check the github.com host key in ~/.ssh/known_hosts, then rerun ${rerun()}`;
            if (/connection refused|timed out|could not resolve|network is unreachable|no route to host|port 22|kex_exchange_identification/i.test(raw)) return `check that github.com is reachable over SSH on port 22, then rerun ${rerun()}`;
            if (/permission denied|permission to .* denied|repository not found|deploy key/i.test(raw)) return `check that ${keyFile}.pub is registered read-write on ${request.repository} (gh repo deploy-key list -R ${request.repository}), then rerun ${rerun()}`;
            return `check that github.com is reachable on port 22, its host key is trusted, and ${keyFile}.pub is registered on ${request.repository}, then rerun ${rerun()}`;
          };
          const fix = args[0] === 'fetch' ? fetchFix() : `run git ${args.join(' ')} in ${deps.root}, then rerun ${rerun()}`;
          throw new ChildStop(`deploy-key: git ${args.join(' ')}${args[0] === 'fetch' ? ' through the deploy key' : ''} failed (${said}); fix: ${fix}`, upExitCodes.failed, ['git', ...args], childFirstStderr({ stderr: result.stderr || result.stdout || '' }));
        }
        return 'deploy key registered read-write; origin fetches through it';
      });
    }

    if (!deps.npmCi || !deps.git) skip('dependencies', 'no contained install runs on this host');
    else await step('dependencies', async () => {
      const git = deps.git!, branch = request.baseBranch ?? 'HEAD';
      const gitStop = (args: string[], result: { code: number; stdout: string; stderr?: string }) => new ChildStop(`dependencies: git ${args.join(' ')} failed (${(result.stderr || result.stdout || `exit ${result.code}`).trim().split('\n').pop()!.slice(0, 300)}); fix that, then rerun ${rerun()}`, upExitCodes.failed, ['git', ...args], childFirstStderr({ stderr: result.stderr ?? '' }));
      const fetched = await git(['fetch', 'origin', branch]);
      if (fetched.code !== 0) throw gitStop(['fetch', 'origin', branch], fetched);
      const sha = (await git(['rev-parse', 'FETCH_HEAD'])).stdout.trim();
      const scratch = await mkdtemp(join(tmpdir(), 'mainworks-up-install-'));
      try {
        const added = await git(['worktree', 'add', '--detach', scratch, sha]);
        if (added.code !== 0) throw gitStop(['worktree', 'add', '--detach', scratch, sha], added);
        if (!['package-lock.json', 'pnpm-lock.yaml'].some(name => existsSync(join(scratch, name)))) return `no lockfile on ${branch}; nothing to install`;
        const installed = await deps.npmCi!(scratch);
        if (installed.code !== 0) {
          const said = (installed.stderr ?? '').trim().split('\n').filter(Boolean).pop()?.slice(0, 300) ?? `exit ${installed.code}`;
          throw new ChildStop(`dependencies: the contained install on ${branch} failed (${said}); the command was: ${installed.command}`, upExitCodes.failed, installed.command.split(' '), childFirstStderr({ stderr: installed.stderr ?? '' }));
        }
        return `contained install passed on ${branch} at ${sha.slice(0, 12)}`;
      } finally {
        await git(['worktree', 'remove', '--force', scratch]);
        await rm(scratch, { recursive: true, force: true });
      }
    });

    if (supervised) skip('master-autonomy', 'supervised: no operator-agent identity is provisioned; the operator answers each decision');
    else await step('master-autonomy', async () => {
      const admin = await adminToken();
      if (!admin && !state.reissue?.length && await provisioned(deps.root)) return 'the master\'s operator-agent identity was already provisioned';
      if (!admin) throw new UpStop(`master-autonomy: the operator's admin credential is not on this machine${state.operatorTokenFile ? ` (${state.operatorTokenFile} is unreadable)` : ''}, so the master's agent identities cannot be provisioned; pipe it to mainworks master autonomy --admin-token-stdin --apply here, then rerun ${rerun()}`, upExitCodes.prerequisite);
      await run('master-autonomy', ['master', 'autonomy', '--admin-token-stdin', '--apply', '--harness', request.master], { stdin: admin });
      return 'the master creates, releases and unblocks work with its own operator-agent identity';
    }, async () => !state.reissue?.length && await provisioned(deps.root));

    await step('onboarding', async () => {
      await run('onboarding', ['init', '--scan']);
      const url = await deps.serverUrl();
      const applied = parseJson(await run('onboarding', ['init', '--scan', '--apply', ...(url ? ['--url', url] : [])]));
      const workflows: string[] = Array.isArray(applied?.delivery?.workflows) ? applied.delivery.workflows.filter((path: unknown) => typeof path === 'string') : [];
      const firstCase: string[] = typeof applied?.delivery?.firstCase === 'string' ? [applied.delivery.firstCase] : [];
      if (applied?.delivery?.serve === true || firstCase.length) await applyInstall();
      const published = await deps.publishOnboarding([...workflows, ...firstCase]).catch((error: any) => {
        if (error instanceof UpStop) throw error;
        const stderr = String(error?.stderr ?? '').trim();
        const argv = Array.isArray(error?.argv) && error.argv.every((word: unknown) => typeof word === 'string') ? (error.argv as string[]).map(redactLine) : null;
        const said = stderr ? redactLine(stderr.split('\n').map(line => line.trim()).filter(Boolean).slice(-3).join(' ').slice(0, 300)) : firstLine(error, 400);
        const message = `onboarding: publishing the onboarding files failed: ${said}; rerun mainworks up to retry`;
        throw argv ? new ChildStop(message, upExitCodes.failed, argv, childFirstStderr({ stderr })) : new UpStop(message, upExitCodes.failed, childFirstStderr({ stderr }));
      });
      const carried = [...workflows, ...firstCase].length ? `onboarding files with ${[...workflows, ...firstCase].join(', ')}` : 'onboarding files (no delivery workflow was written)';
      if (!published) return `${carried}: the base branch already holds them`;
      if (!state.onboardingWork) {
        if (!state.onboardingRequest) await persist({ onboardingRequest: randomUUID() });
        const filed = await (deps.fileOnboarding?.(published.commit, state.operatorTokenFile ?? null, state.onboardingRequest!) ?? Promise.resolve(null)).catch((error: any) => { throw new UpStop(`onboarding: filing ${published.commit.slice(0, 12)} as a work item failed: ${firstLine(error, 400)}; rerun mainworks up to retry`, upExitCodes.failed); });
        state.onboardingWork = filed?.key ?? null;
      }
      if (!state.onboardingWork) throw new UpStop(`onboarding: the onboarding change was published on ${onboardingBranch} (${published.commit.slice(0, 12)}) but no operator admin credential is on this machine to file it as a work item, so the loop cannot merge it; put the credential in place and rerun ${rerun()}`, upExitCodes.failed);
      await persist();
      return `${carried} published on ${onboardingBranch} at ${published.commit.slice(0, 12)}, filed as ${state.onboardingWork} for the loop to review and merge`;
    }, async () => {
      const work = state.onboardingWork ? findOnboardingWork(await deps.work?.().catch(() => null), state.onboardingWork) : null;
      return !!work && !onboardingWait(work, deps.now()).closed;
    });

    const writeProfiles = async (): Promise<any> => {
      let report: any;
      if (existsSync(masterFile)) report = parseJson(await run('accounts', ['master', 'environments', '--apply']));
      const counts = report?.counts;
      if (counts) writtenProfiles = { workers: counts.workers ?? 0, reviewers: counts.reviewers ?? 0 };
      const refused = refusedCredentials(report);
      if (refused.length) throw new UpStop(`accounts: the control plane at ${await deps.serverUrl().catch(() => null) ?? 'its recorded address'} refuses ${refused.map(entry => entry.file).join(', ')} (${refused.map(entry => firstLine(entry.reason ?? 'refused', 500)).join('; ')}), so no worker profile can be written from it; a sign-in cannot fix this. Reissue this install's worker credentials, then rerun ${rerun()}`, upExitCodes.failed);
      if (!(counts?.loggedIn > 0)) return report ?? null;
      const settled = await settleWorkerCredentials(installDir).catch((error: any) => { throw new UpStop(`accounts: this install's record in ${installDir} cannot be read: ${firstLine(error, 400)}; rerun mainworks install --repo ${request.repository}${request.pushAuth ? ' --push-auth gh' : ''} --apply to rewrite it, then ${rerun()}`, upExitCodes.failed); });
      if (settled.missing.length) throw new UpStop(`accounts: ${settled.issued.length ? `issued ${settled.issued.join(', ')}, but ` : ''}this install's worker credentials are missing (${settled.missing.join(', ')}), and none can be regenerated here: the plane accepts only the tokens it was deployed with. Rerun mainworks install --repo ${request.repository}${request.pushAuth ? ' --push-auth gh' : ''} --apply to reissue them, then ${rerun()}`, upExitCodes.failed);
      if (!settled.issued.length) return report ?? null;
      note(`accounts: issued this install's worker credentials (${settled.issued.join(', ')}), so the profiles write makes a worker profile from each.`);
      return writeProfiles();
    };
    function refusedCredentials(report: any) {
      return (Array.isArray(report?.skipped) ? report.skipped as unknown[] : [])
        .filter((entry): entry is { file: string; reason?: string } => !!entry && typeof entry === 'object' && typeof (entry as any).file === 'string' && !/a profile already uses/.test(String((entry as any).reason)));
    }
    const accountIds: SetupItemId[] = ['account:worker', 'account:reviewer'];
    const awaitAccounts = async () => {
      for (;;) {
        let waited = false;
        await waitGreen(accountIds, true, async (pending, polls) => {
          waited = true;
          let report: any = null;
          if (profileMissing()) report = await writeProfiles();
          if (request.agent && polls > 0 && report?.counts?.loggedIn === 0) handoff('accounts')(`Sign in to an AI coding account for ${pending.map(id => id.slice('account:'.length)).join(' and ')}: approve its browser login on your device`, { url: setupUrl });
        }, 1);
        if (!waited) return;
        await writeProfiles();
        if (!profileMissing()) return;
      }
    };
    await step('accounts', async () => {
      await run('accounts', ['master', 'registry', 'propose', '--apply']);
      await writeProfiles();
      await awaitAccounts();
    });

    await step('harness', async () => {
      const applied = await run('harness', ['master', 'harness', request.master, '--apply']);
      const refusals = await deps.checkoutTrust?.(deps.root).catch(() => []) ?? [];
      if (refusals.length) throw new UpStop(`harness: ${checkoutTrustLine(refusals)}. Fix that, then rerun ${rerun()}`, upExitCodes.prerequisite);
      return applied;
    });

    const readLoopCode = async () => {
      if (!deps.loopCode) return null;
      const read = await deps.loopCode().then(answer => answer ?? 'no reading came back', (error: any) => firstLine(error, 400) || 'the reading was rejected');
      return typeof read === 'string' ? { error: read, reading: null } : { error: read.error, reading: read };
    };
    await deps.removeHeldCliPin?.();

    await step('master-loop', async () => {
      await cleanCli('master-loop');
      const read = await readLoopCode();
      if (read?.error) throw new UpStop(`master-loop: what the install's loop unit runs could not be read: ${read.error}; fix that, then rerun ${rerun()}`, upExitCodes.failed);
      const reading = read?.reading ?? null;
      const loopStale = reading?.loopStale ?? null;
      const rewriteLoop = !!loopStale && reading?.loopReplace !== 'restart';
      let rewrote: string | null = null;
      if (loopStale && deps.liftLoopPins) {
        const lifted = await deps.liftLoopPins().catch(error => { throw new UpStop(`master-loop: ${loopStale}, and lifting the pin that holds it there failed: ${firstLine(error, 500)}; rerun ${rerun()}`, upExitCodes.failed); });
        if (lifted.length) note(`master-loop: lifted ${lifted.join(' and ')}, so the unit starts this CLI instead; mainworks master recover --to SHA pins a release again.`);
      }
      if (loopStale && rewriteLoop) {
        const token = await deps.masterToken();
        if (!token) throw new UpStop(`master-loop: ${loopStale}, and no master credential is recorded here to rewrite the unit; run mainworks master init --token-stdin --replace-supervisor from this checkout, then rerun ${rerun()}`, upExitCodes.prerequisite);
        const init = parseJson(await run('master-loop', ['master', 'init', '--token-stdin', '--replace-supervisor'], { stdin: token }));
        rewrote = typeof init?.supervisor?.state === 'string' ? init.supervisor.state : null;
        if (rewrote === 'refused') throw new UpStop(`master-loop: the loop unit was not rewritten: ${String(init?.supervisor?.refused ?? 'the install refused it')}; rerun ${rerun()} once that is fixed`, upExitCodes.failed);
      }
      let fresh: string | undefined;
      if (state.reissue?.length) {
        const stopped = await (deps.stopLoop ?? (() => stopRecordedLoop(deps.root)))().catch((error: any) => { throw new UpStop(`master-loop: stopping the master loop before archiving its cursor failed: ${firstLine(error, 400)}; rerun ${rerun()}`, upExitCodes.failed); });
        const archived = await archiveRecordedCursor(deps.root);
        if (await recordedCursorExists(deps.root)) throw new UpStop(`master-loop: the master loop's cursor was written again after the loop stopped, so a loop still runs on the old database's cursor; stop it, then rerun ${rerun()}`, upExitCodes.failed);
        if (stopped.unit) await (deps.startUnit ?? (async (unit: string) => { await defaultChildRun('systemctl', ['--user', 'start', unit], { timeoutMs: 120_000 }); }))(stopped.unit);
        else await run('master-loop', ['master', 'restart']);
        fresh = archived ? `the loop started a fresh cursor; the old one (cycle ${archived.cycle}) is archived at ${archived.file}` : 'the loop started a fresh cursor';
        note(`Re-issued the coordinator and operator-agent credentials for the fresh database; ${fresh}.`);
      } else if (!(await checklist()).find(item => item.id === 'master-loop')?.done || (loopStale && rewrote !== 'updated' && rewrote !== 'created')) await run('master-loop', ['master', 'restart']);
      const refused = async () => {
        const reason = await deps.loopRefusal?.();
        if (reason) throw new UpStop(`master-loop: the master loop refuses to run: ${reason}`, upExitCodes.failed);
      };
      await waitGreen(['master-loop'], false, refused);
      if (loopStale) {
        let latest: LoopCodeReading | null = null;
        await pollUntil(machineWaitMs, async () => {
          latest = deps.loopCode ? await deps.loopCode().catch(() => null) : null;
          const current = latest && !latest.error ? latest : null;
          const reported = current && !current.loopStale ? current.loopCommit : null;
          if (!reported) return false;
          note(`master-loop: replaced ${loopStale}; the loop now runs ${current!.cli.root} at ${reported.slice(0, 12)}.`);
          return true;
        }, () => {
          const detail = !latest ? "the loop's code could not be read again"
            : latest.error ? `the loop's code read failed again: ${latest.error}`
            : latest.loopStale && (!latest.loopCommit || latest.loopCommit === latest.cli.commit) ? `the loop still runs other code: ${latest.loopStale}`
            : latest.loopCommit ? `it still reports ${latest.loopCommit.slice(0, 12)} instead of this checkout's ${latest.cli.commit ? latest.cli.commit.slice(0, 12) : 'commit'}` : 'its cursor records no commit';
          return new UpStop(`master-loop: ${loopStale}; the units were rewritten and restarted, but ${detail}; rerun ${rerun()}`, upExitCodes.failed);
        });
      }
      await refused();
      if (state.reissue?.length) { state.reissue = null; return fresh; }
      return loopStale ? `replaced: ${loopStale}` : undefined;
    });

    await waitGreen(last.map(item => item.id), true);
    if (state.onboardingWork) {
      let shown = '', lastWork: any = null;
      await pollUntil(humanWaitMs, async () => {
        lastWork = findOnboardingWork(await deps.work?.().catch(() => null), state.onboardingWork!);
        if (!lastWork) return false;
        onboarding = onboardingWait(lastWork, deps.now());
        if (onboarding.waitingFor.join() !== shown) { shown = onboarding.waitingFor.join(); deps.emit({ kind: 'onboarding', wait: onboarding }); }
        if (onboarding.closed) throw new UpStop(`onboarding: ${onboarding.key} was closed without merging, so the base branch lacks Mainworks's delivery workflows; publish them again, then rerun ${rerun()}`, upExitCodes.failed);
        if (onboarding.merged) { onboarding = { ...onboarding, waitingFor: [], merged: true }; return true; }
        return false;
      }, () => {
        const stuck = lastWork ? (lastWork.gates ?? []).filter((gate: any) => gate?.passed !== true)
          .map((gate: any) => `${gate.name}: ${(gate.reasons ?? []).join('; ')}`).join(', ') : 'the control plane has not answered';
        return new UpStop(`Still waiting for ${state.onboardingWork}${onboarding ? ` (it waits for ${onboarding.waitingFor.join(' and ')}, ${waitedFor(onboarding.waitedMs)} so far; ${stuck})` : ` (${stuck})`}; rerun ${rerun()} to resume`, upExitCodes.waiting);
      });
    }
    const base = await linkBase();
    const minted = base ? await mint() : null;
    signIn = minted && base ? setupAddress(base, signInAt(minted, base)) : null;
    const open = signIn ? `${signIn} (signs you in; works once, within 10 minutes)` : setupUrl ?? 'the dashboard';
    return result(true, upExitCodes.green, `Everything is green. Open ${open} and file what you want built.`);
  } catch (error) {
    if (!(error instanceof UpStop)) throw error;
    return result(false, error.exitCode, error.message);
  }

  function result(ok: boolean, exitCode: number, next: string): UpResult {
    return { ok, exitCode, herdrAttach, setupUrl, completed: [...state.completed], prompts, handoffs, checklist: last.map(({ id, done, line }) => ({ id, done, line })), onboarding, signIn, reachableUrl: state.tailnetUrl ?? null, next };
  }
}

/**
 * The `mainworks up` command: a run whose omitted --repo and --provider come from .graphyard/up.json,
 * and whose children a SIGINT or SIGTERM reaches (GY-1466).
 */
export async function upCommand(root: string, cliPath: () => Promise<string>, args: string[]): Promise<UpResult> {
  chooseInstallLayout(root); // GY-3711: the one install-time choice of names, before anything is written.
  const request = upRequestFromArgs(args, recordedUp(root));
  if (request.mergeToken !== undefined) {
    request.mergeToken = await readSecretFromStdin(10000);
    if (!request.mergeToken) throw new Error('--merge-token-stdin requires a nonempty token on stdin');
  }
  const refusal = await upUrlRefusal(root, request.url);
  if (refusal) throw new Error(refusal);
  const emit = (event: UpEvent) => console.error(request.agent ? JSON.stringify(event) : describeUpEvent(event));
  const dependencies = upDependencies(root, await cliPath(), request, emit);
  // Ctrl-C or SIGTERM stops the install child too, so nothing outlives the command on purpose.
  const release = forwardSignals(dependencies.children);
  return runUp(request, dependencies).finally(release);
}

export async function upUrlRefusal(root: string, url: string | null | undefined) {
  if (!url) return null;
  const recorded = String((await masterJson(root))?.url ?? '');
  let origin = recorded;
  try { origin = new URL(recorded).origin; } catch { /* compared as written */ }
  return !recorded || origin === url ? null
    : `--url ${url} is not the control plane this checkout's master is set up with (${recorded} in .graphyard/master.json), and master init accepts no other; omit --url to use ${recorded}`;
}

export function recordedUp(root: string): { repository: string; provider: string } | null {
  try {
    const state = JSON.parse(readFileSync(upStateFile(root), 'utf8'));
    if (state?.version !== 1 || typeof state.repository !== 'string' || typeof state.provider !== 'string') return null;
    return { repository: state.repository, provider: state.provider };
  } catch (error: any) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

export const upOptions = { 'merge-token-stdin': { type: 'boolean' }, 'push-auth': { type: 'string' }, 'base-branch': { type: 'string' }, port: { type: 'string' }, repo: { type: 'string' }, provider: { type: 'string' }, agent: { type: 'boolean' }, json: { type: 'boolean' }, lead: { type: 'string' }, master: { type: 'string' }, wait: { type: 'string' }, local: { type: 'boolean' }, url: { type: 'string' } } as const;

export function upRequestFromArgs(args: string[], recorded: { repository: string; provider: string } | null = null): UpRequest {
  const { values } = parseArgs({ args, options: upOptions, allowPositionals: false });
  if (values.local && values.provider !== undefined && values.provider !== 'local') throw new Error(`mainworks up --local means --provider local; it cannot be combined with --provider ${values.provider}`);
  const provider = values.local ? 'local' : values.provider;
  for (const [flag, given, kept] of [['--repo', values.repo, recorded?.repository], ['--provider', provider, recorded?.provider]] as const) {
    if (given !== undefined && kept !== undefined && given !== kept) throw new Error(`mainworks up ${flag} ${given} conflicts with ${kept}, which the run recorded in .graphyard/up.json resumes; omit ${flag} (or pass ${kept}) to resume it, or remove .graphyard/up.json to start over for ${given}`);
  }
  const repository = values.repo ?? recorded?.repository;
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Use mainworks up --repo OWNER/NAME [--provider compose|local | --local] [--agent]');
  const minutes = values.wait === undefined ? null : Number(values.wait);
  if (minutes !== null && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1_440)) throw new Error('Use --wait with whole minutes from 1 to 1440');
  const port = values.port === undefined ? null : Number(values.port);
  if (port !== null && (!Number.isSafeInteger(port) || port < 1 || port > 65_535)) throw new Error('Use --port with a port number from 1 to 65535');
  let url: string | null = null;
  if (values.url !== undefined) { try { url = serverOrigin(values.url); } catch { throw new Error('Use --url with the control plane\'s origin: HTTPS, or HTTP on loopback (such as http://127.0.0.1:4311); no credentials, query or path'); } }
  const pushAuth = values['push-auth'];
  if (pushAuth !== undefined && pushAuth !== 'gh') throw new Error('Use --push-auth gh');
  if (pushAuth && values['merge-token-stdin']) throw new Error('Choose one merge-writer credential: --push-auth gh (the gh login) or --merge-token-stdin (a fine-grained token)');
  return { repository, provider: provider ?? recorded?.provider ?? 'compose', agent: !!values.agent, master: values.lead ?? values.master ?? 'claude',
    ...(values['base-branch'] ? { baseBranch: values['base-branch'] } : {}), ...(port !== null ? { port } : {}), ...(minutes !== null ? { waitMs: minutes * 60_000 } : {}), ...(url ? { url } : {}), ...(values['merge-token-stdin'] ? { mergeToken: '' } : {}), ...(pushAuth ? { pushAuth: 'gh' as const } : {}) };
}

export async function mintSignIn(server: string, file: string | null, fetcher: typeof fetch = fetch, token = ''): Promise<string | null> {
  if (!token) token = await readToken(file) ?? '';
  if (token.length < 32) return null;
  const response = await fetcher(`${server.replace(/\/+$/, '')}/api/sign-in-links`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: '{}', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) return null;
  const link = await response.json() as { code?: string };
  return typeof link.code === 'string' ? `${server.replace(/\/+$/, '')}/#sign-in=${link.code}` : null;
}

/** Spend a host install's one-time claim (`SERVER/#claim=CODE`) for the admin credential it yields. */
export async function redeemSignInClaim(link: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const match = link.match(/^(https?:\/\/[^#]+?)[/]*#claim=([A-Za-z0-9_-]{16,200})$/);
  if (!match) return null;
  const response = await fetcher(`${match[1]}/api/signin/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: match[2] }), signal: AbortSignal.timeout(30_000) });
  if (!response.ok) return null;
  const { token } = await response.json() as { token?: string };
  return typeof token === 'string' && token.length >= 32 ? token : null;
}

export const onboardingFiles = ['AGENTS.md', '.gitignore', 'graphyard.json', onboardingCasePath] as const;
export { onboardingBranch };
export const onboardingRequiredFiles = ['AGENTS.md', 'graphyard.json'] as const;
export const mainworksGitIdentity = { GIT_AUTHOR_NAME: 'Mainworks', GIT_AUTHOR_EMAIL: 'mainworks@localhost', GIT_COMMITTER_NAME: 'Mainworks', GIT_COMMITTER_EMAIL: 'mainworks@localhost' } as const;

/** Publish onboarding files as one commit on `graphyard/onboarding` above the base tip using a scratch index. */
export async function publishOnboarding(root: string, repository: string, run: (program: string, args: string[], env?: Record<string, string>) => string, workflows: readonly string[] = []): Promise<{ commit: string } | null> {
  const child = (program: string, args: string[], env?: Record<string, string>) => {
    try { return run(program, args, env); } catch (error: any) { error.argv = [program, ...args]; if (typeof error?.stderr !== 'string') error.stderr = ''; throw error; }
  };
  const missing = [...onboardingRequiredFiles, ...workflows].filter(file => !existsSync(resolve(root, file)));
  if (missing.length) throw new Error(`publishOnboarding refuses: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing from ${root}; rerun mainworks init --scan --apply, then mainworks up`);
  const installId = installIdFor(repository);
  const record = await readInstallRecord(installDirectory(installId)).catch(() => null);
  const resolved = mergeWriterSettings(record?.pushAuth ? { mergeWriter: { pushAuth: record.pushAuth } } : {}, installId);
  const credential = resolved.pushAuth || existsSync(resolved.tokenFile ?? '') || existsSync(resolved.deployKeyFile ?? '') ? resolved : undefined;
  const remote = mergeWriterRemote(repository, credential), credentialEnvironment = credential ? pushEnvironment(resolved) : undefined;
  const base = record?.baseBranch ?? child('gh', ['repo', 'view', repository, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name']).trim();
  child('git', ['fetch', '--quiet', remote, base], credentialEnvironment);
  const baseCommit = child('git', ['rev-parse', 'FETCH_HEAD']).trim();
  const index = resolve(stateDirectory(root), `onboarding-index.${process.pid}`);
  await mkdir(dirname(index), { recursive: true });
  try {
    const env = { GIT_INDEX_FILE: index };
    child('git', ['read-tree', baseCommit], env);
    const present = [...new Set([...onboardingFiles, ...workflows])].filter(file => existsSync(resolve(root, file)));
    if (present.length) child('git', ['add', '--', ...present], env);
    const tree = child('git', ['write-tree'], env).trim();
    if (tree === child('git', ['rev-parse', `${baseCommit}^{tree}`]).trim()) return null;
    const global = (key: string) => { try { return String(child('git', ['config', '--global', key])).trim(); } catch { return ''; } };
    const [name, email] = [global('user.name'), global('user.email')];
    const dated = { ...env, ...mainworksGitIdentity, ...authorEnvironment(name && email ? { name, email } : null),
      GIT_AUTHOR_DATE: child('git', ['show', '-s', '--format=%cI', baseCommit]), GIT_COMMITTER_DATE: child('git', ['show', '-s', '--format=%cI', baseCommit]) };
    const commit = child('git', ['commit-tree', tree, '-p', baseCommit, '-m', 'Add Mainworks onboarding: coordination instructions, configuration and delivery workflows'], dated).trim();
    child('git', ['push', '--force', remote, `${commit}:refs/heads/${onboardingBranch}`], credentialEnvironment);
    return { commit };
  } finally { await rm(index, { force: true }); }
}

export function forwardSignals(children: Set<ChildProcess>, options: { exit?: (code: number) => void; graceMs?: number } = {}) {
  const exit = options.exit ?? (code => process.exit(code));
  let stopping = false;
  const handler = (signal: NodeJS.Signals) => {
    const code = 128 + (signal === 'SIGINT' ? 2 : 15);
    const live = [...children].filter(child => child.exitCode === null && child.signalCode === null);
    if (stopping) { for (const child of live) child.kill('SIGKILL'); return; }
    stopping = true;
    if (!live.length) return exit(code);
    let left = live.length;
    const force = setTimeout(() => { for (const child of live) child.kill('SIGKILL'); }, options.graceMs ?? 10_000);
    for (const child of live) {
      child.once('exit', () => { if (--left === 0) { clearTimeout(force); exit(code); } });
      child.kill(signal);
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, handler);
  return () => { for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, handler); };
}

export const ghLoginArgs = ['config', 'get', 'user', '-h', 'github.com'];
export function hostGithubLogin(): string | null {
  try { return execFileSync('gh', ghLoginArgs, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

export function upDependencies(root: string, cliPath: string, request: UpRequest, emit: (event: UpEvent) => void): UpDependencies & { children: Set<ChildProcess> } {
  const children = new Set<ChildProcess>();
  const serverUrl = async () => {
    if (request.url) return request.url;
    const recorded = String((await masterJson(root))?.url ?? '');
    if (recorded) return recorded;
    return (await readInstallRecord(installDirectory(installIdFor(request.repository))).catch(() => null))?.url ?? null;
  };
  const masterToken = async () => { const url = await serverUrl(); return url ? (await masterCredential(root, url))?.token ?? null : null; };
  const planeCall = async (path: string) => { const url = await serverUrl(), token = await masterToken(); return url && token ? planeRequest(url, token)(path) : null; };
  const childIn = (command: string, args: string[], input?: string, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => new Promise<{ code: number; stdout: string; stderr?: string }>(accept => {
    const child = spawn(command, args, { cwd: options.cwd ?? root, ...(options.env ? { env: options.env } : {}), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) child.stdin!.end(input);
    let stdout = '', stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    child.on('error', error => accept({ code: 1, stdout, stderr: String(error.message ?? error) }));
    child.on('close', code => accept({ code: code ?? 1, stdout, stderr }));
  });
  const loopCheckout = async () => {
    const recorded = (await masterJson(root))?.cliPath;
    return readCoordinatorCheckout(coordinatorCheckoutRoot(typeof recorded === 'string' && recorded ? recorded : cliPath));
  };
  return {
    root, emit, serverUrl, masterToken, children,
    gh: (args, input) => childIn('gh', args, input),
    git: args => childIn('git', args),
    installDirectory: () => installDirectory(installIdFor(request.repository)),
    controlPlaneAnswers: async () => {
      const url = await serverUrl();
      if (!url) return false;
      const response = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      return !!response?.ok && (await response.json().catch(() => null))?.ok === true;
    },
    npmCi: async cwd => {
      const argv = installArgv(packageManager(cwd));
      let install;
      try { install = containedInstall(cwd, argv); } catch (error: any) { return { code: 1, command: argv.join(' '), stderr: String(error?.message ?? error) }; }
      return { ...await childIn(install.command, install.args, undefined, { cwd, env: npmCiEnvironment() }), command: [install.command, ...install.args].join(' ') };
    },
    publishOnboarding: workflows => publishOnboarding(root, request.repository, (program, args, env) => execFileSync(program, args, { cwd: root, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env: { ...process.env, ...env } } : {}) }), workflows),
    cliCheckout: async () => { const checkout = await readCoordinatorCheckout(coordinatorCheckoutRoot(cliPath)); return { root: checkout.root, dirty: dirtyCheckoutPaths(checkout) }; },
    landlockAbi: readLandlockAbi,
    loopRefusal: async () => coordinatorCheckoutRefusal(await loopCheckout(), 'the master loop'),
    loopCode: async () => readLoopCode(root, { cliPath }),
    removeHeldCliPin: async () => removeHeldCliPin(loopCodeRoot(cliPath, root)),
    liftLoopPins: async () => liftLoopPins(root, { repository: request.repository }),
    fileOnboarding: async (commit, operatorTokenFile, requestId) => {
      const server = await serverUrl(), token = await readToken(operatorTokenFile);
      if (!server || !token) return null;
      return fileOnboardingWork({ server, token, commit, checks: await onboardingChecks(root), caseId: await onboardingFirstCase(root), host: hostname(), path: resolve(stateDirectory(root), 'onboarding'), requestId });
    },
    work: async () => (await planeCall('work-snapshot'))?.work ?? null,
    signIn: async (file, token) => { const url = await serverUrl(); return url ? mintSignIn(url, file, fetch, token) : null; },
    redeemClaim: claim => redeemSignInClaim(claim),
    tailnet: readTailnet, applyTailnet: applyTailnetCommand, machineDir: machineDirectory(),
    herdr: upHerdr(root, request.repository),
    operatorToken: readToken,
    sleep: ms => new Promise(accept => setTimeout(accept, ms)), now: () => Date.now(),
    cli: (args, options = {}) => new Promise((accept, reject) => {
      const child = spawn(process.execPath, [cliPath, ...args], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], ...(options.signal ? { signal: options.signal } : {}), env: { ...process.env, ...options.env, PATH: withLocalBin(process.env.PATH) } });
      children.add(child);
      child.on('exit', () => children.delete(child));
      let stdout = '', pending = '', stderr = '', firstStderr: string | undefined;
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => {
        pending += chunk;
        stderr = (stderr + chunk).slice(-64_000);
        const lines = pending.split('\n'); pending = lines.pop() ?? '';
        for (const line of lines) { if (firstStderr === undefined && line.trim()) firstStderr = line.slice(0, 4_000); if (!request.agent) process.stderr.write(`${line}\n`); options.onLine?.(line); }
      });
      child.on('error', reject);
      child.on('close', code => {
        if (pending) options.onLine?.(pending);
        if (firstStderr === undefined && pending.trim()) firstStderr = pending.slice(0, 4_000);
        accept({ code: code ?? 1, stdout, stderr, ...(firstStderr === undefined ? {} : { firstStderr }) });
      });
      child.stdin.end(options.stdin ?? '');
    }),
    credentialAnswers: async admin => { const url = await serverUrl(); return url ? recordedCredentialAnswers(root, url, fetch, admin) : []; },
    checkoutTrust: async checkout => {
      const config = await loadStoredMasterConfig(root).catch(() => null);
      if (!config?.hostId) return [];
      return (await planeCall('agent-registry/document').then(document => document ? checkoutTrustRefusals(checkout, document, config.hostId) : [], () => []));
    },
    status: () => planeCall('status'),
    supervise: async () => {
      let login: string | null = null;
      try { login = hostGithubLogin(); } catch { /* recorded without it */ }
      return { operatorLogin: (await recordSupervision(root, 'supervised', login)).operatorLogin };
    },
  };
}

export function upHerdr(root: string, repository: string, deps: HerdrHostDeps = hostHerdrDeps()): UpHerdr {
  const runHerdr = (args: string[]) => herdrSync(args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }, null);
  return {
    binary: () => ensureHerdrBinary(deps),
    server: async (binary, installId) => {
      const server = await ensureHerdrServer(deps, binary, null, installId);
      return { ...server, workspace: await ensureHerdrWorkspace(deps, binary, null, root, `graphyard-${installId}`) };
    },
    record: async workspace => { await recordHerdrWorkspace(root, workspace); },
    plugin: async () => {
      const url = (await herdrPluginBinding(runHerdr, undefined, installIdFor(repository)))?.url;
      return url ? { url, enabled: await herdrPluginEnabled(runHerdr) === true } : null;
    },
    enable: async () => {
      try { runHerdr(['plugin', 'enable', 'graphyard']); }
      catch (error: any) { throw new HerdrSetupFailure('plugin', `herdr plugin enable mainworks exited ${error?.status ?? 'abnormally'}: ${`${error?.stderr ?? ''}`.trim().split('\n').slice(-3).join(' ').slice(0, 300) || error?.message || 'no output'}`); }
    },
  };
}

/** One line a person reads for an event, as the interactive run prints it. */
export function describeUpEvent(event: UpEvent) {
  if (event.kind === 'step') return event.state === 'start' ? `→ ${event.step}` : `${event.state === 'done' ? '✓' : '·'} ${event.step}${event.detail ? `: ${event.detail}` : ''}`;
  if (event.kind === 'step-failed') return `✗ ${event.step}: ${event.detail}`;
  if (event.kind === 'waiting') return `\n${event.sentence}\n`;
  if (event.kind === 'onboarding') return !event.wait.waitingFor.length ? `· onboarding: ${event.wait.key}: ${event.wait.line}` : `· onboarding: ${event.wait.key} waits for ${event.wait.waitingFor.join(' and ')}, ${waitedFor(event.wait.waitedMs)} so far; the loop reviews and merges it`;
  if (event.kind === 'handoff') return `NEEDS YOU: ${event.sentence}${event.code ? ` (code ${event.code})` : ''}${event.url ? ` — ${event.url}` : ''}`;
  return event.text;
}
