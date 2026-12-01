import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cycleSteps, runCycle } from '../src/daemon/cycle.js';
import { type DaemonState } from '../src/daemon/state.js';
import { mergeWriterIdle, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergePorts, MergeRecordEvent } from '../src/merge-writer/executor.js';
import { type WorkerProfile } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-2877: the loop's cycle is snapshot, close, dispatch, merge writer, persist and nothing else.

const start = Date.parse('2030-04-01T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const tip = sha('main-tip');
const worker = { name: 'w1', principal: 'w1-principal', agentName: 'agent-w1', mode: 'launch', kind: 'claude', credentialFile: '/outside/w1.token', agentArgs: [], environment: {} } as unknown as WorkerProfile;
const config = loopConfig({ cliPath: '/bin/graphyard', workers: [worker], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
const gates = (passed: string[]) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed.includes(name), reasons: passed.includes(name) ? [] : [`${name} refused`] }));
const item = (fields: Record<string, unknown>) => workFixture({ priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
  createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start - 60_000), sessions: [], gates: gates(['ready']), ...fields });

/** A store holding a claimable item, a submitted head and a running session whose item is Done. */
function store() {
  const candidate = { sha: sha('head2'), baseSha: tip, pr: 2, branch: 'graphyard/gy-2-1', author: 'worker' };
  return [
    item({ id: 'w1', key: 'GY-1', title: 'Claimable' }),
    item({ id: 'w2', key: 'GY-2', title: 'Submitted', stage: 'build', epoch: 1, submission: { epoch: 1, pr: 2 }, candidate, gates: gates(['ready', 'build', 'review', 'test']),
      observation: { source: 'control-plane', candidate, files: ['src/app.ts'], checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip: tip, baseTipContained: true, at: iso(start) } }),
    item({ id: 'w3', key: 'GY-3', title: 'Delivered', stage: 'done', epoch: 1,
      sessions: [{ id: 'w1-principal:1', kind: 'implementation', principal: 'w1-principal', epoch: 1, runtime: 'claude', host: 'machine-a', workspace: null, tab: null, pane: 'p3', agentName: 'agent-w1', role: null, head: null, attach: null, transcript: null, subject: 'GY-3: Delivered', startedAt: iso(start), updatedAt: iso(start), endedAt: null, state: 'running', outcome: null }] }),
  ];
}

function mergePorts() {
  const events: { key: string; kind: string }[] = [];
  const ports: MergePorts = {
    baseBranch: 'main', now: () => start,
    fetch: async () => tip,
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async () => ({ build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }),
    push: async () => 'pushed',
    holds: async () => false,
    record: async (target: Pick<Work, 'key'>, event: MergeRecordEvent) => { events.push({ key: target.key, kind: event.kind }); },
  };
  return { reads: { ...ports} as MergeWriterReads, events };
}

test('unit:five-step-cycle — one cycle records exactly snapshot, close, dispatch, merge writer and persist in that order: the claimable item is dispatched, the submitted head trialled and merged, the Done item\'s session closed, the cursor persisted, and a bounded master heartbeat is recorded within dispatch', async () => {
  const work = store(), merge = mergePorts();
  const dispatched: string[] = [], closed: string[] = [], recorded: { key: string; id: string; state: string | undefined }[] = [];
  let persisted: DaemonState | null = null, launches = 0, wakes = 0;
  // The production wiring's master session, visible in Herdr and idle for hours: the bounded heartbeat wakes it once.
  const master = { name: config.masterAgentName, pane_id: 'pm', agent_status: 'idle' };
  const effects = loopEffects({
    snapshot: async () => ({ work, now: iso(start) }),
    agents: () => [master], herdr: () => ({ agents: [master], available: true }),
    masterSession: { wake: async () => { wakes += 1; }, launch: async () => { launches += 1; throw new Error('the master session is visible'); } },
    credentials: async () => ({ w1: { available: true, reason: null } }),
    closeSession: pane => { closed.push(pane); },
    recordSession: async (target, handle) => { recorded.push({ key: target.key, id: handle.id, state: handle.state }); },
    dispatch: async (target, profile) => { dispatched.push(`${target.key}:${profile.name}`); return { pane: 'p1', epoch: 1 }; },
    mergeWriter: merge.reads,
    persist: async state => { persisted = structuredClone(state); },
  });
  const state = loopState(config);
  state.master = { ...state.master, agentName: config.masterAgentName, pane: 'pm', startedAt: iso(start - 6 * 3_600_000) };
  const result = await runCycle(config, state, effects, () => start);
  await mergeWriterIdle(state);

  assert.deepEqual(result.metrics.steps, ['snapshot', 'close', 'dispatch', 'merge writer', 'persist']);
  assert.deepEqual(result.metrics.steps, [...cycleSteps]);
  assert.deepEqual(state.metrics.at(-1)?.steps, [...cycleSteps], 'the cycle record names the five steps in order');
  assert.deepEqual(dispatched, ['GY-1:w1'], 'the claimable item is dispatched to the free worker profile');
  assert.deepEqual(merge.events.filter(event => event.key === 'GY-2').map(event => event.kind), ['intent', 'trial', 'pushed', 'reconciled'], 'the submitted head is trialled and merged');
  assert.deepEqual(closed, ['p3'], 'the session whose item is Done is closed');
  assert.deepEqual(recorded.filter(entry => entry.key === 'GY-3'), [{ key: 'GY-3', id: 'w1-principal:1', state: 'finished' }]);
  const cursor = persisted as DaemonState | null;
  assert.ok(cursor, 'the cursor is persisted');
  assert.equal(cursor.cycle, 1);
  assert.deepEqual(cursor.metrics.at(-1)?.steps, [...cycleSteps]);
  assert.deepEqual(Object.values(state.actions).map(action => action.kind).sort(), ['close', 'dispatch', 'wake'], 'close, dispatch and the master heartbeat are recorded');
  assert.ok(!Object.keys(state.actions).some(key => /^(wake|capacity|deployment|reading|carried|attention|invariant|upgrade)/.test(key)), Object.keys(state.actions).join(', '));
  assert.equal(launches, 0, 'the visible master session is not relaunched');
  assert.equal(wakes, 1);
  assert.equal(state.master.lastWake?.heartbeat, true, 'the idle master receives its bounded heartbeat');
  assert.ok(!('deployment' in state) && !('upgrade' in state) && !('invariants' in state), 'the cursor carries no deployment, upgrade or invariant state');
});

