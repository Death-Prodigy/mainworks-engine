import { PRODUCT_NAME } from './product.js';
import { loopObservation, observationWindowHold, type Work } from './work.js';
import { isClosed } from './closure.js';
import { answerCommand, parkedOnHuman, type HumanRequestRow } from './human-request.js';
import { humanAsk } from './human-ask.js';
import { shortShas } from './format.js';
import { OVERDUE_MINUTES, statusDuration } from './duration.js';
import { blockerSummary, phaseOf, plainReason, plainStatus, statusSince } from './plain-status.js';
import { prSteps, stepSince } from './pr-steps.js';
import { noRelease, releaseView, servedFor, type ReleaseView } from './release.js';
import { mergeQueuePositions, queuedSentence, stalledCards, type QueuedBehind } from './actionless.js';
import { resourceConflicts } from './coordination.js';

/**
 * The board (GY-200): every open item in its one group, with who acts next, the command that
 * acts when one exists, since when it has been there and whether that is overdue. It is the one
 * classification: the server serves it at `GET /api/board`, the Work page renders what that
 * returns, and `master status` lists from it what the master owes, so the operator's view and an
 * agent's cannot disagree. Pure over the work, the clock, the human-only rows and the release
 * view — no I/O and nothing the browser bundle cannot load. Only the four states Todo, Doing and
 * Checking are on the board (GY-1979): a merged item is Done and leaves it — the top bar's one
 * release line names the commit production serves, its health and the merged changes it does not
 * carry yet (src/model/release.ts) — and closed work is in none.
 *
 * - `needs-you`: waits on a decision only the human operator may make (a parked item, or an
 *   approval no agent identity can give). Listed here and nowhere else — never also as Blocked.
 * - `blocked`: will not move until an agent fixes or decides something (a recorded blocker, a
 *   failing step nobody is moving, a conflict).
 * - `moving`: somebody is on it, from building to merging.
 * - `up-next`: released for work, waiting for a worker (or for the item it depends on).
 * - `backlog`: not released for work, so no clock runs.
 */
export const groups = ['needs-you', 'blocked', 'moving', 'up-next', 'backlog'] as const;
export type OpenGroup = typeof groups[number];
export type Group = OpenGroup | 'shipped';

export const groupLabel: Record<Group, string> = {
  'needs-you': 'Needs you', blocked: 'Blocked', moving: 'Moving', 'up-next': 'Up next', backlog: 'Backlog', shipped: 'Shipped',
};

/** The work ids waiting on the human, from the server's human-only rows or, before they load, the items' own parked requests. */
export function humanOnlyIds(work: Work[], rows: HumanRequestRow[] | null | undefined): Set<string> {
  return new Set([...(rows ?? []).map(row => row.id), ...work.filter(item => item.stage !== 'done' && parkedOnHuman(item)).map(item => item.id)]);
}

/** When the release was observed serving a delivered item (`servedAt`); null while it has only merged. */
export function releasedAt(work: Work, release: ReleaseView = noRelease): number | null {
  const at = servedFor(work, release);
  return at === null || Number.isNaN(Date.parse(at)) ? null : Date.parse(at);
}

/**
 * Shipped means live (GY-3452): of the week's merges, those the live commit contains are shipped
 * and the rest are waiting to go live. `live` is /api/status's answer — the live commit and the
 * merged items it does not contain; with no live commit known, nothing is claimed shipped. The top
 * bar and the Work page's card both read this one count.
 */
export function shippedCounts(work: Work[], live: { commit?: unknown; waiting?: unknown } | null | undefined, now: number): { shipped: Work[]; waiting: Work[] } {
  const merged = work.filter(w => w.stage === 'done' && !isClosed(w) && !!(w.delivery?.mergedAt ?? w.observation?.mergedAt) && now - mergedAt(w) <= 7 * 24 * 60 * 60 * 1000);
  const waiting = typeof live?.commit === 'string' && Array.isArray(live.waiting) ? new Set(live.waiting) : null;
  return { shipped: merged.filter(w => waiting && !waiting.has(w.key)), waiting: merged.filter(w => !waiting || waiting.has(w.key)) };
}

/** When a delivered item merged. */
export function mergedAt(work: Work): number {
  return Date.parse(work.delivery?.mergedAt ?? work.observation?.mergedAt ?? work.stageEnteredAt);
}

/** An unstarted attempt held by a future observation window and nothing the control plane marks broken (a violation). */
const windowHeld = (work: Work, now: number) => phaseOf(work, now) === 'needs-worker' && !work.violations.length && !!observationWindowHold(work, new Date(now));

