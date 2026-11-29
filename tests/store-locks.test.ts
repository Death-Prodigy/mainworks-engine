import { claimFixture, settleFixture } from './helpers/action-fixtures.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';
import { until } from './helpers/until.js';
import { advisoryLocks, Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { restoreBackup } from '../src/backup.js';
import { createBackup } from './helpers/backup-document.js';
import { schemaVersion } from '../src/release.js';
import type { Evidence, Principal, Work } from '../src/model.js';
import { actionSettleMs } from '../src/model/action-progress.js';
import { coordinationHistoryLimit, coordinationRecordLimit, coordinationSessionLimit, coordinationSnapshot as trimInProcess, coordinationViewHeader, coordinationWork, deliverySettled, type CoordinationOmissions } from '../src/server/work-view.js';
import { coordinationRecords, coordinationSessions, coordinationTail } from '../src/store/coordination-sql.js';
import { mergeDelivered, mergeIntent } from './helpers/merge-ledger.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { listen } from './helpers/http-server.js';
import { workFixture } from './helpers/work-fixture.js';
import { itemObservation } from './helpers/observation-fixture.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

/**
 * GY-203: migrations and backups take their own advisory locks, and the coordination snapshot is
 * served from a small index kept in the same transaction as every document write.
 *
 * One case per proof: integration:migration-backup-locks-separate (AC-1) and
 * integration:index-matches-documents (AC-2).
 */

const urls = new Map<string, string>();
const url = (database: string) => urls.get(database)!;
const stores: Store[] = [];
const open = async (database: string) => { const store = new Store(url(database)); stores.push(store); await store.init(); return store; };

before(async () => {
  for (const name of ['locks', 'restored', 'contended', 'deadlocked', 'redeadlocked', 'lifecycle', 'board']) urls.set(name, await databaseUrl('store-locks' + '-' + name));
});
after(async () => { for (const store of stores) await store.close().catch(() => {}); });

/** A second connection standing in for the live replica, holding its locks until released. */
async function session(database: string, hold: (db: pg.Client) => Promise<void>) {
  const db = new pg.Client({ connectionString: url(database) });
  await db.connect(); await db.query('BEGIN'); await hold(db);
  return { db, release: async () => { await db.query('ROLLBACK'); await db.end(); } };
}
/** The live replica mid-coordination: the coordination lock held and a document written under it. */
const coordinating = (database: string) => session(database, async db => {
  await db.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.coordination]);
  await db.query('UPDATE work_items SET document = document');
});
async function within<T>(ms: number, run: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([run, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not complete within ${ms} ms`)), ms); })]); }
  finally { clearTimeout(timer); }
}
/** Make the next init migrate again, as a release with a new migration does. */
const pendingMigration = (store: Store) => store.pool.query('COMMENT ON TABLE graphyard_schema IS NULL');

test('integration:migration-backup-locks-separate — a migration and a backup proceed while the coordination lock is held, and two migrations still serialize on the migration lock', async () => {
  const ids = Object.values(advisoryLocks);
  assert.equal(new Set(ids).size, ids.length, 'every concern has its own lock id');
  assert.notEqual(advisoryLocks.migration, advisoryLocks.coordination); assert.notEqual(advisoryLocks.backup, advisoryLocks.coordination);

  const live = await open('locks'), id = randomUUID();
  await live.pool.query("INSERT INTO work_items(id, document) VALUES($1, jsonb_build_object('id', $2::text, 'key', 'GY-1', 'stage', 'build'))", [id, id]);

  // A release that must migrate starts while the live replica holds the coordination lock and a
  // written document: it waits on neither.
  await pendingMigration(live);
  const replica = await coordinating('locks');
  const next = new Store(url('locks')); stores.push(next);
  try {
    const started = Date.now();
    await within(5_000, next.init({ lockTimeoutMs: 3_000 }), 'the migration');
    assert.ok(Date.now() - started < 3_000, 'the migration never waited out its lock budget');
    assert.equal(await next.schema(), schemaVersion);

    // A backup reads beside it, and a restore's exclusive backup lock is granted beside it too.
    const backup = await within(5_000, createBackup(live.pool), 'the backup');
    assert.ok(backup.tables.some(table => table.name === 'work_items' && table.rows.length === 1));
    const target = await open('restored');
    const targetReplica = await session('restored', async db => { await db.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.coordination]); });
    try {
      const restored = await within(5_000, restoreBackup(target.pool, backup), 'the restore');
      assert.equal(restored.restored.work_items, 1);
      // The index is a cache the restore rebuilt through its trigger, not a table the backup carries.
      assert.equal(backup.tables.some(table => table.name === 'work_index'), false);
      assert.equal(Number((await target.pool.query('SELECT count(*) AS n FROM work_index')).rows[0].n), 1);
    } finally { await targetReplica.release(); }
  } finally { await replica.release(); }

  // Two migrations serialize: while one holds the migration lock, the next waits on exactly that
  // lock, fails within its budget naming it, and completes once it is released.
  await pendingMigration(live);
  const migrating = await session('locks', async db => { await db.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.migration]); });
  const blocked = new Store(url('locks')); stores.push(blocked);
  try {
    const refused = await blocked.init({ lockTimeoutMs: 500 }).then(() => null, (error: Error) => error);
    assert.ok(refused, 'a second migration does not run beside the first');
    assert.match(refused.message, new RegExp(`waiting for the migration advisory lock pg_advisory_xact_lock\\(${advisoryLocks.migration}\\)`));
    const waiting = blocked.init({ lockTimeoutMs: 10_000 });
    await until(async () => Number((await live.pool.query("SELECT count(*) AS n FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='advisory' AND NOT granted AND objid=$1", [advisoryLocks.migration])).rows[0].n) === 1, 'the second migration queues on the migration lock', 2_000, 20);
    await migrating.release();
    await within(10_000, waiting, 'the queued migration');
    assert.equal(await blocked.schema(), schemaVersion);
  } finally { await migrating.release().catch(() => {}); }
});

test('GY-257 — a restore excludes a write in flight on the target: it waits for it, then refuses a ledger that is no longer empty', async () => {
  const live = await open('locks');
  const backup = await createBackup(live.pool);
  const target = await open('contended'), id = randomUUID();
  // A writer that took no coordination lock opens its write before the restore starts and commits
  // only once the restore is waiting: without the table locks the restore saw an empty ledger,
  // wrote beside it, and both committed.
  const writer = await session('contended', async db => { await db.query('LOCK TABLE work_items IN ROW EXCLUSIVE MODE'); });
  let committed = false;
  try {
    const restoring = restoreBackup(target.pool, backup).then(() => null, (error: Error) => error);
    await until(async () => Number((await target.pool.query("SELECT count(*) AS n FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='relation' AND mode='ExclusiveLock' AND NOT granted AND relation='work_items'::regclass")).rows[0].n) === 1, 'the restore waits for the write in flight', 2_000, 20);
    await writer.db.query("INSERT INTO work_items(id, document) VALUES($1, jsonb_build_object('id', $2::text, 'key', 'GY-9', 'stage', 'build'))", [id, id]);
    await writer.db.query('COMMIT'); committed = true; await writer.db.end();
    const refused = await within(5_000, restoring, 'the restore');
    assert.ok(refused, 'the restore does not interleave with the write');
    assert.match(refused.message, /Restore requires an empty database: work_items already holds 1 row/);
    assert.deepEqual((await target.pool.query('SELECT id FROM work_items')).rows.map(row => row.id), [id]);
  } finally { if (!committed) await writer.release().catch(() => {}); }
});

test('GY-443 — a restore that deadlocks with a writer holding a later ledger table runs again, then refuses the ledger that writer left', async () => {
  const live = await open('locks');
  const backup = await createBackup(live.pool);
  const target = await open('deadlocked'), id = randomUUID();
  // The writer holds events, which the restore locks after work_items, and then asks for work_items,
  // which the restore already holds. The writer waits out a longer deadlock timeout, so the restore is
  // the transaction Postgres aborts.
  const writer = await session('deadlocked', async db => { await db.query("SET LOCAL deadlock_timeout = '30s'"); await db.query('LOCK TABLE events IN ROW EXCLUSIVE MODE'); });
  let committed = false;
  try {
    const restoring = restoreBackup(target.pool, backup).then(() => null, (error: Error & { code?: string }) => error);
    await until(async () => Number((await target.pool.query("SELECT count(*) AS n FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='relation' AND mode='ExclusiveLock' AND NOT granted AND relation='events'::regclass")).rows[0].n) === 1, 'the restore holds work_items and waits for events', 2_000, 20);
    await within(10_000, writer.db.query("INSERT INTO work_items(id, document) VALUES($1, jsonb_build_object('id', $2::text, 'key', 'GY-9', 'stage', 'build'))", [id, id]), 'the writer');
    await writer.db.query('COMMIT'); committed = true; await writer.db.end();
    const refused = await within(10_000, restoring, 'the restore');
    assert.ok(refused, 'the restore does not interleave with the write');
    assert.notEqual(refused.code, '40P01', 'the deadlock is not what the operator sees');
    assert.match(refused.message, /Restore requires an empty database: work_items already holds 1 row/);
    assert.deepEqual((await target.pool.query('SELECT id FROM work_items')).rows.map(row => row.id), [id]);
  } finally { if (!committed) await writer.release().catch(() => {}); }
});

test('GY-794 — a restore that deadlocks every time runs exactly five transactions, then reports the 40P01', async () => {
  const live = await open('locks');
  const backup = await createBackup(live.pool);
  const target = await open('redeadlocked');
  // Every run's table lock deadlocks, as it would under a writer that keeps winning: the restore's own
  // connection, with the 40P01 raised where Postgres raises it, so the real retry loop decides the count.
  let runs = 0, rollbacks = 0;
  const deadlocking = {
    connect: async () => {
      const db = await target.pool.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (sql === 'BEGIN') runs++;
          if (sql === 'ROLLBACK') rollbacks++;
          if (sql.startsWith('LOCK TABLE')) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          return db.query(sql, params);
        },
        release: () => db.release(),
      };
    },
  } as unknown as pg.Pool;
  const refused = await within(10_000, restoreBackup(deadlocking, backup).then(() => null, (error: Error & { code?: string }) => error), 'the restore');
  assert.ok(refused, 'a restore that never stops deadlocking fails');
  assert.equal(refused.code, '40P01', 'the operator sees the deadlock once the attempts are spent');
  assert.equal(runs, 5, 'the restore runs exactly five transactions, as docs/deployment.md promises');
  assert.ok(rollbacks >= runs, 'every run rolls back');
  assert.equal(Number((await target.pool.query('SELECT count(*) AS n FROM work_items')).rows[0].n), 0, 'nothing was restored');
});

// ---- AC-2: the index ------------------------------------------------------------------------

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const number = (value: unknown) => typeof value === 'number' ? value : null;
const time = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
const noOmissions = (): CoordinationOmissions => ({ evidence: 0, dispatchHistory: 0, queueHistory: 0, actionHistory: 0, sessions: 0 });

/** The index row a document must project to, computed from the document in TypeScript. */
function expectedIndex(work: Work, position: number) {
  const actions = Array.isArray(work.actionQueue?.actions) ? work.actionQueue!.actions : [];
  const due = actions.filter(row => work.stage !== 'done' || (row.kind as string) === 'verify-deployment').map(row => {
    const times = [time(row.requestedAt), time(row.retryAt), row.state === 'done' ? time(row.resolvedAt) + actionSettleMs : NaN,
      row.state !== 'pending' && row.claim && typeof row.claim === 'object' ? time(row.claim.expiresAt) : NaN].filter(Number.isFinite);
    return times.length ? Math.max(...times) : 0;
  });
  return {
    number: position, key: work.key ?? null, stage: work.stage ?? null, priority: number(work.priority),
    revision: number(work.revision), pr: number(work.candidate?.pr),
    pr_state: work.observation?.merged === true ? 'merged' : work.observation?.prState ?? null,
    due_at: due.length ? new Date(Math.min(...due)).toISOString() : null, settled: deliverySettled(work),
  };
}
const numeric = (value: unknown) => value === null ? null : Number(value);
const stored = (row: any) => ({
  number: Number(row.number), key: row.key, stage: row.stage, priority: numeric(row.priority),
  revision: numeric(row.revision), pr: numeric(row.pr), pr_state: row.pr_state,
  due_at: row.due_at ? (row.due_at as Date).toISOString() : null, settled: row.settled,
});

/** Every index row equals what its document projects to, and a settled delivery's summary is its coordination view. */
async function assertIndexMatches(store: Store, label: string) {
  const documents = (await store.pool.query('SELECT id, number, document FROM work_items ORDER BY number')).rows;
  const index = new Map((await store.pool.query('SELECT * FROM work_index')).rows.map(row => [row.id, row]));
  assert.equal(index.size, documents.length, `${label}: one index row per document`);
  for (const { id, number: position, document } of documents) {
    const row = index.get(id);
    assert.ok(row, `${label}: ${document.key} is indexed`);
    assert.deepEqual(stored(row), expectedIndex(document, Number(position)), `${label}: ${document.key}'s index row`);
    if (!row.settled) { assert.equal(row.summary, null, `${label}: a live item keeps no summary`); continue; }
    const fromWhole = noOmissions(), fromSummary = noOmissions();
    assert.deepEqual(plain(coordinationWork(row.summary, fromSummary)), plain(coordinationWork(document, fromWhole)), `${label}: ${document.key}'s summary is its coordination view`);
    for (const key of Object.keys(fromWhole) as (keyof CoordinationOmissions)[]) assert.equal(row.trimmed[key] + fromSummary[key], fromWhole[key], `${label}: ${document.key} counts what its summary left out of ${key}`);
  }
}

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
const executor: Principal = { id: 'executor-a', role: 'coordinator' };
const coordinator: Principal = { id: 'master', role: 'coordinator' };
const ci: Principal = { id: 'ci', role: 'producer', proofs: ['integration:claim-safety'] };
const head = 'a'.repeat(40), base = 'b'.repeat(40);

test('integration:index-matches-documents — the index equals the documents after every mutation, and the coordination snapshot of a 200-item board reads only live documents and is under 1 MB', async () => {
  // The SQL and the TypeScript form of the view keep the same amounts.
  assert.deepEqual([coordinationTail, coordinationRecords, coordinationSessions], [coordinationHistoryLimit, coordinationRecordLimit, coordinationSessionLimit]);
  const store = await open('lifecycle');
  const engine = new Engine(store, 120, 'owner/project');
  engine.principals = [operator, worker, executor, coordinator, ci];
  const reload = async (item: Work) => (await store.list()).find(entry => entry.id === item.id)!;
  const check = (label: string) => assertIndexMatches(store, label);

  // One item through its whole life, the index checked after each write.
  let w = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Indexed', criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:claim-safety', 'e2e:fixture'] }] }, randomUUID());
  const other = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Bystander', priority: 3, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:claim-safety', 'e2e:fixture'] }] }, randomUUID());
  await check('created');
  w = await engine.execute(operator, 'ready', w.id, {}, randomUUID()); await check('released');
  assert.ok((await store.pool.query('SELECT due_at FROM work_index WHERE id=$1', [w.id])).rows[0].due_at, 'a pending dispatch row is due');
  const claimed = await claimFixture(store, executor, { host: 'host-1', kinds: ['dispatch'], work: w.key });
  assert.ok(claimed.action); await check('action claimed');
  await settleFixture(store, executor, claimed.action!.id, { result: 'failed', reason: 'no worker free' }); await check('action failed');
  w = await engine.execute(worker, 'claim', w.id, {}, randomUUID()); await check('leased');
  assert.equal((await reload(w)).lease?.owner, worker.id);
  w = await engine.execute(worker, 'workspace', w.id, { epoch: 1, host: 'test', path: '/tmp/indexed', branch: 'graphyard/indexed' }, randomUUID());
  w = await engine.execute(worker, 'submit', w.id, { epoch: 1, pr: 901 }, randomUUID()); await check('submitted');
  w = await engine.observe(w.id, w.revision, itemObservation(w, head, base, { reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: [] })); await check('observed');
  w = await engine.execute(ci, 'evidence', w.id, { proof: 'integration:claim-safety', sha: head, baseSha: base, policyRevision: 1, result: 'pass', executed: 5, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } }, randomUUID());
  await check('evidenced');
  w = await engine.observe(w.id, (await reload(w)).revision, itemObservation(w, head, base, { reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: [] })); await check('reobserved');
  // The merge writer's trial, push and reconciliation deliver it (GY-2010).
  w = await mergeIntent(engine, w, 'e'.repeat(40)); await check('merge intended');
  await delay(5); const mergedAt = ((await store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date).toISOString(); await delay(5);
  w = await mergeDelivered(engine, w, 'e'.repeat(40));
  assert.equal(w.stage, 'done'); await check('delivered');
  assert.equal((await store.pool.query('SELECT pr_state FROM work_index WHERE id=$1', [w.id])).rows[0].pr_state, 'merged');
  // Writes that bypass the engine are indexed all the same: a deployment recorded, then a
  // session running on it, then that session finished. A merged item owes nothing (GY-1981).
  await store.pool.query('UPDATE work_items SET document = jsonb_set(jsonb_set(document || \'{"nextAction": null}\', \'{actionQueue,actions}\', \'[]\'), \'{delivery,deployment}\', $2::jsonb) WHERE id=$1', [w.id, JSON.stringify({ sha: 'd'.repeat(40), mergeSha: 'e'.repeat(40), source: 'endpoint', observedAt: mergedAt, covers: 'exact', at: new Date().toISOString(), observer: 'executor-1' })]);
  await check('deployment verified');
  assert.equal((await store.pool.query('SELECT settled FROM work_index WHERE id=$1', [w.id])).rows[0].settled, true, 'a delivery owing nothing is settled');
  const handle = { id: 'session-1', kind: 'review', role: 'review', state: 'running', agentName: 'review-1', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), outcome: null };
  await store.pool.query("UPDATE work_items SET document = jsonb_set(document, '{sessions}', $2::jsonb) WHERE id=$1", [w.id, JSON.stringify([handle])]);
  await check('session running');
  assert.equal((await store.pool.query('SELECT settled FROM work_index WHERE id=$1', [w.id])).rows[0].settled, false, 'a running session unsettles it');
  await store.pool.query("UPDATE work_items SET document = jsonb_set(document, '{sessions}', $2::jsonb) WHERE id=$1", [w.id, JSON.stringify([{ ...handle, state: 'finished', endedAt: new Date().toISOString() }])]);
  await check('session finished');
  await engine.execute(operator, 'ready', other.id, {}, randomUUID()); await check('bystander released');
  // A rollback leaves the index as it was: it is written in the document's own transaction.
  const before = (await store.pool.query('SELECT revision FROM work_index WHERE id=$1', [other.id])).rows[0].revision;
  await store.transaction(async db => { await db.query("UPDATE work_items SET document = jsonb_set(document, '{revision}', '999') WHERE id=$1", [other.id]); throw new Error('abandoned'); }).catch(() => {});
  assert.equal((await store.pool.query('SELECT revision FROM work_index WHERE id=$1', [other.id])).rows[0].revision, before);
  await check('rolled back');

  // A 200-item board, as production's is shaped: nine in ten delivered, a few items in review or
  // rework, the rest ready or building; every item that has lived carries the history a long-lived
  // item accumulates.
  const board = await open('board');
  const now = new Date();
  for (let index = 0; index < BOARD_ITEMS; index++) {
    const item = boardItem(index, now, index < ACTIVE_ITEMS ? 'active' : index < LIVE_ITEMS ? 'fresh' : 'settled');
    await board.pool.query('INSERT INTO work_items(id,document) VALUES($1,$2)', [item.id, JSON.stringify(item)]);
    await board.pool.query('INSERT INTO jobs(work_id) VALUES($1)', [item.id]);
  }
  await assertIndexMatches(board, 'board');
  assert.equal(Number((await board.pool.query('SELECT count(*) AS n FROM work_index WHERE settled')).rows[0].n), BOARD_ITEMS - LIVE_ITEMS);
  const token = 'c'.repeat(40);
  const { url: serverUrl, close } = await listen(server(new Engine(board, 120, 'owner/project'), [{ id: 'coordinator', role: 'coordinator', token }]));
  try {
    const read = async (headers: Record<string, string> = {}) => {
      const response = await fetch(`${serverUrl}/api/work-snapshot${Object.keys(headers).length ? '' : '?view=full&cursor=0&pageSize=1000'}`, { headers: { ...headers, Authorization: `Bearer ${token}` } });
      const text = await response.text(); assert.equal(response.status, 200, text.slice(0, 300));
      return { body: JSON.parse(text), bytes: Buffer.byteLength(text) };
    };
    // The server's own reconciliation may still be evaluating the fixture: compare a coordination
    // read with full reads on either side of it that agree, so all three saw one state.
    const revisions = (body: { work: Work[] }) => body.work.map(item => item.revision).join();
    let view!: { body: any; bytes: number }, seen!: { text: string; rows: any[] }[], full!: { body: any; bytes: number };
    await until(async () => {
      const before = await read();
      ({ result: view, seen } = await spyQueries(board, () => read({ [coordinationViewHeader]: 'coordination' })));
      full = await read();
      return revisions(before.body) === revisions(full.body) && revisions(view.body) === revisions(full.body);
    }, 'coordination and full snapshots agree on one state', 10_000, 500);
    assert.equal(view.body.work.length, BOARD_ITEMS);
    // GY-1824: every settled delivery's summary carries its recorded serving release (the
    // deployment observation the executor records), ~170 bytes per settled row that smoke-policy
    // deliveries always had; the bound moves with the shape it bounds, and still holds the
    // coordination snapshot at a fraction of the full snapshot's.
    assert.ok(view.bytes < 1_100_000, `the coordination snapshot of ${BOARD_ITEMS} items is ${view.bytes} bytes (the full snapshot is ${full.bytes})`);
    // Only the live items' documents were read; every settled delivery came from the index.
    const settled = new Set((await board.pool.query('SELECT id FROM work_index WHERE settled')).rows.map(row => row.id));
    const fromDocuments = seen.filter(entry => /\bFROM work_items\b/.test(entry.text)).flatMap(entry => entry.rows).map(row => row.document?.id).filter(Boolean);
    assert.equal(fromDocuments.length, LIVE_ITEMS, 'the live documents were read');
    assert.deepEqual(fromDocuments.filter(id => settled.has(id)), [], 'no settled delivery\'s document was read');
    // And the view is exactly what the coordination rule makes of the whole documents.
    const expected = plain(trimInProcess(full.body as { work: Work[] }));
    assert.deepEqual(view.body.work, expected.work);
    assert.deepEqual(view.body.omitted, expected.omitted);
    for (const [index, item] of (view.body.work as Work[]).entries()) {
      const whole = full.body.work[index] as Work;
      for (const field of ['id', 'stage', 'gates', 'violations', 'lease', 'candidate', 'submission', 'criteria', 'epoch', 'delivery', 'nextAction'] as const) assert.deepEqual(item[field], whole[field], `${item.key} ${field}`);
    }
  } finally { await close(); }
});

