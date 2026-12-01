import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { compactLedger } from '../src/store/compaction.js';
import { databaseSizeLine, readDatabaseCapacity } from '../src/server/plane-health.js';
import { buildPlan, coreEnv, prepareInstall } from '../src/install/index.js';
import { databaseBoundMaxBytes, dfFreeBytes } from '../src/install/adapters.js';
import { localTransport } from '../src/install/transport.js';
import type { LocalSupervisor } from '../src/install/local.js';
import { harness } from './install-harness.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { freePort } from './helpers/http-server.js';
import { workFixture } from './helpers/work-fixture.js';
import { withEnv } from './helpers/env.js';

/**
 * GY-4491: the installer sizes a deployment's database bound from the database volume's free space —
 * half of it, never more than databaseBoundMaxBytes — instead of leaving the fixed 10.7 GB default,
 * lead status says how the bound was chosen, and compaction runs its bounded online vacuum after a
 * round that removed more than 50 MB, not only after 1,000 rows.
 */

/** `df -Pk` output for a volume with KIB KiB available at PATH; Available (the fourth column) is 1 KiB blocks. */
const df = (path: string, kib: number) => `/dev/stand-in ${kib * 2} ${kib} ${kib} 50% ${path}\n`;
const coreValues = async (session: Awaited<ReturnType<typeof prepareInstall>>) => {
  const planned = Object.fromEntries((await buildPlan(session)).actions.find(action => action.id === 'provider.env.core')!.values!.map(value => [value.name, value.value]));
  return { planned, written: Object.fromEntries(coreEnv(session).map(value => [value.name, value.value])) };
};
const foreground = (): LocalSupervisor => ({ systemd: null, reason: 'no systemd user manager answers (test host)', systemctl: async () => { throw new Error('no systemd'); }, detach: async () => { throw new Error('a plan starts nothing'); }, kill: async () => {} });
/** The installer reads a volume's free space with `df -Pk` on PATH's first existing ancestor. */
const dfRead = (path: string) => (line: string) => line.startsWith(`sh -c p='${path}'`) && line.endsWith(`df -Pk "$p"`);

