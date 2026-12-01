import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// GY-4467: the merge-writer cycle tests build their config, test-stage items and ledger through
// tests/helpers/merge-writer-cycle.ts; none keeps a copy.
const files = ['merge-writer-refills-slots', 'hot-trial-cap', 'collect-finished-trial', 'trial-survives-loop-restart', 'loop-hand-offs-happen-in-the-same-cycle',
  'merge-writer-batched-inflights-save', 'merge-writer-trial-timeout-queue', 'merge-trial-cancel', 'hold-cancels-trial', 'merge-trial-step-visibility'];

test('merge-writer cycle tests build config, test-stage items and ledgers through the shared helper', () => {
  const copies = /\b(masterConfigSchema|foldMergeLedger|mergeRecordKinds|workFixture\(\{ id: `w|class Run\b)/;
  const offenders = files.filter(name => {
    const text = readFileSync(join(resolve(import.meta.dirname), `${name}.test.ts`), 'utf8');
    return !text.includes("from './helpers/merge-writer-cycle.js'") || copies.test(text);
  });
  assert.deepEqual(offenders, []);
});
