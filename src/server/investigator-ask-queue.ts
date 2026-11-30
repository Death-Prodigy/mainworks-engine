// GY-4336: request/reply transport to the unconfined host coordinator so Builders inside bwrap
// confinement can launch read-only investigators with the investigator account's own login home
// and a writable run directory, without ever exposing another account's credentials to the Builder.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { demand, type Principal } from '../model.js';
import { Refusal } from '../model/refusal.js';
import { workIdByRef } from '../store/locked-read.js';
import type { InvestigatorCandidate, InvestigatorNote } from '../investigator.js';
import { recordInvestigatorNote } from './investigator-note.js';
import type { Services } from './routes.js';

export interface InvestigatorAskJob {
  id: string;
  host: string;
  work: { id: string; key: string; title: string };
  head: string;
  question: string;
  explicitKind: string | null;
  boundSeconds: number;
  candidates: InvestigatorCandidate[];
}

interface Pending {
  job: InvestigatorAskJob;
  executor?: string;
  resolve: (note: InvestigatorNote) => void;
  reject: (error: Error) => void;
}

interface AskState {
  pending: Map<string, Pending>;
  coordinators: Map<string, number>;
}

const states = new WeakMap<Services, AskState>();
function stateFor(services: Services): AskState {
  let state = states.get(services);
  if (!state) {
    state = { pending: new Map(), coordinators: new Map() };
    states.set(services, state);
  }
  return state;
}

/** How long after its last poll a host coordinator is considered live for delegated investigator asks. */
const coordinatorTtlMs = 120_000;
const line = z.string().trim().min(1).max(2000);
const askSchema = z.object({
  question: line,
  head: line,
  host: z.string().trim().min(1).max(200).optional(),
  explicitKind: z.enum(['claude', 'codex', 'opencode', 'cursor']).nullable().optional(),
  boundSeconds: z.number().int().min(1).max(1800).optional(),
}).strict();
const noteSchema = z.union([
  z.object({ summary: line, evidence: z.array(line).max(50) }).strict(),
  z.object({ failure: line }).strict(),
]);

function activeHost(state: AskState, preferred?: string): string | null {
  const now = Date.now();
  for (const [host, seenAt] of state.coordinators) {
    if (now - seenAt > coordinatorTtlMs) state.coordinators.delete(host);
  }
  if (preferred && state.coordinators.has(preferred)) return preferred;
  const first = state.coordinators.keys().next();
  return first.done ? null : first.value;
}

/** Delegate an investigator ask to an active unconfined host coordinator when one is polling; else return `{ delegated: false }` so standalone callers fall back locally. */
export async function dispatchInvestigatorAsk(services: Services, actor: Principal, id: string, body: unknown) {
  demand(!['reader', 'reporter'].includes(actor.role) || actor.team === 'maintainer', 'A viewer reads items; ask a maintainer, a worker or the master to ask', 403);
  const input = askSchema.parse(body);
  const work = (await services.engine.store.pool.query(
    `SELECT w.id, i.key, COALESCE(w.document->>'title', i.key) AS title FROM work_items w JOIN work_index i ON i.id = w.id WHERE w.id = ${workIdByRef('$1')}`,
    [id],
  )).rows[0] as { id: string; key: string; title: string } | undefined;
  demand(work, 'Work item not found', 404);

  const state = stateFor(services);
  const targetHost = activeHost(state, input.host);
  if (!targetHost) return { delegated: false as const };

  const { candidates } = await services.agentRegistry.investigatorCandidates(actor, targetHost);
  const boundSeconds = input.boundSeconds ?? 600;
  const job: InvestigatorAskJob = {
    id: randomUUID(),
    host: targetHost,
    work: { id: work!.id, key: work!.key, title: work!.title },
    head: input.head,
    question: input.question,
    explicitKind: input.explicitKind ?? null,
    boundSeconds,
    candidates,
  };
  let resolve!: Pending['resolve'], reject!: Pending['reject'];
  const result = new Promise<InvestigatorNote>((yes, no) => { resolve = yes; reject = no; });
  result.catch(() => undefined);
  const entry: Pending = { job, resolve, reject };
  state.pending.set(job.id, entry);

  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      const error = new Refusal('Host investigator timed out', 504);
      if (state.pending.get(job.id) === entry) {
        state.pending.delete(job.id);
        entry.reject(error);
      }
      fail(error);
    }, (boundSeconds + 60) * 1000);
  });
  let note: InvestigatorNote;
  try {
    note = await Promise.race([result, timeout]);
  } finally {
    clearTimeout(timer!);
  }
  const recorded = await recordInvestigatorNote(services, actor, work!.id, { question: input.question, head: input.head, ...note });
  return { delegated: true as const, ...recorded };
}

export function restartInvestigatorAsks(services: Services, actor: Principal, body: unknown) {
  demand(actor.role === 'coordinator', 'Only the host coordinator restarts investigator asks', 403);
  const { host } = z.object({ host: z.string().min(1) }).strict().parse(body);
  const state = stateFor(services);
  state.coordinators.set(host, Date.now());
  let interrupted = 0;
  for (const [id, pending] of state.pending) {
    if (pending.job.host !== host || pending.executor !== actor.id) continue;
    state.pending.delete(id);
    pending.reject(new Refusal('Investigator interrupted by coordinator restart; retry ask', 409));
    interrupted++;
  }
  return { interrupted };
}

export function takeInvestigatorAsks(services: Services, actor: Principal, body: unknown) {
  demand(actor.role === 'coordinator', 'Only the host coordinator runs investigator asks', 403);
  const { host } = z.object({ host: z.string().min(1) }).strict().parse(body);
  const state = stateFor(services);
  state.coordinators.set(host, Date.now());
  const jobs: InvestigatorAskJob[] = [];
  for (const pending of state.pending.values()) {
    if (pending.job.host !== host || pending.executor) continue;
    pending.executor = actor.id;
    jobs.push(pending.job);
  }
  return jobs;
}

export function finishInvestigatorAsk(services: Services, actor: Principal, body: unknown) {
  demand(actor.role === 'coordinator', 'Only the host coordinator returns investigator asks', 403);
  const input = z.object({ id: z.string().uuid(), note: noteSchema }).strict().parse(body);
  const state = stateFor(services);
  const pending = state.pending.get(input.id);
  demand(pending && pending.executor === actor.id, 'No investigator ask assigned to this coordinator', 409);
  state.pending.delete(input.id);
  pending!.resolve(input.note);
  return { accepted: true };
}
