import pg from 'pg';
import { randomUUID } from 'node:crypto';
import type { Work } from '../model.js';
import type { IntegrationJob } from '../coordination.js';
import { appendSave, resolvedPayloadSql, type SnapshotBase } from './snapshot-delta.js';
import { advisoryLocks } from './locks.js';
import { StaleWrite, lockItem, staleWriteAttempts, type StoreTransactionOptions } from './item-lock.js';
import { assertSavable, noteSaved } from './locked-read.js';
import { workDocument } from './bounded-snapshot.js';
;
import { runStartupMigration } from './migration-locks.js';
// The startup migration's engine lives beside its locks and its recorded state (migration-locks.ts);
// the lock budget stays exported here with the store that applies it.
;
import { coordinationDocumentSql, coordinationRelevance, coordinationTail, coordinationTrimSql, detoasted, type CoordinationTrim } from './coordination-sql.js';
import { recentChangesWindowMs } from '../model/project-memory.js';
import { namedPool, reportPool, type ReportPoolOptions } from './report-pool.js';
import { closePool, leasePoolConnections } from './pools.js';

export * from './snapshot-delta.js';

/** How long a prioritized wake keeps its job ahead of polled jobs before it is dropped from the front (the job stays due). */
const prioritizedWakeTtlMs = 10 * 60_000;
/** How long a due observation job may wait behind the claim-priority list before it is claimed first. */
const observationStarvedAfterMs = 5 * 60_000;

/** The job wakes a `Store.transaction` has asked for and not yet taken, per connection, each with whether it is prioritized (GY-1115). */
const pendingWakes = new WeakMap<object, Map<string, boolean>>();
/**
 * Make an item's observation job due now. A wake never moves a job that is already due later: an
 * item saved every minute would otherwise look freshly due forever and never reach the starvation
 * bound `takeJob` claims ahead of the priority list (2026-09-26: items stuck for an hour on stale reads).
 * `prioritized` stamps the job's wake, so `takeJob` claims it ahead of the polled backlog (GY-1099: a
 * merge refused only for a stale observation); a wake still standing keeps its stamp, so prioritized
 * wakes are claimed oldest first. Inside a `Store.transaction` the wake is taken just before COMMIT,
 * with the transaction's other wakes, in work-id order (GY-1115): every transaction then locks its item
 * rows before any job row, and job rows in one stable order, so a reconciliation batch, a resync and an
 * observation can no longer deadlock on a job row one of them took mid-way.
 */
export async function wakeJob(db: Pick<pg.PoolClient, 'query'>, id: string, prioritized = false) {
  const pending = pendingWakes.get(db);
  if (pending) pending.set(id, prioritized || pending.get(id) === true);
  else await wakeJobs(db, [id], prioritized ? [id] : []);
}
/** Make several items' observation jobs due in one statement, their rows locked in work-id order; those in `prioritized` are stamped as `wakeJob` stamps one. */
export async function wakeJobs(db: Pick<pg.PoolClient, 'query'>, ids: string[], prioritized: string[] = []) {
  if (!ids.length) return;
  await db.query(`INSERT INTO jobs(work_id,webhook_at) SELECT id, CASE WHEN id = ANY($2::uuid[]) THEN now() END FROM unnest($1::uuid[]) AS id ORDER BY id
    ON CONFLICT(work_id) DO UPDATE SET available_at=LEAST(jobs.available_at, now()),generation=jobs.generation+1,
    webhook_at=CASE WHEN EXCLUDED.webhook_at IS NOT NULL AND (jobs.webhook_at IS NULL OR jobs.webhook_at <= now() - ($3::text||' milliseconds')::interval) THEN now() ELSE jobs.webhook_at END`,
    [[...new Set(ids)].sort(), [...new Set(prioritized)], String(prioritizedWakeTtlMs)]);
}
export * from './item-lock.js';
export type { CoordinationTrim } from './coordination-sql.js';

/**
 * How long the store waits for a pooled connection, and how long any one statement may run —
 * including the wait for the coordination lock, which is itself a statement (GY-185). Without them
 * a saturated pool queued every request behind it indefinitely: callers timed out on their own
 * clocks while the server kept working through requests nobody was waiting for any more. A bounded
 * wait fails the one request with a reason, and the pool drains.
 */
