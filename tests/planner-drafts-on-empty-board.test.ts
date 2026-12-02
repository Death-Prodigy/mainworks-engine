import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daemonEffects } from '../src/daemon/effects.js';
import { stallAlarmKey } from '../src/daemon/stall-alarm.js';
import { runPlanner } from '../src/master/planner.js';
import type { FlowReport } from '../src/server/flow.js';
import type { Work } from '../src/model.js';
import { recordTrialTimings } from '../src/merge-writer/trial-timings.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, plannerMasterStatus } from './helpers/planner-fixture.js';

const proof = 'integration:planner-drafts-on-empty-board';
const start = Date.parse('2026-11-25T08:00:00Z');

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);

const sampleFlow: FlowReport = {
  asOf: new Date(start).toISOString(),
  ageSeconds: 12,
  onboarding: [],
  attention: null,
  '6h': {
    hours: 6,
    attempts: 18,
    attemptsPerHour: 3,
    merges: 12,
    mergesPerHour: 2,
    firstPassYield: 0.67,
    rework: { review: 2, 'product review': 1, 'merge trial': 4, acceptance: 0, 'base moved': 3, 'red base': 1, lead: 0 }, reviewReasons: [], flakyChecks: [], trialFailures: [],
    stations: {
      ready: { median: 2, p90: 5, samples: 12, oldest: { key: 'GY-1', title: 'Old', minutes: 5, waiting: false } },
      build: { median: 14, p90: 28, samples: 12, oldest: { key: 'GY-1', title: 'Old', minutes: 28, waiting: false } },
      review: { median: 4, p90: 9, samples: 12, oldest: { key: 'GY-1', title: 'Old', minutes: 9, waiting: false } },
      'test queue': { median: 6, p90: 15, samples: 12, oldest: { key: 'GY-1', title: 'Old', minutes: 15, waiting: false } },
      'merge trial': { median: 8, p90: 14, samples: 12, oldest: { key: 'GY-1', title: 'Old', minutes: 14, waiting: false } },
      acceptance: null,
      'waiting for sign-off': null,
      'waiting for the merge writer': null,
      merge: null,
      live: null,
    },
    trials: 16,
    flaky: 2,
    flakyRate: 0.125,
    reverts: 0,
    revertRate: 0,
  },
  '24h': {
    hours: 24, attempts: 40, attemptsPerHour: 1.7, merges: 30, mergesPerHour: 1.25, firstPassYield: 0.75,
    rework: { review: 3, 'product review': 1, 'merge trial': 5, acceptance: 0, 'base moved': 4, 'red base': 1, lead: 0 }, reviewReasons: [], flakyChecks: [], trialFailures: [],
    stations: { ready: null, build: null, review: null, 'test queue': null, 'merge trial': null, acceptance: null, 'waiting for sign-off': null, 'waiting for the merge writer': null, merge: null, live: null },
    trials: 35, flaky: 2, flakyRate: 0.057, reverts: 0, revertRate: 0,
  },
  '7d': {
    hours: 168, attempts: 200, attemptsPerHour: 1.2, merges: 150, mergesPerHour: 0.9, firstPassYield: 0.75,
    rework: { review: 10, 'product review': 2, 'merge trial': 20, acceptance: 1, 'base moved': 15, 'red base': 2, lead: 0 }, reviewReasons: [], flakyChecks: [], trialFailures: [],
    stations: { ready: null, build: null, review: null, 'test queue': null, 'merge trial': null, acceptance: null, 'waiting for sign-off': null, 'waiting for the merge writer': null, merge: null, live: null },
    trials: 180, flaky: 5, flakyRate: 0.028, reverts: 1, revertRate: 0.007,
  },
};

const sampleBrief = '## Problem\nKeep the line fed overnight without manual drafting.\n## What success looks like\n4 to 6 merged changes an hour.';

