import type pg from 'pg';
import type { Work } from '../model.js';
import { advisoryLocks } from './locks.js';
import { applyWorkDelta, routineSaveKinds, workDiff } from './snapshot-delta.js';
import { DELIVERY_EVENT_PREDICATE } from './tables/production.js';
import { setting } from '../setting.js';

/**
 * Ledger compaction (GY-979, GY-4132): deletes expired routine, bookkeeping and registry rows
 * by kind and age (`events_kind_created`) in short audited batches, preserving reconstruction,
 * stage timelines, delivery events, cited revisions, and merged-not-done items.
 */
export const ledgerRetentionMs = 14 * 24 * 60 * 60 * 1000;
export function configuredLedgerRetentionMs(env: NodeJS.ProcessEnv = process.env) {
  const days = Number(setting('LEDGER_RETENTION_DAYS', env));
  return Number.isFinite(days) && days >= 1 ? Math.floor(days * 24 * 60 * 60 * 1000) : ledgerRetentionMs;
}
export const ledgerCompactionBatch = 2_000;
export const ledgerCompactionIntervalMs = 10 * 60_000;
export const ledgerCompactedKind = 'ledger.compacted';
export const expiringKinds = ['agent-registry.observed', 'agent-registry.session-ended', 'agent-registry.sessions-settled'] as const;
export const expiringRetentionMs = 7 * 24 * 60 * 60 * 1000;
/** Registry selections expire after the fortnight reviewDiversity reads back (GY-4471). */
export const selectedKind = 'agent-registry.selected';
export const selectedRetentionMs = 14 * 24 * 60 * 60 * 1000;
export const boundedKinds = ['github.observed', 'github.queue', 'heartbeat', 'merge-writer.trial-step'] as const;

export const compactionStatementTimeoutMs = 4_500;
const vacuumAfterRows = 1_000;
/** GY-4491: a round that removed this many bytes vacuums as well: a few large rows free what 1,000 small ones do. */
const vacuumAfterBytes = 50 * 1e6;
const vacuumStatementTimeoutMs = 30_000;
const maxDependents = 100;
const moveBasesSpanChunk = 250;
const moveBasesDepRows = 100;
const moveBasesBaseChunk = 10;
const moveBasesPromoteChunk = 10;
const moveBasesRebaseChunk = 50;
const deleteEventsChunk = 200;
const ledgerCompactionBudgetMs = 60_000;
const ledgerCompactionBatches = 20;
const ledgerCompactionPauseMs = 100;
const expiringBatch = 1_000;
const rewriteAfterBytes = 1e9;
const bookkeepingKinds = ['loop-state.saved', 'loop-state.migrated'] as const;
const boundedSet = new Set<string>(boundedKinds);
// Clear delta-only routine kinds before reconciled so expired deltas go before their whole bases.
const routineOnlyKinds = [
  ...routineSaveKinds.filter(kind => !boundedSet.has(kind) && kind !== 'reconciled'),
  ...routineSaveKinds.filter(kind => !boundedSet.has(kind) && kind === 'reconciled'),
];

const literal = (list: readonly string[]) => `ARRAY[${list.map(kind => `'${kind}'`).join(',')}]::text[]`;
const kinds = literal([...new Set([...routineSaveKinds, ...bookkeepingKinds, ...expiringKinds, selectedKind, ...boundedKinds])]);

/** Events immutability trigger: allows only compactable DELETEs and delta-rewrite UPDATEs inside compaction. */
export const eventsImmutableDdl = `CREATE OR REPLACE FUNCTION graphyard_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('graphyard.ledger_compaction', true) = 'on' AND OLD.kind = ANY(${kinds}) THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND current_setting('graphyard.ledger_compaction', true) = 'on'
    AND NEW.seq = OLD.seq AND NEW.work_id IS NOT DISTINCT FROM OLD.work_id AND NEW.actor = OLD.actor AND NEW.kind = OLD.kind AND NEW.created_at = OLD.created_at
    AND OLD.payload ? 'delta' THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'The event ledger is append-only';
END $$;
DROP TRIGGER IF EXISTS immutable_events ON events;
CREATE TRIGGER immutable_events BEFORE UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION graphyard_events_immutable();`;

