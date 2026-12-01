import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// GY-4542: smoke also runs the existing gate entrypoint tests unchanged: real Git
// reverts, forward fixes, restart checkpoints, failed filings and verified probes.
test('unit:batch-gate-merged-paths — the 725-line batch gate shrinks by at least 80 lines', async () => {
  const source = await readFile(new URL('../src/batch-gate.ts', import.meta.url), 'utf8');
  const lines = source.split('\n').length - 1;
  assert.ok(lines <= 645, `batch-gate.ts has ${lines} lines; expected at most 645`);
});