test('unit:five-step-cycle — merging a head runs exactly one trial for it and none afterwards: the merge and the following cycle together run one trial', async () => {
  const candidate = { sha: sha('head2'), baseSha: tip, pr: 2, branch: 'graphyard/gy-2-1', author: 'worker' };
  const work = [item({ id: 'w2', key: 'GY-2', title: 'Submitted', stage: 'build', epoch: 1, submission: { epoch: 1, pr: 2 }, candidate,
    gates: gates(['ready', 'build', 'review', 'test']),
    observation: { source: 'control-plane', candidate, files: ['src/app.ts'], checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip: tip, baseTipContained: true, at: iso(start) } })];
  let trials = 0, now = start, baseTip = tip;
  const mergedSha = sha(`merge:${candidate.sha}`), events: MergeRecordEvent[] = [];
  const ports: MergePorts = {
    baseBranch: 'main', now: () => now,
    fetch: async () => baseTip,
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async () => { trials += 1; return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }; },
    push: async mergeSha => { baseTip = mergeSha; return 'pushed'; },
    holds: async () => false,
    record: async (_target, event) => { events.push(event); },
  };
  // Count the retired advisory read too, so restoring it makes this regression fail.
  const reads = { ...ports,  advisory: async () => { trials += 1; return { build: 'pass' as const, failed: [] }; } } as unknown as MergeWriterReads;
  const effects = loopEffects({
    snapshot: async () => ({ work, now: iso(now) }),
    dispatch: async () => { throw new Error('nothing is dispatched'); },
    mergeWriter: reads,
  });
  const state = loopState(config);
  await runCycle(config, state, effects, () => now);
  await mergeWriterIdle(state);
  assert.equal(trials, 1, 'the merge runs its required trial once');
  assert.deepEqual(events.map(event => event.kind), ['intent', 'trial', 'pushed', 'reconciled'], 'the trial actually reaches a recorded merge');
  assert.equal(baseTip, mergedSha, 'the base now holds the merged head');
  assert.ok(!('advisory' in state.mergeWriter), 'the merge creates no advisory obligation');
  // Settle the completed flight with the delivery the control plane recorded.
  now = start + 60_000;
  work[0] = { ...work[0]!, observation: { ...work[0]!.observation!, merged: true, mergeSha: mergedSha } } as typeof work[0];
  await runCycle(config, state, effects, () => now);
  await mergeWriterIdle(state);
  assert.equal(state.mergeWriter.lastMergeAt, iso(now), 'the cycle settles the delivered merge');
  assert.equal(state.mergeWriter.inFlight, null);
  // Run the cycle after settlement too: nothing remains owed for this head.
  now += 60_000;
  await runCycle(config, state, effects, () => now);
  await mergeWriterIdle(state);
  assert.equal(trials, 1, 'exactly one trial runs for the head, across the merge and the following cycle');
  assert.ok(!('advisory' in state.mergeWriter), 'the following cycle creates no advisory obligation');
});
