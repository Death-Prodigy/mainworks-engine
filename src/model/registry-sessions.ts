import { PRODUCT_NAME } from './product.js';
import type { Work } from './work.js';
import { fleetRoles, remoteRuntimeKinds, rolePolicy, roleRuntimeRefusal } from './registry.js';
import { allowanceHold, exhaustionEvidence, foldObservation, utcClock } from './account-quota.js';
import type { AccountSmoke, AgentRegistry, FleetAccount, FleetModel, FleetRefusal, FleetRoleName, FleetRuntime, FleetSession, LoginHome, ObservedQuota, RolePolicy, RunOutcome, SelectionRequest, SessionSkip } from './registry.js';
import { accountProvider, busyDifferentProvider, sameProviderFallback, sharedProviderSkip, type ReviewDiversity } from './review-diversity.js';
import { workerOrder, planSpreadOrder, fleetOrder, roleUnsupported } from './worker-preference.js';
import { deriveAccountPlan, groupAccountsByPlan, type FleetPlanView } from './provider-usage.js';
import { allowanceSentence } from './allowance.js';

/**
 * Which sessions of the agent registry are live, which accounts may take another, the choice an
 * action runs on, and the view status and the dashboard show. Everything here is pure over the
 * registry document; src/agent-registry.ts runs it inside the coordination transaction.
 */
const sessionHistoryLimit = 100;
export const refusalHistoryLimit = 20;
export const launchGraceMs = 5 * 60_000;
const reviewSessionMs = 2 * 3_600_000;
const producerSessionMs = 24 * 3_600_000;
const sessionCapMs = 48 * 3_600_000;
type SessionWork = Pick<Work, 'key' | 'lease' | 'autoDispatch' | 'stage'> & Partial<Pick<Work, 'sessions'>>;
/**
 * Whether a recorded session still occupies its account, and why not when it does not. Nothing
 * reports a session's end: the control plane already knows what each one was launched for, so a
 * worker session lives as long as its item's lease, a reviewer or producer session as long as the
 * request it answers stands. Every session is live
 * through a launch grace, because the claim or the request follows the choice.
 */
export function sessionEnded(session: FleetSession, work: SessionWork | undefined, now: number): string | null {
  if (session.endedAt) return session.endReason ?? 'ended';
  // A worker whose runtime already ended with no live lease left frees its reservation at once, so
  // the item's retry is not refused by its own dead attempt for the rest of the launch grace.
  if (session.role === 'worker' && work && !(work.lease && Date.parse(work.lease.expiresAt) > now) && work.sessions?.some(handle => handle.kind === 'implementation'
    && handle.state === 'finished' && (!session.principal || handle.principal === session.principal) && Date.parse(handle.endedAt ?? handle.updatedAt) >= Date.parse(session.selectedAt)))
    return `${work.key}'s implementation session finished`;
  const age = now - Date.parse(session.selectedAt);
  if (age < launchGraceMs) return null;
  if (age > sessionCapMs) return 'older than any session runs';
  // The master session (GY-898) names no work item by design: it holds its slot until the loop
  // that supervises it ends it (rotation), bounded only by the outer cap above — its own budget is
  // at most 12 hours — so a second host never reads the role as free while the pane still runs.
  if (session.role === 'master') return null;
  if (!work) return session.work ? `${session.work} is no longer an open work item` : 'the launch grace passed and the session names no work item';
  if (session.role === 'worker') {
    const lease = work.lease;
    if (!lease || Date.parse(lease.expiresAt) <= now) return `${work.key} holds no live lease`;
    return session.principal && lease.owner !== session.principal ? `${work.key} is leased to ${lease.owner}` : null;
  }
  if (session.role === 'reviewer') return (session.group === 'product' ? work.autoDispatch?.product : work.autoDispatch?.review)?.state === 'requested' && age <= reviewSessionMs ? null : `${work.key} has no standing review request`;
  return (work.autoDispatch?.producers ?? []).some(request => request.state === 'requested') && age <= producerSessionMs ? null : `${work.key} has no standing producer request`;
}

