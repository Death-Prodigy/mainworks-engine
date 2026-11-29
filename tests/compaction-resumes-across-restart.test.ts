import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withDatabase } from './helpers/postgres.js';
import { resolvedPayloadSql } from '../src/store.js';
import { compactLedger, compactionLine, lastCompaction, ledgerCompactedKind } from '../src/store/compaction.js';
import type { Work } from '../src/model.js';

const statementBoundMs = 5_000;

/**
 * GY-4284: ledger compaction commits bounded batches, persists progress across restarts,
 * updates lastCompaction after every batch round, and keeps every SQL statement under 5 s.
 */
test('integration:compaction-resumes-across-restart — a pass interrupted after its first batch records progress and status, and the next pass resumes without redoing the first batch with every statement under 5 s', async t => {
  const store = await withDatabase('compaction-resumes-across-restart');
  t.after(() => store.close());
  await store.init();

  const batch = 100;
  const now = new Date().toISOString();
  const pad = 'x'.repeat(24_000);
  const itemIds: string[] = [];

  // Seed 4 items with:
  // - create row (30d ago)
  // - 15 kept expired github.observed rows per item (60 total, 20d ago) whose stage differs from
  //   the previous whole save so compaction must keep them; they sit at the head of batch 1.
  // - 60 deletable expired github.observed whole saves + 20 expired deltas per item (320 total,
  //   15d ago), including pre-GY-3765-style stageless whole saves (stage IS NULL) with large payloads.
  // - 40 deletable expired heartbeat deltas per item (160 total, 12d ago).
  // - 3 recent surviving deltas per item (1d ago) referencing the last expired github.observed whole
  //   save so moveBasesForward must promote/rebase them.
  const keptSeqs = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const id = randomUUID();
    itemIds.push(id);
    const doc = {
      id, key: `GY-RR${i}`, title: `Resume ${i}`, type: 'feature', priority: 2, stage: 'build',
      ready: true, revision: 1, createdAt: now, updatedAt: now, epoch: 1, lease: null,
      submission: null, workspaces: [], dependencies: [], evidence: [],
      criteria: [{ id: 'AC-1', text: pad, proofs: ['integration:compaction-resumes-across-restart'] }],
      actionQueue: { actions: [] }, gates: [], observation: { pass: 0 },
    };
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '30 days')`,
      [id, JSON.stringify({ work: doc })],
    );

    // 14 alternating-stage github.observed whole saves per item (56 total) -> every one changes stage
    // from its previous whole save (ending on 'build'), so compaction MUST keep them.
    for (let k = 0; k < 14; k++) {
      const stage = k % 2 === 0 ? 'review' : 'build';
      const seq = String((await store.pool.query(
        `INSERT INTO events(work_id, actor, kind, payload, created_at)
         VALUES($1, 'fixture', 'github.observed', $2, now() - interval '20 days' + ($3::int) * interval '1 second')
         RETURNING seq`,
        [id, JSON.stringify({ work: { ...doc, stage, revision: 10 + k } }), k * 10 + i],
      )).rows[0].seq);
      keptSeqs.add(seq);
    }

    // 60 deletable expired github.observed whole saves (same stage 'build' as last kept row).
    const wholeSeqs = (await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at)
       SELECT $1, 'fixture', 'github.observed',
         jsonb_build_object('work', jsonb_set($2::jsonb, '{revision}', to_jsonb(100 + g))),
         now() - interval '15 days' + (g * 10 + $3::int) * interval '1 second'
       FROM generate_series(1, 60) g RETURNING seq`,
      [id, JSON.stringify(doc), i],
    )).rows.map(r => Number(r.seq));

    // Simulate pre-GY-3765 whole rows that have stage IS NULL despite carrying a 24 KB payload.
    await store.pool.query("BEGIN");
    await store.pool.query("SET LOCAL session_replication_role = 'replica'");
    await store.pool.query('UPDATE events SET stage = NULL WHERE seq = ANY($1::bigint[])', [wholeSeqs.slice(0, 30)]);
    await store.pool.query("COMMIT");

    const lastWhole = wholeSeqs[wholeSeqs.length - 1];

    // 20 deletable expired github.observed deltas referencing wholeSeqs[10].
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at)
       SELECT $1, 'fixture', 'github.observed',
         jsonb_build_object('stage', 'build', 'delta', jsonb_build_object(
           'base', $2::bigint, 'revision', 200 + g, 'updatedAt', $3::text,
           'lease', null, 'submission', null,
           'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('revision'), 200 + g))
         )),
         now() - interval '14 days' + (g * 10 + $4::int) * interval '1 second'
       FROM generate_series(1, 20) g`,
      [id, wholeSeqs[10], now, i],
    );

    // 40 deletable expired heartbeat deltas (a second compactable kind).
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at)
       SELECT $1, 'fixture', 'heartbeat',
         jsonb_build_object('stage', 'build', 'delta', jsonb_build_object(
           'base', $2::bigint, 'revision', 300 + g, 'updatedAt', $3::text,
           'lease', null, 'submission', null,
           'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('revision'), 300 + g))
         )),
         now() - interval '12 days' + (g * 10 + $4::int) * interval '1 second'
       FROM generate_series(1, 40) g`,
      [id, wholeSeqs[10], now, i],
    );

    // 3 recent surviving deltas referencing lastWhole (must survive and resolve identically).
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at)
       SELECT $1, 'fixture', 'github.observed',
         jsonb_build_object('stage', 'build', 'delta', jsonb_build_object(
           'base', $2::bigint, 'revision', 400 + g, 'updatedAt', $3::text,
           'lease', null, 'submission', null,
           'ops', jsonb_build_array(
             jsonb_build_array(jsonb_build_array('revision'), 400 + g),
             jsonb_build_array(jsonb_build_array('observation'), jsonb_build_object('pass', g))
           )
         )),
         now() - interval '1 day' + g * interval '1 second'
       FROM generate_series(1, 3) g`,
      [id, lastWhole, now],
    );

    await store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [id, JSON.stringify({ ...doc, revision: 403, observation: { pass: 3 } })]);
  }
  await store.pool.query('ANALYZE events');

  const recentBefore = new Map<string, Work>(
    (await store.pool.query(
      `SELECT seq, ${resolvedPayloadSql()} AS payload FROM events WHERE work_id IS NOT NULL AND created_at >= now() - interval '7 days' ORDER BY seq`,
    )).rows.map(r => [String(r.seq), r.payload.work as Work]),
  );
  assert.equal(recentBefore.size, itemIds.length * 3, '12 recent surviving rows exist before compaction');

  const statements: { pass: number; ms: number; sql: string }[] = [];
  const inspectedByPass: { [pass: number]: string[] } = { 1: [], 2: [] };
  let commitsInPass1 = 0;

  const wrapPool = (pass: number, stopAfterFirstBatch: boolean) => ({
    connect: async () => {
      if (stopAfterFirstBatch && commitsInPass1 >= 1) {
        throw new Error('simulated server restart after first batch');
      }
      const client = await store.pool.connect();
      const rawQuery = client.query.bind(client) as (...args: any[]) => Promise<pg.QueryResult>;
      let deletedInTx = false;
      return Object.assign(Object.create(client), {
        query: async (...args: any[]) => {
          const started = performance.now();
          const result = await rawQuery(...args);
          const ms = performance.now() - started;
          const sql = String(args[0]);
          statements.push({ pass, ms, sql: sql.replace(/\s+/g, ' ').trim().slice(0, 100) });
          if (sql.includes('created_at::text AS created_at_text FROM events')) {
            for (const row of result.rows) inspectedByPass[pass].push(String(row.seq));
          }
          if (sql.startsWith('DELETE FROM events') && (result.rowCount ?? 0) > 0) deletedInTx = true;
          if (sql === 'COMMIT' && deletedInTx && pass === 1) commitsInPass1++;
          return result;
        },
        release: (err?: unknown) => client.release(err as any),
      });
    },
  }) as unknown as pg.Pool;

  // Pass 1: run compaction and stop abruptly right after its first batch commits (simulating a deploy restart).
  await assert.rejects(
    () => compactLedger(wrapPool(1, true), { batch, pauseMs: 0 }),
    /simulated server restart after first batch/,
    'pass 1 stops after committing its first batch',
  );
  assert.equal(commitsInPass1, 1, 'exactly one deleting batch committed before restart');
  assert.equal(inspectedByPass[1].length, batch, 'pass 1 inspected one full batch of candidates');

  // Even though pass 1 was interrupted mid-pass, lastCompaction / compactionLine already reports the
  // completed batch round and the rows removed — never "has not run".
  const afterPass1 = lastCompaction();
  assert.ok(afterPass1, 'lastCompaction is recorded immediately after the first batch commits');
  assert.ok(afterPass1.rows > 0, `lastCompaction records rows removed in batch 1 (got ${afterPass1.rows})`);
  const lineAfterPass1 = compactionLine(afterPass1);
  assert.doesNotMatch(lineAfterPass1, /has not run/i, 'lead status never says compaction has not run after a batch commits');
  assert.match(lineAfterPass1, /Compaction ran \d+ min ago: removed \d+ rows/, `lead status names the completed round: ${lineAfterPass1}`);

  // Pass 2: a fresh pass (after restart) continues from persisted progress and finishes without
  // re-inspecting any candidate row from batch 1 (including the 60 kept rows).
  const pass2 = await compactLedger(wrapPool(2, false), { batch, pauseMs: 0 });
  assert.equal(pass2.cursor, 0, 'pass 2 finishes the remaining backlog');

  const firstBatchSet = new Set(inspectedByPass[1]);
  const reRead = inspectedByPass[2].filter(seq => firstBatchSet.has(seq));
  assert.deepEqual(
    reRead,
    [],
    `pass 2 must resume after batch 1 without redoing it (re-read ${reRead.length} seqs from batch 1, including kept rows)`,
  );

  // Every statement in both passes stayed strictly under the 5 s bound.
  const slowest = statements.reduce((max, s) => s.ms > max.ms ? s : max);
  assert.ok(
    slowest.ms < statementBoundMs,
    `every compaction statement must finish under ${statementBoundMs} ms (slowest ${Math.round(slowest.ms)} ms: ${slowest.sql})`,
  );

  // All deletable expired rows (320 github.observed + 160 heartbeat = 480) are gone;
  // all 60 kept expired rows, 4 create rows, and 12 recent rows survived and resolve identically.
  const remainingExpired = (await store.pool.query(
    `SELECT seq, kind FROM events WHERE work_id IS NOT NULL AND kind IN ('github.observed', 'heartbeat') AND created_at < now() - interval '7 days'`,
  )).rows as { seq: string; kind: string }[];
  assert.equal(remainingExpired.length, keptSeqs.size, 'only the kept expired rows remain');
  for (const row of remainingExpired) {
    assert.ok(keptSeqs.has(String(row.seq)), `remaining expired row ${row.seq} (${row.kind}) is one of the kept stage-change rows`);
  }

  const recentAfter = (await store.pool.query(
    `SELECT seq, ${resolvedPayloadSql()} AS resolved FROM events WHERE work_id IS NOT NULL AND created_at >= now() - interval '7 days' ORDER BY seq`,
  )).rows as { seq: string; resolved: { work: Work } }[];
  assert.equal(recentAfter.length, recentBefore.size, 'all recent rows survived');
  for (const row of recentAfter) {
    assert.deepEqual(row.resolved.work, recentBefore.get(String(row.seq)), `surviving row ${row.seq} resolves identically`);
  }

  // Audit rows total the 480 deleted rows.
  const audited = (await store.pool.query('SELECT payload FROM events WHERE kind = $1', [ledgerCompactedKind])).rows
    .reduce((sum, r) => sum + Number(r.payload.details.total), 0);
  assert.equal(audited, 480, 'all 480 deleted rows were audited across the two passes');

  // Lead status after pass 2 still names the completed run and rows removed.
  const afterPass2 = lastCompaction();
  assert.ok(afterPass2 && afterPass2.rows > 0, 'lastCompaction reflects pass 2');
  assert.doesNotMatch(compactionLine(afterPass2), /has not run/i);
});