export const storeConnectionTimeoutMs = 10_000, storeStatementTimeoutMs = 60_000;
const coordinationLock = advisoryLocks.coordination;

/**
 * Which connections a transaction may use (GY-274). Lease commands run on the lease pool (pools.ts, GY-558),
 * so a saturated main pool never lets a live worker's lease lapse; background work (the reconciliation
 * tick, whose first pass after a deploy ran 65 s) holds at most half the main pool.
 */
export type StoreLane = 'request' | 'lease' | 'background';
/** A counting semaphore over the background share; a waiter inherits a released permit directly. */
export class BackgroundLane {
  private held = 0; private waiting: (() => void)[] = []; constructor(readonly limit: number) {}
  get inUse() { return this.held; }
  async acquire() {
    if (this.held >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve)); else this.held++;
    let released = false;
    return () => { if (released) return; released = true; const next = this.waiting.shift(); if (next) next(); else this.held--; };
  }
}

export class Store {
  pool: pg.Pool;
  /** Lease commands only (pools.ts `leaseCommands`); `background` bounds the tick to half the main pool; `reportPool` serves report reads only (report-pool.ts). */
  leasePool: pg.Pool; readonly background: BackgroundLane; reportPool: pg.Pool;
  constructor(url: string, options: { max?: number; leaseMax?: number; connectionTimeoutMs?: number } & ReportPoolOptions = {}) {
    const max = Math.max(2, Math.floor(options.max ?? 12));
    const connectMs = options.connectionTimeoutMs ?? storeConnectionTimeoutMs;
    this.pool = namedPool(url, max, connectMs, storeStatementTimeoutMs);
    this.leasePool = namedPool(url, Math.max(1, Math.floor(options.leaseMax ?? leasePoolConnections)), connectMs, storeStatementTimeoutMs);
    this.background = new BackgroundLane(Math.max(1, Math.floor(max / 2))); this.reportPool = reportPool(url, options, connectMs, storeStatementTimeoutMs);
  }
  /**
   * Apply the additive migration and record the schema generation it reached (migration-locks.ts
   * holds the lock order, the per-table digests and the retrying lock deadline, GY-773). A database
   * a newer release already migrated is refused: rolling back under a schema this release does not
   * know is how columns and rows go missing silently. A release whose generation and every table's
   * DDL are recorded starts without any lock; one that must migrate takes the migration lock, never
   * the coordination lock (GY-203), only for the tables whose DDL is not yet recorded. Every lock
   * wait shares one `lockTimeoutMs` deadline, each attempt waiting at most `attemptLockTimeoutMs`
   * (3 s) before it rolls back and retries, so startup fails naming the lock inside the health
   * window. The migration's own work is not timed: a long backfill (the offline `mainworks db
   * migrate` Job) still completes.
   */
  async init(options: { lockTimeoutMs?: number; attemptLockTimeoutMs?: number } = {}) { return runStartupMigration(this.pool, options); }
  async schema() { return Number((await this.pool.query('SELECT COALESCE(MAX(version),0) AS version FROM graphyard_schema')).rows[0].version); }
  /** Resolves once every connection of all three pools has closed (GY-483), so the database may be stopped right after. */
  async close() { await Promise.all([closePool(this.pool, 'main'), closePool(this.leasePool, 'lease'), closePool(this.reportPool, 'report')]); }
  /**
   * Run `fn` in one transaction under the locks `options` name. A `StaleWrite` reruns the whole of
   * `fn` on a fresh transaction (up to `staleWriteAttempts` runs), so `fn` must keep its effects in
   * the database: an external call or in-memory change it makes is repeated by each rerun.
   */
  async transaction<T>(fn: (db: pg.PoolClient, now: Date) => Promise<T>, options: StoreTransactionOptions = {}): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await this.transactionOnce(fn, options); } catch (error) {
        if (!(error instanceof StaleWrite) || options.retryStaleWrites === false || attempt >= staleWriteAttempts) throw error;
      }
    }
  }
  private async transactionOnce<T>(fn: (db: pg.PoolClient, now: Date) => Promise<T>, options: StoreTransactionOptions): Promise<T> {
    const { lane = 'request', itemLock } = options;
    const fleetLock = options.fleetLock ?? (options.coordinationLock !== false);
    const permit = lane === 'background' ? await this.background.acquire() : null;
    const db = await (lane === 'lease' ? this.leasePool : this.pool).connect().catch(error => { permit?.(); throw error; });
    try {
      let rows: { now: Date }[];
      if (!fleetLock && (itemLock === undefined || itemLock === null)) {
        const res = await db.query('BEGIN; SELECT clock_timestamp() AS now') as unknown as [{ rows: [] }, { rows: { now: Date }[] }];
        rows = res[1].rows;
      } else {
        await db.query('BEGIN');
        // Serializes coordination decisions: fleet lock first, then per-item lock in fixed order so no deadlock is possible (GY-1124).
        if (fleetLock) await db.query('SELECT pg_advisory_xact_lock($1)', [coordinationLock]);
        if (itemLock !== undefined && itemLock !== null) await lockItem(db, itemLock);
        rows = (await db.query('SELECT clock_timestamp() AS now')).rows;
      }
      // Job wakes are taken last, in work-id order (GY-1115): see `wakeJob`.
      pendingWakes.set(db, new Map());
      const query = db.query; db.query = guardDeferredWakes(db, query);
      let result: T;
      try { result = await fn(db, rows[0].now); } finally { db.query = query; }
      const wakes = pendingWakes.get(db)!; pendingWakes.delete(db);
      await wakeJobs(db, [...wakes.keys()], [...wakes].filter(([, prioritized]) => prioritized).map(([id]) => id));
      await db.query('COMMIT');
      return result;
    } catch (error) { pendingWakes.delete(db); await db.query('ROLLBACK'); throw error; }
    finally { db.release(); permit?.(); }
  }
  async list(): Promise<Work[]> {
    return (await this.pool.query('SELECT document FROM work_items ORDER BY number')).rows.map(r => r.document);
  }
  /** One item's document by its id, without reading the fleet (GY-1052). */
  async workItem(id: string): Promise<Work | undefined> {
    return (await this.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0]?.document;
  }
  /** One item's whole document by id or display key, matched on the work index so no other document is read (GY-1376). */
  async workDocument(idOrKey: string): Promise<Work | undefined> { return (await workDocument(this.pool, idOrKey)) ?? undefined; }
  /**
   * The fleet for a per-request or per-job path (GY-1376): every open item's document whole and each
   * settled delivery as the work index's stored summary, as the coordination snapshot reads them, so
   * no settled document is read at all. `list()` read all of them (20.7 MB, ~23 s in production) on
   * every observation claim, status and board read. `limit` keeps the first items by number;
   * `reports` reads on the report pool.
   */
  async fleet(options: { limit?: number; reports?: boolean } = {}): Promise<Work[]> {
    const client = await (options.reports ? this.reportPool : this.pool).connect(), limit = options.limit ?? null;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const settled = (await client.query('SELECT number, summary AS document FROM work_index WHERE settled ORDER BY number LIMIT $1', [limit])).rows;
      const live = (await client.query('SELECT w.number, w.document FROM work_items w WHERE NOT EXISTS (SELECT 1 FROM work_index i WHERE i.id = w.id AND i.settled) ORDER BY w.number LIMIT $1', [limit])).rows;
      await client.query('COMMIT');
      const rows = [...settled, ...live].sort((a, b) => Number(a.number) - Number(b.number));
      return (limit === null ? rows : rows.slice(0, limit)).map(row => row.document);
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  async workSnapshot(): Promise<{ work: Work[]; now: string; jobs: IntegrationJob[] }> {
    const row = (await this.pool.query("SELECT COALESCE(jsonb_agg(document ORDER BY number), '[]'::jsonb) AS work, statement_timestamp() AS observed_at, (SELECT COALESCE(jsonb_agg(jsonb_build_object('work_id',work_id,'available_at',available_at,'locked_until',locked_until,'error',error,'deferred_reason',deferred_reason,'unobserved',unobserved)), '[]'::jsonb) FROM jobs) AS jobs FROM work_items")).rows[0];
    return { work: row.work, now: row.observed_at.toISOString(), jobs: row.jobs };
  }
  /**
   * The work snapshot as the coordination view reads it, trimmed in SQL (`coordinationDocumentSql`)
   * rather than after every whole document was loaded, with how much each item's histories lost.
   * A settled delivery comes from the work index (src/store/tables/work-index.ts), read in the same
   * snapshot, so only the live items' documents are read at all (GY-203).
   * The master loop, the dispatcher and every executor poll this; the full snapshot stays for the
   * readers that derive reports from whole documents.
   *
   * `openOnly` (GY-3341) is the live loop's own read: a cycle holds only open items and what they
   * reference — every unsettled document, plus the settled summaries an open item names as a
   * dependency and those that merged inside the project memory's recent-changes window — so a
   * cycle's cost never grows with every item ever created. Every other reader (the worker's sync,
   * an export) still gets every settled summary.
   */
  async coordinationSnapshot(options: { openOnly?: boolean } = {}): Promise<{ work: Work[]; now: string; jobs: IntegrationJob[]; trimmed: Map<string, CoordinationTrim> }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      // A settled delivery is served from the work index (GY-203): its document is never read.
      // Every other item's document is trimmed in SQL, and only those documents are read. The trimmed
      // document is built once per row (`OFFSET 0`): inlined, every `x.document` the trim counts read
      // built it again, five times a row (GY-1583).
      const live = (await client.query(`SELECT d.number, x.document, ${coordinationTrimSql('x.document', coordinationTail)} AS trimmed
        FROM (SELECT w.number, ${detoasted('w.document')} AS document FROM work_items w WHERE NOT EXISTS (SELECT 1 FROM work_index i WHERE i.id = w.id AND i.settled) OFFSET 0) d
        CROSS JOIN ${coordinationRelevance(coordinationTail)} CROSS JOIN LATERAL (SELECT ${coordinationDocumentSql} AS document OFFSET 0) x`)).rows;
      const settled = options.openOnly
        ? (await client.query(`SELECT number, summary AS document, trimmed FROM work_index WHERE settled
            AND (id = ANY($1::uuid[]) OR merged_at >= statement_timestamp() - interval '${recentChangesWindowMs} milliseconds')`,
          [[...new Set(live.flatMap((row: { document: Work }) => row.document.dependencies ?? []))]])).rows
        : (await client.query('SELECT number, summary AS document, trimmed FROM work_index WHERE settled')).rows;
      const rows = [...settled, ...live].sort((a, b) => Number(a.number) - Number(b.number));
      const meta = (await client.query("SELECT statement_timestamp() AS observed_at, (SELECT COALESCE(jsonb_agg(jsonb_build_object('work_id',work_id,'available_at',available_at,'locked_until',locked_until,'error',error,'deferred_reason',deferred_reason,'unobserved',unobserved)), '[]'::jsonb) FROM jobs) AS jobs")).rows[0];
      await client.query('COMMIT');
      const trimmed = new Map<string, CoordinationTrim>(rows.map(row => [row.document.id, row.trimmed as CoordinationTrim]));
      return { work: rows.map(row => row.document), now: meta.observed_at.toISOString(), jobs: meta.jobs, trimmed };
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  async events(id?: string) {
    // A delta row reads as the full row it stands for (snapshot-delta.ts).
    return (await this.pool.query(`SELECT seq, work_id, actor, kind, ${resolvedPayloadSql()} AS payload, created_at FROM events WHERE ($1::uuid IS NULL OR work_id=$1) ORDER BY seq DESC LIMIT 300`, [id ?? null])).rows;
  }
  /** Idle observers touch only jobs; a wake after this check is picked up on the next idle tick. */
  async hasDueJob(): Promise<boolean> {
    return (await this.pool.query('SELECT EXISTS (SELECT 1 FROM jobs WHERE available_at<=now() AND (locked_until IS NULL OR locked_until<now())) AS due')).rows[0].due;
  }
  /** Priority calculation needs open items only, never settled summaries. */
  async observationWork(): Promise<Work[]> {
    return (await this.pool.query("SELECT w.document FROM work_index i JOIN work_items w ON w.id=i.id WHERE i.stage <> 'done' ORDER BY i.number")).rows.map(row => row.document);
  }
  /**
   * Claim the next due job. `order` names work ids in claim-priority order (GY-492) — the items
   * the merge writer may merge now, then items whose next action waits on an observation; the unnamed keep
   * the available_at order. `woken` says the claim follows a wake, observed at once.
   * The first `headCount` named ids (the merge path) always come first; after them any job due
   * for longer than `starvedAfterMs` is claimed before the rest of the named list, so a job the list
   * never names is still claimed within that bound (2026-09-26: an item whose only refusal was a stale
   * observation waited 40 minutes behind review-waiting items that came due again every cycle).
   * A job a prioritized wake made due within `prioritizedWakeTtlMs` (GY-806, GY-1099) comes before all of
   * them, oldest wake first; the claim clears the wake. The wake lives
   * on the job row (`webhook_at`, named for the webhook deliveries that once stamped it), so every replica sees it.
   */
  async takeJob(order: string[] = [], headCount = 0, starvedAfterMs = observationStarvedAfterMs) {
    const token = randomUUID();
    const result = await this.pool.query(`WITH picked AS (SELECT work_id FROM jobs WHERE available_at<=now() AND (locked_until IS NULL OR locked_until<now()) ORDER BY CASE WHEN webhook_at > now() - ($5::text||' milliseconds')::interval THEN -1 WHEN array_position($1::uuid[], work_id) <= $3::int THEN 0 WHEN available_at < now() - ($4::text||' milliseconds')::interval * 3 THEN 1 WHEN available_at < now() - ($4::text||' milliseconds')::interval THEN 2 WHEN array_position($1::uuid[], work_id) IS NOT NULL THEN 3 ELSE 4 END, CASE WHEN webhook_at > now() - ($5::text||' milliseconds')::interval THEN webhook_at END, CASE WHEN available_at < now() - ($4::text||' milliseconds')::interval * 3 THEN available_at END, array_position($1::uuid[], work_id), available_at FOR UPDATE SKIP LOCKED LIMIT 1)
      UPDATE jobs SET token=$2, locked_until=now()+interval '90 seconds', attempts=attempts+1,claimed_generation=generation,webhook_at=NULL
      FROM picked WHERE jobs.work_id=picked.work_id RETURNING jobs.work_id, jobs.token, jobs.attempts, jobs.unobserved`, [order.length ? order : null, token, Math.max(0, Math.floor(headCount)), String(Math.max(0, Math.floor(starvedAfterMs))), String(prioritizedWakeTtlMs)]);
    return result.rows[0] as { work_id: string; token: string; attempts: number; unobserved: number } | undefined;
  }
  /**
   * Release a job with its next due time: a clean run at its observation cadence (`availableInMs`, GY-117), a failure after 45 seconds, a retry after two, a woken run at once.
   */
  async finishJob(id: string, token: string, error?: string, retry = false, availableInMs?: number, observed?: boolean) {
    const scheduled = availableInMs === undefined ? null : String(Math.max(0, Math.floor(availableInMs)));
    await this.pool.query(`UPDATE jobs SET token=NULL,locked_until=NULL,error=$3,deferred_reason=NULL,unobserved=CASE WHEN $6::boolean IS TRUE THEN 0 WHEN $6::boolean IS FALSE THEN unobserved+1 ELSE unobserved END,
      available_at=now()+ CASE WHEN generation<>claimed_generation THEN interval '0 seconds' WHEN $4::boolean THEN interval '2 seconds' WHEN $5::text IS NOT NULL THEN ($5::text||' milliseconds')::interval WHEN $3::text IS NULL THEN interval '20 seconds' ELSE interval '45 seconds' END WHERE work_id=$1 AND token=$2 AND locked_until>clock_timestamp()`, [id, token, error ?? null, retry, scheduled, observed ?? null]);
  }
  /** Observation jobs starved of observations three times in a row (GY-506), which `/api/status` reports and master status raises. */
  async starvedJobs() { return (await this.pool.query(`SELECT w.document->>'key' AS key, j.unobserved, j.error, j.deferred_reason FROM jobs j JOIN work_items w ON w.id=j.work_id WHERE j.unobserved>=3 AND w.id IN (SELECT id FROM work_index WHERE stage <> 'done') ORDER BY w.number LIMIT 50`)).rows as { key: string; unobserved: number; error: string | null; deferred_reason: string | null }[]; }
  /** Reschedules past a deferral, keeping its reason on the job record (GY-506); `observed` null leaves the starvation count as it is. */
  async deferJob(id: string, token: string, until: string, reason?: string, observed: boolean | null = false) {
    await this.pool.query(`UPDATE jobs SET token=NULL,locked_until=NULL,error=NULL,deferred_reason=$4, unobserved=CASE WHEN $5::boolean IS TRUE THEN 0 WHEN $5::boolean IS FALSE THEN unobserved+1 ELSE unobserved END, available_at=CASE WHEN generation<>claimed_generation THEN now() ELSE $3::timestamptz END
      WHERE work_id=$1 AND token=$2 AND locked_until>clock_timestamp()`, [id, token, until, reason ?? null, observed]);
  }
}

