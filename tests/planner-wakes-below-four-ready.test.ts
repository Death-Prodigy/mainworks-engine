import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { runPlanner } from '../src/master/planner.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'integration:planner-wakes-below-four-ready';
const start = Date.parse('2026-11-30T10:00:00Z');
const minute = 60_000;

function makeWork(key: string, overrides: Partial<Work> = {}): Work {
  const createdAt = new Date(start).toISOString();
  return {
    id: `id-${key}`,
    key,
    title: `Work ${key}`,
    stage: 'ready',
    ready: true,
    epoch: 0,
    revision: 1,
    policyRevision: 1,
    priority: 1,
    type: 'feature',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }],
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

function runningSession(id: string): NonNullable<Work['sessions']>[number] {
  return {
    id,
    kind: 'implementation',
    principal: 'worker-1',
    runtime: 'claude',
    host: 'planner-host',
    subject: id,
    state: 'running',
    startedAt: new Date(start).toISOString(),
    updatedAt: new Date(start).toISOString(),
  } as unknown as NonNullable<Work['sessions']>[number];
}

async function fixture(options: { work?: Work[]; workers?: number } = {}) {
  const directory = await temporaryDirectory('planner-wakes-below-four-ready');
  await mkdir(join(directory, '.graphyard'), { recursive: true });
  const workers = workerProfiles(options.workers ?? 4);
  const config: MasterConfig = masterConfigSchema.parse({
    version: 1,
    url: 'https://graphyard.example',
    repository: 'owner/planner-wakes-below-four-ready',
    credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/graphyard',
    hostId: 'planner-host',
    baseBranch: 'main',
    githubAppId: 1234,
    masterAgentName: 'master',
    workers,
  });
  const state = emptyDaemonState(config);
  state.lock = {
    id: 'lock',
    pid: 1,
    host: 'planner-host',
    startedAt: new Date(start).toISOString(),
    heartbeatAt: new Date(start).toISOString(),
  };
  state.projectMemory.brief = {
    markdown: 'Keep the line fed at 4 to 6 merges an hour.',
    updatedAt: new Date(start).toISOString(),
    by: 'lead',
    why: 'seed',
    history: [],
  };

  let now = start;
  let work = options.work ?? [];
  let nextNum = 4400;
  let pass = 0;
  const prompts: string[] = [];
  const createdPayloads: Record<string, unknown>[] = [];

  const effects: DaemonEffects = {
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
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
        flow: async () => null,
        select: async () => ({
          account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
          health: null,
          skipped: [],
          release: async () => true,
        }),
        headless: async (_command, args, opts) => {
          pass += 1;
          prompts.push(opts.stdin ?? args.at(-1) ?? '');
          return JSON.stringify([
            { title: `Pass ${pass} draft 1`, why: 'Feeds idle builders.', simplest: 'Small change 1.' },
            { title: `Pass ${pass} draft 2`, why: 'Feeds idle builders.', simplest: 'Small change 2.' },
            { title: `Pass ${pass} draft 3`, why: 'Feeds idle builders.', simplest: 'Small change 3.' },
            { title: `Pass ${pass} draft 4 over cap`, why: 'Must be dropped.', simplest: 'Over cap of 3.' },
          ]);
        },
        createWork: async payload => {
          createdPayloads.push(payload);
          const key = `GY-${++nextNum}`;
          const item = makeWork(key, {
            title: String(payload.title),
            why: String(payload.why),
            simplest: String(payload.simplest),
            stage: 'backlog',
            ready: false,
            criteria: [],
            origin: payload.origin as Work['origin'],
            createdAt: new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
          });
          work = [...work, item];
          return { key };
        },
      }),
  };

  return {
    prompts,
    createdPayloads,
    work: () => work,
    setWork: (next: Work[]) => { work = next; },
    cycle: () => runCycle(config, state, effects, () => now),
    advance: (minutes: number) => { now += minutes * minute; },
  };
}