/** Close every session whose reason to exist has gone; returns the ones it closed. */
export function settleSessions(registry: AgentRegistry, work: readonly SessionWork[], at: string) {
  const now = Date.parse(at), byKey = new Map(work.map(item => [item.key, item])), closed: FleetSession[] = [];
  // A relaunch for the same work supersedes the session it replaces: a reviewer request of one kind
  // (code, product, post-merge) is answered by one session, a worker lease held by one, and a producer request group by one each.
  const open = registry.sessions.filter(session => !session.endedAt);
  for (const session of open) {
    let ended = sessionEnded(session, session.work ? byKey.get(session.work) : undefined, now);
    if (!ended && session.work && session.role !== 'producer') {
      const newer = open.find(other => other !== session && other.role === session.role && other.work === session.work
        && (session.role !== 'reviewer' || (other.group ?? null) === (session.group ?? null)) && Date.parse(other.selectedAt) > Date.parse(session.selectedAt));
      if (newer) ended = `superseded by the ${newer.account} session launched for ${session.work}`;
    }
    if (!ended && session.work && session.role === 'producer') {
      const standing = (byKey.get(session.work)?.autoDispatch?.producers ?? []).filter(request => request.state === 'requested').length;
      const newer = open.filter(other => other.role === 'producer' && other.work === session.work && Date.parse(other.selectedAt) > Date.parse(session.selectedAt)).length;
      if (standing > 0 && newer >= standing) ended = `superseded by newer producer sessions for ${session.work}`;
    }
    if (ended) { session.endedAt = at; session.endReason = ended; closed.push(session); }
  }
  const live = registry.sessions.filter(session => !session.endedAt), ended = registry.sessions.filter(session => session.endedAt);
  registry.sessions = [...ended.slice(-Math.max(0, sessionHistoryLimit - live.length)), ...live].sort((a, b) => Date.parse(a.selectedAt) - Date.parse(b.selectedAt));
  return closed;
}
/**
 * GY-4488: a reviewer or producer reservation for the item and role a new selection asks for, that
 * no running session handle registered before it backs, is a launch that failed before its session
 * started (a restart, a lost end request). It is ended so the request it held launches again,
 * instead of every relaunch being refused as `already reserved`. A launch registers its handle
 * before it reserves, so a launch in progress or a live session always has one; an item that
 * records no session of the kind gives no such evidence, and its reservation stands.
 */
export function endStaleReservations(registry: AgentRegistry, request: Pick<SelectionRequest, 'role' | 'work'> & Partial<Pick<SelectionRequest, 'group'>>, work: readonly SessionWork[], at: string) {
  if (!request.work || (request.role !== 'reviewer' && request.role !== 'producer')) return [];
  const kind = request.role === 'reviewer' ? 'review' : 'proof', handles = (work.find(item => item.key === request.work)?.sessions ?? []).filter(handle => handle.kind === kind);
  if (!handles.length) return [];
  const stale = liveSessions(registry).filter(session => session.role === request.role && session.work === request.work && (session.group ?? null) === (request.group ?? null)
    && !handles.some(handle => handle.state === 'running' && Date.parse(handle.startedAt) <= Date.parse(session.selectedAt)));
  for (const session of stale) { session.endedAt = at; session.endReason = `stale: no ${request.role} session of ${request.work} started under it, so its launch failed before the session started`; }
  return stale;
}
export const liveSessions = (registry: Pick<AgentRegistry, 'sessions'>) => registry.sessions.filter(session => !session.endedAt);

/**
 * The live sessions an incoming request replaces, before anything about limits is counted: one
 * session answers one review request, one holds one worker lease, one answers one producer proof
 * group. A relaunch for the same work is that same slot again, so a session whose launch failed,
 * whose runtime died, or whose head has been superseded must never refuse its own successor —
 * at a concurrency of 1 that deadlocks the role until the session's outer cap (two hours for a
 * reviewer, a day for a producer). `settleSessions` cannot see this, because it only ends a
 * session once a *newer* one exists, and at the limit the newer one is never created.
 *
 * A producer is superseded only within its own proof group, so the integration and manual groups
 * of one item still run side by side; a producer request that names no group supersedes nothing.
 */
export function supersededByRequest(registry: Pick<AgentRegistry, 'sessions'>, request: Pick<SelectionRequest, 'role' | 'work' | 'group'>): FleetSession[] {
  if (!request.work) return [];
  return liveSessions(registry).filter(session => session.role === request.role && session.work === request.work
    && (request.role !== 'producer' || (!!request.group && (session.group ?? null) === request.group))
    && (request.role !== 'reviewer' || (session.group ?? null) === (request.group ?? null)));
}

/**
 * How long after a failed smoke test the account's executor tests it again (GY-515): a provider
 * outage during the one prompt would otherwise keep a sound account out until an operator changed it.
 */
export const smokeRetestMs = 30 * 60_000;
/** The runtimes whose accounts are smoke-tested before a session is chosen on them: Pi's headless runs, and agy, whose interactive session waits silently at a missing login (GY-3108). */
export const smokeTestedKinds: readonly string[] = ['pi', 'agy'];
/**
 * Whether an account's failed smoke test is due for the retest its executor runs (GY-515): the age
 * rule `needsSmoke` applies. A due failure no longer bars a launch — the launch is what tests the
 * account again — but no session is chosen on it until a fresh pass is folded.
 */
export const smokeFailureDue = (account: FleetAccount, now: number) =>
  account.smoke?.result === 'fail' && now - Date.parse(account.smoke.at) >= smokeRetestMs;
const until = (iso: string | null) => iso ? ` until ${iso}` : '';
/**
 * Why an account cannot take a session right now, whatever role asks — null when it can. `host`
 * is the executor asking: an account is placed where its login lives, so every other host is
 * refused it. Without a host the placement is not judged (a report has no single asking host).
 *
 * `expiredSmokeRetestable` is the launch preflight's reading (fleetRoleHealth, GY-515): a Pi
 * account whose only fault is a smoke failure that has aged past `smokeRetestMs` may be launched
 * at, because that launch runs the retest. The session choice itself never passes the flag — it
 * refuses until the retest's fresh result is folded.
 */