test('integration:database-bound-from-headroom — install plans a database bound of half the database volume\'s free space, capped at its stated maximum, and lead status says how the bound was chosen', async t => {
  // The stand-in database volume: a real directory of this host where Docker keeps its data root (Compose)
  // or the local cluster will live; its transcript says it has 50,000,000 KiB (51.2 GB) free.
  const volume = await temporaryDirectory('database-volume');
  const free = df(volume, 50_000_000);

  // The parser reads this host's real `df` for the stand-in: what statfs says is free there, to within 1%.
  const real = dfFreeBytes((await localTransport().exec('df', ['-Pk', volume])).stdout)!;
  const disk = await statfs(volume);
  assert.ok(Math.abs(real - Number(disk.bavail) * Number(disk.bsize)) < 0.01 * real, `df parsed ${real} bytes free; statfs says ${Number(disk.bavail) * Number(disk.bsize)}`);
  assert.equal(dfFreeBytes(free), 50_000_000 * 1024, 'the Available column, in 1 KiB blocks, is the free bytes');

  // A Compose install: Docker's data root holds the database's named volume.
  const compose = await harness({ provider: 'compose', extraResponses: [{ match: 'docker info --format', result: volume }, { match: 'df -Pk', result: free }] });
  t.after(() => compose.cleanup());
  const session = await prepareInstall(compose.root, { repository: 'owner/project', provider: 'compose' }, compose.deps, 'plan');
  const { planned, written } = await coreValues(session);
  assert.equal(planned.GRAPHYARD_DATABASE_MAX_BYTES, '25500000000', 'the bound is half of the 51 GB free on the database volume');
  assert.equal(planned.GRAPHYARD_DATABASE_MAX_BYTES_REASON, `half of the 51 GB free on ${volume} at install`, 'the plan says how the bound was chosen');
  assert.deepEqual([written.GRAPHYARD_DATABASE_MAX_BYTES, written.GRAPHYARD_DATABASE_MAX_BYTES_REASON], [planned.GRAPHYARD_DATABASE_MAX_BYTES, planned.GRAPHYARD_DATABASE_MAX_BYTES_REASON], 'the deploy writes the planned bound');
  assert.ok(compose.commandLines().some(dfRead(volume)), 'the installer read the free space of Docker\'s data root');

  // Lead status shows the bound and how it was chosen, from the variables the deploy writes.
  const store = await withDatabase('database-bound-from-headroom');
  t.after(() => store.close());
  await store.init();
  const deployed = { GRAPHYARD_DATABASE_MAX_BYTES: planned.GRAPHYARD_DATABASE_MAX_BYTES!, GRAPHYARD_DATABASE_MAX_BYTES_REASON: planned.GRAPHYARD_DATABASE_MAX_BYTES_REASON! };
  const reading = await withEnv(deployed, () => readDatabaseCapacity(store.pool));
  const line = databaseSizeLine(reading)!;
  assert.match(line, /^[\d.]+ GB of 25\.5 GB \(\d+%\)/, `lead status shows the sized bound: ${line}`);
  assert.ok(line.endsWith(`bound: half of the 51 GB free on ${volume} at install)`), `lead status says how it was chosen: ${line}`);
  assert.equal(reading.advisory, false, 'a bound the installer sized is real, not advisory');
  // An operator's own MAINWORKS_DATABASE_MAX_BYTES wins, and the installer's reason is not shown beside it.
  const overridden = await withEnv({ ...deployed, MAINWORKS_DATABASE_MAX_BYTES: '40000000000' }, () => readDatabaseCapacity(store.pool));
  assert.deepEqual([overridden.bound, databaseSizeLine(overridden)!.endsWith('(bound: MAINWORKS_DATABASE_MAX_BYTES)')], [40e9, true]);

  // A local install whose volume has more free than twice the maximum: the bound is the stated maximum,
  // and the free space is read on the existing ancestor of a cluster directory that does not exist yet.
  const configHome = await temporaryDirectory('config');
  const cluster = join(configHome, 'owner-project', 'postgres');
  const capped = await harness({ provider: 'local', configHome, extraResponses: [{ match: 'df -Pk', result: df(configHome, 400_000_000) }] });
  t.after(() => capped.cleanup());
  const local = await prepareInstall(capped.root, { repository: 'owner/project', provider: 'local', port: await freePort() }, { ...capped.deps, fetch, localSupervisor: foreground() }, 'plan');
  const { planned: plannedLocal } = await coreValues(local);
  assert.equal(plannedLocal.GRAPHYARD_DATABASE_MAX_BYTES, String(databaseBoundMaxBytes), 'the bound never exceeds the stated maximum');
  assert.equal(plannedLocal.GRAPHYARD_DATABASE_MAX_BYTES_REASON, `the ${databaseBoundMaxBytes / 1e9} GB maximum; 409 GB free on ${cluster} at install`);
  assert.ok(capped.commandLines().some(dfRead(cluster)), 'the local provider reads the free space where its cluster will live');
});

