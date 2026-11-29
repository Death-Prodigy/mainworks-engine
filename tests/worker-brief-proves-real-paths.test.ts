import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerPrompt } from '../src/master/dispatch.js';

// GY-4270: proofs and fixtures that bypassed the real write, failure, inverse, or full-workload
// path were the largest group of post-GY-4217 review and product-review reworks (4 of 8 in the
// 6 h to 17:40Z on 2026-11-29). The Builder launch prompt now instructs workers where work starts
// to prove real writes, failures, inverse actions and full workloads rather than hand-seeded or
// happy-path-only fixtures.

test('unit:worker-brief-proves-real-paths — workerPrompt instructs Builders to prove real writes, failures, inverse actions and full workloads', () => {
  const brief = workerPrompt(
    { cliPath: '/bin/graphyard.mjs', kind: 'claude' },
    { key: 'GY-4270', title: 'Example', type: 'bug' },
    { principal: 'graphyard-worker-1' },
    1,
  );
  assert.match(brief, /Prove real writes, failures, inverse actions and full workloads—never hand-seeded or happy-path-only fixtures\./);
});
