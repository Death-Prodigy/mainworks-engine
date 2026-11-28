import { detectLoggedOut, runtimeResetTime } from './master/runtime-prompt.js';
import { foldObservations } from './model/registry-sessions.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { launchRecipe } from './harness.js';
import { isMiseShim, onSearchPath, realRuntimeBinary } from './runtime-binary.js';
import { runtimeAdapter, runtimeAdapters, reportedModel, providerUsageErrors, cursorLoginFile, cursorLoggedIn, accountHomeEnvironment } from './master/runtimes.js';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { NoHealthyAccountError, defaultQuotaCeilingPercent, agentEnvironmentRoot, checkAgentEnvironment, discoverAgentEnvironments, type AccountSkip, type AccountSkipCause, type EnvironmentHealth, type EnvironmentProbe } from './master/environments.js';
import { environmentKinds, type AgentEnvironment, type EnvironmentKind, type MasterConfig } from './master/profiles.js';
import { readCredentialFile } from './private-file.js';
import { masterConfinementVariable } from './master/confinement.js';
import { planModelUnused, smokeRegistryAccount } from './runner/roles.js';
import { checkEnvironmentFault, parseProbeFailure, wrongModel } from './model/account-quota.js';
import { fleetOrder, roleUnsupported } from './model/worker-preference.js';
import type { SmokeResult } from './runner/pi.js';
import { accountIneligibility, lastGoodUsage, windowHold, deriveAccountPlan, pinnedInstall, fleetRoles, liveSessions, roleLimit, proposedConcurrency, proposedRuntimeRoles, proposedRuntimes, rolePolicy, roleRuntimeKinds, roleRuntimeRefusal, smokeFailureDue, smokeTestedKinds, type AccountKey, type AgentRegistry, type RolePolicy, type FleetAccount, type FleetAccountInput, type FleetModel, type FleetRole, type FleetRoleName, type FleetRuntime, type FleetSession, type LaunchContract, type QuotaObservation, type RunOutcome, type SessionSkip, type SmokeObservation } from './model/registry.js';
import { hostAccountCheck, hostAccountUsage, recordHostAccountCheck, recordHostAccountUsage, withHostAccountUsageLock, clearEndedHostAccountSessions, clearHostAccountSession, hostAccountSessions, registerHostAccountSession } from './host-accounts.js';
import { defaultLoginHomeTokenFile, probeLoginHome, type LoginHomeReachability } from './login-home.js';
import { setting } from './setting.js';
;

/**
 * The executor's side of the agent registry (GY-91).
 *
 * Every launch asks the control plane which session to run: the executor reads the registry,
 * probes the logins that live on its own host, reports what it saw, and the control plane picks
 * the first eligible account of the role and records the choice. Nothing is cached between
 * actions beyond the probe's own short cache, so a registry change takes effect on the next
 * action with no restart and no file edit. Every role must be defined before it can launch.
 */
export type FleetConfig = Pick<MasterConfig, 'credentialFile'> & Partial<Pick<MasterConfig, 'url' | 'hostId' | 'run' | 'repository' | 'loginHome'>>;
export interface FleetProbe extends EnvironmentProbe { work?: string; /** Which runtimes a worker is tried on first (GY-1746). */ prefer?: 'fast' | 'strong'; /** Accounts this dispatch already failed to start a session on. */ exclude?: string[]; /** GY-3632: the one account to choose, when a rework goes back to its Builder's. */ only?: string; principal?: string; /** The proof group a producer launch answers, or a reviewer launch's review kind; one live session per group, not per item. */ group?: string; /** Replaces the HTTP client, for executors embedded beside the control plane and for tests. */ registry?: FleetClient;
  /** The runtime sessions Herdr lists on this host right now: a registry session whose runtime session is gone does not count toward its role (GY-190). */
  runtime?: RuntimeInventory;
  /** Runs the one-prompt smoke test of an account (GY-446); replaced by tests. */
  smoke?: (account: FleetLaunchAccount) => Promise<SmokeResult>;
  smokeTimeoutMs?: number;
  /** GY-4086: probes whether a remote login home is reachable; replaced by tests. */
  loginHomeProbe?: (target: string, host: string) => Promise<LoginHomeReachability> }
/** What Herdr listed on the executor's own host, and whether it could be read at all. */
interface RuntimeInventory { agents: { name?: string | null }[]; available: boolean }
/** The three calls an executor makes. */
export interface FleetClient {
  document(): Promise<AgentRegistry>;
  select(request: { role: FleetRoleName; host: string; work: string | null; group: string | null; principal: string | null; prefer?: 'fast' | 'strong'; exclude?: string[]; observations: { account: string; quota: QuotaObservation; smoke?: SmokeObservation }[]; /** GY-4086: whether the login home answered over the tailnet. */ loginHomeReachable?: { host: string; reachable: boolean; error?: string | null; factory?: string; factories?: string[] }; /** GY-4086: the install/factory requesting a session. */ factory?: string; /** Live sessions other installs on this host hold on its accounts (GY-3333). */ hostSessions?: { account: string; install: string; at: string }[] }): Promise<FleetSelection>;
  /** `outcome` is how a headless run on the session ended: with a result or without one (GY-446). */
  end(session: string, reason: string, outcome?: RunOutcome): Promise<void>;
  /** Report what the executor observed of its own host's accounts without asking for a session, as a hold is seen (GY-1573). */
  observe?(request: { host: string; observations: { account: string; quota: QuotaObservation }[]; loginHomeReachable?: { host: string; reachable: boolean; error?: string | null; factory?: string; factories?: string[] }; factory?: string }): Promise<unknown>;
}
export interface FleetSelection { selected: boolean; reason: string; skipped: SessionSkip[]; session: FleetSession | null; account: FleetAccount | null; runtime: FleetRuntime | null; model: FleetModel | null;
  /** The role's launch policy the choice was made under (GY-170); a server that predates it sends none, and the document's is used. */
  policy?: RolePolicy | null; revision: number }
/** GY-4086: session-owned handover details for an account whose login lives on a remote login home. */
export interface LoginHomeHandover {
  conversation?: string;
  url: string;
  host: string;
  account: string;
  home: string;
  tokenFile: string;
  sessionId: string;
  holder: string;
  factory?: string;
  homeVariable?: string | null;
}
/**
 * The account a launch runs on, as `accountLaunch` reads it: the login home, the registry's launch
 * contract, the model, and the role's launch policy, all from the registry revision it was chosen in.
 */
export interface FleetLaunchAccount { name: string; kind: string; home: string | null;
  /** Where the account's provider key is read from at launch, by reference (GY-446). */
  key?: AccountKey | null;
  /** GY-4086: present when this account's login is borrowed in memory from a remote login home by the session itself. */
  loginHome?: LoginHomeHandover;
  fleet: { runtime: string; contract: LaunchContract; model: string; modelId: string | null; session: string; reason: string;
  role?: FleetRoleName; policy?: RolePolicy; revision?: number } }

class FleetUnreachableError extends Error {
  /** The status and parsed body of the answer that came back, when one did (GY-1895), read structurally like a RefusedResponse's — a bare `answered 502` wording matches no plane-wide pattern. */
  constructor(message: string, public status?: number, public body?: unknown) { super(message); }
}
/**
 * A launch the registry refused only because its role is at its concurrency limit (GY-190). It is
 * not a fault of any account and not a decision to give up on: the launch waits for a slot, and the
 * loop makes it again on the first cycle after one frees.
 */
const roleAtCapacity = (reason: string) => /^role \S+ (?:is at its concurrency limit|already reserved for)\b/.test(reason);
/** The refusal's reason when `error` is a launch refused for its role's capacity, else null. (A tag, not a subclass: fleet.ts and master.ts import each other.) */
export const capacityRefusal = (error: unknown): string | null => { const tag = error instanceof Error ? (error as Error & { roleAtCapacity?: unknown }).roleAtCapacity : null; return typeof tag === 'string' ? tag : null; };

/**
 * Why the registry passed an account over, in the launcher's own three causes. Only a quota the
 * registry reads as spent is `exhausted`: a disabled, misplaced, unregistered or session-limited
 * account is something a master fixes in one command, and reporting it as spent would read as a
 * wait for a provider reset that never comes.
 */
