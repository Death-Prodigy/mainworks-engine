import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attributeFailures, trialFailureReason, type MergeTrialRun } from '../src/merge-writer/executor.js';

// GY-4417: browser-tests/human-decisions.spec.ts failed in the GY-4208 (e5b9171) and GY-4228 (f476e1a) trials
// only because Chromium crashed under the whole browser suite ("Target crashed" / "Page crashed"): ten browser
// specs failed at once, and the trial reran none of them, since only tests/*.test.ts files were rerun.
// The seam injects that one condition: a first run whose browser specs all failed on the crash.
const head = 'a'.repeat(40), tip = 'b'.repeat(40);
const crashed = [
  'browser-tests/create-work-one-box.spec.ts', 'browser-tests/dashboard.spec.ts', 'browser-tests/four-places.spec.ts', 'browser-tests/human-decisions.spec.ts',
];
const crashLog = `browser-tests/create-work-one-box.spec.ts:22 › e2e:create-work-one-box — one-box filing: Error: page.unrouteAll: Target crashed
browser-tests/human-decisions.spec.ts:9:3 › the operator signs in from the link and answers a money request with one click at 1280 px
  Error: expect(locator).toBeVisible() failed
    - Page crashed
147 passed (8.1m)`;
const first: MergeTrialRun = { build: 'pass', tests: { passed: 147, failed: crashed, files: 2 }, durationMs: 1, logTail: crashLog, files: [], proofs: {}, runnerExit: 1,
  failingCase: 'browser-tests/create-work-one-box.spec.ts:22 › e2e:create-work-one-box — one-box filing: Error: page.unrouteAll: Target crashed' };
const input = { root: '/coordinator', base: '/coordinator', mergeSha: head, changedFiles: ['src/server/main.ts'], proofs: [], proofFiles: [], baseTip: tip, timeoutMs: 60_000 };
const verdict = (failed: string[]) => ({ build: 'pass' as const, tests: { passed: 150 - failed.length, failed, files: 2 }, durationMs: 1, logTail: failed.length ? crashLog : '150 passed', runnerExit: failed.length ? 1 : 0 });

test('unit:human-decisions-spec-pinned — a browser crash that fails human-decisions.spec.ts and its neighbours is rerun once on the head, so it does not send the head back; a spec that fails again still refuses it', async () => {
  const reruns: string[][] = [];
  const passed = await attributeFailures(first, '', input, async () => '', async (commit, files) => { assert.equal(commit, head); reruns.push(files); return { run: verdict([]), tap: '' }; });
  assert.deepEqual(reruns, [crashed], 'the crashed browser specs are rerun on the same head');
  assert.deepEqual(passed.tests.failed, [], 'nothing the crash failed is held against the head');
  assert.ok(passed.flaked?.files.includes('browser-tests/human-decisions.spec.ts'), 'the crash is recorded as a flake of human-decisions.spec.ts');
  assert.equal(trialFailureReason({ run: passed }), null, 'the trial passes');

  // The inverse: a real regression in the page fails human-decisions.spec.ts again and the head is still refused.
  const failedAgain = await attributeFailures(first, '', input, async () => '', async commit => ({ run: verdict(commit === head ? ['browser-tests/human-decisions.spec.ts'] : []), tap: '' }));
  assert.deepEqual(failedAgain.tests.failed, ['browser-tests/human-decisions.spec.ts']);
  assert.match(trialFailureReason({ run: failedAgain })!, /browser-tests\/human-decisions\.spec\.ts/);
});

test('unit:human-decisions-spec-pinned — the passing rerun of a crashed browser check reports the test check and proofs the first run stopped before, keeping its E2E counts', async () => {
  // The crash failed test:browser, so the trial stopped before the test check: unit:x and check:test never ran.
  const stopped: MergeTrialRun = { ...first, checks: { 'test:browser': 'fail' }, files: ['browser-tests/dashboard.spec.ts'],
    proofs: { 'unit:x': { executed: 0, failed: 0 }, 'e2e:smoke': { executed: 3, failed: 0 }, 'check:test': { executed: 0, failed: 0, reason: 'the trial did not run preMerge check test' } } };
  const bound = { ...input, proofs: ['unit:x'], checkProofs: ['check:test'] };
  const passed = await attributeFailures(stopped, '', bound, async () => '', async () => ({
    run: { ...verdict([]), checks: { 'test:browser': 'pass', test: 'pass' } }, tap: '', proofs: { 'unit:x': { executed: 2, failed: 0 } }, files: ['tests/x.test.ts'],
  }));
  assert.deepEqual(passed.proofs, { 'unit:x': { executed: 2, failed: 0 }, 'e2e:smoke': { executed: 3, failed: 0 }, 'check:test': { executed: 1, failed: 0 } });
  assert.deepEqual(passed.checks, { 'test:browser': 'pass', test: 'pass' });
  assert.deepEqual(passed.files, ['browser-tests/dashboard.spec.ts', 'tests/x.test.ts']);
});
