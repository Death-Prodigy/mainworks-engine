import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { flowNumbers, reworkCauses, type FlowItem } from '../src/flow-numbers.js';
import { readFlow } from '../src/server/flow.js';
import { FlowLine } from '../web/pages/work.js';
import type { Principal } from '../src/model.js';

// GY-4294: Lead reworks (diagnosis notes, host-fault resubmits, scope notes) without a review
// verdict count under their own 'lead' cause in flow.rework and never pollute reviewReasons.
const now = Date.parse('2026-11-29T12:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const tail = '. The verdict stands against the current head, so the item returns to a worker for the next round.';

test('integration:lead-rework-cause-separate — one Lead rework and one review verdict count separately under lead and review, with only the verdict in reviewReasons', () => {
  const items: FlowItem[] = [
    {
      key: 'GY-1',
      title: 'Lead and review reworks',
      stage: 'build',
      stageEnteredAt: at(5),
      mergedAt: null,
      attempts: [],
      events: [
        {
          kind: 'rework',
          at: at(30),
          binding: null,
          reason: 'All three refusals were the trial-host fault, now cleared: resubmit the current head unchanged.',
        },
        {
          kind: 'rework',
          at: at(15),
          binding: 'abc123456789:verdict:review-codex',
          reason: `GY-1: review-codex requested changes on abc123456789: BLOCKING: src/flow-numbers.ts:63 — AC-1 unmet: lead rework was counted as review${tail}`,
        },
      ],
    },
  ];

  const flow = flowNumbers(items, 6, now);
  assert.ok(reworkCauses.includes('lead'), 'reworkCauses includes lead');
  assert.equal(flow.rework.lead, 1, 'Lead rework counts under lead');
  assert.equal(flow.rework.review, 1, 'review verdict counts under review');
  assert.deepEqual(flow.reviewReasons, [{ label: 'criterion unmet', count: 1 }], 'reviewReasons lists only the review verdict');

  const html = renderToStaticMarkup(createElement(FlowLine, { flow: { '6h': flow, '24h': flow, '7d': flow, attention: null, onboarding: [], asOf: at(0), ageSeconds: 0 } }));
  assert.match(html, /data-cause="lead"><th[^>]*>Lead<\/th><td[^>]*>1<\/td>/, 'FlowLine renders the Lead rework cause');
  assert.match(html, /data-review-reasons[^>]*>Review reasons: Criterion unmet 1<\/p>/, 'FlowLine shows only the verdict reason');
});

test('integration:lead-rework-cause-separate — Lead rework mentioning product review without a verdict still counts as lead, while product-review verdict counts as product review', () => {
  const items: FlowItem[] = [
    {
      key: 'GY-2',
      title: 'Lead note vs product review verdict',
      stage: 'build',
      stageEnteredAt: at(5),
      mergedAt: null,
      attempts: [],
      events: [
        {
          kind: 'rework',
          at: at(40),
          binding: null,
          reason: 'The product review session timed out on host load; resubmit head unchanged.',
        },
        {
          kind: 'rework',
          at: at(20),
          binding: 'def123456789:verdict:product-reviewer',
          reason: `GY-2: the product review requested changes on def123456789: BLOCKING: Work page — layout overflows at 390 px${tail}`,
        },
      ],
    },
  ];

  const flow = flowNumbers(items, 6, now);
  assert.equal(flow.rework.lead, 1);
  assert.equal(flow.rework['product review'], 1);
  assert.equal(flow.rework.review, 0);
  assert.deepEqual(flow.reviewReasons, [{ label: 'UI defect', count: 1 }]);
});

let engine: Engine;
let store: Store;
useTestStore('lead-rework-cause-separate', { repository: 'owner/game', credentials: [] }, ctx => {
  ({ engine, store } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});

test('integration:lead-rework-cause-separate — real engine rework writes separate Lead rework from review verdict in readFlow', async () => {
  const master: Principal = { id: 'graphyard-master-game-operator', role: 'operator-agent', scope: { repositories: ['owner/game'], workItems: ['*'] } };
  let work = await engine.execute(master, 'create', null, { reason: 'fixture', title: 'Lead vs review', type: 'bug', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:lead-rework-cause-separate', 'e2e:smoke'] }] }, randomUUID());
  work = await engine.execute(master, 'ready', work.id, { reason: 'fixture', expectedRevision: work.revision }, randomUUID());
  // Lead free-text rework (no binding)
  await engine.execute(master, 'rework', work.id, {
    previousWorkerStopped: true,
    reason: 'Scope note from Lead: keep the change focused on src/flow-numbers.ts.',
  }, randomUUID());
  // Reviewer verdict rework (with verdict binding)
  await engine.execute(master, 'rework', work.id, {
    previousWorkerStopped: true,
    binding: `${'a'.repeat(40)}:verdict:review-codex`,
    reason: `${work.key}: review-codex requested changes on aaaaaaaaaaaa: BLOCKING: src/flow-numbers.ts:63 — missing test for lead rework${tail}`,
  }, randomUUID());

  const report = await readFlow(store.pool, [(await store.workItem(work.id))!], Date.now() + 1_000);
  assert.equal(report['6h'].rework.lead, 1);
  assert.equal(report['6h'].rework.review, 1);
  assert.deepEqual(report['6h'].reviewReasons, [{ label: 'missing test', count: 1 }]);
});
