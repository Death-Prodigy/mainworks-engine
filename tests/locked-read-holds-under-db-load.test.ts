import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { Store } from '../src/store.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const lockedReadTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));

/**
 * GY-4289: after GY-4260 enabled `{ concurrency: true }` on `describe('locked-read')` in
 * `tests/locked-read.test.ts`, `locked-read:core` ran in the same Node.js process and against the
 * same Postgres cluster beside `unit:locked-read-relative-bound`'s 401 locked batches. Under
 * concurrent trial load, `locked-read:core`'s synchronous seeding/projection and parallel bulk
 * inserts stretched two locked batches past the 250 ms budget (GY-4262: second-longest 1612 ms /
 * longest 1862 ms; GY-4285: second-longest 1747 ms / longest 2796 ms).
 *
 * This seam pins that sibling-concurrency race deterministically without loading every core: when a
 * sibling test database issues a query in the same process while `unit:locked-read-relative-bound`
 * holds a commit lock, it holds the 5th and 6th commit locks until the sibling queries and advances
 * `performance.now()` by 600 ms. When no sibling runs concurrently in-process, the seam is inert
 * and the real locked holds are measured beside a bounded 2-connection writer on the same cluster.
 */
const siblingRaceSeam = (pgUrl: string) => `
import pg from ${JSON.stringify(pgUrl)};
let offsetMs = 0;
const originalNow = performance.now.bind(performance);
performance.now = () => originalNow() + offsetMs;

const isRelativeBench = name => /^locked_read_relative/.test(name ?? '');
let siblingDatabases = 0;
let commitLocks = 0;
let onSiblingQuery = null;

const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const created = /^CREATE DATABASE "([^"]+)"/.exec(sql ?? '');
  if (created && !isRelativeBench(created[1])) siblingDatabases++;
  if (this.database && this.database !== 'postgres' && !isRelativeBench(this.database) && onSiblingQuery) {
    const wake = onSiblingQuery;
    onSiblingQuery = null;
    wake();
  }
  const result = originalQuery.apply(this, args);
  if (sql === 'SET LOCAL lock_timeout TO DEFAULT' && isRelativeBench(this.database)) {
    const count = ++commitLocks;
    if ((count === 5 || count === 6) && siblingDatabases > 0) {
      return Promise.resolve(result).then(value => new Promise(resolve => {
        onSiblingQuery = () => { offsetMs += 600; resolve(value); };
      }));
    }
  }
  return result;
};
`;

test('integration:locked-read-holds-under-db-load — locked-read.test.ts holds every locked batch under 250 ms beside a bounded concurrent writer on the same database', { timeout: 120_000 }, async () => {
  const cluster = await startPostgres();
  const dir = await temporaryDirectory('locked-read-db-load');
  const seamPath = join(dir, 'sibling-race-seam.mjs');
  const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
  await writeFile(seamPath, siblingRaceSeam(pgUrl), 'utf8');

  const writerStore = new Store(cluster.url, { max: 4 });
  await writerStore.init();
  let stop = false;
  let writerOps = 0;
  const doc = {
    key: 'LOAD-1',
    stage: 'backlog',
    description: 'x'.repeat(20_000),
    pipeline: { attempts: Array.from({ length: 10 }, (_, i) => ({ epoch: i, owner: 'a', claimedAt: '2026-09-01T00:00:00Z', endedAt: '2026-09-01T00:01:00Z', end: 'submitted' })) },
  };
  const batch = JSON.stringify(Array.from({ length: 10 }, () => doc));
  const writers = Array.from({ length: 2 }, async () => {
    while (!stop) {
      await writerStore.pool.query("INSERT INTO work_items(id, document) SELECT gen_random_uuid(), d FROM jsonb_array_elements($1::jsonb) AS d", [batch]);
      await writerStore.pool.query('DELETE FROM work_items');
      writerOps++;
      await new Promise(resolve => setImmediate(resolve));
    }
  });

  try {
    const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', lockedReadTest],
      { cwd: repoRoot, env: { ...childEnv, GRAPHYARD_TEST_DATABASE_URL: cluster.url }, maxBuffer: 10 * 1024 * 1024 },
    ).catch((error: { stdout?: string; stderr?: string; message?: string }) => {
      assert.fail(`tests/locked-read.test.ts failed under concurrent DB load:\n${error.stdout ?? ''}\n${error.stderr ?? ''}\n${error.message ?? ''}`);
    });
    const output = stdout + stderr;
    assert.match(output, /\bpass 6\b/, 'all 6 locked-read tests passed');
    assert.match(output, /\bfail 0\b/, 'no locked-read test failed');
    const longest = [...output.matchAll(/reconcile pass:.*?longest (\d+) ms/g)].map(match => Number(match[1]));
    assert.equal(longest.length, 2, `expected both reconcile passes to report longest lock hold, got ${JSON.stringify(longest)}`);
    for (const ms of longest) {
      assert.ok(ms < 250, `reconcile pass longest lock hold was ${ms} ms under concurrent DB load (budget 250 ms)`);
    }
    assert.ok(writerOps > 0, 'the bounded concurrent writer executed writes against the same database');
  } finally {
    stop = true;
    await Promise.all(writers);
    await writerStore.close();
    await cluster.stop();
  }
});
