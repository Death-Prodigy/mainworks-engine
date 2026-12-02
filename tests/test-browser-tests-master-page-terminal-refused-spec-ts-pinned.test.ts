import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// Run the actual batch check, including real sign-in, server refusal and expired-token refusal.
// An unanswered first upgrade deterministically forces a legitimate pre-refusal retry. Counting
// from page load mistakes that retry for a reconnect after refusal (base always reports 2, not 1).
test('unit:test-browser-tests-master-page-terminal-refused-spec-ts-pinned — refusal remains final after an unanswered initial upgrade', async () => {
  const result = await runTests({
    browser: true,
    args: ['browser-tests/master-page-terminal-refused.spec.ts', '--workers=1'],
    environment: { ...process.env, TEST_TERMINAL_HOLD_FIRST_UPGRADE: '1' },
    stdio: 'pipe',
  });
  assert.match(result.stdout, /terminal proof: held first upgrade/, 'the real server must hold the first upgrade');
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
});
