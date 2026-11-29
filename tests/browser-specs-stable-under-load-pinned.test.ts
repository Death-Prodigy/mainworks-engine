import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('unit:browser-specs-stable-under-load-pinned — load test bounds CPU load to its own worker cores and reuses the built dashboard', () => {
  const source = readFileSync(join(process.cwd(), 'tests/browser-specs-stable-under-load.test.ts'), 'utf8');

  assert.doesNotMatch(
    source,
    /startBusyLoops\([^)]*availableParallelism\(\)/,
    'startBusyLoops must not default to or spin across every core of the machine',
  );
  assert.doesNotMatch(
    source,
    /delete\s+environment\.PLAYWRIGHT_WORKERS/,
    'must bound PLAYWRIGHT_WORKERS to the pinned worker count instead of deleting it',
  );
  assert.match(source, /taskset/, 'pins the busy loops and browser workers to their own subset of CPUs');
  assert.match(source, /PLAYWRIGHT_WORKERS:/, 'sets PLAYWRIGHT_WORKERS to match the bounded CPU subset');
  assert.match(source, /GRAPHYARD_BROWSER_DIST:/, 'reuses the built dashboard bundle instead of running vite build under CPU load');
  assert.match(source, /GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER:/, 'serves the built dashboard directly instead of spawning vite preview under CPU load');
  assert.doesNotMatch(source, /\brunTests\(/, 'spawns Playwright directly instead of running nested Postgres and temp-dir setup under CPU load');
});
