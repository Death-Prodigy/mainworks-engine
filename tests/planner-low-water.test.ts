import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Work } from '../src/model.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, runningSession as sharedRunningSession } from './helpers/planner-fixture.js';

const proof = 'integration:planner-low-water';
const start = Date.parse('2026-11-25T10:00:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);
const runningSession = (id: string) => sharedRunningSession(id, start);

const defaultOutput = JSON.stringify([
  { title: 'Draft item one', why: 'Keeps builders fed.', simplest: 'Smallest change one.' },
  { title: 'Draft item two', why: 'Cuts queue drain.', simplest: 'Smallest change two.' },
  { title: 'Draft item three', why: 'Lifts merge rate.', simplest: 'Smallest change three.' },
  { title: 'Draft item four over cap', why: 'Must be dropped.', simplest: 'Over the three-draft cap.' },
]);

const fixture = (options: { work: Work[]; workers?: number }) =>
  plannerCycleFixture({
    label: 'planner-low-water',
    repository: 'owner/planner-low-water',
    start,
    brief: 'Keep the line fed without 30-minute idle gaps.',
    plannerOutput: defaultOutput,
    nextNum: 4100,
    ...options,
  });

test(`${proof} — two ready items with free builder slots launches one planner session under the 2-hour cooldown and 3-draft cap`, async () => {
  const f = await fixture({ work: [makeWork('GY-501'), makeWork('GY-502')], workers: 4 });

  await f.cycle();
  assert.equal(f.prompts.length, 1, 'launches one planner session when two ready items exist with free builder slots');
  assert.equal(f.createdPayloads.length, 3, 'caps filed planner drafts at three');

  // Within the 2-hour cooldown: no second planner launch.
  f.advance(60);
  await f.cycle();
  f.advance(59);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'does not launch a second planner session within the two-hour cooldown');
});

test(`${proof} — four ready items with free builder slots does not launch the planner`, async () => {
  const f = await fixture({ work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), makeWork('GY-504')], workers: 4 });

  await f.cycle();
  assert.equal(f.prompts.length, 0, 'no planner launch when four ready items exist');
  assert.equal(f.createdPayloads.length, 0, 'no draft filed when four ready items exist');
});

test(`${proof} — two ready items with no free builder slots does not launch the planner`, async () => {
  const activeLease = { owner: 'worker-1', epoch: 1, expiresAt: new Date(start + 30 * minute).toISOString() };
  const f = await fixture({
    workers: 2,
    work: [
      makeWork('GY-501'),
      makeWork('GY-502'),
      makeWork('GY-503', { stage: 'build', lease: activeLease, sessions: [runningSession('w1:1')] }),
      makeWork('GY-504', { stage: 'build', lease: activeLease, sessions: [runningSession('w2:1')] }),
    ],
  });

  await f.cycle();
  assert.equal(f.prompts.length, 0, 'no planner launch when all builder slots are occupied');
});

test(`${proof} — counts released-and-unclaimed items and excludes actively claimed items`, async () => {
  const releasedUnclaimed = makeWork('GY-504', { stage: 'build', ready: true, lease: null, sessions: [] });
  const fourUnclaimed = await fixture({
    workers: 4,
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), releasedUnclaimed],
  });
  await fourUnclaimed.cycle();
  assert.equal(fourUnclaimed.prompts.length, 0, 'four ready/released-and-unclaimed items stay at or above the low-water mark');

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
  assert.equal(threeUnclaimed.prompts.length, 1, 'claimed item does not count toward the ready low-water mark');
});
