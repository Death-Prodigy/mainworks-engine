import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const lockedReadTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));

/**
 * GY-4181: unit:locked-read-relative-bound failed in GY-4138's merge trial on 2cb4cc88fa31 with
 * `the longest batch held the lock 958 ms against a 250 ms budget` and passed on rerun of the same
 * tree. That check asserted an absolute 500 ms wall-clock ceiling on `Math.max` across ~407 locked
 * transactions, so a single transient host/DB stall failed the pass even when every locked batch
 * read zero documents, built zero stand-ins, and the opening read, every other locked batch, and
 * the pass's relative total stayed well inside budget.
 *
 * This test injects that exact single-transaction 958 ms stall through a preload seam on
 * `pg.Client.prototype.query` (shifting `performance.now()` once right after the 5th commit
 * transaction's `SET LOCAL lock_timeout TO DEFAULT`, after `started` is recorded and before
 * `finally` reads `performance.now() - started`): zero host load, zero sleep, fails on the base
 * tip on every run with the exact GY-4138 assertion error, and passes once the opening read is
 * bounded on its own and every locked batch beyond a single transient outlier stays inside budget
 * alongside the deterministic per-batch work assertions.
 */
test('unit:locked-read-pinned — a single transient 958 ms stall on one commit transaction does not fail unit:locked-read-relative-bound', { timeout: 120_000 }, async () => {
  const dir = await temporaryDirectory('locked-read-pinned');
  const seamPath = join(dir, 'inject-stall.mjs');
  const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
  await writeFile(seamPath, `
import pg from ${JSON.stringify(pgUrl)};
let offsetMs = 0;
const originalNow = performance.now.bind(performance);
performance.now = () => originalNow() + offsetMs;

let commitLocks = 0;
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const result = originalQuery.apply(this, args);
  if (sql === 'SET LOCAL lock_timeout TO DEFAULT' && ++commitLocks === 5) {
    return Promise.resolve(result).then(value => {
      offsetMs += 958;
      return value;
    });
  }
  return result;
};
`, 'utf8');

  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        '--import', pathToFileURL(seamPath).href,
        '--import', 'tsx',
        '--test',
        '--test-name-pattern=^(unit:locked-transactions-read-bounded|unit:lock-hold-bounded-by-open-items|unit:locked-read-relative-bound)',
        lockedReadTest,
      ],
      { cwd: repoRoot, env: childEnv, maxBuffer: 10 * 1024 * 1024 },
    );
    assert.match(stdout + stderr, /pass 3/);
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    assert.fail(`unit:locked-read-relative-bound failed under a single injected 958 ms stall:\n${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
