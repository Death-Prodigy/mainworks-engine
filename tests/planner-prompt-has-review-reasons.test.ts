import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { plannerPrompt } from '../src/daemon/planner.js';
import { flowNumbers, type FlowItem } from '../src/flow-numbers.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { runPlanner } from '../src/master/planner.js';
import type { Work } from '../src/model.js';
import type { FlowReport } from '../src/server/flow.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4422: the planner prompt includes the top review refusal reasons with counts for 6 h and 24 h
// from the same flow numbers lead status shows, and says none when there were no refusals.
const proof = 'integration:planner-prompt-has-review-reasons';
const minute = 60_000;
const tail = '. The verdict stands against the current head, so the item returns to a worker for the next round.';

const line = (text: string, prefix: string) => text.split('\n').find(entry => entry.startsWith(prefix));

function flowFixture(base: number) {
  const at = (minutesAgo: number) => new Date(base - minutesAgo * minute).toISOString();
  const review = (key: string, minutesAgo: number, blocking: string) => ({
    kind: 'rework',
    at: at(minutesAgo),
    binding: `sha${minutesAgo}:verdict:reviewer`,
    reason: `${key}: reviewer requested changes on sha${minutesAgo}: BLOCKING: ${blocking}${tail}`,
  });
  const items: FlowItem[] = [
    {
      key: 'GY-10',
      title: 'Recent review refusals',
      stage: 'build',
      stageEnteredAt: at(10),
      mergedAt: null,
      attempts: [],
      events: [
        review('GY-10', 30, 'src/a.ts:10 — AC-1 is not met: missing count'),
        review('GY-10', 90, 'src/b.ts:20 — criterion AC-2 unmet: wrong label'),
        review('GY-10', 120, 'tests/c.test.ts:5 — missing test for empty window'),
      ],
    },
    {
      key: 'GY-11',
      title: 'Older 24h review refusals',
      stage: 'build',
      stageEnteredAt: at(20),
      mergedAt: null,
      attempts: [],
      events: [
        review('GY-11', 500, 'tests/d.test.ts:12 — weakened assertion on status check'),
        review('GY-11', 600, 'tests/e.test.ts:18 — weakened assertion in proof test'),
      ],
    },
  ];
  return {
    six: flowNumbers(items, 6, base),
    day: flowNumbers(items, 24, base),
    week: flowNumbers(items, 168, base),
  };
}

test(`${proof} — includes 6 h and 24 h top review refusal reasons with counts and says none when empty`, () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const { six, day } = flowFixture(now);

  // Sanity check that flowNumbers produced distinct 6 h and 24 h review reasons.
  assert.deepEqual(six.reviewReasons, [
    { label: 'criterion unmet', count: 2 },
    { label: 'missing test', count: 1 },
  ]);
  assert.deepEqual(day.reviewReasons, [
    { label: 'criterion unmet', count: 2 },
    { label: 'weakened assertion', count: 2 },
    { label: 'missing test', count: 1 },
  ]);

  const prompt = plannerPrompt({
    brief: 'Cut rework at the source.',
    flow6h: six,
    flow24h: day,
    openTitles: ['GY-10: Recent review refusals'],
    now,
  });

  const rework6 = line(prompt, 'Rework causes (6h): ');
  const rework24 = line(prompt, 'Rework causes (24h): ');
  assert.ok(rework6, `missing 6h rework line:\n${prompt}`);
  assert.ok(rework24, `missing 24h rework line:\n${prompt}`);

  assert.equal(
    rework6,
    'Rework causes (6h): review: 3, product review: 0, merge trial: 0, acceptance: 0, base moved: 0, red base: 0, lead: 0; top review reasons: criterion unmet (2), missing test (1).',
  );
  assert.equal(
    rework24,
    'Rework causes (24h): review: 5, product review: 0, merge trial: 0, acceptance: 0, base moved: 0, red base: 0, lead: 0; top review reasons: criterion unmet (2), weakened assertion (2), missing test (1).',
  );

  // When there were no review refusals in a window, the prompt says none.
  const emptySix = flowNumbers([], 6, now);
  const emptyDay = flowNumbers([], 24, now);
  const emptyPrompt = plannerPrompt({
    brief: 'Cut rework at the source.',
    flow6h: emptySix,
    flow24h: emptyDay,
    openTitles: ['GY-10: Recent review refusals'],
    now,
  });

  assert.equal(
    line(emptyPrompt, 'Rework causes (6h): '),
    'Rework causes (6h): review: 0, product review: 0, merge trial: 0, acceptance: 0, base moved: 0, red base: 0, lead: 0; top review reasons: none.',
  );
  assert.equal(
    line(emptyPrompt, 'Rework causes (24h): '),
    'Rework causes (24h): review: 0, product review: 0, merge trial: 0, acceptance: 0, base moved: 0, red base: 0, lead: 0; top review reasons: none.',
  );

  // Unavailable flows stay unchanged.
  const unavailablePrompt = plannerPrompt({
    brief: 'Cut rework at the source.',
    flow6h: null,
    flow24h: null,
    openTitles: [],
    now,
  });
  assert.equal(line(unavailablePrompt, 'Rework causes (6h): '), 'Rework causes (6h): unavailable.');
  assert.equal(line(unavailablePrompt, 'Rework causes (24h): '), 'Rework causes (24h): unavailable.');
});

