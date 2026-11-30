import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { emptyDaemonState, daemonStatePath } from '../src/daemon/state.js';
import { plannerStep } from '../src/daemon/planner.js';
import { stallAlarmKey } from '../src/daemon/stall-alarm.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import type { Work } from '../src/model.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'integration:planner-waits-on-own-drafts';
const start = Date.parse('2026-11-30T15:00:00Z');
const minute = 60_000;

function makeWork(key: string, overrides: Partial<Work> = {}): Work {
  const createdAt = new Date(start - 180 * minute).toISOString();
  return {
    id: `id-${key}`,
    key,
    title: `Work ${key}`,
    stage: 'backlog',
    ready: false,
    epoch: 0,
    revision: 1,
    policyRevision: 1,
    priority: 1,
    type: 'feature',
    criteria: [],
    dependencies: [],
    evidence: [],
    gates: [],
    workspaces: [],
    sessions: [],
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  } as unknown as Work;
}

function plannerDraft(key: string, overrides: Partial<Work> = {}): Work {
  return makeWork(key, {
    title: `Planner draft ${key}`,
    origin: 'planner',
    stage: 'backlog',
    ready: false,
    criteria: [],
    ...overrides,
  });
}

function workerProfiles(count: number): WorkerProfile[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `w${i + 1}`,
    principal: `worker-${i + 1}`,
    agentName: `agent-w${i + 1}`,
    mode: 'launch',
    kind: 'claude',
    credentialFile: `/outside/w${i + 1}.token`,
    agentArgs: [],
    environment: {},
  } as unknown as WorkerProfile));
}

async function makeConfig(overrides: Partial<MasterConfig['run']> = {}) {
  const directory = await temporaryDirectory('planner-waits-on-own-drafts');
  await mkdir(join(directory, '.graphyard'), { recursive: true });
  return masterConfigSchema.parse({
    version: 1,
    url: 'https://graphyard.example',
    repository: 'owner/planner-waits-on-own-drafts',
    credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/graphyard',
    hostId: 'planner-host',
    baseBranch: 'main',
    githubAppId: 1234,
    masterAgentName: 'master',
    workers: workerProfiles(4),
    run: overrides,
  });
}

function runPlannerStep(config: MasterConfig, work: Work[], options: { alarmMinutes?: number; clock?: number } = {}) {
  const clock = options.clock ?? start;
  const state = emptyDaemonState(config);
  if (options.alarmMinutes !== undefined) {
    state.actions[stallAlarmKey] = {
      kind: 'attention',
      work: null,
      principal: null,
      state: 'failed',
      detail: 'Stall: empty board',
      attempts: 1,
      epoch: null,
      cycle: 1,
      at: new Date(clock - options.alarmMinutes * minute).toISOString(),
      since: new Date(clock - options.alarmMinutes * minute).toISOString(),
    };
  }
  let launches = 0;
  const tasks: Promise<void>[] = [];
  const launcher = {
    busy: () => false,
    submit: (_key: string, _resources: readonly string[], fn: () => Promise<void>) => {
      tasks.push(fn());
      return true;
    },
  };
  plannerStep(
    {
      config,
      state,
      effects: {
        persist: async () => {},
        planner: async () => {
          launches += 1;
          return { filed: ['GY-9999'], result: 'Filed 1 draft' };
        },
      } as any,
      snapshot: { work, now: new Date(clock).toISOString() },
      clock,
      launcher: launcher as any,
      log: () => {},
    },
    { freeSlots: 4, releasableCount: 0 },
  );
  return {
    wait: () => Promise.all(tasks),
    launches: () => launches,
  };
}

