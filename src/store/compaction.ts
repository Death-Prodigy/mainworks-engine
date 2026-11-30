import type pg from 'pg';
import type { Work } from '../model.js';
import { advisoryLocks } from './locks.js';
import { routineSaveKinds, workDiff } from './snapshot-delta.js';
import { DELIVERY_EVENT_PREDICATE } from './tables/production.js';
import { setting } from '../setting.js';

/**
 * Ledger compaction (GY-979, GY-4132): routine and bookkeeping rows past their retention window
 * are deleted directly by kind and age (`events_kind_created`), in short independent batches,
 * with an audit row naming what went.
 *
 * A row is removed only when every one of these holds:
 * - its kind is compactable — the events trigger itself refuses any other kind, and any delete
 *   not made under this module's transaction setting (`graphyard.ledger_compaction`);
 * - it is older than its kind's retention window, and it is not its item's newest save;
 * - if it is a whole save that later delta rows still reference, the earliest surviving delta is
 *   promoted to a whole save and any subsequent deltas on that base are re-based onto it, under
 *   a `FOR UPDATE SKIP LOCKED` lock on the item's `work_items` row so no concurrent save can
 *   extend a base being removed;
 * - a whole row repeats the stage and delivery of the item's previous whole row, so every stage
 *   timeline reads the same;
 * - it is not a delivery event (`DELIVERY_EVENT_PREDICATE`), nor the revision an item's delivery
 *   cites as its authorization, nor a row of an item observed merged but not yet done.
 * Every surviving row therefore resolves to exactly the document it resolved to before.
 * Executor bookkeeping rows (`bookkeepingKinds`, no work item, records kept in `loop_state`) older
 * than the window go whole (GY-3342). Every other row is kept.
 */
export const ledgerRetentionMs = 14 * 24 * 60 * 60 * 1000;
/** The retention window: `GRAPHYARD_LEDGER_RETENTION_DAYS` (at least one day), else `ledgerRetentionMs`. */
export function configuredLedgerRetentionMs(env: NodeJS.ProcessEnv = process.env) {
  const days = Number(setting('LEDGER_RETENTION_DAYS', env));
  return Number.isFinite(days) && days >= 1 ? Math.floor(days * 24 * 60 * 60 * 1000) : ledgerRetentionMs;
}
/** Ledger rows one batch reads (and so deletes at most); each batch is its own short transaction. */
export const ledgerCompactionBatch = 2_000;
/** Hard per-statement ceiling inside every compaction batch transaction (under the 5 s bound). */
const compactionStatementTimeoutMs = 4_500;
/** Distinct work items processed per delta-base lookup in `moveBasesForward`, keeping every query small. */
const moveBasesChunkWorkIds = 25;
/** Time budget for one compaction pass; the next pass continues if expired rows remain. */
const ledgerCompactionBudgetMs = 60_000;
/** Batches `expireEvents` takes at most per call when no override is given. */
const ledgerCompactionBatches = 20;
/** How often the server's reconciliation tick runs a compaction. */
export const ledgerCompactionIntervalMs = 10 * 60_000;
/** The audit row each batch that removed anything appends (never itself compacted: not a routine kind). */
export const ledgerCompactedKind = 'ledger.compacted';

/**
 * GY-3342: executor bookkeeping rows (no work item). The records themselves live in `loop_state`;
 * the ledger row only names which ids changed, and goes whole once past the retention window.
 */
const bookkeepingKinds = ['loop-state.saved', 'loop-state.migrated'] as const;
/** Pause between batches, so a pass never holds the database for more than one short batch at a time. */
const ledgerCompactionPauseMs = 100;

/**
 * GY-4005: the high-volume install-wide kinds nothing reads past a day: registry observations and
 * session ends, each of which carried the whole registry document (about 100 KB) before the registry
 * kept its document in its own row. Rows older than `expiringRetentionMs` go whole. They carry no
 * work item, so none is an item's history; stage, verdict, merge, lease and receipt rows never match.
 */
export const expiringKinds = ['agent-registry.observed', 'agent-registry.session-ended', 'agent-registry.sessions-settled'] as const;
export const expiringRetentionMs = 7 * 24 * 60 * 60 * 1000;
/**
 * GY-4080: the item kinds written most, compacted after `expiringRetentionMs` instead of the ledger window,
 * under every rule above (never an item's newest save, a stage change or a delivery). Their readers:
 * github.observed and heartbeat are read only through the item's resolved document (its newest save) and
 * the delivery predicate (`DELIVERY_EVENT_PREDICATE`, kept); the stall alarm (daemon/stall-alarm.ts) reads
 * only recent rows. github.queue has no writer or reader left in src. merge-writer.trial-step is read by no
 * src query; the trial's step itself is `merge.trial-step`, which the merge ledger folds, and is kept.
 */