export const batchLookupSql = `SELECT seq, work_id, created_at::text AS created_at_text FROM events
  WHERE kind = $1 AND created_at < $2 ORDER BY created_at LIMIT $3`;
const batchLookupNextSql = `SELECT seq, work_id, created_at::text AS created_at_text FROM events
  WHERE kind = $1 AND created_at >= $3::timestamptz AND created_at < $2
    AND (created_at > $3::timestamptz OR seq <> ALL($4::bigint[]))
  ORDER BY created_at LIMIT $5`;

const batchItems = `WITH items AS MATERIALIZED (SELECT w.work_id,
    -- Range bounds + leading work_id in ORDER BY keep Postgres on events_work_delivery / events_work instead of scanning events_pkey.
    (SELECT x.payload->'work'->'delivery'->>'authorizationRevision' FROM events x
      WHERE x.work_id >= w.work_id AND x.work_id <= w.work_id AND ${DELIVERY_EVENT_PREDICATE}
      ORDER BY x.work_id, x.seq LIMIT 1) AS cited,
    (SELECT n.seq FROM events n
      WHERE n.work_id >= w.work_id AND n.work_id <= w.work_id AND (n.payload ? 'work' OR n.payload ? 'delta')
      ORDER BY n.work_id DESC, n.seq DESC LIMIT 1) AS newest,
    -- Each item keeps its latest github.observed whatever its age (GY-4471).
    (SELECT o.seq FROM events o
      WHERE o.work_id >= w.work_id AND o.work_id <= w.work_id AND o.kind = 'github.observed'
      ORDER BY o.work_id DESC, o.seq DESC LIMIT 1) AS observed
    FROM (SELECT DISTINCT work_id FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NOT NULL) w JOIN work_index i ON i.id = w.work_id
    WHERE NOT COALESCE(i.pr_state = 'merged' AND i.stage IS DISTINCT FROM 'done', false))`;
const batchLooseSql = `${batchItems}
  SELECT e.seq FROM events e JOIN items c ON c.work_id = e.work_id
  WHERE e.seq = ANY($1::bigint[]) AND NOT (e.payload ? 'work')
    AND c.cited IS DISTINCT FROM (e.payload->'delta'->>'revision')
    AND e.seq < c.newest AND e.seq IS DISTINCT FROM c.observed
  UNION ALL
  SELECT seq FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL`;
const batchWholeSql = `${batchItems}
  SELECT e.seq, e.work_id FROM events e JOIN items c ON c.work_id = e.work_id
  CROSS JOIN LATERAL (SELECT p.payload->'work'->'stage' AS stage, p.payload->'work'->'delivery' AS delivery FROM events p
    WHERE p.work_id = e.work_id AND p.seq < e.seq AND p.payload ? 'work' ORDER BY p.seq DESC LIMIT 1) prev
  WHERE e.seq = ANY($1::bigint[]) AND e.payload ? 'work'
    AND c.cited IS DISTINCT FROM (e.payload->'work'->>'revision')
    AND prev.stage IS NOT DISTINCT FROM e.payload->'work'->'stage'
    AND prev.delivery IS NOT DISTINCT FROM e.payload->'work'->'delivery'
    AND e.seq < c.newest AND e.seq IS DISTINCT FROM c.observed
    AND NOT EXISTS (SELECT 1 FROM events x WHERE x.seq = e.seq AND ${DELIVERY_EVENT_PREDICATE})
  ORDER BY e.seq`;
const saveProgressSql = `INSERT INTO ledger_compaction_cursor(id, seq, progress) VALUES(true, $1, $2)
  ON CONFLICT (id) DO UPDATE SET seq = EXCLUDED.seq, progress = EXCLUDED.progress`;