const jobsStatement = /\b(?:from|into|update|join)\s+jobs\b/i;
/**
 * A transaction's `query`, refusing any statement on `jobs` once a wake is deferred (GY-1212). A
 * `Store.transaction` takes its wakes just before COMMIT (see `wakeJob`), so its own statements on
 * `jobs` (an observation's own job, a delivered item's) must come before its first wake: a later
 * read would miss the wake and a later delete would see its row put back.
 */
function guardDeferredWakes(db: pg.PoolClient, query: pg.PoolClient['query']): pg.PoolClient['query'] {
  return ((text: unknown, ...rest: unknown[]) => {
    const sql = typeof text === 'string' ? text : (text as { text?: unknown } | null)?.text, wakes = pendingWakes.get(db);
    if (wakes?.size && typeof sql === 'string' && jobsStatement.test(sql)) return Promise.reject(new Error(`A jobs statement ran after this transaction deferred a job wake (${[...wakes.keys()].join(', ')}) (GY-1212)`));
    return (query as (...args: unknown[]) => unknown).call(db, text, ...rest);
  }) as pg.PoolClient['query'];
}

/**
 * Single-statement save + base snapshot lookup + first-snapshot event insert (GY-4390):
 * updates `work_items`, fetches the item's latest full snapshot in `events`, and when none exists
 * yet inserts the new full snapshot event directly from the updated `document` JSONB — avoiding a
 * second round-trip and avoiding sending and re-parsing the full document JSON a second time.
 */
