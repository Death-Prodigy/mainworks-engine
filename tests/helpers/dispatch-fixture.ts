import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupMaster } from '../../src/master/config.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../../src/master/profiles.js';
import { herdrSubcommand, isHerdrCommand, type HerdrAgent } from '../../src/master/herdr.js';
import { masterStatusReport } from '../../src/cli/master-status.js';
import { daemonStatePath, emptyDaemonState, type DaemonState } from '../../src/daemon/state.js';
import type { DaemonEffects } from '../../src/daemon/effects.js';
import type { MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import type { DispatchEffects } from '../../src/dispatch/effects.js';
import type { MergePorts } from '../../src/merge-writer/executor.js';
import type { Principal, Work } from '../../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../../src/model-boundary/repository-policy.js';
import type { Store } from '../../src/store.js';
import { apiOk } from './api.js';
import { gitRepo } from './git-repo.js';
import { temporaryDirectory } from './temp-dirs.js';
import { useTestStore } from './test-store.js';
import { workFixture } from './work-fixture.js';

export const dispatchLauncher = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));
export const dispatchTokens = { coordinator: 'coordinator-token-'.padEnd(40, 'x'), worker: 'worker-token-'.padEnd(40, 'x') };

export function dispatchWorkItem(key: string, overrides: Partial<Work> & Record<string, unknown> = {}): Work {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  return workFixture({ key, createdAt: at, updatedAt: at, stageEnteredAt: at, ...overrides });
}

export function dispatchWorkerProfile(name: string, overrides: Partial<WorkerProfile> = {}): WorkerProfile {
  return { name, principal: `${name}-principal`, agentName: `agent-${name}`, mode: 'launch', kind: 'codex', credentialFile: `/outside/${name}.token`, agentArgs: [], approvals: 'auto', environment: {}, ...overrides } as WorkerProfile;
}

export function dispatchMasterConfig(overrides: Record<string, unknown> = {}): MasterConfig {
  return masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/unused/coordinator.token', cliPath: dispatchLauncher, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', autoMerge: true, mergeMethod: 'merge', workers: [], ...overrides });
}

export function daemonEffectsFixture(overrides: Partial<DaemonEffects> = {}): DaemonEffects {
  return {
    agents: () => [],
    credentials: async profiles => Object.fromEntries(profiles.map(entry => [entry.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: [], now: new Date().toISOString() }),
    closeSession: () => {}, dispatch: async () => {}, persist: async () => {},
    ...overrides,
  };
}

export function dispatchEffectsFixture(overrides: Partial<DispatchEffects> = {}): DispatchEffects {
  return {
    snapshot: async () => ({ work: [], now: new Date().toISOString() }),
    agents: () => [],
    credentials: async profiles => Object.fromEntries(profiles.map(entry => [entry.name, { available: true, reason: null }])),
    reconcileReviews: async () => ({ reviews: [] }), reconcileProducers: async () => ({ producers: [] }),
    launchReview: async () => ({ pane: 'pane-review' }), launchProducer: async () => ({ pane: 'pane-proof' }),
    persist: async () => {}, ...overrides,
  };
}

export function allowDispatchE2ePolicy() {
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
}

export async function dispatchTokenFile(label: string, token = dispatchTokens.coordinator) {
  const file = join(await temporaryDirectory(label), 'coordinator.token');
  await writeFile(file, token, { mode: 0o600 });
  return file;
}

export async function setupDispatchMaster(root: string, credentialDirectory: string, url = 'https://graphyard.example') {
  const credential = join(credentialDirectory, 'worker.token');
  await writeFile(credential, dispatchTokens.worker, { mode: 0o600 });
  await setupMaster(root, { url, token: dispatchTokens.coordinator, cliPath: dispatchLauncher, credentialDirectory },
    (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch);
  return credential;
}

export const pressureText = (avg60: number) => `some avg10=${avg60.toFixed(2)} avg60=${avg60.toFixed(2)} avg300=${avg60.toFixed(2)} total=987654321\nfull avg10=1.00 avg60=1.00 avg300=1.00 total=987654321\n`;
export const statText = (ticks: number, steal: number) => `cpu  100 100 100 ${1000 + ticks} 10 10 10 ${steal} 0 0\ncpu0 100 100 100 ${1000 + ticks} 10 10 10 ${steal} 0 0\n`;

const sha1 = (seed: string) => createHash('sha1').update(seed).digest('hex');
const cpuGates = (passed: string[]) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed.includes(name), reasons: passed.includes(name) ? [] : [`${name} refused`] }));

