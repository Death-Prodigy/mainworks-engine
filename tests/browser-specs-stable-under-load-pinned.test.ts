import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('unit:browser-specs-stable-under-load-pinned — browser-specs-stable-under-load runs deterministically without CPU busy loops or nested browser runs', () => {
  const source = readFileSync(join(process.cwd(), 'tests/browser-specs-stable-under-load.test.ts'), 'utf8');

  assert.doesNotMatch(source, /\bstartBusyLoops\b/, 'must not spin CPU busy loops');
  assert.doesNotMatch(source, /\bnew\s+Worker\s*\(/, 'must not spawn worker threads for CPU load');
  assert.doesNotMatch(source, /\btaskset\b/, 'must not pin CPU affinity for busy loops');
  assert.doesNotMatch(source, /\brunTests\(/, 'must not spawn nested test runs');
  assert.match(source, /waitForPollSettled|initialPoll/, 'retains settled-poll checks');
  assert.match(source, /waitForResponse/, 'retains scenario retry and publish settled-response checks');
});