/** The group of one item. `humanOnly` is the set from `humanOnlyIds`; `stalled` the ids nothing is moving. */
export function groupOf(work: Work, now: number, humanOnly: ReadonlySet<string> = new Set(), stalled: ReadonlySet<string> = new Set(), _release: ReleaseView = noRelease): Group | null {
  if (isClosed(work)) return null;
  // Merged work is Done (GY-1979): it has left the board, whichever delivery state it is in — the
  // top bar's release line carries the commit production serves, its health and what it does not
  // carry yet. It counts as shipped only once the live commit contains it (`shippedCounts`), and `leftFlowAt` stays the delivery record's own rule.
  if (work.stage === 'done') return 'shipped';
  if (humanOnly.has(work.id) || parkedOnHuman(work)) return 'needs-you';
  const phase = phaseOf(work, now);
  if (phase === 'not-started') return 'backlog';
  if (windowHeld(work, now)) return 'up-next'; // GY-1740: it waits for the window's instant; no fault blocks it
  if (stalled.has(work.id) || plainStatus(work, now).tone === 'stuck') return 'blocked';
  return phase === 'needs-worker' ? 'up-next' : 'moving';
}

export interface Classification {
  /** Each open group's items, in the order people should look at them. */
  byGroup: Record<OpenGroup, Work[]>;
  /** Open items in all groups; the sum of the group sizes. */
  open: number;
}

/**
 * Every open item into its one group. The counts a page draws are `byGroup[g].length` of this
 * same result, so a tile can never disagree with the list it filters.
 */
export function classify(work: Work[], now: number, humanRows?: HumanRequestRow[] | null, release: ReleaseView = noRelease): Classification {
  const humanOnly = humanOnlyIds(work, humanRows);
  const open = work.filter(item => !isClosed(item) && (item.stage !== 'done' || groupOf(item, now, undefined, undefined, release) !== 'shipped'));
  const stalled = new Set(stalledCards(open, now).map(card => card.item.id));
  const byGroup = Object.fromEntries(groups.map(group => [group, [] as Work[]])) as Record<OpenGroup, Work[]>;
  for (const item of open) {
    const group = groupOf(item, now, humanOnly, stalled, release);
    if (group && group !== 'shipped') byGroup[group].push(item);
  }
  // The longest wait first within a group; priority breaks ties.
  for (const group of groups) byGroup[group].sort((a, b) => a.stageEnteredAt.localeCompare(b.stageEnteredAt) || a.priority - b.priority);
  return { byGroup, open: open.length };
}

/**
 * The group of one item as the Work page classifies it among all of `work`, so the item page
 * shows the badge of the tile that led to it (the stalled reading needs the whole board).
 */
export function groupWithin(item: Work, work: Work[], now: number, humanRows?: HumanRequestRow[] | null, release: ReleaseView = noRelease): Group | null {
  const { byGroup } = classify(work.some(entry => entry.id === item.id) ? work : [...work, item], now, humanRows, release);
  return groups.find(group => byGroup[group].some(entry => entry.id === item.id)) ?? groupOf(item, now, humanOnlyIds(work, humanRows), undefined, release);
}

/**
 * Groups whose rows carry a running clock: only work that is moving (or held up while moving)
 * has a step to be late in. Needs you shows how long it has waited, never "overdue"; Up next,
 * Backlog and Shipped show no timer at all.
 */
export const timedGroups: ReadonlySet<Group> = new Set(['moving', 'blocked']);

/**
 * Who acts next on an item, as a role a newcomer recognises (never a worker's code name), and
 * what they do, in plain words.
 */
export function nextActor(work: Work, group: Group | null, now: number, release: ReleaseView = noRelease, all: Work[] = []): { who: string; does: string } {
  if (group === 'needs-you') return { who: 'You', does: work.humanRequest ? shortShas(humanAsk(work.humanRequest)) : 'Answer the decision it is waiting on' };
  if (work.hold && work.ready) return { who: 'Nobody yet', does: `On hold by ${/master/.test(work.heldBy ?? '') ? 'the master' : 'you'}: ${(work.holdReason ?? 'held').split(/(?<=[.!?])\s/)[0]}` };
  if (group === 'backlog') {
    const dependency = work.gates.find(gate => gate.name === 'ready')?.reasons.find(reason => reason.startsWith('Dependency '));
    return dependency && work.ready ? { who: 'Nobody yet', does: plainReason(dependency, 'ready', now).text } : { who: 'Master agent', does: 'Release it for work when it is a priority' };
  }
  // Blocked means the step's own actor cannot clear it (a recorded blocker, a stall, a violation,
  // a refusal no retry fixes): the master agent acts next.
  if (group === 'blocked') return { who: 'Master agent', does: 'Clear what blocks it, or decide it with its own identity' };
  if (group === 'up-next') {
    const held = upNextHold(work, all, now);
    return held ? { who: 'Nobody yet', does: held.text } : { who: `${PRODUCT_NAME} (assigns a builder)`, does: 'Hands it to the next free builder agent' };
  }
  const steps = prSteps(work, now, release);
  return { who: steps.who, does: steps.label };
}

