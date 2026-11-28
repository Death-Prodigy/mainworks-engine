import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { capabilityTiers, fleetRoles, groupAccountsByPlan, looksLikeSecret, quotaStates, unspecifiedModel, type FleetAccountView, type FleetView, type RolePolicy } from '../../src/model/registry';
import { parseProbeFailure } from '../../src/model/account-quota';
import { formatAge } from '../../src/model/duration';
import { COMMAND_NAME } from '../../src/model/product';
import { sealForHost } from '../seal';
import type { Dashboard } from './dashboard';
import { accountStatus, backAt, chipTones, countdown, launchFailure, localTime, monthDay, plainReason, roleLabels, roleLaunch, unconfiguredRoles, type AccountStatus, type RoleLaunch } from '../agent-status';
import { MoreDetails, PageHeader, PageSection } from '../components/page-layout';

const when = (iso: string | null) => iso ? new Date(iso).toLocaleString() : '—';
const cost = (account: FleetAccountView) => account.cost && (account.cost.inputPerMTok !== null || account.cost.outputPerMTok !== null)
  ? `$${account.cost.inputPerMTok ?? '?'} in / $${account.cost.outputPerMTok ?? '?'} out per MTok` : 'cost not recorded';

/** A connect an operator made from this page, as the control plane reports it. */
export interface ConnectView {
  id: string; at: string; updatedAt: string; host: string; provider: string;
  state: 'pending' | 'claimed' | 'connecting' | 'waiting-login' | 'healthy' | 'failed' | 'cancelled';
  name: string | null; home: string | null; url: string | null; code: string | null;
  /** The login waits for the code its sign-in page shows (Claude Code), and whether it was sent. */
  awaitingCode?: boolean; answered?: boolean;
  error: string | null; detail: string | null; placement: string[] | null; worker: string | null;
}
export interface ConnectProviderView { id: string; label: string; kind: 'api-key' | 'subscription'; tier: string; help: string }
export interface ConnectHostView { host: string; publicKey?: string; registeredAt: string }

const openState = (state: ConnectView['state']) => state === 'pending' || state === 'claimed' || state === 'connecting' || state === 'waiting-login';
const stateText = (connect: ConnectView) => connect.state === 'waiting-login' ? 'Waiting for you to finish the sign-in'
  : openState(connect.state) ? 'Connecting…'
  : connect.state === 'healthy' ? 'Connected' : connect.state === 'failed' ? 'Failed' : 'Cancelled';

/**
 * The code a sign-in page shows, pasted back on the card: asked for only once the operator says
 * they have it, so the default view carries no field (GY-409 AC-1).
 */
