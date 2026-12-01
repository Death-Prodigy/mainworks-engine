import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { compactLedger, expireEvents } from '../src/store/compaction.js';
import { workFixture } from './helpers/work-fixture.js';

const statementTimeoutMs = 250;

/**
 * GY-4487: after GY-4424 chunked `deleteEvents` to 200 rows, `DELETE FROM events WHERE seq = ANY($1)
 * RETURNING ... pg_column_size(payload)` still exceeded the 250 ms statement cap on a loaded host
 * (and `expireEvents` still deleted up to 1,000 rows in one statement). Injecting a deterministic
 * 2 ms/row delay on `DELETE FROM events` through a trigger + the `pool.on('acquire')` cap seam
 * reproduces a loaded host without host load or loosened timeouts: a 200-row DELETE takes ~400 ms
 * (> 250 ms cap) and is cancelled on every run, while tightly bounded chunks finish well under 250 ms.
 */
test('unit:compaction-delete-batch-pinned — compaction DELETE statements stay bounded under a 250 ms cap with slow per-row deletes', async t => {
  const store = await withDatabase('compaction-delete-batch-pinned');
  t.after(() => store.close());
  await store.init();

  const id = randomUUID();
  const doc = workFixture({ id, key: 'GY-DEL1', stage: 'build' });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days')`,
    [id, JSON.stringify({ work: doc })],
  );
  const base = String((await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','heartbeat',$2, now() - interval '39 days') RETURNING seq`,
    [id, JSON.stringify({ work: { ...doc, revision: 2 } })],
  )).rows[0].seq);
  const delta = `jsonb_build_object('stage','build','delta', jsonb_build_object('base', $2::bigint, 'revision', g + 2,
    'updatedAt', now(), 'lease', null, 'submission', null, 'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('revision'), g + 2))))`;
  const expiredHeartbeats = 300;
  const expiredRegistry = 300;
  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     SELECT $1, 'fixture', 'heartbeat', ${delta}, now() - interval '38 days' + g * interval '10 ms'
     FROM generate_series(1, $3::int) g`,
    [id, base, expiredHeartbeats],
  );
  // Keep one recent heartbeat; compactLedger removes the 300 expired deltas and promotes the recent row off the old whole base (301 total).
  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     VALUES($1, 'fixture', 'heartbeat', jsonb_build_object('stage','build','delta', jsonb_build_object('base', $2::bigint, 'revision', 999,
       'updatedAt', now(), 'lease', null, 'submission', null, 'ops', jsonb_build_array())), now() - interval '1 hour')`,
    [id, base],
  );
  // Also seed expired unowned registry rows to cover the expireEvents sibling path.
  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     SELECT NULL, 'fixture', 'agent-registry.observed', jsonb_build_object('n', g), now() - interval '10 days' + g * interval '10 ms'
     FROM generate_series(1, $1::int) g`,
    [expiredRegistry],
  );

  // Test seam: inject a deterministic 2 ms/row delay on every DELETE from events,
  // simulating loaded-host buffer/WAL/trigger latency without loading the host.
  await store.pool.query(`
    CREATE FUNCTION slow_compaction_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.002); RETURN OLD; END $$;
    CREATE TRIGGER slow_compaction_delete BEFORE DELETE ON events FOR EACH ROW EXECUTE FUNCTION slow_compaction_delete();
  `);

  let capped = 0;
  const cancelled: string[] = [];
  const deleteChunkSizes: number[] = [];
  store.pool.on('acquire', (client: any) => {
    if (client.deletePinned) return;
    client.deletePinned = true;
    const query = client.query.bind(client);
    client.query = (...args: any[]) => {
      let sql = String(typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '');
      const values = Array.isArray(args[1]) ? args[1] : (args[0]?.values ?? []);
      if (/SET LOCAL statement_timeout/.test(sql)) {
        capped++;
        sql = `SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`;
        args[0] = sql;
      }
      if (/^DELETE FROM events\b/.test(sql.trim()) && Array.isArray(values[0])) {
        deleteChunkSizes.push(values[0].length);
      }
      const result = query(...args);
      result?.catch?.((error: { code?: string }) => {
        if (error.code === '57014') cancelled.push(sql.replace(/\s+/g, ' ').slice(0, 120));
      });
      return result;
    };
  });

  const round = await compactLedger(store.pool, { pauseMs: 0 });
  assert.ok(capped > 0, 'compaction ran under the 250 ms statement cap');
  assert.deepEqual(cancelled, [], `no compaction DELETE statement was cancelled under the 250 ms cap (cancelled: ${cancelled.join('; ')})`);
  assert.equal(round.cursor, 0, 'the compaction round finished');
  assert.equal(round.removed.heartbeat, expiredHeartbeats + 1, 'all expired heartbeats (300 deltas + old whole base) were removed');
  assert.equal(round.removed['agent-registry.observed'], expiredRegistry, 'all expired registry rows were removed');
  assert.ok(deleteChunkSizes.length > 0, 'captured DELETE FROM events chunk sizes');
  assert.ok(
    Math.max(...deleteChunkSizes) <= 25,
    `expected every compaction DELETE statement to remove at most 25 rows, got max ${Math.max(...deleteChunkSizes)}`,
  );

  // Verify surviving recent row is untouched and direct expireEvents also respects the bound.
  const remainingRecent = Number((await store.pool.query(
    `SELECT count(*) FROM events WHERE work_id = $1 AND kind = 'heartbeat' AND created_at > now() - interval '1 day'`,
    [id],
  )).rows[0].count);
  assert.equal(remainingRecent, 1, 'surviving recent heartbeat was preserved');

  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     SELECT NULL, 'fixture', 'agent-registry.observed', jsonb_build_object('n', g), now() - interval '10 days' + g * interval '10 ms'
     FROM generate_series(1, $1::int) g`,
    [expiredRegistry],
  );
  deleteChunkSizes.length = 0;
  const expired = await expireEvents(store.pool, { pauseMs: 0 });
  assert.deepEqual(cancelled, [], `no expireEvents DELETE statement was cancelled under the 250 ms cap (cancelled: ${cancelled.join('; ')})`);
  assert.equal(expired.total, expiredRegistry, 'direct expireEvents removed all expired registry rows');
  assert.ok(deleteChunkSizes.length > 0 && Math.max(...deleteChunkSizes) <= 25, `expected expireEvents DELETE to be bounded to <= 25 rows, got [${deleteChunkSizes.join(', ')}]`);
});
