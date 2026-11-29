import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FleetClient, FleetSelection } from '../src/fleet.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { selectAccount } from '../src/master/environments.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { accountIneligibility, chooseSession, emptyRegistry, fleetView, foldObservations, proposedRuntimes, type AgentRegistry, type FleetSession, type QuotaObservation } from '../src/model/registry.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// Accounts with matching identities still need their own failed request (GY-3467).

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const HOST = 'vishrog';
const spentAt = Date.parse('2026-10-09T05:30:28Z');
// "resets Oct 10, 10pm (America/Los_Angeles)"; every case passes a clock fixed at spentAt, never Date.now().
const resetsAt = new Date(Date.UTC(2026, 9, 11, 5)).toISOString();
const notice = `You've hit your weekly limit · resets Oct 10, 10pm (America/Los_Angeles)`;
const shared = 'claude:' + 'a'.repeat(32), other = 'claude:' + 'b'.repeat(32);

function registryOf(accounts: { name: string; home?: string | null }[]): AgentRegistry {
  return applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: [proposedRuntimes.find(runtime => runtime.name === 'claude')!], models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: accounts.map(account => ({ name: account.name, runtime: 'claude', model: 'opus', credential: { host: HOST, home: account.home ?? `/home/operator/.coding_agents/${account.name}` } })),
    roles: [{ name: 'worker', accounts: accounts.map(account => account.name), concurrency: 4 }], reason: 'fixture',
  }, { actor: 'operator', at: new Date(spentAt - 3_600_000).toISOString() }).registry;
}
const observe = (registry: AgentRegistry, observations: { account: string; state: 'available' | 'exhausted' | 'unknown'; resetsAt?: string | null; reason?: string | null; identity?: string | null }[], at: number) =>
  foldObservations(registry, { host: HOST, observations: observations.map(({ account, state, resetsAt = null, reason = null, identity }) => ({ account, quota: { loggedIn: true, state, usage: [], resetsAt, reason, ...state === 'exhausted' ? { since: new Date(at).toISOString() } : {}, ...identity === undefined ? {} : { identity } } })) },
    { actor: 'executor', at: new Date(at).toISOString() });

