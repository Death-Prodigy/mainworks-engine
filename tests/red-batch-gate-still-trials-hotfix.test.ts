import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { runCycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle, mergeWriterSummary, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { batchGateFlights } from '../src/daemon/trial-slots.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { TrialRunnerError } from '../src/merge-writer/trial.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { slotsDirectoryVariable } from '../src/master/verification-slots.js';
import type { Observation, Work } from '../src/model/work.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4159: on 11-28, the batch gate on main failed every cycle with TrialRunnerError
// ("The trial's tests runner exited (status unknown) naming no failing test"), so no merge trial
// ran and 17 items (including the repairs) sat untrialled. When the batch gate on main fails
// naming no failing test, do not retry the same red gate every cycle; trial Hotfix items and
// batch-gate-repaired items against main anyway so the repair can land, while ordinary items wait.

const repository = 'owner/project';
const start = Date.parse('2026-11-28T15:44:00Z');
const iso = (at: number) => new Date(at).toISOString();
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } as NodeJS.ProcessEnv;

const previousSlots = process.env[slotsDirectoryVariable];
after(() => {
  if (previousSlots === undefined) delete process.env[slotsDirectoryVariable];
  else process.env[slotsDirectoryVariable] = previousSlots;
});

async function fixture(label: string) {
  const base = await temporaryDirectory(label);
  process.env[slotsDirectoryVariable] = join(base, 'heavy-jobs');
  const pusher = join(base, 'pusher'), coordinator = join(base, 'coordinator');
  const { origin, head: verified } = await gitRepo({ root: pusher, label: 'pusher', files: { 'graphyard.json': '{}' }, origin: true });
  let commitN = 0;
  const pushCommit = async (name: string) => {
    commitN += 1;
    await writeFile(join(pusher, `file-${commitN}.ts`), `export const v = ${commitN};\n`);
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-q', '-m', name);
    git(pusher, 'push', '-q', 'origin', 'HEAD:main');
    git(coordinator, 'fetch', '-q', 'origin', 'main');
    return git(pusher, 'rev-parse', 'HEAD');
  };
  await writeFile(join(pusher, 'initial-red.ts'), 'export const red = true;\n');
  git(pusher, 'add', '.');
  git(pusher, 'commit', '-q', '-m', 'Merge GY-4139: tip before red gate');
  git(pusher, 'push', '-q', 'origin', 'HEAD:main');
  const redTip = git(pusher, 'rev-parse', 'HEAD');
  git(base, 'clone', '-q', origin, coordinator);
  await mkdir(join(coordinator, '.graphyard'), { recursive: true });
  const gateFile = gateRecordPath(coordinator);
  await writeGateRecord(gateFile, { ...bootstrapGate(repository, verified), diagnosticsAt: iso(start) });
  return { base, coordinator, gateFile, verified, redTip, pushCommit };
}

function makeItem(id: string, key: string, title: string, baseTip: string, createdAt: number, proofs: string[] = ['unit:item-works']): Work {
  const head = sha(`head:${key}`);
  const candidate = { sha: head, baseSha: baseTip, pr: Number(key.slice(3)), branch: `graphyard/${key.toLowerCase()}-1`, author: 'worker' };
  const gates = ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({
    name,
    passed: name !== 'merge',
    reasons: name !== 'merge' ? [] : ['merge pending'],
  }));
  return workFixture({
    id, key, title, type: 'bug', priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs }],
    createdAt: iso(createdAt), updatedAt: iso(start), stageEnteredAt: iso(createdAt),
    stage: 'build', epoch: 1, submission: { epoch: 1, pr: candidate.pr }, candidate,
    observation: { source: 'control-plane', candidate, files: ['src/app.ts'], checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip, baseTipContained: true, at: iso(start) } as unknown as Observation,
    gates, sessions: [],
  });
}

