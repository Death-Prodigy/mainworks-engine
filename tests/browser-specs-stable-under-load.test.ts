import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { runTests } from './helpers/run-tests.js';

/** Starts one CPU busy loop per logical core; call the returned function in `finally` to stop them all. */
function startBusyLoops(count = availableParallelism()) {
  const workers = Array.from({ length: count }, () => new Worker('while (true) {}', { eval: true }));
  return () => Promise.allSettled(workers.map(worker => worker.terminate()));
}

test('integration:browser-specs-stable-under-load — dashboard.spec.ts and work-list.spec.ts wait on settled state and pass under one busy loop per core', async () => {
  const dashboardSpec = readFileSync(join(process.cwd(), 'browser-tests/dashboard.spec.ts'), 'utf8');
  const workListSpec = readFileSync(join(process.cwd(), 'browser-tests/work-list.spec.ts'), 'utf8');

  // Pin the trace-identified causes so this proof fails deterministically on the base tip:
  // 1. dashboard.spec.ts must not re-fetch /api/work-snapshot via page.evaluate inside /api/board's route handler.
  assert.doesNotMatch(dashboardSpec, /page\.evaluate\(\(\) => fetch\('\/api\/work-snapshot'/, 'dashboard.spec.ts serves /api/board from the observed snapshot instead of nested page.evaluate(fetch)');
  // 2. dashboard.spec.ts waits for the initial poll to settle before advancing the fake clock, and drives the history-poll test with page.clock rather than a real 5 s timer.
  const historyPollBody = dashboardSpec.split("test('polling retains loaded history when an event refresh fails'")[1]?.split('\n });')[0] ?? '';
  assert.match(historyPollBody, /page\.clock\.install\(\)/, 'history-poll test installs page.clock instead of waiting 5 s of real time');
  assert.match(historyPollBody, /nextPoll\(page\)/, 'history-poll test triggers the refresh deterministically with nextPoll');
  const connectionBody = dashboardSpec.split("test('connection loss labels stale data, recovers, and revoked sessions clear the dashboard'")[1]?.split('\n});')[0] ?? '';
  assert.match(connectionBody, /waitForPollSettled|initialPoll/, 'connection-loss test waits for the initial poll to settle before advancing the clock');
  // 3. work-list.spec.ts waits on the page's settled data/poll state instead of racing a 5 s default timeout against sign-in and background 5 s polls.
  assert.match(workListSpec, /page\.clock\.install\(/, 'work-list.spec.ts installs page.clock to control background 5 s polls');
  assert.match(workListSpec, /page\.clock\.pauseAt\(/, 'work-list.spec.ts pauses page.clock so background 5 s polls cannot fire mid-test');
  assert.match(workListSpec, /waitForPollSettled|initialPoll/, 'work-list.spec.ts waits for sign-in and the initial poll to settle before asserting');
  // 4. work-list.spec.ts must not install a running clock at `now` and then call pauseAt(now) — under CPU load the clock ticks past `now` and pauseAt throws "Cannot fast-forward to the past".
  assert.doesNotMatch(
    workListSpec,
    /page\.clock\.install\(\{\s*time:\s*(\w+)\s*\}\);\s*await\s+page\.clock\.pauseAt\(\1\)/,
    'work-list.spec.ts fixes or offsets the clock before pauseAt so a running clock cannot tick past the pauseAt target under load',
  );

  // Run both specs under one busy loop per core with Playwright's default trial parallelism.
  const environment = { ...process.env };
  delete environment.PLAYWRIGHT_WORKERS;
  const stopLoops = startBusyLoops();
  try {
    const result = await runTests({
      browser: true,
      args: ['browser-tests/work-list.spec.ts', 'browser-tests/dashboard.spec.ts'],
      environment,
      stdio: 'pipe',
    });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const passed = Number(result.stdout.match(/\b(\d+) passed\b/)?.[1] ?? 0);
    assert.ok(passed >= 40, `expected at least 40 passed tests across both specs, got ${passed}:\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /\b\d+ failed\b/, 'no browser test failed under load');
  } finally {
    await stopLoops();
  }
});
