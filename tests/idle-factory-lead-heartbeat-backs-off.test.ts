import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { emptyDaemonState, daemonStateSchema, daemonStatePath } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const startAt = '2026-11-28T12:00:00.000Z';
const baseSha = 'b'.repeat(40);

function makeItem(overrides: Partial<Work> = {}): Work {
  return {
    id: '40103791-2471-49a1-94e4-f69a8f37469a',
    key: 'GY-2',
    title: 'Idle factory test item',
    stage: 'ready',
    ready: true,
    epoch: 0,
    revision: 1000,
    policyRevision: 1,
    type: 'feature',
    priority: 2,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:smoke'] }],
    dependencies: [],
    evidence: [],
    gates: [],
    workspaces: [],
    createdAt: startAt,
    updatedAt: startAt,
    stageEnteredAt: startAt,
    candidate: null,
    submission: null,
    lease: null,
    blocker: null,
    observation: null,
    reworkRequested: false,
    scenarioRequirements: [],
    ...overrides,
  } as unknown as Work;
}

async function createFixture(initialWork: Work[]) {
  const directory = await temporaryDirectory('idle-heartbeat-backoff');
  const config = masterConfigSchema.parse({
    version: 1,
    url: 'https://graphyard.example',
    repository: 'owner/project',
    credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/mainworks',
    hostId: 'test-host',
    baseBranch: 'main',
    masterAgentName: 'master',
    workers: [],
  });
  let work = initialWork;
  let now = Date.parse(startAt);
  const wakes: { minute: number; text: string; heartbeat: boolean }[] = [];
  let state = emptyDaemonState(config);
  const effects: DaemonEffects = {
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    agents: () => [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }],
    credentials: async () => ({}),
    closeSession: () => {},
    dispatch: async () => { assert.fail('no worker profiles configured'); },
    persist: async () => {},
    masterSession: {
      wake: async (_target, text) => {
        const minute = Math.round((now - Date.parse(startAt)) / 60_000);
        wakes.push({ minute, text, heartbeat: /coordinator heartbeat/.test(text) });
      },
      launch: async () => { assert.fail('master is already visible'); },
    },
  };
  const root = await temporaryDirectory('idle-heartbeat-status');
  execFileSync('git', ['init', '-q', root]);

  return {
    config,
    wakes,
    get state() { return state; },
    get now() { return now; },
    setWork: (next: Work[]) => { work = next; },
    advance: (minutes: number) => { now += minutes * 60_000; },
    restart: () => { state = daemonStateSchema.parse(JSON.parse(JSON.stringify(state))); },
    cycle: () => runCycle(config, state, effects, () => now),
    status: async () => {
      await writeFile(daemonStatePath(config), JSON.stringify(state));
      return masterStatusReport(
        root,
        config,
        async () => ({ work, now: new Date(now).toISOString() }),
        async (command, args) => isHerdrCommand(command)
          ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }] }) : 'Idle.')
          : `${baseSha}\n`,
      );
    },
  };
}

test('integration:idle-factory-lead-heartbeat-backs-off — held item sleeps for 12 hours, releasing hold wakes once immediately, and status shows next heartbeat in one line', async () => {
  const heldItem = makeItem({ hold: true, holdReason: 'waiting on external release', heldBy: 'operator' });
  const f = await createFixture([heldItem]);
  await f.cycle();

  // Simulated 12 hours with only a held item: zero heartbeats and zero wakes.
  for (let elapsed = 30; elapsed <= 12 * 60; elapsed += 30) {
    f.advance(30);
    await f.cycle();
  }
  assert.equal(f.wakes.length, 0, 'held item must produce zero heartbeats over 12 hours');

  const idleStatus = await f.status();
  const idleLine = (idleStatus.masterSession as { nextHeartbeat?: string }).nextHeartbeat;
  assert.equal(typeof idleLine, 'string', 'status must include nextHeartbeat as a string');
  assert.ok(!idleLine!.includes('\n'), 'nextHeartbeat must be a single line');
  assert.match(idleLine!, /paused|none/i, 'status must say heartbeat is paused when nothing can move');

  // Releasing the hold produces one immediate wake.
  f.setWork([makeItem({ hold: undefined, holdReason: undefined, heldBy: undefined, ready: true })]);
  await f.cycle();
  f.restart();
  assert.equal(f.wakes.length, 1, 'releasing the hold must produce one immediate wake');
  assert.equal(f.state.master.lastWake?.heartbeat, false, 'releasing a hold is a real wake cause, not a heartbeat');

  // Immediate subsequent cycle does not re-wake.
  await f.cycle();
  assert.equal(f.wakes.length, 1, 'no duplicate wake on the next cycle');

  // Status now shows the next heartbeat time (30 min from wake) in one line.
  const activeStatus = await f.status();
  const activeLine = (activeStatus.masterSession as { nextHeartbeat?: string }).nextHeartbeat;
  assert.equal(typeof activeLine, 'string');
  assert.ok(!activeLine!.includes('\n'), 'nextHeartbeat must be a single line');
  const expectedNextIso = new Date(f.now + 30 * 60_000).toISOString();
  assert.ok(activeLine!.includes(expectedNextIso), `status nextHeartbeat should include ${expectedNextIso}, got: ${activeLine}`);
});

