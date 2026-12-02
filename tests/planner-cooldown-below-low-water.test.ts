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
import { makeWork as sharedMakeWork, plannerMasterConfig } from './helpers/planner-fixture.js';

const proof = 'unit:planner-cooldown-below-low-water';
const start = Date.parse('2026-12-02T01:36:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}, at = start - 180 * minute) =>
  sharedMakeWork(key, overrides, at);

function readyItems(count: number): Work[] {
  return Array.from({ length: count }, (_, i) => makeWork(`GY-450${i + 1}`, { stage: 'ready', ready: true }));
}

function lastDraft(minutesAgo: number, overrides: Partial<Work> = {}): Work {
  const at = start - minutesAgo * minute;
  return makeWork(
    'GY-4590',
    {
      title: 'Previous planner draft',
      origin: 'planner',
      stage: 'done',
      ready: false,
      criteria: [],
      ...overrides,
    },
    at,
  );
}

async function makeConfig() {
  const directory = await temporaryDirectory('planner-cooldown-below-low-water');
  await mkdir(join(directory, '.graphyard'), { recursive: true });
  return plannerMasterConfig(directory, {
    repository: 'owner/planner-cooldown-below-low-water',
    workers: 4,
  });
}

function runStep(
  config: MasterConfig,
  work: Work[],
  options: {
    freeSlots?: number;
    releasableCount?: number;
    lastFiledMinutesAgo?: number;
    alarmMinutes?: number;
  } = {},
) {
  const state = emptyDaemonState(config);
  if (options.lastFiledMinutesAgo !== undefined) {
    const at = new Date(start - options.lastFiledMinutesAgo * minute).toISOString();
    state.planner = { at, filedAt: at, result: 'Filed 1 draft', failures: 0, nextAt: null };
  }
  if (options.alarmMinutes !== undefined) {
    const at = new Date(start - options.alarmMinutes * minute).toISOString();
    state.actions[stallAlarmKey] = {
      kind: 'attention',
      work: null,
      principal: null,
      state: 'failed',
      detail: 'Stall: empty board',
      attempts: 1,
      epoch: null,
      cycle: 1,
      at,
      since: at,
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
      snapshot: { work, now: new Date(start).toISOString() },
      clock: start,
      launcher: launcher as any,
      log: () => {},
    },
    {
      ...(options.freeSlots !== undefined ? { freeSlots: options.freeSlots } : {}),
      ...(options.releasableCount !== undefined ? { releasableCount: options.releasableCount } : {}),
    },
  );
  return { wait: () => Promise.all(tasks), launches: () => launches };
}

test(`${proof} — runs after 40m with 2 ready items, free slots and no drafts awaiting, and skips with 5 ready items`, async () => {
  const config = await makeConfig();

  // 2 ready items, free slots, no drafts awaiting criteria, last draft 40m ago -> 30m cooldown applies -> launches.
  const twoReady = runStep(config, [...readyItems(2), lastDraft(40)], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 40,
  });
  await twoReady.wait();
  assert.equal(twoReady.launches(), 1, 'plannerStep must launch after 40m with 2 ready items, free slots and no drafts awaiting');

  // Same setup at 29m -> still within the 30-minute cooldown -> no launch.
  const tooSoon = runStep(config, [...readyItems(2), lastDraft(29)], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 29,
  });
  await tooSoon.wait();
  assert.equal(tooSoon.launches(), 0, 'plannerStep must not launch before the 30-minute cooldown elapses');

  // 5 ready items, free slots, no drafts awaiting, last draft 40m ago -> no launch.
  const fiveReady = runStep(config, [...readyItems(5), lastDraft(40)], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 40,
  });
  await fiveReady.wait();
  assert.equal(fiveReady.launches(), 0, 'plannerStep must not launch with 5 ready items');
});

test(`${proof} — keeps the 2-hour cooldown when a draft awaits criteria, ready-or-releasable reaches low-water, or no builder slot is free`, async () => {
  const config = await makeConfig();

  // 2 ready items + 1 open planner draft awaiting criteria -> keeps 2-hour cooldown.
  const awaitingDraft = lastDraft(40, { stage: 'backlog', ready: false, criteria: [] });
  const withAwaitingAt40m = runStep(config, [...readyItems(2), awaitingDraft], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 40,
  });
  await withAwaitingAt40m.wait();
  assert.equal(withAwaitingAt40m.launches(), 0, 'plannerStep keeps 2-hour cooldown when a planner draft awaits criteria');

  const awaitingDraft120m = lastDraft(120, { stage: 'backlog', ready: false, criteria: [] });
  const withAwaitingAt120m = runStep(config, [...readyItems(2), awaitingDraft120m], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 120,
  });
  await withAwaitingAt120m.wait();
  assert.equal(withAwaitingAt120m.launches(), 1, 'plannerStep launches after 2 hours when a planner draft awaits criteria');

  // 2 ready + 2 releasable (= 4, not below supplyLowWater) -> keeps 2-hour cooldown.
  const atLowWater40m = runStep(config, [...readyItems(2), lastDraft(40)], {
    freeSlots: 2,
    releasableCount: 2,
    lastFiledMinutesAgo: 40,
  });
  await atLowWater40m.wait();
  assert.equal(atLowWater40m.launches(), 0, 'plannerStep keeps 2-hour cooldown when ready + releasable reaches supplyLowWater');

  const atLowWater120m = runStep(config, [...readyItems(2), lastDraft(120)], {
    freeSlots: 2,
    releasableCount: 2,
    lastFiledMinutesAgo: 120,
  });
  await atLowWater120m.wait();
  assert.equal(atLowWater120m.launches(), 1, 'plannerStep launches after 2 hours when ready + releasable reaches supplyLowWater');

  // 2 ready items, no free builder slots, alarm standing -> keeps 2-hour cooldown (does not run at 40m).
  const noFreeSlots = runStep(config, [...readyItems(2), lastDraft(40)], {
    freeSlots: 0,
    releasableCount: 0,
    lastFiledMinutesAgo: 40,
    alarmMinutes: 45,
  });
  await noFreeSlots.wait();
  assert.equal(noFreeSlots.launches(), 0, 'plannerStep keeps 2-hour cooldown when no builder slot is free');
});