const defaultOutput = JSON.stringify([
  { title: 'Speed up slow trial test A', why: 'Cuts merge trial wait for every PR.', simplest: 'Split the slow test fixture.', criteria: [{ id: 'AC-1', text: 'Should be stripped', proofs: ['unit:x'] }] },
  { title: 'Reduce base-moved rework', why: 'Improves first-pass yield for builders.', simplest: 'Auto-sync before trial starts.' },
  { title: 'Fix flaky review timeout', why: 'Stops review retries from stalling merges.', simplest: 'Raise the idle probe grace by 10s.' },
  { title: 'Fourth draft within 6-draft cap', why: 'Feeds the fourth free slot.', simplest: 'Smallest change four.' },
  { title: 'Fifth draft within 6-draft cap', why: 'Builds a buffer of ready work.', simplest: 'Smallest change five.' },
  { title: 'Sixth draft within 6-draft cap', why: 'Completes the min(freeSlots + 2, 8) cap.', simplest: 'Smallest change six.' },
  { title: 'Seventh draft over the cap', why: 'Must not be filed.', simplest: 'Dropped by min(4 + 2, 8) = 6 cap.' },
]);

async function fixture(options: {
  work?: Work[];
  workers?: number;
  plannerOutput?: string;
  createWork?: (payload: Record<string, unknown>) => Promise<{ key?: string } | null>;
} = {}) {
  const f = await plannerCycleFixture({
    label: 'planner-drafts-empty-board',
    repository: 'owner/planner-drafts',
    start,
    brief: sampleBrief,
    flow: async () => sampleFlow,
    plannerOutput: options.plannerOutput ?? defaultOutput,
    nextNum: 4000,
    work: options.work,
    workers: options.workers,
    createWork: options.createWork,
  });
  // GY-3838, GY-4297: the planner reads the critical-path files from stored trial timings.
  const files = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((name, index) => [`tests/${name}.test.ts`, (index + 1) * 1000]));
  await recordTrialTimings(f.directory, {
    at: new Date().toISOString(),
    run: 'merge trial',
    commit: 'a'.repeat(40),
    files,
    lastShard: { shard: 1, machine: 'local', durationMs: 21_000, files },
  });
  return f;
}

const status = plannerMasterStatus;

test(`${proof} — empty board with free builder slots launches one planner session with brief, 6h flow, rework causes and 5 slowest trial test files; files at most min(freeSlots + 2, 8) unreleased drafts with why/simplest and no criteria; listed in master status attention`, async () => {
  const f = await fixture({ work: [], workers: 4 });

  // At 15 min: empty-board alarm raises and the low-water trigger launches one planner session immediately.
  f.advance(15);
  await f.cycle();
  assert.ok(f.state.actions[stallAlarmKey]?.detail, 'empty-board alarm is raised at 15 min');
  assert.equal(f.prompts.length, 1, 'launches one planner session on an empty board with free slots');

  const prompt = f.prompts[0]!;
  assert.ok(prompt.includes('Keep the line fed overnight without manual drafting.'), 'prompt contains the product brief');
  assert.match(prompt, /2\.0\s*merges\/h|merges.*12/i, 'prompt contains 6-hour flow numbers');
  assert.match(prompt, /merge trial:\s*4/i, 'prompt contains rework causes');
  assert.match(prompt, /base moved:\s*3/i, 'prompt contains rework causes');
  const testFileMatches = prompt.match(/tests\/[\w./-]+\.test\.ts/g) ?? [];
  assert.ok(new Set(testFileMatches).size >= 5, `prompt names the five slowest trial test files (found ${new Set(testFileMatches).size})`);

  // Cap of min(4 + 2, 8) = 6, each with why and simplest, reason for operator-agent mutation, no criteria, left unreleased.
  assert.equal(f.createdPayloads.length, 6, 'files at most six items for four free slots despite seven returned');
  for (const payload of f.createdPayloads) {
    assert.ok(typeof payload.reason === 'string' && payload.reason.trim().length > 0, 'planner draft create body includes a non-empty reason');
  }
  const drafts = f.work();
  assert.equal(drafts.length, 6);
  for (const draft of drafts) {
    assert.ok(draft.why && draft.why.length > 0, `${draft.key} has why`);
    assert.ok(draft.simplest && draft.simplest.length > 0, `${draft.key} has simplest`);
    assert.deepEqual(draft.criteria, [], `${draft.key} has no criteria`);
    assert.equal(draft.ready, false, `${draft.key} is left unreleased`);
    assert.equal(draft.stage, 'backlog', `${draft.key} stays in backlog`);
  }

  // AC-2: master status lists the planner drafts awaiting the Lead under attention with their keys.
  const report = await status(f.config, f.state, drafts);
  for (const draft of drafts) {
    const entry = report.attention.find(item => item.subject === draft.key || item.text.includes(draft.key));
    assert.ok(entry, `master status attention lists planner draft ${draft.key}`);
    assert.match(`${entry!.text} ${entry!.next}`, /criteria|requirements|close/i, `attention guides Lead to write criteria or close ${draft.key}`);
  }

  // Once the Lead writes criteria on one draft and closes another, only the remaining draft stays in planner attention.
  const updated = [
    { ...drafts[0]!, criteria: [{ id: 'AC-1', text: 'Lead wrote criteria', proofs: ['unit:a'] }] },
    { ...drafts[1]!, stage: 'done' as const },
    drafts[2]!,
  ];
  const afterLead = await status(f.config, f.state, updated);
  assert.equal(afterLead.attention.some(item => item.subject === drafts[0]!.key), false, 'draft with criteria leaves attention');
  assert.equal(afterLead.attention.some(item => item.subject === drafts[1]!.key), false, 'closed draft leaves attention');
  assert.equal(afterLead.attention.some(item => item.subject === drafts[2]!.key), true, 'remaining draft stays in attention');

  // Within the 30-minute empty-board cooldown after filing planner drafts: no second planner launch.
  f.advance(29);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'no second planner launch within 30 minutes on an empty board');
});

