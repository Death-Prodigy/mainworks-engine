import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Work } from '../src/model.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, runningSession as sharedRunningSession } from './helpers/planner-fixture.js';

const proof = 'integration:planner-paces-with-empty-board';
const start = Date.parse('2026-11-29T10:00:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);
const runningSession = (id: string) => sharedRunningSession(id, start);

const fixture = (options: { work?: Work[]; workers?: number } = {}) =>
  plannerCycleFixture({
    label: 'planner-paces-with-empty-board',
    repository: 'owner/planner-paces',
    start,
    nextNum: 4300,
    ...options,
  });

test(`${proof} — on an empty board with free slots the planner runs again at 30 minutes, caps drafts at 3, and preserves do-not-redraft lists`, async () => {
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

  const f = await fixture({ work: [delivered, closedDraft], workers: 4 });

  // Run 1: empty board with free builder slots files at most 3 drafts.
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'planner runs immediately on an empty board with free slots');
  assert.equal(f.createdPayloads.length, 3, 'first run files at most 3 drafts');
  assert.ok(f.prompts[0]!.includes('GY-4100: Delivered yesterday'), 'first prompt includes recently delivered work');
  assert.ok(f.prompts[0]!.includes('GY-4101: Closed planner draft'), 'first prompt includes recently closed planner drafts');

  // Lead closes one draft so fewer than 3 await criteria (GY-4396); at 29 minutes still inside the 30-minute hold.
  f.setWork(f.work().map(item => (item.key === 'GY-4301' ? { ...item, stage: 'done' as const } : item)));
  f.advance(29);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'no second run before 30 minutes');

  // At 30 minutes with the board still empty and free slots: runs again and files at most 3 drafts.
  f.advance(1);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'planner runs again at 30 minutes while the board stays empty with free slots');
  assert.equal(f.createdPayloads.length, 6, 'second run files at most 3 more drafts');
  assert.ok(f.prompts[1]!.includes('GY-4100: Delivered yesterday'), 'second prompt still includes recently delivered work');
  assert.ok(f.prompts[1]!.includes('GY-4101: Closed planner draft'), 'second prompt still includes recently closed planner drafts');
});

test(`${proof} — with ready work the 2-hour cooldown is unchanged`, async () => {
  const f = await fixture({ work: [makeWork('GY-501')], workers: 4 });

  await f.cycle();
  assert.equal(f.prompts.length, 1, 'planner runs initially under low-water with one ready item');
  assert.equal(f.createdPayloads.length, 3, 'files at most 3 drafts');

  f.setWork(f.work().map(item => (item.key === 'GY-4301' ? { ...item, stage: 'done' as const } : item)));
  f.advance(30);
  await f.cycle();
  f.advance(89);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'no second run before 2 hours while ready work exists');

  f.advance(1);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'runs again once the 2-hour cooldown expires');
});

test(`${proof} — with releasable backlog work or no free builder slots the 2-hour cooldown is unchanged`, async () => {
  const releasable = makeWork('GY-502', {
    stage: 'backlog',
    ready: false,
    criteria: [{ id: 'AC-1', text: 'Ready to release', proofs: ['unit:x'] }],
  });
  const withReleasable = await fixture({ work: [releasable], workers: 4 });

  await withReleasable.cycle();
  assert.equal(withReleasable.prompts.length, 1, 'planner runs initially when readyCount is 0 and slots are free');

  withReleasable.setWork(withReleasable.work().map(item => (item.key === 'GY-4301' ? { ...item, stage: 'done' as const } : item)));
  withReleasable.advance(30);
  await withReleasable.cycle();
  withReleasable.advance(89);
  await withReleasable.cycle();
  assert.equal(withReleasable.prompts.length, 1, 'no second run before 2 hours while releasable work exists');

  withReleasable.advance(1);
  await withReleasable.cycle();
  assert.equal(withReleasable.prompts.length, 2, 'runs again at 2 hours with releasable work');

  // With no free builder slots after filing drafts: does not run at 30 minutes (or while slots stay full).
  const activeLease = { owner: 'worker-1', epoch: 1, expiresAt: new Date(start + 180 * minute).toISOString() };
  const fullSlots = await fixture({ work: [], workers: 2 });
  await fullSlots.cycle();
  assert.equal(fullSlots.prompts.length, 1, 'initial run on empty board with free slots');

  fullSlots.setWork([
    ...fullSlots.work(),
    makeWork('GY-601', { stage: 'build', lease: activeLease, sessions: [runningSession('w1:1')] }),
    makeWork('GY-602', { stage: 'build', lease: activeLease, sessions: [runningSession('w2:1')] }),
  ]);
  fullSlots.advance(30);
  await fullSlots.cycle();
  fullSlots.advance(90);
  await fullSlots.cycle();
  assert.equal(fullSlots.prompts.length, 1, 'no planner run while no builder slots are free');
});
