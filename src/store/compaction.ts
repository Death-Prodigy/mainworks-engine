import type pg from 'pg';
import type { Work } from '../model.js';
import { advisoryLocks } from './locks.js';
import { applyWorkDelta, routineSaveKinds, workDiff } from './snapshot-delta.js';
import { DELIVERY_EVENT_PREDICATE } from './tables/production.js';
import { setting } from '../setting.js';

/**
 * Ledger compaction (GY-979, GY-4132): deletes expired routine, bookkeeping and registry rows
 * by kind and age (`events_kind_created`) in one bounded, resumable loop, preserving
 * reconstruction, stage timelines, delivery events, cited revisions, and merged-not-done items.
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

const vacuumAfterRows = 1_000, vacuumAfterBytes = 50 * 1e6, vacuumStatementTimeoutMs = 30_000;
const maxDependents = 100, deleteEventsChunk = 25;
const ledgerCompactionBudgetMs = 60_000, ledgerCompactionBatches = 20, ledgerCompactionPauseMs = 100;
const expiringBatch = 1_000, rewriteAfterBytes = 1e9;
const bookkeepingKinds = ['loop-state.saved', 'loop-state.migrated'] as const;
const boundedSet = new Set<string>(boundedKinds);
// Clear delta-only routine kinds before reconciled so expired deltas go before their whole bases.
const routineOnlyKinds = [
  ...routineSaveKinds.filter(kind => !boundedSet.has(kind) && kind !== 'reconciled'),
  ...routineSaveKinds.filter(kind => !boundedSet.has(kind) && kind === 'reconciled'),
];
const kinds = `ARRAY[${[...new Set([...routineSaveKinds, ...bookkeepingKinds, ...expiringKinds, selectedKind, ...boundedKinds])].map(kind => `'${kind}'`).join(',')}]::text[]`;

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

// Range bounds + leading kind in ORDER BY keep Postgres on events_kind_created instead of scanning events_created and filtering kind.
export const batchLookupSql = `SELECT seq, work_id, created_at::text AS created_at_text FROM events
  WHERE kind >= $1 AND kind <= $1 AND created_at < $2 ORDER BY kind, created_at LIMIT $3`;
const batchLookupNextSql = `SELECT seq, work_id, created_at::text AS created_at_text FROM events
  WHERE kind >= $1 AND kind <= $1 AND created_at >= $3::timestamptz AND created_at < $2
    AND (created_at > $3::timestamptz OR seq <> ALL($4::bigint[])) ORDER BY kind, created_at LIMIT $5`;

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
type CompactionOptions = { retentionMs?: number; batch?: number; batches?: number; budgetMs?: number; actor?: string; pauseMs?: number; vacuumAfterRows?: number; vacuumTimeoutMs?: number };
type DeletedRow = { seq?: string; kind: string; bytes: number };
type Target = { kind: string; retentionMs: number; unowned: boolean };

let lastRun: CompactionRun | null = null;
let lastFailure: { at: string; message: string } | null = null;
let freedSinceRewrite = 0;
export const lastCompaction = () => lastRun;
const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e3).toFixed(1)} KB`;

export function compactionLine(run: CompactionRun | null, now = Date.now(), failure = lastFailure) {
  const ago = (at: string) => `${Math.floor((now - Date.parse(at)) / 60_000)} min ago`;
  const failed = failure && (!run || failure.at > run.at) ? `Compaction failed ${ago(failure.at)}: ${failure.message}` : '';
  if (!run) return failed || 'Compaction has not run since the server started';
  const top = Object.entries(run.removed).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 4).map(([kind, k]) => `${kind} ${k.rows} rows ${size(k.bytes)}`);
  return `Compaction ran ${ago(run.at)}: removed ${run.rows} rows, ${size(run.bytes)}${top.length ? ` (${top.join(', ')})` : ''}${run.vacuumed ? ', vacuumed events' : ''}${failed ? `. ${failed}` : ''}`;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const addTotals = (into: Record<string, number>, add: Record<string, number>) => { for (const [k, n] of Object.entries(add)) into[k] = (into[k] ?? 0) + n; };
const recordRun = (removed: Record<string, number>, bytes: Record<string, number>, total: number, totalBytes: number, vacuumed = false) => {
  const byKind = Object.fromEntries(Object.entries(removed).map(([kind, rows]) => [kind, { rows, bytes: bytes[kind] }]));
  lastRun = { at: new Date().toISOString(), rows: total, bytes: totalBytes, removed: byKind, ...(vacuumed ? { vacuumed: true } : {}) };
};
function tallyRows(rows: DeletedRow[]) {
  const removed: Record<string, number> = {}, bytes: Record<string, number> = {};
  let totalBytes = 0;
  for (const row of rows) { const b = Number(row.bytes); removed[row.kind] = (removed[row.kind] ?? 0) + 1; bytes[row.kind] = (bytes[row.kind] ?? 0) + b; totalBytes += b; }
  return { removed, bytes, totalBytes };
}
async function chunked<T, R>(items: T[], limit: number, fn: (chunk: T[]) => Promise<R[]>, weight?: (item: T) => number): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; ) {
    let end = i + 1;
    if (weight) { let sum = weight(items[i]); while (end < items.length && end - i < limit && sum + weight(items[end]) <= limit) sum += weight(items[end++]); }
    else end = Math.min(items.length, i + limit);
    out.push(...await fn(items.slice(i, end)));
    i = end;
  }
  return out;
}
async function withTx<T>(pool: pg.Pool, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try { await db.query('BEGIN'); const result = await fn(db); await db.query('COMMIT'); return result; }
  catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
  finally { db.release(); }
}
const deleteEvents = (db: pg.PoolClient, seqs: string[], unowned = false) =>
  chunked(
    seqs.length > deleteEventsChunk ? [...seqs].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)) : seqs,
    deleteEventsChunk,
    chunk =>
      db.query(`DELETE FROM events WHERE seq = ANY($1::bigint[])${unowned ? ' AND work_id IS NULL' : ''} RETURNING seq, kind, pg_column_size(payload) AS bytes`, [chunk])
        .then(r => r.rows as DeletedRow[]),
  );

/** Promote/rebase surviving deltas off `wholeRows` in row-bounded chunks, resolving deltas in memory from one base read. */
async function moveBasesForward(db: pg.PoolClient, wholeRows: { seq: string; work_id: string }[], ctx: { step: string }): Promise<string[]> {
  if (!wholeRows.length) return [];
  ctx.step = 'moveBases.spans';
  const spans = await chunked(wholeRows, 250, chunk => db.query(
    `SELECT w.seq, w.work_id, nxt.seq AS next_seq, span.n AS span_count FROM unnest($1::uuid[], $2::bigint[]) AS w(work_id, seq)
     LEFT JOIN LATERAL (SELECT n.seq FROM events n WHERE n.work_id = w.work_id AND n.seq > w.seq AND n.payload ? 'work' ORDER BY n.seq LIMIT 1) nxt ON true
     CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM (SELECT 1 FROM events d WHERE d.work_id = w.work_id AND d.seq > w.seq AND (nxt.seq IS NULL OR d.seq < nxt.seq) LIMIT $3) s) span
     WHERE span.n < $3`,
    [chunk.map(w => w.work_id), chunk.map(w => w.seq), maxDependents + 1],
  ).then(r => r.rows as { seq: string; work_id: string; next_seq: string | null; span_count: number }[]));
  ctx.step = 'moveBases.dependents';
  const dependents = await chunked(spans.filter(s => s.span_count > 0), maxDependents, chunk => db.query(
    `SELECT w.seq::text AS base_seq, e.seq, e.payload FROM unnest($1::uuid[], $2::bigint[], $3::bigint[]) AS w(work_id, seq, next_seq)
     JOIN events e ON e.work_id = w.work_id AND e.seq > w.seq AND (w.next_seq IS NULL OR e.seq < w.next_seq)
     WHERE e.payload ? 'delta' AND e.payload->'delta'->>'base' = w.seq::text ORDER BY e.seq`,
    [chunk.map(w => w.work_id), chunk.map(w => w.seq), chunk.map(w => w.next_seq)],
  ).then(r => r.rows as { base_seq: string; seq: string; payload: Record<string, unknown> }[]), s => s.span_count);
  const byBase = new Map<string, typeof dependents>();
  for (const d of dependents) { const list = byBase.get(d.base_seq); if (list) list.push(d); else byBase.set(d.base_seq, [d]); }
  ctx.step = 'moveBases.bases';
  const baseDocs = new Map((await chunked([...byBase.keys()], 10, chunk =>
    db.query(`SELECT seq::text AS seq, payload->'work' AS work FROM events WHERE seq = ANY($1::bigint[])`, [chunk]).then(r => r.rows as { seq: string; work: Work | null }[])))
    .filter(r => r.work).map(r => [r.seq, r.work!] as const));

  const promote: [string, string][] = [], rebase: [string, string][] = [], deletable: string[] = [];
  for (const w of spans) {
    const deps = byBase.get(String(w.seq));
    if (!deps?.length) { deletable.push(w.seq); continue; }
    const baseWork = baseDocs.get(String(w.seq));
    const docs = baseWork ? deps.map(d => applyWorkDelta(baseWork, d.payload)) : null;
    if (!docs || docs.some(d => !d)) continue;
    const firstDoc = docs[0]!;
    promote.push([deps[0].seq, JSON.stringify(firstDoc)]);
    for (let j = 1; j < deps.length; j++) {
      const dep = deps[j], doc = docs[j]!, { delta: _old, ...rest } = dep.payload;
      rebase.push([dep.seq, JSON.stringify({ ...rest, delta: { base: Number(deps[0].seq), revision: doc.revision, updatedAt: doc.updatedAt, lease: doc.lease ?? null, submission: doc.submission ?? null, ops: workDiff(firstDoc, doc) } })]);
    }
    deletable.push(w.seq);
  }
  ctx.step = 'moveBases.promote';
  await chunked(promote, 10, chunk => db.query(
    `UPDATE events e SET payload = (e.payload - 'delta' - 'stage') || jsonb_build_object('work', u.doc), stage = u.doc->>'stage' FROM unnest($1::bigint[], $2::jsonb[]) AS u(seq, doc) WHERE e.seq = u.seq`,
    [chunk.map(p => p[0]), chunk.map(p => p[1])],
  ).then(() => []));
  ctx.step = 'moveBases.rebase';
  await chunked(rebase, 50, chunk => db.query(
    `UPDATE events e SET payload = u.payload FROM unnest($1::bigint[], $2::jsonb[]) AS u(seq, payload) WHERE e.seq = u.seq`,
    [chunk.map(r => r[0]), chunk.map(r => r[1])],
  ).then(() => []));
  return deletable;
}