export function cpuDispatchHarness(options: { label: string; proof: string; e2eProof: string; repository: string; mergeWriterExtra?: Record<string, unknown> }) {
  allowDispatchE2ePolicy();
  const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
  const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
  const workerA: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
  const credentials = [operator, coordinator, workerA].map(principal => ({ ...principal, token: `cpu-${principal.id}-${'x'.repeat(32)}` }));
  const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
  const tip = sha1('cpu-main-tip');
  const profile = dispatchWorkerProfile('w1', { principal: workerA.id, kind: 'claude', credentialFile: '/outside/w1.token' });
  let store: Store, url: string;
  useTestStore(options.label, { leaseSeconds: 7200, repository: options.repository, credentials }, ctx => { ({ store, url } = ctx); });
  const ok = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, bearer, path, { method, body });
  const coordinationSnapshot = (): Promise<{ work: Work[]; now: string }> => apiOk(url, token(coordinator.id), 'work-snapshot', { headers: { 'X-Graphyard-View': 'coordination' } });
  const reload = async (id: string) => (await coordinationSnapshot()).work.find(item => item.id === id)!;
  const file = (title: string) => ok(token(operator.id), 'POST', 'work', { title, why: 'w', simplest: 's', type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: [options.proof, options.e2eProof] }], policy: { checks: ['test'], review: true } }) as Promise<Work>;
  const fileReady = async (title: string) => { const item = await file(title); await ok(token(operator.id), 'POST', `work/${item.id}/ready`, {}); return item; };
  return {
    reload, fileReady,
    async reset(dirLabel: string) {
      await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
      const config = dispatchMasterConfig({ url, credentialFile: join(await temporaryDirectory(dirLabel), 'coordinator.token'), cliPath: '/bin/graphyard', repository: options.repository, hostId: 'cpu-host', masterAgentName: 'graphyard-master-cpu', workers: [profile] });
      return { config, state: emptyDaemonState(config) };
    },
    async seedWork(config: MasterConfig) {
      const readyItem = await fileReady('Ready'), runningItem = await fileReady('Running');
      const claimed = await ok(token(workerA.id), 'POST', `work/${runningItem.id}/claim`, {}) as Work;
      await ok(token(workerA.id), 'POST', `work/${runningItem.id}/session`, { id: `${workerA.id}:${claimed.epoch}`, kind: 'implementation', principal: workerA.id, epoch: claimed.epoch, runtime: 'claude', host: config.hostId, pane: 'pane-gy2', agentName: 'agent-running', attach: 'herdr pane attach pane-gy2', subject: 'GY Running: already running', state: 'running' });
      const submitted = await file('Submitted');
      const candidate = { sha: sha1('cpu-head'), baseSha: tip, pr: 3, branch: 'graphyard/gy-3-1', author: workerA.id };
      await store.pool.query('UPDATE work_items SET document = document || $1::jsonb WHERE id = $2', [JSON.stringify({ stage: 'build', ready: true, epoch: 1, submission: { epoch: 1, pr: 3 }, candidate, gates: cpuGates(['ready', 'build', 'review', 'test']), observation: { source: 'control-plane', candidate, files: ['src/app.ts'], checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip: tip, baseTipContained: true, at: new Date().toISOString() } }), submitted.id]);
      return { readyItem, runningItem, submitted };
    },
    effects(herdr: { agents: HerdrAgent[] }, reading: DaemonEffects['cpuPressure']) {
      const seen = { dispatched: [] as string[], trials: 0, closed: [] as string[], ticks: [] as (string | undefined)[] };
      const ports: MergePorts = {
        baseBranch: 'main', now: () => Date.now(), fetch: async () => tip, merge: async head => ({ mergeSha: sha1(`merge:${head}`), files: ['src/app.ts'] }),
        trial: async () => { seen.trials += 1; return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: ['tests/item.test.ts'], proofs: { [options.proof]: { executed: 1, failed: 0 }, [options.e2eProof]: { executed: 1, failed: 0 } } }; },
        push: async () => 'pushed', holds: async () => false, record: async () => {},
      };
      return { seen, daemon: daemonEffectsFixture({ snapshot: coordinationSnapshot, agents: () => herdr.agents, herdr: () => ({ agents: herdr.agents, available: true }), credentials: async () => ({ w1: { available: true, reason: null } }), closeSession: pane => { seen.closed.push(pane); }, dispatch: async item => { seen.dispatched.push(item.key); return { pane: 'pane-gy1', epoch: 1 }; }, cpuPressure: reading, dispatchTick: async (_snapshot, held) => { seen.ticks.push(held); }, mergeWriter: (options.mergeWriterExtra ? { ...ports, ...options.mergeWriterExtra } : ports) as MergeWriterReads }) };
    },
    async status(config: MasterConfig, state: DaemonState) {
      await writeFile(daemonStatePath(config), JSON.stringify(state));
      const { root } = await gitRepo({ label: `${options.label}-status` });
      return masterStatusReport(root, config, coordinationSnapshot as () => Promise<any>, async (command, args) =>
        isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [{ name: 'agent-running', pane_id: 'pane-gy2', agent_status: 'working' }] }) : 'Coordinating work.') : `${'b'.repeat(40)}\n`);
    },
  };
}
