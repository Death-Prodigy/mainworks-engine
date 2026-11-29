import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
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
/**
 * The pass the child runs: unit:locked-read-relative-bound alone. GY-4266: since GY-4260 the cases in
 * locked-read.test.ts run concurrently, so naming the two core cases here too ran their seeding and
 * measuring beside the bench's reconciliation pass; their synchronous work stretched a second locked
 * batch past the budget while the injected stall had already spent the one outlier the bound allows,
 * and GY-4260's merge trial on 49e1fc19768c failed then passed on rerun of the same tree. Both core
 * cases still run, unseamed, in locked-read.test.ts itself.
 */
const RELATIVE_BOUND_ONLY = '--test-name-pattern=^unit:locked-read-relative-bound';

/** The seam shared by both cases: a 958 ms jump of `performance.now()` right after the bench's 5th commit transaction takes the lock. */
const stallSeam = (pgUrl: string, extra = '') => `
import pg from ${JSON.stringify(pgUrl)};
let offsetMs = 0;
const originalNow = performance.now.bind(performance);
performance.now = () => originalNow() + offsetMs;

let commitLocks = 0;
const originalQuery = pg.Client.prototype.query;
const hooks = { query: () => {}, commitLock: (count, value) => value };
${extra}
pg.Client.prototype.query = function (...args) {
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  hooks.query(this, sql);
  const result = originalQuery.apply(this, args);
  if (sql === 'SET LOCAL lock_timeout TO DEFAULT') {
    const count = ++commitLocks;
    return Promise.resolve(result).then(value => {
      if (count === 5) offsetMs += 958;
      return hooks.commitLock(count, value);
    });
  }
  return result;
};
`;

async function runRelativeBound(name: string, extra = '') {
  const dir = await temporaryDirectory(name);
  const seamPath = join(dir, 'inject-stall.mjs');
  const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
  await writeFile(seamPath, stallSeam(pgUrl, extra), 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', RELATIVE_BOUND_ONLY, lockedReadTest],
      { cwd: repoRoot, env: childEnv, maxBuffer: 10 * 1024 * 1024 },
    );
    assert.match(stdout + stderr, /\bpass 1\b/);
    assert.match(stdout + stderr, /\bfail 0\b/);
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    assert.fail(`unit:locked-read-relative-bound failed under a single injected 958 ms stall:\n${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`);
  }
}

test('unit:locked-read-pinned — a single transient 958 ms stall on one commit transaction does not fail unit:locked-read-relative-bound', { timeout: 120_000 }, async () => {
  await runRelativeBound('locked-read-pinned');
});

/**
 * GY-4266: the race, made certain. When another test runs in the child beside the bench, the seam
 * holds the bench's 6th commit transaction, with the coordination lock taken, until that test issues
 * its next query, then jumps the clock 600 ms: the sibling's synchronous seeding blocking the event
 * loop during one more locked batch. With no sibling test in the child nothing is held or jumped. On
 * the base tip the child named both core cases, so this failed on every run; it passes once the
 * child runs the bench's case alone.
 */
test('unit:locked-read-pinned-pinned — no sibling test runs beside the stalled pass, so its work cannot stretch a second locked batch', { timeout: 120_000 }, async () => {
  await runRelativeBound('locked-read-pinned-pinned', `
const bench = name => /^locked_read_relative/.test(name ?? '');
let siblingDatabases = 0, nextSiblingQuery = () => {};
hooks.query = (client, sql) => {
  const created = /^CREATE DATABASE "([^"]+)"/.exec(sql ?? '');
  if (created && !bench(created[1])) siblingDatabases++;
  if (client.database && client.database !== 'postgres' && !bench(client.database)) nextSiblingQuery();
};
hooks.commitLock = (count, value) => {
  if (count !== 6 || siblingDatabases === 0) return value;
  return new Promise(resolve => { nextSiblingQuery = () => { nextSiblingQuery = () => {}; offsetMs += 600; resolve(value); }; });
};
`);
});
