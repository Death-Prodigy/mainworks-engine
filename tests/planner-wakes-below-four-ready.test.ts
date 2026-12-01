import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Work } from '../src/model.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, runningSession as sharedRunningSession } from './helpers/planner-fixture.js';

const proof = 'integration:planner-wakes-below-four-ready';
const start = Date.parse('2026-11-30T10:00:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);
const runningSession = (id: string) => sharedRunningSession(id, start);

const fixture = (options: { work?: Work[]; workers?: number } = {}) =>
  plannerCycleFixture({
    label: 'planner-wakes-below-four-ready',
    repository: 'owner/planner-wakes-below-four-ready',
    start,
    nextNum: 4400,
    ...options,
  });

test(`${proof} — wakes with three ready items and free slots, skips with four ready items, and preserves cooldown, draft cap and do-not-redraft lists`, async () => {
  const delivered = makeWork('GY-4100', {
    title: 'Delivered yesterday',
    stage: 'done',
    ready: false,
    delivery: { mergedAt: new Date(start - 60 * minute).toISOString() } as Work['delivery'],
  });
  const closedDraft = makeWork('GY-4101', {
    title: 'Closed planner draft',
    origin: 'planner',
    stage: 'done',
    ready: false,
    createdAt: new Date(start - 3 * 60 * minute).toISOString(),
    closure: { at: new Date(start - 30 * minute).toISOString(), reason: 'Out of scope', by: 'lead' } as Work['closure'],
  });

  // Three ready items with free builder slots: planner wakes, caps at 3 drafts, keeps 2-hour cooldown and do-not-redraft lists.
  const threeReady = await fixture({
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), delivered, closedDraft],
    workers: 4,
  });
  await threeReady.cycle();
  assert.equal(threeReady.prompts.length, 1, 'wakes planner with three ready items and free slots');
  assert.equal(threeReady.createdPayloads.length, 3, 'caps filed drafts at three');
  assert.ok(threeReady.prompts[0]!.includes('GY-4100: Delivered yesterday'), 'includes recently delivered work in do-not-redraft list');
  assert.ok(threeReady.prompts[0]!.includes('GY-4101: Closed planner draft'), 'includes recently closed planner drafts in do-not-redraft list');

  // 2-hour cooldown with ready work is unchanged (close one draft so fewer than 3 await criteria under GY-4396).
  threeReady.setWork(threeReady.work().map(item => (item.key === 'GY-4401' ? { ...item, stage: 'done' as const } : item)));
  threeReady.advance(30);
  await threeReady.cycle();
  threeReady.advance(89);
  await threeReady.cycle();
  assert.equal(threeReady.prompts.length, 1, 'no second run before 2 hours while ready work exists');

  threeReady.advance(1);
  await threeReady.cycle();
  assert.equal(threeReady.prompts.length, 2, 'runs again once the 2-hour cooldown expires');

  // Four ready items with free builder slots: requires no planner run.
  const fourReady = await fixture({
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), makeWork('GY-504')],
    workers: 4,
  });
  await fourReady.cycle();
  assert.equal(fourReady.prompts.length, 0, 'does not wake planner when four ready items exist');
  assert.equal(fourReady.createdPayloads.length, 0, 'files no drafts when four ready items exist');
});

test(`${proof} — counts released-and-unclaimed items toward the threshold of 4 and requires free builder slots`, async () => {
  const releasedUnclaimed = makeWork('GY-504', { stage: 'build', ready: true, lease: null, sessions: [] });
  const fourUnclaimed = await fixture({
    workers: 4,
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), releasedUnclaimed],
  });
  await fourUnclaimed.cycle();
  assert.equal(fourUnclaimed.prompts.length, 0, 'four ready or released-and-unclaimed items stay at or above threshold');

  const claimed = makeWork('GY-504', {
    stage: 'build',
    ready: true,
    lease: { owner: 'worker-1', epoch: 1, expiresAt: new Date(start + 30 * minute).toISOString() },
    sessions: [runningSession('w1:1')],
  });
  const threeUnclaimed = await fixture({
    workers: 4,
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), claimed],
  });
  await threeUnclaimed.cycle();
  assert.equal(threeUnclaimed.prompts.length, 1, 'claimed item does not count; three unclaimed items wake the planner');

  // Three ready items with no free builder slots: must not wake the planner.
  const activeLease = { owner: 'worker-1', epoch: 1, expiresAt: new Date(start + 30 * minute).toISOString() };
  const noFreeSlots = await fixture({
    workers: 2,
    work: [
      makeWork('GY-501'),
      makeWork('GY-502'),
      makeWork('GY-503'),
      makeWork('GY-504', { stage: 'build', lease: activeLease, sessions: [runningSession('w1:1')] }),
      makeWork('GY-505', { stage: 'build', lease: activeLease, sessions: [runningSession('w2:1')] }),
    ],
  });
  await noFreeSlots.cycle();
  assert.equal(noFreeSlots.prompts.length, 0, 'does not wake planner when no builder slots are free');
});

test(`${proof} — GY-4292 30-minute pacing on an empty board with free slots is unchanged`, async () => {
  const f = await fixture({ work: [], workers: 4 });
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'runs immediately on an empty board with free slots');
  assert.equal(f.createdPayloads.length, 3, 'caps first run at 3 drafts');

  f.setWork(f.work().map(item => (item.key === 'GY-4401' ? { ...item, stage: 'done' as const } : item)));
  f.advance(29);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'does not re-run before 30 minutes');

  f.advance(1);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'runs again at 30 minutes while board remains empty with free slots');
  assert.equal(f.createdPayloads.length, 6, 'caps second run at 3 drafts');
});
