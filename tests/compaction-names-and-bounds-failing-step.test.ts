import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startPostgres } from './helpers/postgres.js';
import { Store, resolvedPayloadSql } from '../src/store.js';
import { compactLedger, compactionLine, lastCompaction } from '../src/store/compaction.js';
import { workFixture } from './helpers/work-fixture.js';

const statementTimeoutMs = 250;

/**
 * GY-4415: at 19:15:27Z on 2026-11-30, after GY-4407 deployed, compaction still failed with
 * 'canceling statement due to statement timeout' on `moveBasesForward`'s `dependents` SELECT
 * while compacting `session` rows whose work documents are ~280 KB. GY-4407's test only had
 * tiny ~1 KB documents with 1-op deltas and either >500 dependents (skipped) or 30 dependents,
 * so it never hit the unchunked `moveBasesForward` dependents query calling `graphyard_event_work`
 * across many large documents or hundreds of dependents on a single whole save.
 *
 * This test seeds that exact live shape under a 250 ms statement cap and requires the round to
 * finish with no cancelled statements and identical resolved documents, then forces a real Postgres
 * statement timeout and requires the status line to name the step, event kind, and batch size.
 */
test('integration:compaction-names-and-bounds-failing-step — bounds moveBasesForward on large session saves and names step, kind, and batch size on forced cancellation', { timeout: 300_000 }, async t => {
  // Dedicated warm cluster (like GY-4312): enforces a 250 ms statement_timeout, so sibling
  // test files must not stall 1-row cursor writes on the shared cluster's WAL/buffers.
  const cluster = await startPostgres();
  const store = new Store(cluster.url);
  t.after(async () => { await store.close(); await cluster.stop(); });
  await store.init();

  // ~180 KB work document (matching live ~200-280 KB session rows) so graphyard_event_work's
  // per-dependent base detoast + PL/pgSQL jsonb_set loop reproduces the live timeout shape.
  const padding = 'x'.repeat(2_000);
  const bigCriteria = Array.from({ length: 80 }, (_, idx) => ({
    id: `AC-${idx + 1}`,
    text: `${padding}-${idx}`,
    proofs: [`integration:p-${idx}`],
  }));

  const deltaWithOps = (base: string, revision: string) => `jsonb_build_object(
    'stage', 'build',
    'delta', jsonb_build_object(
      'base', ${base}::bigint,
      'revision', ${revision},
      'updatedAt', now(),
      'lease', null,
      'submission', null,
      'ops', jsonb_build_array(
        jsonb_build_array(jsonb_build_array('revision'), ${revision}),
        jsonb_build_array(jsonb_build_array('title'), 'rev-' || (${revision})::text),
        jsonb_build_array(jsonb_build_array('description'), 'desc-' || (${revision})::text),
        jsonb_build_array(jsonb_build_array('priority'), (${revision}) % 5),
        jsonb_build_array(jsonb_build_array('criteria', 0, 'text'), 'updated-' || (${revision})::text)
      )
    )
  )`;

  // 8 items with 250 surviving deltas (< GY-4407's 500 maxDependents, > new 100 cap) on an expired whole `session` save,
  // plus 4 items with 80 surviving deltas (near the 100 cap) that must be promoted/rebased and have their old base deleted.
  const heavyItems = 8, heavyDeltas = 250;
  const lightItems = 4, lightDeltas = 80;
  const lightBases: string[] = [];

  for (let i = 0; i < heavyItems + lightItems; i++) {
    const id = randomUUID();
    const isLight = i >= heavyItems;
    const doc = workFixture({ id, key: `GY-NB${i}`, stage: 'build', criteria: bigCriteria as any });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days')`,
      [id, JSON.stringify({ work: doc })],
    );
    const base = String((await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','session',$2, now() - interval '39 days') RETURNING seq`,
      [id, JSON.stringify({ work: { ...doc, revision: 2 } })],
    )).rows[0].seq);
    if (isLight) lightBases.push(base);
    const count = isLight ? lightDeltas : heavyDeltas;
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at)
       SELECT $1, 'fixture', 'session', ${deltaWithOps('$2', 'g + 2')}, now() - interval '1 day' + g * interval '1 second'
       FROM generate_series(1, $3::int) g`,
      [id, base, count],
    );
  }
  await store.pool.query('ANALYZE events');

  const resolvedSql = `SELECT seq, ${resolvedPayloadSql()}->'work'->>'revision' AS rev, ${resolvedPayloadSql()}->'work'->>'title' AS title
    FROM events WHERE work_id IS NOT NULL AND created_at > now() - interval '7 days' ORDER BY seq`;
  const recentBefore = (await store.pool.query(resolvedSql)).rows;

  let activeCapMs = statementTimeoutMs;
  let capped = 0;
  const cancelled: string[] = [];
  store.pool.on('acquire', (client: any) => {
    if (client.capped) return;
    client.capped = true;
    const query = client.query.bind(client);
    client.query = (...args: any[]) => {
      let sql = String(typeof args[0] === 'string' ? args[0] : args[0]?.text);
      if (/SET LOCAL statement_timeout/.test(sql)) {
        capped++;
        sql = `SET LOCAL statement_timeout = '${activeCapMs}ms'`;
        args[0] = sql;
      }
      const result = query(...args);
      result?.catch?.((error: { code?: string }) => {
        if (error.code === '57014') cancelled.push(sql.replace(/\s+/g, ' ').slice(0, 120));
      });
      return result;
    };
  });

  const round = await compactLedger(store.pool, { pauseMs: 0 });
  assert.ok(capped > 0, 'compaction ran under the low statement cap');
  assert.deepEqual(cancelled, [], `no compaction statement was cancelled (cancelled: ${cancelled.join('; ')})`);
  assert.equal(round.cursor, 0, 'the compaction round finished');
  assert.equal(
    Number((await store.pool.query('SELECT count(*) FROM events WHERE seq = ANY($1::bigint[])', [lightBases])).rows[0].count),
    0,
    'expired whole session saves with bounded dependents were removed',
  );
  assert.deepEqual((await store.pool.query(resolvedSql)).rows, recentBefore, 'every surviving delta resolves to the same document');
  const okLine = compactionLine(lastCompaction());
  assert.match(okLine, /^Compaction ran \d+ min ago: removed [1-9]\d* rows/);
  assert.doesNotMatch(okLine, /failed/);

  // Part 2: force a real Postgres statement cancellation (57014) on an expired `session` row and verify
  // the failure status line names the step, event kind, and batch size.
  const failId = randomUUID();
  const failDoc = workFixture({ id: failId, key: 'GY-FAIL1', stage: 'build' });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [failId, JSON.stringify(failDoc)]);
  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days')`,
    [failId, JSON.stringify({ work: failDoc })],
  );
  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','session',$2, now() - interval '39 days')`,
    [failId, JSON.stringify({ stage: 'build', delta: { base: 1, revision: 2, updatedAt: new Date().toISOString(), lease: null, submission: null, ops: [] } })],
  );
  await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload) VALUES($1,'fixture','session',$2)`,
    [failId, JSON.stringify({ work: { ...failDoc, revision: 3 } })],
  );

  await store.pool.query(`
    CREATE FUNCTION force_compaction_timeout() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.08); RETURN OLD; END $$;
    CREATE TRIGGER force_compaction_timeout BEFORE DELETE ON events FOR EACH ROW EXECUTE FUNCTION force_compaction_timeout();
  `);
  activeCapMs = 20;

  await assert.rejects(
    () => compactLedger(store.pool, { batch: 1, pauseMs: 0 }),
    /canceling statement due to statement timeout/,
  );

  const failedLine = compactionLine(null);
  assert.match(failedLine, /^Compaction failed \d+ min ago:/);
  assert.match(failedLine, /deleteLoose/, `status line names the failing step (got: ${failedLine})`);
  assert.match(failedLine, /\bsession\b/, `status line names the failing event kind (got: ${failedLine})`);
  assert.match(failedLine, /\bbatch 1\b/, `status line names the failing batch size (got: ${failedLine})`);
  assert.match(failedLine, /canceling statement due to statement timeout/);
});