function SignInCode({ connect, onAnswer }: { connect: ConnectView; onAnswer: (id: string, code: string) => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (connect.answered) return <p className="muted" data-connect-answered>Code sent; the host is finishing the sign-in.</p>;
  if (!asking) return <p>After signing in, the page shows a code. <button data-paste-code={connect.id} onClick={() => setAsking(true)}>Paste the code</button></p>;
  return <form className="grant-form" aria-label="Send the sign-in code" onSubmit={event => {
    event.preventDefault(); setBusy(true); setError('');
    onAnswer(connect.id, code).then(() => setCode(''), failure => setError((failure as Error).message)).finally(() => setBusy(false));
  }}>
    <label>The code the sign-in page shows<input type="password" name="code" autoComplete="off" required value={code} onChange={event => setCode(event.target.value)}/></label>
    {error && <p role="alert" className="amber">{error}</p>}
    <button disabled={busy || !code.trim()} data-send-code>Send the code</button>
  </form>;
}

/** One connect in flight or finished: what the provider's login printed, and why it failed when it did. */
export function ConnectCard({ connect, onCancel, onAnswer, onRetry, onRemove }: { connect: ConnectView; onCancel?: (id: string) => void; onAnswer?: (id: string, code: string) => Promise<void>; onRetry?: (connect: ConnectView) => void; onRemove?: (id: string) => void }) {
  return <div className="criterion" data-connect={connect.id} data-provider={connect.provider}>
    <strong className={connect.state === 'failed' ? 'amber' : undefined}>{connect.provider} · {stateText(connect)}{connect.name ? ` · ${connect.name}` : ''}</strong>
    {(connect.url || connect.code) && <p data-connect-login={connect.state}>{connect.state === 'waiting-login' ? 'Finish the sign-in in your own browser:' : 'Signed in'}{connect.url ? <> <a href={connect.url} rel="noreferrer">{connect.url}</a></> : null}{connect.url && connect.code ? ' · code ' : connect.code ? ' code ' : null}{connect.code ? <code data-connect-code>{connect.code}</code> : null}</p>}
    {connect.state === 'waiting-login' && connect.awaitingCode && onAnswer && <SignInCode connect={connect} onAnswer={onAnswer}/>}
    {connect.state === 'failed' && connect.error && <p role="alert" className="amber" data-connect-error>{connect.error}</p>}
    {connect.placement && <p className="muted" data-connect-placement>Joins by default: {connect.placement.join(', ')}</p>}
    <p className="muted">On {connect.host} · asked {when(connect.at)}</p>
    {openState(connect.state) && onCancel && <button data-cancel-connect onClick={() => onCancel(connect.id)}>Cancel</button>}
    {connect.state === 'failed' && onRetry && <button data-retry-connect title="Connect this provider again on this host" onClick={() => onRetry(connect)}>Retry</button>}
    {connect.state === 'failed' && onRemove && <button data-remove-connect title="Take this card off this page; the record stays in the ledger" onClick={() => onRemove(connect.id)}>Remove</button>}
  </div>;
}

/** One account as the registry sees it: what it runs, which roles it serves, what it is doing, and why it cannot launch when it cannot. */
// Whether a form carries a secret-shaped value in its launch data. The audit reason is prose, not launch data,
// so it may name a token prefix without being refused (GY-397).
export const pastesCredential = (form: FormData) => [...form.entries()].some(([name, value]) => name !== 'reason' && typeof value === 'string' && value.split(/[\s,]+/).some(looksLikeSecret));

/**
 * How old an account's quota reading may be before the fleet panel calls it an old probe
 * (GY-945): executors fold what they observe into the registry on every action, so on a working
 * fleet a reading is minutes old, and one that has stood for over an hour says nothing about a
 * wall the provider may have lifted since. The one freshness bound every reader applies.
 */
export const quotaStaleThresholdMs = 60 * 60_000;

/**
 * An account's probe health, for the fleet panel (GY-945): `failed` when its last smoke test
 * failed (the probe that proves the account works failed it), `stale` when its quota was never
 * observed or was observed longer than `quotaStaleThresholdMs` ago — an old reading, however
 * alarming it reads — and `fresh` otherwise. `text` is what the card shows beside the observation
 * time; every tone draws its own class, so an operator can tell a real wall from an old probe.
 */
export function probeStatus(account: Pick<FleetAccountView, 'observedAt' | 'smoke' | 'quotaSource'>, now: number): { tone: 'fresh' | 'stale' | 'failed'; text: string } {
  if (account.smoke?.result === 'fail') return { tone: 'failed', text: `probe failed${account.smoke.reason ? `: ${account.smoke.reason}` : ''}` };
  const verb = account.quotaSource === 'operator' ? 'marked' : 'observed';
  if (account.observedAt === null || !Number.isFinite(Date.parse(account.observedAt))) return { tone: 'stale', text: `quota never ${verb}` };
  const age = formatAge(account.observedAt, now);
  return Date.parse(account.observedAt) < now - quotaStaleThresholdMs
    ? { tone: 'stale', text: `old probe — quota ${verb} ${age} ago` }
    : { tone: 'fresh', text: `quota ${verb} ${age} ago` };
}

/** A usage window's reading with the reset the registry carries for it, when it carries one. */
export const usageText = (usage: FleetAccountView['usage']) => usage.map(entry => `${entry.window} ${entry.percent}%${entry.resetsAt ? ` (resets ${when(entry.resetsAt)})` : ''}`).join(', ');

export function AccountCard({ account, connect, onChangeRoles, now = Date.now() }: { account: FleetAccountView; connect?: ConnectView; onChangeRoles?: (account: string) => void; now?: number }) {
  const probe = probeStatus(account, now);
  const live = account.liveSessions.length;
  return <div className="criterion" data-account={account.name} data-probe={probe.tone}>
    <strong className={account.eligible ? undefined : 'amber'}>{account.name} · {account.runtime} · {account.model}{account.modelId ? ` (${account.modelId})` : ' (runtime default model)'}{ connect?.provider ? ` · ${connect.provider}` : '' } · {account.eligible ? 'eligible' : 'ineligible'}</strong>
    {account.ineligible && <p role="status" className="amber">Ineligible: {account.ineligible}</p>}
    {!account.modelId && <p className="amber" data-default-model>{unspecifiedModel(account)}</p>}
    <p>Roles: {account.roles.length ? account.roles.map(entry => `${entry.role} (${entry.preference} of ${entry.of})`).join(', ') : 'none'} · Live sessions: {live}{live ? ` — ${account.liveSessions.map(session => `${session.role}${session.work ? ` on ${session.work}` : ''} since ${when(session.since)}`).join('; ')}` : ''}{account.maxSessions !== null ? ` (limit ${account.maxSessions})` : ''}{onChangeRoles && <> <button data-change-roles={account.name} onClick={() => onChangeRoles(account.name)}>change</button></>}</p>
    <p>Quota: {account.quota}{account.usage.length ? ` — ${usageText(account.usage)}` : ''} · Resets: {account.resetUnknown ? `unknown (held until ${when(account.resetsAt)})` : when(account.resetsAt)} · Login: {account.loggedIn === null ? 'not observed' : account.loggedIn ? 'logged in' : 'logged out'} · Observed {when(account.observedAt)}{account.quotaSource === 'operator' ? ' (marked by an operator)' : ''} <span className={`probe ${probe.tone}`} data-probe={probe.tone}>{probe.text}</span></p>
    {account.spend && <p data-spend="extra-usage">{account.spend}</p>}
    {connect?.placement && <p className="muted">Joined by default: {connect.placement.join(', ')}</p>}
    <p className="muted">Capability: {account.capability?.tier ?? 'unknown'}{account.capability?.contextTokens ? ` · ${account.capability.contextTokens.toLocaleString()} token context` : ''} · {cost(account)} · Credential by reference: {account.home ?? 'the runtime\'s own default login'} on {account.host}{account.loginHome ? ' (login home)' : ''}{account.runsOn ? ` · Runs on: ${account.runsOn}` : ''}{account.enabled ? '' : ' · disabled'}</p>
  </div>;
}

/** A role's launch policy in one line: its flags, its tool allowlist and the model it runs. */
export const policyText = (policy: RolePolicy | undefined) => {
  const parts = [policy?.args.length ? `flags ${policy.args.join(' ')}` : 'no extra flags', policy?.tools.length ? `tools ${policy.tools.join(', ')}` : 'every tool the runtime allows', policy?.model ? `model ${policy.model}` : 'each account\'s own model'];
  return parts.join(' · ');
};

/** One account's status chip: its label, drawn in its tone, with the reason as its title. */
export const StatusChip = ({ status }: { status: AccountStatus }) =>
  <span className={`status-chip tone-${chipTones[status.chip]}`} title={status.reason} data-chip={status.chip}>{status.label}</span>;

type FleetPlan = NonNullable<FleetView['plans']>[number];

/** A plan's usage windows as compact bars, each window's reset in its title; unreported usage is a muted dash with the reason in its title (GY-1325). */
export function UsageBars({ plan }: { plan: FleetPlan | null }) {
  if (!plan || !plan.usage.reported || !plan.usage.windows.length)
    return <span className="usage-not-reported" data-not-reported title={plan?.usage.reason || `usage not reported${plan ? ` by ${plan.name}` : ''}`}>—</span>;
  return <span className="plan-usage" data-plan-usage={plan.name}>{plan.usage.windows.map(win =>
    <span key={win.window} className="usage-bar-container" data-window={win.window} title={`${win.window}: ${win.percent}% used${win.resetsAt ? `, resets ${when(win.resetsAt)}` : ''}`}>
      <span className="usage-window-label">{win.window}</span>
      <span className="usage-bar-track" role="progressbar" aria-valuenow={win.percent} aria-valuemin={0} aria-valuemax={100} aria-label={`${win.window} usage`}>
        <span className={`usage-bar-fill ${win.percent >= 90 ? 'danger' : win.percent >= 75 ? 'warn' : 'ok'}`} style={{ width: `${Math.min(100, Math.max(0, win.percent))}%` }}/>
      </span>
      <span className="usage-window-stats">{win.percent}%</span>
    </span>)}</span>;
}

/**
 * What the Why cell adds to the row (GY-1325): nothing for an idle account (its Roles cell says what
 * it is ready for) or one whose quota is spent until a known time (its Back and Usage cells say when
 * and how much), the live work for a working account, and otherwise the refusal, smoke failure or
 * ineligible reason as one short phrase (GY-3482) — `raw` keeps the full text for the cell's title.
 */
export function whyText(account: FleetAccountView, status: AccountStatus, fleet: Pick<FleetView, 'sessions'>, now: number): { text: string; raw: string } {
  if (status.chip === 'idle') return { text: '', raw: '' };
  if (status.chip === 'spent' && account.quota === 'exhausted') {
    const sentence = account.reason ? parseProbeFailure(account.reason, now).reason.replace(/[{}"]/g, '').trim() : '';
    const back = status.until ? backAt(status.until) : '';
    return { text: [sentence, back].filter(Boolean).join(' · ') || 'Limit reached', raw: '' };
  }
  if (status.chip === 'working') {
    const full = account.maxSessions !== null && account.liveSessions.length >= account.maxSessions;
    const text = `${account.liveSessions.map(session => `${session.role}${session.work ? ` on ${session.work}` : ''}`).join(', ')}${full ? ` (at its limit of ${account.maxSessions})` : ''}`;
    return { text, raw: '' };
  }
  const raw = status.chip === 'launch-failing' || status.chip === 'spent' ? launchFailure(account, fleet, now)?.reason ?? status.reason : status.reason;
  const text = plainReason(raw, status.chip === 'launch-failing' ? 'Launch failed' : 'Unavailable');
  return { text: text === 'Limit reached' && status.until ? `Limit reached · back ${monthDay(status.until)}` : text, raw: text === raw ? '' : raw };
}

/** Accounts read working, then idle, then out of work: failing, unavailable, spent, role-less, disabled. */
const statusOrder: AccountStatus['chip'][] = ['working', 'idle', 'launch-failing', 'unavailable', 'spent', 'not-configured', 'no-role', 'disabled'];
const spentDay = monthDay;
interface AccountRow { account: FleetAccountView; status: AccountStatus; plan: FleetPlan | null; shared: boolean }
interface RowGroup { plan: FleetPlan | null; rows: AccountRow[] }

/**
 * Every registry account as one table row (GY-1121, GY-1325): its usage windows in its own row when
 * its plan holds it alone, under one plan header row when a plan holds two or more. Rows read in
 * status order, and spent accounts back on the same day collapse into one summary row that opens
 * on click to their own rows.
 */
export function AccountsTable({ fleet, now }: { fleet: FleetView; now: number }) {
  const [opened, setOpened] = useState<string[]>([]);
  const plans = fleet.plans && fleet.plans.length > 0 ? fleet.plans : groupAccountsByPlan({ accounts: fleet.accounts }, now);
  const rank = (row: AccountRow) => statusOrder.indexOf(row.status.chip);
  const row = (account: FleetAccountView, plan: FleetPlan | null, shared: boolean): AccountRow => ({ account, status: accountStatus(account, fleet, now), plan, shared });
  const seen = new Set<string>();
  const groups: RowGroup[] = [];
  for (const plan of plans) {
    const accounts = plan.accounts.flatMap(name => fleet.accounts.find(entry => entry.name === name) ?? []);
    accounts.forEach(account => seen.add(account.name));
    if (accounts.length >= 2) groups.push({ plan, rows: accounts.map(account => row(account, plan, true)).sort((a, b) => rank(a) - rank(b)) });
    else groups.push(...accounts.map(account => ({ plan: null, rows: [row(account, plan, false)] })));
  }
  groups.push(...fleet.accounts.filter(account => !seen.has(account.name)).map(account => ({ plan: null, rows: [row(account, null, false)] })));
  groups.sort((a, b) => Math.min(...a.rows.map(rank)) - Math.min(...b.rows.map(rank)));
  // Consecutive single-account plans share one body; a shared plan keeps its own, under its header.
  const bodies: RowGroup[] = [];
  for (const group of groups) {
    const last = bodies.at(-1);
    if (!group.plan && last && !last.plan) last.rows.push(...group.rows);
    else bodies.push({ plan: group.plan, rows: [...group.rows] });
  }

  const accountRow = ({ account, status, plan, shared }: AccountRow, hidden = false) =>
    <tr key={account.name} data-account-row={account.name} data-status={status.chip} data-plan={plan?.name} hidden={hidden}>
      <th scope="row" data-label="Account">{account.name}</th>
      <td data-label="Status"><StatusChip status={status}/></td>
      {(() => { const why = whyText(account, status, fleet, now); return <td data-label="Why" className="why" title={why.raw || undefined}>{why.text || <span className="muted">—</span>}</td>; })()}
      <td data-label="Back">{status.until ? <time dateTime={status.until} title={status.until}>{localTime(status.until)} <small>{countdown(status.until, now)}</small></time> : '—'}</td>
      <td data-label="Usage">{shared ? <span className="muted" title={`shared with ${plan!.name}, shown above`}>plan</span> : <UsageBars plan={plan}/>}</td>
      <td data-label="Roles">{account.roles.map(entry => entry.role).join(', ') || '—'}</td>
      <td data-label="Login">{account.loginHome ? <span className="muted">Login home</span> : account.host}</td>
      <td data-label="Runs">{account.runtime} · {account.model}{account.runsOn?.includes('not build machines') ? <> <small data-runs-on={account.runsOn}>{account.loginHome ? account.runsOn : 'This machine only (not build machines)'}</small></> : null}</td>
    </tr>;
  // Spent accounts back on the same day: one summary row, then their own rows, hidden until it is opened.
  const bodyRows = (rows: AccountRow[]) => {
    const days = new Map<string, AccountRow[]>();
    for (const entry of rows) if (entry.status.chip === 'spent' && entry.status.until) { const day = spentDay(entry.status.until); days.set(day, [...(days.get(day) ?? []), entry]); }
    return rows.flatMap(entry => {
      const day = entry.status.chip === 'spent' && entry.status.until ? spentDay(entry.status.until) : null;
      const same = day ? days.get(day)! : [];
      if (!day || same.length < 2) return [accountRow(entry)];
      const open = opened.includes(day);
      const summary = same[0] === entry ? [<tr key={`spent:${day}`} className="spent-summary" data-spent-summary={day}><td colSpan={8}>
        <button type="button" aria-expanded={open} onClick={() => setOpened(list => open ? list.filter(entry => entry !== day) : [...list, day])}>
          <span className="status-chip tone-wait">{same.length} spent until {day}</span> · {same.map(entry => entry.account.name).join(', ')}
        </button></td></tr>] : [];
      return [...summary, accountRow(entry, !open)];
    });
  };

  return <div className="table-scroll"><table className="sessions-table compact-table agents-table" aria-label="Accounts at a glance"><thead><tr>{['Account', 'Status', 'Why', 'Back', 'Usage', 'Roles', 'Login', 'Runs'].map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
    {bodies.map((body, index) => <tbody key={body.plan?.id ?? `accounts-${index}`} data-plan-group={body.plan?.name}>
      {body.plan && <tr className="plan-header-row" data-plan={body.plan.name}><th colSpan={8} className="plan-header">
        <span className="plan-header-content"><span className="plan-name" data-plan-name={body.plan.name}>{body.plan.name}</span><UsageBars plan={body.plan}/></span>
      </th></tr>}
      {bodyRows(body.rows)}
    </tbody>)}
  </table></div>;
}

/** One role's row (GY-3482): ready or running on its account, or waiting with why and until when; the full verdict in its title. */
export function roleLine(launch: RoleLaunch): string {
  const label = roleLabels[launch.role] ?? launch.role;
  if (launch.state === 'ready' || launch.state === 'running') return `${label} · ${launch.state} (${launch.account})`;
  return `${label} · waiting: ${launch.short}${launch.nextAt ? ` until ${monthDay(launch.nextAt)}` : ''}`;
}

/** Per role, one row (GY-978 AC-2, GY-3482). A missing caretaker is one row too: the loop skips it (GY-3593). */
export function RoleLaunches({ fleet, now }: { fleet: FleetView; now: number }) {
  const caretaker = unconfiguredRoles(fleet).some(entry => entry.role === 'caretaker');
  return <ul className="role-launches">{fleet.roles.map(role => roleLaunch(role, fleet, now)).map(launch =>
    <li key={launch.role} data-role-launch={launch.role} data-can-launch={launch.canLaunch ? 'yes' : 'no'} title={launch.text} className={launch.state === 'blocked' ? 'amber' : undefined}>{roleLine(launch)}</li>)}
    {caretaker && <li data-role-launch="caretaker" title={`Not configured: caretaker — run ${COMMAND_NAME} master registry role set caretaker ACCOUNT --reason REASON to name its account`}>Caretaker · not configured — the loop skips its health check</li>}</ul>;
}

/** The Agents page body, pure over the view so it renders the same in a test as in the browser. `now` pins the clock (tests); the page passes the dashboard's server snapshot clock (GY-952). */
const runningColumns = ['Role', 'Work', 'Account', 'Runtime', 'Model', 'Host', 'Since'];
export function FleetOverview({ fleet, connects = [], now = Date.now(), onChangeRoles, onCancelConnect, onAnswerConnect, onRetryConnect, onRemoveConnect }: { fleet: FleetView; connects?: ConnectView[]; now?: number; onChangeRoles?: (account: string) => void; onCancelConnect?: (id: string) => void; onAnswerConnect?: (id: string, code: string) => Promise<void>; onRetryConnect?: (connect: ConnectView) => void; onRemoveConnect?: (id: string) => void }) {
  const running = fleet.sessions.filter(session => !session.endedAt);
  const byName = new Map(connects.filter(connect => connect.name).map(connect => [connect.name!, connect]));
  return <>
    {!fleet.configured && <div className="notice">No role is configured yet, so sessions still launch from each host's local profiles. Connect an account below — or run <code>{COMMAND_NAME} master registry propose --apply</code> on a host whose agent CLIs are logged in.</div>}
    {/* A blocked role reads in its launch line and a role-less account in its chip; a missing caretaker reads in the Role summary; only another role missing from the registry has no other place. */}
    {(() => { const missing = unconfiguredRoles(fleet), master = missing.some(entry => entry.error), optional = missing.filter(entry => !entry.error && entry.role !== 'caretaker').map(entry => entry.role);
      return <>{master && <div role="alert" className="notice danger">Not configured: master — the loop launches no master session until the role names an account.</div>}
        {optional.length > 0 && <div className="notice">Not configured: {optional.join(', ')} — {optional.length > 1 ? 'their' : 'its'} sessions launch from local profiles until {optional.length > 1 ? 'they are' : 'it is'}.</div>}</>; })()}
    {fleet.roles.length > 0 && <PageSection title="Role summary"><RoleLaunches fleet={fleet} now={now}/></PageSection>}
    <PageSection title="Accounts" count={fleet.accounts.length}>
      {connects.map(connect => <ConnectCard key={connect.id} connect={connect} onCancel={onCancelConnect} onAnswer={onAnswerConnect} onRetry={onRetryConnect} onRemove={onRemoveConnect}/>)}
      {fleet.loginHome && (fleet.loginHome.reachable === false
        ? <div role="alert" className="notice danger" data-login-home={fleet.loginHome.host} data-login-home-unreachable>
            Login home: <strong>{fleet.loginHome.host}</strong> — unreachable{fleet.loginHome.factories?.length ? <> · Used by: {fleet.loginHome.factories.join(', ')}</> : null}. Start the login-home service on that machine (<code>{COMMAND_NAME} host login-home serve</code>) or check its tailnet address.
          </div>
        : <p className="muted" data-login-home={fleet.loginHome.host}>
            Login home: <strong>{fleet.loginHome.host}</strong>{fleet.loginHome.factories?.length ? <> · Used by: {fleet.loginHome.factories.join(', ')}</> : null}
          </p>)}
      {fleet.accounts.length > 0 && <AccountsTable fleet={fleet} now={now}/>}
      {!fleet.accounts.length && !connects.length && <p>No account is connected yet. Connect an account above: pick a provider, paste its key or finish its sign-in — no shell, no configuration files.</p>}
      {fleet.accounts.length > 0 && <MoreDetails summary="Account details">
        {fleet.accounts.map(account => <AccountCard key={account.name} account={account} connect={byName.get(account.name)} onChangeRoles={onChangeRoles} now={now}/>)}
      </MoreDetails>}
    </PageSection>
    <PageSection title="Running sessions" count={running.length}>
      {running.length > 0 && <table className="sessions-table compact-table" aria-label="Running sessions by account"><thead><tr>{runningColumns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{[...running].reverse().map(session => <tr key={session.id} data-session={session.id}>{[session.role, session.work ?? '—', session.account, session.runtime, session.model, session.host, when(session.selectedAt)].map((cell, index) => <td key={runningColumns[index]} data-label={runningColumns[index]}>{cell}</td>)}</tr>)}</tbody></table>}
      {!running.length && <p>No session launched from the registry is running.</p>}
    </PageSection>
  </>;
}

/** Each role's preference order and launch policy, each runtime's launch contract and the recent selections, inside Agents → Advanced (GY-1325, GY-3560). */
export function FleetReference({ fleet }: { fleet: FleetView }) {
  return <>
    <PageSection title="Roles" count={fleet.roles.length}>
      {fleet.roles.map(role => <div className="criterion" key={role.role} data-role={role.role}><strong className={role.blocked ? 'amber' : undefined}>{role.role} · {role.live} of {role.limit ?? role.concurrency} running · next: {role.next ?? 'none'}</strong><p>Preference order: {role.accounts.join(' → ') || 'no account'}</p><p>Launch policy: {policyText(role.policy)}</p>{role.blocked && <p className="amber">{role.blocked}</p>}</div>)}
      {!fleet.roles.length && <p>No role is configured.</p>}
    </PageSection>
    <PageSection title="Runtimes" count={fleet.runtimes.length}>
      {fleet.runtimes.map(runtime => <div className="criterion" key={runtime.name} data-runtime={runtime.name}><strong>{runtime.name}{runtime.description ? ` · ${runtime.description}` : ''}</strong><p>Launch contract: <code>{[runtime.launch.kind, ...runtime.launch.args].join(' ')}</code> · account home in <code>{runtime.launch.homeVariable ?? 'the default login'}</code> · model flag <code>{runtime.launch.modelFlag ?? 'none'}</code> · tools flag <code>{runtime.launch.toolsFlag ?? 'none'}</code></p>{runtime.launch.login && <p className="muted">Log in with: <code>{runtime.launch.login}</code></p>}</div>)}
      {!fleet.runtimes.length && <p>No runtime is registered.</p>}
    </PageSection>
    <PageSection title="Recent selections" count={fleet.sessions.length}>
      {[...fleet.sessions].reverse().slice(0, 15).map(session => <div className="criterion" key={session.id}><strong>{when(session.selectedAt)} · {session.role} → {session.account}{session.work ? ` · ${session.work}` : ''}{session.endedAt ? ' · ended' : ' · live'}</strong><p>{session.reason}</p>{session.endReason && <p className="muted">Ended: {session.endReason}</p>}</div>)}
      {fleet.refusals.slice(-5).reverse().map(refusal => <div className="criterion" key={`${refusal.at}${refusal.role}`}><strong className="amber">{when(refusal.at)} · {refusal.role}{refusal.work ? ` · ${refusal.work}` : ''} · nothing launched</strong><p>{refusal.reason}</p></div>)}
      {!fleet.sessions.length && !fleet.refusals.length && <p>No session has been selected from the registry yet.</p>}
    </PageSection>
  </>;
}

interface WizardState { open: boolean; provider: string | null; host: string | null; key: string; error: string; busy: string }
const closedWizard: WizardState = { open: false, provider: null, host: null, key: '', error: '', busy: '' };

/** Pick a provider, paste its key (sealed to the host in this browser) or start its login. */
export function ConnectWizard({ providers, hosts, loginHome = null, wizard, setWizard, onConnect, onClose }: {
  providers: ConnectProviderView[]; hosts: ConnectHostView[]; loginHome?: string | null; wizard: WizardState;
  setWizard: (next: WizardState) => void; onConnect: (provider: string, host: string, key: string) => void; onClose: () => void;
}) {
  const provider = providers.find(entry => entry.id === wizard.provider) ?? null;
  const selectedHost = wizard.host ?? loginHome ?? hosts[0]?.host ?? '';
  const hostOptions = [
    ...(loginHome && !hosts.some(entry => entry.host === loginHome) ? [{ host: loginHome, label: `${loginHome} (login home)` }] : []),
    ...hosts.map(entry => ({ host: entry.host, label: entry.host === loginHome ? `${entry.host} (login home)` : entry.host })),
  ];
  const hostKeys = hosts.find(entry => entry.host === selectedHost)?.publicKey ?? null;
  return <div className="criterion" data-connect-wizard>
    <strong>Connect an account</strong>
    {!provider && <p>Pick the provider of the key or subscription you are connecting. A pasted key is sealed to your agent host in this browser and is never readable by the server.</p>}
    {!provider && <ul className="connect-providers">{providers.map(entry => <li key={entry.id}>
      <button data-pick-provider={entry.id} onClick={() => setWizard({ ...wizard, provider: entry.id, host: wizard.host ?? loginHome ?? hosts[0]?.host ?? null, error: '' })}>
        <strong>{entry.label}</strong><br/><small>{entry.help}</small>
      </button></li>)}</ul>}
    {!provider && !hosts.length && !loginHome && <p role="status">No agent host has registered its key yet. Start the master loop on your agent host; it registers its key by itself, and this list fills in.</p>}
    {provider && <form className="grant-form" aria-label="Connect the account" onSubmit={event => { event.preventDefault(); onConnect(provider.id, selectedHost, wizard.key); }}>
      <p>{provider.label} — {provider.kind === 'api-key' ? 'paste the key; it is sealed to the host in this browser before it is sent.' : 'the host starts the provider\'s own login; you finish the sign-in in your own browser.'}</p>
      <label>Agent host<select name="host" value={selectedHost} onChange={event => setWizard({ ...wizard, host: event.target.value })}>{hostOptions.map(entry => <option key={entry.host} value={entry.host}>{entry.label}</option>)}</select></label>
      {provider.kind === 'api-key' && <label>The provider's key<input type="password" name="key" autoComplete="off" value={wizard.key} onChange={event => setWizard({ ...wizard, key: event.target.value })}/></label>}
      {provider.kind === 'api-key' && !hostKeys && <p role="status" className="amber">That host has not registered its key yet; its master loop registers it by itself shortly.</p>}
      {wizard.error && <p role="alert" className="amber">{wizard.error}</p>}
      <button disabled={!!wizard.busy || provider.kind === 'api-key' && !hostKeys} data-connect-submit>{wizard.busy || provider.kind === 'api-key' ? 'Connect' : 'Start the login'}</button>
      <button type="button" onClick={onClose}>Close</button>
    </form>}
  </div>;
}

/** Settings › Agents: connect an account without a shell, and every agent the control plane launches (GY-409). */
export default function FleetPage({ api, status, observedAt }: Pick<Dashboard, 'api' | 'status' | 'observedAt'>) {
  const [fleet, setFleet] = useState<FleetView | null>(status?.fleet ?? null);
  const [connects, setConnects] = useState<ConnectView[]>(status?.connects ?? []);
  const [providers, setProviders] = useState<ConnectProviderView[]>([]);
  const [hosts, setHosts] = useState<ConnectHostView[]>([]);
  // The Setup page's Connect button opens this page at #connect (GY-1419): the wizard starts open.
  const [wizard, setWizard] = useState<WizardState>(() => typeof location !== 'undefined' && location.hash === '#connect' ? { ...closedWizard, open: true } : closedWizard);
  // A removed failed connect comes off this page for this browser (the ledger keeps the record):
  // the control plane holds no removal action for a finished connect, so the page keeps the ids here.
  const [removed, setRemoved] = useState<string[]>(() => { try { return JSON.parse(typeof localStorage === 'undefined' ? '[]' : localStorage.getItem('graphyard.removedConnects') ?? '[]') as string[]; } catch { return []; } });
  const [loadError, setLoadError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const advanced = useRef<HTMLDetailsElement>(null);
  const roleAccounts = useRef<HTMLInputElement | null>(null);
  const canEdit = ['admin', 'coordinator'].includes(status?.actor?.role);
  // Probe freshness reads the dashboard's server snapshot clock, not this workstation's (GY-952):
  // registry timestamps come from the control plane's database, so a browser clock skewed past the
  // one-hour threshold would label a fresh observation old or keep a stale one fresh.
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const load = useCallback(async () => {
    const version = ++request.current; setLoadError('');
    try {
      const [next, connect] = await Promise.all([api('agent-registry'), api('agent-registry/connect').catch(() => ({ connects: [] }))]);
      if (version === request.current) { setFleet(next && Array.isArray(next.accounts) ? next : null); setConnects(Array.isArray(connect?.connects) ? connect.connects : []); }
    } catch (error) { if (version === request.current) setLoadError((error as Error).message); }
  }, [api]);
  useEffect(() => { void load(); void api('agent-registry/connect/providers').then(about => setProviders(about.providers ?? [])).catch(() => {}); void api('agent-registry/connect/host-key').then(about => setHosts(about.hosts ?? [])).catch(() => {}); }, [api, load]);
  // An open connect moves on its own (the host's master loop works it): poll until nothing is open.
  const open = connects.some(connect => openState(connect.state));
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => { void api('agent-registry/connect').then(about => setConnects(about.connects ?? [])).catch(() => {}); }, 4_000);
    return () => clearInterval(timer);
  }, [api, open]);
  const submit = (path: (form: FormData) => string, body: (form: FormData) => unknown) => async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = event.currentTarget, form = new FormData(target);
    // The registry holds references, never secrets: a pasted credential is refused before it leaves the browser.
    if (pastesCredential(form)) { setFormError('That looks like a credential. The registry stores where a login lives (host and home), never the secret itself; connect the account at the top of this page instead.'); return; }
    setBusy(true); setFormError('');
    try { await api(path(form), body(form)); target.reset(); await load(); }
    catch (error) { setFormError((error as Error).message); }
    finally { setBusy(false); }
  };
  const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
  const optional = (form: FormData, name: string) => field(form, name) || null;
  const amount = (form: FormData, name: string) => field(form, name) ? Number(field(form, name)) : null;
  const list = (form: FormData, name: string, separator: string) => field(form, name).split(separator).map(entry => entry.trim()).filter(Boolean);
  const connect = async (providerId: string, host: string, key: string) => {
    const provider = providers.find(entry => entry.id === providerId);
    if (!provider) return;
    setWizard({ ...wizard, busy: 'connecting', error: '' });
    try {
      let sealed: { ephemeral: string; iv: string; ciphertext: string } | undefined;
      if (provider.kind === 'api-key') {
        const registered = hosts.find(entry => entry.host === host)?.publicKey;
        if (!registered) throw new Error(`The host ${host} has not registered its key yet; its master loop registers it by itself shortly.`);
        // Sealed here, in the browser: the server stores and relays ciphertext only.
        sealed = await sealForHost(registered, key);
      }
      await api('agent-registry/connect', { host, provider: providerId, ...(sealed ? { sealed } : {}), reason: `Connect ${provider.label} from Settings › Agents` });
      setWizard(closedWizard);
      await load();
    } catch (error) { setWizard(current => ({ ...current, busy: '', error: (error as Error).message })); }
  };
  /** The sign-in code goes the way a pasted key does: sealed to the connect's host in this browser. */
  const answer = async (id: string, code: string) => {
    const host = connects.find(entry => entry.id === id)?.host;
    let registered = hosts.find(entry => entry.host === host)?.publicKey;
    if (!registered) registered = ((await api('agent-registry/connect/host-key')).hosts as ConnectHostView[] ?? []).find(entry => entry.host === host)?.publicKey;
    if (!registered) throw new Error(`The host ${host} has not registered its key yet; its master loop registers it by itself shortly.`);
    await api(`agent-registry/connect/${id}/answer`, { sealed: await sealForHost(registered, code.trim()) });
    await load();
  };
  const cancel = async (id: string) => { try { await api(`agent-registry/connect/${id}/cancel`, { reason: 'Cancelled from Settings › Agents' }); await load(); } catch (error) { setFormError((error as Error).message); } };
  /** Take a failed connect's card off this page for this browser; the ledger record is untouched. */
  const remove = (id: string) => setRemoved(current => { const next = [...new Set([...current, id])]; try { localStorage.setItem('graphyard.removedConnects', JSON.stringify(next)); } catch { /* a private window keeps it for the session */ } return next; });
  /** Retry reconnects the same provider on the same host: an api key is sealed again (it was never stored), a subscription login starts afresh. Admins only, like answering the login code: retrying re-enters the credential; coordinators keep inspect, cancel and remove. */
  const retry = (failed: ConnectView) => setWizard({ ...closedWizard, open: true, provider: failed.provider, host: failed.host });
  /** The card's 'change': open Advanced and name the account in the role editor's order. */
  const changeRoles = (account: string) => {
    if (advanced.current) advanced.current.open = true;
    const input = roleAccounts.current;
    if (input) { const names = input.value.split(',').map(entry => entry.trim()).filter(Boolean); if (!names.includes(account)) input.value = [...names, account].join(', '); }
    document.getElementById('role-editor')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  const launchable = fleet ? fleet.roles.filter(role => roleLaunch(role, fleet, now).canLaunch).length : 0;
  const accounts = fleet ? `${fleet.accounts.length} ${fleet.accounts.length === 1 ? 'account' : 'accounts'}` : '';
  return <><PageHeader title="Agents" fact={!fleet ? (loadError ? 'The agents could not be read.' : 'Reading the agents…') : fleet.roles.length ? `${launchable} of ${fleet.roles.length} roles ready · ${accounts}` : `${accounts}; no role is configured yet.`}
      actions={<>{fleet && canEdit && !wizard.open && <button className="connect-button" data-connect-account onClick={() => setWizard({ ...closedWizard, open: true, host: fleet.loginHome?.host ?? hosts[0]?.host ?? null })}>Connect an account</button>}</>}/>
    {loadError && <div role="alert" className="notice danger">{loadError} <button onClick={() => void load()}>Retry loading the agents</button></div>}
    {fleet && canEdit && wizard.open && <PageSection title="Connect an account">
      <ConnectWizard providers={providers} hosts={hosts} loginHome={fleet.loginHome?.host ?? null} wizard={wizard} setWizard={setWizard} onConnect={(id, targetHost) => void connect(id, targetHost || fleet.loginHome?.host || hosts[0]?.host || '', wizard.key)} onClose={() => setWizard(closedWizard)}/>
    </PageSection>}
    {fleet && <FleetOverview fleet={fleet} connects={connects.filter(connect => !removed.includes(connect.id))} now={now} onChangeRoles={canEdit ? changeRoles : undefined} onCancelConnect={canEdit ? id => void cancel(id) : undefined} onAnswerConnect={status?.actor?.role === 'admin' ? answer : undefined} onRetryConnect={status?.actor?.role === 'admin' ? retry : undefined} onRemoveConnect={canEdit ? remove : undefined}/>}
    {fleet && canEdit && <section className="panel"><MoreDetails className="advanced" detailsRef={advanced} summary="Advanced">
      <p className="muted">Everything below names where a login lives — never the credential. Connect accounts at the top of the page; use this only to shape the fleet itself. Every change is recorded with its reason.</p>
      <FleetReference fleet={fleet}/>
      {formError && <p role="alert" className="amber">{formError}</p>}
      <form className="grant-form" aria-label="Set login home" onSubmit={submit(() => 'agent-registry/login-home', form => ({ host: optional(form, 'host'), target: optional(form, 'target'), reason: field(form, 'reason') }))}>
        <label>Login home machine (blank to clear)<input name="host" defaultValue={fleet.loginHome?.host ?? ''} placeholder="login-host-1"/></label>
        <label>Tailnet address (optional)<input name="target" defaultValue={fleet.loginHome?.target ?? ''} placeholder="http://login-host-1.tailnet:4395"/></label>
        <label>Audit reason<input name="reason" required placeholder="Pick one machine to hold agent logins"/></label>
        <button disabled={busy}>Save login home</button>
      </form>
      <form className="grant-form" aria-label="Add or change a runtime" onSubmit={submit(() => 'agent-registry/runtimes', form => ({ runtime: { name: field(form, 'name'), launch: { kind: field(form, 'kind') || field(form, 'name'), args: field(form, 'args').split(/\s+/).filter(Boolean), homeVariable: optional(form, 'homeVariable'), modelFlag: optional(form, 'modelFlag'), toolsFlag: optional(form, 'toolsFlag'), login: optional(form, 'login'), loginFile: optional(form, 'loginFile') } }, reason: field(form, 'reason') }))}>
        <label>Runtime<input name="name" required placeholder="muse"/></label>
        <label>Executable / Herdr kind<input name="kind" placeholder="muse"/></label>
        <label>Startup arguments<input name="args" placeholder="--approval-mode never --trust-workspace"/></label>
        <label>Account home variable<input name="homeVariable" placeholder="CLAUDE_CONFIG_DIR"/></label>
        <label>Model flag<input name="modelFlag" placeholder="--model"/></label>
        <label>Tools flag<input name="toolsFlag" placeholder="--allowedTools"/></label>
        <label>Login command<input name="login" placeholder="muse login"/></label>
        <label>Login file in the home<input name="loginFile" placeholder="auth.json"/></label>
        <label>Audit reason<input name="reason" required placeholder="Adding the Muse runtime"/></label>
        <button disabled={busy}>Save runtime</button>
      </form>
      <form className="grant-form" aria-label="Add or change a model" onSubmit={submit(() => 'agent-registry/models', form => ({ model: { name: field(form, 'name'), id: optional(form, 'id'), ...(field(form, 'provider') ? { provider: field(form, 'provider') } : {}), cost: { inputPerMTok: amount(form, 'input'), outputPerMTok: amount(form, 'output'), cacheReadPerMTok: amount(form, 'cacheRead'), cacheWritePerMTok: amount(form, 'cacheWrite'), ...(amount(form, 'input') === null ? {} : { asOf: new Date().toISOString().slice(0, 10) }) }, capability: { tier: field(form, 'tier') || 'strong', contextTokens: amount(form, 'context') } }, reason: field(form, 'reason') }))}>
        <label>Model<input name="name" required placeholder="opus"/></label>
        <label>Identifier passed to the runtime<input name="id" placeholder="claude-opus-5"/></label>
        <label>Provider<input name="provider" placeholder="Anthropic"/></label>
        <label>Input cost (USD per MTok)<input name="input" type="number" min="0" step="any"/></label>
        <label>Output cost (USD per MTok)<input name="output" type="number" min="0" step="any"/></label>
        <label>Cache read cost (USD per MTok)<input name="cacheRead" type="number" min="0" step="any"/></label>
        <label>Cache write cost (USD per MTok)<input name="cacheWrite" type="number" min="0" step="any"/></label>
        <label>Capability<select name="tier" defaultValue="strong">{capabilityTiers.map(tier => <option key={tier}>{tier}</option>)}</select></label>
        <label>Context tokens<input name="context" type="number" min="1000" step="1"/></label>
        <label>Audit reason<input name="reason" required placeholder="Recording the model and its price"/></label>
        <button disabled={busy}>Save model</button>
      </form>
      <form className="grant-form" aria-label="Add or change an account" onSubmit={submit(() => 'agent-registry/accounts', form => ({ account: { name: field(form, 'name'), runtime: field(form, 'runtime'), model: field(form, 'model'), ...(field(form, 'plan') ? { plan: field(form, 'plan') } : {}), credential: { host: field(form, 'host'), home: optional(form, 'home'), ...(optional(form, 'keyFile') ? { key: { file: field(form, 'keyFile'), variable: field(form, 'keyVariable') } } : {}) }, maxSessions: amount(form, 'maxSessions') }, reason: field(form, 'reason') }))}>
        <label>Account<input name="name" required placeholder="claude-b"/></label>
        <label>Runtime<select name="runtime" required>{fleet.runtimes.map(runtime => <option key={runtime.name}>{runtime.name}</option>)}</select></label>
        <label>Model<select name="model" required>{fleet.models.map(model => <option key={model.name}>{model.name}</option>)}</select></label>
        <label>Provider plan (optional)<input name="plan" placeholder="Claude, Codex, Z.AI, etc."/></label>
        <label>Host that holds the login<input name="host" required defaultValue={fleet.accounts[0]?.host ?? ''} placeholder="build-host-1"/></label>
        <label>Login home on that host<input name="home" placeholder="/home/agent/.coding_agents/claude-b"/></label>
        <label>API key file in that home (a name, never the key)<input name="keyFile" placeholder="zai.key"/></label>
        <label>Variable the runtime reads the key from<input name="keyVariable" placeholder="ZAI_API_KEY"/></label>
        <label>Session limit<input name="maxSessions" type="number" min="1" step="1"/></label>
        <label>Audit reason<input name="reason" required placeholder="Second Claude subscription"/></label>
        <button disabled={busy}>Save account</button>
      </form>
      <form className="grant-form" id="role-editor" aria-label="Set a role" onSubmit={submit(() => 'agent-registry/roles', form => ({ role: { name: field(form, 'name'), accounts: list(form, 'accounts', ','), concurrency: Number(field(form, 'concurrency')),
        policy: { args: field(form, 'args').split(/\s+/).filter(Boolean), tools: list(form, 'tools', ','), model: optional(form, 'model') } }, reason: field(form, 'reason') }))}>
        <label>Role<select name="name" required>{fleetRoles.map(role => <option key={role}>{role}</option>)}</select></label>
        <label>Accounts, most preferred first<input ref={roleAccounts} name="accounts" required placeholder="claude-b, claude-c, codex-a"/></label>
        <label>Concurrency limit<input name="concurrency" type="number" min="0" max="100" step="1" required defaultValue={2}/></label>
        <label>Permission and approval flags<input name="args" placeholder="--permission-mode bypassPermissions"/></label>
        <label>Allowed tools<input name="tools" placeholder="Read, Grep, Bash(git:*)"/></label>
        <label>Model for this role<select name="model" defaultValue=""><option value="">each account's own</option>{fleet.models.map(model => <option key={model.name}>{model.name}</option>)}</select></label>
        <label>Audit reason<input name="reason" required placeholder="Prefer the cheaper account for reviews"/></label>
        <button disabled={busy}>Save role</button>
      </form>
      <form className="grant-form" aria-label="Mark an account's quota" onSubmit={submit(form => `agent-registry/accounts/${encodeURIComponent(field(form, 'name'))}/quota`, form => ({ quota: { state: field(form, 'state'), resetsAt: field(form, 'resetsAt') ? new Date(field(form, 'resetsAt')).toISOString() : null }, reason: field(form, 'reason') }))}>
        <label>Account<select name="name" required>{fleet.accounts.map(account => <option key={account.name}>{account.name}</option>)}</select></label>
        <label>Quota<select name="state" defaultValue="exhausted">{quotaStates.map(state => <option key={state}>{state}</option>)}</select></label>
        <label>Resets at<input name="resetsAt" type="datetime-local"/></label>
        <label>Audit reason<input name="reason" required placeholder="Plan exhausted until Monday"/></label>
        <button disabled={busy}>Mark quota</button>
      </form>
      <form className="grant-form" aria-label="Remove an entry" onSubmit={submit(form => `agent-registry/${field(form, 'collection')}/${encodeURIComponent(field(form, 'name'))}/remove`, form => ({ reason: field(form, 'reason') }))}>
        <label>Remove<select name="collection" defaultValue="accounts"><option value="accounts">account</option><option value="runtimes">runtime (and its accounts)</option><option value="models">model</option><option value="roles">role</option></select></label>
        <label>Name<input name="name" required placeholder="claude-b"/></label>
        <label>Audit reason<input name="reason" required placeholder="Subscription cancelled"/></label>
        <button disabled={busy}>Remove</button>
      </form>
    </MoreDetails></section>}
  </>;
}
