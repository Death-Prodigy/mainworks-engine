import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { explainAnalyzeBuffers } from './helpers/query-plan.js';
import { compactLedger } from '../src/store/compaction.js';
import { workFixture } from './helpers/work-fixture.js';

/**
 * GY-4424: tests/compaction-statements-bounded-large-table.test.ts flaked under the 250 ms
 * statement cap for two reasons:
 * 1. Inside `batchItems`, the correlated `newest` subquery filtered `n.work_id = w.work_id ORDER BY n.seq DESC LIMIT 1`.
 *    When `events` has few distinct `work_id`s with many rows each, PostgreSQL's planner dropped
 *    `work_id` from the sort order and chose `Index Scan Backward using events_pkey`, scanning
 *    tens of thousands of rows per item instead of seeking `events_work(work_id, seq)`.
 * 2. `deleteEvents` deleted the entire `ledgerCompactionBatch` (2,000 rows) in a single `DELETE`
 *    statement, firing the row-level immutability trigger 2,000 times and dirtying thousands of
 *    buffers in one statement that exceeded 250 ms under parallel test I/O.
 */
test('unit:compaction-statements-bounded-large-table-pinned — compaction batch queries seek events_work and chunk DELETE statements', async t => {
  const store = await withDatabase('compaction-bounded-pinned');
  t.after(() => store.close());
  await store.init();

  const items = 4, expiredPerItem = 5_000, recentPerItem = 10, batch = 50;
  const delta = (base: string, revision: string) => `jsonb_build_object('stage','build','delta', jsonb_build_object('base', ${base}::bigint, 'revision', ${revision},
    'updatedAt', now(), 'lease', null, 'submission', null, 'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('revision'), ${revision}))))`;
  for (let i = 0; i < items; i++) {
    const id = randomUUID();
    const doc = workFixture({ id, key: `GY-PIN${i}`, stage: 'build' });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days')`, [id, JSON.stringify({ work: doc })]);
    const base = String((await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      VALUES($1,'fixture','github.observed',$2, now() - interval '39 days') RETURNING seq`, [id, JSON.stringify({ work: { ...doc, revision: 2 } })])).rows[0].seq);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT $1, 'fixture', (ARRAY['github.observed','heartbeat','reconciled','session'])[g % 4 + 1], ${delta('$2', 'g + 2')}, now() - interval '38 days' + g * interval '10 ms'
      FROM generate_series(1, $3::int) g`, [id, base, expiredPerItem]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT $1, 'fixture', 'heartbeat', ${delta('$2', '$3::int + g + 2')}, now() - interval '1 day' + g * interval '1 second'
      FROM generate_series(1, $4::int) g`, [id, base, expiredPerItem, recentPerItem]);
  }
  await store.pool.query('ANALYZE events');

  const captured: { sql: string; values: unknown[] }[] = [];
  const deleteChunkSizes: number[] = [];
  store.pool.on('acquire', (client: any) => {
    if (client.pinnedCapture) return;
    client.pinnedCapture = true;
    const query = client.query.bind(client);
    client.query = (...args: any[]) => {
      const sql = typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? '');
      const values = Array.isArray(args[1]) ? args[1] : (args[0]?.values ?? []);
      if (/^WITH items AS MATERIALIZED/.test(sql.trim()) && !captured.some(c => c.sql === sql)) {
        captured.push({ sql, values });
      }
      if (/^DELETE FROM events WHERE seq = ANY\(\$1::bigint\[\]\)/.test(sql.trim()) && Array.isArray(values[0])) {
        deleteChunkSizes.push(values[0].length);
      }
      return query(...args);
    };
  });

  await compactLedger(store.pool, { batch, batches: 1, pauseMs: 0 });
  assert.equal(captured.length, 2, 'compactLedger executed both batchLooseSql and batchWholeSql');

  for (const { sql, values } of captured) {
    const plan = await explainAnalyzeBuffers(store.pool, sql, values);
    assert.ok(
      plan.indexes.includes('events_work') && plan.indexes.includes('events_work_delivery'),
      `expected compaction batch query to use events_work and events_work_delivery, got ${plan.summary}`,
    );
    assert.ok(
      plan.rowsScanned('events') < 500,
      `expected events rows scanned to stay bounded by batch (${batch}), got ${plan.summary}`,
    );
  }

  deleteChunkSizes.length = 0;
  const fullBatch = await compactLedger(store.pool, { batches: 1, pauseMs: 0 });
  assert.ok(fullBatch.total >= 1_000, `expected default-batch compaction to remove a large batch, removed ${fullBatch.total}`);
  assert.ok(deleteChunkSizes.length > 1, `expected DELETE FROM events to be chunked across multiple statements, got sizes [${deleteChunkSizes.join(', ')}]`);
  assert.ok(
    Math.max(...deleteChunkSizes) <= 200,
    `expected every DELETE FROM events statement to delete at most 200 rows, got max ${Math.max(...deleteChunkSizes)}`,
  );
});