test('unit:shared-identity-exhaustion-is-local — matching identities do not spread an exhaustion to an unchecked account', async () => {
  const registry = registryOf([{ name: 'claude-a' }, { name: 'claude' }, { name: 'claude-c' }, { name: 'claude-d' }]);
  observe(registry, [
    { account: 'claude-a', state: 'exhausted', resetsAt, reason: notice, identity: shared },
    { account: 'claude', state: 'unknown', identity: shared },
    { account: 'claude-c', state: 'unknown', identity: other },
    { account: 'claude-d', state: 'unknown', identity: null },
  ], spentAt);
  const now = spentAt + 60_000;
  const reason = accountIneligibility(registry, registry.accounts.find(account => account.name === 'claude')!, now, HOST);
  assert.equal(reason, null);
  assert.equal(accountIneligibility(registry, registry.accounts.find(account => account.name === 'claude-c')!, now, HOST), null, 'a different identity is unaffected');
  assert.equal(accountIneligibility(registry, registry.accounts.find(account => account.name === 'claude-d')!, now, HOST), null, 'an unknown identity is unaffected');

  // `master registry` renders this view: the twin is ineligible, naming claude-a and the observed exhaustion.
  const view = fleetView(registry, now, HOST);
  const twin = view.accounts.find(account => account.name === 'claude')!;
  assert.equal(twin.eligible, true);
  assert.equal(twin.ineligible, null);
  assert.equal(view.roles.find(role => role.role === 'worker')!.next, 'claude');
  const chosen = chooseSession(registry, { role: 'worker', host: HOST }, now);
  assert.equal(chosen.account?.name, 'claude');
  assert.deepEqual(chosen.skipped.map(skip => skip.account), ['claude-a']);

  // A later probe that cannot read the login file leaves the identity it last read: the login has not been seen to change.
  observe(registry, [{ account: 'claude', state: 'unknown' }], now);
  assert.equal(accountIneligibility(registry, registry.accounts.find(account => account.name === 'claude')!, now, HOST), null);

  // The hold ends with the reset.
  assert.equal(accountIneligibility(registry, registry.accounts.find(account => account.name === 'claude')!, Date.parse(resetsAt) + 1, HOST), null);

  // A home logged in afresh with an API key reads a login naming no account: the former identity goes, and with it the hold.
  const relogged = registryOf([{ name: 'claude-a' }, { name: 'claude' }]);
  observe(relogged, [{ account: 'claude-a', state: 'exhausted', resetsAt, reason: notice, identity: shared }, { account: 'claude', state: 'unknown', identity: shared }], spentAt);
  assert.equal(accountIneligibility(relogged, relogged.accounts.find(account => account.name === 'claude')!, now, HOST), null);
  observe(relogged, [{ account: 'claude', state: 'unknown', identity: null }], now);
  assert.equal(relogged.accounts.find(account => account.name === 'claude')!.quota.identity, null);
  assert.equal(accountIneligibility(relogged, relogged.accounts.find(account => account.name === 'claude')!, now, HOST), null, 'a changed login is not held under its former identity');
  // So does an operator's account.set for the same home: the next probe reads the identity again.
  observe(relogged, [{ account: 'claude', state: 'unknown', identity: shared }], now);
  const account = relogged.accounts.find(entry => entry.name === 'claude')!;
  const reset = applyRegistryMutation(relogged, 'account.set', { account: { name: account.name, runtime: account.runtime, model: account.model, credential: account.credential }, reason: 'logged in again' }, { actor: 'operator', at: new Date(now).toISOString() }).registry;
  assert.equal(reset.accounts.find(entry => entry.name === 'claude')!.quota.identity, null);
  assert.equal(accountIneligibility(reset, reset.accounts.find(entry => entry.name === 'claude')!, now, HOST), null);

  // An operator's exhausted mark holds the twin too, keeping the identity the probe read.
  const marked = registryOf([{ name: 'claude-a' }, { name: 'claude' }]);
  observe(marked, [{ account: 'claude-a', state: 'unknown', identity: shared }, { account: 'claude', state: 'unknown', identity: shared }], spentAt);
  const next = applyRegistryMutation(marked, 'account.quota', { name: 'claude-a', quota: { state: 'exhausted', resetsAt }, reason: 'weekly limit' }, { actor: 'operator', at: new Date(spentAt).toISOString() }).registry;
  assert.equal(next.accounts.find(account => account.name === 'claude-a')!.quota.identity, shared);
  assert.equal(accountIneligibility(next, next.accounts.find(account => account.name === 'claude')!, now, HOST), null);

  // An exhaustion with no reset time holds only the account it was recorded on.
  const unbounded = registryOf([{ name: 'claude-a' }, { name: 'claude' }]);
  observe(unbounded, [{ account: 'claude-a', state: 'exhausted', resetsAt: null, reason: 'limit reached', identity: shared }, { account: 'claude', state: 'unknown', identity: shared }], spentAt);
  assert.equal(accountIneligibility(unbounded, unbounded.accounts.find(account => account.name === 'claude')!, now, HOST), null);
  // So does a session notice naming no reset: the hour the host assumes is its guess, not the subscription's reset, so its report names no login.
  const guessed = registryOf([{ name: 'claude-a' }, { name: 'claude' }]);
  observe(guessed, [{ account: 'claude-a', state: 'unknown', identity: shared }, { account: 'claude', state: 'unknown', identity: shared }], spentAt);
  const unknownReset = { at: new Date(spentAt).toISOString(), until: new Date(spentAt + 3_600_000).toISOString(), resetsAt: null, reason: 'limit reached', role: 'worker' as const, profile: 'builder', work: 'GY-1571', identity: shared };
  foldObservations(guessed, { host: HOST, observations: [{ account: 'claude-a', quota: { loggedIn: true, state: 'exhausted', usage: [], resetsAt: unknownReset.until, reason: unknownReset.reason, session: 'guessed', since: unknownReset.at } }] }, { actor: 'executor', at: new Date(now).toISOString() });
  assert.match(accountIneligibility(guessed, guessed.accounts.find(account => account.name === 'claude-a')!, now, HOST)!, /^claude-a quota is exhausted/, 'the source itself is held for the hour');
  assert.equal(accountIneligibility(guessed, guessed.accounts.find(account => account.name === 'claude')!, now, HOST), null, 'its twin is not held by a guessed reset');

  // The hold reaches the registry the moment a session sees it, so a twin placed on another host is refused before this host asks for anything.
  const hosts = applyRegistryMutation(registryOf([{ name: 'claude-a' }]), 'account.set', { account: { name: 'claude', runtime: 'claude', model: 'opus', credential: { host: 'otherhost', home: '/home/operator/.coding_agents/claude' } }, reason: 'fixture' }, { actor: 'operator', at: new Date(spentAt).toISOString() }).registry;
  observe(hosts, [{ account: 'claude-a', state: 'unknown', identity: shared }], spentAt);
  foldObservations(hosts, { host: 'otherhost', observations: [{ account: 'claude', quota: { loggedIn: true, state: 'unknown', usage: [], resetsAt: null, reason: null, identity: shared } }] }, { actor: 'executor', at: new Date(spentAt).toISOString() });
  const reported = await temporaryDirectory('shared-identity-report');
  const registryClient = { document: async () => hosts, observe: async (request: { host: string; observations: { account: string; quota: QuotaObservation }[] }) => foldObservations(hosts, request, { actor: 'executor', at: new Date(now).toISOString() }) };
  await recordObservedExhaustion({ credentialFile: join(reported, 'coordinator.token'), hostId: HOST }, 'claude-a', { at: new Date(spentAt).toISOString(), resetsAt, reason: notice, role: 'worker', profile: 'builder', work: 'GY-1571' }, now, { registry: registryClient, smoke: async () => ({ ok: false, error: `Usage limit reached; resets at ${resetsAt}` }) });
  assert.equal(accountIneligibility(hosts, hosts.accounts.find(account => account.name === 'claude')!, now, 'otherhost'), null);

});

