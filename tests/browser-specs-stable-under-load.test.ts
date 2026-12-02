import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// GY-4586: CPU busy loops and redundant full-spec Playwright runs were dropped from this file.
// The deterministic static checks below stay here; the scenario retry and Publish race is pinned
// once through a delay seam in tests/dashboard-retry-publish-pinned.test.ts, and full execution of
// dashboard.spec.ts and work-list.spec.ts runs in `npm run test:browser`.
test('integration:browser-specs-stable-under-load — dashboard.spec.ts and work-list.spec.ts wait on settled state deterministically', () => {
  const dashboardSpec = readFileSync(join(process.cwd(), 'browser-tests/dashboard.spec.ts'), 'utf8');
  const workListSpec = readFileSync(join(process.cwd(), 'browser-tests/work-list.spec.ts'), 'utf8');

  // 1. dashboard.spec.ts must not re-fetch /api/work-snapshot via page.evaluate inside /api/board's route handler.
  assert.doesNotMatch(dashboardSpec, /page\.evaluate\(\(\) => fetch\('\/api\/work-snapshot'/, 'dashboard.spec.ts serves /api/board from the observed snapshot instead of nested page.evaluate(fetch)');
  // 2. dashboard.spec.ts waits for the initial poll to settle before advancing the fake clock, and drives the history-poll test with page.clock rather than a real 5 s timer.
  const historyPollBody = dashboardSpec.split("test('polling retains loaded history when an event refresh fails'")[1]?.split('\n });')[0] ?? '';
  assert.match(historyPollBody, /page\.clock\.install\(\)/, 'history-poll test installs page.clock instead of waiting 5 s of real time');
  assert.match(historyPollBody, /nextPoll\(page\)/, 'history-poll test triggers the refresh deterministically with nextPoll');
  const connectionBody = dashboardSpec.split("test('connection loss labels stale data, recovers, and revoked sessions clear the dashboard'")[1]?.split('\n});')[0] ?? '';
  assert.match(connectionBody, /waitForPollSettled|initialPoll/, 'connection-loss test waits for the initial poll to settle before advancing the clock');
  // 3. dashboard.spec.ts waits for settled /api/scenarios responses on scenario retry and Publish instead of racing default 5 s expects.
  const dashboardScenarios = readFileSync(join(process.cwd(), 'browser-tests/dashboard-scenarios.ts'), 'utf8');
  assert.match(dashboardSpec, /dashboardScenarioCases/, 'dashboard.spec.ts runs the shared scenario retry and Publish cases');
  const scenarioRetryBody = dashboardScenarios.split("name: 'scenario loading, failure, retry and real empty library are distinct'")[1]?.split('\n  },')[0] ?? '';
  assert.match(scenarioRetryBody, /waitForResponse/, 'scenario retry test waits for the retry /api/scenarios response to settle');
  const publishHelperBody = dashboardScenarios.split('async function publishCase(')[1]?.split('\n}')[0] ?? '';
  assert.match(publishHelperBody, /waitForResponse/, 'publishCase waits for POST /api/scenarios and post-publish re-read GET /api/scenarios to settle');
  // 4. work-list.spec.ts waits on the page's settled data/poll state instead of racing a 5 s default timeout against sign-in and background 5 s polls.
  assert.match(workListSpec, /page\.clock\.install\(/, 'work-list.spec.ts installs page.clock to control background 5 s polls');
  assert.match(workListSpec, /page\.clock\.pauseAt\(/, 'work-list.spec.ts pauses page.clock so background 5 s polls cannot fire mid-test');
  assert.match(workListSpec, /waitForPollSettled|initialPoll/, 'work-list.spec.ts waits for sign-in and the initial poll to settle before asserting');
  // 5. work-list.spec.ts must not install a running clock at `now` and then call pauseAt(now) — under CPU load the clock ticks past `now` and pauseAt throws "Cannot fast-forward to the past".
  assert.doesNotMatch(
    workListSpec,
    /page\.clock\.install\(\{\s*time:\s*(\w+)\s*\}\);\s*await\s+page\.clock\.pauseAt\(\1\)/,
    'work-list.spec.ts fixes or offsets the clock before pauseAt so a running clock cannot tick past the pauseAt target under load',
  );
});
