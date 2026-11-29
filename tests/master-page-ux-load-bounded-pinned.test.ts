import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// GY-4280: tests/master-page-ux-load-bounded.test.ts (GY-4267's proof) took ~230 s because it
// repeated both browser load tests 10 times each. Pin that it runs each load test once instead of
// looping 10 times while keeping every static, unit, and runtime regression guard intact.
test('unit:master-page-ux-load-bounded-pinned — runs each load test once instead of 10 times while keeping all guards', async () => {
  const source = await readFile(new URL('./master-page-ux-load-bounded.test.ts', import.meta.url), 'utf8');

  assert.doesNotMatch(
    source,
    /for\s*\(\s*let\s+run\s*=\s*1;\s*run\s*<=\s*10;\s*run\+\+\s*\)/,
    'tests/master-page-ux-load-bounded.test.ts must not repeat each load test 10 times (takes ~230 s)',
  );

  // Every static, unit, and runtime guard from GY-4267 remains present.
  assert.match(source, /taskset/, 'still checks taskset CPU affinity pinning');
  assert.match(source, /startBusyLoops/, 'still bans busy loops across every core');
  assert.match(source, /new\\s\+Worker/, 'still bans extra Worker threads beyond browser workers');
  assert.match(source, /boundedMasterUxWorkers/, 'still verifies boundedMasterUxWorkers()');
  assert.match(source, /streams\\\.endAll/, 'still checks synchronous streams.endAll() on slot reset');
  assert.match(source, /runNodeTestFile\(file,\s*runEnv\)/, 'still executes each load test under bounded runEnv');
  assert.match(source, /result\.durationMs\s*<\s*60_000/, 'still enforces the per-run duration bound');
});
