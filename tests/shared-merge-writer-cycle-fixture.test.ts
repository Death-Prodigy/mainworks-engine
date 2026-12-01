import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// GY-4467: the merge-writer cycle tests build their config, test-stage items and ledger through
// tests/helpers/merge-writer-cycle.ts; none keeps a copy.
const files = ['merge-writer-refills-slots', 'hot-trial-cap', 'collect-finished-trial', 'trial-survives-loop-restart', 'loop-hand-offs-happen-in-the-same-cycle',
  'merge-writer-batched-inflights-save', 'merge-writer-trial-timeout-queue', 'merge-trial-cancel', 'hold-cancels-trial', 'merge-trial-step-visibility',
  'push-passed-trials-at-once', 'trial-image-self-heal', 'pipeline-trial-survives-restart', 'clean-base-move-goes-to-trial', 'control-plane-switches',
  'loop-adopts-release-under-trials', 'merge-refusal-typed-cause', 'temporary-trial-limits', 'base-failure-trial-hold', 'red-base-only-fix-trials',
  'trial-limit-does-not-depend-on-what-else-runs', 'merge-push-failure-stderr', 'timed-out-step-reentry', 'merge-trials-run-beside-release-check', 'heat-limit-laptop',
  'heat-guard-ignores-spikes', 'hot-host-budget', 'trial-lanes-share-cores', 'heat-wait-not-red', 'trial-overload-timeout-retrial',
  'github-calls-counted-and-bounded', 'pipeline-gate-known-flaky-pinned', 'hard-math-process', 'serve-revert'];

test('merge-writer cycle tests build config, test-stage items and ledgers through the shared helper', () => {
  const copies = /\b(masterConfigSchema\.parse\(\{|foldMergeLedger|mergeRecordKinds|workFixture\(\{ id: `w|class Run\b|state: '(intent|refused|pushed|reconciled)', head)/;
  const offenders = files.filter(name => {
    const text = readFileSync(join(resolve(import.meta.dirname), `${name}.test.ts`), 'utf8');
    return !text.includes("from './helpers/merge-writer-cycle.js'") || copies.test(text);
  });
  assert.deepEqual(offenders, []);
});
