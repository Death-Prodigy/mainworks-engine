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
const target = fileURLToPath(new URL('./locked-read-holds-under-db-load.test.ts', import.meta.url));

/**
 * GY-4320: tests/locked-read-holds-under-db-load.test.ts launched its 2-connection concurrent
 * writer loop without waiting for the writer to complete a write before running the two measured
 * `engine.reconcile()` passes and immediately asserting `writerOps > 0`. When both reconcile
 * passes finished before either writer completed its first INSERT+DELETE cycle (as happened in
 * GY-4306's merge trial on b462f5a2236c), `writerOps` was still 0 and the assertion failed.
 *
 * This seam reproduces that exact interleaving deterministically: it intercepts the writer's
 * first `INSERT INTO work_items ... gen_random_uuid()` query and checks on `setImmediate` whether
 * the test already started the first measured `engine.reconcile()` pass without waiting for the
 * writer to become active. On the base tip, `reconcile` starts immediately, so the seam holds the
 * writer's first query until after the second measured `reconcile` pass finishes — guaranteeing
 * `writerOps === 0` at the assertion on every run (and releasing on `setImmediate` so `finally`
 * exits cleanly). With the fix, the test waits for the writer to complete a write before starting
 * `reconcile`, so the seam releases the writer immediately and the test passes.
 */
function buildRaceSeam(): string {
  const pkgPath = JSON.stringify(join(repoRoot, 'package.json'));
  const engineUrl = JSON.stringify(pathToFileURL(join(repoRoot, 'src/engine.ts')).href);
  return `
import { createRequire } from 'node:module';
import { Engine } from ${engineUrl};

const require = createRequire(${pkgPath});
const pg = require('pg');

let reconcileStarted = 0;
let reconcileFinished = 0;
let holding = true;
const waiters = [];
const releaseWriters = () => {
  holding = false;
  while (waiters.length > 0) waiters.shift()();
};

const origReconcile = Engine.prototype.reconcile;
Engine.prototype.reconcile = async function (...args) {
  reconcileStarted++;
  try {
    return await origReconcile.apply(this, args);
  } catch (error) {
    releaseWriters();
    throw error;
  } finally {
    reconcileFinished++;
    if (reconcileFinished >= 3) {
      setImmediate(releaseWriters);
    }
  }
};

const origPoolQuery = pg.Pool.prototype.query;
let checkedStart = false;
pg.Pool.prototype.query = function (sql, ...rest) {
  if (holding && typeof sql === 'string' && sql.includes('gen_random_uuid()')) {
    if (!checkedStart) {
      checkedStart = true;
      setImmediate(() => {
        if (reconcileStarted < 2) releaseWriters();
      });
    }
    return new Promise((resolve, reject) => {
      const run = () => Promise.resolve(origPoolQuery.call(this, sql, ...rest)).then(resolve, reject);
      if (!holding) run();
      else waiters.push(run);
    });
  }
  return origPoolQuery.call(this, sql, ...rest);
};
`;
}

test('unit:locked-read-holds-under-db-load-pinned — concurrent writer is active before measured reconcile passes assert writerOps > 0', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('locked-read-holds-under-db-load-pinned');
  const seamPath = join(dir, 'inject-writer-startup-race.mjs');
  await writeFile(seamPath, buildRaceSeam(), 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  const run = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--import', pathToFileURL(seamPath).href, '--test', '--test-reporter=tap', target],
    { cwd: repoRoot, env: childEnv, maxBuffer: 10 * 1024 * 1024 },
  ).then(({ stdout, stderr }) => ({ ok: true as const, stdout, stderr }))
    .catch((error: { stdout?: string; stderr?: string; message?: string }) => ({
      ok: false as const,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
      message: String(error.message ?? ''),
    }));
  assert.equal(run.ok, true, `tests/locked-read-holds-under-db-load.test.ts failed under the writer startup race seam:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /\bpass 1\b/, run.stdout);
  assert.match(run.stdout, /\bfail 0\b/, run.stdout);
});
