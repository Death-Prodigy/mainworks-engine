import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { emptyDaemonState } from '../src/daemon/state.js';
import { plannerStep } from '../src/daemon/planner.js';
import { stallAlarmKey } from '../src/daemon/stall-alarm.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { makeWork as sharedMakeWork, plannerMasterConfig, plannerMasterStatus } from './helpers/planner-fixture.js';

const proof = 'integration:planner-waits-on-own-drafts';
const start = Date.parse('2026-11-30T15:00:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}) =>
  sharedMakeWork(key, { stage: 'backlog', ready: false, criteria: [], ...overrides }, start - 180 * minute);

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

async function makeConfig(overrides: Partial<MasterConfig['run']> = {}) {
  const directory = await temporaryDirectory('planner-waits-on-own-drafts');
  await mkdir(join(directory, '.graphyard'), { recursive: true });
  return plannerMasterConfig(directory, {
    repository: 'owner/planner-waits-on-own-drafts',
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
  const readStatus = (work: Work[], cfg = config) =>
    plannerMasterStatus(cfg, emptyDaemonState(cfg), work, start);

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
  const offReport = await readStatus([plannerDraft('GY-4391'), plannerDraft('GY-4392')], offConfig);
  assert.equal((offReport.planner as any).on, false);
  assert.equal((offReport.planner as any).draftsAwaitingCriteria, 2, 'lead status planner line counts drafts awaiting criteria even when planner is off');
});
