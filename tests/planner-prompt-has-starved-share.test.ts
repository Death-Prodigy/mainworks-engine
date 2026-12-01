import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { plannerPrompt } from '../src/daemon/planner.js';
import { starvedShare } from '../src/daemon/supply-history.js';
import { emptyDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { flowNumbers, type FlowNumbers } from '../src/flow-numbers.js';
import { runPlanner } from '../src/master/planner.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';
import type { FlowReport } from '../src/server/flow.js';
import { makeWork, plannerCycleFixture } from './helpers/planner-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4494: the planner prompt includes the 6 h and 24 h starved shares from the same flow numbers
// lead status shows; the prompt is otherwise unchanged.
const proof = 'integration:planner-prompt-has-starved-share';
const minute = 60_000;

const line = (text: string, prefix: string) => text.split('\n').find(entry => entry.startsWith(prefix));

test(`${proof} — plannerPrompt includes 6 h and 24 h starved shares from flow numbers and renders — when null`, () => {
  const now = Date.parse('2026-12-01T10:00:00Z');
  const six = { ...flowNumbers([], 6, now), starvedShare: 0.6 } as FlowNumbers;
  const day = { ...flowNumbers([], 24, now), starvedShare: 0.25 } as FlowNumbers;

  const prompt = plannerPrompt({
    brief: 'Keep the line fed.',
    flow6h: six,
    flow24h: day,
    openTitles: ['GY-10: Keep work flowing'],
    now,
  });

  assert.equal(
    line(prompt, '6-hour flow: '),
    '6-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved 60%.',
  );
  assert.equal(
    line(prompt, '24-hour flow: '),
    '24-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved 25%.',
  );
  assert.equal(
    line(prompt, 'Rework causes (6h): '),
    'Rework causes (6h): review: 0, product review: 0, merge trial: 0, acceptance: 0, base moved: 0, red base: 0, lead: 0; top review reasons: none.',
  );

  // Zero starved share renders 0%, never —; null starvedShare renders —, never a false 0%.
  const zeroAndNull = plannerPrompt({
    brief: 'Keep the line fed.',
    flow6h: { ...flowNumbers([], 6, now), starvedShare: 0 } as FlowNumbers,
    flow24h: { ...flowNumbers([], 24, now), starvedShare: null } as FlowNumbers,
    openTitles: [],
    now,
  });
  assert.equal(
    line(zeroAndNull, '6-hour flow: '),
    '6-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved 0%.',
  );
  assert.equal(
    line(zeroAndNull, '24-hour flow: '),
    '24-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved —.',
  );

  // Unavailable flows stay unchanged.
  const unavailable = plannerPrompt({
    brief: 'Keep the line fed.',
    flow6h: null,
    flow24h: null,
    openTitles: [],
    now,
  });
  assert.equal(line(unavailable, '6-hour flow: '), '6-hour flow: unavailable.');
  assert.equal(line(unavailable, '24-hour flow: '), '24-hour flow: unavailable.');
});

test(`${proof} — planner cycle passes 6 h and 24 h starved shares from supplyHistory into the headless prompt`, async () => {
  const base = Date.now();
  const isoAgo = (minutes: number) => new Date(base - minutes * minute).toISOString();
  const stamp = new Date(base).toISOString();
  const work: Work[] = [
    makeWork('GY-10', { title: 'Keep work flowing', stage: 'test', stageEnteredAt: stamp, submission: { epoch: 1, pr: 7 } as any }, base),
  ];
  const report: FlowReport = {
    asOf: stamp,
    ageSeconds: 0,
    onboarding: [],
    attention: null,
    '6h': flowNumbers([], 6, base),
    '24h': flowNumbers([], 24, base),
    '7d': flowNumbers([], 168, base),
  };

  const f = await plannerCycleFixture({
    label: 'planner-prompt-has-starved-share-cycle',
    repository: 'owner/planner-prompt-has-starved-share',
    start: base,
    brief: 'Keep the line fed.',
    work,
    flow: async () => report,
    workSnapshot: true,
    plannerOutput: '[]',
    createWork: async () => ({ key: 'GY-4499' }),
  });

  // Seed supplyHistory before the cycle:
  // - >24 h: 1 starved reading (must be dropped by recordSupplyReading)
  // - 6..24 h: 4 readings (1 starved, 3 not starved)
  // - <6 h: 3 readings (1 starved, 2 not starved); the cycle itself appends 1 starved reading (0 ready, 4 free slots)
  // Resulting shares:
  // - 6 h: 2 / 4 = 0.50 (50%)
  // - 24 h: 3 / 8 = 0.375 -> rounds to 38%
  f.state.supplyHistory = [
    { at: isoAgo(26 * 60), inFlight: 0, ready: 0, freeSlots: 4 },
    { at: isoAgo(14 * 60), inFlight: 1, ready: 1, freeSlots: 2 },
    { at: isoAgo(12 * 60), inFlight: 4, ready: 4, freeSlots: 2 },
    { at: isoAgo(10 * 60), inFlight: 5, ready: 5, freeSlots: 2 },
    { at: isoAgo(8 * 60), inFlight: 4, ready: 1, freeSlots: 0 },
    { at: isoAgo(180), inFlight: 2, ready: 2, freeSlots: 1 },
    { at: isoAgo(120), inFlight: 4, ready: 4, freeSlots: 2 },
    { at: isoAgo(60), inFlight: 5, ready: 5, freeSlots: 2 },
  ];

  await f.cycle();
  assert.equal(f.prompts.length, 1, 'planner ran once');
  const prompt = f.prompts[0]!;
  assert.equal(starvedShare(f.state.supplyHistory, 6, base), 0.5);
  assert.equal(starvedShare(f.state.supplyHistory, 24, base), 0.375);
  assert.equal(
    line(prompt, '6-hour flow: '),
    '6-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved 50%.',
  );
  assert.equal(
    line(prompt, '24-hour flow: '),
    '24-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved 38%.',
  );
});

test(`${proof} — runPlanner reads persisted daemon supplyHistory when input omits starvedShare`, async () => {
  const dir = await temporaryDirectory('planner-prompt-has-starved-share-direct');
  const { root } = await gitRepo({ label: 'planner-prompt-has-starved-share-root' });
  const now = Date.now();
  const isoAgo = (minutes: number) => new Date(now - minutes * minute).toISOString();
  const stamp = new Date(now).toISOString();
  const config = masterConfigSchema.parse({
    version: 1,
    url: 'http://127.0.0.1:49999',
    repository: 'owner/planner-prompt-starved-direct',
    credentialFile: join(dir, 'coordinator.token'),
    cliPath: '/bin/graphyard',
    hostId: 'test-host',
    baseBranch: 'main',
    githubAppId: 1234,
    masterAgentName: 'master',
    workers: [
      { name: 'builder-1', mode: 'launch', principal: 'worker-1', agentName: 'builder-1', agentKind: 'codex', credentialFile: join(dir, 'worker-1.token') },
    ],
    run: { masterHeartbeatMinutes: 240 },
  });

  // 6h: 3/4 = 75%; 24h: 3/5 = 60%
  const state = emptyDaemonState(config);
  state.supplyHistory = [
    { at: isoAgo(10 * 60), inFlight: 5, ready: 5, freeSlots: 1 },
    { at: isoAgo(180), inFlight: 0, ready: 0, freeSlots: 1 },
    { at: isoAgo(120), inFlight: 1, ready: 1, freeSlots: 1 },
    { at: isoAgo(60), inFlight: 2, ready: 2, freeSlots: 1 },
    { at: isoAgo(10), inFlight: 4, ready: 4, freeSlots: 1 },
  ];
  await writeDaemonState(config, state);

  const report: FlowReport = {
    asOf: stamp,
    ageSeconds: 0,
    onboarding: [],
    attention: null,
    '6h': flowNumbers([], 6, now),
    '24h': flowNumbers([], 24, now),
    '7d': flowNumbers([], 168, now),
  };

  const prompts: string[] = [];
  await runPlanner(root, config, { brief: 'Keep the line fed.', openTitles: [] }, {
    flow: async () => report,
    workSnapshot: async () => ({ work: [], now: stamp }),
    growingSourceFiles: () => [],
    select: async () => ({
      account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
      health: null,
      skipped: [],
      release: async () => true,
    }),
    headless: async (_command, args, opts) => {
      prompts.push(opts.stdin ?? args.at(-1) ?? '');
      return '[]';
    },
    createWork: async () => ({ key: 'GY-4499' }),
  });

  assert.equal(prompts.length, 1, 'runPlanner launched one headless session');
  assert.equal(
    line(prompts[0]!, '6-hour flow: '),
    '6-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved 75%.',
  );
  assert.equal(
    line(prompts[0]!, '24-hour flow: '),
    '24-hour flow: 0.0 merges/h (0 merges), 0.0 attempts/h (0 attempts), first-pass yield —, trials 0, flaky 0 (—), reverts 0, starved 60%.',
  );
});
