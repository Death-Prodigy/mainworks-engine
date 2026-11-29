import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerPrompt } from '../src/master/dispatch.js';

// GY-4217: missed sibling callers, downstream consumers, and fallback/edge paths were the largest
// group of 'criterion unmet' review reworks over the 48 h before filing (17 of 28). The Builder
// launch prompt now instructs workers where work starts to trace every caller, sibling path,
// consumer and fallback of what they change and test the real entrypoint.

test('unit:worker-brief-traces-callers — workerPrompt instructs Builders to trace callers, sibling paths, consumers and fallbacks and test the real entrypoint', () => {
  const brief = workerPrompt(
    { cliPath: '/bin/graphyard.mjs', kind: 'claude' },
    { key: 'GY-4217', title: 'Example', type: 'bug' },
    { principal: 'graphyard-worker-1' },
    1,
  );
  assert.match(brief, /Trace every caller, sibling path, consumer and fallback of what you change; test the real entrypoint\./);
});