test(`${proof} — planner cycle passes 6 h and 24 h review refusal reasons from lead status flow into the headless prompt`, async () => {
  const base = Date.now();
  const { six, day, week } = flowFixture(base);
  const stamp = new Date(base).toISOString();
  const directory = await temporaryDirectory('planner-prompt-has-review-reasons');
  const workers: WorkerProfile[] = Array.from({ length: 2 }, (_, i) => ({
    name: `w${i + 1}`,
    principal: `worker-${i + 1}`,
    agentName: `agent-w${i + 1}`,
    mode: 'launch',
    kind: 'claude',
    credentialFile: `/outside/w${i + 1}.token`,
    agentArgs: [],
    environment: {},
  } as unknown as WorkerProfile));
  const config: MasterConfig = masterConfigSchema.parse({
    version: 1,
    url: 'https://mainworks.example',
    repository: 'owner/planner-prompt-has-review-reasons',
    credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/mainworks',
    hostId: 'planner-host',
    baseBranch: 'main',
    githubAppId: 1234,
    masterAgentName: 'master',
    workers,
  });
  const main = bootstrapGate('owner/planner-prompt-has-review-reasons', 'main-tip');
  main.diagnosticsAt = stamp;
  main.diagnosticsRun = { at: stamp, outcome: 'passed', reason: null };
  await writeGateRecord(gateRecordPath(directory), main);

  const work: Work[] = [
    workFixture({ key: 'GY-10', title: 'Recent review refusals', stage: 'test', stageEnteredAt: stamp, submission: { epoch: 1, pr: 7 } }),
  ];
  const state = emptyDaemonState(config);
  state.lock = { id: 'lock', pid: 1, host: 'planner-host', startedAt: stamp, heartbeatAt: stamp };
  state.projectMemory.brief = { markdown: 'Cut rework at the source.', updatedAt: stamp, by: 'lead', why: 'seed', history: [] };
  const report: FlowReport = { asOf: stamp, ageSeconds: 0, onboarding: [], attention: null, '6h': six, '24h': day, '7d': week };

  const prompts: string[] = [];
  const effects: DaemonEffects = {
    snapshot: async () => ({ work, now: stamp }),
    agents: () => [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }],
    credentials: async () => Object.fromEntries(workers.map(w => [w.name, { available: true, reason: null }])),
    closeSession: () => {},
    persist: async () => {},
    dispatch: async () => ({ pane: 'p1', epoch: 1 }),
    masterSession: {
      wake: async () => {},
      launch: async () => ({ agentName: 'master', pane: 'pM', runtime: 'codex', account: 'a', session: 's' }),
    },
    planner: input =>
      runPlanner(directory, config, input, {
        flow: async () => report,
        workSnapshot: async () => ({ work, now: stamp }),
        select: async () => ({
          account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
          health: null,
          skipped: [],
          release: async () => true,
        }),
        headless: async (_command, args, options) => {
          prompts.push(options.stdin ?? args.at(-1) ?? '');
          return '[]';
        },
        createWork: async () => ({ key: 'GY-4500' }),
      }),
  };

  await runCycle(config, state, effects, () => base);

  assert.equal(prompts.length, 1, 'planner ran once');
  const prompt = prompts[0]!;
  assert.equal(
    line(prompt, 'Rework causes (6h): '),
    'Rework causes (6h): review: 3, product review: 0, merge trial: 0, acceptance: 0, base moved: 0, red base: 0, lead: 0; top review reasons: criterion unmet (2), missing test (1).',
  );
  assert.equal(
    line(prompt, 'Rework causes (24h): '),
    'Rework causes (24h): review: 5, product review: 0, merge trial: 0, acceptance: 0, base moved: 0, red base: 0, lead: 0; top review reasons: criterion unmet (2), weakened assertion (2), missing test (1).',
  );
});
