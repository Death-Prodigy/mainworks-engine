import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stallAlarmKey } from '../src/daemon/stall-alarm.js';
import { fleetCommand } from '../src/cli/master/fleet.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { loadStoredMasterConfig, masterSettingsFromArgs } from '../src/master/config.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, plannerMasterConfig } from './helpers/planner-fixture.js';

const proof = 'integration:planner-switch';
const start = Date.parse('2026-11-26T06:00:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);

async function setupInstall() {
  const scratch = await temporaryDirectory('planner-switch');
  const root = join(scratch, 'repo');
  mkdirSync(join(root, '.graphyard'), { recursive: true });
  await gitRepo({ root });
  const credentialFile = join(scratch, 'operator.token');
  writeFileSync(credentialFile, 'operator-agent-token-'.padEnd(40, 'x'));
  chmodSync(credentialFile, 0o600);
  const coordinatorFile = join(scratch, 'coordinator.token');
  writeFileSync(coordinatorFile, 'coordinator-token-'.padEnd(40, 'y'));
  chmodSync(coordinatorFile, 0o600);

  const initialConfig = plannerMasterConfig(root, {
    url: 'https://graphyard.example',
    repository: 'owner/planner-switch',
    credentialFile: coordinatorFile,
    cliPath: resolve('bin/graphyard.mjs'),
    operatorAgent: { id: 'lead-operator', credentialFile },
  });
  const masterConfigPath = join(root, '.graphyard', 'master.json');
  writeFileSync(masterConfigPath, JSON.stringify(initialConfig, null, 2));
  chmodSync(masterConfigPath, 0o600);

  const runConfig = (args: string[], masterOverride?: MasterConfig) =>
    fleetCommand({
      id: 'config',
      args,
      root,
      master: masterOverride ?? initialConfig,
      print: (value: unknown) => value,
      coordinator: { actor: { id: 'graphyard-master-app' } },
    } as never);

  const readStatus = async (config: MasterConfig) =>
    masterStatusReport(
      root,
      config,
      async () => ({ work: [], now: new Date(start).toISOString() }),
      async () => '',
    );

  return { root, initialConfig, runConfig, readStatus };
}

test(`${proof} — planner launches when on, does not launch when off under any board state, and launches again when restored`, async () => {
  const { root, initialConfig, runConfig, readStatus } = await setupInstall();

  // Invalid values are refused.
  assert.throws(() => masterSettingsFromArgs(['planner=maybe']), /on or off/);

  // Without an operator-agent identity, planner=off is refused.
  const withoutOperator = { ...initialConfig, operatorAgent: undefined };
  await assert.rejects(runConfig(['planner=off'], withoutOperator), /operator-agent identity/);

  let currentConfig = await loadStoredMasterConfig(root);
  let launches = 0;
  const plannerOutput = JSON.stringify([
    { title: 'Draft item', why: 'Keeps builders fed.', simplest: 'Smallest change.' },
  ]);
  const f = await plannerCycleFixture({
    directory: root,
    config: currentConfig,
    start,
    brief: 'Keep the line fed.',
    work: [makeWork('GY-501')],
    nextNum: 4100,
    plannerOutput: () => {
      launches += 1;
      return plannerOutput;
    },
  });
  const { createdPayloads } = f;

  // 1. Default (on): master status shows planner on, and planner launches on low-water board.
  const statusOn = await readStatus(currentConfig);
  assert.deepEqual((statusOn as any).planner, { on: true, draftsAwaitingCriteria: 0 }, 'master status shows planner on by default');
  await f.cycle(currentConfig);
  assert.equal(launches, 1, 'planner launches when on (default)');
  assert.equal(createdPayloads.length, 1, 'draft filed when on');

  // 2. Turn planner off via master config planner=off (with operator-agent identity).
  await runConfig(['planner=off'], currentConfig);
  currentConfig = await loadStoredMasterConfig(root);
  const statusOff = await readStatus(currentConfig);
  assert.equal((statusOff as any).planner?.on, false, 'master status shows planner as off');
  assert.equal((statusOff as any).planner?.by, 'lead-operator', 'master status names who turned the planner off');
  assert.ok(typeof (statusOff as any).planner?.at === 'string', 'master status records when planner was turned off');

  // Advance past the 2-hour cooldown and test both low-water and 30m+ empty-board states.
  f.advance(130);
  f.setWork([]);
  f.state.actions[stallAlarmKey] = {
    kind: 'attention',
    work: null,
    principal: null,
    state: 'failed',
    detail: 'Stall: empty board',
    attempts: 1,
    epoch: null,
    cycle: 2,
    at: new Date(f.now() - 45 * minute).toISOString(),
    since: new Date(f.now() - 45 * minute).toISOString(),
  };
  await f.cycle(currentConfig);
  assert.equal(launches, 1, 'no planner launch on empty board when planner=off');

  f.advance(15);
  f.setWork([makeWork('GY-502')]);
  await f.cycle(currentConfig);
  assert.equal(launches, 1, 'no planner launch on low-water board when planner=off');
  assert.equal(createdPayloads.length, 1, 'no drafts filed while planner=off');

  // 3. Turn planner back on via planner=on: status shows on and planner launches again.
  await runConfig(['planner=on'], currentConfig);
  currentConfig = await loadStoredMasterConfig(root);
  const statusRestored = await readStatus(currentConfig);
  assert.deepEqual((statusRestored as any).planner, { on: true, draftsAwaitingCriteria: 0 }, 'planner=on restores planner in master status');
  await f.cycle(currentConfig);
  assert.equal(launches, 2, 'planner launches again after planner=on');
  assert.equal(createdPayloads.length, 2, 'draft filed again after planner=on');

  // 4. Turn off again and restore via empty value (planner=).
  await runConfig(['planner=off'], currentConfig);
  currentConfig = await loadStoredMasterConfig(root);
  assert.equal((await readStatus(currentConfig) as any).planner?.on, false);
  await runConfig(['planner='], currentConfig);
  currentConfig = await loadStoredMasterConfig(root);
  assert.deepEqual((await readStatus(currentConfig) as any).planner, { on: true, draftsAwaitingCriteria: 0 }, 'planner= also restores planner to on');
});