/** Why an Up next item waits for no worker (GY-172): an unshipped dependency, a future observation window (GY-1740), or an exclusive resource
 * another claimed item holds, as the dispatcher's own `resourceConflicts` applies it. Null: a free builder takes it. */
export function upNextHold(work: Work, all: Work[], now: number): { kind: 'dependency' | 'resource' | 'window' | 'observation'; text: string } | null {
  const dependency = work.gates.find(gate => gate.name === 'ready')?.reasons.find(reason => reason.startsWith('Dependency '));
  if (dependency) return { kind: 'dependency', text: plainReason(dependency, 'ready', now).text };
  const window = observationWindowHold(work, new Date(now)); if (window) return { kind: 'window', text: `Waiting for its observation window: the reading it owes can first exist at ${window.notBefore}` };
  const observing = loopObservation(work, new Date(now), all); if (observing) return { kind: 'observation', text: `Waiting for ${observing.waitingFor}; no builder is assigned` };
  const held = resourceConflicts(work, all, now);
  if (!held.length) return null;
  // A file another item holds is named by that item, never by its path (GY-3558).
  const files = held.every(entry => entry.resource.includes('/') || entry.resource.includes('.'));
  return { kind: 'resource', text: `Starts after ${[...new Set(held.map(entry => entry.key))].join(', ')} (${files ? 'same files' : `shares ${[...new Set(held.map(entry => entry.resource))].join(', ')}`})` };
}

/**
 * The role whose step is next, in the vocabulary an agent reads (`actor` on a board item).
 * `held` is no role at all: the item waits behind a dependency or an exclusive resource another
 * item holds, so nobody can act on it until that clears — never the control plane's pending step.
 */
export const actorRoles = ['worker', 'reviewer', 'producer', 'master', 'executor', 'human-only', 'held'] as const;
export type ActorRole = typeof actorRoles[number];
/** Every `who` label `nextActor`, `prSteps` and `waitsOn` write, with the role it names. */
export const roleOf: Readonly<Record<string, ActorRole>> = {
  You: 'human-only', 'Master agent': 'master', 'Builder agent': 'worker', 'Reviewer agent': 'reviewer', 'Prover agent': 'producer',
  // Control-plane steps (executor) and inactive states (held).
  [`${PRODUCT_NAME} (automatic)`]: 'executor', [`${PRODUCT_NAME} (assigns a builder)`]: 'executor', 'Automated checks': 'executor',
  'Nobody yet': 'held', 'Nobody — it was closed': 'held', 'Nobody — it is live': 'held', 'Nobody — it has merged': 'held',
};

/**
 * The role acting next: the role `nextActor` names on the card, and `held` for a label `roleOf`
 * does not list.
 */
export function actorRole(work: Work, group: Group | null, who: string): ActorRole {
  if (group === 'needs-you') return 'human-only';
  // An unknown label is no evidence the control plane acts: report it as held (GY-371).
  return Object.hasOwn(roleOf, who) ? roleOf[who]! : 'held';
}

/** The exact command that takes the next step, when there is one to run: a recorded blocker `master unblock`, a review `master review`, backlog `master release`, and a human-only decision the answer its row names. Null where the next step is a session already running or a turn nobody can take early. */
export function nextCommand(work: Work, group: Group | null, actor: ActorRole, humanRow?: HumanRequestRow): string | null {
  const key = work.key;
  if (actor === 'human-only') return humanRow?.answer.cli ?? (work.humanRequest ? answerCommand(key, work.humanRequest) : null);
  if (actor === 'reviewer') return `mainworks master review ${key}`;
  if (group === 'backlog') return actor === 'master' ? `mainworks master release ${key}` : null;
  if (work.blocker) return `mainworks master unblock ${key} REASON`;
  if (work.hold) return `mainworks master release ${key} REASON`;
  return null;
}

