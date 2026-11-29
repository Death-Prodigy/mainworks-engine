import type { Work } from '../src/model';
import type { HumanRequestRow } from '../src/model/human-request';
import { formatDuration } from '../src/model/duration';
import { isClosed } from '../src/model';

/** GY-4000: one open item that has stopped moving, as `/api/not-moving` reports it. */
export interface NotMovingRow { key: string; title: string; stage: string; ageMs: number; owner: string; blocker?: string }
export const notMovingLine = (i: NotMovingRow) =>
  `${i.key} ${i.title.length > 50 ? `${i.title.slice(0, 49)}…` : i.title} — ${formatDuration(i.ageMs / 60_000)} in ${i.stage}, next: ${i.owner}`;
/** GY-4046: one open item held by the Lead with a recorded reason. */
export interface HeldRow { key: string; title: string; stage: string; ageMs: number; reason: string }
export const heldLine = (i: Pick<HeldRow, 'key' | 'title'>) =>
  `${i.key} ${i.title.length > 50 ? `${i.title.slice(0, 49)}…` : i.title} — held`;

/**
 * The Lead's conversation (GY-3602): one time-ordered feed of the messages people typed into the
 * Lead's pane and the cards its own records reply with. Every card comes from a record the
 * control plane already holds — an open human-only request (approval), an audited decision on the
 * ledger (decision), an open deployment incident (incident) and a filed item (task) — so the feed
 * renders what is, never a summary a model wrote. Newest is last, as a chat reads.
 */

/** One line a person typed into the Lead's pane, as `GET /api/typed-input` serves it. */
export interface TypedLine { who: string; at: string; text: string }
/** One ledger row the decisions and filings are read from (`GET /api/events`, `payload=details`). */
export interface LedgerRow { seq: string; work_id: string | null; actor: string; kind: string; created_at: string; details?: Record<string, unknown> | null }
/** One agent-registry change row (`GET /api/agent-registry/history`). */
export interface RegistryRow { seq: string; at: string; actor: string; kind: string; change?: { role?: { name?: string; concurrency?: number; accounts?: string[]; policy?: unknown }; roles?: { name?: string; concurrency?: number }[]; reason?: string } | null }
/** An open deployment incident as the production watch reports it (src/production-watch.ts). */
export interface FeedIncident { id: string; workId: string; key: string; status: 'failed' | 'missing'; reason: string; since: string }

interface FeedMessage { kind: 'message'; at: number; who: string; text: string }
interface FeedApproval { kind: 'approval'; at: number; row: HumanRequestRow }
/** What a decision's Undo runs: a work command the signed-in person may post, or a registry write. */
type Undo =
  | { target: 'work'; workId: string; command: string; data: Record<string, unknown> }
  | { target: 'registry'; body: Record<string, unknown> };
export interface FeedDecision { kind: 'decision'; at: number; what: string; why: string | null; undo: Undo | null }
interface FeedIncidentCard { kind: 'incident'; at: number; incident: FeedIncident }
interface FeedTask { kind: 'task'; at: number; item: { id: string; key: string; title: string } }
export interface FeedRepair { kind: 'repair'; at: number; repairKind: string; step: string; requestedBy: string; command: string; outputTail: string; verdict: 'passed' | 'failed'; reason: string | null }
export type LeadEntry = FeedMessage | FeedApproval | FeedDecision | FeedIncidentCard | FeedTask | FeedRepair;

/** How many entries the conversation keeps: the newest this many, whatever kinds they are. */
const leadFeedLimit = 80;

const iso = (value: string) => { const at = Date.parse(value); return Number.isFinite(at) ? at : null; };
const text = (value: unknown) => typeof value === 'string' ? value : null;
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** The ledger kinds that read as the Lead's decisions; every other row is not a reply. */
const decisionKinds = ['priority', 'hold', 'rework', 'unblock', 'requirements', 'message'] as const;
/** Every ledger kind the conversation reads: the decisions above, filings, and host repairs. */
export const ledgerKinds = [...decisionKinds, 'create', 'lead.repair'] as const;

/**
 * One ledger row as the Lead's decision, or null when it is none. The owner's own steering from the
 * Work page (a priority change recorded "from the dashboard") is their message to act, not the
 * Lead's reply, so it is left out.
 */
export function decisionFrom(row: LedgerRow, work: readonly Work[]): FeedDecision | null {
  const at = iso(row.created_at), details = row.details ?? {};
  const item = row.work_id ? work.find(entry => entry.id === row.work_id) : undefined;
  const key = item?.key ?? row.work_id?.slice(0, 8) ?? 'an item';
  // GY-3962: the owner reads the task's title; its key stays in the undo reason agents read.
  const name = item ? `“${item.title}”` : 'a task';
  const why = text(details.reason);
  const undoWork = (command: string, data: Record<string, unknown>): Undo | null => row.work_id && item ? { target: 'work', workId: row.work_id, command, data } : null;
  if (row.kind === 'priority') {
    const priority = number(details.priority) ?? number(details.newPriority), previous = number(details.oldPriority);
    if (why?.endsWith('from the dashboard') || at === null || priority === null || previous === null) return null;
    return { kind: 'decision', at, what: `Priority for ${name} moved to P${priority}`, why, undo: undoWork('priority', { priority: previous, reason: `Owner undid the priority change for ${key} from the Lead page` }) };
  }
  if (row.kind === 'hold' && at !== null)
    return { kind: 'decision', at, what: `${name} put on hold`, why, undo: undoWork('ready', { expectedRevision: item?.revision, reason: `Owner undid the hold on ${key} from the Lead page` }) };
  if (row.kind === 'rework' && at !== null) return { kind: 'decision', at, what: `${name} sent back for changes`, why, undo: null };
  if (row.kind === 'unblock' && at !== null) return { kind: 'decision', at, what: `${name} unblocked`, why, undo: null };
  if (row.kind === 'requirements' && at !== null) return { kind: 'decision', at, what: `Requirements for ${name} changed`, why, undo: null };
  if (row.kind === 'message' && at !== null) return { kind: 'decision', at, what: `Messaged the builder of ${name}`, why: text(details.text), undo: null };
  return null;
}

