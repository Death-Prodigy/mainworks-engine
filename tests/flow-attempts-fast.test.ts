import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { gitRepo } from './helpers/git-repo.js';
import pg from 'pg';
import { useTestStore } from './helpers/test-store.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import type { Store } from '../src/store.js';
import { flowAttemptsSql, flowLedgerSql, forgetFlow } from '../src/server/flow.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { queryName } from '../src/store/slow-queries.js';
import { api, apiOk } from './helpers/api.js';

// GY-3764: on the live install the flow's attempts read hit the 60 s statement timeout every minute:
// its "written to within the window" test was a subquery over every event id of the window, too many
// to hash, so it ran again for each item. The attempts and the time each item was last touched now
// live on the work index, and the read takes neither the events nor any whole document.
const adminToken = `operator-${'a'.repeat(32)}`;
const coordinatorToken = `coordinator-${'c'.repeat(32)}`;
const ITEMS = 3500, ACTIVE = 1750, EVENTS = 50_000, ATTEMPTS = 60;
const flowKinds = ['rework', 'merge.intent', 'merge.trial', 'merge.refused', 'merge.serve-revert'];
let store: Store, url: string;
// The fixture's own statements run on a plain client, outside the timed pools, so the server's slowest-query report holds only what the server ran.
let fixture: pg.Client;