test(`${proof} — wakes with three ready items and free slots, skips with four ready items, and preserves cooldown, draft cap and do-not-redraft lists`, async () => {
  const delivered = makeWork('GY-4100', {
    title: 'Delivered yesterday',
    stage: 'done',
    ready: false,
    delivery: { mergedAt: new Date(start - 60 * minute).toISOString() } as Work['delivery'],
  });
  const closedDraft = makeWork('GY-4101', {
    title: 'Closed planner draft',
    origin: 'planner',
    stage: 'done',
    ready: false,
    createdAt: new Date(start - 3 * 60 * minute).toISOString(),
    closure: { at: new Date(start - 30 * minute).toISOString(), reason: 'Out of scope', by: 'lead' } as Work['closure'],
  });

  // Three ready items with free builder slots: planner wakes, caps at 3 drafts, keeps 2-hour cooldown and do-not-redraft lists.
  const threeReady = await fixture({
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), delivered, closedDraft],
    workers: 4,
  });
  await threeReady.cycle();
  assert.equal(threeReady.prompts.length, 1, 'wakes planner with three ready items and free slots');
  assert.equal(threeReady.createdPayloads.length, 3, 'caps filed drafts at three');
  assert.ok(threeReady.prompts[0]!.includes('GY-4100: Delivered yesterday'), 'includes recently delivered work in do-not-redraft list');
  assert.ok(threeReady.prompts[0]!.includes('GY-4101: Closed planner draft'), 'includes recently closed planner drafts in do-not-redraft list');

  // 2-hour cooldown with ready work is unchanged (close one draft so fewer than 3 await criteria under GY-4396).
  threeReady.setWork(threeReady.work().map(item => (item.key === 'GY-4401' ? { ...item, stage: 'done' as const } : item)));
  threeReady.advance(30);
  await threeReady.cycle();
  threeReady.advance(89);
  await threeReady.cycle();
  assert.equal(threeReady.prompts.length, 1, 'no second run before 2 hours while ready work exists');

  threeReady.advance(1);
  await threeReady.cycle();
  assert.equal(threeReady.prompts.length, 2, 'runs again once the 2-hour cooldown expires');

  // Four ready items with free builder slots: requires no planner run.
  const fourReady = await fixture({
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), makeWork('GY-504')],
    workers: 4,
  });
  await fourReady.cycle();
  assert.equal(fourReady.prompts.length, 0, 'does not wake planner when four ready items exist');
  assert.equal(fourReady.createdPayloads.length, 0, 'files no drafts when four ready items exist');
});

test(`${proof} — counts released-and-unclaimed items toward the threshold of 4 and requires free builder slots`, async () => {
  const releasedUnclaimed = makeWork('GY-504', { stage: 'build', ready: true, lease: null, sessions: [] });
  const fourUnclaimed = await fixture({
    workers: 4,
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), releasedUnclaimed],
  });
  await fourUnclaimed.cycle();
  assert.equal(fourUnclaimed.prompts.length, 0, 'four ready or released-and-unclaimed items stay at or above threshold');

  const claimed = makeWork('GY-504', {
    stage: 'build',
    ready: true,
    lease: { owner: 'worker-1', epoch: 1, expiresAt: new Date(start + 30 * minute).toISOString() },
    sessions: [runningSession('w1:1')],
  });
  const threeUnclaimed = await fixture({
    workers: 4,
    work: [makeWork('GY-501'), makeWork('GY-502'), makeWork('GY-503'), claimed],
  });
  await threeUnclaimed.cycle();
  assert.equal(threeUnclaimed.prompts.length, 1, 'claimed item does not count; three unclaimed items wake the planner');

  // Three ready items with no free builder slots: must not wake the planner.
  const activeLease = { owner: 'worker-1', epoch: 1, expiresAt: new Date(start + 30 * minute).toISOString() };
  const noFreeSlots = await fixture({
    workers: 2,
    work: [
      makeWork('GY-501'),
      makeWork('GY-502'),
      makeWork('GY-503'),
      makeWork('GY-504', { stage: 'build', lease: activeLease, sessions: [runningSession('w1:1')] }),
      makeWork('GY-505', { stage: 'build', lease: activeLease, sessions: [runningSession('w2:1')] }),
    ],
  });
  await noFreeSlots.cycle();
  assert.equal(noFreeSlots.prompts.length, 0, 'does not wake planner when no builder slots are free');
});

test(`${proof} — GY-4292 30-minute pacing on an empty board with free slots is unchanged`, async () => {
  const f = await fixture({ work: [], workers: 4 });
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'runs immediately on an empty board with free slots');
  assert.equal(f.createdPayloads.length, 3, 'caps first run at 3 drafts');

  f.setWork(f.work().map(item => (item.key === 'GY-4401' ? { ...item, stage: 'done' as const } : item)));
  f.advance(29);
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'does not re-run before 30 minutes');

  f.advance(1);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'runs again at 30 minutes while board remains empty with free slots');
  assert.equal(f.createdPayloads.length, 6, 'caps second run at 3 drafts');
});
