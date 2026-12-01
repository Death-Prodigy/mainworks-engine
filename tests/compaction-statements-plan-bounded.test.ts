import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { resolvedPayloadSql } from '../src/store.js';
import { compactLedger, compactionLine, lastCompaction } from '../src/store/compaction.js';
import { workFixture } from './helpers/work-fixture.js';

import { assertCompactionPlan } from './helpers/compaction-plan.js';

const statementTimeoutMs = 250;

/**
 * GY-4407: production's ledger keeps old routine whole saves that tens of thousands of deltas extend. Deleting
 * one moved every dependent delta onto a promoted row in a few statements whose cost grew with the dependents,
 * not with the batch, so GY-4326's halving reached one row and the run still failed 'canceling statement due
 * to statement timeout'. Here the same shape runs under a 250 ms statement cap: a round must finish, remove
 * the expired rows, retry a cancelled statement, and leave every surviving row resolving as before.
 */
test('unit:compaction-statements-plan-bounded — a large expired backlog of deltas on old whole saves compacts under a low statement timeout with bounded index plans and cancellation retry', { timeout: 300_000 }, async t => {
  const store = await withDatabase('compaction-large-plan');
  t.after(() => store.close());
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
  await t.test('refuses a full events scan through the same plan seam', async () => {
    const plan = await store.pool.query('EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM events');
    assert.throws(() => assertCompactionPlan(plan.rows[0]['QUERY PLAN'][0].Plan, 2000), /unbounded events/);
  });
  const resolvedRecent = `SELECT seq, ${resolvedPayloadSql()}->'work' AS work FROM events WHERE work_id IS NOT NULL AND created_at > now() - interval '7 days' ORDER BY seq`;
  const recentBefore = (await store.pool.query(resolvedRecent)).rows;

  // A sequence survives transaction rollback: exactly one DELETE stalls past the unchanged cap.
  await store.pool.query(`CREATE SEQUENCE compaction_stall;
    CREATE FUNCTION stall_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF nextval('compaction_stall') = 1 THEN PERFORM pg_sleep(0.3); END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER compaction_stall AFTER DELETE ON events FOR EACH STATEMENT EXECUTE FUNCTION stall_once()`);
  let capped = 0, checked = 0;
  let checking = true;
  const cancelled: string[] = [];
  const shapes = new Set<string>();
  store.pool.on('acquire', (client: any) => {
    if (client.capped) return;
    client.capped = true;
    const query = client.query.bind(client);
    client.query = async (...args: any[]) => {
      let sql = String(typeof args[0] === 'string' ? args[0] : args[0]?.text);
      if (/SET LOCAL statement_timeout/.test(sql)) { capped++; sql = `SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`; args[0] = sql; }
      try {
        // Execute the actual statement under EXPLAIN, undo its writes, then execute normally
        // to preserve its returned rows. Transaction control, audit INSERT and VACUUM do not scan events.
        if (checking && capped && /^(SELECT|WITH|DELETE|UPDATE)\b/.test(sql.trim()) && /\bevents\b/.test(sql)) {
          await query('SAVEPOINT compaction_plan');
          const explained = await query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, args[1]);
          await query('ROLLBACK TO SAVEPOINT compaction_plan');
          await query('RELEASE SAVEPOINT compaction_plan');
          assertCompactionPlan(explained.rows[0]['QUERY PLAN'][0].Plan, 2000);
          checked++;
          shapes.add(sql);
        }
        return await query(...args);
      } catch (error) {
        if ((error as { code?: string }).code === '57014') cancelled.push(sql);
        throw error;
      }
    };
  });

  const expired = async () => Number((await store.pool.query(`SELECT count(*) FROM events WHERE work_id IS NOT NULL AND created_at < now() - interval '14 days' AND kind <> 'create'`)).rows[0].count);
  const before = await expired();
  const round = await compactLedger(store.pool, { pauseMs: 0 });
  assert.ok(capped > 0, 'compaction ran under the low statement cap');
  assert.ok(cancelled.some(sql => sql.startsWith('DELETE FROM events')), 'a real capped DELETE was cancelled and retried');
  assert.ok(checked > 0, 'the workload checked index plans');
  assert.equal(round.cursor, 0, 'the round finished');
  checking = false;
  const after = await expired();
  assert.ok(round.total > 0 && after < before, `the round removed expired rows (${before} -> ${after}, removed ${round.total})`);
  assert.equal(after, items * 2, 'only the whole saves the recent rows still extend, and each item\'s latest github.observed (GY-4471), remain expired');

  // The next round moves the recent rows off those whole saves and removes them too, again within the cap.
  checking = true;
  const next = await compactLedger(store.pool, { pauseMs: 0 });
  assert.ok([...shapes].some(sql => sql.startsWith('UPDATE events')), 'checked promotion and rebase writes');
  checking = false;
  assert.equal(next.cursor, 0);
  assert.equal(await expired(), items, 'every expired row but each item\'s latest github.observed is gone');
  assert.equal(Number((await store.pool.query('SELECT count(*) FROM events WHERE seq = ANY($1::bigint[])', [bases])).rows[0].count), 0);
  assert.deepEqual((await store.pool.query(resolvedRecent)).rows, recentBefore, 'every surviving row resolves to the document it held before');

  const line = compactionLine(lastCompaction());
  assert.match(line, /^Compaction ran \d+ min ago: removed [1-9]\d* rows/);
  assert.doesNotMatch(line, /failed/);
});
