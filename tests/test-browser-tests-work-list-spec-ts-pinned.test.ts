import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-4204: the sign-in test asserted the Work heading within expect's 5 s default after releasing the work
// snapshot, so a loaded host that took longer to deliver and render it failed the check. The spec's seam
// WORK_LIST_SNAPSHOT_LATE_MS delivers the snapshot that much later; the test must wait for the dashboard,
// not for a clock.
test('unit:test-browser-tests-work-list-spec-ts-pinned — sign-in waits for the dashboard however late the work snapshot arrives', async () => {
  const late = 6000;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/work-list.spec.ts', '--grep', 'sign-in reads the board', '--reporter=line'],
    environment: { ...process.env, WORK_LIST_SNAPSHOT_LATE_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, new RegExp(`work snapshot delivered ${late} ms late`), `the spec honours WORK_LIST_SNAPSHOT_LATE_MS:\n${output}`);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b1 passed\b/, output);
});
