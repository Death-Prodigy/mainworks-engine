// Concern: GY-4544 keeps the merge executor's landing, refusal-requeue and TAP failure-extraction paths merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// GY-4544: executor.ts had grown to 1,063 lines with repeated single-item and batch landing, refusal-requeue
// and TAP failure-extraction paths; merged into shared helpers, it stays at least 120 lines under that size.
test('unit:merge-executor-merged-paths — executor.ts stays at least 120 lines under its 1,063-line size', async () => {
  const lines = (await readFile(new URL('../src/merge-writer/executor.ts', import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(lines <= 943, `executor.ts has ${lines} lines`);
});
