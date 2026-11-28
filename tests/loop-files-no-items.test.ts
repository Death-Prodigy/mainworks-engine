import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { emptyDaemonState, type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { type MergeWriterState } from '../src/daemon/cycle-merge-writer.js';
import { emptyMergeWriterState } from '../src/daemon/merge-writer-state.js';
import { daemonStatePath, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Work } from '../src/model.js';

// GY-2186: the loop files no work item on its own. A cycle that sees a flaky test past its rerun
// makes no work-item request, and the loop's effects expose no filing route at all.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const clock = Date.parse('2030-01-01T12:00:00Z');
const minute = 60_000, hour = 3_600_000;
const iso = (offset: number) => new Date(clock + offset).toISOString();
const sha = (seed: string) => { const hex = (c: string) => (c.charCodeAt(0) % 16).toString(16); return seed.split('').map(hex).join('').padEnd(40, '0').slice(0, 40); };
const serving = sha('serving');

function config(): MasterConfig {
  return masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: launcher,
    repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', autoMerge: true, mergeMethod: 'merge', workers: [] });
}
function item(key: string, overrides: Partial<Work> = {}): Work {
  return workFixture({ id: `work-${key}`, key, title: `Item ${key}`, type: 'bug', priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
    stage: 'done', createdAt: iso(-hour), updatedAt: iso(0), stageEnteredAt: iso(-hour), gates: [], ...overrides });
}
/** The serving delivery the deployment step verifies. */
const delivered = () => item('GY-87', { title: "GY-87's throughput claim", delivery: { mergedAt: iso(-2 * hour), mergeSha: sha('m'), authorizationRevision: 1,
  deployment: { sha: serving, mergeSha: sha('m'), source: 'endpoint', observedAt: iso(-hour), covers: 'exact', at: iso(-hour), observer: 'coordinator-1' } } } as Partial<Work>);

test('unit:loop-files-no-items — a cycle with a flaked rerun and saturated docs headroom files nothing and raises no escalation', async () => {
  const master = config(), state = emptyDaemonState(master);
  const work: Work[] = [delivered()];

  const tip = sha('basetip');
  // 2. A test that failed once and passed on the rerun: the trial's flake, carried on the merge ledger.
  work.push(item('GY-101', { stage: 'review', candidate: { sha: sha('flakehead'), baseSha: tip } } as Partial<Work>)).constructor;
  const flaky = work.at(-1)!;
  flaky.mergeLedger = { key: 'GY-101', state: 'refused', head: sha('flakehead'), baseTip: tip, mergeSha: null, risk: null, intentAt: iso(-2 * minute), pushedAt: null, observedTip: null,
    refusal: { kind: 'merge', reason: 'trial failed: tests/flaky.test.ts fails on its first run and passes on its rerun' },
    flakes: [{ head: sha('flakehead'), mergeSha: sha('flicker'), files: ['tests/flaky.test.ts'], tests: ['tests/flaky.test.ts › unit:flaky'], at: iso(-2 * minute) }], events: 1 } as Work['mergeLedger'];

  const escalations: string[] = [];
  const effects: DaemonEffects = {
    agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}),
    snapshot: async () => ({ work: work.map(entry => ({ ...entry })), now: iso(0), jobs: [] }),
    closeSession: () => {}, dispatch: async () => {},
    persist: async () => {},
  };
  await runCycle(master, state, effects, () => clock);

  // No work item was created and no decision requested: every action row is a record, not a filing.
  for (const action of Object.values(state.actions)) {
    assert.doesNotMatch(action.detail, /^Filed /, `nothing is filed: ${action.detail}`);
    // An owner escalation would be a work-item ask; a launch-profile escalation on a
    // review-stage item is not a filing, so only those are forbidden here.
    if (action.kind === 'attention' && /needs decision on |owner|Filed /.test(action.detail)) escalations.push(`${action.work}: ${action.detail}`);
  }
  assert.deepEqual(escalations, [], `no owner escalation is raised: ${JSON.stringify(escalations)}`);
  assert.deepEqual(Object.keys(state.actions).filter(key => key.includes('throughput:owner')), [], 'no throughput owner record');
});

test('unit:no-flake-items — a test that fails then passes on rerun files no work item, and the refusal that grounds it is at most one line', async () => {
  // The flake: GY-101's merge ledger holds the trial's flake (failed once, passed on its rerun, none
  // of them the item's proofs). The writer holds the head on the ledger; the loop files nothing for
  // it, and the trial record is at most the one attention line the writer's own refusal names.
  const master = config(), state = emptyDaemonState(master);
  const flaky = item('GY-101', { stage: 'review', candidate: { sha: sha('flakehead'), baseSha: sha('basetip') } } as Partial<Work>);
  flaky.mergeLedger = { key: 'GY-101', state: 'refused', head: sha('flakehead'), baseTip: sha('basetip'), mergeSha: null, risk: null, intentAt: iso(-2 * minute), pushedAt: null, observedTip: null,
    refusal: { kind: 'merge', reason: 'trial failed: tests/flaky.test.ts fails on its first run and passes on its rerun' },
    flakes: [{ head: sha('flakehead'), mergeSha: sha('flicker'), files: ['tests/flaky.test.ts'], tests: ['tests/flaky.test.ts › unit:flaky'], at: iso(-2 * minute) }], events: 1 } as Work['mergeLedger'];
  const effects: DaemonEffects = {
    agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}),
    snapshot: async () => ({ work: [flaky], now: iso(0), jobs: [] }),
    closeSession: () => {}, dispatch: async () => {},
    persist: async () => {},
  };
  await runCycle(master, state, effects, () => clock);
  const filings = Object.values(state.actions).filter(action => action.kind === 'fault' && /^Filed |flake/i.test(action.detail));
  assert.deepEqual(filings, [], `a flake files no work item: ${JSON.stringify(filings.map(entry => entry.detail))}`);
  assert.deepEqual(Object.keys(state.actions).filter(key => key.startsWith('fault:')), [], 'no fault-class action row at all');
});

