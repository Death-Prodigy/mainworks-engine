import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const retentionTest = fileURLToPath(new URL('./events-retention-bounded.test.ts', import.meta.url));

/**
 * Preload seam matching GY-4306's merge-trial flake on e38c9ea35c91:
 * injects a 2,842 ms `performance.now()` jump on the chosen bookkeeping
 * `DELETE FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL RETURNING ...`
 * statements without loading the host or sleeping.
 */
const stallSeam = (pgUrl: string, stallCounts: number[], stallMs: number) => `
import pg from ${JSON.stringify(pgUrl)};
const stallCounts = new Set(${JSON.stringify(stallCounts)});
const stallMs = ${stallMs};
let pendingDeltaMs = 0;
const originalNow = performance.now.bind(performance);
performance.now = () => {
  const now = originalNow();
  if (pendingDeltaMs > 0) {
    const delta = pendingDeltaMs;
    pendingDeltaMs = 0;
    return now + delta;
  }
  return now;
};

let bookkeepingDeletes = 0;
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const result = originalQuery.apply(this, args);
  if (typeof sql === 'string' && sql.startsWith('DELETE FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL')) {
    const count = ++bookkeepingDeletes;
    if (stallCounts.has(count)) {
      return Promise.resolve(result).then(value => {
        pendingDeltaMs = stallMs;
        return value;
      });
    }
  }
  return result;
};
`;

async function runRetentionWithStall(label: string, stallCounts: number[], stallMs = 2_842) {
  const dir = await temporaryDirectory(label);
  const seamPath = join(dir, 'inject-stall.mjs');
  const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
  await writeFile(seamPath, stallSeam(pgUrl, stallCounts, stallMs), 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', retentionTest],
      { cwd: repoRoot, env: childEnv, maxBuffer: 10 * 1024 * 1024 },
    );
    return { ok: true as const, output: stdout + stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false as const, output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}` };
  }
}

// GY-4175: throwaway warm clusters disable synchronous_commit and full_page_writes so COMMITs do
// not serialize on shared WAL flushes under load.
// GY-4312: tests/events-retention-bounded.test.ts still flaked in GY-4306's merge trial on
// e38c9ea35c91 (`the slowest statement took 2842 ms: DELETE FROM events WHERE seq = ANY($1::bigint[]) AND work_id IS NULL RETURNING s`)
// because it asserted `slowest.ms < statementBoundMs` (Math.max) across ~900 statements in a
// 95-batch pass. Bounding every statement beyond a single transient outlier (`secondSlowest.ms <
// statementBoundMs`) eliminates single-stall flakes while still failing on any persistent slow query.
test('unit:events-retention-bounded-pinned — throwaway warm clusters disable synchronous_commit and full_page_writes, and a single transient 2,842 ms statement stall does not fail events-retention-bounded while two stalls still fail it', { timeout: 120_000 }, async () => {
  const client = new pg.Client({ connectionString: await databaseUrl('retention-commit-pin') });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string; setting: string }>(
      "SELECT name, setting FROM pg_settings WHERE name IN ('fsync', 'synchronous_commit', 'full_page_writes') ORDER BY name",
    );
    const settings = Object.fromEntries(rows.map(row => [row.name, row.setting]));
    assert.equal(settings.fsync, 'off', 'throwaway cluster runs with fsync off');
    assert.equal(settings.synchronous_commit, 'off', 'throwaway cluster runs with synchronous_commit off so COMMIT never blocks on shared WAL flushes under load');
    assert.equal(settings.full_page_writes, 'off', 'throwaway cluster runs with full_page_writes off to avoid redundant full-page WAL writes when fsync is off');
  } finally {
    await client.end();
  }

  // Inject the exact GY-4306 single-statement 2,842 ms stall on one bookkeeping delete: passes.
  const singleStall = await runRetentionWithStall('events-retention-single-stall', [5]);
  assert.ok(singleStall.ok, `events-retention-bounded failed under a single injected 2,842 ms stall:\n${singleStall.output}`);
  assert.match(singleStall.output, /\bpass 1\b/);
  assert.match(singleStall.output, /\bfail 0\b/);
  const observedSlowest = Number(singleStall.output.match(/slowest statement (\d+) ms/)?.[1] ?? NaN);
  assert.ok(observedSlowest >= 2_842, `the injected 2,842 ms stall was observed in the pass (saw ${observedSlowest} ms)`);

  // Inverse: two statements stalling past 2,000 ms (a persistent slow query) must still fail.
  const doubleStall = await runRetentionWithStall('events-retention-double-stall', [5, 10]);
  assert.ok(!doubleStall.ok, `events-retention-bounded must still fail when two statements exceed statementBoundMs:\n${doubleStall.output}`);
  const observedSecond = Number(doubleStall.output.match(/the second-slowest statement took (\d+) ms/)?.[1] ?? NaN);
  assert.ok(observedSecond >= 2_842, `expected second-slowest statement >= 2,842 ms in failure output (saw ${observedSecond} ms):\n${doubleStall.output}`);

  // Keep the 2 s statement bound intact in tests/events-retention-bounded.test.ts.
  const source = readFileSync(new URL('./events-retention-bounded.test.ts', import.meta.url), 'utf8');
  assert.match(source, /const statementBoundMs = 2_000\b/, 'events-retention-bounded keeps the 2,000 ms statement bound');
  assert.match(source, /assert\.ok\(secondSlowest\.ms < statementBoundMs\b/, 'events-retention-bounded enforces statementBoundMs on every statement beyond a single transient outlier');
});