const skipCause = (reason: string): AccountSkipCause =>
  /is not logged in/.test(reason) ? 'logged-out' : /quota is exhausted/.test(reason) ? 'exhausted' : 'unconfigured';

/**
 * One authenticated control-plane call for the host-side fleet workers: the coordinator credential
 * is read here, so a credential this host cannot read is the control plane being unaskable, not a
 * fleet decision. `httpFleetClient` and the connect-account worker (GY-409) both go through it.
 */
/**
 * How long a registry request may take. Registry writes (select, session end) run in a coordination
 * transaction and queue behind the global lock; on 2026-10-01 45 of 46 selects were abandoned at the
 * old 10 s bound while the server still completed them, so dispatches failed and the abandoned
 * selections left phantom live sessions (GY-1027 removes the queueing itself).
 */
export const fleetRequestTimeoutMs = 30_000;
export async function fleetRequest(config: Required<Pick<FleetConfig, 'url'>> & Pick<FleetConfig, 'credentialFile'>, path: string, init: { method?: 'GET' | 'POST'; body?: unknown; fetch?: typeof fetch; timeoutMs?: number; idempotencyKey?: string } = {}): Promise<any> {
  let token: string;
  try { token = await readCredentialFile(config.credentialFile); }
  catch (error) { throw new FleetUnreachableError(`The agent registry at ${config.url} cannot be asked: ${error instanceof Error ? error.message : 'the coordinator credential is unreadable'}`); }
  const body = init.body;
  let response: Response;
  try {
    const method = init.method ?? (body === undefined ? 'GET' : 'POST');
    response = await (init.fetch ?? fetch)(`${config.url}/api/${path}`, { method, signal: AbortSignal.timeout(init.timeoutMs ?? fleetRequestTimeoutMs),
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(method === 'POST' ? { 'Idempotency-Key': init.idempotencyKey ?? randomUUID() } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch (error) { throw new FleetUnreachableError(`The agent registry at ${config.url} is unreachable: ${error instanceof Error ? error.message : 'unknown reason'}`); }
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* a proxy page, not the control plane */ }
  if (!response.ok || parsed === null) throw new FleetUnreachableError(`The agent registry at ${config.url} answered ${response.status}${parsed?.error ? `: ${parsed.error}` : typeof parsed?.message === 'string' ? `: ${parsed.message}` : ''}`, response.status, parsed);
  return parsed;
}

export function httpFleetClient(config: Required<Pick<FleetConfig, 'url'>> & Pick<FleetConfig, 'credentialFile'>, fetcher: typeof fetch = fetch, timeoutMs = fleetRequestTimeoutMs): FleetClient {
  const call = (path: string, body?: unknown) => fleetRequest(config, path, { body, fetch: fetcher, timeoutMs });
  return { document: () => call('agent-registry/document'), select: request => call('agent-registry/select', request).catch(error => {
    // A control plane served before this coordinator rejects the fields it does not know (GY-1746, GY-3333); the selection is asked again in the older form.
    if (!(request.prefer || request.exclude?.length || request.hostSessions?.length) || !/answered 400/.test(error instanceof Error ? error.message : '')) throw error;
    const { prefer: _prefer, exclude: _exclude, hostSessions: _host, ...older } = request;
    return call('agent-registry/select', older);
  }), end: async (session, reason, outcome) => {
    // GY-3333: a registry session this executor ends frees the host-level record its launch took.
    clearHostAccountSession(session);
    await call(`agent-registry/sessions/${session}/end`, { reason, ...(outcome ? { outcome } : {}) });
  },
    observe: request => call('agent-registry/observe', request) };
}

// One failed read is not repeated for every launch of the same cycle.
const unreachable = new Map<string, { at: number; error: FleetUnreachableError }>();
const unreachableRetryMs = 30_000;

export type FleetRead = { managed: true; registry: AgentRegistry; client: FleetClient } | { managed: false; reason: string };
/** Whether the registry decides `role` for this executor, and the registry when it does. */
async function readFleet(config: FleetConfig, role: FleetRoleName, probe: FleetProbe = {}): Promise<FleetRead> {
  if (!probe.registry && (!config.url || !config.hostId)) return { managed: false, reason: 'this configuration names no control plane' };
  const client = probe.registry ?? httpFleetClient({ url: config.url!, credentialFile: config.credentialFile }, probe.fetch ?? fetch, probe.timeoutMs ?? fleetRequestTimeoutMs);
  const now = probe.now?.() ?? Date.now(), failed = probe.registry ? undefined : unreachable.get(config.url!);
  let registry: AgentRegistry;
  try {
    if (failed && now - failed.at >= 0 && now - failed.at < unreachableRetryMs) throw failed.error;
    registry = await client.document();
    if (!probe.registry) unreachable.delete(config.url!);
  } catch (error) {
    if (!(error instanceof FleetUnreachableError)) throw error;
    if (!probe.registry && error !== failed?.error) unreachable.set(config.url!, { at: now, error });
    throw error;
  }
  const roles = (registry.roles ?? []).map(entry => entry.name);
  if (!roles.includes(role)) return { managed: false, reason: registry.roles?.length ? `role ${role} is not configured in the agent registry` : 'the agent registry is empty' };
  return { managed: true, registry, client };
}

const builtinProbe = (runtime: FleetRuntime): EnvironmentKind | null =>
  runtime.launch.kind === 'pi' ? 'opencode'
  : (environmentKinds as readonly string[]).includes(runtime.launch.kind) ? runtime.launch.kind as EnvironmentKind
  : null;
/**
 * What this host can see of one account's login: Mainworks's own probe for the runtimes it can
 * read a login and a quota from, the contract's login file for any other runtime, and nothing
 * (unknown, which is launchable) when the account names no home.
 */
async function readAccount(account: FleetAccount, runtime: FleetRuntime, probe: EnvironmentProbe = {}, allAccounts: readonly FleetAccount[] = [account], model = account.model): Promise<{ quota: QuotaObservation; health: EnvironmentHealth | null }> {
  const home = account.credential.home, kind = builtinProbe(runtime);
  const unknown = { quota: { loggedIn: null, state: 'unknown' as const, usage: [], resetsAt: null, reason: null }, health: null };
  if (!home) return unknown;
  if (kind) {
    const planInfo = deriveAccountPlan(account, allAccounts);
    // A Pi account is read through the OpenCode probe's files only: `opencode auth list` knows nothing of Pi's login.
    const health = await checkAgentEnvironment({ name: account.name, kind, home, plan: planInfo.planId, declaredPlan: account.plan ?? null, keyFile: account.credential.key?.file, keyVariable: account.credential.key?.variable, model }, runtime.launch.kind === 'pi' ? { ...probe, opencodeAuth: null, opencodeModels: null } : probe);
    const resets = health.usage.map(entry => entry.resetsAt).filter((value): value is string => !!value).sort();
    // No Z.AI credential found for a Pi account is not proof it is logged out: Pi may hold another provider's login,
    // so the smoke test it gets before first selection decides, with Pi's own error (GY-515, GY-1158).
    if (runtime.launch.kind === 'pi' && !health.loggedIn) return { health, quota: { loggedIn: null, state: 'unknown', usage: [], resetsAt: null, reason: null } };
    // A logged-in account that is not ready (its model is unavailable) is held like a logged-out one, with its reason (GY-3414).
    return { health, quota: { loggedIn: health.loggedIn && health.quota !== 'exhausted' ? health.healthy : health.loggedIn, state: health.loggedIn ? health.quota : 'unknown', usage: health.usage.map(entry => ({ window: entry.window, percent: entry.percent, resetsAt: entry.resetsAt, ...entry.limitList ? { limitList: true } : {} })),
      resetsAt: health.quota === 'exhausted' ? resets.at(-1) ?? null : null, reason: (health.reason ?? (health.quota === 'unknown' && health.loggedIn ? health.note : null))?.slice(0, 500) ?? null, identity: health.identity, ...health.key ? { key: health.key } : {}, ...health.spend ? { spend: health.spend } : {} } };
  }
  if (!runtime.launch.loginFile) return unknown;
  const file = resolve(home, runtime.launch.loginFile), loggedIn = await access(file).then(() => true, () => false);
  return { health: null, quota: { loggedIn, state: 'unknown', usage: [], resetsAt: null, reason: loggedIn ? null : `${account.name} is not logged in: ${file} does not exist${runtime.launch.login ? `; log in with: ${runtime.launch.login.replaceAll('{home}', home)}` : ''}` } };
}

const liveLimitNotices = () => [...providerUsageErrors, ...runtimeAdapters().flatMap(adapter => adapter.limitNotices ?? [])];
/** One request per home in flight, shared across roles and registry revisions. */
const checksInFlight = new Map<string, Promise<QuotaObservation>>();
/** A held, broken or available account is checked live again within this interval, and a hold at its stated reset if sooner. */
export const accountCheckIntervalMs = 30 * 60_000;
/** When a live result is due to be checked again: within the interval, or at the hold's stated reset if sooner. */
export const nextLiveCheck = (quota: Pick<QuotaObservation, 'since' | 'resetsAt'>) =>
  Math.min(Date.parse(quota.since!) + accountCheckIntervalMs, quota.resetsAt ? Date.parse(quota.resetsAt) : Infinity);
export const needsSmoke = (account: FleetAccount, runtime: FleetRuntime, now = Date.now()) => account.enabled &&
  (account.quota.source === 'operator' || account.quota.state === 'exhausted' || account.quota.state === 'broken' || !!account.quota.session && !account.quota.since || account.quota.loggedIn === false || smokeTestedKinds.includes(runtime.launch.kind) && (!account.smoke || smokeFailureDue(account, now)));

/**
 * The one authority on an account's availability (GY-3555): a tiny request with precisely this account's launch login.
 * It passes (available), the provider refuses it with a limit notice (exhausted, until the reset that notice states), or
 * it fails otherwise (broken). Usage readings, worker output and notices only schedule it; nothing else sets quota.
 */
export async function checkAccountLive(account: FleetAccount, runtime: FleetRuntime, probe: FleetProbe = {}, model: string | null = null, usage: QuotaObservation['usage'] = [], ownKey?: string): Promise<QuotaObservation> {
  const home = account.credential.home, key = home ?? `${account.credential.host}/${account.name}`;
  const pending = checksInFlight.get(key);
  if (pending) return pending;
  const running = (async () => {
    const now = probe.now?.() ?? Date.now();
    const target: FleetLaunchAccount = { name: account.name, kind: runtime.launch.kind, home, key: account.credential.key,
      fleet: { runtime: runtime.name, contract: runtime.launch, model: account.model, modelId: model, session: 'smoke', reason: 'live account check' } };
    let result: SmokeResult;
    try { result = await (probe.smoke ?? (target => smokeRegistryAccount(target, { timeoutMs: probe.smokeTimeoutMs })))(target); }
    catch (error) { result = { ok: false, error: String(error) }; }
    // A request that reported a model other than the account's own is broken, naming both, passing or
    // failing (GY-3596): a failing OpenCode smoke reports the banner as its error (`build · big-pickle`, GY-3592).
    const wrong = wrongModel(reportedModel(runtime.launch.kind, result.output ?? result.error ?? ''), model);
    if (wrong) result = { ok: false, error: wrong };
    const parsed = result.ok ? null : parseProbeFailure(result.error, now, (text, at) => runtimeResetTime(text, runtime.launch.kind, at));
    // GY-3592: OpenCode answering on another model says the plan's model never ran, not that the plan is spent.
    const unused = !!parsed && planModelUnused(parsed.reason, model);
    const reason = parsed ? unused ? `${account.name}'s plan model ${model} was not used: OpenCode answered on another model` : parsed.reason : null;
    // The answer to a one-word prompt is the provider's alone, never an agent's prose, so any runtime's limit notice reads as one.
    const limited = !!parsed && !unused && (parsed.apiError === 'usage_limit_reached' || liveLimitNotices().some(notice => notice.test(parsed.reason)));
    const reset = limited ? parsed.resetsAt : null;
    const since = new Date(now).toISOString();
    // GY-3788: a failure from the check's own environment leaves the account's quota mark unchanged and records the fault.
    const fault = !result.ok && !limited && !unused ? checkEnvironmentFault(reason) : null;
    if (fault) {
      const { source: _source, observedAt: _at, observedBy: _by, ...previous } = account.quota;
      const quota: QuotaObservation = { ...previous, usage: usage.length ? usage : previous.usage, fault, ...(ownKey ? { key: ownKey } : {}) };
      if (home) recordHostAccountCheck(home, { key: account.credential.key ?? null, at: since, nextCheck: new Date(now + accountCheckIntervalMs).toISOString(), quota });
      return quota;
    }
    // A refusal that names no reset is held for one check interval, shown as reset unknown.
    const quota: QuotaObservation = { loggedIn: result.ok || !detectLoggedOut(reason ?? ''), state: result.ok ? 'available' : limited ? 'exhausted' : 'broken', usage, since,
      resetsAt: limited ? reset ?? new Date(now + accountCheckIntervalMs).toISOString() : null, reason, ...(limited ? { session: reset ? 'named' as const : 'guessed' as const } : {}), ...ownKey ? { key: ownKey } : {} };
    if (home) recordHostAccountCheck(home, { key: account.credential.key ?? null, at: since, nextCheck: new Date(nextLiveCheck(quota)).toISOString(), quota });
    return quota;
  })().finally(() => checksInFlight.delete(key));
  checksInFlight.set(key, running);
  return running;
}

/**
 * The one live-probe path shared by the loop's scheduled checks, `caretaker registry account probe`
 * and `master registry account check`.
 */
export function probeRegistryAccount(
  registry: Pick<AgentRegistry, 'models'>,
  account: FleetAccount,
  runtime: FleetRuntime,
  probe: FleetProbe = {},
  usage: QuotaObservation['usage'] = [],
  ownKey?: string,
): Promise<QuotaObservation> {
  const modelId = registry.models.find(model => model.name === account.model)?.id ?? null;
  return checkAccountLive(account, runtime, probe, modelId, usage, ownKey);
}

/** A provider usage read is shared by every install on the host and taken at most once in this interval per login home (GY-3500). */
const usageReadIntervalMs = 5 * 60_000;
/** The account's reading, from the host's record when one was taken within the interval on this login and key; otherwise one provider read, written back. */
async function readAccountShared(account: FleetAccount, runtime: FleetRuntime, probe: FleetProbe, allAccounts: readonly FleetAccount[], model: string | undefined, now: number): Promise<{ quota: QuotaObservation; health: EnvironmentHealth | null }> {
  const home = account.credential.home, key = account.credential.key ?? null;
  // A read with quota off, or one that must be fresh, never touches the shared record.
  if (!home || probe.quota === false || probe.cacheMs === 0) return readAccount(account, runtime, probe, allAccounts, model);
  const fresh = () => {
    const saved = hostAccountUsage(home), age = saved ? now - Date.parse(saved.at) : NaN;
    return saved && JSON.stringify(saved.key ?? null) === JSON.stringify(key) && age >= 0 && age < usageReadIntervalMs ? { quota: saved.quota, health: saved.health } : null;
  };
  return fresh() ?? withHostAccountUsageLock(home, async () => {
    const saved = fresh();
    if (saved) return saved;
    const reading = await readAccount(account, runtime, probe, allAccounts, model);
    try { recordHostAccountUsage(home, { key, at: new Date(now).toISOString(), ...reading }); } catch { /* the next read retries */ }
    return reading;
  });
}

export async function observeAccount(account: FleetAccount, runtime: FleetRuntime, probe: FleetProbe = {}, allAccounts: readonly FleetAccount[] = [account], model?: string): Promise<{ quota: QuotaObservation; health: EnvironmentHealth | null }> {
  const now = probe.now?.() ?? Date.now(), saved = account.credential.home ? hostAccountCheck(account.credential.home) : null;
  const cached = saved && JSON.stringify(saved.key ?? null) === JSON.stringify(account.credential.key ?? null) ? saved : null;
  // Preserve the confined master's unreadable-home rule: only the host executor can test these logins.
  const home = account.credential.home;
  if (home && await readdir(home).then(entries => !entries.length && !!setting(masterConfinementVariable), (error: NodeJS.ErrnoException) => error.code === 'EACCES'))
    return { quota: cached?.quota ?? { loggedIn: null, state: 'unknown', usage: [], resetsAt: null, reason: null }, health: null };

  if (!home && account.quota.since && nextLiveCheck(account.quota) > now) {
    const { source: _source, observedAt: _at, observedBy: _by, ...quota } = account.quota;
    return { quota, health: null };
  }

  // An operator or session signal after the last request asks for another request immediately.
  const signalled = (account.quota.source === 'operator' || !!account.quota.session && !account.quota.since)
    && (!cached || Date.parse(account.quota.observedAt ?? '') > Date.parse(cached.at));
  const ceiling = probe.ceilingPercent ?? defaultQuotaCeilingPercent;
  if (cached && !signalled && Date.parse(cached.nextCheck) > now) {
    if (cached.quota.state !== 'available') return { quota: cached.quota, health: null };
    const reading = await readAccountShared(account, runtime, probe, allAccounts, model, now);
    return { ...reading, quota: windowHold({ ...cached.quota, usage: lastGoodUsage(account, reading.quota, now), identity: reading.quota.identity, ...reading.quota.spend ? { spend: reading.quota.spend } : {} }, ceiling, now) };
  }
  const reading = await readAccountShared(account, runtime, { ...probe, ...(account.quota.loggedIn === false ? { cacheMs: 0 } : {}) }, allAccounts, model, now);
  const usage = lastGoodUsage(account, reading.quota, now);
  // A usage window at its ceiling, or a reading of exhausted, only asks for the live request; a
  // metering window never holds by itself. A window of the provider's own limit list does hold,
  // past even a passing request (windowHold, GY-3497): the provider stops sessions on that list.
  const spent = reading.quota.state === 'exhausted' || usage.some(window => window.percent >= ceiling && !!window.resetsAt && Date.parse(window.resetsAt) > now);
  if ((cached || signalled || spent || needsSmoke(account, runtime, now)) && !setting(masterConfinementVariable)) {
    const live = await checkAccountLive(account, runtime, probe, model ?? null, usage, reading.quota.key);
    return { ...reading, quota: windowHold({ ...live, ...(live.fault && live.loggedIn === null && reading.quota.loggedIn !== null ? { loggedIn: reading.quota.loggedIn } : {}), ...reading.quota.spend ? { spend: reading.quota.spend } : {} }, ceiling, now) };
  }
  return { ...reading, quota: windowHold({ ...reading.quota, usage }, ceiling, now) };
}

/**
 * The session a launch runs on, chosen by the control plane — or null when the registry does not
 * decide this role, and the caller launches from its local profile. A refusal is the same error a
 * profile without a healthy account raises, so callers that fail over between profiles still do.
 */
export async function selectFleetSession(config: FleetConfig, role: FleetRoleName, profile: { name: string; principal?: string }, probe: FleetProbe = {}) {
  const fleet = await readFleet(config, role, probe);
  if (!fleet.managed) throw new Error(`Role ${role} must be configured in the control-plane registry: ${fleet.reason}`);
  const host = config.hostId ?? 'unknown-host', { registry, client } = fleet;
  // Every enabled account on this host is observed, not only the role's own: any of them may serve a failover (GY-3092).
  const local = registry.accounts.filter(account => account.enabled && account.credential.host === host);
  const ceiling = probe.ceilingPercent ?? config.run?.quotaCeilingPercent;
  const observed = await Promise.all(local.map(async account => {
    const runtime = registry.runtimes.find(entry => entry.name === account.runtime);
    return runtime ? { account: account.name, ...await observeAccount(account, runtime, { ...probe, ceilingPercent: ceiling }, registry.accounts, registry.models.find(model => model.name === account.model)?.id ?? undefined) } : null;
  }));
  const observations: { account: string; quota: QuotaObservation; health: EnvironmentHealth | null; smoke?: SmokeObservation }[] = observed.filter((entry): entry is NonNullable<typeof entry> => !!entry);
  const now = probe.now?.() ?? Date.now();
  // Live sessions on a login home count across every install on this host.
  const install = config.repository ?? config.url ?? host;
  // A session the control plane ended on its own side (a sweep, a removed account) frees its record here too.
  clearEndedHostAccountSessions(install, new Set(liveSessions(registry).map(session => session.id)));
  const hostSessions: { account: string; install: string; at: string }[] = [];
  for (const observation of observations) {
    const home = local.find(account => account.name === observation.account)?.credential.home;
    if (!home) continue;
    try {
      for (const session of await hostAccountSessions(home)) if (session.install !== install) hostSessions.push({ account: observation.account, install: session.install, at: session.at });
    } catch { /* an unreadable record holds nothing */ }
  }
  const probedLoginHome = registry.loginHome && registry.loginHome.host !== host && (config.loginHome?.url ?? registry.loginHome.target)
    ? await (probe.loginHomeProbe ?? ((target, lhHost) => probeLoginHome(target, lhHost, { fetch: probe.fetch, factory: install })))(config.loginHome?.url ?? registry.loginHome.target!, registry.loginHome.host)
    : undefined;
  const loginHomeReachable = probedLoginHome ? { ...probedLoginHome, factory: install } : undefined;
  const chosen = await client.select({ role, host, work: probe.work ?? null, group: probe.group ?? null, principal: probe.principal ?? profile.principal ?? null, ...probe.prefer ? { prefer: probe.prefer } : {}, ...probe.exclude?.length || probe.only ? { exclude: [...probe.exclude ?? [], ...probe.only ? registry.accounts.filter(account => account.enabled && (account.credential.host === host || registry.loginHome?.host === account.credential.host)).map(account => account.name).filter(name => name !== probe.only) : []] } : {}, ...(loginHomeReachable ? { loginHomeReachable } : {}), ...(registry.loginHome ? { factory: install } : {}), hostSessions, observations: observations.map(({ account, quota, smoke }) => ({ account, quota, ...(quota.since && quota.state === 'available' && local.find(entry => entry.name === account)?.smoke?.result !== 'pass' ? { smoke: { result: 'pass' as const, reason: null } } : smoke ? { smoke } : {}) })) });
  const at = new Date(now).toISOString();
  const skipped: AccountSkip[] = chosen.skipped.map(entry => ({ at, role: role as AccountSkip['role'], profile: profile.name, environment: entry.account, reason: entry.reason, work: probe.work ?? null, cause: skipCause(entry.reason) }));
  if (!chosen.selected || !chosen.account || !chosen.runtime || !chosen.model || !chosen.session)
    throw Object.assign(new NoHealthyAccountError(`No healthy agent account for ${role} profile ${profile.name}: ${chosen.reason}`, skipped), roleAtCapacity(chosen.reason) ? { roleAtCapacity: chosen.reason } : {});
  // GY-4086: when the chosen account lives on a remote login home, hand the session its
  // login-home coordinates so the session itself borrows in memory, renews the lease, writes back
  // refreshed tokens, and releases the lease — surviving a planned Lead stop or restart.
  const isRemoteLoginHome = !!registry.loginHome && chosen.account.credential.host === registry.loginHome.host && chosen.account.credential.host !== host;
  let loginHomeInfo: LoginHomeHandover | undefined;
  if (isRemoteLoginHome && chosen.account.credential.home) {
    const lhUrl = config.loginHome?.url ?? registry.loginHome!.target;
    const lhTokenFile = config.loginHome?.tokenFile ?? setting('LOGIN_HOME_TOKEN_FILE') ?? defaultLoginHomeTokenFile();
    if (!lhUrl) {
      await client.end(chosen.session.id, `login home ${registry.loginHome!.host} has no target URL configured`).catch(() => {});
      throw new Error(`login home ${registry.loginHome!.host} has no target URL configured`);
    }
    if (!existsSync(lhTokenFile)) {
      await client.end(chosen.session.id, `login home token file ${lhTokenFile} is missing`).catch(() => {});
      throw new Error(`login home token file ${lhTokenFile} is missing; copy ~/.config/mainworks/login-home.token (mode 0600) from ${registry.loginHome!.host}`);
    }
    loginHomeInfo = {
      url: lhUrl,
      host: registry.loginHome!.host,
      account: chosen.account.name,
      home: chosen.account.credential.home,
      tokenFile: lhTokenFile,
      sessionId: chosen.session.id,
      holder: host,
      factory: install,
      homeVariable: chosen.runtime.launch.homeVariable ?? null,
    };
  }
  // GY-3333: this install's session on the account is registered beside the login home for as long
  // as it lives — every other install on the host counts it — and cleared when the session ends.
  // The kernel drops it if this process dies first, so a killed launcher leaks nothing.
  // For a remote login-home account, credential.home lives on the login home, not this host's disk.
  const record = !isRemoteLoginHome && chosen.account.credential.home
    ? await registerHostAccountSession(chosen.session.id, chosen.account.credential.home, { install, at, role, work: probe.work ?? null, account: chosen.account.name })
    : null;
  // `release` ends the selected session and says whether the registry was told: a caller that
  // cannot end it keeps its id, the only way to free the role's slot later.
  const policy = chosen.policy ?? rolePolicy(registry.roles.find(entry => entry.name === role));
  const account: FleetLaunchAccount = { name: chosen.account.name, kind: chosen.runtime.launch.kind, home: chosen.account.credential.home, key: chosen.account.credential.key ?? null,
    ...(loginHomeInfo ? { loginHome: loginHomeInfo } : {}),
    fleet: { runtime: chosen.runtime.name, contract: chosen.runtime.launch, model: chosen.model.name, modelId: chosen.model.id, session: chosen.session.id, reason: chosen.reason, role, policy, revision: chosen.revision } };
  return { account, health: observations.find(entry => entry.account === chosen.account!.name)?.health ?? null, skipped, selection: chosen, release: (reason: string, outcome?: RunOutcome) => { record?.clear(); return client.end(chosen.session!.id, reason, outcome).then(() => true, () => false); } };
}

/** Refresh due account checks before judging capacity, including accounts a previous hold
 * would otherwise prevent from ever reaching selection. No session is created by this read. */
export async function fleetRoleHealth(config: FleetConfig, role: FleetRoleName, probe: FleetProbe = {}) {
  let fleet: FleetRead;
  try { fleet = await readFleet(config, role, probe); } catch (error) { return { available: false, reason: error instanceof Error ? error.message : 'The agent registry is unreachable', accounts: [], running: null, failover: null }; }
  if (!fleet.managed) return null;
  const host = config.hostId ?? null, now = probe.now?.() ?? Date.now(), definition = fleet.registry.roles.find(entry => entry.name === role)!;
  const observations = await Promise.all(fleet.registry.accounts.filter(account => account.enabled && account.credential.host === host).flatMap(account => {
    const runtime = fleet.registry.runtimes.find(runtime => runtime.name === account.runtime);
    if (!runtime || !needsSmoke(account, runtime, now) && !(account.credential.home && hostAccountCheck(account.credential.home))) return [];
    return [(async () => ({ account: account.name, ...await observeAccount(account, runtime, probe, fleet.registry.accounts, fleet.registry.models.find(model => model.name === account.model)?.id ?? undefined) }))()];
  }));
  const install = config.repository ?? config.url ?? host ?? undefined;
  const lhTarget = config.loginHome?.url ?? fleet.registry.loginHome?.target;
  const probedLoginHome = fleet.registry.loginHome && host && fleet.registry.loginHome.host !== host && lhTarget
    ? await (probe.loginHomeProbe ?? ((target, lhHost) => probeLoginHome(target, lhHost, { fetch: probe.fetch, factory: install })))(lhTarget, fleet.registry.loginHome.host)
    : undefined;
  const loginHomeReachable = probedLoginHome ? { ...probedLoginHome, ...(install ? { factory: install } : {}) } : undefined;
  const factory = fleet.registry.loginHome && install ? install : undefined;
  if ((observations.length || loginHomeReachable || (factory && fleet.registry.loginHome?.host === host)) && fleet.client.observe && host) {
    await fleet.client.observe({ host, observations: observations.map(({ account, quota }) => ({ account, quota })), ...(loginHomeReachable ? { loginHomeReachable } : {}), ...(factory ? { factory } : {}) });
    foldObservations(fleet.registry, { host, observations, ...(loginHomeReachable ? { loginHomeReachable } : {}), ...(factory ? { factory } : {}) }, { actor: host, at: new Date(now).toISOString() });
  }

  const accounts = definition.accounts.map(name => {
    const account = fleet.registry.accounts.find(entry => entry.name === name);
    const reason = account ? accountIneligibility(fleet.registry, account, now, host, { expiredSmokeRetestable: true }) ?? roleRuntimeRefusal(fleet.registry, account, role) : `${name} is not a registered account`;
    return { environment: name, healthy: !reason, reason, quota: account?.quota.state ?? 'unknown', resetsAt: account?.quota.resetsAt ?? null };
  });
  const running = liveSessions(fleet.registry).filter(session => session.role === role).length;
  const full = running >= roleLimit(definition) ? `role ${role} is at its concurrency limit (${running} of ${roleLimit(definition)} live)` : null;
  // With none of its own accounts healthy, the role still launches when another registry account can serve it (GY-3092).
  const failover = definition.accounts.length && !accounts.some(account => account.healthy) ? fleetOrder(fleet.registry, definition, null).find(name => {
    const account = fleet.registry.accounts.find(entry => entry.name === name)!;
    return !accountIneligibility(fleet.registry, account, now, host, { expiredSmokeRetestable: true }) && !roleUnsupported(fleet.registry, definition, name);
  }) : undefined;
  const usable = !full && (accounts.some(account => account.healthy) || !!failover);
  return { available: usable, reason: usable ? null : full ?? `No eligible account for ${role}: ${accounts.map(account => account.reason).join('; ') || 'the role names no account'}`, accounts, running, failover: failover ?? null };
}

// ---------------------------------------------------------------------------
// Setup: discover what the host already has, and propose a registry from it.
// ---------------------------------------------------------------------------

export interface HostLogin { name: string; runtime: string; home: string | null; loggedIn: boolean | null; quota: EnvironmentHealth['quota']; reason: string | null; login: string | null; source: 'environment' | 'default-home' | 'executable'; /** A login whose credential is a Z.AI key. */ provider?: 'zai' }
const onPath = (executable: string) => { try { execFileSync('which', [executable], { stdio: 'ignore' }); return true; } catch { return false; } };

/**
 * The directory `program` is installed in on this host (GY-3090). A mise shim — a link to mise
 * itself, or anything in mise's `shims` directory — is resolved through `mise which`, so the
 * registry pins the real install and no launch depends on the user's global mise config.
 */
export function installDirectory(program: string): string | null {
  const found = onSearchPath(program);
  if (!found) return null;
  const real = realRuntimeBinary(program);
  return real !== program ? dirname(real) : isMiseShim(found) ? null : dirname(found);
}

/** A proposed runtime launched from its resolved install directory, with mise kept off every config. */
export function pinRuntime(runtime: FleetRuntime, install: (program: string) => string | null = installDirectory): FleetRuntime {
  const program = launchRecipe(runtime.launch.kind)?.program ?? runtime.launch.kind, directory = install(program);
  if (!directory) return runtime;
  const path = [directory, ...(process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').filter(entry => entry && entry !== directory)].join(':');
  const environment: Record<string, string> = { ...runtime.launch.environment, PATH: path, MISE_NO_CONFIG: '1' }, pinned = { ...runtime, launch: { ...runtime.launch, environment } };
  // GY-3592: the version mise is told to run is the one the PATH entry names, so the two never disagree.
  const version = pinnedInstall(pinned)?.version;
  if (version) environment[`MISE_${program.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_VERSION`] = version;
  return pinned;
}

/**
 * The agent CLIs already logged in on this host: every isolated environment under the agent
 * environment directory, each runtime's own default login home, and the executables of proposed
 * runtimes that keep their login somewhere Mainworks does not read (reported, never assumed).
 */
export async function discoverHostLogins(options: { directory?: string; home?: string; probe?: EnvironmentProbe; executables?: (name: string) => boolean } = {}): Promise<HostLogin[]> {
  // Discovery answers "what is logged in right now": never a cached look, and never the provider.
  const home = options.home ?? homedir(), probe = { quota: false, cacheMs: 0, ...options.probe };
  const environments = await discoverAgentEnvironments(agentEnvironmentRoot(options.directory));
  const found: HostLogin[] = [];
  const check = async (environment: AgentEnvironment, source: HostLogin['source']) => {
    const health = await checkAgentEnvironment(environment, probe);
    found.push({ name: environment.name, runtime: environment.kind, home: environment.home, loggedIn: health.loggedIn, quota: health.quota, reason: health.reason, login: health.login, source });
  };
  for (const environment of environments) await check(environment, 'environment');
  for (const kind of environmentKinds) {
    const location = runtimeAdapter(kind)!.home!.default(home);
    if (await loginAlreadyFound(found, kind, location)) continue;
    const name = found.some(entry => entry.name === kind) ? `${kind}-default` : kind;
    const health = await checkAgentEnvironment({ name, kind, home: location }, probe);
    // A default home nobody logged in to is not an account; an isolated environment is kept either way.
    if (health.loggedIn) found.push({ name, runtime: kind, home: location, loggedIn: true, quota: health.quota, reason: health.reason, login: null, source: 'default-home' });
  }
  // A runtime Mainworks has no probe of its own for (Pi) keeps each login in an `<runtime>-<letter>`
  // environment too; its readiness is only whether the contract's login file exists.
  for (const location of await runtimeEnvironments(agentEnvironmentRoot(options.directory))) {
    const loggedIn = await access(resolve(location.home, location.runtime.launch.loginFile!)).then(() => true, () => false);
    found.push({ name: location.name, runtime: location.runtime.name, home: location.home, loggedIn, quota: 'unknown', reason: loggedIn ? null : `${location.name} is not logged in`,
      login: loggedIn ? null : location.runtime.launch.login?.replaceAll('{home}', location.home) ?? null, source: 'environment' });
  }
  const has = options.executables ?? onPath;
  for (const runtime of proposedRuntimes) {
    if ((environmentKinds as readonly string[]).includes(runtime.name) || found.some(entry => entry.runtime === runtime.name) || !has(runtime.launch.kind)) continue;
    found.push({ name: runtime.name, runtime: runtime.name, home: null, loggedIn: null, quota: 'unknown', reason: null, login: runtime.launch.login, source: 'executable' });
  }
  // An OpenCode or Pi login holding a Z.AI key is proposed Z.AI's strong model (GY-3705).
  for (const login of found) {
    const loginFile = zaiStrongModels[login.runtime] && login.home && proposedRuntimes.find(runtime => runtime.name === login.runtime)?.launch.loginFile;
    if (!loginFile) continue;
    const auth = await readFile(resolve(login.home!, loginFile), 'utf8').then(text => JSON.parse(text) as Record<string, unknown>, () => null);
    if (auth && ['zai-coding-plan', 'zai', 'z.ai'].some(key => key in auth)) login.provider = 'zai';
  }
  return found;
}

/**
 * Whether `location` is a login discovery already found: the same path, or the same login file
 * through a compatibility symlink — `~/.claude` → an isolated environment's home, or
 * `~/.local/share/opencode` → the `opencode/` directory inside one (GY-2939). The named
 * environment keeps the login; the default-home alias would propose the same login a second
 * time, double-counting it in the fleet and splitting its quota observations.
 */
const loginAlreadyFound = async (found: HostLogin[], kind: EnvironmentKind, location: string) => {
  if (found.some(entry => entry.home === location)) return true;
  const loginFile = proposedRuntimes.find(runtime => runtime.name === kind)?.launch.loginFile;
  const credential = (home: string) => realpath(loginFile ? resolve(home, loginFile) : home).catch(() => null);
  const target = await credential(location);
  if (target === null) return false;
  for (const entry of found) {
    if (!entry.home || entry.runtime !== kind) continue;
    if (await credential(entry.home) === target) return true;
  }
  return false;
};

/** Environment directories of the proposed runtimes Mainworks has no probe of its own for: `pi`, `pi-a`, `pi-b`. */
async function runtimeEnvironments(directory: string) {
  const runtimes = proposedRuntimes.filter(runtime => !(environmentKinds as readonly string[]).includes(runtime.name) && runtime.launch.homeVariable && runtime.launch.loginFile);
  let entries: string[];
  try { entries = await readdir(directory); } catch { return []; }
  const found: { name: string; home: string; runtime: FleetRuntime }[] = [];
  for (const name of entries.sort()) {
    const runtime = runtimes.find(entry => new RegExp(`^${entry.name}(?:-[a-z0-9][a-z0-9_-]{0,30})?$`).test(name));
    if (!runtime) continue;
    const home = resolve(directory, name);
    if (await stat(home).then(entry => entry.isDirectory(), () => false)) found.push({ name, home, runtime });
  }
  return found;
}

/** Z.AI's strong model as each runtime names it. */
const zaiStrongModels: Partial<Record<string, FleetModel>> = Object.fromEntries([['opencode', 'zai-coding-plan/glm-5.4'], ['pi', 'zai/glm-5.4']].map(([runtime, id]) =>
  [runtime, { name: `${runtime}-glm-5.4`, id, cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong' as const, contextTokens: null, notes: 'Z.AI\'s strong model' } }]));

export interface FleetProposal { runtimes: FleetRuntime[]; models: FleetModel[]; accounts: FleetAccountInput[]; roles: FleetRole[] }
/**
 * A registry for what discovery found, merged onto what the control plane already holds: a
 * runtime per discovered CLI with its proposed launch contract, one model per runtime standing
 * for "the account's own default" (an operator names the real model and its cost afterwards),
 * one account per logged-in login on this host, and every role over those accounts in discovery
 * order. Nothing already registered is changed: existing runtimes, models, accounts and role
 * orders stand, and new accounts are appended to the roles that exist.
 */
export function proposeFleet(logins: HostLogin[], host: string, current: Pick<AgentRegistry, 'runtimes' | 'models' | 'accounts' | 'roles'> = { runtimes: [], models: [], accounts: [], roles: [] }, install?: (program: string) => string | null): FleetProposal {
  const usable = logins.filter(login => login.loggedIn !== false);
  const runtimes = [...new Set(usable.map(login => login.runtime))].filter(name => !current.runtimes.some(runtime => runtime.name === name))
    .flatMap(name => proposedRuntimes.filter(runtime => runtime.name === name)).map(runtime => install ? pinRuntime(runtime, install) : runtime);
  const known = (name: string) => current.runtimes.some(runtime => runtime.name === name) || runtimes.some(runtime => runtime.name === name);
  const modelName = (runtime: string) => `${runtime}-default`;
  const taken = new Set(current.accounts.map(account => account.name));
  const sameLogin = (login: HostLogin) => current.accounts.some(account => account.runtime === login.runtime && account.credential.host === host && account.credential.home === login.home);
  const accounts: FleetAccountInput[] = [];
  for (const login of usable.filter(entry => known(entry.runtime) && !sameLogin(entry))) {
    let name = login.name; for (let suffix = 2; taken.has(name); suffix++) name = `${login.name}-${suffix}`;
    taken.add(name);
    const used = current.accounts.find(account => account.runtime === login.runtime)?.model;
    const zai = login.provider === 'zai' ? zaiStrongModels[login.runtime]?.name : undefined;
    accounts.push({ name, runtime: login.runtime, model: used ?? zai ?? modelName(login.runtime), credential: { host, home: login.home }, enabled: true, maxSessions: null });
  }
  const models: FleetModel[] = [...new Set(accounts.map(account => account.model))].filter(name => !current.models.some(model => model.name === name))
    .map(name => Object.values(zaiStrongModels).find(model => model!.name === name) ?? ({ name, id: null, cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong' as const, contextTokens: null, notes: 'The account\'s own default model; name the real model, its cost and capability with master registry model set' } }));
  const kindOf = (name: string) => runtimes.find(runtime => runtime.name === name)?.launch.kind ?? current.runtimes.find(runtime => runtime.name === name)?.launch.kind ?? null;
  const serves = (account: FleetAccountInput, role: FleetRoleName) => {
    const capability = roleRuntimeKinds[role];
    // A role that can run only some runtimes is proposed only those accounts (GY-3093), whatever the runtime.
    if (capability) { const kind = kindOf(account.runtime); return !!kind && capability.includes(kind); }
    return proposedRuntimeRoles[account.runtime]?.includes(role) ?? true;
  };
  // The master role is proposed like the reviewer's (GY-2939): the same accounts in the same
  // preference order at concurrency 1, so a fresh install's loop can launch its master session
  // instead of failing every cycle until an operator names the account by hand.
  const roles: FleetRole[] = !accounts.length ? [] : fleetRoles.flatMap(name => {
    const added = accounts.filter(account => serves(account, name)).map(account => account.name);
    const existing = current.roles.find(role => role.name === name);
    if (existing) return [{ ...existing, accounts: [...existing.accounts, ...added.filter(account => !existing.accounts.includes(account))] }];
    return added.length ? [{ name, accounts: added, concurrency: proposedConcurrency[name] }] : [];
  });
  return { runtimes, models, accounts, roles };
}

// ---------------------------------------------------------------------------
// Connect an account from the UI (GY-409).
//
// The catalog below is everything the browser, the control plane and the host's
// executor agree on about the providers an operator can connect without a shell:
// what each one is called, whether it takes a pasted API key or the provider's
// own subscription login, which runtime and registry model its account runs,
// which file inside the login home holds its credential and what that file
// looks like, the login command whose output is relayed to the operator, and
// the one-line smoke prompt that decides whether the card turns healthy.
// Everything here is pure: the writes and spawns live in src/master/environments.ts.
// ---------------------------------------------------------------------------

/** A provider an operator connects from Settings › Agents. */
export interface ConnectProvider {
  /** Stable id on the wire (`connect.provider`). */
  id: string;
  /** The operator-facing name the UI shows. */
  label: string;
  /** `api-key` providers take a pasted key sealed to the agent host; `subscription` providers run their own login. */
  kind: 'api-key' | 'subscription';
  /** The registry runtime the account runs on. */
  runtime: string;
  /** The registry model the account runs; added when the registry lacks it, left alone when it has one. */
  model: string;
  /** The capability class the default role placement follows (GY-409 AC-4). */
  tier: 'strong' | 'fast';
  /** Path of the provider's own auth file inside the login home, for `api-key` providers. */
  authFile?: string;
  /** The provider's auth file content: what `key` becomes, laid over whatever the file already held. */
  authDocument?: (existing: Record<string, unknown>, key: string) => Record<string, unknown>;
  /** A settings file the runtime needs beside the key, laid over whatever it held — no credential in it. */
  settings?: { file: string; document: (existing: Record<string, unknown>) => Record<string, unknown> };
  /**
   * The provider's own login command for `subscription` providers, and the env variable that selects
   * the login home. `env` is laid over the host's environment (to keep a login from opening a
   * browser on the host). `pasteCode` marks a login that, after the sign-in, asks for the code the
   * provider's page shows to be pasted back: the card asks the operator for it and the host writes
   * it to the login's stdin.
   */
  login?: { command: string; args: string[]; envVariable: string; env?: Record<string, string>; pasteCode?: boolean };
  /** Path inside the login home whose presence means the login completed. */
  loginFile?: string;
  /** The one-line smoke prompt: what is run inside the login home to decide the card's health. */
  smoke: { command: string; args: string[]; envVariable: string };
  /** One line of UI help under the provider's picker entry. */
  help: string;
}

const smokePrompt = 'Reply with the single word: ok';

/** The providers Settings › Agents offers, in the order the picker shows them. */
export const connectProviders: readonly ConnectProvider[] = [
  {
    id: 'z.ai', label: 'z.ai (GLM 5.4 plan)', kind: 'api-key', runtime: 'opencode', model: 'opencode-default', tier: 'fast',
    authFile: 'opencode/auth.json',
    // OpenCode's auth entries are a union discriminated on `type`: without `type: 'api'` it
    // discards the entry, so the pasted key would never be used and the smoke would pass on
    // whatever other provider the host still had.
    authDocument: (existing, key) => ({ ...existing, 'zai-coding-plan': { ...(existing['zai-coding-plan'] as Record<string, unknown> | undefined ?? {}), type: 'api', key } }),
    // The smoke pins the provider and model, so "healthy" means this key answered.
    smoke: { command: 'opencode', args: ['run', '--model', 'zai-coding-plan/glm-5.3-flash', smokePrompt], envVariable: 'XDG_DATA_HOME' },
    help: 'Your z.ai coding-plan key, wrapped by OpenCode. Cheap-model accounts join research, approval and proofs.',
  },
  {
    id: 'pi-zai', label: 'Pi (z.ai key)', kind: 'api-key', runtime: 'pi', model: 'pi-default', tier: 'fast',
    // Pi's own auth document under PI_CODING_AGENT_DIR: one entry per provider, a key as `api_key`.
    authFile: 'auth.json',
    authDocument: (existing, key) => ({ ...existing, zai: { type: 'api_key', key } }),
    // A registry account launches `pi` with no provider flag, so the home names z.ai as its default.
    settings: { file: 'settings.json', document: existing => ({ ...existing, defaultProvider: 'zai', defaultModel: 'glm-5.4' }) },
    smoke: { command: 'pi', args: ['-p', '--no-session', '--provider', 'zai', '--model', 'glm-5.4', smokePrompt], envVariable: 'PI_CODING_AGENT_DIR' },
    help: 'Your z.ai coding-plan key, run by the Pi coding agent. Pi accounts join approval and proofs.',
  },
  {
    id: 'anthropic-api', label: 'Anthropic API', kind: 'api-key', runtime: 'claude', model: 'claude-default', tier: 'strong',
    authFile: 'settings.json',
    authDocument: (existing, key) => {
      const updated = { ...existing, env: { ...((existing.env ?? {}) as Record<string, unknown>), ANTHROPIC_API_KEY: key } };
      return updated;
    },
    smoke: { command: 'claude', args: ['-p', smokePrompt], envVariable: 'CLAUDE_CONFIG_DIR' },
    help: 'An Anthropic API key Claude Code bills to your API account.',
  },
  {
    id: 'openai-api', label: 'OpenAI API', kind: 'api-key', runtime: 'codex', model: 'codex-default', tier: 'strong',
    authFile: 'auth.json',
    authDocument: (existing, key) => ({ ...existing, OPENAI_API_KEY: key }),
    smoke: { command: 'codex', args: ['exec', smokePrompt], envVariable: 'CODEX_HOME' },
    help: 'An OpenAI API key Codex bills to your API account.',
  },
  {
    id: 'claude', label: 'Claude (subscription)', kind: 'subscription', runtime: 'claude', model: 'claude-default', tier: 'strong',
    // Claude Code signs in with `claude auth login` (`claude login` is a session whose prompt is
    // "login"). Off a terminal it prints the sign-in URL and waits on stdin for the code the
    // provider's page shows after the sign-in, so the operator pastes that code back on the card.
    login: { command: 'claude', args: ['auth', 'login'], envVariable: 'CLAUDE_CONFIG_DIR', pasteCode: true }, loginFile: '.credentials.json',
    smoke: { command: 'claude', args: ['-p', smokePrompt], envVariable: 'CLAUDE_CONFIG_DIR' },
    help: 'Your Claude subscription. Finish the sign-in in your own browser.',
  },
  {
    id: 'chatgpt', label: 'ChatGPT / Codex (subscription)', kind: 'subscription', runtime: 'codex', model: 'codex-default', tier: 'strong',
    // The device flow: a URL and a one-time code that work from any browser, where plain `codex
    // login` waits on a localhost callback only a browser on the agent host can reach.
    login: { command: 'codex', args: ['login', '--device-auth'], envVariable: 'CODEX_HOME' }, loginFile: 'auth.json',
    smoke: { command: 'codex', args: ['exec', smokePrompt], envVariable: 'CODEX_HOME' },
    help: 'Your ChatGPT plan, through the Codex CLI. Finish the sign-in in your own browser.',
  },
  {
    id: 'cursor', label: 'Cursor (subscription)', kind: 'subscription', runtime: 'cursor', model: 'cursor-default', tier: 'strong',
    // Without NO_OPEN_BROWSER the login opens a browser on the host; the card's URL is the only path.
    // GY-3329: the login also runs with XDG_CONFIG_HOME on the account home, so on a host with no
    // desktop keyring the sign-in lands at ACCOUNT_HOME/cursor/auth.json, where a confined session
    // reads it — never in the operator's own ~/.config.
    login: { command: 'agent', args: ['login'], envVariable: 'CURSOR_CONFIG_DIR', env: { NO_OPEN_BROWSER: '1' } }, loginFile: cursorLoginFile,
    smoke: { command: 'agent', args: ['-p', '--trust', smokePrompt], envVariable: 'CURSOR_CONFIG_DIR' },
    help: 'Your Cursor plan. Finish the sign-in in your own browser.',
  },
];

/** The provider a connect request names, or null when it names no known one. */
export const connectProvider = (id: string): ConnectProvider | null => connectProviders.find(entry => entry.id === id) ?? null;

/**
 * The roles a newly connected account joins by default, by capability (GY-409 AC-4): strong-model
 * accounts join worker and reviewer; cheap models (GLM, Flash-class) join research and the unit
 * producer. Every role listed that exists in the registry takes the account appended
 * to its failover order. `research` is the host's own (master.json) configuration, not a registry
 * role: the account joins it only once the host has made the account's Pi wrapper the research
 * command, and the host's result is what reports it — the card never claims a placement the
 * fleet cannot launch.
 */
export function connectDefaultRoles(tier: ConnectProvider['tier'], runtime?: string): readonly string[] {
  // Only a Pi account joins the worker role among the cheap ones: worker dispatch treats every other runtime as strong (GY-1746).
  return tier === 'fast' ? [...(runtime === 'pi' ? ['worker'] : []), 'producer'] : ['worker', 'reviewer'];
}

/**
 * The URL a provider's login printed, and the device or one-time code beside it, or nulls. Terminal
 * colour codes are stripped first (Codex colours its URL and code), a code is looked for only
 * outside URLs (Claude's carries `code=true`), and a code holds a digit, so prose such as "Paste
 * code here" or "device code authorization" is never read as one.
 */
export function parseLoginOutput(text: string): { url: string | null; code: string | null } {
  const plain = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
  const url = plain.match(/https?:\/\/[^\s"'<>]+/)?.[0] ?? null;
  const prose = plain.replace(/https?:\/\/[^\s"'<>]+/g, ' ');
  const code = [...prose.matchAll(/code\b(?:\s*is)?(?:\s*\([^)\n]*\))?[:\s]+([A-Za-z0-9][A-Za-z0-9-]{3,30})\b/gi)]
    .map(match => match[1]).find(candidate => /\d/.test(candidate)) ?? null;
  return { url, code };
}

/**
 * Start the provider's own login inside a fresh login home and relay what it prints (GY-409): the
 * URL and code reach the UI as soon as they appear, the login file's arrival ends the wait, and
 * the caller runs the smoke prompt before the card turns healthy. A login that asks for the code
 * its sign-in page shows (`pasteCode`) reads it on stdin: `answer` is polled once the URL is out,
 * and the first code it returns is written to the login once. The child is bounded: past the
 * window it is stopped and the failure is what the card shows.
 */
export async function relaySubscriptionLogin(provider: ConnectProvider, home: string, options: { login?: { command: string; args: string[] }; pollMs?: number; loginTimeoutMs?: number; onPrinted?: (printed: { url: string | null; code: string | null }) => unknown; answer?: () => Promise<string | null>; isCancelled?: () => Promise<boolean> } = {}): Promise<{ url: string | null; code: string | null; loggedIn: boolean; error: string | null }> {
  const login = options.login ?? { command: provider.login!.command, args: provider.login!.args };
  const pollMs = options.pollMs ?? 2_000, timeoutMs = options.loginTimeoutMs ?? 10 * 60_000;
  const file = resolve(home, provider.loginFile ?? '');
  // GY-3831: a logged-out Cursor home can already hold a profile-only cli-config.json ({});
  // wait for a real sign-in instead of treating that pre-existing file as login completion.
  // GY-4141: wait for a non-empty (and, for JSON login files, parseable) login file so the poll
  // never kills the login child with SIGTERM between file creation/truncation and write completion.
  const loginFileReady = () => readFile(file, 'utf8').then(text => {
    if (!text.trim()) return false;
    if (file.endsWith('.json')) JSON.parse(text);
    return true;
  }).catch(() => false);
  const seen = () => provider.runtime === 'cursor' ? cursorLoggedIn(home) : loginFileReady();
  return await new Promise(done => {
    let child: ReturnType<typeof spawn>;
    const pasteCode = !!provider.login!.pasteCode;
    // GY-3329: a cursor login also runs with XDG_CONFIG_HOME on the account home, so the sign-in
    // it writes is the one a confined session reads; other runtimes name no such variable.
    try { child = spawn(login.command, login.args, { env: { ...process.env, ...provider.login!.env, [provider.login!.envVariable]: home, ...accountHomeEnvironment(provider.runtime, home) }, stdio: [pasteCode ? 'pipe' : 'ignore', 'pipe', 'pipe'] }); }
    catch (error) { done({ url: null, code: null, loggedIn: false, error: `${login.command} could not be started: ${error instanceof Error ? error.message : 'unknown reason'}` }); return; }
    let text = '', found: { url: string | null; code: string | null } | null = null, settled = false;
    const finish = (result: { url: string | null; code: string | null; loggedIn: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit); clearInterval(polling); clearTimeout(settle);
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      done(result);
    };
    const printed = () => { found ??= parseLoginOutput(text); return found; };
    // The login blocks until the operator signs in, and the operator needs the URL to do that: hand
    // it on the moment it is printed (with the code, once both are out or the output settles).
    let announced = false, settle: ReturnType<typeof setTimeout> | undefined, lastAnnounced: { url: string | null; code: string | null } | null = null;
    const tell = () => {
      if (settled) return;
      const now = parseLoginOutput(text);
      if (!now.url && !now.code) return;
      clearTimeout(settle);
      const announce = () => { if (settled) return; found = parseLoginOutput(text); if (!announced || found.url !== lastAnnounced?.url || found.code !== lastAnnounced?.code) { announced = true; lastAnnounced = found; void Promise.resolve(options.onPrinted?.(found)).catch(() => {}); } };
      if (now.url && now.code) announce(); else settle = setTimeout(announce, 500);
    };
    const read = (chunk: Buffer) => { text += chunk.toString(); tell(); };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    const limit = setTimeout(() => finish({ ...(found ?? { url: null, code: null }), loggedIn: false, error: `${login.command} did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped` }), timeoutMs);
    // The pasted code goes to the login exactly once; a wrong one fails the login, and the card says so.
    let answered = !pasteCode || !options.answer, asking = false;
    child.stdin?.on('error', () => { /* the login exited before reading the code; its exit reports why */ });
    const ask = () => {
      if (answered || asking || !announced || settled) return;
      asking = true;
      void options.answer!().then(code => { if (code && !answered && !settled) { answered = true; child.stdin?.end(`${code.trim()}\n`); } }, () => {}).finally(() => { asking = false; });
    };
    const polling = setInterval(() => { if (settled) return; ask(); void seen().then(there => { if (there) finish({ ...(printed() ?? { url: null, code: null }), loggedIn: true, error: null }); }); void (options.isCancelled?.() ?? Promise.resolve(false)).then(cancelled => { if (cancelled) finish({ ...(printed() ?? { url: null, code: null }), loggedIn: false, error: 'The connect was cancelled' }); }, () => { /* a failed cancellation poll leaves the login running, as the answer poll does */ }); }, pollMs);
    limit.unref?.(); polling.unref?.();
    child.on('error', error => finish({ ...(printed() ?? { url: null, code: null }), loggedIn: false, error: `${login.command} failed: ${error instanceof Error ? error.message : 'unknown reason'}` }));
    child.on('close', status => { void seen().then(there => {
      if (there) return finish({ ...(printed() ?? { url: null, code: null }), loggedIn: true, error: null });
      // The login's own last word (a rejected code, an expired sign-in) is what the card shows.
      const last = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map(line => line.trim()).filter(Boolean).at(-1);
      finish({ ...(printed() ?? { url: null, code: null }), loggedIn: false, error: `${login.command} exited ${status ?? 'to a signal'} before the login file appeared${last ? `: ${last.slice(0, 300)}` : ''}` });
    }); });
  });
}

/**
 * The provider error an operator is shown, with the credential itself cut out: a provider that
 * echoes the pasted key back in an error message must not carry it onto a card, into history or
 * into a log line.
 */
export const redactKey = (text: string, key: string) => key.length > 8 ? text.split(key).join('[redacted]') : text;

