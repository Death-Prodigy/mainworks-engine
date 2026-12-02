import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// The smoke runs the whole concurrency workload separately; its duration belongs in trial timings.
test('automatic review fixtures skip the stub runtime startup wait and keep cases sequential', async () => {
  const source = await readFile(new URL('./automatic-review-concurrency.test.ts', import.meta.url), 'utf8');
  assert.match(source, /headlessStartupMs: 0/, 'the pending runtime needs no startup observation wait');
  assert.doesNotMatch(source, /test\([^\n]*,\s*\{[^}]*\bconcurrency:/, 'cases share the loop-state database and runner registry');
});