export const boundedKinds = ['github.observed', 'github.queue', 'heartbeat', 'merge-writer.trial-step'] as const;
const boundedSet = new Set<string>(boundedKinds);
// Clear delta-only routine kinds before reconciled so expired deltas are deleted before their reconciled whole bases.
const routineOnlyKinds = [
  ...routineSaveKinds.filter(kind => !boundedSet.has(kind) && kind !== 'reconciled'),
  ...routineSaveKinds.filter(kind => !boundedSet.has(kind) && kind === 'reconciled'),
];
/** Rows one retention batch deletes at most; each batch is its own short transaction. */
const expiringBatch = 1_000;
/**
 * A catch-up that freed at least this many stored payload bytes rewrites the table once it is done, so
 * its size drops. Rows written since the registry stopped carrying its document are small, so only the
 * first catch-up of the old whole-document rows reaches it.
 */
const rewriteAfterBytes = 1e9;

const literal = (list: readonly string[]) => `ARRAY[${list.map(kind => `'${kind}'`).join(',')}]::text[]`;
const kinds = literal([...new Set([...routineSaveKinds, ...bookkeepingKinds, ...expiringKinds, ...boundedKinds])]);

/**
 * The events table's own immutability trigger: every DELETE is refused unless it is of a compactable
 * kind inside a compaction transaction, and every UPDATE is refused unless compaction is rewriting a
 * delta row's payload (promoting it to whole or re-basing it onto a newer whole save) without changing
 * its identity or timestamp. Installed with the events DDL in place of `graphyard_immutable`.
 */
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

/**
 * First batch lookup for expired rows of one compactable kind, indexed by `events_kind_created(kind, created_at)`.
 * $1 kind, $2 cutoff, $3 limit.
 */
export const batchLookupSql = `SELECT seq, work_id, created_at::text AS created_at_text FROM events
  WHERE kind = $1 AND created_at < $2 ORDER BY created_at LIMIT $3`;
/**
 * Subsequent batch lookup for the same kind in one pass, advancing past rows that stayed.
 * $1 kind, $2 cutoff, $3 afterCreatedAt (text), $4 keptAtSame (bigint[]), $5 limit.
 */
const batchLookupNextSql = `SELECT seq, work_id, created_at::text AS created_at_text FROM events
  WHERE kind = $1 AND created_at >= $3::timestamptz AND created_at < $2
    AND (created_at > $3::timestamptz OR seq <> ALL($4::bigint[]))
  ORDER BY created_at LIMIT $5`;

// Per-batch candidate evaluation operating strictly on the batch's primary keys ($1::bigint[]).
const batchItems = `WITH items AS MATERIALIZED (SELECT w.work_id,
    (SELECT x.payload->'work'->'delivery'->>'authorizationRevision' FROM events x
      WHERE x.work_id = w.work_id AND ${DELIVERY_EVENT_PREDICATE} ORDER BY x.seq LIMIT 1) AS cited,
    (SELECT n.seq FROM events n
      WHERE n.work_id = w.work_id AND (n.payload ? 'work' OR n.payload ? 'delta') ORDER BY n.seq DESC LIMIT 1) AS newest
    FROM (SELECT DISTINCT work_id FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NOT NULL) w JOIN work_index i ON i.id = w.work_id
    WHERE NOT COALESCE(i.pr_state = 'merged' AND i.stage IS DISTINCT FROM 'done', false))`;

/** Loose (delta or document-less) rows in the batch that may be deleted immediately. */
const batchLooseSql = `${batchItems}
  SELECT e.seq FROM events e JOIN items c ON c.work_id = e.work_id
  WHERE e.seq = ANY($1::bigint[]) AND NOT (e.payload ? 'work')
    AND c.cited IS DISTINCT FROM (e.payload->'delta'->>'revision')
    AND e.seq < c.newest
  UNION ALL
  SELECT seq FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL`;

