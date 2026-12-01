import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerPrompt } from '../src/daemon/planner.js';
import type { Work } from '../src/model.js';
import { makeWork as sharedMakeWork, plannerCycleFixture } from './helpers/planner-fixture.js';

const proof = 'integration:planner-sees-rejected';
const now = Date.parse('2026-11-26T14:30:00Z');
const hour = 60 * 60_000;
const day = 24 * hour;

const makeWork = (key: string, overrides: Partial<Work> = {}) =>
  sharedMakeWork(key, { stage: 'backlog', ready: false, criteria: [], ...overrides }, now - 2 * day);

test(`${proof} — planner prompt lists planner drafts closed in the last 7 days with their close reasons under their own heading`, async () => {
  const closedTitle = 'Parallelize trial fixtures';
  const closeReason = 'Already covered by shard splitting in GY-3880';

  // Direct plannerPrompt check with one closed planner draft.
  const direct = plannerPrompt({
    brief: 'Keep the line fed.',
    flow6h: null,
    slowestTrialFiles: [],
    openTitles: ['GY-3912: Keep worker leases warm'],
    closedDrafts: [`GY-3899: ${closedTitle} — ${closeReason}`],
  });
  assert.match(direct, /closed in the last (?:7|seven) days/i, 'prompt has its own heading for recently closed planner drafts');
  assert.ok(direct.includes(closedTitle), 'prompt includes closed draft title');
  assert.ok(direct.includes(closeReason), 'prompt includes close reason');

  // Full cycle -> plannerStep -> runPlanner check: includes <= 7d closed planner drafts,
  // excludes > 7d closed planner drafts and non-planner closed items.
  const work: Work[] = [
    makeWork('GY-3912', { title: 'Keep worker leases warm', stage: 'backlog', ready: false }),
    makeWork('GY-3899', {
      title: closedTitle,
      origin: 'planner',
      stage: 'done',
      stageEnteredAt: new Date(now - 2 * hour).toISOString(),
      closure: { kind: 'obsolete', reason: closeReason, ref: null, at: new Date(now - 2 * hour).toISOString(), by: 'lead', from: 'backlog' },
    }),
    makeWork('GY-3701', {
      title: 'Old closed planner draft past seven days',
      origin: 'planner',
      stage: 'done',
      stageEnteredAt: new Date(now - 8 * day).toISOString(),
      closure: { kind: 'obsolete', reason: 'Too old to matter', ref: null, at: new Date(now - 8 * day).toISOString(), by: 'lead', from: 'backlog' },
    }),
    makeWork('GY-3901', {
      title: 'Non-planner item closed recently',
      stage: 'done',
      stageEnteredAt: new Date(now - 1 * hour).toISOString(),
      closure: { kind: 'obsolete', reason: 'Operator closed manually', ref: null, at: new Date(now - 1 * hour).toISOString(), by: 'lead', from: 'backlog' },
    }),
  ];

  const f = await plannerCycleFixture({
    label: 'planner-sees-rejected',
    repository: 'owner/planner-sees-rejected',
    start: now - 45 * 60_000,
    brief: 'Keep the line fed.',
    work,
    plannerOutput: '[]',
    createWork: async () => ({ key: 'GY-4001' }),
  });

  f.advance(15);
  await f.cycle();
  const { prompts } = f;

  assert.equal(prompts.length, 1, 'planner ran once');
  const prompt = prompts[0]!;
  assert.match(prompt, /closed in the last (?:7|seven) days/i, 'cycle prompt has closed drafts heading');
  assert.ok(prompt.includes(`GY-3899: ${closedTitle}`), 'cycle prompt lists recently closed planner draft');
  assert.ok(prompt.includes(closeReason), 'cycle prompt includes close reason');
  assert.ok(!prompt.includes('GY-3701'), 'cycle prompt excludes planner drafts closed more than 7 days ago');
  assert.ok(!prompt.includes('GY-3901'), 'cycle prompt excludes non-planner closed items');
});
