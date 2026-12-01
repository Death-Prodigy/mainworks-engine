import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { emptyDaemonState, readDaemonState, writeDaemonState, type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import type { Principal, Work } from '../src/model.js';

// GY-4334: lead status flow shows, for 6 h and 24 h, the share of time with fewer than 4 released items in flight, computed from a
// compact 24-hour history recorded by the loop (at most once a minute) with history older than
// 24 h dropped.
const admin: Principal = { id: 'operator', role: 'admin' };
const adminToken = `operator-${'t'.repeat(32)}`;
const coordinatorToken = `coordinator-${'c'.repeat(32)}`;
let url: string;

useTestStore(
  'flow-shows-starved-share',
  { repository: 'owner/game', credentials: [{ ...admin, token: adminToken }, { id: 'master', role: 'coordinator', token: coordinatorToken }] },
  ctx => { ({ url } = ctx); },
);

const masterApi = (path: string) => apiOk(url, coordinatorToken, path, { signal: AbortSignal.timeout(30_000) });

function readyItem(index: number, nowIso: string): Work {
  return {
    id: `work-${index}`,
    key: `GY-${index}`,
    title: `Ready item ${index}`,
    why: 'Keep the line fed.',
    simplest: 'One line.',
    description: '',
    type: 'feature',
    priority: 2,
    stage: 'ready',
    stageEnteredAt: nowIso,
    ready: true,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:smoke'] }],
    dependencies: [],
    exclusiveResources: [],
    owner: null,
    origin: 'lead',
    hold: false,
    holdReason: null,
    blocker: null,
    lease: null,
    submission: null,
    reworkRequested: false,
    candidate: null,
    sessions: [],
    gates: [],
    violations: [],
    evidence: [],
    agentRequests: [],
    actionQueue: { actions: [] },
    epoch: 0,
    policyRevision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  } as unknown as Work;
}

function fakeRun(command: string, args: string[]) {
  if (isHerdrCommand(command)) return Promise.resolve(herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '');
  return Promise.resolve(`${'b'.repeat(40)}\n`);
}

function makeConfig(directory: string) {
  return masterConfigSchema.parse({
    version: 1,
    url,
    repository: 'owner/game',
    credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/graphyard',
    hostId: 'test-host',
    baseBranch: 'main',
    githubAppId: 1234,
    masterAgentName: 'master',
    workers: [
      { name: 'builder-1', mode: 'launch', principal: 'worker-1', agentName: 'builder-1', agentKind: 'codex', credentialFile: join(directory, 'worker-1.token') },
      { name: 'builder-2', mode: 'launch', principal: 'worker-2', agentName: 'builder-2', agentKind: 'codex', credentialFile: join(directory, 'worker-2.token') },
    ],
    run: { masterHeartbeatMinutes: 240 },
  });
}

test('integration:flow-shows-starved-share — loop records 24 h released in-flight history at most once a minute, drops >24 h entries, and lead status flow reports exact 6 h and 24 h starved shares', async () => {
  const directory = await temporaryDirectory('flow-shows-starved-share');
  const { root } = await gitRepo({ label: 'flow-shows-starved-share-root' });
  const config = makeConfig(directory);
  const now = Date.now();
  const isoAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  // 1. Fresh state with no supply history reports null starvedShare for 6h and 24h (never a false 0).
  const emptyState = emptyDaemonState(config);
  await writeDaemonState(config, emptyState);
  const freshStatus = await masterStatusReport(root, config, masterApi, fakeRun);
  assert.ok(freshStatus.flow, `flow is shown (${freshStatus.flowError})`);
  assert.equal(freshStatus.flow['6h'].starvedShare, null, 'empty history reports null for 6h');
  assert.equal(freshStatus.flow['24h'].starvedShare, null, 'empty history reports null for 24h');

  // 2. Seed a recorded history spanning >24 h, 6..24 h, and <6 h, then run real loop cycles.
  const seeded = emptyDaemonState(config);
  seeded.supplyHistory = [
    // Older than 24 h — must be dropped on the next cycle and never counted in 24h share.
    { at: isoAgo(26 * 60), inFlight: 0, ready: 0, freeSlots: 2 },
    { at: isoAgo(25 * 60), inFlight: 1, ready: 1, freeSlots: 2 },
    // Between 6 h and 24 h (3 readings: 1 starved, 2 not starved — two have >=4 in flight).
    { at: isoAgo(12 * 60), inFlight: 1, ready: 1, freeSlots: 2 }, // starved
    { at: isoAgo(10 * 60), inFlight: 4, ready: 4, freeSlots: 2 }, // not starved (>= 4 ready)
    { at: isoAgo(8 * 60), inFlight: 4, ready: 1, freeSlots: 0 },  // not starved (4 in flight, regardless of free slots)
    // Within 6 h (3 readings: 2 starved, 1 not starved).
    { at: isoAgo(180), inFlight: 0, ready: 0, freeSlots: 2 },     // starved
    { at: isoAgo(120), inFlight: 3, ready: 3, freeSlots: 1 },     // starved
    { at: isoAgo(60), inFlight: 5, ready: 5, freeSlots: 2 },      // not starved
  ];
  await writeDaemonState(config, seeded);

  let cycleClock = now - 2 * 60_000;
  let cycleWork: Work[] = [readyItem(1, new Date(cycleClock).toISOString()), readyItem(2, new Date(cycleClock).toISOString())];
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: cycleWork, now: new Date(cycleClock).toISOString() }),
    herdr: async () => ({ agents: [] }),
    credentials: async () => ({}),
    persist: async (next: DaemonState) => writeDaemonState(config, next),
    launchWorker: async () => ({ ok: true as const, pane: 'pane-1' }),
    closeSession: async () => {},
  } as unknown as DaemonEffects;

  // Cycle 1 at now - 2 min: 2 ready items, 2 free slots -> starved (records 1 reading, drops the two >24h entries).
  const state = await readDaemonState(root, config);
  await runCycle(config, state, effects, () => cycleClock);
  const afterFirst = await readDaemonState(root, config);
  assert.equal(afterFirst.supplyHistory.length, 7, 'two >24h readings dropped and one new reading recorded (6 kept + 1 new)');
  assert.equal(afterFirst.supplyHistory.at(-1)?.ready, 2);
  assert.equal(afterFirst.supplyHistory.at(-1)?.freeSlots, 2);
  assert.ok(afterFirst.supplyHistory.every(entry => Date.parse(entry.at) > cycleClock - 24 * 60 * 60_000), 'no reading older than 24 h remains');

  // Cycle 2 only 20 s later: throttled to at most once a minute, so length stays 7.
  cycleClock = now - 100_000;
  await runCycle(config, afterFirst, effects, () => cycleClock);
  const afterThrottle = await readDaemonState(root, config);
  assert.equal(afterThrottle.supplyHistory.length, 7, 'second cycle within the same minute does not append a duplicate reading');

  // Cycle 3 at now (2 min after Cycle 1): 4 ready items, 2 free slots -> not starved.
  cycleClock = now;
  const nowIso = new Date(cycleClock).toISOString();
  cycleWork = [readyItem(1, nowIso), readyItem(2, nowIso), readyItem(3, nowIso), readyItem(4, nowIso)];
  await runCycle(config, afterThrottle, effects, () => cycleClock);
  const afterThird = await readDaemonState(root, config);
  assert.equal(afterThird.supplyHistory.length, 8, 'cycle >= 1 minute later appends a new reading');
  assert.equal(afterThird.supplyHistory.at(-1)?.ready, 4);
  assert.equal(afterThird.supplyHistory.at(-1)?.freeSlots, 2);

  // 3. lead status flow computes the exact fractions from the persisted 24-hour history:
  //    - 6h window: 5 readings (3 starved: 180m, 120m, 2m; 2 not starved: 60m, 0m) => 3 / 5 = 0.6
  //    - 24h window: 8 readings (4 starved; 4 not starved; the two >24h starved entries were dropped) => 4 / 8 = 0.5
  const status = await masterStatusReport(root, config, masterApi, fakeRun);
  assert.ok(status.flow, `flow is shown (${status.flowError})`);
  assert.equal(status.flow['6h'].starvedShare, 0.6, '6h starvedShare is 3/5 = 0.6');
  assert.equal(status.flow['24h'].starvedShare, 0.5, '24h starvedShare is 4/8 = 0.5');
});
