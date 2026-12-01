import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { resolvedPayloadSql } from '../src/store.js';
import { compactLedger, compactionLine, lastCompaction, ledgerCompactedKind } from '../src/store/compaction.js';
import { databaseSizeLine, readDatabaseCapacity } from '../src/server/plane-health.js';
import { workFixture } from './helpers/work-fixture.js';

/**
 * GY-4485: github.observed rows older than 7 days expire in bounded rounds except each subject's
 * single latest row (one subject = one observed GitHub object / work item), and after a round
 * removing many rows the server runs a bounded, online VACUUM (ANALYZE) on events so dead space
 * is reclaimed and lead status's database line reflects reclaimed space.
 */
test('integration:github-observed-expires-and-space-returns — old github.observed rows expire except each subject latest in bounded rounds, and a large round runs bounded online vacuum on events', { timeout: 120_000 }, async t => {
  const store = await withDatabase('github-observed-expires-and-space-returns');
  t.after(() => store.close());
  await store.init();

  const now = new Date().toISOString();
  const makeSubject = async (key: string) => {
    const id = randomUUID();
    const doc = workFixture({ id, key, stage: 'build' });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    const createSeq = String((await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days') RETURNING seq`,
      [id, JSON.stringify({ work: doc })],
    )).rows[0].seq);
    return { id, key, doc, createSeq };
  };

  // Seed many old github.observed rows across three subjects (realistic ~2 KB payloads so table grows noticeably).
  const seedDeltas = (workId: string, baseSeq: string, count: number, daysAgo: number, revStart: number) =>
    store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at)
       SELECT $1, 'github', 'github.observed',
         jsonb_build_object(
           'stage', 'build',
           'delta', jsonb_build_object(
             'base', $2::bigint,
             'revision', $3::int + g,
             'updatedAt', $4::text,
             'lease', null,
             'submission', null,
             'ops', jsonb_build_array(
               jsonb_build_array(jsonb_build_array('revision'), $3::int + g),
               jsonb_build_array(jsonb_build_array('observation'), jsonb_build_object('pass', g, 'pad', repeat(md5(g::text), 40)))
             )
           )
         ),
         now() - ($5::text || ' days')::interval + g * interval '1 millisecond'
       FROM generate_series(1, $6::int) g`,
      [workId, baseSeq, revStart, now, String(daysAgo), count],
    );

  const s1 = await makeSubject('GY-SUB1');
  const s2 = await makeSubject('GY-SUB2');
  const s3 = await makeSubject('GY-SUB3');

  // Subject 1: 2,500 old github.observed deltas + 15 recent github.observed deltas.
  await seedDeltas(s1.id, s1.createSeq, 2_500, 12, 10);
  await seedDeltas(s1.id, s1.createSeq, 15, 1, 5_000);

  // Subject 2: 2,500 old github.observed deltas only (its single latest old row must survive).
  await seedDeltas(s2.id, s2.createSeq, 2_500, 15, 10);
  const latestS2 = String((await store.pool.query(
    `SELECT max(seq) AS seq FROM events WHERE work_id=$1 AND kind='github.observed'`, [s2.id],
  )).rows[0].seq);

  // Subject 3: an old whole github.observed base + 2,500 old deltas (base must move forward and only latest old row survives).
  const s3Whole = String((await store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'github','github.observed',$2, now() - interval '25 days') RETURNING seq`,
    [s3.id, JSON.stringify({ work: { ...s3.doc, revision: 2 } })],
  )).rows[0].seq);
  await seedDeltas(s3.id, s3Whole, 2_500, 20, 10);
  const latestS3 = String((await store.pool.query(
    `SELECT max(seq) AS seq FROM events WHERE work_id=$1 AND kind='github.observed'`, [s3.id],
  )).rows[0].seq);

  // History rows that compaction must never touch.
  for (const s of [s1, s2, s3]) {
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','claim',$2, now() - interval '30 days')`,
      [s.id, JSON.stringify({ work: s.doc })],
    );
  }
  await store.pool.query('ANALYZE events');

  const resolvedBefore = (await store.pool.query(
    `SELECT seq, ${resolvedPayloadSql()}->'work' AS work FROM events WHERE seq = ANY($1::bigint[]) ORDER BY seq`,
    [[latestS2, latestS3]],
  )).rows;

  // Capture VACUUM statements and their session timeouts on the pool.
  const vacuumSqls: string[] = [];
  const timeoutSqls: string[] = [];
  store.pool.on('acquire', (client: any) => {
    if (client.gy4485Hooked) return;
    client.gy4485Hooked = true;
    const query = client.query.bind(client);
    client.query = (...args: any[]) => {
      const sql = typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? '');
      if (/\bVACUUM\b/i.test(sql)) vacuumSqls.push(sql.trim());
      if (/\bSET\s+statement_timeout\b/i.test(sql)) timeoutSqls.push(sql.trim());
      return query(...args);
    };
  });

  // Run compaction in bounded rounds until settled.
  let rounds = 0;
  let totalRemoved = 0;
  let vacuumedRounds = 0;
  for (; rounds < 5; rounds++) {
    const run = await compactLedger(store.pool, { pauseMs: 0 });
    totalRemoved += run.total;
    if ((run as { vacuumed?: boolean }).vacuumed) vacuumedRounds++;
    if (!run.total) break;
  }

  assert.ok(rounds <= 4, `expected compaction to settle in bounded rounds, took ${rounds}`);
  assert.equal(totalRemoved, 2_500 + 2_499 + 2_500, 'all old github.observed rows except each subject latest (s2, s3) are removed');

  // Verify per-subject remaining github.observed rows.
  const countOld = async (workId: string) => Number((await store.pool.query(
    `SELECT count(*) FROM events WHERE work_id=$1 AND kind='github.observed' AND created_at < now() - interval '7 days'`, [workId],
  )).rows[0].count);
  const countRecent = async (workId: string) => Number((await store.pool.query(
    `SELECT count(*) FROM events WHERE work_id=$1 AND kind='github.observed' AND created_at >= now() - interval '7 days'`, [workId],
  )).rows[0].count);

  assert.equal(await countOld(s1.id), 0, 's1 has recent observations so all old ones expire');
  assert.equal(await countRecent(s1.id), 15, 's1 keeps all recent observations');
  assert.equal(await countOld(s2.id), 1, 's2 keeps only its single latest old observation');
  assert.equal(
    String((await store.pool.query(`SELECT seq FROM events WHERE work_id=$1 AND kind='github.observed'`, [s2.id])).rows[0].seq),
    latestS2,
    's2 kept its latest github.observed by seq',
  );
  assert.equal(await countOld(s3.id), 1, 's3 keeps only its single latest old observation (whole base moved forward)');
  assert.equal(
    String((await store.pool.query(`SELECT seq FROM events WHERE work_id=$1 AND kind='github.observed'`, [s3.id])).rows[0].seq),
    latestS3,
    's3 kept its latest github.observed by seq',
  );

  // Surviving rows still resolve identically, and history rows are untouched.
  const resolvedAfter = (await store.pool.query(
    `SELECT seq, ${resolvedPayloadSql()}->'work' AS work FROM events WHERE seq = ANY($1::bigint[]) ORDER BY seq`,
    [[latestS2, latestS3]],
  )).rows;
  assert.deepEqual(resolvedAfter, resolvedBefore, 'kept latest observations resolve identically after compaction');
  const claimCount = Number((await store.pool.query(`SELECT count(*) FROM events WHERE kind='claim'`)).rows[0].count);
  assert.equal(claimCount, 3, 'history rows are untouched');

  // Audit rows match the exact removal count.
  const audited = (await store.pool.query(`SELECT payload FROM events WHERE kind=$1`, [ledgerCompactedKind])).rows
    .reduce((sum, row) => sum + Number(row.payload.details.removed?.['github.observed'] ?? 0), 0);
  assert.equal(audited, 2_500 + 2_499 + 2_500, 'every removed github.observed row is audited');

  // Verify bounded online vacuum ran after the large round (and NOT VACUUM FULL).
  assert.ok(vacuumedRounds >= 1, `expected online vacuum to run after a large round, ran ${vacuumedRounds} times`);
  assert.ok(
    vacuumSqls.some(sql => /^VACUUM\s*\(\s*ANALYZE\s*\)\s*events\b/i.test(sql)),
    `expected online VACUUM (ANALYZE) events, got: ${JSON.stringify(vacuumSqls)}`,
  );
  assert.ok(
    vacuumSqls.every(sql => !/\bFULL\b/i.test(sql)),
    `online vacuum must not use VACUUM FULL, got: ${JSON.stringify(vacuumSqls)}`,
  );
  assert.ok(
    timeoutSqls.some(sql => /statement_timeout\s*=\s*'[1-9]\d*ms'/i.test(sql)),
    `online vacuum must run within a bounded statement_timeout, got: ${JSON.stringify(timeoutSqls)}`,
  );

  // Confirm Postgres recorded the vacuum on events.
  const stat = (await store.pool.query(
    `SELECT last_vacuum, vacuum_count::int AS vacuum_count FROM pg_stat_user_tables WHERE relname = 'events'`,
  )).rows[0] as { last_vacuum: Date | null; vacuum_count: number };
  assert.ok(stat.last_vacuum !== null && stat.vacuum_count >= 1, `expected Postgres to record vacuum on events, got ${JSON.stringify(stat)}`);

  // A small/empty round does not re-run vacuum.
  const idleCountBefore = vacuumSqls.length;
  const idle = await compactLedger(store.pool, { pauseMs: 0 });
  assert.equal((idle as { vacuumed?: boolean }).vacuumed, false, 'an empty round does not vacuum');
  assert.equal(vacuumSqls.length, idleCountBefore, 'no extra VACUUM statement on an empty round');

  // Lead status's database line reflects the current database size cleanly, and heap space is reusable without growing the events heap.
  const heapBytesAfterVacuum = Number((await store.pool.query(`SELECT pg_relation_size('events') AS bytes`)).rows[0].bytes);
  await seedDeltas(s1.id, s1.createSeq, 500, 1, 20_000);
  const heapBytesAfterReuse = Number((await store.pool.query(`SELECT pg_relation_size('events') AS bytes`)).rows[0].bytes);
  assert.equal(
    heapBytesAfterReuse,
    heapBytesAfterVacuum,
    `reclaimed FSM space should absorb new writes without growing the events heap (${heapBytesAfterVacuum} -> ${heapBytesAfterReuse})`,
  );
  const capacity = await readDatabaseCapacity(store.pool, { GRAPHYARD_DATABASE_MAX_BYTES: String(1e9) });
  const sizeLine = databaseSizeLine(capacity);
  assert.ok(sizeLine && /of 1\.0 GB/.test(sizeLine), `expected lead status database line, got ${sizeLine}`);
  assert.match(compactionLine(lastCompaction()), /^Compaction ran \d+ min ago:/);
});