test('integration:red-batch-gate-still-trials-hotfix — when the batch gate on main fails naming no failing test, the red gate does not retry every cycle, a Hotfix and a batch-gate-repaired item trial and merge, and ordinary items still wait for the gate', { timeout: 60_000 }, async () => {
  const world = await fixture('red-batch-gate-hotfix');
  const config = masterConfigSchema.parse({
    version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
    repository, baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project',
    workers: [], run: { mergeWriter: { deployKeyFile: '/keys/deploy', parallel: 2 } },
  });

  const ordinary = makeItem('w10', 'GY-10', 'Ordinary feature waiting in test', world.redTip, start - 120_000);
  const hotfix = makeItem('w4159', 'GY-4159', 'Hotfix: repair red batch gate', world.redTip, start - 60_000);
  const repair = makeItem('w4157', 'GY-4157', 'Repair trial runner exit', world.redTip, start - 30_000, ['manual:batch-gate-repaired', 'unit:runner-fix']);
  const work: Work[] = [ordinary];

  let gateCalls = 0;
  let gateFixed = false;
  const trialled: string[] = [];
  const merged: string[] = [];

  const reads: MergeWriterReads = {
    baseBranch: 'main', now: () => clock, cores: 4, parallel: 2,
    memory: async () => ({ totalBytes: 16 * 2 ** 30, availableBytes: 16 * 2 ** 30 }),
    fetch: async () => { git(world.coordinator, 'fetch', '-q', 'origin', 'main'); return git(world.coordinator, 'rev-parse', 'origin/main'); },
    git: async (args, extra) => execFileSync('git', ['-C', world.coordinator, ...args], { encoding: 'utf8', env: { ...env, ...extra } }),
    gate: { root: world.coordinator, repository },
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async (commit, _files, item): Promise<MergeTrialRun> => {
      if (item.key === 'batch-gate') {
        gateCalls += 1;
        if (!gateFixed) throw new TrialRunnerError('tests', null, null, ['tests/a.test.ts'], 0, '', commit, 10);
        return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: ['tests/a.test.ts'], proofs: {}, e2e: [] };
      }
      trialled.push(item.key);
      return {
        build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: ['tests/a.test.ts'],
        proofs: Object.fromEntries(item.criteria.flatMap(c => c.proofs).map(p => [p, { executed: 1, failed: 0 }])),
        e2e: [],
      };
    },
    push: async (_mergeSha, _baseTip) => {
      await world.pushCommit(`Merge repair onto main`);
      return 'pushed';
    },
    holds: async () => false,
    record: async (target, event) => {
      if (event.kind === 'pushed') {
        merged.push(target.key);
        const index = work.findIndex(w => w.id === target.id);
        if (index >= 0) work.splice(index, 1);
      }
    },
  };

  let clock = start;
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [...work], now: iso(clock) }),
    agents: () => [], herdr: () => ({ agents: [], available: true }),
    credentials: async () => ({}), closeSession: () => {},
    dispatch: async () => null, dispatchTick: async () => {},
    mergeWriter: reads, persist: async () => {},
  } as unknown as DaemonEffects;

  const state = emptyDaemonState(config);
  const runOneCycle = async (at: number) => {
    clock = at;
    await runCycle(config, state, effects, () => clock);
    await mergeWriterIdle(state);
    // GY-4231: runCycle starts its own batchGateStep on the pre-merge tip; let that gate flight
    // settle so the follow-up batchGateStep below starts a fresh gate on the post-merge tip.
    await batchGateFlights.get(state)?.gate;
    const gateStep = await batchGateStep({ state, effects, snapshot: { work: [...work], now: iso(clock) }, now: () => clock, log: () => {} });
    await gateStep?.gate;
  };

  // Cycle 1: reproduce the 11-28 state — batch gate fails on redTip naming no failing test.
  const firstGate = await batchGateStep({ state, effects, snapshot: { work: [...work], now: iso(clock) }, now: () => clock, log: () => {} });
  await firstGate?.gate;
  assert.equal(gateCalls, 1, 'initial gate run attempted redTip');
  const afterFail = readGateRecord(world.gateFile)!;
  assert.equal(afterFail.lastOutcome?.outcome, 'error');
  assert.match(afterFail.lastOutcome?.reason ?? '', /naming no failing test/);

  // Cycle 2 (30s later, same redTip, only ordinary item waiting):
  // - gate does NOT retry the same red tip every cycle
  // - ordinary item waits for the gate and is NOT trialled
  await runOneCycle(start + 30_000);
  assert.equal(gateCalls, 1, 'batch gate does not retry the same red tip every cycle with nothing else moving');
  assert.deepEqual(trialled, [], 'ordinary item still waits for the red batch gate');
  const waitingEntry = mergeWriterSummary(state.mergeWriter).queue.find(entry => entry.key === 'GY-10') as { waiting?: string } | undefined;
  assert.match(waitingEntry?.waiting ?? '', /batch gate/i, 'ordinary item shows it is waiting for the batch gate');

  // Cycle 3: a Hotfix item arrives in test while the gate is still red on redTip — even on a 1-slot
  // host with a busy diagnostics/gate slot, the Hotfix is trialled and merged while ordinary items wait.
  reads.cores = 2;
  reads.parallel = 1;
  batchGateFlights.set(state, { gate: null, diagnostics: new Promise<void>(() => {}) });
  work.push(hotfix);
  await runOneCycle(start + 60_000);
  batchGateFlights.set(state, { gate: null, diagnostics: null });
  reads.cores = 4;
  reads.parallel = 2;
  assert.deepEqual(trialled, ['GY-4159'], 'Hotfix item is trialled despite the red batch gate and busy slot; ordinary item still waits');
  assert.deepEqual(merged, ['GY-4159'], 'Hotfix item is merged when its trial passes');
  // Main moved after Hotfix merged, so the gate ran on the new tip (still red until gateFixed = true).
  assert.equal(gateCalls, 2, 'batch gate runs once on the new tip after Hotfix merges');

  // Cycle 4: a batch-gate-repaired item arrives while the new tip is also red naming no failing test.
  // It is trialled and merged, repairing the gate; ordinary item still waited during the red gate.
  work.push(repair);
  gateFixed = true;
  await runOneCycle(start + 90_000);
  assert.deepEqual(trialled, ['GY-4159', 'GY-4157'], 'batch-gate-repaired item is trialled despite the red batch gate; ordinary item still waits');
  assert.deepEqual(merged, ['GY-4159', 'GY-4157'], 'batch-gate-repaired item is merged when its trial passes');
  assert.equal(gateCalls, 3, 'batch gate runs on the tip after the repair merges');
  assert.equal(readGateRecord(world.gateFile)?.lastOutcome?.outcome, 'verified', 'batch gate verifies once the repair lands');

  // Cycle 5: now that the gate is green, the ordinary item trials and merges.
  await runOneCycle(start + 120_000);
  assert.deepEqual(trialled, ['GY-4159', 'GY-4157', 'GY-10'], 'ordinary item trials once the gate is green');
  assert.deepEqual(merged, ['GY-4159', 'GY-4157', 'GY-10'], 'ordinary item merges once the gate is green');
});