const saveWithBaseSql = `WITH updated AS (
  UPDATE work_items SET document = $2
  WHERE id = $1 AND (document->>'revision')::numeric IS NOT DISTINCT FROM $3::numeric
  RETURNING id, xmin::text AS wx, document
),
base AS (
  SELECT b.seq, b.payload->'work' AS work,
         (SELECT count(*)::int FROM events n WHERE n.work_id = $1 AND n.seq > b.seq) AS since
  FROM events b
  WHERE b.work_id = $1 AND b.payload ? 'work'
  ORDER BY b.seq DESC LIMIT 1
),
inserted AS (
  INSERT INTO events(work_id, actor, kind, payload)
  SELECT u.id, $4, $5,
    CASE WHEN $6::jsonb IS NULL THEN jsonb_build_object('work', u.document)
         ELSE jsonb_build_object('work', u.document, 'details', $6::jsonb) END
  FROM updated u
  WHERE NOT EXISTS (SELECT 1 FROM base)
  RETURNING seq
)
SELECT u.wx, (SELECT seq FROM inserted) AS inserted_seq,
       b.seq AS base_seq, b.work AS base_work, b.since AS base_since
FROM updated u LEFT JOIN base b ON true`;

export async function save(db: pg.PoolClient, work: Work, actor: string, kind: string, now: Date, details?: unknown) {
  assertSavable(work);
  const read = work.revision;
  work.revision++;
  work.updatedAt = now.toISOString();
  const text = JSON.stringify(work);
  const detailText = details === undefined ? null : (JSON.stringify(details) ?? null);
  const result = await db.query(saveWithBaseSql, [work.id, text, read ?? null, actor, kind, detailText]);
  if (!result.rowCount) {
    if ((await db.query('SELECT 1 FROM work_items WHERE id=$1', [work.id])).rowCount) throw new StaleWrite(work.id, read as number);
    noteSaved(work, text, undefined);
    await appendSave(db, work, actor, kind, details, text);
    return;
  }
  const row = result.rows[0] as { wx?: string; inserted_seq: string | null; base_seq: string | null; base_work: Work | null; base_since: number | null };
  noteSaved(work, text, row.wx);
  if (row.inserted_seq !== null) return;
  // Stored as a delta on the item's last full snapshot when that is small (snapshot-delta.ts).
  const base: SnapshotBase | null = row.base_seq !== null && row.base_work ? { seq: row.base_seq, work: row.base_work, since: row.base_since ?? 0 } : null;
  await appendSave(db, work, actor, kind, details, text, base);
}
