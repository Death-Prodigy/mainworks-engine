import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const stableTestPath = fileURLToPath(new URL('./where-things-run-docs-stable.test.ts', import.meta.url));

// GY-4281: tests/where-things-run-docs-stable.test.ts previously spun one busy-loop Worker per core
// and ran tests/where-things-run-docs.test.ts 30 times (~42.3 s). Pin that it spawns no busy-loop
// workers and finishes in under 10 s while passing.
test('unit:where-things-run-docs-stable-pinned — where-things-run-docs-stable starts no busy loops and passes in under 10 s', async () => {
  const source = readFileSync(stableTestPath, 'utf8');
  assert.doesNotMatch(source, /node:worker_threads|new\s+Worker\b|while\s*\(\s*true\s*\)/, 'tests/where-things-run-docs-stable.test.ts must not spawn busy-loop workers');

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'));
  const startedAt = Date.now();
  const result = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-reporter=tap', 'tests/where-things-run-docs-stable.test.ts'],
    { cwd: root, env, maxBuffer: 16 * 1024 * 1024 },
  ).then(({ stdout }) => ({ ok: true, stdout }), (error: any) => ({ ok: false, stdout: `${error.stdout ?? ''}\n${error.stderr ?? ''}` }));
  const elapsedMs = Date.now() - startedAt;

  assert.ok(result.ok, `tests/where-things-run-docs-stable.test.ts failed:\n${result.stdout.slice(-4_000)}`);
  assert.match(result.stdout, /^# pass 1$/m, 'the stable docs test must pass');
  assert.ok(elapsedMs < 10_000, `expected tests/where-things-run-docs-stable.test.ts to finish under 10 s, took ${elapsedMs} ms`);
});
