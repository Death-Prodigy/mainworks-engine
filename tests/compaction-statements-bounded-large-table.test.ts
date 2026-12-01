import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startPostgres } from './helpers/postgres.js';
import { Store, resolvedPayloadSql } from '../src/store.js';
import { compactLedger, compactionLine, lastCompaction } from '../src/store/compaction.js';
import { workFixture } from './helpers/work-fixture.js';

const statementTimeoutMs = 250;

/**
 * GY-4407: production's ledger keeps old routine whole saves that tens of thousands of deltas extend. Deleting
 * one moved every dependent delta onto a promoted row in a few statements whose cost grew with the dependents,
 * not with the batch, so GY-4326's halving reached one row and the run still failed 'canceling statement due
 * to statement timeout'. Here the same shape runs under a 250 ms statement cap: a round must finish, remove
 * the expired rows, cancel no statement, and leave every surviving row resolving as before.
 */
test('integration:compaction-statements-bounded-large-table — a large expired backlog of deltas on old whole saves compacts under a low statement timeout without any statement cancelled', { timeout: 300_000 }, async t => {
  // Dedicated warm cluster (like GY-4312): this test enforces a 250 ms statement_timeout across
  // 160,000 deletes, so sibling test files must not contend on the shared cluster's WAL/buffers.
  const cluster = await startPostgres();
  const store = new Store(cluster.url);
  t.after(async () => { await store.close(); await cluster.stop(); });
  await store.init();

  const items = 4, expiredPerItem = 40_000, recentPerItem = 30;
  const delta = (base: string, revision: string) => `jsonb_build_object('stage','build','delta', jsonb_build_object('base', ${base}::bigint, 'revision', ${revision},
    'updatedAt', now(), 'lease', null, 'submission', null, 'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('revision'), ${revision}))))`;
  const bases: string[] = [];
  for (let i = 0; i < items; i++) {
    const id = randomUUID();
    const doc = workFixture({ id, key: `GY-LT${i}`, stage: 'build' });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days')`, [id, JSON.stringify({ work: doc })]);
    // An old routine whole save (same stage as the create row, so compactable) that every later save extends.
    const base = String((await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      VALUES($1,'fixture','github.observed',$2, now() - interval '39 days') RETURNING seq`, [id, JSON.stringify({ work: { ...doc, revision: 2 } })])).rows[0].seq);
    bases.push(base);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT $1, 'fixture', (ARRAY['github.observed','heartbeat','reconciled','session'])[g % 4 + 1], ${delta('$2', 'g + 2')}, now() - interval '38 days' + g * interval '10 ms'
      FROM generate_series(1, $3::int) g`, [id, base, expiredPerItem]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT $1, 'fixture', 'heartbeat', ${delta('$2', '$3::int + g + 2')}, now() - interval '1 day' + g * interval '1 second'
      FROM generate_series(1, $4::int) g`, [id, base, expiredPerItem, recentPerItem]);
  }
  await store.pool.query('ANALYZE events');
  const resolvedRecent = `SELECT seq, ${resolvedPayloadSql()}->'work' AS work FROM events WHERE work_id IS NOT NULL AND created_at > now() - interval '7 days' ORDER BY seq`;
  const recentBefore = (await store.pool.query(resolvedRecent)).rows;

  // Every compaction transaction runs under the low cap; record each statement it cancelled.
  let capped = 0;
  const cancelled: string[] = [];
  store.pool.on('acquire', (client: any) => {
    if (client.capped) return;
    client.capped = true;
    const query = client.query.bind(client);
    client.query = (...args: any[]) => {
      let sql = String(typeof args[0] === 'string' ? args[0] : args[0]?.text);
      if (/SET LOCAL statement_timeout/.test(sql)) { capped++; sql = `SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`; args[0] = sql; }
      const result = query(...args);
      result?.catch?.((error: { code?: string }) => { if (error.code === '57014') cancelled.push(sql.replace(/\s+/g, ' ').slice(0, 120)); });
      return result;
    };
  });

  const expired = async () => Number((await store.pool.query(`SELECT count(*) FROM events WHERE work_id IS NOT NULL AND created_at < now() - interval '14 days' AND kind <> 'create'`)).rows[0].count);
  const before = await expired();
  const round = await compactLedger(store.pool, { pauseMs: 0 });
  assert.ok(capped > 0, 'compaction ran under the low statement cap');
  assert.deepEqual(cancelled, [], 'no compaction statement was cancelled');
  assert.equal(round.cursor, 0, 'the round finished');
  const after = await expired();
  assert.ok(round.total > 0 && after < before, `the round removed expired rows (${before} -> ${after}, removed ${round.total})`);
  assert.equal(after, items * 2, 'only the whole saves the recent rows still extend, and each item\'s latest github.observed (GY-4471), remain expired');

  // The next round moves the recent rows off those whole saves and removes them too, again within the cap.
  const next = await compactLedger(store.pool, { pauseMs: 0 });
  assert.deepEqual(cancelled, [], 'no statement was cancelled in the next round either');
  assert.equal(next.cursor, 0);
  assert.equal(await expired(), items, 'every expired row but each item\'s latest github.observed is gone');
  assert.equal(Number((await store.pool.query('SELECT count(*) FROM events WHERE seq = ANY($1::bigint[])', [bases])).rows[0].count), 0);
  assert.deepEqual((await store.pool.query(resolvedRecent)).rows, recentBefore, 'every surviving row resolves to the document it held before');

  const line = compactionLine(lastCompaction());
  assert.match(line, /^Compaction ran \d+ min ago: removed [1-9]\d* rows/);
  assert.doesNotMatch(line, /failed/);
});