test(`${proof} — no planner launch when four ready items exist`, async () => {
  const f = await fixture({ work: [makeWork('GY-500'), makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503')], workers: 4 });
  f.advance(60);
  await f.cycle();
  assert.equal(f.prompts.length, 0, 'no planner launch when four ready items exist');
  assert.equal(f.createdPayloads.length, 0, 'no draft filed when four ready items exist');
});

test(`${proof} — no planner launch when no operator-agent is configured`, async () => {
  const f = await fixture({ work: [], workers: 4 });
  const prodEffects = daemonEffects(process.cwd(), f.config, {
    snapshot: async () => ({ work: [], now: new Date(start).toISOString() }),
    mutate: async () => ({}),
  });
  assert.equal(prodEffects.planner, undefined, 'production effects omit planner when operatorAgent is not configured');

  let headlessCalled = false;
  const outcome = await runPlanner(process.cwd(), f.config, { brief: sampleBrief, openTitles: [] }, {
    headless: async () => { headlessCalled = true; return '[]'; },
    select: async () => { throw new Error('should not select an account without createWork'); },
  });
  assert.equal(headlessCalled, false, 'runPlanner does not launch a headless session without createWork');
  assert.ok('skipped' in outcome, 'runPlanner reports skipped without createWork');
});

test(`${proof} — refused create backs off instead of relaunching every 30 minutes`, async () => {
  const f = await fixture({
    work: [],
    workers: 4,
    createWork: async () => {
      throw new Error('Mainworks refused work (400): Operator-agent mutations require a reason');
    },
  });

  // Initial planner launch runs on the empty board with free slots and fails on refused create.
  f.advance(15);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'initial planner launch runs on empty board with free slots');
  assert.equal(f.state.planner?.failures, 1);
  assert.ok(f.state.planner?.nextAt, 'refused create records a backoff nextAt');

  // 30, 60, and 119 minutes later: must NOT relaunch.
  f.advance(30);
  await f.cycle();
  f.advance(30);
  await f.cycle();
  f.advance(59);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'does not relaunch during 2-hour backoff after first refusal');

  // At 120 minutes after first refusal: retries once and backs off 4 hours on second refusal.
  f.advance(1);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'retries after 2-hour backoff expires');
  assert.equal(f.state.planner?.failures, 2);

  // 239 minutes later: still within 4-hour backoff.
  f.advance(239);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'doubles backoff to 4 hours after second consecutive refusal');
});
