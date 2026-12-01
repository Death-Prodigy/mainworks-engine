import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('unit:host-shim-shrink — src/host-shim.ts is at least 120 lines shorter than its 797-line base', async () => {
  const lines = (await readFile(new URL('../src/host-shim.ts', import.meta.url), 'utf8')).trimEnd().split('\n').length;
  assert.ok(lines <= 677, `expected src/host-shim.ts to be <= 677 lines, got ${lines}`);
});