export interface LedgerCompaction { removed: Record<string, number>; total: number; batches: number; cutoff: string; cursor: number; skipped?: 'busy'; slowestBatchMs?: number; vacuumed?: boolean }
export interface CompactionRun { at: string; rows: number; bytes: number; removed: Record<string, { rows: number; bytes: number }>; vacuumed?: boolean }
let lastRun: CompactionRun | null = null;
let lastFailure: { at: string; message: string } | null = null;
export const lastCompaction = () => lastRun;
const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e3).toFixed(1)} KB`;

export function compactionLine(run: CompactionRun | null, now = Date.now(), failure = lastFailure) {
  const ago = (at: string) => `${Math.floor((now - Date.parse(at)) / 60_000)} min ago`;
  const failed = failure && (!run || failure.at > run.at) ? `Compaction failed ${ago(failure.at)}: ${failure.message}` : '';
  if (!run) return failed || 'Compaction has not run since the server started';
  const top = Object.entries(run.removed).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 4).map(([kind, k]) => `${kind} ${k.rows} rows ${size(k.bytes)}`);
  return `Compaction ran ${ago(run.at)}: removed ${run.rows} rows, ${size(run.bytes)}${top.length ? ` (${top.join(', ')})` : ''}${run.vacuumed ? ', vacuumed events' : ''}${failed ? `. ${failed}` : ''}`;
}

type DependentDelta = { base_seq: string; seq: string; payload: Record<string, unknown> };
type SpanRow = { seq: string; work_id: string; next_seq: string | null; span_count: number };
type StepContext = { step: string; kind: string; batch: number };
type CompactionProgress = { kind: string; afterAt: string | null; keptAtSame: string[]; retentionMs: number };
type CompactionOptions = { retentionMs?: number; batch?: number; batches?: number; budgetMs?: number; actor?: string; pauseMs?: number; vacuumAfterRows?: number; vacuumTimeoutMs?: number };
type DeletedRow = { seq?: string; kind: string; bytes: number };
type Candidate = { seq: string; work_id: string | null; created_at_text: string };
type Target = { kind: string; window: 'bounded' | 'retention'; unowned: boolean };
type Cursor = { index: number; afterAt: string | null; keptAtSame: string[] };

const targets: Target[] = [
  ...boundedKinds.map(kind => ({ kind, window: 'bounded' as const, unowned: false })),
  ...routineOnlyKinds.map(kind => ({ kind, window: 'retention' as const, unowned: false })),
  ...bookkeepingKinds.map(kind => ({ kind, window: 'retention' as const, unowned: true })),
];

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function groupBy<T>(items: T[], key: (item: T) => string) {
  const map = new Map<string, T[]>();
  for (const item of items) { const k = key(item); const list = map.get(k); if (list) list.push(item); else map.set(k, [item]); }
  return map;
}
function tallyRows(rows: DeletedRow[]) {
  const removed: Record<string, number> = {}, bytes: Record<string, number> = {};
  let totalBytes = 0;
  for (const row of rows) { const b = Number(row.bytes); removed[row.kind] = (removed[row.kind] ?? 0) + 1; bytes[row.kind] = (bytes[row.kind] ?? 0) + b; totalBytes += b; }
  return { removed, bytes, totalBytes };
}
function addTotals(into: Record<string, number>, add: Record<string, number>) {
  for (const [k, n] of Object.entries(add)) into[k] = (into[k] ?? 0) + n;
}
async function withTx<T>(pool: pg.Pool, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
}
async function deleteEvents(db: pg.PoolClient, seqs: string[], unowned = false): Promise<DeletedRow[]> {
  if (!seqs.length) return [];
  const rows: DeletedRow[] = [];
  const sql = `DELETE FROM events WHERE seq = ANY($1::bigint[])${unowned ? ' AND work_id IS NULL' : ''} RETURNING seq, kind, pg_column_size(payload) AS bytes`;
  for (let i = 0; i < seqs.length; i += deleteEventsChunk) {
    rows.push(...(await db.query(sql, [seqs.slice(i, i + deleteEventsChunk)])).rows as DeletedRow[]);
  }
  return rows;
}
const writeAudit = (db: pg.PoolClient, actor: string, details: Record<string, unknown>) =>
  db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', [actor, ledgerCompactedKind, JSON.stringify({ details })]);

function wrapFailure(ctx: StepContext, error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(`${ctx.step} on ${ctx.kind} (batch ${ctx.batch}): ${raw}`, { cause: error });
  if (error && typeof error === 'object' && 'code' in error) (wrapped as { code?: unknown }).code = (error as { code?: unknown }).code;
  return wrapped;
}

/**
 * Promote/rebase surviving deltas off `wholeRows`. A save extends the item's newest whole row and a promotion
 * re-bases every later delta, so a whole row's dependents all lie before the item's next whole row (GY-4407):
 * a whole row with more than `maxDependents` rows in that span is kept, every read/write is chunked by rows,
 * and deltas are resolved in memory from one base read instead of calling `graphyard_event_work` per row (GY-4415).
 */
async function moveBasesForward(db: pg.PoolClient, wholeRows: { seq: string; work_id: string }[], ctx: StepContext): Promise<string[]> {
  if (!wholeRows.length) return [];
  const spans: SpanRow[] = [];
  for (let i = 0; i < wholeRows.length; i += moveBasesSpanChunk) {
    const chunk = wholeRows.slice(i, i + moveBasesSpanChunk);
    ctx.step = 'moveBases.spans';
    spans.push(...(await db.query(
      `SELECT w.seq, w.work_id, nxt.seq AS next_seq, span.n AS span_count FROM unnest($1::uuid[], $2::bigint[]) AS w(work_id, seq)
       LEFT JOIN LATERAL (SELECT n.seq FROM events n WHERE n.work_id = w.work_id AND n.seq > w.seq AND n.payload ? 'work' ORDER BY n.seq LIMIT 1) nxt ON true
       CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM (SELECT 1 FROM events d WHERE d.work_id = w.work_id AND d.seq > w.seq AND (nxt.seq IS NULL OR d.seq < nxt.seq) LIMIT $3) s) span
       WHERE span.n < $3`,
      [chunk.map(w => w.work_id), chunk.map(w => w.seq), maxDependents + 1],
    )).rows as SpanRow[]);
  }
  const withSpan = spans.filter(s => s.span_count > 0);
  const dependents: DependentDelta[] = [];
  for (let i = 0; i < withSpan.length; ) {
    const chunk: SpanRow[] = [];
    let rowsBudget = 0;
    while (i < withSpan.length && chunk.length < moveBasesSpanChunk && (!chunk.length || rowsBudget + withSpan[i].span_count <= moveBasesDepRows)) {
      rowsBudget += withSpan[i].span_count;
      chunk.push(withSpan[i++]);
    }
    ctx.step = 'moveBases.dependents';
    dependents.push(...(await db.query(
      `SELECT w.seq::text AS base_seq, e.seq, e.payload
       FROM unnest($1::uuid[], $2::bigint[], $3::bigint[]) AS w(work_id, seq, next_seq)
       JOIN events e ON e.work_id = w.work_id AND e.seq > w.seq AND (w.next_seq IS NULL OR e.seq < w.next_seq)
       WHERE e.payload ? 'delta' AND e.payload->'delta'->>'base' = w.seq::text
       ORDER BY e.seq`,
      [chunk.map(w => w.work_id), chunk.map(w => w.seq), chunk.map(w => w.next_seq)],
    )).rows as DependentDelta[]);
  }
  const byBase = groupBy(dependents, d => d.base_seq);
  const baseSeqs = [...byBase.keys()];
  const baseDocs = new Map<string, Work>();
  for (let i = 0; i < baseSeqs.length; i += moveBasesBaseChunk) {
    ctx.step = 'moveBases.bases';
    const chunk = baseSeqs.slice(i, i + moveBasesBaseChunk);
    for (const row of (await db.query(`SELECT seq::text AS seq, payload->'work' AS work FROM events WHERE seq = ANY($1::bigint[])`, [chunk])).rows as { seq: string; work: Work | null }[]) {
      if (row.work) baseDocs.set(row.seq, row.work);
    }
  }
  const promoteSeqs: string[] = [], promoteDocs: string[] = [], rebaseSeqs: string[] = [], rebasePayloads: string[] = [], deletable: string[] = [];
  for (const w of spans) {
    const deps = byBase.get(String(w.seq));
    if (!deps?.length) { deletable.push(w.seq); continue; }
    const baseWork = baseDocs.get(String(w.seq));
    if (!baseWork) continue;
    const docs = deps.map(d => applyWorkDelta(baseWork, d.payload));
    if (docs.some(d => !d)) continue;
    const firstDoc = docs[0]!;
    promoteSeqs.push(deps[0].seq);
    promoteDocs.push(JSON.stringify(firstDoc));
    for (let j = 1; j < deps.length; j++) {
      const dep = deps[j], doc = docs[j]!;
      const { delta: _old, ...rest } = dep.payload;
      rebaseSeqs.push(dep.seq);
      rebasePayloads.push(JSON.stringify({
        ...rest,
        delta: { base: Number(deps[0].seq), revision: doc.revision, updatedAt: doc.updatedAt, lease: doc.lease ?? null, submission: doc.submission ?? null, ops: workDiff(firstDoc, doc) },
      }));
    }
    deletable.push(w.seq);
  }
  for (let i = 0; i < promoteSeqs.length; i += moveBasesPromoteChunk) {
    ctx.step = 'moveBases.promote';
    await db.query(
      `UPDATE events e SET payload = (e.payload - 'delta' - 'stage') || jsonb_build_object('work', u.doc), stage = u.doc->>'stage' FROM unnest($1::bigint[], $2::jsonb[]) AS u(seq, doc) WHERE e.seq = u.seq`,
      [promoteSeqs.slice(i, i + moveBasesPromoteChunk), promoteDocs.slice(i, i + moveBasesPromoteChunk)],
    );
  }
  for (let i = 0; i < rebaseSeqs.length; i += moveBasesRebaseChunk) {
    ctx.step = 'moveBases.rebase';
    await db.query(
      `UPDATE events e SET payload = u.payload FROM unnest($1::bigint[], $2::jsonb[]) AS u(seq, payload) WHERE e.seq = u.seq`,
      [rebaseSeqs.slice(i, i + moveBasesRebaseChunk), rebasePayloads.slice(i, i + moveBasesRebaseChunk)],
    );
  }
  return deletable;
}

async function deleteBatch(db: pg.PoolClient, seqs: string[], unowned: boolean, ctx: StepContext): Promise<DeletedRow[]> {
  if (unowned) { ctx.step = 'deleteUnowned'; return deleteEvents(db, seqs, true); }
  ctx.step = 'selectLoose';
  const looseSeqs = (await db.query(batchLooseSql, [seqs])).rows.map(r => r.seq as string);
  ctx.step = 'deleteLoose';
  const rows = await deleteEvents(db, looseSeqs);
  ctx.step = 'selectWhole';
  const wholeRows = (await db.query(batchWholeSql, [seqs])).rows as { seq: string; work_id: string }[];
  if (wholeRows.length) {
    const workIds = [...new Set(wholeRows.map(w => w.work_id))];
    ctx.step = 'lockItems';
    const locked = new Set((await db.query('SELECT id FROM work_items WHERE id = ANY($1::uuid[]) FOR UPDATE SKIP LOCKED', [workIds])).rows.map(r => r.id as string));
    const deletable = await moveBasesForward(db, wholeRows.filter(w => locked.has(w.work_id)), ctx);
    ctx.step = 'deleteWhole';
    rows.push(...await deleteEvents(db, deletable));
  }
  return rows;
}

function advanceCursor(cursor: Cursor, candidates: Candidate[], deletedSeqs: Set<string>, batch: number, retentionMs: number) {
  if (candidates.length < batch) {
    const index = cursor.index + 1;
    const next: Cursor = { index, afterAt: null, keptAtSame: [] };
    const progress: CompactionProgress | null = index < targets.length ? { kind: targets[index].kind, afterAt: null, keptAtSame: [], retentionMs } : null;
    return { next, progress };
  }
  const last = candidates[candidates.length - 1];
  const keptAtLast = candidates.filter(c => c.created_at_text === last.created_at_text && !deletedSeqs.has(c.seq)).map(c => c.seq);
  const keptAtSame = last.created_at_text === cursor.afterAt ? [...cursor.keptAtSame, ...keptAtLast] : keptAtLast;
  const next: Cursor = { index: cursor.index, afterAt: last.created_at_text, keptAtSame };
  return { next, progress: { kind: targets[cursor.index].kind, afterAt: next.afterAt, keptAtSame, retentionMs } };
}

/** Compact expired ledger rows in bounded resumable batches; retries at half batch size on statement timeout. */
export async function compactLedger(pool: pg.Pool, options: CompactionOptions = {}): Promise<LedgerCompaction> {
  try { return await compactBatches(pool, options); }
  catch (error) { lastFailure = { at: new Date().toISOString(), message: error instanceof Error ? error.message : String(error) }; throw error; }
}

async function compactBatches(pool: pg.Pool, options: CompactionOptions): Promise<LedgerCompaction> {
  const retentionMs = Math.max(0, Math.floor(options.retentionMs ?? ledgerRetentionMs));
  const boundedMs = Math.min(retentionMs, expiringRetentionMs);
  let batch = Math.max(1, Math.floor(options.batch ?? ledgerCompactionBatch));
  const maxBatches = options.batches !== undefined ? Math.max(1, Math.floor(options.batches)) : Infinity;
  const budgetMs = Math.max(0, Math.floor(options.budgetMs ?? ledgerCompactionBudgetMs));
  const pauseMs = options.pauseMs ?? ledgerCompactionPauseMs;
  const startedAt = Date.now();

  const removed: Record<string, number> = {}, bytes: Record<string, number> = {};
  const freedBytes = () => Object.values(bytes).reduce((sum, n) => sum + n, 0);
  let total = 0, ran = 0, inspected = 0, slowestBatchMs = 0, cutoff = new Date(startedAt - retentionMs), boundedCutoff = new Date(startedAt - boundedMs);
  let measured = false, loadedProgress = false, lastSeq = '0', stoppedEarly = false;
  let cursor: Cursor = { index: 0, afterAt: null, keptAtSame: [] };

  const recordRun = (vacuumed = false) => {
    const byKind = Object.fromEntries(Object.entries(removed).map(([kind, rows]) => [kind, { rows, bytes: bytes[kind] }]));
    lastRun = { at: new Date().toISOString(), rows: total, bytes: freedBytes(), removed: byKind, ...(vacuumed ? { vacuumed: true } : {}) };
  };

  while (cursor.index < targets.length) {
    if (ran >= maxBatches || (inspected > 0 && Date.now() - startedAt >= budgetMs)) { stoppedEarly = true; break; }
    const batchStartedAt = performance.now();
    const ctx: StepContext = { step: 'lock', kind: targets[cursor.index].kind, batch };
    let step: { busy: true } | { busy: false; next: Cursor; candidates: number; rows: DeletedRow[]; lastSeq: string };
    try {
      step = await withTx(pool, async db => {
        if (!(await db.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [advisoryLocks.ledgerCompaction])).rows[0].ok) return { busy: true as const };
        await db.query(`SET LOCAL statement_timeout = '${compactionStatementTimeoutMs}ms'`);
        if (!loadedProgress) {
          loadedProgress = true;
          ctx.step = 'loadProgress';
          const saved = (await db.query('SELECT progress FROM ledger_compaction_cursor WHERE id = true')).rows[0]?.progress as CompactionProgress | null | undefined;
          const idx = saved?.retentionMs === retentionMs && typeof saved.kind === 'string' ? targets.findIndex(t => t.kind === saved.kind) : -1;
          if (idx >= 0) cursor = { index: idx, afterAt: typeof saved!.afterAt === 'string' ? saved!.afterAt : null, keptAtSame: Array.isArray(saved!.keptAtSame) ? saved!.keptAtSame.map(String) : [] };
        }
        if (!measured) {
          measured = true;
          ctx.step = 'measureCutoff';
          ({ cutoff, boundedCutoff } = (await db.query(
            `SELECT clock_timestamp() - ($1::text||' milliseconds')::interval AS cutoff, clock_timestamp() - ($2::text||' milliseconds')::interval AS "boundedCutoff"`,
            [String(retentionMs), String(boundedMs)],
          )).rows[0]);
        }
        const target = targets[cursor.index];
        ctx.kind = target.kind;
        ctx.step = 'lookup';
        const kindCutoff = target.window === 'bounded' ? boundedCutoff : cutoff;
        const candidates = (cursor.afterAt === null
          ? await db.query(batchLookupSql, [target.kind, kindCutoff, batch])
          : await db.query(batchLookupNextSql, [target.kind, kindCutoff, cursor.afterAt, cursor.keptAtSame, batch])
        ).rows as Candidate[];

        let rows: DeletedRow[] = [];
        let batchLastSeq = lastSeq;
        if (candidates.length) {
          await db.query("SET LOCAL graphyard.ledger_compaction = 'on'");
          rows = await deleteBatch(db, candidates.map(c => c.seq), target.unowned, ctx);
          if (rows.length) {
            ctx.step = 'writeAudit';
            const t = tallyRows(rows);
            const seqs = rows.map(r => Number(r.seq));
            await writeAudit(db, options.actor ?? 'graphyard', {
              removed: t.removed, total: rows.length, bytes: t.totalBytes, bytesByKind: t.bytes,
              cutoff: new Date(kindCutoff).toISOString(), retentionMs: target.window === 'bounded' ? boundedMs : retentionMs,
              firstSeq: Math.min(...seqs), lastSeq: Math.max(...seqs),
            });
          }
          batchLastSeq = candidates[candidates.length - 1].seq;
        }
        const { next, progress } = advanceCursor(cursor, candidates, new Set(rows.map(r => r.seq!)), batch, retentionMs);
        ctx.step = 'saveProgress';
        await db.query(saveProgressSql, [batchLastSeq, progress ? JSON.stringify(progress) : null]);
        return { busy: false as const, next, candidates: candidates.length, rows, lastSeq: batchLastSeq };
      });
    } catch (error) {
      if ((error as { code?: string }).code !== '57014' || batch === 1) throw wrapFailure(ctx, error);
      batch = Math.ceil(batch / 2);
      continue;
    }

    if (step.busy) return { removed, total, batches: ran, cutoff: new Date(cutoff).toISOString(), cursor: Number(lastSeq), skipped: 'busy' };
    cursor = step.next;
    lastSeq = step.lastSeq;
    if (step.candidates) {
      const t = tallyRows(step.rows);
      addTotals(removed, t.removed); addTotals(bytes, t.bytes);
      total += step.rows.length;
      inspected++;
      slowestBatchMs = Math.max(slowestBatchMs, performance.now() - batchStartedAt);
      if (step.rows.length) ran++;
      recordRun();
      if (step.candidates >= batch && pauseMs > 0) await sleep(pauseMs);
    }
  }

  let rewritten = false;
  if (!stoppedEarly) {
    const expired = await expireEvents(pool, { pauseMs });
    addTotals(removed, expired.removed); addTotals(bytes, expired.bytes);
    total += expired.total;
    rewritten = expired.rewritten;
  }
  const vacuumThreshold = Math.max(1, Math.floor(options.vacuumAfterRows ?? vacuumAfterRows));
  const vacuumed = !rewritten && (total >= vacuumThreshold || freedBytes() >= vacuumAfterBytes)
    ? await vacuumEvents(pool, options.vacuumTimeoutMs ?? vacuumStatementTimeoutMs)
    : false;
  recordRun(vacuumed);
  return { removed, total, batches: ran, cutoff: new Date(cutoff).toISOString(), cursor: stoppedEarly ? Number(lastSeq) || 1 : 0, slowestBatchMs, vacuumed };
}

/**
 * Run a bounded, online VACUUM (ANALYZE) on events outside any transaction so dead space is reclaimed
 * without blocking queries (GY-4485). The server also runs it once after each start (GY-4491).
 */
export async function vacuumEvents(pool: pg.Pool, timeoutMs = vacuumStatementTimeoutMs): Promise<boolean> {
  const db = await pool.connect();
  let failed: Error | undefined;
  try {
    await db.query(`SET statement_timeout = '${Math.max(1, Math.floor(timeoutMs))}ms'`);
    await db.query("SET lock_timeout = '5s'");
    await db.query('VACUUM (ANALYZE) events');
    return true;
  } catch (error) {
    failed = error as Error;
    console.error('events online vacuum failed', failed.message);
    return false;
  } finally {
    db.release(failed ?? true);
  }
}

let freedSinceRewrite = 0;
/** Delete expired `expiringKinds` (and, after 14 days, `agent-registry.selected`) rows in short audited batches; rewrites the events table once a large catch-up finishes. */
export async function expireEvents(pool: pg.Pool, options: { retentionMs?: number; batch?: number; batches?: number; pauseMs?: number; rewriteAfterBytes?: number } = {}) {
  const expiringMs = options.retentionMs ?? expiringRetentionMs;
  let batch = Math.max(1, Math.floor(options.batch ?? expiringBatch));
  const maxBatches = options.batches ?? ledgerCompactionBatches;
  const removed: Record<string, number> = {}, bytes: Record<string, number> = {};
  const expiries = [...expiringKinds.map(kind => ({ kind, retentionMs: expiringMs })), { kind: selectedKind, retentionMs: selectedRetentionMs }];
  let total = 0, ran = 0, kindIndex = 0;
  while (ran < maxBatches && kindIndex < expiries.length) {
    const { kind, retentionMs } = expiries[kindIndex];
    const ctx: StepContext = { step: 'expire', kind, batch };
    let rows: DeletedRow[];
    try {
      rows = await withTx(pool, async db => {
        await db.query(`SET LOCAL statement_timeout = '${compactionStatementTimeoutMs}ms'`);
        await db.query("SET LOCAL graphyard.ledger_compaction = 'on'");
        const deleted = (await db.query(
          `DELETE FROM events WHERE seq = ANY(ARRAY(SELECT seq FROM events WHERE kind = $1 AND work_id IS NULL
            AND created_at < clock_timestamp() - ($2::text||' milliseconds')::interval ORDER BY created_at LIMIT $3)) RETURNING kind, pg_column_size(payload) AS bytes`,
          [kind, String(retentionMs), batch],
        )).rows as DeletedRow[];
        if (deleted.length) {
          ctx.step = 'expire.audit';
          const t = tallyRows(deleted);
          await writeAudit(db, 'graphyard', { removed: t.removed, total: deleted.length, bytes: t.totalBytes, bytesByKind: t.bytes, retentionMs });
        }
        return deleted;
      });
    } catch (error) {
      if ((error as { code?: string }).code !== '57014' || batch === 1) throw wrapFailure(ctx, error);
      batch = Math.ceil(batch / 2);
      continue;
    }
    const t = tallyRows(rows);
    freedSinceRewrite += t.totalBytes;
    addTotals(removed, t.removed); addTotals(bytes, t.bytes);
    total += rows.length;
    if (rows.length) ran++;
    if (rows.length < batch) kindIndex++;
    else if (ran < maxBatches) await sleep(options.pauseMs ?? ledgerCompactionPauseMs);
  }
  const done = kindIndex >= expiries.length;
  let rewritten = false;
  if (done && freedSinceRewrite >= (options.rewriteAfterBytes ?? rewriteAfterBytes)) {
    const db = await pool.connect();
    let failed: Error | undefined;
    try {
      await db.query("SET statement_timeout = 0; SET lock_timeout = '5s'");
      await db.query('VACUUM (FULL, ANALYZE) events');
      rewritten = true;
    } catch (error) { failed = error as Error; console.error('events table rewrite failed', failed.message); } finally { freedSinceRewrite = 0; db.release(failed ?? true); }
  }
  return { removed, bytes, total, done, rewritten };
}