/** Claude login homes as Claude Code writes them: the OAuth token and the account it belongs to. */
async function claudeHomes(root: string) {
  const login = async (name: string, account: string) => {
    const home = join(root, name);
    await mkdir(home, { recursive: true });
    await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `access-${name}`, refreshToken: `refresh-${name}`, expiresAt: spentAt + 86_400_000 } }));
    await writeFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: account, organizationUuid: `org-${account}`, emailAddress: 'operator@example.test' } }));
    return home;
  };
  return { 'claude-a': await login('claude-a', 'account-1'), claude: await login('claude', 'account-1'), 'claude-c': await login('claude-c', 'account-2') };
}

test('unit:shared-identity-dispatch-replay — dispatch skips only the account whose own request failed', async () => {
  const scratch = await temporaryDirectory('shared-identity-replay');
  const homes = await claudeHomes(scratch);
  const config: MasterConfig = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: join(scratch, 'coordinator.token'), cliPath: launcher,
    repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: HOST, masterAgentName: 'graphyard-master-project', autoMerge: true, mergeMethod: 'merge', workers: [] });
  // The control plane's registry, in memory: it folds what the executor observed and chooses exactly as the server does.
  let registry = registryOf([{ name: 'claude-a', home: homes['claude-a'] }, { name: 'claude', home: homes.claude }, { name: 'claude-c', home: homes['claude-c'] }]);
  const now = spentAt + 30_000;
  const client: FleetClient = {
    document: async () => structuredClone(registry),
    select: async request => {
      foldObservations(registry, request, { actor: 'executor', at: new Date(now).toISOString() });
      const choice = chooseSession(registry, request, now);
      if (!choice.account) return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision } satisfies FleetSelection;
      const session: FleetSession = { id: crypto.randomUUID(), role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name, host: HOST, work: request.work, principal: request.principal, group: request.group,
        selectedAt: new Date(now).toISOString(), selectedBy: 'coordinator', reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null };
      registry = { ...registry, sessions: [...registry.sessions, session], revision: registry.revision + 1 };
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async () => {},
    observe: async request => foldObservations(registry, request, { actor: 'executor', at: new Date(now).toISOString() }),
  };
  // 05:30:28Z: the loop reads claude-a's session notice, holds claude-a until its reset and tells the registry at once.
  await recordObservedExhaustion(config, 'claude-a', { at: new Date(spentAt).toISOString(), resetsAt, reason: notice, role: 'worker', profile: 'builder', work: 'GY-1571' }, spentAt, { registry: client, smoke: async () => ({ ok: false, error: `Usage limit reached; resets at ${resetsAt}` }) });
  assert.equal(registry.accounts.find(account => account.name === 'claude-a')!.quota.state, 'exhausted', 'the registry holds claude-a before any launch asks');

  // GY-1571 is ready: the next worker launch asks the registry for a session. Usage is not read (claude's would say unknown).
  const selected = await selectAccount(config, 'worker', { name: 'builder', principal: 'graphyard-claude-2' }, { registry: client, quota: false, cacheMs: 0, now: () => now, work: 'GY-1571' });
  assert.equal(selected.account?.name, 'claude', 'the launch lands on a healthy login');
  const skipped = Object.fromEntries(selected.skipped.map(skip => [skip.environment, skip]));
  assert.deepEqual(Object.keys(skipped).sort(), ['claude-a']);
  assert.match(skipped['claude-a'].reason, /Usage limit reached/);
  assert.equal(registry.sessions.at(-1)!.account, 'claude');
  assert.equal(registry.sessions.at(-1)!.work, 'GY-1571');

  await assert.rejects(selectAccount(config, 'reviewer', { name: 'legacy', accounts: ['claude-c'] }, { registry: client, quota: false }), /must be configured in the control-plane registry/);
});
