// GY-4553: keep fleet consolidation in place alongside its existing behavior proofs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('fleet stays at least 60 lines below its 747-line baseline', async () => {
  const source = await readFile(new URL('../src/fleet.ts', import.meta.url), 'utf8');
  const lines = source.split('\n').length - 1;
  assert.ok(lines <= 687, `fleet.ts has ${lines} lines; expected at most 687`);
});