/** The concurrency a role last had before a row set it, or null when the history names none. */
function previousConcurrency(rows: readonly RegistryRow[], name: string, before: string): number | null {
  for (const row of rows) { // rows arrive newest first: the first older mention is the previous value
    if (row.at >= before) continue;
    const direct = number(row.change?.role?.name === name ? row.change?.role?.concurrency : undefined);
    if (direct !== null) return direct;
    const applied = row.change?.roles?.find(entry => entry.name === name);
    if (applied && number(applied.concurrency) !== null) return number(applied.concurrency)!;
  }
  return null;
}

/** Every registry pause in the history read: a role set to concurrency 0, newest first in, oldest first out. */
export function pausesFrom(rows: readonly RegistryRow[], limit = leadFeedLimit): FeedDecision[] {
  const entries: FeedDecision[] = [];
  for (const row of rows) {
    const role = row.change?.role;
    const at = iso(row.at);
    if (row.kind !== 'role.set' || !role?.name || number(role.concurrency) !== 0 || at === null) continue;
    const previous = previousConcurrency(rows, role.name, row.at);
    entries.push({ kind: 'decision', at, what: `The ${role.name} role paused`, why: text(row.change?.reason),
      undo: previous === null ? null : { target: 'registry', body: { role: { ...role, concurrency: previous }, reason: `Owner unpaused the ${role.name} role from the Lead page` } } });
  }
  return entries.sort((a, b) => a.at - b.at).slice(-limit);
}

/** One ledger row as a filed-task card, or null: the newest filing of an item the board still lists. */
function taskFrom(row: LedgerRow, work: readonly Work[]): FeedTask | null {
  const at = iso(row.created_at);
  if (row.kind !== 'create' || at === null || !row.work_id) return null;
  const item = work.find(entry => entry.id === row.work_id);
  if (!item) return null;
  return { kind: 'task', at, item: { id: item.id, key: item.key, title: item.title } };
}

/** One ledger row as a host-repair card (GY-4152), or null when it is not a repair event. */
export function repairFrom(row: LedgerRow): FeedRepair | null {
  const at = iso(row.created_at), details = row.details ?? {};
  if (row.kind !== 'lead.repair' || at === null) return null;
  const repairKind = text(details.kind), step = text(details.step), command = text(details.command);
  const verdict = details.verdict === 'passed' || details.verdict === 'failed' ? details.verdict : null;
  if (!repairKind || !step || !command || !verdict) return null;
  return {
    kind: 'repair', at, repairKind, step,
    requestedBy: text(details.requestedBy) ?? row.actor,
    command,
    outputTail: text(details.outputTail) ?? '',
    verdict,
    reason: text(details.reason),
  };
}

/**
 * The whole conversation, oldest first. Messages, cards and filings keep their own instants; equal
 * instants keep the order they were given (messages first, then ledger rows by sequence).
 */
export function leadFeed(input: { typed: readonly TypedLine[]; requests: readonly HumanRequestRow[]; ledger: readonly LedgerRow[]; registry?: readonly RegistryRow[]; incidents?: readonly FeedIncident[]; work: readonly Work[] }): LeadEntry[] {
  const entries: LeadEntry[] = [];
  for (const line of input.typed) { const at = iso(line.at); if (at !== null && line.text.trim()) entries.push({ kind: 'message', at, who: line.who, text: line.text }); }
  for (const row of input.ledger) {
    const decision = decisionFrom(row, input.work);
    if (decision) { entries.push(decision); continue; }
    const repair = repairFrom(row);
    if (repair) { entries.push(repair); continue; }
    const task = taskFrom(row, input.work);
    if (task) entries.push(task);
  }
  for (const pause of pausesFrom(input.registry ?? [])) entries.push(pause);
  for (const request of input.requests) { const at = iso(request.request.at); if (at !== null) entries.push({ kind: 'approval', at, row: request }); }
  for (const incident of input.incidents ?? []) { const at = iso(incident.since); if (at !== null) entries.push({ kind: 'incident', at, incident }); }
  return entries.sort((a, b) => a.at - b.at).slice(-leadFeedLimit);
}

/** The side rail's goal order: the open items by priority, oldest first on ties, titles only. */
export function goalOrder(work: readonly Work[], count = 3) {
  return work.filter(item => item.stage !== 'done' && !isClosed(item))
    .sort((a, b) => a.priority - b.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(0, count).map(item => ({ id: item.id, key: item.key, title: item.title }));
}

/** Who can steer the Lead: the operator ("You" when this session is the operator's) and every maintainer. */
export function steerers(teammates: readonly { login: string; role: string }[], operator: boolean): string[] {
  const named = teammates.filter(teammate => teammate.role === 'maintainer').map(teammate => teammate.login.split('@')[0]);
  return [...(operator ? ['You'] : ['The operator']), ...named];
}