/** One open item as the board serves it. */
export interface BoardItem {
  id: string; key: string; title: string; priority: number;
  group: OpenGroup; stage: Work['stage'];
  /** The identity holding (or last holding) the item's lease; null when nobody has claimed it. */
  owner: string | null;
  /** The role that takes the next step, and that step in plain words, as the Work page shows them. */
  actor: ActorRole; who: string; does: string;
  /** The exact command that takes it, when one exists. */
  command: string | null;
  /** When the item entered the state its group reports: the step for timed groups, the request for Needs you. */
  since: string;
  /** Past the fault bound (`overdueAfterMs`) in a group that carries a clock. */
  overdue: boolean;
  /** A head waiting its turn in the merge writer's queue: its place and the flight ahead of it. It is moving, never overdue for that wait. */
  queue?: QueuedBehind;
  /** The standing blocker: `summary` is the one plain sentence a Work page row shows for it (GY-1739), and `until` the instant a wait names. */ blocker?: { summary: string; until?: string };
}
export interface Board {
  now: string;
  /** The bound past which a moving or blocked item is overdue. */
  overdueAfterMs: number;
  groups: Record<OpenGroup, BoardItem[]>;
  counts: Record<OpenGroup, number>;
  open: number; /** How many open items carry a blocker. */ blockers?: { total: number };
}

/** Every open item into its group with its next actor, command, since and overdue. */
export function buildBoard(work: Work[], now: number, humanRows?: HumanRequestRow[] | null, release: ReleaseView = noRelease): Board {
  const { byGroup, open } = classify(work, now, humanRows, release);
  const stalls = new Map(stalledCards(work.filter(item => item.stage !== 'done' && !isClosed(item)), now).map(card => [card.item.id, card]));
  const rows = new Map((humanRows ?? []).map(row => [row.id, row]));
  const queued = mergeQueuePositions(work, now);
  const item = (entry: Work, group: OpenGroup): BoardItem => {
    const queue = group === 'moving' ? queued.get(entry.id) : undefined;
    const { who, does } = queue ? { who: `${PRODUCT_NAME} (automatic)`, does: queuedSentence(queue) } : nextActor(entry, group, now, release, work);
    const actor = actorRole(entry, group, who);
    const timed = timedGroups.has(group);
    const since = group === 'needs-you' ? entry.humanRequest?.at ?? rows.get(entry.id)?.request.at ?? statusSince(entry, now)
      : group === 'blocked' && stalls.has(entry.id) ? stalls.get(entry.id)!.heldSince
        : timed ? stepSince(entry, now, null, release) : statusSince(entry, now);
    // The board is built on the server, so a wait's time is written in UTC and served as `until` for a reader's own zone.
    const wait = entry.blocker ? blockerSummary(entry.blocker, now, entry, 'UTC') : null, blocker = wait && { summary: wait.sentence, ...(wait.until ? { until: wait.until } : {}) };
    return { id: entry.id, key: entry.key, title: entry.title, priority: entry.priority, group, stage: entry.stage, owner: entry.lease?.owner ?? entry.lastAssignment?.owner ?? null,
      actor, who, does, command: nextCommand(entry, group, actor, rows.get(entry.id)), since, overdue: timed && !queue && !windowHeld(entry, now) && statusDuration(since, now).overdue, ...(queue ? { queue } : {}), ...(blocker ? { blocker } : {}) };
  };
  const board = Object.fromEntries(groups.map(group => [group, byGroup[group].map(entry => item(entry, group))])) as Record<OpenGroup, BoardItem[]>;
  return { now: new Date(now).toISOString(), overdueAfterMs: OVERDUE_MINUTES * 60_000, groups: board,
    counts: Object.fromEntries(groups.map(group => [group, board[group].length])) as Record<OpenGroup, number>, open, blockers: { total: groups.flatMap(group => board[group]).filter(entry => entry.blocker).length } };
}

/**
 * The board from the status read every client has (`humanOnly`, `productionEnvironment`,
 * `production`): what `GET /api/board` serves, and what `master status` builds for
 * itself when the server it talks to predates the route.
 */
export const boardFromStatus = (work: Work[], now: number, status: any) => buildBoard(work, now, status?.humanOnly, releaseView(status));

/** True for a response shaped as a board. */
export const isBoard = (value: any): value is Board => !!value && typeof value === 'object' && !!value.groups && groups.every(group => Array.isArray(value.groups[group]));
