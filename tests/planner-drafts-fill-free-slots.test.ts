import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlannerDrafts, plannerPrompt } from '../src/daemon/planner.js';
import { duplicateTitleCode, RefusedResponse } from '../src/model/refusal.js';
import { plannerCycleFixture } from './helpers/planner-fixture.js';

const proof = 'unit:planner-drafts-fill-free-slots';
const start = Date.parse('2026-12-02T06:00:00Z');

const makeDrafts = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    title: `Draft item ${i + 1}`,
    why: `Moves work forward for slot ${i + 1}.`,
    simplest: `Smallest change ${i + 1}.`,
  }));

test(`${proof} — prompt and parser ask for and keep min(freeSlots + 2, 8) valid drafts`, () => {
  const eightValid = JSON.stringify(makeDrafts(8));
  const tenValid = JSON.stringify(makeDrafts(10));

  // 6 free slots -> min(6 + 2, 8) = 8 drafts asked and 8 kept.
  const prompt6 = plannerPrompt({ brief: 'Keep the line fed.', flow6h: null, openTitles: [], now: start, freeSlots: 6 });
  assert.match(prompt6, /at most 8\b/i, `prompt for 6 free slots asks for at most 8:\n${prompt6}`);
  assert.match(prompt6, /0 to 8 objects/i, `prompt for 6 free slots asks for 0 to 8 objects:\n${prompt6}`);
  assert.equal(parsePlannerDrafts(eightValid, { freeSlots: 6 }).length, 8, '6 free slots keeps all 8 valid drafts');
  assert.equal(parsePlannerDrafts(tenValid, { freeSlots: 6 }).length, 8, '6 free slots caps 10 valid drafts at 8');

  // 1 free slot -> min(1 + 2, 8) = 3 drafts asked and 3 kept.
  const prompt1 = plannerPrompt({ brief: 'Keep the line fed.', flow6h: null, openTitles: [], now: start, freeSlots: 1 });
  assert.match(prompt1, /at most 3\b/i, `prompt for 1 free slot asks for at most 3:\n${prompt1}`);
  assert.match(prompt1, /0 to 3 objects/i, `prompt for 1 free slot asks for 0 to 3 objects:\n${prompt1}`);
  assert.equal(parsePlannerDrafts(eightValid, { freeSlots: 1 }).length, 3, '1 free slot keeps 3 of 8 valid drafts');

  // 8 and 12 free slots stay capped at 8; 4 free slots -> 6; 0 free slots -> 2.
  assert.equal(parsePlannerDrafts(tenValid, { freeSlots: 8 }).length, 8, '8 free slots caps at 8');
  assert.equal(parsePlannerDrafts(tenValid, { freeSlots: 12 }).length, 8, '12 free slots caps at 8');
  assert.equal(parsePlannerDrafts(eightValid, { freeSlots: 4 }).length, 6, '4 free slots keeps 6');
  assert.equal(parsePlannerDrafts(eightValid, { freeSlots: 0 }).length, 2, '0 free slots keeps 2');
});

test(`${proof} — full cycle passes freeSlots through plannerStep and runPlanner while preserving duplicate exclusion, cooldowns and Lead criteria`, async () => {
  // 6 free builder slots -> asks for 8, files 7 valid drafts when 1 is refused as duplicate (9th dropped by cap).
  let duplicateSeen = false;
  const sixSlots = await plannerCycleFixture({
    label: 'planner-drafts-fill-free-slots-6',
    repository: 'owner/planner-fill-slots',
    start,
    workers: 6,
    plannerOutput: JSON.stringify(makeDrafts(9)),
    nextNum: 7000,
    createWork: async payload => {
      if (payload.title === 'Draft item 2') {
        duplicateSeen = true;
        throw new RefusedResponse('duplicate title', 409, { code: duplicateTitleCode, error: 'duplicate title' });
      }
      return { key: `GY-${7000 + Math.floor(Math.random() * 1000)}` };
    },
  });

  await sixSlots.cycle();
  assert.equal(sixSlots.prompts.length, 1, 'launched one planner session');
  assert.match(sixSlots.prompts[0]!, /at most 8\b/i, 'cycle prompt asks for up to 8 drafts for 6 free slots');
  assert.equal(duplicateSeen, true, 'duplicate exclusion path exercised');
  assert.equal(sixSlots.createdPayloads.length, 8, 'attempted to file 8 drafts (9th dropped by cap)');
  for (const payload of sixSlots.createdPayloads) {
    assert.deepEqual(payload.criteria, [], 'drafts still leave criteria for the Lead');
  }
  assert.match(sixSlots.state.planner?.result ?? '', /Filed 7 draft\(s\):.*1 more proposal dropped as duplicates/, 'result reports 7 filed and 1 duplicate dropped');

  // Cooldown unchanged: another cycle inside 30 minutes does not launch again.
  sixSlots.advance(10);
  await sixSlots.cycle();
  assert.equal(sixSlots.prompts.length, 1, 'cooldown prevents re-running within 30 minutes');

  // 1 free builder slot -> asks for 3, files 3 of 8 drafts.
  const oneSlot = await plannerCycleFixture({
    label: 'planner-drafts-fill-free-slots-1',
    repository: 'owner/planner-fill-slots-1',
    start,
    workers: 1,
    plannerOutput: JSON.stringify(makeDrafts(8)),
    nextNum: 7100,
  });

  await oneSlot.cycle();
  assert.equal(oneSlot.prompts.length, 1, 'launched one planner session for 1 free slot');
  assert.match(oneSlot.prompts[0]!, /at most 3\b/i, 'cycle prompt asks for up to 3 drafts for 1 free slot');
  assert.equal(oneSlot.createdPayloads.length, 3, '1 free slot files 3 drafts');
});
