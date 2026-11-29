import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import type { Store } from '../src/store.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { recordObservedExhaustion, selectAccount, readEnvironmentLog } from '../src/master/environments.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import type { FleetClient } from '../src/fleet.js';
import { listen } from './helpers/http-server.js';

const actor = { id: 'executor', role: 'coordinator' as const }, hostId = 'registry-test-host';
let store: Store, registry: AgentRegistry, root: string;
useTestStore('registry-slot-authority', {}, async ctx => {
  root = await temporaryDirectory('registry-slot-authority');
  store = ctx.store;
  registry = new AgentRegistry(store);
  await registry.mutate(actor, 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'opus', id: 'opus' }],
    accounts: ['account-a', 'account-b'].map(name => ({ name, runtime: 'claude', model: 'opus', credential: { host: hostId, home: null } })),
    roles: [{ name: 'worker', accounts: ['account-a', 'account-b'], concurrency: 1 }], reason: 'slot test',
  }, randomUUID());
});
const client = (): FleetClient => ({
  document: () => registry.document(actor),
  select: request => registry.select(actor, request, randomUUID()) as ReturnType<FleetClient['select']>,
  end: async (id, reason) => { await registry.endSession(actor, id, { reason }, randomUUID()); },
  observe: request => registry.observe(actor, request, randomUUID()),
});
async function executor(label: string) {
  const directory = await temporaryDirectory(label, root);
  const credentialFile = join(directory, 'coordinator.token');
  await writeFile(credentialFile, 'fixture-token');
  return masterConfigSchema.parse({ version: 1, url: 'https://unused.example', credentialFile, hostId,
    cliPath: join(root, 'graphyard.mjs'), repository: 'owner/project', baseBranch: 'main', masterAgentName: 'master', workers: [] });
}

test('unit:registry-slot-authority — independent loops racing for the last slot launch once; local names and logs grant no capacity', async () => {
  const configs = await Promise.all([executor('loop-a'), executor('loop-b')]);
  // One account at concurrency 1 is the role's one slot (GY-3285: a worker role runs its accounts times its concurrency).
  await registry.mutate(actor, 'role.set', { role: { name: 'worker', accounts: ['account-a'], concurrency: 1 }, reason: 'one slot' }, randomUUID());
  let launches = 0;
  const outcomes = await Promise.allSettled(configs.map(async (config, index) => {
    const selected = await selectAccount(config, 'worker', { name: `worker-${index}`, principal: `worker-${index}` },
      { registry: client(), work: `GY-${index + 1}`, quota: false });
    launches++;
    return selected;
  }));
  assert.equal(launches, 1);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  const document = await registry.document(actor);
  assert.equal(document.sessions.filter(session => !session.endedAt).length, 1);
  assert.match(String((outcomes.find(outcome => outcome.status === 'rejected') as PromiseRejectedResult).reason), /concurrency limit/);
  // A second request for the same work must not supersede the winner's pre-launch reservation.
  const winner = document.sessions.find(session => !session.endedAt)!;
  const duplicate = await client().select({ role: 'worker', host: hostId, group: null, work: winner.work, principal: winner.principal, observations: [] });
  assert.equal(duplicate.selected, false);
  assert.equal((await registry.document(actor)).sessions.find(session => session.id === winner.id)!.endedAt, null);
  await registry.mutate(actor, 'role.set', { role: { name: 'worker', accounts: ['account-a', 'account-b'], concurrency: 3 }, reason: 'test purpose reservations' }, randomUUID());
  const reserved = await client().select({ role: 'worker', host: hostId, group: null, work: winner.work, principal: winner.principal, observations: [] });
  assert.equal(reserved.selected, false, 'spare role capacity cannot duplicate a worker purpose');
  assert.match(reserved.reason, /already reserved/);
  await client().end(winner.id, 'test session finished');
});

test('unit:registry-slot-authority — exhaustion reported by one executor is held for every executor despite fresh healthy probes', async () => {
  const first = await executor('reporter'), second = await executor('other-host-loop');
  const until = new Date(Date.now() + 3_600_000).toISOString();
  await recordObservedExhaustion(first, 'account-a', { at: new Date().toISOString(), resetsAt: until,
    reason: 'provider session limit', role: 'worker', profile: 'worker-a', work: 'GY-3' }, Date.now(), { registry: client(), smoke: async () => ({ ok: false, error: `Usage limit reached; resets at ${until}` }) });
  assert.deepEqual((await readEnvironmentLog(first)).exhausted, {}, 'no local exhaustion authority or outbox');
  for (const config of [second, first]) {
    const selected = await selectAccount(config, 'worker', { name: 'worker', principal: 'worker' }, { registry: client(), quota: false, work: 'GY-4' });
    assert.equal(selected.account?.name, 'account-b');
    await selected.release!('test session finished');
  }
  assert.equal((await registry.document(actor)).accounts.find(account => account.name === 'account-a')!.quota.state, 'exhausted');
  const down = { document: client().document, observe: async () => { throw new Error('registry unavailable'); } };
  await assert.rejects(recordObservedExhaustion(first, 'account-b', { at: new Date().toISOString(), resetsAt: until,
    reason: 'limit', role: 'worker', profile: 'worker', work: 'GY-5' }, Date.now(), { registry: down, smoke: async () => ({ ok: true, error: null }) }), /registry unavailable/);
  assert.deepEqual((await readEnvironmentLog(first)).exhausted, {});
});

test('integration:registry-slot-authority-core — core E2E cases pass against this head with a temporary database', async () => {
  const { Engine } = await import('../src/engine.js');
  const { server } = await import('../src/server.js');
  const { parseCase } = await import('../src/e2e/case.js');
  const { runCases } = await import('../src/e2e/runner.js');
  const { readFile } = await import('node:fs/promises');
  const token = randomUUID().replaceAll('-', '').repeat(2);
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  const { url, close } = await listen(server(engine, [{ id: 'test-operator', role: 'admin', sessionKind: 'human', token }]));
  try {
    const cases = await Promise.all(['create-work-item', 'board', 'work-item-detail'].map(async id => {
      const file = `e2e/cases/${id}.json`;
      return { file, definition: parseCase(file, await readFile(file, 'utf8')) };
    }));
    // A scratch root, not the checkout: from the checkout create-work-item's command steps re-ran five
    // checkout-local test files the suite already runs, GY-4003's 11 s wait among them (GY-4251).
    const report = await runCases(cases, { url: url, token,
      environment: 'uat', root, retries: 0, withholdSecrets: true,
      artifactsDirectory: await temporaryDirectory('registry-core-artifacts', root), signal: AbortSignal.timeout(90_000) });
    assert.deepEqual(report.cases.map(result => [result.id, result.verdict]), cases.map(entry => [entry.definition.id, 'passed']), JSON.stringify(report.cases));
  } finally { await close(); }
});
