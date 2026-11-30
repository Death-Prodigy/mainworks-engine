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
const target = fileURLToPath(new URL('./trial-overload-timeout-retrial.test.ts', import.meta.url));

/**
 * GY-4316: tests/trial-overload-timeout-retrial.test.ts asserted `maximum === 2` (or 8) concurrent
 * runner children by sleeping 30 ms inside the stubbed runner. In runTrial, each local shard writes
 * its `tests-<n>.txt` list before invoking the runner; under host load, shard 1's 30 ms timer can
 * finish before shard 2's `writeFile(tests-2.txt)` completes, leaving `maximum === 1`.
 *
 * This seam injects that exact interleaving deterministically per trial checkout directory: it
 * holds `tests-2.txt` until shard 1 has read `tests-1.txt` and either (when the runner sleeps on a
 * wall-clock timer instead of synchronizing on a barrier) finished writing `tests-1.jsonl` and
 * exited, or (when the runner waits on a barrier) settled on the barrier without arming a timer.
 * On the base tip, shard 1 always exits before shard 2 starts and the test fails on every run.
 */
const raceSeam = `
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';

const originalWriteFile = fsPromises.writeFile;
const originalReadFile = fsPromises.readFile;
const originalSetTimeout = globalThis.setTimeout;

const trials = new Map();
const stateFor = dir => {
  let state = trials.get(dir);
  if (!state) {
    state = { shard1Read: false, shard1Timer: false, shard1Done: false, releaseShard2: null };
    trials.set(dir, state);
  }
  return state;
};

globalThis.setTimeout = function (fn, delay, ...args) {
  if (typeof delay === 'number' && delay > 0 && delay < 5000) {
    for (const state of trials.values()) {
      if (state.shard1Read) state.shard1Timer = true;
    }
  }
  return originalSetTimeout.call(this, fn, delay, ...args);
};

fsPromises.readFile = async function (path, ...rest) {
  const result = await originalReadFile.call(this, path, ...rest);
  if (typeof path === 'string' && basename(path) === 'tests-1.txt') {
    const state = stateFor(dirname(path));
    state.shard1Read = true;
    setImmediate(() => {
      if (!state.shard1Timer && state.releaseShard2) {
        const release = state.releaseShard2;
        state.releaseShard2 = null;
        release();
      }
    });
  }
  return result;
};

fsPromises.writeFile = async function (path, ...rest) {
  if (typeof path === 'string' && basename(path) === 'tests-2.txt') {
    const state = stateFor(dirname(path));
    await originalWriteFile.call(this, path, ...rest);
    if ((!state.shard1Read || state.shard1Timer) && !state.shard1Done) {
      await new Promise(resolve => { state.releaseShard2 = resolve; });
    }
    return;
  }
  const result = await originalWriteFile.call(this, path, ...rest);
  if (typeof path === 'string' && basename(path) === 'tests-1.jsonl') {
    const state = stateFor(dirname(path));
    state.shard1Done = true;
    if (state.releaseShard2) {
      const release = state.releaseShard2;
      state.releaseShard2 = null;
      setImmediate(release);
    }
  }
  return result;
};

syncBuiltinESMExports();
`;

test('unit:trial-overload-timeout-retrial-pinned — concurrent shard lane check does not race on wall-clock timer', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('trial-overload-timeout-retrial-pinned');
  const seamPath = join(dir, 'inject-shard-write-race.mjs');
  await writeFile(seamPath, raceSeam, 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  const run = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--import', pathToFileURL(seamPath).href, '--test', '--test-name-pattern=eight cores with', '--test-reporter=tap', target],
    { cwd: repoRoot, env: childEnv, maxBuffer: 10 * 1024 * 1024 },
  ).then(({ stdout, stderr }) => ({ ok: true as const, stdout, stderr }))
    .catch((error: { stdout?: string; stderr?: string; message?: string }) => ({
      ok: false as const,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
      message: String(error.message ?? ''),
    }));
  assert.equal(run.ok, true, `tests/trial-overload-timeout-retrial.test.ts failed under the shard-write race seam:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /\bpass 2\b/, run.stdout);
  assert.match(run.stdout, /\bfail 0\b/, run.stdout);
});
