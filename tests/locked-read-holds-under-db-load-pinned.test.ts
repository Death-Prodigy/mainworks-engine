import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const targetTest = fileURLToPath(new URL('./locked-read-holds-under-db-load.test.ts', import.meta.url));

test('unit:locked-read-load-window-pinned — locked-read-holds-under-db-load measures only the lock-hold window with its 250 ms bound intact and finishes in under 10 s', { timeout: 30_000 }, async () => {
  const source = readFileSync(targetTest, 'utf8');
  assert.match(source, /ms < 250/, '250 ms lock-hold bound is unchanged');
  assert.doesNotMatch(source, /execFileAsync\(/, 'does not spawn the entire 21 s locked-read.test.ts file under concurrent DB load');

  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  const started = performance.now();
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--test', targetTest],
    { cwd: repoRoot, env: childEnv, timeout: 15_000, maxBuffer: 10 * 1024 * 1024 },
  );
  const elapsedMs = performance.now() - started;
  const output = stdout + stderr;
  assert.match(output, /\bpass 1\b/, 'locked-read-holds-under-db-load passed');
  assert.match(output, /\bfail 0\b/, 'no failure in locked-read-holds-under-db-load');
  assert.ok(elapsedMs < 10_000, `locked-read-holds-under-db-load took ${elapsedMs.toFixed(0)} ms (must run in under 10 s)`);
});