async function deleteBatch(db: pg.PoolClient, seqs: string[], unowned: boolean, ctx: { step: string }): Promise<DeletedRow[]> {
  if (unowned) { ctx.step = 'deleteUnowned'; return deleteEvents(db, seqs, true); }
  ctx.step = 'selectLoose';
  const looseSeqs = (await db.query(batchLooseSql, [seqs])).rows.map(r => r.seq as string);
  ctx.step = 'deleteLoose';
  const rows = await deleteEvents(db, looseSeqs);
  ctx.step = 'selectWhole';
  const wholeRows = (await db.query(batchWholeSql, [seqs])).rows as { seq: string; work_id: string }[];
  if (wholeRows.length) {
    ctx.step = 'lockItems';
    const locked = new Set((await db.query('SELECT id FROM work_items WHERE id = ANY($1::uuid[]) FOR UPDATE SKIP LOCKED', [[...new Set(wholeRows.map(w => w.work_id))]])).rows.map(r => r.id as string));
    const deletable = await moveBasesForward(db, wholeRows.filter(w => locked.has(w.work_id)), ctx);
    ctx.step = 'deleteWhole';
    rows.push(...await deleteEvents(db, deletable));
  }
  return rows;
}

async function runVacuum(pool: pg.Pool, sql: string, timeout: string, label: string): Promise<boolean> {
  const db = await pool.connect();
  let failed: Error | undefined;
  try { await db.query(`SET statement_timeout = ${timeout}`); await db.query("SET lock_timeout = '5s'"); await db.query(sql); return true; }
  catch (error) { failed = error as Error; console.error(`events ${label} failed`, failed.message); return false; }
  finally { db.release(failed ?? true); }
}