export function accountIneligibility(registry: AgentRegistry, account: FleetAccount, now: number, host?: string | null,
  options: { expiredSmokeRetestable?: boolean; hostSessions?: { install: string; at: string }[] } = {}): string | null {
  if (!account.enabled) return `${account.name} is disabled`;
  if (!registry.runtimes.some(runtime => runtime.name === account.runtime)) return `${account.name} runs ${account.runtime}, which is not a registered runtime`;
  if (!registry.models.some(model => model.name === account.model)) return `${account.name} runs ${account.model}, which is not a registered model`;
  const onLoginHome = !!registry.loginHome && account.credential.host === registry.loginHome.host;
  if (onLoginHome && registry.loginHome!.reachable === false && (!host || host !== registry.loginHome!.host))
    return `${account.name}: login home unreachable (${registry.loginHome!.host})`;
  if (host && account.credential.host !== host && !onLoginHome) return `${account.name} is placed on ${account.credential.host}; this executor is ${host}`;
  if (account.quota.loggedIn === false && account.quota.reason?.startsWith(`${account.name} is not ready: `)) return account.quota.reason;
  if (account.quota.loggedIn === false) return `${account.name} is not logged in${account.quota.reason ? `: ${account.quota.reason}; checked again within 30 minutes` : ''}`;
  const pi = registry.runtimes.some(runtime => runtime.name === account.runtime && smokeTestedKinds.includes(runtime.launch.kind));
  if (account.smoke?.result === 'fail' && !(options.expiredSmokeRetestable && pi && smokeFailureDue(account, now))) return `${account.name} failed its smoke test${account.smoke.reason ? `: ${account.smoke.reason}` : ''}; it is tested again after ${smokeRetestMs / 60_000} minutes, or at once when the account is changed (master registry account set)`;
  if (account.quota.state === 'broken' && account.quota.reason?.startsWith('ran on ')) return `${account.name} is broken: it ${account.quota.reason}; checked again within 30 minutes`;
  if (account.quota.state === 'broken') return `${account.name} is broken: its live request failed${account.quota.reason ? ` (${account.quota.reason})` : ''}; checked again within 30 minutes`;
  if (exhaustionEvidence(account.quota, now)) {
    // A limit-list window's sentence already names its window and reset: one plain sentence, nothing twice (GY-3497).
    if (allowanceHold.test(account.quota.reason ?? '')) return `${account.name} quota is exhausted: ${account.quota.reason}`;
    return `${account.name} quota is exhausted${until(account.quota.resetsAt)}${account.quota.reason ? ` (${account.quota.reason})` : ''}`;
  }
  const running = liveSessions(registry).filter(session => session.account === account.name).length;
  // GY-3333: sessions other installs on this host hold on the same login home count toward the
  // account's own limit — one home serves at most its maxSessions sessions across every install.
  const foreign = options.hostSessions ?? [], holders = [...new Set(foreign.map(session => session.install))];
  if (account.maxSessions !== null && running + foreign.length >= account.maxSessions)
    return `${account.name} is at its session limit (${running + foreign.length} of ${account.maxSessions} live${foreign.length ? `, ${foreign.length} held by ${holders.length === 1 ? `the ${PRODUCT_NAME} install ${holders[0]}` : `the ${PRODUCT_NAME} installs ${holders.join(' and ')}`}` : ''})`;
  return null;
}

/**
 * How long an account is kept from a role after `unjudgedRunLimit` consecutive headless runs of
 * that role on it ended without a result (GY-446): a run that dies unjudged twice in a row is the
 * account failing, not the item, so the loop falls through to the role's next account.
 */
const unjudgedRunLimit = 2;
export const unjudgedHoldMs = 3_600_000;
/** Why an account is kept from one role right now, or null. */
function roleIneligibility(account: FleetAccount, role: FleetRoleName, now: number): string | null {
  const held = account.unjudged?.[role];
  if (!held?.until || Date.parse(held.until) <= now) return null;
  return `${account.name} is held from ${role} until ${held.until}: ${unjudgedRunLimit} consecutive ${role} runs on it ended without a result${held.reason ? ` (last: ${held.reason})` : ''}`;
}
/**
 * Record how one headless run of a session ended. A run with a result clears its account's count
 * for the role; one without adds to it, and the `unjudgedRunLimit`th in a row holds the account
 * from the role for `unjudgedHoldMs`. Returns whether anything changed.
 */
