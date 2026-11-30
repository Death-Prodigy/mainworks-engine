import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { databaseUrl, startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const retentionTest = fileURLToPath(new URL('./events-retention-bounded.test.ts', import.meta.url));

/**
 * GY-4312: preload seam reproducing GY-4306's merge-trial flake on e38c9ea35c91
 * (`the slowest statement took 2842 ms: DELETE FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL RETURNING s`).
 *
 * When `tests/events-retention-bounded.test.ts` runs on the shard's shared Postgres cluster
 * (`GRAPHYARD_TEST_DATABASE_URL`), sibling test files contending on shared_buffers, WAL,
 * checkpoints, and autovacuum can stall a primary-key delete past `statementBoundMs` (2,000 ms).
 * This seam intercepts queries sent to the shared cluster's port and stalls the first bookkeeping
 * delete there by 2,100 ms without loading the host or touching `performance.now()`. When
 * `events-retention-bounded.test.ts` runs on its own dedicated `startPostgres()` cluster, zero
 * queries hit the shared cluster port and the seam stays inert.
 */
const sharedClusterStallSeam = (pgUrl: string, sharedPort: number, stallMs: number) => `
import pg from ${JSON.stringify(pgUrl)};
const sharedPort = ${sharedPort};
const stallMs = ${stallMs};
let sharedQueries = 0;
let stalled = false;
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const port = Number(this.port ?? this.connectionParameters?.port);
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const result = originalQuery.apply(this, args);
  if (port === sharedPort) {
    sharedQueries++;
    if (!stalled && typeof sql === 'string' && sql.startsWith('DELETE FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL')) {
      stalled = true;
      return Promise.resolve(result).then(value => new Promise(resolve => setTimeout(() => resolve(value), stallMs)));
    }
  }
  return result;
};
process.on('exit', () => {
  console.log(\`[shared-cluster-seam] sharedQueries=\${sharedQueries} stalled=\${stalled}\`);
});
`;

async function runRetentionUnderSharedClusterSeam(sharedUrl: string) {
  const sharedPort = Number(new URL(sharedUrl).port);
  const dir = await temporaryDirectory('events-retention-shared-seam');
  const seamPath = join(dir, 'shared-cluster-stall.mjs');
  const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
  await writeFile(seamPath, sharedClusterStallSeam(pgUrl, sharedPort, 2_100), 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', retentionTest],
      { cwd: repoRoot, env: { ...childEnv, GRAPHYARD_TEST_DATABASE_URL: sharedUrl }, maxBuffer: 10 * 1024 * 1024 },
    );
    return { ok: true as const, output: stdout + stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false as const, output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}` };
  }
}

// GY-4175: throwaway warm clusters disable synchronous_commit and full_page_writes so COMMITs do
// not serialize on shared WAL flushes under load.
// GY-4312: throwaway warm clusters also disable autovacuum (so deleting 120,000+ rows mid-pass
// cannot wake background autovacuum/autoanalyze workers on events), and events-retention-bounded
// runs on its own dedicated warm cluster instead of the shard's shared GRAPHYARD_TEST_DATABASE_URL
// cluster, keeping the 2,000 ms slowest-statement bound intact.
test('unit:events-retention-bounded-pinned — throwaway warm clusters disable synchronous_commit, full_page_writes and autovacuum, and events-retention-bounded isolates itself from shared-cluster stalls while keeping its 2 s statement bound', { timeout: 120_000 }, async () => {
  const client = new pg.Client({ connectionString: await databaseUrl('retention-commit-pin') });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string; setting: string }>(
      "SELECT name, setting FROM pg_settings WHERE name IN ('fsync', 'synchronous_commit', 'full_page_writes', 'autovacuum') ORDER BY name",
    );
    const settings = Object.fromEntries(rows.map(row => [row.name, row.setting]));
    assert.equal(settings.fsync, 'off', 'throwaway cluster runs with fsync off');
    assert.equal(settings.synchronous_commit, 'off', 'throwaway cluster runs with synchronous_commit off so COMMIT never blocks on shared WAL flushes under load');
    assert.equal(settings.full_page_writes, 'off', 'throwaway cluster runs with full_page_writes off to avoid redundant full-page WAL writes when fsync is off');
    assert.equal(settings.autovacuum, 'off', 'throwaway cluster runs with autovacuum off so background vacuum/analyze workers never contend with retention deletes');
  } finally {
    await client.end();
  }

  // Run events-retention-bounded.test.ts with GRAPHYARD_TEST_DATABASE_URL pointed at a shared
  // cluster guarded by the stall seam: fails on the base tip (which queries the shared cluster and
  // hits the 2,100 ms delete stall), passes with dedicated-cluster isolation.
  const shared = await startPostgres();
  try {
    const result = await runRetentionUnderSharedClusterSeam(shared.url);
    assert.ok(result.ok, `events-retention-bounded failed when the shard shared cluster stalled:\n${result.output}`);
    assert.match(result.output, /\bpass 1\b/);
    assert.match(result.output, /\bfail 0\b/);
    assert.match(result.output, /\[shared-cluster-seam\] sharedQueries=0 stalled=false/, `events-retention-bounded must not share GRAPHYARD_TEST_DATABASE_URL:\n${result.output}`);
  } finally {
    await shared.stop();
  }

  // Keep the 2 s slowest-statement bound intact in tests/events-retention-bounded.test.ts.
  const source = readFileSync(new URL('./events-retention-bounded.test.ts', import.meta.url), 'utf8');
  assert.match(source, /const statementBoundMs = 2_000\b/, 'events-retention-bounded keeps the 2,000 ms statement bound');
  assert.match(source, /assert\.ok\(slowest\.ms < statementBoundMs\b/, 'events-retention-bounded still enforces statementBoundMs on every statement');
});
