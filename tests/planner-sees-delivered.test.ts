import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerPrompt } from '../src/daemon/planner.js';
import { recordTestSelection, readTestSelections, testSelectionSummary } from '../src/merge-writer/test-selection.js';
import type { Work } from '../src/model.js';
import { makeWork as sharedMakeWork, plannerCycleFixture } from './helpers/planner-fixture.js';

const proof = 'integration:planner-sees-delivered';
const now = Date.parse('2026-11-25T14:30:00Z');
const hour = 60 * 60_000;
const day = 24 * hour;

const makeWork = (key: string, overrides: Partial<Work> = {}) =>
  sharedMakeWork(key, { stage: 'backlog', ready: false, criteria: [], ...overrides }, now - 2 * day);

test(`${proof} — planner prompt lists items delivered in the last 7 days under their own heading beside open items and labels testSelection shares of reachable and of all tests`, async () => {
  const f = await plannerCycleFixture({
    label: 'planner-sees-delivered',
    repository: 'owner/planner-sees-delivered',
    start: now - 45 * 60_000,
    brief: 'Keep the line fed.',
    plannerOutput: '[]',
    createWork: async () => ({ key: 'GY-4001' }),
  });
  await recordTestSelection(f.directory, { selected: 6, reachable: 8, all: 12, key: 'GY-3838', files: ['tests/a.test.ts'] });
  const selection = testSelectionSummary(readTestSelections(f.directory));
  assert.deepEqual(selection, { trials: 1, medianShareSelected: '75%', medianShareOfAllSelected: '50%', medianShareOfAll: { before: '50%', after: null } });

  // Direct plannerPrompt check with delivered items and testSelection.
  const direct = plannerPrompt({
    brief: 'Keep the line fed.',
    flow6h: null,
    slowestTrialFiles: [],
    testSelection: selection,
    openTitles: ['GY-3841: Wait on sshd stderr'],
    deliveredTitles: ['GY-3838: Record per-file trial test timings'],
  });
  assert.ok(direct.includes('Currently open items'), 'prompt has open items heading');
  assert.ok(direct.includes('GY-3841: Wait on sshd stderr'), 'prompt lists open item');
  assert.match(direct, /delivered in the last (?:7|seven) days/i, 'prompt has its own heading for recently delivered items');
  assert.ok(direct.includes('GY-3838: Record per-file trial test timings'), 'prompt lists delivered item key and title');
  assert.match(direct, /75%\s+of reachable/i, 'prompt labels median selection share of reachable tests');
  assert.match(direct, /50%\s+of all tests/i, 'prompt labels median selection share of all tests');

  // Full cycle -> plannerStep -> runPlanner check: includes <= 7d delivered, excludes > 7d delivered and closed items.
  const work: Work[] = [
    makeWork('GY-3841', { title: 'Wait on sshd stderr', stage: 'backlog', ready: false }),
    makeWork('GY-3838', {
      title: 'Record per-file trial test timings',
      stage: 'done',
      stageEnteredAt: new Date(now - 3 * hour).toISOString(),
      delivery: { mergedAt: new Date(now - 3 * hour).toISOString(), mergeSha: 'a'.repeat(40), authorizationRevision: 1 },
    }),
    makeWork('GY-3700', {
      title: 'Old delivered item past seven days',
      stage: 'done',
      stageEnteredAt: new Date(now - 8 * day).toISOString(),
      delivery: { mergedAt: new Date(now - 8 * day).toISOString(), mergeSha: 'c'.repeat(40), authorizationRevision: 1 },
    }),
    makeWork('GY-3842', {
      title: 'Closed duplicate not delivered',
      stage: 'done',
      stageEnteredAt: new Date(now - 1 * hour).toISOString(),
      closure: { kind: 'duplicate', reason: 'Duplicate of GY-3838', at: new Date(now - 1 * hour).toISOString(), by: 'lead', ref: 'GY-3838' } as Work['closure'],
    }),
  ];
  f.setWork(work);

  // Low-water / empty-board trigger launches the planner on the first cycle with free slots.
  f.advance(15);
  await f.cycle();
  const { prompts } = f;

  assert.equal(prompts.length, 1, 'planner ran once');
  const prompt = prompts[0]!;
  assert.ok(prompt.includes('GY-3841: Wait on sshd stderr'), 'cycle prompt lists open item');
  assert.match(prompt, /delivered in the last (?:7|seven) days/i, 'cycle prompt has delivered heading');
  assert.ok(prompt.includes('GY-3838: Record per-file trial test timings'), 'cycle prompt lists recently delivered item');
  assert.ok(!prompt.includes('GY-3700'), 'cycle prompt excludes items delivered more than 7 days ago');
  assert.ok(!prompt.includes('GY-3842'), 'cycle prompt excludes closed non-delivered items');
  assert.match(prompt, /75%\s+of reachable/i, 'cycle prompt states selection share of reachable');
  assert.match(prompt, /50%\s+of all tests/i, 'cycle prompt states selection share of all tests');
});
