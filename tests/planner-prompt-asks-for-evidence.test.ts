import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerPrompt } from '../src/daemon/planner.js';
import { plannerCycleFixture } from './helpers/planner-fixture.js';

const proof = 'unit:planner-prompt-asks-for-evidence';
const start = Date.parse('2026-12-02T09:00:00Z');

function assertEvidenceInstructions(prompt: string) {
  assert.match(
    prompt,
    /shrink draft.*duplicated blocks.*line counts/i,
    `prompt must instruct that a shrink draft names the duplicated blocks with their line counts:\n${prompt}`,
  );
  assert.match(
    prompt,
    /fixture-migration draft.*multi-line literals.*removable lines/i,
    `prompt must instruct that a fixture-migration draft states the number of multi-line literals and removable lines:\n${prompt}`,
  );
  assert.match(
    prompt,
    /(?:do not file|not filed|skip).*under 30 removable lines/i,
    `prompt must instruct that drafts with under 30 removable lines are not filed:\n${prompt}`,
  );
}

test(`${proof} — plannerPrompt requires measured evidence for shrink and fixture-migration drafts and skips drafts under 30 removable lines`, () => {
  const prompt = plannerPrompt({
    brief: 'Keep the line fed.',
    flow6h: null,
    openTitles: ['GY-1: Existing item'],
    now: start,
  });

  assertEvidenceInstructions(prompt);

  // Existing instructions and sections remain intact.
  const lines = prompt.split('\n');
  assert.equal(lines[0], 'You are a headless planner session. Ready work is low or empty while builder slots are free.');
  assert.ok(lines.includes('Do NOT include criteria or release instructions; the Lead writes criteria and releases.'));
  assert.ok(lines.includes('For any deploy item, its criteria must prove the served SHA from the project\'s health or version route, not a merged config.'));
  assert.ok(lines.includes('Product brief:'));
  assert.ok(lines.includes('Keep the line fed.'));
  assert.ok(lines.includes('- GY-1: Existing item'));
});

test(`${proof} — planner cycle passes the measured-evidence instructions into the headless planner prompt`, async () => {
  const fixture = await plannerCycleFixture({
    label: 'planner-prompt-asks-for-evidence',
    repository: 'owner/planner-prompt-asks-for-evidence',
    start,
    workers: 2,
    brief: 'Keep the line fed.',
    plannerOutput: '[]',
  });

  await fixture.cycle();
  assert.equal(fixture.prompts.length, 1, 'launched one planner session');
  assertEvidenceInstructions(fixture.prompts[0]!);
});