test(`${proof} — plannerStep launches nothing while three or more open planner drafts await criteria, and launches once fewer than three wait`, async () => {
  const config = await makeConfig();

  // Three unreleased planner drafts awaiting criteria with free slots, nothing ready, and empty-board alarm standing >= 30m -> no launch.
  const threeWaiting = [
    plannerDraft('GY-4391'),
    plannerDraft('GY-4392'),
    plannerDraft('GY-4393'),
  ];
  const withThree = runPlannerStep(config, threeWaiting, { alarmMinutes: 45 });
  await withThree.wait();
  assert.equal(withThree.launches(), 0, 'plannerStep must not launch while three open planner drafts await criteria');

  // Four waiting -> still no launch.
  const withFour = runPlannerStep(config, [...threeWaiting, plannerDraft('GY-4394')], { alarmMinutes: 45 });
  await withFour.wait();
  assert.equal(withFour.launches(), 0, 'plannerStep must not launch while four open planner drafts await criteria');

  // Two open planner drafts awaiting criteria (plus one closed draft, one draft with criteria, and one non-planner draft without criteria) -> launches.
  const twoWaiting = [
    plannerDraft('GY-4391'),
    plannerDraft('GY-4392'),
    plannerDraft('GY-4393', { stage: 'done' }),
    plannerDraft('GY-4394', { criteria: [{ id: 'AC-1', text: 'Sharpened', proofs: ['unit:x'] }] }),
    makeWork('GY-4395', { origin: undefined, criteria: [], ready: false }),
  ];
  const withTwo = runPlannerStep(config, twoWaiting, { alarmMinutes: 45 });
  await withTwo.wait();
  assert.equal(withTwo.launches(), 1, 'plannerStep launches once fewer than three open planner drafts await criteria');
});

test(`${proof} — lead status planner line shows how many drafts await criteria`, async () => {
  const config = await makeConfig();
  const state = emptyDaemonState(config);
  await writeFile(daemonStatePath(config), JSON.stringify(state));
  const { root } = await gitRepo({ label: 'planner-waits-status' });
  const run = async (command: string, args: string[]) =>
    isHerdrCommand(command)
      ? herdrSubcommand(args)[1] === 'list'
        ? JSON.stringify({ agents: [] })
        : ''
      : `${'c'.repeat(40)}\n`;

  const readStatus = (work: Work[], cfg = config) =>
    masterStatusReport(
      root,
      cfg,
      (async (path: string) => (path === 'work-snapshot' ? { work, now: new Date(start).toISOString() } : { messages: [] })) as any,
      run,
    );

  // Three open planner drafts awaiting criteria, plus non-matching items -> count is 3.
  const threeReport = await readStatus([
    plannerDraft('GY-4391'),
    plannerDraft('GY-4392'),
    plannerDraft('GY-4393'),
    plannerDraft('GY-4394', { stage: 'done' }),
    plannerDraft('GY-4395', { criteria: [{ id: 'AC-1', text: 'Has criteria', proofs: ['unit:x'] }] }),
    makeWork('GY-4396', { origin: undefined, criteria: [], ready: false }),
  ]);
  assert.equal((threeReport.planner as any).on, true);
  assert.equal((threeReport.planner as any).draftsAwaitingCriteria, 3, 'lead status planner line counts open planner drafts awaiting criteria');

  // Zero drafts awaiting criteria -> count is 0.
  const zeroReport = await readStatus([]);
  assert.equal((zeroReport.planner as any).draftsAwaitingCriteria, 0, 'lead status planner line shows 0 when no drafts await criteria');

  // Planner off still shows drafts awaiting criteria.
  const offConfig = await makeConfig({
    planner: { enabled: false, by: 'lead-operator', at: new Date(start).toISOString() },
  });
  await writeFile(daemonStatePath(offConfig), JSON.stringify(emptyDaemonState(offConfig)));
  const offReport = await readStatus([plannerDraft('GY-4391'), plannerDraft('GY-4392')], offConfig);
  assert.equal((offReport.planner as any).on, false);
  assert.equal((offReport.planner as any).draftsAwaitingCriteria, 2, 'lead status planner line counts drafts awaiting criteria even when planner is off');
});