const BOARD_ITEMS = 200, LIVE_ITEMS = 20, ACTIVE_ITEMS = 5, HEADS = 12;
const sha = (item: number, h: number) => `${item.toString(16).padStart(4, '0')}${h.toString(16).padStart(4, '0')}`.padEnd(40, 'a');

/**
 * One board item: a settled delivery or an active one with the history a long-lived item
 * accumulates (evidence for every head it had, resolved requests, action rows and sessions), or a
 * fresh one released but not yet built.
 */
function boardItem(index: number, now: Date, kind: 'settled' | 'active' | 'fresh'): Work {
  const id = randomUUID(), key = `GY-${index + 1}`, at = now.toISOString(), current = sha(index, HEADS), delivered = kind === 'settled';
  const proofs = ['integration:alpha', 'integration:beta', 'e2e:gamma'];
  if (kind === 'fresh') return workFixture({
    id, key, title: `Board item ${key}`, description: 'An item released and waiting for its implementation. '.repeat(10), priority: index % 3,
    criteria: proofs.map((proof, n) => ({ id: `AC-${n + 1}`, text: `Criterion ${n + 1} of ${key}`, proofs: [proof] })), policy: { checks: ['test', 'typecheck'], review: true },
    revision: 3, createdAt: at, updatedAt: at, stageEnteredAt: at, implementers: [], observation: undefined,
    gates: ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({ name, passed: name === 'ready', reasons: name === 'ready' ? [] : [`${name} is still owed`] })),
    nextAction: { kind: 'dispatch', work: id, key, gate: 'build', refusal: null, reason: `${key} is ready and unassigned`, inputs: { kind: 'dispatch', epoch: 0, target: 'implementation', priority: index % 3 }, llmRole: 'implement', binding: 'dispatch:0' },
    actionQueue: { actions: [{ id: `${key}-dispatch`, kind: 'dispatch', work: id, key, gate: 'build', refusal: null, reason: `${key} is ready and unassigned`, binding: 'dispatch:0', inputs: { kind: 'dispatch', epoch: 0, target: 'implementation', priority: index % 3 }, requestedBy: 'graphyard', requestedAt: at, state: 'pending', claim: null, attempts: 0, history: [{ at, event: 'requested', requester: 'graphyard', executor: null, result: null, reason: 'released' }] }], history: [] },
    autoDispatch: { review: null, producers: [], history: [] },
  } as never);
  const evidence: Evidence[] = [];
  for (let h = 1; h <= HEADS; h++) for (const proof of proofs) evidence.push({
    id: randomUUID(), proof, sha: sha(index, h), baseSha: base, policyRevision: 1, producer: 'proof-runner', trusted: true, result: 'pass', executed: 12, skipped: 0, at,
    environment: 'node 24 on the proof runner', url: `https://ci.example/runs/${index}-${h}`, scopeFiles: Array.from({ length: 30 }, (_, file) => `src/module-${file}/component-${index}.ts`),
    artifacts: Array.from({ length: 4 }, (_, n) => ({ kind: 'report', label: `report ${n}`, mediaType: 'application/json', size: 20_000, digest: `sha256:${'d'.repeat(64)}`, availability: 'available', reference: { requestId: randomUUID(), artifactId: randomUUID() } })),
  } as unknown as Evidence);
  const record = (n: number) => ({ at, event: 'failed', requester: 'graphyard', executor: 'executor-a', result: 'failed', reason: `attempt ${n} refused: ${'the condition it names still stands. '.repeat(4)}` });
  const resolvedRows = Array.from({ length: 40 }, (_, n) => ({ id: `${key}-row-${n}`, kind: 'dispatch', work: id, key, state: 'done', result: 'failed', resolvedAt: at, requestedAt: at, attempts: 5, claim: null, history: Array.from({ length: 8 }, (_, r) => record(r)) }));
  const requests = Array.from({ length: 44 }, (_, n) => ({ id: randomUUID(), kind: n % 2 ? 'producer' : 'review', sha: sha(index, (n % (HEADS - 1)) + 1), baseSha: base, policyRevision: 1, pr: index + 1, requestedAt: at, reason: 'submitted head', state: 'cancelled', resolvedAt: at, resolution: 'head changed' }));
  const sessions = Array.from({ length: 30 }, (_, n) => ({ id: `${key}-session-${n}`, kind: 'review', role: 'review', state: 'finished', agentName: `review-${n}`, host: 'host-1', runtime: 'claude', startedAt: at, updatedAt: at, endedAt: at, outcome: `vanished: the runtime has not reported pane ${n} for 61s after its last observed activity`, subject: `${key}: review` }));
  const stage = delivered ? 'done' : (['build', 'review', 'test', 'acceptance', 'merge'] as const)[index % 5];
  return workFixture({
    id, key, title: `Board item ${key}`, description: 'An item with the history a long-lived ledger accumulates. '.repeat(10), priority: index % 3,
    criteria: proofs.map((proof, n) => ({ id: `AC-${n + 1}`, text: `Criterion ${n + 1} of ${key}`, proofs: [proof] })), policy: { checks: ['test', 'typecheck'], review: true },
    stage, revision: 400, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 2, implementers: ['worker-a'], submission: { epoch: 2, pr: index + 1 },
    candidate: { sha: current, baseSha: base, pr: index + 1, branch: `graphyard/gy-${index + 1}-2`, author: 'worker-a' }, evidence,
    observation: { at, candidate: { sha: current, baseSha: base, pr: index + 1 }, files: ['src/server/index.ts'], checks: [], reviews: [], prState: delivered ? 'closed' : 'open', merged: delivered, mergeSha: delivered ? 'f'.repeat(40) : null, mergeable: true, protected: true,
      scopeFiles: Array.from({ length: 200 }, (_, file) => ({ path: `src/generated/file-${file}.ts`, sha: 'e'.repeat(40), status: 'unchanged' })) },
    gates: ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({ name, passed: delivered, reasons: delivered ? [] : [`${name} is still owed`] })),
    queueHistory: Array.from({ length: 40 }, (_, n) => ({ at, event: 'placed', sequence: n })),
    autoDispatch: { review: null, producers: [], history: requests },
    actionQueue: { actions: [], history: resolvedRows },
    sessions, pipeline: { attempts: Array.from({ length: 20 }, (_, n) => ({ attempt: n, startedAt: at, endedAt: at, outcome: 'rework' })) },
    nextAction: delivered ? null : { kind: 'request-review', work: id, key, gate: 'review', refusal: null, reason: 'waiting on review', inputs: { kind: 'request-review' }, llmRole: null, binding: 'review:1' },
    // A delivery recorded with its serving release, as older deliveries carry it.
    ...(delivered ? { delivery: { mergeSha: 'f'.repeat(40), mergedAt: at, deployment: { sha: 'd'.repeat(40), mergeSha: 'f'.repeat(40), source: 'endpoint', observedAt: at, covers: 'exact', at, observer: 'executor-1' } } } : {}),
  } as never);
}

