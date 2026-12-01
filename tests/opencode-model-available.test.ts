import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAgentEnvironment } from '../src/master/environments.js';
import { observeAccount } from '../src/fleet.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, foldObservations, proposedRuntimes } from '../src/model/registry.js';
import { opencodeHome } from './helpers/opencode-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
const scratch = await temporaryDirectory('opencode-model-available');
const listed = 'opencode/glm-5.3-flash-free\nopencode/big-pickle\n';
const probe = { quota: false, cacheMs: 0, opencodeAuth: async () => 'Z.AI Coding Plan  api', opencodeModels: async () => listed };
const HOST = 'host-a';
test('integration:opencode-model-available — a configured model OpenCode does not list makes the account not ready', async () => {
  const health = await checkAgentEnvironment({ name: 'opencode-a', kind: 'opencode', home: await opencodeHome('opencode-a', scratch), plan: 'zai', declaredPlan: 'zai', model: 'zai-coding-plan/glm-4.6' }, probe);
  assert.equal(health.healthy, false);
  assert.equal(health.reason, 'opencode-a is not ready: model unavailable: zai-coding-plan/glm-4.6');
});

test('integration:opencode-model-available — a listed model, or a listed provider, is ready', async () => {
  const health = await checkAgentEnvironment({ name: 'opencode-b', kind: 'opencode', home: await opencodeHome('opencode-b', scratch), plan: 'zai', declaredPlan: 'zai', model: 'opencode/big-pickle' }, probe);
  assert.equal(health.reason, null);
  const provider = await checkAgentEnvironment({ name: 'opencode-p', kind: 'opencode', home: await opencodeHome('opencode-p', scratch), plan: 'zai', declaredPlan: 'zai', model: 'opencode' }, probe);
  assert.equal(provider.reason, null);
});

test('integration:opencode-model-available — an account whose model is unavailable is not dispatched', async () => {
  const now = new Date().toISOString();
  const registry = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(entry => entry.name === 'opencode'),
    models: [{ name: 'glm', id: 'zai-coding-plan/glm-4.6' }, { name: 'pickle', id: 'opencode/big-pickle' }],
    accounts: [{ name: 'opencode-a', runtime: 'opencode', model: 'glm', credential: { host: HOST, home: await opencodeHome('opencode-a2', scratch) } },
      { name: 'opencode-b', runtime: 'opencode', model: 'pickle', credential: { host: HOST, home: await opencodeHome('opencode-b2', scratch) } }],
    roles: [{ name: 'reviewer', accounts: ['opencode-a', 'opencode-b'], concurrency: 1 }], reason: 'fixture',
  }, { actor: 'operator', at: now }).registry;
  const observations = await Promise.all(registry.accounts.map(async account => ({ account: account.name,
    quota: (await observeAccount(account, registry.runtimes[0]!, probe, registry.accounts, registry.models.find(model => model.name === account.model)!.id!)).quota })));
  assert.equal(observations[0]!.quota.reason, 'opencode-a is not ready: model unavailable: zai-coding-plan/glm-4.6');
  foldObservations(registry, { host: HOST, observations }, { actor: 'master', at: now });
  const choice = chooseSession(registry, { role: 'reviewer', host: HOST }, Date.parse(now));
  assert.equal(choice.account?.name, 'opencode-b', choice.reason ?? undefined);
  assert.ok(choice.skipped.some(entry => entry.account === 'opencode-a' && /model unavailable: zai-coding-plan\/glm-4\.6/.test(entry.reason)), JSON.stringify(choice.skipped));
});
