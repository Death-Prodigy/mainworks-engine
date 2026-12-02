import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { assertCompactionPlan } from './helpers/compaction-plan.js';
import { compactLedger } from '../src/store/compaction.js';
import { workFixture } from './helpers/work-fixture.js';

/**
 * GY-4584: tests/compaction-statements-plan-bounded.test.ts flaked when PostgreSQL planned
 * `batchLookupSql` / `batchLookupNextSql` (`WHERE kind = $1 AND created_at ... ORDER BY created_at LIMIT $n`)
 * as `Index Scan using events_created` with `Filter: (kind = ...)` instead of seeking `events_kind_created`.
 * Because `kind = $1` places `kind` in a constant equivalence class, Postgres treats `events_created(created_at)`
 * as already ordered for `ORDER BY created_at`, and when `created_at` has high heap correlation (as in every
 * append-only ledger) while `kind` is interleaved, `events_created` wins and filters out rows of every other kind.
 */
test('unit:compaction-statements-plan-bounded-pinned — compaction batch lookups seek events_kind_created instead of scanning events_created and filtering kind', async t => {
  const store = await withDatabase('compaction-lookup-plan-pinned');
  t.after(() => store.close());
  await store.init();

  const id = randomUUID();
  const doc = workFixture({ id, key: 'GY-LP1', stage: 'build' });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
  const base = String((await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days') RETURNING seq`,
    [id, JSON.stringify({ work: doc })],
  )).rows[0].seq);

  // Append-only chronological ledger with interleaved kinds: created_at correlation ~1.0, kind correlation ~0.25.
  const delta = `jsonb_build_object('stage','build','delta', jsonb_build_object('base', $2::bigint, 'revision', g + 1,
    'updatedAt', now(), 'lease', null, 'submission', null, 'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('revision'), g + 1))))`;
  await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
    SELECT $1, 'fixture', (ARRAY['github.observed','heartbeat','reconciled','session'])[g % 4 + 1], ${delta}, now() - interval '38 days' + g * interval '10 ms'
    FROM generate_series(1, 20000) g`, [id, base]);
  await store.pool.query('ANALYZE events');

  const batch = 500;
  const lookups: { sql: string; indexName: string | undefined }[] = [];
  store.pool.on('acquire', (client: any) => {
    if (client.lookupChecked) return;
    client.lookupChecked = true;
    const query = client.query.bind(client);
    client.query = async (...args: any[]) => {
      const sql = String(typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '');
      if (/^SELECT seq, work_id, created_at::text AS created_at_text FROM events\b/.test(sql.trim())) {
        await query('SAVEPOINT lookup_plan');
        const explained = await query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, args[1]);
        await query('ROLLBACK TO SAVEPOINT lookup_plan');
        await query('RELEASE SAVEPOINT lookup_plan');
        const plan = explained.rows[0]['QUERY PLAN'][0].Plan;
        assertCompactionPlan(plan, batch);
        const scan = plan.Plans?.[0] ?? plan;
        lookups.push({ sql, indexName: scan['Index Name'] });
      }
      return query(...args);
    };
  });

  // Two batches on github.observed exercise both batchLookupSql (initial) and batchLookupNextSql (resumed).
  const res = await compactLedger(store.pool, { batch, batches: 2, pauseMs: 0 });
  assert.equal(res.total, batch * 2, 'compaction deleted two full batches of expired github.observed rows');
  assert.equal(lookups.length, 2, 'checked both initial batchLookupSql and resumed batchLookupNextSql');
  for (const lookup of lookups) {
    assert.equal(lookup.indexName, 'events_kind_created', `expected events_kind_created, got ${lookup.indexName}`);
  }
});
