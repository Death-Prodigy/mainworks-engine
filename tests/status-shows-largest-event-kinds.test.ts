import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { databaseUrl as createDatabaseUrl } from './helpers/postgres.js';
import { api } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { main } from '../src/server/main.js';
import { Store } from '../src/store.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { masterStatusReport } from '../src/cli/master-status.js';

const formatSize = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB`
      : bytes >= 1e3 ? `${(bytes / 1e3).toFixed(1)} KB`
        : `${bytes} B`;

/**
 * GY-4408: lead status names the five event kinds taking the most space (bytes, rows and oldest
 * row age) beside the database size line, refreshed at most hourly by server maintenance.
 */
test('integration:status-shows-largest-event-kinds — lead status shows the five largest event kinds in order with bytes, rows and oldest age beside the database size line, refreshed at most hourly', async t => {
  const admin = 'a'.repeat(32);
  process.env.DATABASE_URL = await createDatabaseUrl('status-largest-event-kinds');
  process.env.GRAPHYARD_PRINCIPALS = JSON.stringify([{ id: 'admin', role: 'admin', token: admin }]);
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.GITHUB_CI_APP_IDS = '15368';

  const store = new Store(process.env.DATABASE_URL);
  t.after(() => store.close());
  await store.init();

  // Seed seven kinds with incompressible payloads so their stored pg_column_size order is deterministic.
  const seeded = [
    { kind: 'alpha.huge', rows: 6, payloadBytes: 9_000, oldestDays: 14 },
    { kind: 'beta.large', rows: 5, payloadBytes: 7_000, oldestDays: 10 },
    { kind: 'gamma.medium', rows: 4, payloadBytes: 5_000, oldestDays: 6 },
    { kind: 'delta.moderate', rows: 3, payloadBytes: 3_500, oldestDays: 3 },
    { kind: 'epsilon.fifth', rows: 2, payloadBytes: 2_500, oldestDays: 2 },
    { kind: 'zeta.sixth', rows: 2, payloadBytes: 1_000, oldestDays: 1 },
    { kind: 'eta.tiny', rows: 1, payloadBytes: 300, oldestDays: 0 },
  ];
  for (const entry of seeded) {
    for (let i = 0; i < entry.rows; i++) {
      const data = randomBytes(entry.payloadBytes).toString('hex');
      const ageDays = i === 0 ? entry.oldestDays : Math.max(0, entry.oldestDays - 1);
      await store.pool.query(
        `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES(NULL, 'fixture', $1, $2, now() - ($3::int || ' days')::interval)`,
        [entry.kind, JSON.stringify({ data }), ageDays],
      );
    }
  }

  const expected = (await store.pool.query(
    `SELECT kind, count(*)::int AS rows, sum(pg_column_size(payload))::bigint AS bytes
     FROM events WHERE kind = ANY($1::text[]) GROUP BY kind ORDER BY bytes DESC LIMIT 5`,
    [seeded.map(s => s.kind)],
  )).rows.map(r => ({ kind: String(r.kind), rows: Number(r.rows), bytes: Number(r.bytes) }));
  assert.deepEqual(expected.map(e => e.kind), ['alpha.huge', 'beta.large', 'gamma.medium', 'delta.moderate', 'epsilon.fifth']);

  const instance = await main({ port: 0 });
  t.after(() => instance.close());
  const url = `http://127.0.0.1:${(instance.http.address() as any).port}`;

  const directory = await temporaryDirectory('status-largest-event-kinds');
  const { root } = await gitRepo({ root: join(directory, 'checkout') });
  const config = masterConfigSchema.parse({
    version: 1, url, repository: 'owner/project', credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/graphyard', hostId: 'test-host', baseBranch: 'main', githubAppId: 1234, masterAgentName: 'master', workers: [],
  });
  const masterApi = async (path: string) => {
    const { status, body } = await api(url, admin, path);
    if (status >= 400) throw Object.assign(new Error(body?.error ?? `HTTP ${status}`), { status });
    return body;
  };

  let statusReport: any = null;
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    statusReport = await masterStatusReport(root, config, masterApi, async () => '');
    if (typeof statusReport.largestEventKinds === 'string' && statusReport.largestEventKinds.includes('alpha.huge')) break;
    await new Promise(resolve => setTimeout(resolve, 300));
  }

  assert.equal(typeof statusReport.database, 'string', 'lead status includes the database size line');
  assert.match(statusReport.database, /[\d.]+ GB of [\d.]+ GB \(\d+%\)/);
  assert.equal(typeof statusReport.largestEventKinds, 'string', 'lead status includes largestEventKinds beside the database size line');

  const line: string = statusReport.largestEventKinds;
  const positions = expected.map(entry => {
    const size = formatSize(entry.bytes);
    const oldestDays = seeded.find(s => s.kind === entry.kind)!.oldestDays;
    const expectedFragment = `${entry.kind} ${size} (${entry.rows} rows, oldest ${oldestDays}d)`;
    const idx = line.indexOf(expectedFragment);
    assert.ok(idx >= 0, `expected "${expectedFragment}" in "${line}"`);
    return idx;
  });
  for (let i = 1; i < positions.length; i++) {
    assert.ok(positions[i] > positions[i - 1], `top five kinds must appear in descending size order in "${line}"`);
  }
  assert.ok(!line.includes('zeta.sixth'), `6th kind should not appear in top 5: "${line}"`);
  assert.ok(!line.includes('eta.tiny'), `7th kind should not appear in top 5: "${line}"`);

  // Seeding a larger kind right after measurement must not refresh within the hourly window.
  for (let i = 0; i < 10; i++) {
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload) VALUES(NULL, 'fixture', 'omega.after', $1)`,
      [JSON.stringify({ data: randomBytes(12_000).toString('hex') })],
    );
  }
  await new Promise(resolve => setTimeout(resolve, 2_500));
  const afterReport: any = await masterStatusReport(root, config, masterApi, async () => '');
  assert.ok(!afterReport.largestEventKinds.includes('omega.after'), 'maintenance refreshes at most hourly');
});

test('integration:largest-event-kinds-timeout-falls-back-to-sampling — enforces GY-4284 statement_timeout and falls back to TABLESAMPLE SYSTEM on 57014', async t => {
  const { measureLargestEventKinds, largestEventKindsLine } = await import('../src/store/event-kind-sizes.js');
  const dbUrl = await createDatabaseUrl('largest-event-kinds-fallback');
  const store = new Store(dbUrl);
  t.after(() => store.close());
  await store.init();

  for (let i = 0; i < 40; i++) {
    await store.pool.query(
      `INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES(NULL, 'fixture', 'sampled.big', $1, now() - interval '5 days')`,
      [JSON.stringify({ data: randomBytes(4_000).toString('hex') })],
    );
  }

  const timeouts: string[] = [];
  const queries: string[] = [];
  let rejectedExact = false;
  const wrappedPool = {
    connect: async () => {
      const client = await store.pool.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (sql.startsWith('SET LOCAL statement_timeout')) timeouts.push(sql);
          if (sql.includes('FROM events') && !sql.includes('TABLESAMPLE') && !rejectedExact) {
            rejectedExact = true;
            queries.push(sql);
            throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
          }
          if (sql.includes('TABLESAMPLE')) queries.push(sql);
          return client.query(sql, params as any);
        },
        release: () => client.release(),
      };
    },
  } as any;

  const report = await measureLargestEventKinds(wrappedPool);
  assert.equal(report.sampled, true, 'falls back to sampled read when exact aggregate times out');
  assert.ok(timeouts.length >= 2 && timeouts.every(t => t === "SET LOCAL statement_timeout = '4500ms'"), `every statement is capped at 4500ms (got ${timeouts.join(', ')})`);
  assert.ok(queries.some(q => q.includes('TABLESAMPLE SYSTEM(1)')), 'fallback issues bounded TABLESAMPLE SYSTEM query');
  assert.match(largestEventKindsLine(report, Date.parse(report.at)), /^Largest event kinds \(0 min ago, sampled\):/);
});
