import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { compactLedger, ledgerCompactedKind } from '../src/store/compaction.js';

/**
 * GY-4471: observation records nobody reads filled the database. Compaction expires
 * agent-registry.selected past 14 days (reviewDiversity reads a fortnight) and github.observed past
 * 7 days, keeping each item's latest github.observed, and never touches history kinds.
 */
test('integration:observation-events-expire — compaction removes only old agent-registry.selected and github.observed rows, keeping each item\'s latest github.observed and every history row', async t => {
  const store = await withDatabase('observation-events-expire');
  t.after(() => store.close());
  await store.init();

  const now = new Date().toISOString();
  const item = async (key: string) => {
    const id = randomUUID();
    const doc = { id, key, title: key, type: 'feature', priority: 2, stage: 'build', ready: true, revision: 1, createdAt: now, updatedAt: now, epoch: 1, lease: null,
      submission: null, workspaces: [], dependencies: [], evidence: [], criteria: [], actionQueue: { actions: [] }, gates: [] };
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    const base = (await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days') RETURNING seq`,
      [id, JSON.stringify({ work: doc })])).rows[0].seq as string;
    return { id, base };
  };
  // Delta saves as the store writes them, `count` of them, `daysAgo` old, one millisecond apart.
  const deltas = (work: { id: string; base: string }, kind: string, count: number, daysAgo: number, revision: number) => store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     SELECT $1, 'fixture', $2,
       jsonb_build_object('stage', 'build', 'delta', jsonb_build_object('base', $3::bigint, 'revision', $4::int + g, 'updatedAt', $5::text, 'lease', null, 'submission', null, 'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('revision'), $4::int + g)))),
       now() - ($6::text || ' days')::interval + g * interval '1 millisecond'
     FROM generate_series(1, $7::int) g`,
    [work.id, kind, work.base, revision, now, String(daysAgo), count]);
  // Registry selections as the registry appends them: no item, the chosen session in the change.
  const selections = (count: number, daysAgo: number) => store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     SELECT NULL, 'coordinator', 'agent-registry.selected',
       jsonb_build_object('change', jsonb_build_object('session', jsonb_build_object('id', g::text, 'role', 'worker', 'work', 'GY-' || g, 'account', 'claude-a', 'runtime', 'claude')), 'fields', jsonb_build_array('sessions'), 'revision', g),
       now() - ($1::text || ' days')::interval + g * interval '1 millisecond'
     FROM generate_series(1, $2::int) g`, [String(daysAgo), count]);
  const history = (work: { id: string }, kind: string, count: number, daysAgo: number) => store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     SELECT $1, 'fixture', $2, jsonb_build_object('n', g), now() - ($3::text || ' days')::interval + g * interval '1 millisecond' FROM generate_series(1, $4::int) g`,
    [work.id, kind, String(daysAgo), count]);

  // A: old observations, then recent ones. B: only old observations, then old history after them, so its latest observation is old.
  const a = await item('GY-A'), b = await item('GY-B');
  await deltas(a, 'github.observed', 3_000, 10, 10);
  await deltas(a, 'github.observed', 500, 1, 10_000);
  await deltas(b, 'github.observed', 2_000, 9, 20_000);
  const latestB = (await store.pool.query(`SELECT max(seq) AS seq FROM events WHERE work_id=$1 AND kind='github.observed'`, [b.id])).rows[0].seq as string;
  for (const kind of ['claim', 'rework', 'evidence', 'stage', 'review.verdict.recorded']) { await history(a, kind, 200, 30); await history(b, kind, 200, 8); }
  await deltas(b, 'heartbeat', 10, 1, 30_000);
  // Registry: selections past and inside the fortnight, and other registry history that stays.
  await selections(4_000, 15);
  await selections(1_000, 13);
  await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at) SELECT NULL, 'coordinator', 'agent-registry.refused', '{}'::jsonb, now() - interval '30 days' FROM generate_series(1, 300)`);
  await store.pool.query('ANALYZE events');

  const counts = async () => Object.fromEntries((await store.pool.query(
    `SELECT kind || ':' || COALESCE(work_id::text, '-') || ':' || CASE WHEN created_at < now() - interval '14 days' THEN 'past14' WHEN created_at < now() - interval '7 days' THEN 'past7' ELSE 'recent' END AS k, count(*)::int AS n
     FROM events WHERE kind <> $1 GROUP BY 1`, [ledgerCompactedKind])).rows.map(row => [row.k, row.n]));
  const before = await counts();

  let removed = 0;
  for (let pass = 0; pass < 5; pass++) { const run = await compactLedger(store.pool, { pauseMs: 0 }); removed += run.total; if (!run.total) break; }
  const after = await counts();

  assert.equal(after[`github.observed:${a.id}:past7`], undefined, 'every old observation of an item observed since is gone');
  assert.equal(after[`github.observed:${a.id}:recent`], 500, 'recent observations stay');
  assert.equal(after[`github.observed:${b.id}:past7`], 1, 'an item keeps its latest observation, however old');
  assert.equal((await store.pool.query(`SELECT seq FROM events WHERE work_id=$1 AND kind='github.observed'`, [b.id])).rows[0].seq, latestB);
  assert.equal(after['agent-registry.selected:-:past14'], undefined, 'selections past the fortnight are gone');
  assert.equal(after['agent-registry.selected:-:past7'], 1_000, 'selections inside the fortnight stay for reviewDiversity');
  for (const [key, n] of Object.entries(before)) {
    if (key.startsWith('github.observed:') || key.startsWith('agent-registry.selected:')) continue;
    assert.equal(after[key], n, `${key} is untouched`);
  }
  assert.equal(removed, 3_000 + 1_999 + 4_000);

  const audited: Record<string, number> = {};
  for (const row of (await store.pool.query('SELECT payload FROM events WHERE kind=$1', [ledgerCompactedKind])).rows)
    for (const [kind, n] of Object.entries(row.payload.details.removed as Record<string, number>)) audited[kind] = (audited[kind] ?? 0) + n;
  assert.deepEqual(audited, { 'github.observed': 4_999, 'agent-registry.selected': 4_000 }, 'every removal is audited');
});