export function recordRunOutcome(registry: AgentRegistry, session: Pick<FleetSession, 'account' | 'role'>, outcome: RunOutcome, reason: string, at: string) {
  const account = registry.accounts.find(entry => entry.name === session.account);
  if (!account) return false;
  const held = account.unjudged?.[session.role];
  if (outcome === 'result') {
    if (!held) return false;
    delete account.unjudged![session.role]; return true;
  }
  // A run that started before the hold and ends unjudged during it leaves the hold as it is: the
  // account stays barred from the role for the whole hour, however many overlapping runs end.
  if (held?.until && Date.parse(held.until) > Date.parse(at)) return false;
  const runs = (held?.until ? 0 : held?.runs ?? 0) + 1;
  (account.unjudged ??= {})[session.role] = runs >= unjudgedRunLimit
    ? { runs: 0, until: new Date(Date.parse(at) + unjudgedHoldMs).toISOString(), reason: reason.slice(0, 300) }
    : { runs, until: null, reason: reason.slice(0, 300) };
  return true;
}
/**
 * End one session with the reason its executor gave, and record its run's outcome when it names
 * one. A session something else ended first (its runtime session gone, a relaunch) still takes its
 * run's outcome, once. Returns whether anything changed.
 */
export function endRegistrySession(registry: AgentRegistry, session: FleetSession, reason: string, outcome: RunOutcome | undefined, at: string) {
  const late = !!session.endedAt;
  if (late && (!outcome || session.outcome)) return false;
  if (!late) { session.endedAt = at; session.endReason = reason; }
  if (outcome) { session.outcome = outcome; recordRunOutcome(registry, session, outcome, reason, at); }
  return true;
}
/**
 * Fold what an executor observed about the accounts on its own host into the registry: each quota,
 * and each smoke test it ran. Returns whether anything an eligibility decision reads has changed.
 */
export function foldObservations(registry: AgentRegistry, request: Pick<SelectionRequest, 'host' | 'observations' | 'loginHomeReachable' | 'factory'>, context: { actor: string; at: string }) {
  let changed = false;
  if (registry.loginHome) {
    let nextReachable = registry.loginHome.reachable;
    let nextError = registry.loginHome.error ?? null;
    let checkedAt = registry.loginHome.checkedAt ?? null;
    const reported = new Set<string>(registry.loginHome.factories ?? []);
    if (request.loginHomeReachable && request.loginHomeReachable.host === registry.loginHome.host) {
      nextReachable = request.loginHomeReachable.reachable;
      nextError = nextReachable ? null : (request.loginHomeReachable.error ?? null);
      checkedAt = context.at;
      for (const name of request.loginHomeReachable.factories ?? []) reported.add(name);
      if (nextReachable && request.loginHomeReachable.factory) reported.add(request.loginHomeReachable.factory);
    }
    if (request.host === registry.loginHome.host && request.factory) {
      reported.add(request.factory);
    }
    const nextFactories = [...reported].sort();
    const prevFactories = registry.loginHome.factories ?? [];
    if (
      registry.loginHome.reachable !== nextReachable ||
      (registry.loginHome.error ?? null) !== nextError ||
      JSON.stringify(prevFactories) !== JSON.stringify(nextFactories)
    ) {
      registry.loginHome = {
        ...registry.loginHome,
        reachable: nextReachable,
        checkedAt,
        error: nextError,
        ...(nextFactories.length ? { factories: nextFactories } : {}),
      };
      changed = true;
    }
  }
  for (const observed of request.observations) {
    const account = registry.accounts.find(entry => entry.name === observed.account);
    // An executor only vouches for the logins on its own host.
    if (!account || account.credential.host !== request.host) continue;
    if (foldObservation(account, observed.quota, context)) changed = true;
    if (observed.quota.since && observed.quota.state === 'available' && account.smoke?.result === 'fail') { account.smoke = null; changed = true; }
    if (observed.smoke) { account.smoke = { result: observed.smoke.result, reason: observed.smoke.reason, at: context.at, by: context.actor }; changed = true; }
    // A passing smoke test answered on the account, so its agent's not-logged-in report no longer holds (GY-3441).
    if (observed.smoke?.result === 'pass' && account.quota.session === 'login' && account.quota.loggedIn === false) account.quota = { ...account.quota, loggedIn: null, session: undefined, reason: null };
  }
  return changed;
}

/** A usage window that resets within the hour with at least 30% of it unused (GY-3197): quota its account loses unless a session spends it now. */
function expiringWindow(account: FleetAccount, now: number) {
  return account.quota.usage.find(usage => usage.resetsAt && Date.parse(usage.resetsAt) > now && Date.parse(usage.resetsAt) - now <= 3_600_000 && usage.percent <= 70) ?? null;
}
/** The highest share any of an account's unreset usage windows shows (GY-3498); null with no reading. */
function highestWindow(account: FleetAccount, now: number): number | null {
  const usage = account.quota.usage.filter(window => !window.resetsAt || Date.parse(window.resetsAt) > now);
  return usage.length ? Math.max(...usage.map(window => window.percent)) : null;
}
/** At this share of its highest window an eligible account trails the role's accounts with room left (GY-3498). */
const nearAllowance = 80;
/** A choice past the role's own accounts (GY-3092): the role, the fleet account that serves it, and why each of the role's own was passed over. */
interface RoleFailover { role: FleetRoleName; account: string; reason: string }
export interface SessionChoice { account: FleetAccount; runtime: FleetRuntime; model: FleetModel; policy: RolePolicy; reason: string; skipped: SessionSkip[]; failover: RoleFailover | null }
export interface SessionRefusal { account: null; reason: string; skipped: SessionSkip[] }
/**
 * How many live sessions a role runs at once (GY-3285): the worker role's concurrency is per
 * account, so its accounts times its concurrency (an account's own cap is its maxSessions); every
 * other role's concurrency is its total.
 */
