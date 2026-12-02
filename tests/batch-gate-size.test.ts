import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('unit:batch-gate-size — local adoption, checkpoint and settlement helpers remove at least 60 lines (GY-4579)', () => {
  const source = readFileSync('src/daemon/cycle-batch-gate.ts', 'utf8');
  assert.ok(source.split('\n').length - 1 <= 585, 'the 645-line batch gate must shrink by at least 60 lines');
});