test('integration:idle-factory-lead-heartbeat-backs-off — ready unmoving item backs off at 30, 90, 210, 450, 930 minutes and real wake resets to 30 minutes', async () => {
  const f = await createFixture([makeItem()]);
  await f.cycle();
  assert.equal(f.wakes.length, 0);

  // Step through 960 simulated minutes (16 hours) in 10-minute increments.
  for (let minute = 10; minute <= 960; minute += 10) {
    f.advance(10);
    if (minute % 120 === 0) f.restart();
    await f.cycle();
  }

  assert.deepEqual(
    f.wakes.map(w => w.minute),
    [30, 90, 210, 450, 930],
    'heartbeats must back off at 30, 90, 210, 450 and 930 minutes',
  );
  assert.ok(f.wakes.every(w => w.heartbeat), 'all five wakes are heartbeats');

  // Status shows the next heartbeat 8 hours after the 930-minute heartbeat (at 1410 minutes).
  const backedOffStatus = await f.status();
  const backedOffLine = (backedOffStatus.masterSession as { nextHeartbeat?: string }).nextHeartbeat;
  assert.equal(typeof backedOffLine, 'string');
  assert.ok(!backedOffLine!.includes('\n'));
  const expected8hIso = new Date(Date.parse(startAt) + (930 + 480) * 60_000).toISOString();
  assert.ok(backedOffLine!.includes(expected8hIso), `status nextHeartbeat should include ${expected8hIso}, got: ${backedOffLine}`);

  // A real wake cause (blocker) wakes at once and resets the heartbeat interval to 30 minutes.
  f.advance(10); // t = 970
  f.setWork([makeItem({ blocker: 'external test failure' })]);
  await f.cycle();
  assert.equal(f.wakes.length, 6);
  assert.equal(f.wakes[5].minute, 970);
  assert.equal(f.state.master.lastWake?.heartbeat, false);

  // Clear blocker and verify next heartbeat fires 30 minutes later (t = 1000), not 8 hours later.
  f.setWork([makeItem({ blocker: null })]);
  f.advance(29); // t = 999
  await f.cycle();
  assert.equal(f.wakes.length, 6, 'no heartbeat before 30 minutes after real wake');
  f.advance(1); // t = 1000
  await f.cycle();
  assert.equal(f.wakes.length, 7, 'heartbeat resets to 30 minutes after a real wake cause');
  assert.equal(f.wakes[6].minute, 1000);
  assert.equal(f.state.master.lastWake?.heartbeat, true);
});

test('integration:idle-factory-lead-heartbeat-backs-off — externally blocked item (parked on human) sleeps for 12 hours until answered', async () => {
  const parked = makeItem({
    humanRequest: {
      id: 'hr-1',
      kind: 'goals-and-priorities',
      reason: 'Waiting on external release window',
      needed: 'Approve external release window',
      at: startAt,
      requestedBy: 'worker-1',
      epoch: 1,
    },
  });
  const f = await createFixture([parked]);
  await f.cycle();

  for (let elapsed = 30; elapsed <= 12 * 60; elapsed += 30) {
    f.advance(30);
    await f.cycle();
  }
  assert.equal(f.wakes.length, 0, 'externally blocked item parked on human must produce zero heartbeats');

  // Answering the human request unblocks the item and wakes the Lead immediately.
  f.setWork([makeItem({
    humanRequest: {
      ...parked.humanRequest!,
      answer: { outcome: 'provided', text: 'Approved', choice: { id: 'agree', label: 'Approve this plan' }, by: 'owner', at: new Date(f.now).toISOString(), waitedMs: 12 * 3_600_000 },
    },
  })]);
  await f.cycle();
  assert.equal(f.wakes.length, 1, 'answering the human request wakes the Lead immediately');
  assert.equal(f.state.master.lastWake?.heartbeat, false);
});
