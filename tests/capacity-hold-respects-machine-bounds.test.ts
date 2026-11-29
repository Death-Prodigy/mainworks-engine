import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { emptyDaemonState, type DaemonState } from '../src/daemon/state.js';
import { profileHealth } from '../src/daemon/sessions.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { observedExhaustions, recordObservedExhaustion, selectAccount } from '../src/master/environments.js';
import { type HerdrAgent } from '../src/master/herdr.js';
import type { Principal, Work } from '../src/model.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// Fixture filings obey the same E2E contract as real work.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { apiOk } from './helpers/api.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-1708 AC-2: mid-attempt exhaustion hold never launches a second session on the spent account,
// never double-counts the attempt, and keeps role bound counters truthful through the redispatch.

const repository = 'owner/capacity-bounds';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const workerA: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, workerA, coordinator].map(principal => ({ ...principal, token: `bounds-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string, home: string;

const ok = (principal: Principal, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token(principal), path, { method, body });
const reload = async (id: string) => (await store.list()).find(item => item.id === id)!;
/** One epoch's worker exhaustion and attempt counts: a double count shows as two rows. */
const workerAttemptLedger = (work: Work, epoch: number) => {
  const exhaustions = (work.capacity?.exhaustions ?? []).filter(e => e.role === 'worker' && e.epoch === epoch);
  const attempts = (work.pipeline?.attempts ?? []).filter(e => e.epoch === epoch);
  return { exhaustions: exhaustions.length, attempts: attempts.length, released: attempts.filter(e => e.end === 'released').length,
    open: attempts.filter(e => e.end === null).length, preservedCommit: exhaustions.find(e => e.partialWork.state === 'committed')?.partialWork.commit ?? null };
};

useTestStore('capacity-hold-respects-machine-bounds', { leaseSeconds: 300, repository, credentials }, async ctx => {
  ({ store, url } = ctx);
  home = await temporaryDirectory('capacity-bounds');
  await mkdir(join(home, 'env-a'), { recursive: true });
  await mkdir(join(home, 'env-b'), { recursive: true });
  await writeFile(join(home, 'env-a/.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', refreshToken: 'x' } }));
  await writeFile(join(home, 'env-b/auth.json'), JSON.stringify({ tokens: { access_token: 'x' } }));
});

test('unit:capacity-hold-respects-machine-bounds — a held account is not re-selected, a finished agent whose lease ended frees its profile, and the spent epoch is counted once', async () => {
  await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
  const now = Date.now();
  const resetsAt = new Date(now + 3_600_000).toISOString();
  const config = masterConfigSchema.parse({
    version: 1, url, credentialFile: join(home, 'coordinator.token'), cliPath: join(process.cwd(), 'bin/graphyard.mjs'),
    repository, baseBranch: 'main', githubAppId: 4242, hostId: 'loop-host', masterAgentName: 'graphyard-master-bounds',
    workers: [{ name: 'builder', principal: workerA.id, agentName: 'agent-builder', mode: 'launch', kind: 'claude', credentialFile: join(home, 'builder.token'), accounts: ['env-a', 'env-b'] }],
    environments: [
      { name: 'env-a', kind: 'claude', home: join(home, 'env-a') },
      { name: 'env-b', kind: 'codex', home: join(home, 'env-b') },
    ],
  }) as MasterConfig;
  // GY-3030: the control-plane registry is the only authority for accounts and their exhaustion,
  // so the executor's two accounts are this control plane's registry, read with its coordinator token.
  await writeFile(config.credentialFile, token(coordinator), { mode: 0o600 });
  await ok(operator, 'POST', 'agent-registry/apply', {
    runtimes: proposedRuntimes.filter(runtime => ['claude', 'codex'].includes(runtime.name)), models: [{ name: 'default', id: null }],
    accounts: [{ name: 'env-a', runtime: 'claude', model: 'default', credential: { host: 'loop-host', home: join(home, 'env-a') } }, { name: 'env-b', runtime: 'codex', model: 'default', credential: { host: 'loop-host', home: join(home, 'env-b') } }],
    roles: [{ name: 'worker', accounts: ['env-a', 'env-b'], concurrency: 4 }], reason: 'The executor\'s two accounts',
  });

  await recordObservedExhaustion(config, 'env-a', {
    at: new Date(now).toISOString(), resetsAt, reason: "You've hit your weekly limit",
    role: 'worker', profile: 'builder', work: 'GY-1708',
  }, now, { smoke: async () => ({ ok: false, error: `Usage limit reached; resets at ${resetsAt}` }) });
  const held = await observedExhaustions(config);
  assert.ok(held['env-a'], 'GY-1705 hold stands while the reset is ahead');
  assert.equal(held['env-b'], undefined);

  const selected = await selectAccount(config, 'worker', config.workers[0], { quota: false, now: () => now, cacheMs: 0, work: 'GY-1708' });
  assert.equal(selected.account?.name, 'env-b', 'selection fails over to the next account; the held one is never re-selected');

  const filed = await ok(operator, 'POST', 'work', { why: 'w', simplest: 's',
    title: 'bounds', type: 'chore',
    criteria: [{ id: 'AC-1', text: 'bounds', proofs: ['unit:capacity-hold-respects-machine-bounds', 'e2e:fixture'] }],
  }) as Work;
  const ready = await ok(operator, 'POST', `work/${filed.id}/ready`, {}) as Work;
  const claimed = await ok(workerA, 'POST', `work/${ready.id}/claim`, {}) as Work;

  // End the attempt as capacity exhaustion would: released epoch, no live lease.
  await ok(coordinator, 'POST', `work/${claimed.id}/capacity`, {
    event: 'exhausted', role: 'worker', epoch: claimed.epoch, profile: 'builder', account: 'env-a', runtime: 'claude',
    reason: "You've hit your weekly limit", resetsAt,
    partialWork: { state: 'clean', detail: 'nothing uncommitted' },
  });
  const after = await reload(claimed.id);
  assert.equal(after.lease, null);
  const ledger = workerAttemptLedger(after, 1);
  assert.deepEqual(ledger, { exhaustions: 1, attempts: 1, released: 1, open: 0, preservedCommit: null }, 'the spent epoch is counted once');

  // Dispatch after the hold: the spent account stays held; the profile is free for the redispatch.
  // The ended attempt's headless run is gone, so nothing holds the profile's name (GY-3259).
  const herdr = { agents: [] as HerdrAgent[] };
  const state: DaemonState = emptyDaemonState(config);
  const dispatches: string[] = [];
  const effects: DaemonEffects = {
    agents: () => herdr.agents,
    herdr: () => ({ agents: herdr.agents, available: true }),
    credentials: async () => ({ builder: { available: true, reason: null, accounts: [
      { environment: 'env-a', healthy: false, reason: 'held', quota: 'exhausted', resetsAt },
      { environment: 'env-b', healthy: true, reason: null, quota: 'ok', resetsAt: null },
    ] } }),
    snapshot: async () => {
      const snapshot = await ok(coordinator, 'GET', 'work-snapshot');
      return { work: snapshot.work as Work[], now: snapshot.now };
    },
    closeSession: () => {},
    dispatch: async (work, chosen) => {
      const pick = await selectAccount(config, 'worker', chosen, { quota: false, now: () => now, cacheMs: 0, work: work.key });
      assert.notEqual(pick.account?.name, 'env-a', 'redispatch never launches on the held account');
      dispatches.push(pick.account?.name ?? 'none');
      const next = await ok(workerA, 'POST', `work/${work.id}/claim`, {}) as Work;
      herdr.agents = [{ name: chosen.agentName, pane_id: 'pane-2', agent_status: 'working' }];
      await ok(workerA, 'POST', `work/${work.id}/workspace`, {
        epoch: next.epoch, host: 'loop-host', path: `/tmp/bounds/${next.id}`, branch: `graphyard/${next.key.toLowerCase()}-${next.epoch}`,
      });
    },
    persist: async () => {},
  };
  const health = profileHealth(config.workers, { builder: { available: true, reason: null } }, herdr.agents, state, now, [after]);
  assert.equal(health[0].busy, false, 'no live run holds the profile: the bound is free for redispatch');
  await runCycle(config, state, effects, () => now);
  assert.deepEqual(dispatches, ['env-b'], 'one redispatch on the free account; the held account never launches a second session');
  const redispatched = await reload(claimed.id);
  assert.equal(redispatched.epoch, 2);
  assert.equal(redispatched.lease?.owner, workerA.id);
  assert.equal(workerAttemptLedger(redispatched, 1).open, 0, 'epoch 1 stays closed');
  assert.equal(workerAttemptLedger(redispatched, 2).open, 1, 'epoch 2 is the one open attempt');
});
