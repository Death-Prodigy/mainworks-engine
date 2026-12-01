import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { workersCommand } from '../src/cli/master-registry.js';
import { runCycle } from '../src/daemon/cycle.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { loadMasterConfig, saveWorkerProfile, setupMaster } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { liveRuns } from '../src/runner/registry.js';
import type { Principal, Work } from '../src/model.js';
import { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';
import { apiOk } from './helpers/api.js';

// GY-3285: an install runs as many workers as its registry's worker role allows. The real control
// plane, agent registry, loop cycle, worker-pool growth, per-worker claim/workspace/submit and
// headless dispatch; the only substitute is the runtime session executor, which waits until
// released and then submits its head under its own lease.
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const worker: Principal = { id: 'worker-a', role: 'worker' };
const token = (principal: Principal) => `${principal.id}-token-${'x'.repeat(32)}`;
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const accounts = ['claude', 'codex', 'muse'];
let store: Store, registry: AgentRegistry;
let root: string, scratch: string, checkouts: string, bin: string, url: string, hostId: string;
const baseSha = '1'.repeat(40);
const commitSha = '2'.repeat(40);
const homes = new Map<string, string>();
const startedByHome = new Map<string, string[]>();
const releaseWaiters: (() => void)[] = [];
let released = false;

const waitForRelease = () => released ? Promise.resolve() : new Promise<void>(resolve => releaseWaiters.push(resolve));
const headlessExec: HeadlessExec = async (_command, args, options) => {
  const home = options.env.RUNTIME_HOME;
  assert.ok(home && [...homes.values()].includes(home), `headless worker must run under a registered account RUNTIME_HOME, got ${home}`);
  const [, key, epoch] = /complete (GY-\d+) (\d+) --head/.exec(args.join(' ')) ?? [];
  assert.ok(key && epoch, `headless worker prompt must name complete GY-N EPOCH --head: ${args.slice(-2).join(' ')}`);
  startedByHome.set(home, [...(startedByHome.get(home) ?? []), key]);
  await waitForRelease();
  const workerToken = (await readFile(options.env.GRAPHYARD_TOKEN_FILE!, 'utf8')).trim();
  await apiOk(url, workerToken, `work/${key}/submit`, { method: 'POST', body: { epoch: Number(epoch), head: commitSha }, headers: { 'Idempotency-Key': `${key}:${epoch}` } });
  return '';
};

useTestStore('workers-follow-registry', { storeOptions: { migrated: true }, credentials: [coordinator, worker].map(principal => ({ ...principal, token: token(principal) })) }, async ctx => {
  ({ store, url } = ctx);
  scratch = await temporaryDirectory('workers-follow-registry');
  [root, checkouts, bin] = await Promise.all([
    temporaryDirectory('coordinator', scratch),
    temporaryDirectory('checkouts', scratch),
    temporaryDirectory('bin', scratch),
  ]);
  const credentials = await temporaryDirectory('credentials', scratch);
  ctx.engine.gitRunner = async args => {
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${args.at(-1)?.startsWith(commitSha) ? commitSha : baseSha}\n`, stderr: '' };
    if (args[0] === 'merge-base') return { status: 0, stdout: `${baseSha}\n`, stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  await Promise.all([
    mkdir(join(root, '.git', 'objects'), { recursive: true }),
    mkdir(join(root, '.git', 'refs'), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n'),
    writeFile(join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/owner/project.git\n'),
  ]);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  await setupMaster(root, { url, token: token(coordinator), cliPath: launcher, credentialDirectory: credentials, run: { worktreeRoot: checkouts } });
  // The install has ONE worker profile, under one configured worker principal.
  const credentialFile = join(credentials, 'worker-a.token');
  await writeFile(credentialFile, token(worker), { mode: 0o600 });
  await saveWorkerProfile(root, { name: 'launch', principal: worker.id, agentName: 'eng-a', mode: 'launch', kind: 'claude', credentialFile }, async () => ({ actor: worker }));
  // The registry worker role: three accounts at concurrency 2.
  registry = new AgentRegistry(store);
  hostId = (await loadMasterConfig(root)).hostId;
  const runtimes: unknown[] = [], fleet: unknown[] = [];
  await Promise.all(accounts.map(async name => {
    const home = await temporaryDirectory(name, scratch); homes.set(name, home);
    await Promise.all([
      writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } })),
      writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key', anthropic: { type: 'api', key: 'fixture-key' } })),
      writeFile(join(home, 'cli-config.json'), JSON.stringify({ authInfo: { userId: name } })),
      writeFile(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 }),
    ]);
    runtimes.push({ name, launch: { kind: name, args: [], headlessArgs: ['one-task', '--prompt', '{request}'], environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model' } });
    fleet.push({ enabled: true, maxSessions: null, name, runtime: name, model: 'fixture', credential: { host: hostId, home } });
  }));
  await registry.mutate(coordinator, 'apply', { runtimes, accounts: fleet, models: [{ name: 'fixture', id: 'fixture-model' }], roles: [{ name: 'worker', accounts, concurrency: 2 }], reason: 'three accounts at concurrency 2' }, randomUUID());
  await registry.observe(coordinator, { host: hostId, observations: accounts.map(account => ({ account, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } })) }, randomUUID());
});

const api = (method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token(coordinator), path, { method, body });
const snapshot = () => api('GET', 'work-snapshot') as Promise<{ work: Work[]; now: string }>;
async function readyItems(from: number) {
  const at = new Date().toISOString();
  const rows = Array.from({ length: 6 }, (_, i) => {
    const n = from + i;
    return workFixture({ id: randomUUID(), key: `GY-${n}`, title: `Item ${n}`, description: 'Write change.txt.', type: 'bug', priority: 1,
      criteria: [{ id: 'AC-1', text: 'change.txt exists', proofs: ['unit:works'] }], createdAt: at, updatedAt: at, stageEnteredAt: at });
  });
  await store.pool.query(
    `INSERT INTO work_items(id, document) VALUES ${rows.map((_, i) => `($${i * 2 + 1},$${i * 2 + 2})`).join(',')}`,
    rows.flatMap(work => [work.id, JSON.stringify(work)]),
  );
}
const items = async (from: number) => (await snapshot()).work.filter(item => { const n = Number(item.key.slice(3)); return n >= from && n < from + 6; });

/** Claim the item and register its workspace directly on the control plane with the worker profile's own token. */
async function prepareInProcess(work: Work, profile: { credentialFile?: string }) {
  const workerToken = (await readFile(profile.credentialFile!, 'utf8')).trim();
  const claimed = await apiOk(url, workerToken, `work/${work.id}/claim`, { method: 'POST', body: {} }) as Work;
  const epoch = claimed.epoch;
  const branch = `graphyard/${work.key.toLowerCase()}-${epoch}`;
  const path = join(checkouts, `${work.key}-${epoch}`);
  await mkdir(path, { recursive: true });
  await apiOk(url, workerToken, `work/${work.id}/workspace`, { method: 'POST', body: { epoch, path, branch, host: hostId } });
  return { epoch, path, base: baseSha, branch, work: claimed };
}

/** One loop cycle: the production registry read, worker-pool growth, credentials, session records and worker listing; dispatch runs the real launcher with in-process claim/workspace and headless executor. */
async function cycle(state: ReturnType<typeof emptyDaemonState>) {
  const config = await loadMasterConfig(root);
  const mutate = (path: string, data: unknown) => api('POST', path, data);
  const production = daemonEffects(root, () => config, { snapshot, mutate, headless: headlessExec });
  const effects: DaemonEffects = {
    snapshot, agents: () => [],
    herdr: async () => ({ agents: liveRuns().filter(entry => entry.role === 'worker').map(entry => ({ name: entry.name, agent: entry.agent, agent_status: 'working' as const })), available: true }),
    credentials: production.credentials, closeSession: () => {}, recordSession: production.recordSession,
    registry: production.registry, growWorkers: production.growWorkers, persist: async () => {},
    dispatch: (work, profile, _agents, read, launch) => dispatchWork(root, work, profile, { allWork: read.work, observedAt: read.now, headless: headlessExec, startupMs: 0, remoteHost: async () => null, verificationMaps: async () => [],
      prepare: () => prepareInProcess(work, profile),
      capacity: event => mutate(`work/${work.id}/capacity`, event), ...launch }),
  };
  await runCycle(config, state, effects);
  return state;
}
const status = async () => masterStatusReport(root, await loadMasterConfig(root), path => api('GET', path), async () => { throw new Error('no git in the fixture'); });
const workerRuns = () => liveRuns().filter(entry => entry.role === 'worker');
const starts = async () => accounts.flatMap(account => startedByHome.get(homes.get(account)!) ?? []);
async function finish(from: number) {
  released = true;
  for (const wake of releaseWaiters.splice(0)) wake();
  await until(async () => !workerRuns().length && (await items(from)).every(item => !item.lease), 'worker runs exit and leases clear', 60_000, 10);
  released = false;
}

test('e2e:workers-follow-registry — one worker profile and a worker role of 3 accounts at concurrency 2: six ready items run as six concurrent headless workers, each under its own identity; master workers 1 limits it to three', async () => {
  const state = emptyDaemonState(await loadMasterConfig(root));
  await readyItems(9700);
  // A launch that loses a race for the shared Git store costs nothing and is retried on the next cycle, as in the loop.
  for (let cycles = 0; cycles < 6 && workerRuns().length < 6; cycles++) await cycle(state);

  // Six worker sessions at once, each item claimed under a worker identity of its own.
  assert.equal(workerRuns().length, 6, JSON.stringify(Object.values(state.actions).map(action => action.detail)));
  const leased = await items(9700);
  const owners = leased.map(item => item.lease?.owner).sort();
  assert.deepEqual(owners, ['worker-a', 'worker-a-2', 'worker-a-3', 'worker-a-4', 'worker-a-5', 'worker-a-6'], 'each session holds its item under its own worker identity');
  await until(async () => (await starts()).length >= 6, 'all six model sessions start', 30_000, 10);
  assert.deepEqual((await starts()).sort(), leased.map(item => item.key).sort(), 'six model sessions run at once, one per item');
  assert.equal((await loadMasterConfig(root)).workers.length, 6, 'the loop added the worker profiles');
  assert.equal((await registry.document(coordinator)).sessions.filter(session => session.role === 'worker' && !session.endedAt).length, 6);
  assert.equal((await status()).workers, '6/6', 'master status shows running/allowed');

  // The six sessions each submit their own head and end.
  // A launch retried after a shared Git store race holds epoch > 1, so match each item's leased epoch.
  const leasedEpochs = new Map(leased.map(item => [item.key, item.lease!.epoch]));
  await finish(9700);
  assert.ok((await items(9700)).every(item => item.submission?.epoch === leasedEpochs.get(item.key)), 'every worker submitted its head');

  // One command lowers the limit: one session per account, three at once.
  const set = await workersCommand(['1'], { read: path => api('GET', path), write: (path, data) => api('POST', path, data) });
  assert.equal(set.allowed, 3);
  await readyItems(9800);
  for (let cycles = 0; cycles < 6 && workerRuns().length < 3; cycles++) await cycle(state);
  assert.equal(workerRuns().length, 3, JSON.stringify(Object.values(state.actions).map(action => action.detail)));
  await cycle(state);
  assert.equal(workerRuns().length, 3, 'a second cycle launches no fourth worker');
  assert.equal((await items(9800)).filter(item => item.lease).length, 3);
  assert.equal((await status()).workers, '3/3');
  await finish(9800);
});