/** Whole rows in the batch eligible for deletion once any surviving deltas on them are moved forward. */
const batchWholeSql = `${batchItems}
  SELECT e.seq, e.work_id FROM events e JOIN items c ON c.work_id = e.work_id
  CROSS JOIN LATERAL (SELECT p.payload->'work'->'stage' AS stage, p.payload->'work'->'delivery' AS delivery FROM events p
    WHERE p.work_id = e.work_id AND p.seq < e.seq AND p.payload ? 'work' ORDER BY p.seq DESC LIMIT 1) prev
  WHERE e.seq = ANY($1::bigint[]) AND e.payload ? 'work'
    AND c.cited IS DISTINCT FROM (e.payload->'work'->>'revision')
    AND prev.stage IS NOT DISTINCT FROM e.payload->'work'->'stage'
    AND prev.delivery IS NOT DISTINCT FROM e.payload->'work'->'delivery'
    AND e.seq < c.newest
    AND NOT EXISTS (SELECT 1 FROM events x WHERE x.seq = e.seq AND ${DELIVERY_EVENT_PREDICATE})
  ORDER BY e.seq`;

export interface LedgerCompaction { removed: Record<string, number>; total: number; batches: number; cutoff: string; cursor: number; skipped?: 'busy'; slowestBatchMs?: number }
/** GY-4080: what one compaction run removed, rows and stored payload bytes per kind, for /healthz and master status. */
export interface CompactionRun { at: string; rows: number; bytes: number; removed: Record<string, { rows: number; bytes: number }> }
let lastRun: CompactionRun | null = null;
/** GY-4326: the last run that threw, so status shows a failing compaction instead of 'has not run'. */
let lastFailure: { at: string; message: string } | null = null;
/** The last compaction run this process finished, or null before its first. */
export const lastCompaction = () => lastRun;
const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e3).toFixed(1)} KB`;
/** One line for master status: when the last run was and what it removed, largest kinds first. */
export function compactionLine(run: CompactionRun | null, now = Date.now(), failure = lastFailure) {
  const ago = (at: string) => `${Math.floor((now - Date.parse(at)) / 60_000)} min ago`;
  const failed = failure && (!run || failure.at > run.at) ? `Compaction failed ${ago(failure.at)}: ${failure.message}` : '';
  if (!run) return failed || 'Compaction has not run since the server started';
  const kinds = Object.entries(run.removed).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 4).map(([kind, k]) => `${kind} ${k.rows} rows ${size(k.bytes)}`);
  return `Compaction ran ${ago(run.at)}: removed ${run.rows} rows, ${size(run.bytes)}${kinds.length ? ` (${kinds.join(', ')})` : ''}${failed ? `. ${failed}` : ''}`;
}

type DependentDelta = { work_id: string; base_seq: string; seq: string; payload: Record<string, unknown>; doc: Work | null };
type CompactionProgress = { kind: string; afterAt: string | null; keptAtSame: string[]; retentionMs: number };

const saveProgressSql = `INSERT INTO ledger_compaction_cursor(id, seq, progress) VALUES(true, $1, $2)
  ON CONFLICT (id) DO UPDATE SET seq = EXCLUDED.seq, progress = EXCLUDED.progress`;

/**
 * Move any surviving deltas referencing `wholeRows` forward before those whole saves are deleted:
 * processes items in small chunks and uses Index-Only Scans on `events_work` EXCEPT
 * `events_work_whole` so old pre-GY-3765 whole rows (whose `stage` column is NULL and payloads are
 * ~35 KB TOASTed) are never fetched or detoasted. For each base with dependents, promotes the
 * earliest surviving delta to a whole save and re-bases any later deltas onto it.
 * Caller must hold row locks on `work_items` for every `work_id` in `wholeRows`.
 */
async function moveBasesForward(db: pg.PoolClient, wholeRows: { seq: string; work_id: string }[]): Promise<string[]> {
  if (!wholeRows.length) return [];
  const byWork = new Map<string, { seq: string; work_id: string }[]>();
  for (const row of wholeRows) {
    const list = byWork.get(row.work_id);
    if (list) list.push(row);
    else byWork.set(row.work_id, [row]);
  }
  const workGroups = [...byWork.values()];
  const promoteSeqs: string[] = [];
  const promoteDocs: string[] = [];
  const rebaseSeqs: string[] = [];
  const rebasePayloads: string[] = [];
  const deletable: string[] = [];

  for (let i = 0; i < workGroups.length; i += moveBasesChunkWorkIds) {
    const chunk = workGroups.slice(i, i + moveBasesChunkWorkIds).flat();
    const workIds = chunk.map(w => w.work_id);
    const wholeSeqs = chunk.map(w => w.seq);
    const dependents = (await db.query(
      `WITH items AS MATERIALIZED (
         SELECT work_id, min(seq) AS min_seq
         FROM unnest($1::uuid[], $2::bigint[]) AS w(work_id, seq)
         GROUP BY work_id
       ),
       non_whole AS MATERIALIZED (
         SELECT e.seq FROM items lo JOIN events e ON e.work_id = lo.work_id AND e.seq > lo.min_seq
         EXCEPT
         SELECT w.seq FROM items lo JOIN events w ON w.work_id = lo.work_id AND w.seq > lo.min_seq AND w.payload ? 'work'
       )
       SELECT e.work_id, e.payload->'delta'->>'base' AS base_seq, e.seq, e.payload, graphyard_event_work(e.work_id, e.payload) AS doc
       FROM non_whole nw
       JOIN events e ON e.seq = nw.seq
       WHERE e.stage IS NULL
         AND e.payload ? 'delta'
         AND e.payload->'delta'->>'base' = ANY($3::text[])
       ORDER BY e.work_id, e.seq`,
      [workIds, wholeSeqs, wholeSeqs],
    )).rows as DependentDelta[];

    const byBase = new Map<string, DependentDelta[]>();
    for (const dep of dependents) {
      const list = byBase.get(dep.base_seq);
      if (list) list.push(dep);
      else byBase.set(dep.base_seq, [dep]);
    }

    for (const w of chunk) {
      const deps = byBase.get(w.seq);
      if (!deps?.length) { deletable.push(w.seq); continue; }
      const first = deps[0];
      if (!first.doc || deps.some(d => !d.doc)) continue;
      promoteSeqs.push(first.seq);
      promoteDocs.push(JSON.stringify(first.doc));
      for (const dep of deps.slice(1)) {
        const { delta: _old, ...rest } = dep.payload;
        rebaseSeqs.push(dep.seq);
        rebasePayloads.push(JSON.stringify({
          ...rest,
          delta: {
            base: Number(first.seq),
            revision: dep.doc!.revision,
            updatedAt: dep.doc!.updatedAt,
            lease: dep.doc!.lease ?? null,
            submission: dep.doc!.submission ?? null,
            ops: workDiff(first.doc, dep.doc!),
          },
        }));
      }
      deletable.push(w.seq);
    }
  }
  if (promoteSeqs.length) {
    await db.query(
      `UPDATE events e
       SET payload = (e.payload - 'delta' - 'stage') || jsonb_build_object('work', u.doc),
           stage = u.doc->>'stage'
       FROM unnest($1::bigint[], $2::jsonb[]) AS u(seq, doc)
       WHERE e.seq = u.seq`,
      [promoteSeqs, promoteDocs],
    );
  }
  if (rebaseSeqs.length) {
    await db.query(
      `UPDATE events e
       SET payload = u.payload
       FROM unnest($1::bigint[], $2::jsonb[]) AS u(seq, payload)
       WHERE e.seq = u.seq`,
      [rebaseSeqs, rebasePayloads],
    );
  }
  return deletable;
}

/**
 * Compact expired rows of every compactable kind by kind and age (`events_kind_created`).
 * Runs in short independent transactions of at most `batch` rows with a hard statement timeout
 * under 5 s, persists progress in `ledger_compaction_cursor.progress` so a restarted server
 * resumes where it stopped, and records `lastRun` after every committed batch round.
 * GY-4326: a batch cancelled by the statement cap is retried at half the size, so on a large table
 * rounds still finish instead of every pass failing on its first batch; a run that throws is recorded for status.
 */
export async function compactLedger(pool: pg.Pool, options: CompactionOptions = {}): Promise<LedgerCompaction> {
  try { return await compactBatches(pool, options); }
  catch (error) { lastFailure = { at: new Date().toISOString(), message: error instanceof Error ? error.message : String(error) }; throw error; }
}

type CompactionOptions = { retentionMs?: number; batch?: number; batches?: number; budgetMs?: number; actor?: string; pauseMs?: number };
async function compactBatches(pool: pg.Pool, options: CompactionOptions): Promise<LedgerCompaction> {
  const retentionMs = Math.max(0, Math.floor(options.retentionMs ?? ledgerRetentionMs));
  const boundedMs = Math.min(retentionMs, expiringRetentionMs);
  let batch = Math.max(1, Math.floor(options.batch ?? ledgerCompactionBatch));
  const maxBatches = options.batches !== undefined ? Math.max(1, Math.floor(options.batches)) : Infinity;
  const budgetMs = Math.max(0, Math.floor(options.budgetMs ?? ledgerCompactionBudgetMs));
  const pauseMs = options.pauseMs ?? ledgerCompactionPauseMs;
  const startedAt = Date.now();

  const removed: Record<string, number> = {};
  const bytes: Record<string, number> = {};
  let total = 0, ran = 0, inspected = 0, slowestBatchMs = 0, cutoff = new Date(startedAt - retentionMs), boundedCutoff = new Date(startedAt - boundedMs);
  let measured = false, lastSeq = '0', stoppedEarly = false;

  const recordRun = () => {
    const byKind = Object.fromEntries(Object.entries(removed).map(([kind, rows]) => [kind, { rows, bytes: bytes[kind] }]));
    lastRun = { at: new Date().toISOString(), rows: total, bytes: Object.values(bytes).reduce((sum, n) => sum + n, 0), removed: byKind };
  };

  const targets: { kind: string; window: 'bounded' | 'retention'; bookkeeping: boolean }[] = [
    ...boundedKinds.map(kind => ({ kind, window: 'bounded' as const, bookkeeping: false })),
    ...routineOnlyKinds.map(kind => ({ kind, window: 'retention' as const, bookkeeping: false })),
    ...bookkeepingKinds.map(kind => ({ kind, window: 'retention' as const, bookkeeping: true })),
  ];

  let targetIndex = 0;
  let afterAt: string | null = null;
  let keptAtSame: string[] = [];
  let loadedProgress = false;

  while (targetIndex < targets.length) {
    if (ran >= maxBatches || (inspected > 0 && Date.now() - startedAt >= budgetMs)) {
      stoppedEarly = true;
      break;
    }
    const batchStartedAt = performance.now();
    const db = await pool.connect();
    let candidateCount = 0;
    const byKind: Record<string, number> = {};
    const batchBytes: Record<string, number> = {};
    let nextIndex = targetIndex;
    let nextAfterAt: string | null = afterAt;
    let nextKeptAtSame: string[] = keptAtSame;
    let batchLastSeq = lastSeq;
    try {
      await db.query('BEGIN');
      if (!(await db.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [advisoryLocks.ledgerCompaction])).rows[0].ok) {
        await db.query('ROLLBACK');
        return { removed, total, batches: ran, cutoff: new Date(cutoff).toISOString(), cursor: Number(lastSeq), skipped: 'busy' };
      }
      await db.query(`SET LOCAL statement_timeout = '${compactionStatementTimeoutMs}ms'`);
      if (!loadedProgress) {
        loadedProgress = true;
        const saved = (await db.query('SELECT progress FROM ledger_compaction_cursor WHERE id = true')).rows[0]?.progress as CompactionProgress | null | undefined;
        if (saved && saved.retentionMs === retentionMs && typeof saved.kind === 'string') {
          const idx = targets.findIndex(t => t.kind === saved.kind);
          if (idx >= 0) {
            targetIndex = idx;
            nextIndex = idx;
            afterAt = typeof saved.afterAt === 'string' ? saved.afterAt : null;
            nextAfterAt = afterAt;
            keptAtSame = Array.isArray(saved.keptAtSame) ? saved.keptAtSame.map(String) : [];
            nextKeptAtSame = keptAtSame;
          }
        }
      }
      if (!measured) {
        measured = true;
        ({ cutoff, boundedCutoff } = (await db.query(
          `SELECT clock_timestamp() - ($1::text||' milliseconds')::interval AS cutoff, clock_timestamp() - ($2::text||' milliseconds')::interval AS "boundedCutoff"`,
          [String(retentionMs), String(boundedMs)],
        )).rows[0]);
      }
      const target = targets[targetIndex];
      const kindCutoff = target.window === 'bounded' ? boundedCutoff : cutoff;
      const candidates = (afterAt === null
        ? await db.query(batchLookupSql, [target.kind, kindCutoff, batch])
        : await db.query(batchLookupNextSql, [target.kind, kindCutoff, afterAt, keptAtSame, batch])
      ).rows as { seq: string; work_id: string | null; created_at_text: string }[];
      candidateCount = candidates.length;
      if (!candidateCount) {
        nextIndex = targetIndex + 1;
        nextAfterAt = null;
        nextKeptAtSame = [];
        const nextProgress: CompactionProgress | null = nextIndex < targets.length
          ? { kind: targets[nextIndex].kind, afterAt: null, keptAtSame: [], retentionMs }
          : null;
        await db.query(saveProgressSql, [lastSeq, nextProgress ? JSON.stringify(nextProgress) : null]);
        await db.query('COMMIT');
        targetIndex = nextIndex;
        afterAt = nextAfterAt;
        keptAtSame = nextKeptAtSame;
        continue;
      }

      await db.query("SET LOCAL graphyard.ledger_compaction = 'on'");
      const candidateSeqs = candidates.map(c => c.seq);
      const rows: { seq: string; kind: string; bytes: number }[] = [];

      if (target.bookkeeping) {
        rows.push(...(await db.query(
          'DELETE FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL RETURNING seq, kind, pg_column_size(payload) AS bytes',
          [candidateSeqs],
        )).rows);
      } else {
        // 1. Delete loose (delta and document-less) rows first, so whole rows in this batch see fewer dependents.
        const looseSeqs = (await db.query(batchLooseSql, [candidateSeqs])).rows.map(r => r.seq as string);
        if (looseSeqs.length) {
          rows.push(...(await db.query(
            'DELETE FROM events WHERE seq = ANY($1::bigint[]) RETURNING seq, kind, pg_column_size(payload) AS bytes',
            [looseSeqs],
          )).rows);
        }
        // 2. Delete eligible whole rows after locking their items and moving any surviving delta bases forward.
        const wholeRows = (await db.query(batchWholeSql, [candidateSeqs])).rows as { seq: string; work_id: string }[];
        if (wholeRows.length) {
          const workIds = [...new Set(wholeRows.map(w => w.work_id))];
          const locked = new Set(
            (await db.query('SELECT id FROM work_items WHERE id = ANY($1::uuid[]) FOR UPDATE SKIP LOCKED', [workIds])).rows.map(r => r.id as string),
          );
          const lockedWhole = wholeRows.filter(w => locked.has(w.work_id));
          const deletableWhole = await moveBasesForward(db, lockedWhole);
          if (deletableWhole.length) {
            rows.push(...(await db.query(
              'DELETE FROM events WHERE seq = ANY($1::bigint[]) RETURNING seq, kind, pg_column_size(payload) AS bytes',
              [deletableWhole],
            )).rows);
          }
        }
      }

      for (const row of rows) {
        byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
        batchBytes[row.kind] = (batchBytes[row.kind] ?? 0) + Number(row.bytes);
      }
      if (rows.length) {
        const seqs = rows.map(row => Number(row.seq));
        await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', [
          options.actor ?? 'graphyard',
          ledgerCompactedKind,
          JSON.stringify({
            details: {
              removed: byKind,
              total: rows.length,
              bytes: Object.values(batchBytes).reduce((sum, n) => sum + n, 0),
              bytesByKind: batchBytes,
              cutoff: new Date(kindCutoff).toISOString(),
              retentionMs: target.window === 'bounded' ? boundedMs : retentionMs,
              firstSeq: Math.min(...seqs),
              lastSeq: Math.max(...seqs),
            },
          }),
        ]);
      }

      const lastCandidate = candidates[candidates.length - 1];
      batchLastSeq = lastCandidate.seq;
      let nextProgress: CompactionProgress | null;
      if (candidateCount < batch) {
        nextIndex = targetIndex + 1;
        nextAfterAt = null;
        nextKeptAtSame = [];
        nextProgress = nextIndex < targets.length
          ? { kind: targets[nextIndex].kind, afterAt: null, keptAtSame: [], retentionMs }
          : null;
      } else {
        const deletedSet = new Set(rows.map(r => r.seq));
        const keptAtLast = candidates.filter(c => c.created_at_text === lastCandidate.created_at_text && !deletedSet.has(c.seq)).map(c => c.seq);
        nextAfterAt = lastCandidate.created_at_text;
        nextKeptAtSame = lastCandidate.created_at_text === afterAt ? [...keptAtSame, ...keptAtLast] : keptAtLast;
        nextProgress = { kind: target.kind, afterAt: nextAfterAt, keptAtSame: nextKeptAtSame, retentionMs };
      }
      await db.query(saveProgressSql, [batchLastSeq, nextProgress ? JSON.stringify(nextProgress) : null]);
      await db.query('COMMIT');

      targetIndex = nextIndex;
      afterAt = nextAfterAt;
      keptAtSame = nextKeptAtSame;
      lastSeq = batchLastSeq;
      for (const [kind, n] of Object.entries(byKind)) { removed[kind] = (removed[kind] ?? 0) + n; bytes[kind] = (bytes[kind] ?? 0) + batchBytes[kind]; }
      total += rows.length;
      inspected++;
      slowestBatchMs = Math.max(slowestBatchMs, performance.now() - batchStartedAt);
      if (rows.length) ran++;
      recordRun();
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      if ((error as { code?: string }).code !== '57014' || batch === 1) throw error;
      batch = Math.ceil(batch / 2);
      continue;
    } finally { db.release(); }

    if (candidateCount >= batch && pauseMs > 0) await new Promise(resolve => setTimeout(resolve, pauseMs));
  }

  // The registry kinds nothing reads past a week go once the routine pass finishes (GY-4005).
  if (!stoppedEarly) {
    const expired = await expireEvents(pool, { pauseMs });
    for (const [kind, n] of Object.entries(expired.removed)) { removed[kind] = (removed[kind] ?? 0) + n; bytes[kind] = (bytes[kind] ?? 0) + expired.bytes[kind]; }
    total += expired.total;
  }
  recordRun();
  return { removed, total, batches: ran, cutoff: new Date(cutoff).toISOString(), cursor: stoppedEarly ? Number(lastSeq) || 1 : 0, slowestBatchMs };
}

let freedSinceRewrite = 0;
/**
 * GY-4005: delete rows of `expiringKinds` older than the window, at most `batch` rows per short
 * transaction on the pool (never under the coordination lock), each batch audited with a
 * `ledger.compacted` row. When a catch-up that freed `rewriteAfterBytes` finishes, the events table is rewritten once
 * (VACUUM FULL, waiting at most 5 s for its lock) so its size drops instead of only its growth stopping;
 * a rewrite that fails (its lock busy, or too little disk for the copy) is not retried until the next catch-up.
 */
export async function expireEvents(pool: pg.Pool, options: { retentionMs?: number; batch?: number; batches?: number; pauseMs?: number; rewriteAfterBytes?: number } = {}) {
  const retentionMs = options.retentionMs ?? expiringRetentionMs, batch = options.batch ?? expiringBatch;
  const removed: Record<string, number> = {}, bytes: Record<string, number> = {};
  let total = 0, done = false;
  for (let ran = 0; ran < (options.batches ?? ledgerCompactionBatches) && !done; ran++) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query(`SET LOCAL statement_timeout = '${compactionStatementTimeoutMs}ms'`);
      await db.query("SET LOCAL graphyard.ledger_compaction = 'on'");
      const rows = (await db.query(`DELETE FROM events WHERE seq = ANY(ARRAY(SELECT seq FROM events WHERE kind = ANY($1::text[]) AND work_id IS NULL
        AND created_at < clock_timestamp() - ($2::text||' milliseconds')::interval LIMIT $3)) RETURNING kind, pg_column_size(payload) AS bytes`, [[...expiringKinds], String(retentionMs), batch])).rows as { kind: string; bytes: number }[];
      const byKind: Record<string, number> = {};
      const batchBytes: Record<string, number> = {};
      for (const row of rows) { byKind[row.kind] = (byKind[row.kind] ?? 0) + 1; batchBytes[row.kind] = (batchBytes[row.kind] ?? 0) + Number(row.bytes); freedSinceRewrite += Number(row.bytes); }
      if (rows.length) await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', ['graphyard', ledgerCompactedKind,
        JSON.stringify({ details: { removed: byKind, total: rows.length, bytes: Object.values(batchBytes).reduce((sum, n) => sum + n, 0), bytesByKind: batchBytes, retentionMs } })]);
      await db.query('COMMIT');
      for (const [kind, n] of Object.entries(byKind)) { removed[kind] = (removed[kind] ?? 0) + n; bytes[kind] = (bytes[kind] ?? 0) + batchBytes[kind]; }
      total += rows.length; done = rows.length < batch;
    } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; } finally { db.release(); }
    if (!done) await new Promise(resolve => setTimeout(resolve, options.pauseMs ?? ledgerCompactionPauseMs));
  }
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