/** Every statement the store's checked-out clients and pool run while `run` does, with the rows each returned. */
async function spyQueries<T>(target: Store, run: () => Promise<T>) {
  const seen: { text: string; rows: any[] }[] = [];
  const record = (original: (...args: any[]) => any) => async (...args: any[]) => {
    const result = await original(...args);
    seen.push({ text: typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '', rows: result?.rows ?? [] });
    return result;
  };
  const pool = target.pool as any, query = pool.query, connect = pool.connect;
  pool.query = record(query.bind(pool));
  const clients: [any, any][] = [];
  pool.connect = (...args: any[]) => {
    if (typeof args[0] === 'function') return connect.apply(pool, args);
    return connect.apply(pool, args).then((client: any) => { clients.push([client, client.query]); client.query = record(client.query.bind(client)); return client; });
  };
  try { return { result: await run(), seen }; }
  finally { pool.query = query; pool.connect = connect; for (const [client, own] of clients) client.query = own; }
}

test('unit:store-locks — databases on the shared cluster have independent advisory locks', async () => {
  const held = await session('locks', async db => { await db.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.coordination]); });
  const other = await open('board');
  try {
    const result = await other.pool.query('SELECT pg_try_advisory_xact_lock($1) AS acquired', [advisoryLocks.coordination]);
    assert.equal(result.rows[0].acquired, true);
  } finally { await held.release(); }
});
