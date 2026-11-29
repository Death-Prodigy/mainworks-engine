import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const lockedReadTest = fileURLToPath(new URL('../locked-read.test.ts', import.meta.url));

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

export async function runRelativeBound(name: string, extra = '') {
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

