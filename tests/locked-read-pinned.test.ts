import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const lockedReadTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));
const RELATIVE_BOUND_ONLY = '--test-name-pattern=^unit:locked-read-relative-bound';

/**
 * GY-4181 & GY-4527:
 * - GY-4181: `unit:locked-read-relative-bound` failed in GY-4138's merge trial on 2cb4cc88fa31 with
 *   `the longest batch held the lock 958 ms against a 250 ms budget` and passed on rerun. It now
 *   bounds the opening read on its own and every locked batch beyond a single transient outlier.
 * - GY-4527: `unit:locked-read-relative-bound` failed in GY-4524's merge trial on e8b9b2e88aa5 with
 *   `the second-longest locked batch held the lock 752 ms against a 250 ms budget (longest 959 ms
 *   over 401 locked batches)` and passed on rerun. While `locked-read:core`'s children stripped
 *   `GRAPHYARD_TEST_DATABASE_URL`, `unit:locked-read-relative-bound` still ran on the shard's
 *   shared Postgres cluster, where concurrent trial test files contending on shared_buffers, WAL,
 *   and connections can stall two of its 401 commit transactions past 500 ms.
 *
 * This preload seam on `pg.Client.prototype.query` reproduces both conditions with zero host load
 * and zero sleep:
 * 1. If `unit:locked-read-relative-bound` queries the shared `GRAPHYARD_TEST_DATABASE_URL` port,
 *    the seam shifts `performance.now()` by 959 ms on the 5th commit lock and 752 ms on the 6th
 *    commit lock (after `started` is recorded, before `finally` reads elapsed time), reproducing
 *    GY-4524's exact failure on the base tip on every run.
 * 2. On its own dedicated cluster (port !== sharedPort), zero queries hit the shared cluster and
 *    the seam still injects GY-4181's single 958 ms stall on the 5th commit transaction, verifying
 *    both shared-cluster isolation and single-outlier tolerance.
 */
const lockedReadSeam = (pgUrl: string, sharedPort: number) => `
import pg from ${JSON.stringify(pgUrl)};
const sharedPort = ${sharedPort};
const rowLockSql = 'SELECT xmin::text AS version FROM work_items WHERE id = $1 FOR NO KEY UPDATE';
let offsetMs = 0;
const originalNow = performance.now.bind(performance);
performance.now = () => originalNow() + offsetMs;

let sharedQueries = 0;
let sharedCommits = 0;
let isolatedCommits = 0;
let stalled = false;
let singleStallInjected = false;
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const port = Number(this.port ?? this.connectionParameters?.port);
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const result = originalQuery.apply(this, args);
  if (port === sharedPort) {
    sharedQueries++;
    if (sql === rowLockSql) {
      const count = ++sharedCommits;
      return Promise.resolve(result).then(value => {
        if (count === 5) { offsetMs += 959; stalled = true; }
        else if (count === 6) { offsetMs += 752; stalled = true; }
        return value;
      });
    }
  } else if (sql === rowLockSql) {
    const count = ++isolatedCommits;
    return Promise.resolve(result).then(value => {
      if (count === 5) { offsetMs += 958; singleStallInjected = true; }
      return value;
    });
  }
  return result;
};
process.on('exit', () => {
  console.log(\`[locked-read-seam] sharedQueries=\${sharedQueries} stalled=\${stalled} singleStallInjected=\${singleStallInjected}\`);
});
`;

test('unit:locked-read-pinned — unit:locked-read-relative-bound isolates itself from shared-cluster stalls and still tolerates a single 958 ms transient stall', { timeout: 120_000 }, async () => {
  const shared = await startPostgres();
  try {
    const sharedPort = Number(new URL(shared.url).port);
    const dir = await temporaryDirectory('locked-read-pinned');
    const seamPath = join(dir, 'inject-stall.mjs');
    const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
    await writeFile(seamPath, lockedReadSeam(pgUrl, sharedPort), 'utf8');
    const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
    let output = '';
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', RELATIVE_BOUND_ONLY, lockedReadTest],
        { cwd: repoRoot, env: { ...childEnv, GRAPHYARD_TEST_DATABASE_URL: shared.url }, maxBuffer: 10 * 1024 * 1024 },
      );
      output = stdout + stderr;
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      assert.fail(`unit:locked-read-relative-bound failed under shared-cluster/single-stall seam:\n${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`);
    }
    assert.match(output, /\bpass 1\b/, output);
    assert.match(output, /\bfail 0\b/, output);
    assert.match(
      output,
      /\[locked-read-seam\] sharedQueries=0 stalled=false singleStallInjected=true/,
      `unit:locked-read-relative-bound must not share GRAPHYARD_TEST_DATABASE_URL and must survive a single 958 ms stall:\n${output}`,
    );
  } finally {
    await shared.stop();
  }

  // Keep the opening-read and second-longest locked-batch bounds intact in tests/locked-read.test.ts.
  const source = readFileSync(lockedReadTest, 'utf8');
  assert.match(source, /assert\.ok\(batches\[0\]\.ms < engine\.reconcileBatchMs \+ 250\b/, 'locked-read keeps the opening-read bound');
  assert.match(source, /assert\.ok\(secondWorst < engine\.reconcileBatchMs \+ 250\b/, 'locked-read keeps the second-longest locked-batch bound');
});