test('integration:database-bound-from-headroom — compaction runs its bounded online vacuum after a round that freed over 50 MB in few rows, and not after a small round', { timeout: 120_000 }, async t => {
  const store = await withDatabase('database-bound-from-headroom-compaction');
  t.after(() => store.close());
  await store.init();

  /** An item whose observation saves are seeded below; its create row is the deltas' base. */
  const subject = async (key: string) => {
    const doc = workFixture({ id: randomUUID(), key, stage: 'build' });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [doc.id, JSON.stringify(doc)]);
    const base = String((await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '40 days') RETURNING seq`, [doc.id, JSON.stringify({ work: doc })])).rows[0].seq);
    return { id: doc.id, base };
  };
  /** COUNT expired observation saves of about KB kilobytes each (random hex, which TOAST cannot shrink), 12 days old. */
  const expired = (item: { id: string; base: string }, count: number, kb: number, revision: number) => store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload, created_at)
     SELECT $1, 'github', 'github.observed', jsonb_build_object('stage', 'build', 'delta', jsonb_build_object('base', $2::bigint, 'revision', $3::int + g, 'updatedAt', now()::text, 'lease', null, 'submission', null,
       'ops', jsonb_build_array(jsonb_build_array(jsonb_build_array('observation'), jsonb_build_object('pass', g, 'pad', (SELECT string_agg(md5(random()::text), '') FROM generate_series(1, $5::int))))))),
       now() - interval '12 days' + g * interval '1 millisecond'
     FROM generate_series(1, $4::int) g`, [item.id, item.base, revision, count, kb * 32]);
  /** The item's latest save, today, so every earlier save is past its window. */
  const latest = (item: { id: string; base: string }, revision: number) => store.pool.query(
    `INSERT INTO events(work_id, actor, kind, payload) VALUES($1,'github','github.observed', jsonb_build_object('stage','build','delta', jsonb_build_object('base', $2::bigint, 'revision', $3::int, 'updatedAt', now()::text, 'lease', null, 'submission', null, 'ops', '[]'::jsonb)))`, [item.id, item.base, revision]);
  const expiredSize = async (id: string) => (await store.pool.query(`SELECT count(*)::int AS rows, coalesce(sum(pg_column_size(payload)), 0)::bigint AS bytes FROM events WHERE work_id=$1 AND kind='github.observed' AND created_at < now() - interval '7 days'`, [id])).rows[0] as { rows: number; bytes: number };
  /** What the bound is measured against: the database's size on disk. */
  const databaseBytes = async () => Number((await store.pool.query('SELECT pg_database_size(current_database()) AS bytes')).rows[0].bytes);

  const vacuumSqls: string[] = [], timeoutSqls: string[] = [];
  store.pool.on('acquire', (client: any) => {
    if (client.boundHooked) return;
    client.boundHooked = true;
    const query = client.query.bind(client);
    client.query = (...args: any[]) => {
      const sql = typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? '');
      if (/\bVACUUM\b/i.test(sql)) vacuumSqls.push(sql.trim());
      if (/\bSET\s+statement_timeout\b/i.test(sql)) timeoutSqls.push(sql.trim());
      return query(...args);
    };
  });

  // Few rows, much space: 60 expired saves of about 1 MB each.
  const big = await subject('GY-BOUND-BIG');
  await expired(big, 60, 1_000, 10); await latest(big, 1_000);
  await store.pool.query('ANALYZE events');
  const seeded = await expiredSize(big.id);
  assert.ok(seeded.rows === 60 && seeded.bytes > 50e6, `60 rows hold ${(Number(seeded.bytes) / 1e6).toFixed(1)} MB: past 50 MB and far under 1,000 rows`);
  const before = await databaseBytes();

  const round = await compactLedger(store.pool, { pauseMs: 0 });
  assert.equal(round.total, 60, 'the round removed the 60 expired saves');
  assert.equal((await expiredSize(big.id)).rows, 0);
  assert.equal(round.vacuumed, true, 'a round that freed over 50 MB in 60 rows runs the online vacuum');
  assert.ok(vacuumSqls.some(sql => /^VACUUM\s*\(\s*ANALYZE\s*\)\s*events$/i.test(sql)), `the bounded online vacuum of events ran: ${JSON.stringify(vacuumSqls)}`);
  assert.ok(vacuumSqls.every(sql => !/\bFULL\b/i.test(sql)), `no exclusive VACUUM FULL: ${JSON.stringify(vacuumSqls)}`);
  assert.ok(timeoutSqls.some(sql => /^SET statement_timeout = '[1-9]\d*ms'$/.test(sql)), `the vacuum runs under a bounded statement_timeout: ${JSON.stringify(timeoutSqls)}`);
  // The space came back: Postgres recorded the vacuum, and the database shrank by what the round freed.
  const recorded = (await store.pool.query(`SELECT last_vacuum IS NOT NULL AS vacuumed FROM pg_stat_user_tables WHERE relname='events'`)).rows[0];
  assert.equal(recorded.vacuumed, true, 'Postgres recorded the vacuum on events');
  const returned = before - await databaseBytes();
  assert.ok(returned > 50e6, `the vacuum returned the freed space to the database (${(returned / 1e6).toFixed(1)} MB of ${(Number(seeded.bytes) / 1e6).toFixed(1)} MB freed)`);

  // The inverse: a round of few small rows frees little, and no vacuum runs.
  const statements = vacuumSqls.length;
  const small = await subject('GY-BOUND-SMALL');
  await expired(small, 6, 10, 10); await latest(small, 100);
  await store.pool.query('ANALYZE events');
  const tiny = await expiredSize(small.id);
  assert.ok(tiny.rows === 6 && tiny.bytes < 5e6, `6 rows hold ${(Number(tiny.bytes) / 1e6).toFixed(2)} MB`);
  const inverse = await compactLedger(store.pool, { pauseMs: 0 });
  assert.equal(inverse.total, 6);
  assert.equal(inverse.vacuumed, false, 'a round under 50 MB and under 1,000 rows does not vacuum');
  assert.equal(vacuumSqls.length, statements, 'no vacuum statement ran for the small round');
});
