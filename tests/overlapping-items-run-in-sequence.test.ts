import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { emptyDaemonState, type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { type HerdrAgent } from '../src/master/herdr.js';
import type { Principal, Work } from '../src/model.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { workFixture } from './helpers/work-fixture.js';
import { apiOk } from './helpers/api.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-3539: a file an item declares in plannedFiles is advisory. With 12 workers allowed, holding
// release and dispatch on planned files left 2 working; the merge queue and base refresh integrate
// overlapping edits, so items declaring the same file run beside each other.

const repository = 'owner/overlap-sequence';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const loopId = 'graphyard-master-overlap-operator';
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const workers: Principal[] = ['a', 'b', 'c', 'd'].map(name => ({ id: `worker-${name}`, role: 'worker', sessionKind: 'ai' }));
const credentials = [operator, coordinator, ...workers].map(principal => ({ ...principal, token: `overlap-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
let agentToken: string;
let url: string;

const ok = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}) => apiOk(url, bearer, path, { method, body, headers });
const file = (title: string, plannedFiles?: string[]) => ok(token(operator.id), 'POST', 'work', { why: 'w', simplest: 's',
  title, type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:overlapping-items-run-in-sequence', 'e2e:fixture'] }],
  policy: { checks: ['test'], review: true }, ...(plannedFiles ? { plannedFiles } : {}),
}) as Promise<Work>;

const profile = (name: string, principal: string): WorkerProfile =>
  ({ name, principal, agentName: `agent-${name}`, mode: 'launch', kind: 'claude', credentialFile: `/srv/credentials/${name}.token`, agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile);
const masterConfig = (): MasterConfig => masterConfigSchema.parse({
  version: 1, url, credentialFile: '/outside/coordinator.token', cliPath: '/outside/bin/graphyard.mjs',
  repository, baseBranch: 'main', githubAppId: 1234, hostId: 'loop-host', masterAgentName: 'graphyard-master-overlap', autoMerge: true, mergeMethod: 'merge',
  operatorAgent: { id: loopId, credentialFile: '/outside/operator-agent.token' },
  workers: workers.map((worker, index) => profile(`p${index}`, worker.id)),
});

useTestStore('overlap-sequence', { leaseSeconds: 300, repository, credentials }, async ctx => {
  ({ url } = ctx);
  agentToken = `loop-agent-${randomUUID()}`;
  await ok(token(operator.id), 'POST', 'operator-agents', { id: loopId, displayName: 'Master loop', capabilities: [],
    scope: { repositories: [repository], workItems: ['*'] }, token: agentToken, reason: 'the loop applies its decisions under its own identity' });
});

test('integration:overlapping-items-run-in-sequence — backlog items declaring the same file keep their planned files and are released and dispatched beside items on other files or declaring none', async () => {
  const first = await file('Refactor engine A', ['src/engine.ts']);
  const second = await file('Refactor engine B', ['src/engine.ts', 'src/release.ts']);
  const other = await file('Refactor close', ['src/server/close.ts']);
  const undeclared = await file('Declares nothing');
  assert.deepEqual(first.plannedFiles, ['src/engine.ts']);
  const revised = await ok(token(operator.id), 'POST', `work/${second.id}/requirements`, {
    expectedPolicyRevision: second.policyRevision, reason: 'Keep the declared overlap through requirement changes',
    criteria: second.criteria, dependencies: [], exclusiveResources: [], plannedFiles: ['src/engine.ts', 'src/release.ts'],
  });
  assert.deepEqual(revised.plannedFiles, ['src/engine.ts', 'src/release.ts']);

  const herdr = { agents: [] as HerdrAgent[] };
  const config = masterConfig();
  const released: string[] = [], claims: string[] = [];
  const effects: DaemonEffects = {
    agents: () => herdr.agents,
    herdr: () => ({ agents: herdr.agents, available: true }),
    credentials: async () => Object.fromEntries(config.workers.map(entry => [entry.name, { available: true, reason: null }])),
    snapshot: async () => {
      const snapshot = await ok(token(coordinator.id), 'GET', 'work-snapshot', undefined, { [coordinationViewHeader]: 'coordination' });
      return { work: snapshot.work as Work[], now: snapshot.now };
    },
    closeSession: () => {},
    release: async (item, reason) => {
      released.push(item.key);
      return ok(agentToken, 'POST', `work/${item.id}/ready`, { expectedRevision: item.revision, reason });
    },
    dispatch: async (item, chosen) => {
      const claimed = await ok(token(chosen.principal), 'POST', `work/${item.id}/claim`, {}) as Work;
      herdr.agents = [...herdr.agents, { name: chosen.agentName, pane_id: `pane-${item.key}`, agent: 'claude', agent_status: 'working' }];
      claims.push(item.key);
      return { pane: `pane-${item.key}`, epoch: claimed.epoch };
    },
    persist: async () => {},
  };
  const state: DaemonState = emptyDaemonState(config);

  await runCycle(config, state, effects);
  // GY-3539: planned files are advisory; items declaring the same file are released and dispatched together.
  assert.deepEqual(new Set(released), new Set([first.key, second.key, other.key, undeclared.key]), 'every backlog item is released together');
  assert.deepEqual(new Set(claims), new Set([first.key, second.key, other.key, undeclared.key]), 'items on the same and on other files are dispatched in parallel');
});

test('unit:overlapping-items-run-in-sequence — two released items declaring the same file, neither in flight, both dispatch in one cycle', async () => {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const ready = (key: string, plannedFiles: string[]) => workFixture({ key, type: 'chore', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:x'] }],
    createdAt: at, updatedAt: at, stageEnteredAt: at, plannedFiles });
  const config = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/c.token', cliPath: '/outside/bin/graphyard.mjs', repository, baseBranch: 'main', githubAppId: 1234,
    hostId: 'h', masterAgentName: 'graphyard-master-unit', autoMerge: true, mergeMethod: 'merge', workers: [profile('one', 'w1'), profile('two', 'w2'), profile('three', 'w3')] });
  const log: string[] = [];
  const effects: DaemonEffects = {
    agents: () => [], credentials: async () => Object.fromEntries(config.workers.map(entry => [entry.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: [ready('GY-1', ['src/engine.ts']), ready('GY-2', ['src/engine.ts']), ready('GY-3', ['src/release.ts'])], now: new Date().toISOString() }),
    closeSession: () => {}, dispatch: async item => { log.push(item.key); }, persist: async () => {},
  };
  await runCycle(config, emptyDaemonState(config), effects);
  assert.deepEqual(log.sort(), ['GY-1', 'GY-2', 'GY-3']);
});