after(async () => { await fixture?.end(); });
useTestStore('flow-attempts-fast', { credentials: [{ id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken }, { id: 'master', role: 'coordinator', token: coordinatorToken }], storeOptions: { migrated: true } }, async ctx => {
  ({ store, url } = ctx); ctx.engine.gitRunner = null;
  const { id } = (await api(url, adminToken, 'work', { body: { title: 'Template', why: 'Flow is measured.', simplest: 'Read it.', type: 'feature', criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:fixture'] }] } })).body as { id: string };
  fixture = new pg.Client({ connectionString: (store.pool as unknown as { options: { connectionString: string } }).options.connectionString }); await fixture.connect();
  const template = (await fixture.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document;
  // Half the items worked on this week (open, attempts in the last 6 days); half settled a month ago with no event since. Each carries 60 attempts and a padded timeline (~12 KB, well over Postgres's 2 KB TOAST threshold and above the live ledger's ~5 KB average).
  const attempts = (fromDays: string) => `(SELECT jsonb_agg(jsonb_build_object('epoch', a, 'owner', 'worker', 'claimedAt', to_char((now() - interval '${fromDays}' + make_interval(mins => a * 60)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'endedAt', CASE WHEN a < ${ATTEMPTS} THEN to_char((now() - interval '${fromDays}' + make_interval(mins => a * 60 + 30)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
      'end', CASE WHEN a < ${ATTEMPTS} THEN (ARRAY['submitted','released','expired'])[1 + a % 3] END) ORDER BY a) FROM generate_series(1, ${ATTEMPTS}) a)`;
  const timeline = `(SELECT jsonb_agg(jsonb_build_object('at', n, 'text', repeat(md5(n::text), 8))) FROM generate_series(1, 8) n)`;
  const { rows: [proto] } = await fixture.query(`SELECT
    $1::jsonb || jsonb_build_object('timeline', ${timeline}, 'stage', 'build', 'stageEnteredAt', to_char((now() - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'pipeline', jsonb_build_object('attempts', ${attempts('6 days')})) AS active_doc,
    $1::jsonb || jsonb_build_object('timeline', ${timeline}, 'stage', 'done', 'stageEnteredAt', to_char((now() - interval '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'nextAction', null, 'queue', null, 'lease', null,
      'actionQueue', jsonb_build_object('actions', '[]'::jsonb), 'sessions', '[]'::jsonb,
      'delivery', jsonb_build_object('mergedAt', to_char((now() - interval '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'mergeSha', repeat('a', 40), 'authorizationRevision', 1),
      'pipeline', jsonb_build_object('attempts', ${attempts('40 days')})) AS done_doc`, [template]);
  // Project one active and one settled row through the real work_index_sync trigger, then bulk-clone the remaining 3,498 identical-shape rows so fixture seeding avoids 3,500 per-row trigger invocations.
  const { rows: [sampleActive] } = await fixture.query(`INSERT INTO work_items(id, document) SELECT g.id, $1::jsonb || jsonb_build_object('id', g.id::text, 'key', 'GY-101') FROM (SELECT gen_random_uuid() AS id) g RETURNING id`, [proto.active_doc]);
  const { rows: [sampleDone] } = await fixture.query(`INSERT INTO work_items(id, document) SELECT g.id, $1::jsonb || jsonb_build_object('id', g.id::text, 'key', 'GY-' || (${ACTIVE} + 101)) FROM (SELECT gen_random_uuid() AS id) g RETURNING id`, [proto.done_doc]);
  await fixture.query('SET synchronous_commit = off');
  await fixture.query('ALTER TABLE work_items DISABLE TRIGGER work_index_sync');
  try {
    await fixture.query(`WITH inserted AS (
      INSERT INTO work_items(id, document)
      SELECT g.id, CASE WHEN g.n <= ${ACTIVE} THEN $1::jsonb ELSE $2::jsonb END || jsonb_build_object('id', g.id::text, 'key', 'GY-' || (g.n + 100))
      FROM (SELECT gen_random_uuid() AS id, n FROM generate_series(1, ${ITEMS}) n WHERE n NOT IN (1, ${ACTIVE} + 1)) g
      RETURNING id, number, document->>'key' AS key, document->>'stage' = 'done' AS is_done
    )
    INSERT INTO work_index(id, number, key, stage, priority, revision, pr, pr_state, due_at, merged_at, settled, summary, trimmed, peers, attempts, touched_at)
    SELECT i.id, i.number, i.key, t.stage, t.priority, t.revision, t.pr, t.pr_state, t.due_at, t.merged_at, t.settled,
      CASE WHEN t.summary IS NOT NULL THEN t.summary || jsonb_build_object('id', i.id::text, 'key', i.key) END,
      CASE WHEN t.trimmed IS NOT NULL THEN t.trimmed || jsonb_build_object('id', i.id::text, 'key', i.key) END,
      t.peers, t.attempts, t.touched_at
    FROM inserted i
    JOIN work_index t ON t.id = CASE WHEN i.is_done THEN $4::uuid ELSE $3::uuid END`, [proto.active_doc, proto.done_doc, sampleActive.id, sampleDone.id]);
  } finally {
    await fixture.query('ALTER TABLE work_items ENABLE TRIGGER work_index_sync');
  }
  await fixture.query('ALTER TABLE events SET UNLOGGED');
  // Events over the last 7 days, all on the items worked on this week: as on the live ledger, most are heartbeats and observations, one in seventeen a flow kind.
  await fixture.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
    SELECT ids[1 + d % array_length(ids, 1)], 'fixture', CASE d % 50 WHEN 0 THEN 'merge.trial' WHEN 1 THEN 'rework' WHEN 2 THEN 'merge.intent' ELSE (ARRAY['heartbeat','github.observed'])[1 + d % 2] END,
      CASE WHEN d % 50 = 0 THEN jsonb_build_object('head', lpad(to_hex(d), 40, '0'), 'durationMs', 600000) ELSE '{}'::jsonb END,
      now() - interval '7 days' + interval '1 minute' + make_interval(secs => d * (7 * 86400 - 120)::float8 / ${EVENTS})
    FROM (SELECT array_agg(i.id) AS ids FROM work_index i WHERE NOT i.settled) i, generate_series(1, ${EVENTS}) d`);
  await fixture.query('RESET synchronous_commit');
  await fixture.query('VACUUM ANALYZE events'); await fixture.query('ANALYZE work_items'); await fixture.query('ANALYZE work_index');
  // GY-3795: warm the ledger scan on the plain client so e2e:flow-attempts-fast does not pay a cold 2M-row read on the timed pool.
  await fixture.query(flowLedgerSql, [new Date(Date.now() - 7 * 86_400_000), flowKinds]);
});

const trimmed = (list: any) => Array.isArray(list) ? list.map((a: any) => ({ claimedAt: a.claimedAt ?? null, endedAt: a.endedAt ?? null, end: a.end ?? null })) : null;

test('integration:flow-attempts-fast — on 7 days of events and 3,500 items with 60 attempts each, the attempts read answers in under 3 s with the same attempts as before', { timeout: 900_000 }, async () => {
  assert.ok(Number((await fixture.query('SELECT count(*) FROM events WHERE created_at > now() - interval \'7 days\'')).rows[0].count) >= EVENTS);
  assert.equal(Number((await fixture.query('SELECT count(*) FROM work_items')).rows[0].count), ITEMS + 1);
  const since = new Date(Date.now() - 7 * 86_400_000);

  // Before: every open item, every item merged in the window and every item with an event in the window, with its document's attempts.
  const before = new Map<string, any>((await fixture.query(`WITH touched AS MATERIALIZED (SELECT DISTINCT work_id FROM events WHERE created_at > $1 AND work_id IS NOT NULL)
    SELECT w.id, w.document->'pipeline'->'attempts' AS attempts FROM work_items w JOIN work_index i ON i.id = w.id LEFT JOIN touched t ON t.work_id = w.id
    WHERE NOT i.settled OR i.merged_at > $1 OR t.work_id IS NOT NULL`, [since])).rows.map(row => [row.id, trimmed(row.attempts)]));
  assert.equal(before.size, ACTIVE + 1, 'the week\'s items and the template');

  // GY-3795: on the plain client, so the cold first read, which may pass 3 s under load, never enters the server's slowest-query report the e2e test reads.
  await fixture.query(`SET statement_timeout = '15s'`);
  try {
    await fixture.query(flowAttemptsSql, [since]);
    const started = performance.now();
    const result = await fixture.query(flowAttemptsSql, [since]);
    const ms = performance.now() - started;
    assert.ok(ms < 3000, `the attempts read took ${Math.round(ms)} ms`);
    const after = new Map<string, any>(result.rows.map(row => [row.id, trimmed(row.attempts)]));
    for (const [id, attempts] of before) assert.deepEqual(after.get(id) ?? null, attempts, `item ${id}`);
    assert.equal(after.get([...before.keys()][0])?.length, ATTEMPTS);
  } finally { await fixture.query('RESET statement_timeout'); }
});

test('e2e:flow-attempts-fast — master status on the seeded install shows the flow numbers and no flow query over 3 s', { timeout: 600_000 }, async () => {
  forgetFlow(store);
  const { config } = await loopConfigWithToken('flow-attempts-fast', { url, hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const { root } = await gitRepo({ label: 'flow-attempts-fast-root' });
  const masterApi = (path: string) => apiOk(url, coordinatorToken, path, { signal: AbortSignal.timeout(30_000) });
  const status = await masterStatusReport(root, config, masterApi, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  assert.ok(status.flow, `flow is shown (${status.flowError})`);
  assert.ok(status.flow['7d'].attempts > 0, 'the week\'s attempts are counted');
  // Every statement /api/flow ran, by name and by caller: the fixture's statements are not timed, so nothing hides a slow flow query.
  for (const sql of [flowAttemptsSql, flowLedgerSql]) {
    const slow = await masterApi(`slowest-query?name=${encodeURIComponent(queryName(sql).slice(0, 60))}`);
    assert.equal(slow.slowest, null, `a flow query over 3 s: ${JSON.stringify(slow.slowest)}`);
  }
  const slowest = await masterApi('slowest-query');
  assert.ok(!String(slowest.slowest?.caller ?? '').includes('/api/flow'), `a /api/flow query over 3 s: ${JSON.stringify(slowest.slowest)}`);
});