/** Run a bounded, online VACUUM (ANALYZE) on events outside any transaction so dead space is reclaimed without blocking queries. */
export const vacuumEvents = (pool: pg.Pool, timeoutMs = vacuumStatementTimeoutMs) =>
  runVacuum(pool, 'VACUUM (ANALYZE) events', `'${Math.max(1, Math.floor(timeoutMs))}ms'`, 'online vacuum');

/** One bounded loop for all compaction and expiry targets: applies statement_timeout, halving on 57014, auditing, and optional cursor persistence. */
async function runBoundedBatches(
  pool: pg.Pool,
  targetList: Target[],
  opts: { batch: number; maxBatches: number; budgetMs: number; pauseMs: number; actor: string; progressRetentionMs?: number; record?: boolean },
) {
  let batch = opts.batch, total = 0, totalBytes = 0, ran = 0, inspected = 0, slowestBatchMs = 0, nowMs: number | null = null;
  let loadedProgress = false, lastSeq = '0', stoppedEarly = false;
  let cursor: { index: number; afterAt: string | null; keptAtSame: string[] } = { index: 0, afterAt: null, keptAtSame: [] };
  const startedAt = Date.now(), removed: Record<string, number> = {}, bytes: Record<string, number> = {};

  while (cursor.index < targetList.length) {
    if (ran >= opts.maxBatches || (inspected > 0 && Date.now() - startedAt >= opts.budgetMs)) { stoppedEarly = true; break; }
    const batchStartedAt = performance.now();
    const ctx = { step: 'lock', kind: targetList[cursor.index].kind, batch };
    let step: { busy: true } | { busy: false; next: typeof cursor; candidates: number; rowsCount: number; tally: ReturnType<typeof tallyRows>; lastSeq: string };
    try {
      step = await withTx(pool, async db => {
        if (opts.progressRetentionMs !== undefined && !(await db.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [advisoryLocks.ledgerCompaction])).rows[0].ok) return { busy: true as const };
        await db.query(`SET LOCAL statement_timeout = '${compactionStatementTimeoutMs}ms'`);
        if (!loadedProgress && opts.progressRetentionMs !== undefined) {
          loadedProgress = true; ctx.step = 'loadProgress';
          const saved = (await db.query('SELECT progress FROM ledger_compaction_cursor WHERE id = true')).rows[0]?.progress as { kind?: string; afterAt?: string | null; keptAtSame?: unknown[]; retentionMs?: number } | null | undefined;
          const idx = saved?.retentionMs === opts.progressRetentionMs && typeof saved.kind === 'string' ? targetList.findIndex(t => t.kind === saved.kind) : -1;
          if (idx >= 0) cursor = { index: idx, afterAt: typeof saved!.afterAt === 'string' ? saved!.afterAt : null, keptAtSame: Array.isArray(saved!.keptAtSame) ? saved!.keptAtSame.map(String) : [] };
        }
        if (nowMs === null) { ctx.step = 'measureCutoff'; nowMs = new Date((await db.query('SELECT clock_timestamp() AS now')).rows[0].now).getTime(); }
        const target = targetList[cursor.index], kindCutoff = new Date(nowMs - target.retentionMs);
        ctx.kind = target.kind; ctx.step = 'lookup';
        const candidates = (cursor.afterAt === null
          ? await db.query(batchLookupSql, [target.kind, kindCutoff, batch])
          : await db.query(batchLookupNextSql, [target.kind, kindCutoff, cursor.afterAt, cursor.keptAtSame, batch])
        ).rows as { seq: string; work_id: string | null; created_at_text: string }[];

        let rows: DeletedRow[] = [], batchLastSeq = lastSeq;
        if (candidates.length) {
          await db.query("SET LOCAL graphyard.ledger_compaction = 'on'");
          rows = await deleteBatch(db, candidates.map(c => c.seq), target.unowned, ctx);
          batchLastSeq = candidates[candidates.length - 1].seq;
        }
        const tally = tallyRows(rows);
        if (rows.length) {
          ctx.step = 'writeAudit';
          const seqs = rows.map(r => Number(r.seq));
          await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', [opts.actor, ledgerCompactedKind, JSON.stringify({
            details: { removed: tally.removed, total: rows.length, bytes: tally.totalBytes, bytesByKind: tally.bytes, cutoff: kindCutoff.toISOString(), retentionMs: target.retentionMs, firstSeq: Math.min(...seqs), lastSeq: Math.max(...seqs) },
          })]);
        }
        const deletedSeqs = new Set(rows.map(r => r.seq!));
        const next = candidates.length < batch
          ? { index: cursor.index + 1, afterAt: null, keptAtSame: [] as string[] }
          : (() => {
            const last = candidates[candidates.length - 1];
            const keptAtLast = candidates.filter(c => c.created_at_text === last.created_at_text && !deletedSeqs.has(c.seq)).map(c => c.seq);
            return { index: cursor.index, afterAt: last.created_at_text, keptAtSame: last.created_at_text === cursor.afterAt ? [...cursor.keptAtSame, ...keptAtLast] : keptAtLast };
          })();
        if (opts.progressRetentionMs !== undefined) {
          ctx.step = 'saveProgress';
          const progress = next.index < targetList.length ? { kind: targetList[next.index].kind, afterAt: next.afterAt, keptAtSame: next.keptAtSame, retentionMs: opts.progressRetentionMs } : null;
          await db.query(saveProgressSql, [batchLastSeq, progress ? JSON.stringify(progress) : null]);
        }
        return { busy: false as const, next, candidates: candidates.length, rowsCount: rows.length, tally, lastSeq: batchLastSeq };
      });
    } catch (error) {
      if ((error as { code?: string }).code !== '57014' || batch === 1) {
        const wrapped = new Error(`${ctx.step} on ${ctx.kind} (batch ${ctx.batch}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        if (error && typeof error === 'object' && 'code' in error) (wrapped as { code?: unknown }).code = (error as { code?: unknown }).code;
        throw wrapped;
      }
      batch = Math.ceil(batch / 2);
      continue;
    }

    if (step.busy) return { busy: true as const, removed, bytes, total, totalBytes, ran, stoppedEarly, nowMs: nowMs ?? startedAt, lastSeq, slowestBatchMs };
    cursor = step.next; lastSeq = step.lastSeq;
    if (step.candidates) {
      addTotals(removed, step.tally.removed); addTotals(bytes, step.tally.bytes);
      total += step.rowsCount; totalBytes += step.tally.totalBytes;
      inspected++; slowestBatchMs = Math.max(slowestBatchMs, performance.now() - batchStartedAt);
      if (step.rowsCount) ran++;
      if (opts.record) recordRun(removed, bytes, total, totalBytes);
      if (step.candidates >= batch && opts.pauseMs > 0 && ran < opts.maxBatches) await sleep(opts.pauseMs);
    }
  }
  return { busy: false as const, removed, bytes, total, totalBytes, ran, stoppedEarly, nowMs: nowMs ?? startedAt, lastSeq, slowestBatchMs };
}

/** Compact expired ledger rows in bounded resumable batches; retries at half batch size on statement timeout. */
export async function compactLedger(pool: pg.Pool, options: CompactionOptions = {}): Promise<LedgerCompaction> {
  const retentionMs = Math.max(0, Math.floor(options.retentionMs ?? ledgerRetentionMs));
  const boundedMs = Math.min(retentionMs, expiringRetentionMs);
  const pauseMs = options.pauseMs ?? ledgerCompactionPauseMs;
  const targetList: Target[] = [
    ...boundedKinds.map(kind => ({ kind, retentionMs: boundedMs, unowned: false })),
    ...routineOnlyKinds.map(kind => ({ kind, retentionMs, unowned: false })),
    ...bookkeepingKinds.map(kind => ({ kind, retentionMs, unowned: true })),
  ];
  try {
    const res = await runBoundedBatches(pool, targetList, {
      batch: Math.max(1, Math.floor(options.batch ?? ledgerCompactionBatch)),
      maxBatches: options.batches !== undefined ? Math.max(1, Math.floor(options.batches)) : Infinity,
      budgetMs: Math.max(0, Math.floor(options.budgetMs ?? ledgerCompactionBudgetMs)),
      pauseMs, actor: options.actor ?? 'graphyard', progressRetentionMs: retentionMs, record: true,
    });
    const cutoff = new Date(res.nowMs - retentionMs).toISOString();
    if (res.busy) return { removed: res.removed, total: res.total, batches: res.ran, cutoff, cursor: Number(res.lastSeq), skipped: 'busy' };
    let rewritten = false;
    if (!res.stoppedEarly) {
      const expired = await expireEvents(pool, { pauseMs });
      addTotals(res.removed, expired.removed); addTotals(res.bytes, expired.bytes);
      res.total += expired.total; res.totalBytes += Object.values(expired.bytes).reduce((sum, n) => sum + n, 0);
      rewritten = expired.rewritten;
    }
    const vacuumed = !rewritten && (res.total >= Math.max(1, Math.floor(options.vacuumAfterRows ?? vacuumAfterRows)) || res.totalBytes >= vacuumAfterBytes)
      ? await vacuumEvents(pool, options.vacuumTimeoutMs ?? vacuumStatementTimeoutMs)
      : false;
    recordRun(res.removed, res.bytes, res.total, res.totalBytes, vacuumed);
    return { removed: res.removed, total: res.total, batches: res.ran, cutoff, cursor: res.stoppedEarly ? Number(res.lastSeq) || 1 : 0, slowestBatchMs: res.slowestBatchMs, vacuumed };
  } catch (error) {
    lastFailure = { at: new Date().toISOString(), message: error instanceof Error ? error.message : String(error) };
    throw error;
  }
}

/** Delete expired `expiringKinds` (and, after 14 days, `agent-registry.selected`) rows in short audited batches; rewrites the events table once a large catch-up finishes. */
export async function expireEvents(pool: pg.Pool, options: { retentionMs?: number; batch?: number; batches?: number; pauseMs?: number; rewriteAfterBytes?: number } = {}) {
  const expiringMs = options.retentionMs ?? expiringRetentionMs;
  const res = await runBoundedBatches(pool, [
    ...expiringKinds.map(kind => ({ kind, retentionMs: expiringMs, unowned: true })),
    { kind: selectedKind, retentionMs: selectedRetentionMs, unowned: true },
  ], {
    batch: Math.max(1, Math.floor(options.batch ?? expiringBatch)),
    maxBatches: options.batches ?? ledgerCompactionBatches,
    budgetMs: Infinity, pauseMs: options.pauseMs ?? ledgerCompactionPauseMs, actor: 'graphyard',
  });
  freedSinceRewrite += res.totalBytes;
  const done = !res.stoppedEarly;
  let rewritten = false;
  if (done && freedSinceRewrite >= (options.rewriteAfterBytes ?? rewriteAfterBytes)) {
    rewritten = await runVacuum(pool, 'VACUUM (FULL, ANALYZE) events', '0', 'table rewrite');
    freedSinceRewrite = 0;
  }
  return { removed: res.removed, bytes: res.bytes, total: res.total, done, rewritten };
}
