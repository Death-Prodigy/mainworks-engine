import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { databaseUrl as createDatabaseUrl } from './helpers/postgres.js';
import { api } from './helpers/api.js';
import { main } from '../src/server/main.js';
import { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';

/**
 * GY-4326: the server's own maintenance tick compacts an expired backlog whose 2,000-row batch takes longer
 * than the 4.5 s statement cap (production's events table; here a per-row delete cost of 3 ms stands in for
 * it). The round must still finish, and lead status must name it, instead of 'has not run' forever.
 */
test('integration:compaction-round-shown-after-start — the server compacts an expired backlog whose full batch exceeds the statement cap, and status names the finished round', async t => {
  const admin = 'a'.repeat(32);
  process.env.DATABASE_URL = await createDatabaseUrl('compaction-round-shown');
  process.env.GRAPHYARD_PRINCIPALS = JSON.stringify([{ id: 'admin', role: 'admin', token: admin }]);
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.GITHUB_CI_APP_IDS = '15368';

  const store = new Store(process.env.DATABASE_URL);
  t.after(() => store.close());
  await store.init();
  for (let i = 0; i < 25; i++) {
    const id = randomUUID();
    const doc = workFixture({ id, key: `GY-CR${i}` });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '30 days')`, [id, JSON.stringify({ work: doc })]);
    // 100 expired observation saves per item (2,500 rows: more than one 2,000-row batch), then the item's newest save.
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT $1, 'fixture', 'github.observed', jsonb_build_object('work', jsonb_set($2::jsonb, '{revision}', to_jsonb(g + 1))), now() - interval '20 days' + g * interval '1 second'
      FROM generate_series(1, 100) g`, [id, JSON.stringify(doc)]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload) VALUES($1,'fixture','github.observed',$2)`, [id, JSON.stringify({ work: { ...doc, revision: 200 } })]);
  }
  // Each deleted row costs 3 ms, so a 2,000-row delete takes 6 s, past the 4.5 s cap; 1,000 rows take 3 s.
  await store.pool.query(`CREATE FUNCTION slow_events_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.003); RETURN OLD; END $$;
    CREATE TRIGGER slow_events_delete BEFORE DELETE ON events FOR EACH ROW EXECUTE FUNCTION slow_events_delete();`);

  const instance = await main({ port: 0 });
  t.after(() => instance.close());
  const url = `http://127.0.0.1:${(instance.http.address() as any).port}`;
  const started = Date.now();
  let line = '';
  while (Date.now() - started < 45_000) {
    const { status, body } = await api(url, admin, 'database-bound');
    assert.equal(status, 200);
    line = body.compaction;
    if (line.startsWith('Compaction ran')) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.match(line, /^Compaction ran \d+ min ago: removed [1-9]\d* rows, [\d.]+ (KB|MB|GB) \(github\.observed [1-9]\d* rows/);
  const removed = Number((await store.pool.query(`SELECT count(*) FROM events WHERE kind = 'github.observed' AND created_at < now() - interval '7 days'`)).rows[0].count);
  assert.ok(removed < 2_500, `the round deleted rows (${removed} expired rows remain)`);
  assert.doesNotMatch((await api(url, admin, 'database-bound')).body.compaction, /has not run/);
});