export const roleLimit = (role: { name: string; accounts: readonly string[]; concurrency: number }) => role.name === 'worker' ? role.accounts.length * role.concurrency : role.concurrency;
/**
 * The session an action runs on: the first account of the role, in the role's own order, whose runtime the role can run, that is
 * placed on the asking host, logged in, within quota and under its session limit, provided the
 * role itself is under its concurrency limit. Concurrent launches spread across provider plans
 * before any plan takes a second live session (GY-2943). For role reviewer with a known
 * implementer provider (GY-1496) the first such account on another provider is chosen; one only at
 * its session limit is waited for, and with none the first same-provider account serves with the
 * fallback recorded. Pure: the registry passed in already carries the executor's fresh
 * observations and only live sessions. With none of the role's own accounts usable, any other
 * registry account the role can run on serves, the choice naming the failover (GY-3092); the role
 * is refused only when no account in the registry can serve it.
 */
export function chooseSession(registry: AgentRegistry, request: Pick<SelectionRequest, 'role' | 'host'> & Partial<Pick<SelectionRequest, 'prefer' | 'exclude' | 'group' | 'work' | 'hostSessions'>>, now: number, diversity: ReviewDiversity | null = null): SessionChoice | SessionRefusal {
  const role = registry.roles.find(entry => entry.name === request.role && fleetRoles.includes(entry.name));
  if (!role) return { account: null, reason: `role ${request.role} is not configured in the agent registry`, skipped: [] };
  if (!role.accounts.length) return { account: null, reason: `role ${request.role} names no account`, skipped: [] };
  const running = liveSessions(registry).filter(session => session.role === role.name && (role.name !== 'master' || (session.group ?? null) === (request.group ?? null)));
  const limit = roleLimit(role);
  if (running.length >= limit) return { account: null, skipped: [],
    reason: role.concurrency === 0 ? `role ${role.name} is paused (concurrency 0)` : `role ${role.name} is at its concurrency limit (${running.length} of ${limit} live: ${running.map(session => `${session.account}${session.work ? ` on ${session.work}` : ''}`).join(', ')})` };
  const occupied = running.find(session => request.work && session.work === request.work
    && (request.role !== 'producer' && request.role !== 'reviewer' || (session.group ?? null) === (request.group ?? null)));
  if (occupied) return { account: null, skipped: [], reason: `role ${role.name} already reserved for ${occupied.work ?? occupied.principal}` };
  const skipped: SessionSkip[] = [], diverse = role.name === 'reviewer' ? diversity : null, others: SessionSkip[] = [], busy: SessionSkip[] = [], order = workerOrder(registry, role, request.prefer ?? null);
  let fallback: { account: FleetAccount; index: number; skip: SessionSkip } | null = null; const shared = new Set<SessionSkip>();
  const chosen = (account: FleetAccount, index: number, passed: SessionSkip[], note: string): SessionChoice => {
    // The role's policy names the model its sessions run, where it names one; else the account's own.
    const policy = rolePolicy(role), runtime = registry.runtimes.find(entry => entry.name === account.runtime)!;
    const model = registry.models.find(entry => entry.name === (policy.model ?? account.model)) ?? registry.models.find(entry => entry.name === account.model)!;
    const own = role.accounts.includes(account.name), passedOwn = passed.filter(entry => role.accounts.includes(entry.account));
    const failover = own ? null : { role: role.name, account: account.name, reason: passedOwn.map(entry => entry.reason).join('; ') || `role ${role.name}'s own accounts cannot serve it` };
    return { account, runtime, model, policy, skipped: passed, failover, reason: `${account.name} is the first eligible account for ${role.name} (${own ? `preference ${index + 1} of ${order.length}` : `failing over: none of the role's own ${role.accounts.length} accounts can serve it`}; ${running.length + 1} of ${limit} concurrent)${note}${passed.length ? ` — passed over ${passed.map(entry => entry.reason).join('; ')}` : ''}` };
  }; // the spread trails plans already holding a live session (GY-2943); a diverse reviewer's trial keeps GY-1496's order, which records its shared-provider passes itself; past the role's own accounts the fleet's fallback takes any account the preference leaves standing (GY-3092)
  // A role's own account whose window is about to reset with quota unused goes first, so that quota is spent before it is wasted (GY-3197).
  const expiring = new Map(order.flatMap(name => { const account = registry.accounts.find(entry => entry.name === name), window = account && expiringWindow(account, now); return window ? [[name, window] as const] : []; }));
  // Eligible accounts near their allowance trail those with room left, each group keeping the plan spread and the role's order (GY-3498).
  const near = new Map(order.flatMap(name => { const account = registry.accounts.find(entry => entry.name === name), peak = account && highestWindow(account, now);
    return account && peak != null && peak >= nearAllowance && !accountIneligibility(registry, account, now, request.host, { hostSessions: request.hostSessions?.filter(entry => entry.account === name) }) ? [[name, peak] as const] : []; }));
  const spread = diverse ? order : planSpreadOrder(registry, order), own = [...spread.filter(name => !near.has(name)), ...spread.filter(name => near.has(name))], trial = [...own.filter(name => expiring.has(name)), ...own.filter(name => !expiring.has(name))];
  for (const [, name] of [...trial, ...fleetOrder(registry, role, request.prefer ?? null)].entries()) {
    const account = registry.accounts.find(entry => entry.name === name);
    // GY-3333: the live sessions other installs on this host hold on the account count toward its limit.
    const foreign = request.hostSessions?.filter(entry => entry.account === name) ?? [];
    // An unsupported runtime stored before the refusal existed is passed over with its reason, never launched.
    const isBuilder = !!diverse?.account && name === diverse.account;
    const refusal = request.exclude?.includes(name) ? `${name} already failed to start a session under this dispatch`
      : isBuilder && !diverse?.provider ? `${name} built ${diverse!.work}`
      : account ? accountIneligibility(registry, account, now, request.host, { hostSessions: foreign }) ?? roleIneligibility(account, role.name, now) ?? roleRuntimeRefusal(registry, account, role.name) ?? roleUnsupported(registry, role, name) : `${name} is not a registered account`;
    const differs = !!diverse?.provider && !!account && accountProvider(registry, account) !== diverse.provider;
    if (refusal) {
      skipped.push({ account: name, reason: refusal });
      if (differs) others.push({ account: name, reason: refusal });
      if (differs && account!.maxSessions !== null && !accountIneligibility(registry, { ...account!, maxSessions: null }, now, request.host) && !roleIneligibility(account!, role.name, now) && !roleRuntimeRefusal(registry, account!, role.name)) busy.push({ account: name, reason: refusal });
      continue;
    }
    if (diverse?.provider && !differs) {
      const skip = sharedProviderSkip(name, diverse);
      skipped.push(skip);
      shared.add(skip);
      if (!isBuilder) fallback ??= { account: account!, index: order.indexOf(name), skip };
      continue;
    }
    if (isBuilder) { skipped.push({ account: name, reason: `${name} built ${diverse!.work}` }); continue; }
    const window = expiring.get(name), soon = window && order.indexOf(name) > 0 ? `; chosen first: its ${window.window} window resets at ${window.resetsAt} with ${100 - window.percent}% unused` : '';
    const room = near.size && !near.has(name) ? `; chosen for room left: ${[...near].map(([other, peak]) => `${other} at ${peak}%`).join(', ')} of its allowance trail${near.size === 1 ? 's' : ''}` : '';
    return chosen(account!, order.indexOf(name), skipped, `${soon}${room}${diverse?.provider ? ` on provider ${accountProvider(registry, account!)}, not the implementer's ${diverse.provider}` : ''}`);
  }
  if (diverse?.provider && busy.length) return { account: null, skipped, reason: busyDifferentProvider(role.name, diverse, busy) };
  for (const list of [skipped, others, busy]) list.sort((first, second) => { const a = order.indexOf(first.account), b = order.indexOf(second.account); return (a < 0 ? 1 : 0) - (b < 0 ? 1 : 0) || a - b; }); // the skips read in the role's own preference order, whatever the plan spread made of the trial, a fleet account that served no role trailing (GY-2943, GY-3092)
  if (fallback) return chosen(fallback.account, fallback.index, skipped.filter((entry, at) => at < skipped.indexOf(fallback!.skip) || !shared.has(entry)), `; ${sameProviderFallback(diverse!, others)}`);
  return { account: null, skipped, reason: `no eligible account for ${role.name}: ${skipped.map(entry => entry.reason).join('; ')}` };
}

export interface FleetAccountView {
  name: string; runtime: string; model: string; modelId: string | null; cost: FleetModel['cost'] | null; capability: FleetModel['capability'] | null;
  host: string; home: string | null; enabled: boolean; maxSessions: number | null; note: string | null;
  /** The provider plan this account draws on (GY-1121). */
  plan?: string;
  /** Every role that names the account, with its place in that role's order. */
  roles: { role: FleetRoleName; preference: number; of: number }[];
  liveSessions: { id: string; role: FleetRoleName; work: string | null; host: string; since: string }[];
  /** `exhausted` only with evidence that still holds, named in `evidence` with its reset; an exhausted reading without it is `unknown` (GY-3094). */
  quota: ObservedQuota['state']; evidence: string | null; loggedIn: boolean | null; usage: (Omit<ObservedQuota['usage'][number], 'readAt'> & { /** `last read <time>`: a window kept past a failed usage read (GY-3494). */ lastRead?: string })[]; resetsAt: string | null; observedAt: string | null; quotaSource: ObservedQuota['source'];
  /** When the account's own live request last answered (GY-3555); null when none has. */
  checkedLive?: string | null;
  /** Why it is held or broken, in the provider's own words from that request (or the operator's mark); null when available. */
  reason?: string | null;
  /** GY-3788: the live check's own environment fault, when the check failed on its own sandbox/home/alias rather than the provider; null otherwise. */
  fault?: string | null;
  /** What is left in one plain sentence (GY-3499): `about 24% of this week left, back Sun 22 Nov 05:00`, or `allowance not reported`. */
  allowance?: string;
  /** Why an unknown account shows no usage, in the probe's words: `this key reports no allowance` (GY-3495). */
  usageNote?: string | null;
  /** GY-3497: the extra-usage line the provider's answer gave when spend is enabled (`extra usage on: $3.21 of $10.00 used`); shown, never changed. */
  spend?: string | null;
  /** The hold's `resetsAt` is the bounded unknown-reset window, not a reset the provider named (GY-3302). */
  resetUnknown?: boolean;
  eligible: boolean;
  /** Why the account cannot take a session now; null when it can. */
  ineligible: string | null;
  /** GY-4086: whether this account's login lives on the configured login home. */
  loginHome?: boolean;
  /** GY-4086: which factories use this account's login. */
  factories?: string[];
  /** GY-4086: where sessions using this account can run (e.g. build machines vs Lead machine only). */
  runsOn?: string;
  /** Its last smoke test (GY-446); null until an executor has run one since the account last changed. */
  smoke: AccountSmoke | null;
  /** The roles it is held from after runs that ended without a result, and why. */
  held: { role: FleetRoleName; reason: string }[];
}
/**
 * What an account whose model names no concrete id runs (GY-3302): the runtime's own default, which
 * may be a free model with its own usage limit, so the provider and model actually used may be unknown.
 */
export const unspecifiedModel = (account: Pick<FleetAccountView, 'name' | 'runtime' | 'model' | 'modelId'>): string | null => account.modelId ? null
  : `${account.name} runs model ${account.model} with no model id, so runtime ${account.runtime} picks its own default model, which may be a free model with its own usage limit; the provider and model it actually runs may be unknown`;
export interface FleetRoleView { role: FleetRoleName; accounts: string[]; concurrency: number; /** Sessions the role runs at once (`roleLimit`). */ limit?: number; live: number; next: string | null; blocked: string | null; policy: RolePolicy }
export interface FleetView {
  revision: number; updatedAt: string | null; configured: boolean; host: string | null;
  /** GY-4086: the configured login home, when one is named. */
  loginHome?: LoginHome | null;
  runtimes: FleetRuntime[]; models: FleetModel[]; accounts: FleetAccountView[]; roles: FleetRoleView[];
  plans?: FleetPlanView[];
  sessions: FleetSession[]; refusals: FleetRefusal[]; lastMutation: AgentRegistry['lastMutation'];
  attention: string[];
}

/**
 * The registry as status and the dashboard show it: each account with its runtime, model, role
 * eligibility, live sessions, quota and reset time, and the reason it is ineligible when it is;
 * each role with the account its next action would run on, or what stops it.
 */
export function fleetView(registry: AgentRegistry, now: number, host: string | null = null): FleetView {
  registry = { ...registry, roles: registry.roles.filter(role => fleetRoles.includes(role.name)) };
  const live = liveSessions(registry);
  const accounts: FleetAccountView[] = registry.accounts.map(account => {
    const model = registry.models.find(entry => entry.name === account.model);
    const runtime = registry.runtimes.find(entry => entry.name === account.runtime);
    const runtimeKind = runtime?.launch.kind ?? account.runtime;
    const isLoginHome = !!registry.loginHome && account.credential.host === registry.loginHome.host;
    const factories = isLoginHome && registry.loginHome?.factories?.length ? registry.loginHome.factories : undefined;
    const runsOn = remoteRuntimeKinds.includes(runtimeKind) ? 'Lead and build machines' : isLoginHome ? 'Lead machines only (not build machines)' : `${account.credential.host} only (not build machines)`;
    const ineligible = accountIneligibility(registry, account, now, host);
    const planInfo = deriveAccountPlan(account, registry.accounts);
    // An account is reported exhausted only on evidence that still holds, and the report names it (GY-3094).
    const evidence = exhaustionEvidence(account.quota, now);
    return { name: account.name, runtime: account.runtime, model: account.model, modelId: model?.id ?? null, cost: model?.cost ?? null, capability: model?.capability ?? null,
      host: account.credential.host, home: account.credential.home, enabled: account.enabled, maxSessions: account.maxSessions, note: account.note ?? null,
      ...(isLoginHome ? { loginHome: true } : {}),
      ...(factories ? { factories } : {}),
      runsOn,
      plan: account.plan ?? planInfo.planName,
      roles: registry.roles.filter(role => role.accounts.includes(account.name)).map(role => ({ role: role.name, preference: role.accounts.indexOf(account.name) + 1, of: role.accounts.length })),
      liveSessions: live.filter(session => session.account === account.name).map(session => ({ id: session.id, role: session.role, work: session.work, host: session.host, since: session.selectedAt })),
      quota: evidence ? 'exhausted' : account.quota.state === 'exhausted' ? 'unknown' : account.quota.state, evidence, loggedIn: account.quota.loggedIn, usage: account.quota.usage.map(({ readAt, ...usage }) => readAt ? { ...usage, lastRead: `last read ${utcClock(readAt)}` } : usage), resetsAt: account.quota.resetsAt, observedAt: account.quota.observedAt, checkedLive: account.quota.since ?? null, reason: account.quota.state === 'available' ? null : account.quota.reason, fault: account.quota.fault ?? null, quotaSource: account.quota.source, resetUnknown: account.quota.session === 'guessed',
      allowance: allowanceSentence(account.quota.usage, now),
      usageNote: !evidence && account.quota.state !== 'available' && !account.quota.usage.length ? account.quota.reason : null,
      spend: account.quota.spend ?? null,
      eligible: !ineligible, ineligible, smoke: account.smoke ?? null,
      held: fleetRoles.flatMap(role => { const reason = roleIneligibility(account, role, now); return reason ? [{ role, reason }] : []; }) };
  });
  const roles: FleetRoleView[] = registry.roles.map(role => {
    const choice = host ? chooseSession(registry, { role: role.name, host }, now) : null;
    // Without an asking host, judge the stored accounts the way selection would, runtimes included.
    const servesHere = (name: string) => accounts.find(account => account.name === name)?.eligible && !roleRuntimeRefusal(registry, registry.accounts.find(account => account.name === name)!, role.name);
    const first = host ? choice?.account?.name ?? null : role.accounts.find(servesHere) ?? null;
    const running = live.filter(session => session.role === role.name).length;
    const blocked = host ? (choice!.account ? null : choice!.reason) : running >= roleLimit(role) ? `role ${role.name} is at its concurrency limit (${running} of ${roleLimit(role)} live)` : first ? null : `no eligible account for ${role.name}`;
    return { role: role.name, accounts: role.accounts, concurrency: role.concurrency, limit: roleLimit(role), live: running, next: blocked ? null : first, blocked, policy: rolePolicy(role) };
  });
  const unassigned = accounts.filter(account => !account.roles.length).map(account => `${account.name} serves no role; name it in a role or remove it`);
  const missing = registry.accounts.length ? fleetRoles.filter(name => !registry.roles.some(role => role.name === name)).map(name => name === 'master' || name === 'caretaker'
    ? `role ${name} is not configured; the durable loop launches no ${name} session until mainworks master registry role set ${name} ACCOUNT[,ACCOUNT…] --reason REASON names its accounts`
    : `role ${name} is not configured; its sessions launch from local profiles until it is`) : [];
  const checkFaults = accounts.filter(account => account.enabled && account.fault).map(account => `${account.name}: ${account.fault}`);
  const plans = groupAccountsByPlan({ accounts: registry.accounts }, now);
  return { revision: registry.revision, updatedAt: registry.updatedAt, configured: registry.roles.length > 0, host, ...(registry.loginHome ? { loginHome: registry.loginHome } : {}), runtimes: registry.runtimes, models: registry.models, accounts, roles, plans,
    sessions: registry.sessions.slice(-30), refusals: registry.refusals, lastMutation: registry.lastMutation,
    attention: [...roles.flatMap(role => roleAttention(role, live)), ...unassigned, ...missing, ...checkFaults] };
}

/**
 * What a blocked role raises as fleet attention (GY-950). A role at its concurrency limit whose
 * live sessions all carry work is waiting for a slot — each waiting item already names its own
 * dispatch wait — so it raises nothing. Only the sessions holding a slot with no work (a master
 * session never carries work, so it is always accounted for) are raised, by id, to be ended.
 */
function roleAttention(role: FleetRoleView, live: FleetSession[]): string[] {
  if (!role.blocked) return [];
  const limit = roleLimit({ name: role.role, accounts: role.accounts, concurrency: role.concurrency });
  if (!role.concurrency || role.live < limit) return [role.blocked];
  const idle = role.role === 'master' ? [] : live.filter(session => session.role === role.role && !session.work);
  return idle.length ? [`role ${role.role} is at its concurrency limit (${role.live} of ${limit} live) with ${idle.length} session${idle.length === 1 ? '' : 's'} carrying no work: ${idle.map(session => `${session.id} (${session.account})`).join(', ')}`] : [];
}