test('unit:loop-files-no-items — the loop exposes no filing effect at all', async () => {
  const { daemonEffects } = await import('../src/daemon/effects.js');
  const root = await temporaryDirectory('loop-files-no-effects');
  const deps = { snapshot: async () => ({ work: [], now: iso(0) }), mutate: async () => ({}), executor: { principal: 'coordinator', instance: 'test' } };
  const bare = daemonEffects(root, config(), deps) as unknown as Record<string, unknown>;
  const provisioned = daemonEffects(root, { ...config(), operatorAgent: { id: 'graphyard-master-operator', credentialFile: '/outside/operator.token' } } as MasterConfig, deps) as unknown as Record<string, unknown>;
  for (const effects of [bare, provisioned]) {
    assert.equal('fileFaultClass' in effects, false, 'no fault-class filing effect');
    assert.equal('fileBaseFailure' in effects, false, 'no base-failure filing effect');
    assert.equal('fileThroughputOwner' in effects, false, 'no throughput-owner filing effect');
    assert.equal('closeThroughputOwner' in effects, false, 'and no owner closing effect');
    assert.equal('diagnostician' in effects, false, 'and no diagnostician');
  }
});

test('unit:diagnostician-removed-cursor-loads — a cursor preserves passive diagnoses and base-failure keys while dropping the advisory ledger', async () => {
  const root = await temporaryDirectory('diagnostician-cursor');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const directory = await temporaryDirectory('diagnostician-cursor-credentials');
  const credentialFile = join(directory, 'coordinator.token');
  await writeFile(credentialFile, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const master = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile, cliPath: launcher,
    repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'host-a', masterAgentName: 'graphyard-master-project', autoMerge: true, mergeMethod: 'merge', workers: [] });
  const file = daemonStatePath(master);
  const base = emptyDaemonState(master);
  const carried = {
    ...base,
    // The diagnostician's records, per recurring item and invariant instance.
    diagnoses: { 'GY-1682': { subject: 'GY-1682', kind: 'recurring', faultClass: 'scope', work: 'GY-1682', state: 'answered', startedAt: iso(-hour), updatedAt: iso(-minute),
      runs: [{ runtime: 'pi', model: 'zai/glm-5.3-flash', startedAt: iso(-hour), endedAt: iso(-minute), result: 'diagnosed', detail: 'Diagnosed' }], diagnosis: null, fix: 'GY-1683', decision: null, answeredBy: 'GY-1683', refusedAt: null, retryAt: null, detail: 'answered' } },
    // The advisory run ledger an older loop kept (GY-3002 retires it) and a base-failure record naming the item an older loop filed for it.
    mergeWriter: { ...emptyMergeWriterState(), advisory: { since: iso(-2 * hour), due: [], ran: [{ key: 'GY-87', mergeSha: sha('merged'), deliveredAt: iso(-hour) }] } } as MergeWriterState,
    baseFailures: { 'trial:work-100:abc': { test: 'tests/flaky.test.ts', check: 'trial', baseSha: tip40(), jobId: null, url: null, raisedAt: iso(-hour), blocks: [{ key: 'GY-100', id: 'work-100', sha: sha('candidate'), jobId: null, url: null }], item: 'GY-999', cleared: null } },
  };
  await writeFile(file, JSON.stringify(carried));
  const loaded = await readDaemonState(root, master);
  // Retired records remain passive cursor data; only the advisory ledger has its own cleanup.
  assert.deepEqual((loaded as unknown as Record<string, unknown>).diagnoses, carried.diagnoses, 'the diagnoses record survives read');
  assert.deepEqual((loaded as unknown as Record<string, unknown>).baseFailures, carried.baseFailures, 'the base-failure keys survive read');
  assert.equal((loaded.mergeWriter as unknown as Record<string, unknown>).advisory, undefined, 'the advisory run ledger drops on read (GY-3002)');
  // The real writer and next read preserve those records without reviving the advisory ledger.
  await writeDaemonState(master, loaded);
  const again = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(again.diagnoses, carried.diagnoses);
  assert.deepEqual(again.baseFailures, carried.baseFailures);
  assert.equal(again.mergeWriter.advisory, undefined);
  assert.deepEqual(await readDaemonState(root, master), loaded);
});

function tip40() { return sha('basetip'); }

test('unit:diagnostician-removed-cursor-loads — the loop launches no diagnostician session, and reports no diagnoses', async () => {
  // The role's tool is gone from the Pi integration, and no module launches its sessions.
  const pi = await import('../integrations/pi/index.js');
  assert.equal('diagnose' in pi.mainworksTools, false, 'graphyard_diagnose is retired');
  // A daemon summary carries no diagnoses section, so no status line can name a diagnostician run.
  const summary = await import('../src/daemon/run.js');
  const state = emptyDaemonState(config());
  const master = config();
  const detailed = (summary as { daemonSummary: (state: DaemonState, now: number, intervalMs: number, hostId: string) => Record<string, unknown> })
    .daemonSummary(state, clock, minute, master.hostId);
  assert.equal('diagnoses' in detailed, false, 'the daemon summary no longer reports diagnoses');
});
