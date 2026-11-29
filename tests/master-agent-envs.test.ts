import { launchReview, pendingHeadless } from './helpers/pending-review.js';
import { after, before } from 'node:test';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountLaunch, agentLaunchPlan, checkAgentEnvironment, discoverAgentEnvironments, NoHealthyAccountError, prepareAgentEnvironment, readEnvironmentLog, selectAccount, setupAgentEnvironments, type EnvironmentProbe } from '../src/master/environments.js';
import { deliverPrompt, herdrErrorCode } from '../src/master/launch.js';
import { PromptNotAcceptedError } from '../src/master/prompt-delivery.js';
import { dispatchWork, workerPrompt } from '../src/master/dispatch.js';
import { inspectProducerCredentials, inspectWorkerCredentials, loadMasterConfig, masterSettingsFromArgs, saveMasterSettings, setupMaster } from '../src/master/config.js';
import { masterHarness, sessionHarnessFile, startMaster } from '../src/master/harness.js';
import { expandTypedCommand, startedAtOnce } from './helpers/launch-shell.js';
import { recordedRuns } from './helpers/headless-runs.js';
import { readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { launchProducer } from '../src/producer.js';
import { readDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { type DispatchEffects } from '../src/dispatch/effects.js';
import { atomicPrivateWrite } from '../src/master/config.js';
import { launchAuthorization } from '../src/repository-setup.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { hostname } from 'node:os';
import type { FleetClient, FleetProbe } from '../src/fleet.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, foldObservations, proposedRuntimes, type AgentRegistry, type FleetRoleName, type FleetSession } from '../src/model/registry.js';
import { workFixture } from './helpers/work-fixture.js';

/**
 * The control-plane registry every launch takes its account and slot from (GY-3030), in memory:
 * each account on this host with its own login home, each role naming its accounts in order. As
 * the control plane does, a selection folds what the executor observed of each login (logged in,
 * quota) before it chooses, so a spent or logged-out account is passed over with its reason.
 */
function homeRegistry(accounts: { name: string; kind: string; home: string | null }[], roles: Partial<Record<FleetRoleName, string[]>>, host = hostname()) {
  const at = new Date().toISOString();
  let registry: AgentRegistry = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => accounts.some(account => account.kind === runtime.name)), models: [{ name: 'default', id: null }],
    accounts: accounts.map(account => ({ name: account.name, runtime: account.kind, model: 'default', credential: { host, home: account.home } })),
    roles: Object.entries(roles).map(([name, names]) => ({ name, accounts: names, concurrency: 4 })), reason: 'fixture',
  }, { actor: 'operator', at }).registry;
  const client: FleetClient = {
    document: async () => structuredClone(registry),
    select: async request => {
      foldObservations(registry, request, { actor: 'master', at: new Date().toISOString() });
      const choice = chooseSession(registry, request, Date.now());
      if (!choice.account) return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision };
      const session: FleetSession = { id: `session-${registry.sessions.length + 1}`, role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name, host: request.host,
        work: request.work, principal: request.principal, group: request.group, selectedAt: at, selectedBy: 'master', reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null };
      registry = { ...registry, sessions: [...registry.sessions, session] };
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async (id, reason) => { registry = { ...registry, sessions: registry.sessions.map(session => session.id === id && !session.endedAt ? { ...session, endedAt: new Date().toISOString(), endReason: reason } : session) }; },
    observe: async () => ({ revision: registry.revision }),
  };
  return client;
}

// Each test is named for the proof it produces: integration:agent-env-discovery,
// integration:agent-quota-failover, integration:prompt-delivery-confirmed and
// integration:max-autonomy-permissions. The docs check at the end backs manual:agent-env-docs-review.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const coordinatorToken = 'coordinator-token-'.padEnd(40, 'x');
const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
const hour = 3_600_000, future = (ms = hour) => new Date(Date.now() + ms).toISOString();

// A private directory of agent environments for the whole file, so nothing reads the machine's own.
let environments = '';
const previousRoot = process.env.GRAPHYARD_AGENT_ENVIRONMENTS;
before(async () => { environments = await temporaryDirectory('agent-environments'); process.env.GRAPHYARD_AGENT_ENVIRONMENTS = environments; });
after(async () => { if (previousRoot === undefined) delete process.env.GRAPHYARD_AGENT_ENVIRONMENTS; else process.env.GRAPHYARD_AGENT_ENVIRONMENTS = previousRoot; });

async function account(directory: string, name: string, login: 'claude' | 'codex' | 'opencode' | 'cursor' | null, token = `${name}-oauth-token`) {
  const home = join(directory, name); await mkdir(home, { recursive: true });
  if (login === 'claude') await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: `${token}-refresh`, expiresAt: Date.now() + 5 * hour, subscriptionType: 'max' } }), { mode: 0o600 });
  if (login === 'codex') await writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: token, refresh_token: 'r', id_token: 'i', account_id: 'a' } }), { mode: 0o600 });
  if (login === 'opencode') { await mkdir(join(home, 'opencode'), { recursive: true }); await writeFile(join(home, 'opencode/auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key: 'k' } }), { mode: 0o600 }); }
  // GY-3329: a cursor account's usable sign-in is cursor/auth.json under the account home (what a
  // confined session reads); cli-config.json holds its profile.
  if (login === 'cursor') { await mkdir(join(home, 'cursor'), { recursive: true }); await writeFile(join(home, 'cursor', 'auth.json'), JSON.stringify({ accessToken: token }), { mode: 0o600 }); await writeFile(join(home, 'cli-config.json'), JSON.stringify({ authInfo: { userId: 7, email: 'agent@example.com' } })); }
  return home;
}
async function codexUsage(home: string, percent: number, resetsInMs = hour) {
  const day = join(home, 'sessions/2026/09/19'); await mkdir(day, { recursive: true });
  const event = { timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'codex', primary: { used_percent: percent, window_minutes: 10080, resets_at: Math.floor((Date.now() + resetsInMs) / 1000) }, secondary: null, rate_limit_reached_type: null } } };
  await writeFile(join(day, 'rollout-2026-09-19T08-50-44-session.jsonl'), `${JSON.stringify({ type: 'session_meta', payload: {} })}\n${JSON.stringify(event)}\n`);
}
/** The provider usage endpoint, answering per stored access token. */
function usage(byToken: Record<string, { five: number; seven: number } | number>): EnvironmentProbe & { calls: string[] } {
  const calls: string[] = [];
  const fetcher = (async (url: string, init: any) => {
    const token = String(init.headers.Authorization).replace('Bearer ', ''); calls.push(`${url} ${token}`);
    const entry = byToken[token];
    if (typeof entry === 'number') return new Response('{}', { status: entry });
    if (!entry) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ five_hour: { utilization: entry.five, resets_at: future(2 * hour) }, seven_day: { utilization: entry.seven, resets_at: future(48 * hour) } }));
  }) as unknown as typeof fetch;
  return { fetch: fetcher, cacheMs: 0, calls };
}

async function repository() {
  const root = await temporaryDirectory('agent-envs');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/project.git'], { cwd: root });
  return root;
}
async function master(options: { reviewer?: boolean } = {}) {
  const root = await repository(), credentialDirectory = await temporaryDirectory('agent-envs-credentials');
  const setup = await setupMaster(root, { url: 'https://graphyard.example', token: coordinatorToken, cliPath: launcher, credentialDirectory, herdrWorkspace: 'workspace-mainworks' }, coordinatorStatus as typeof fetch);
  return { root, credentialDirectory, setup };
}
async function token(directory: string, folder: string, name: string, value: string) {
  await mkdir(join(directory, folder), { recursive: true, mode: 0o700 });
  const file = join(directory, folder, `${name}.token`); await writeFile(file, value.padEnd(40, 'x'), { mode: 0o600 }); return file;
}
async function configure(root: string, change: (config: any) => void) {
  const config = await loadMasterConfig(root); change(config);
  await atomicPrivateWrite(join(root, '.graphyard/master.json'), config);
  return loadMasterConfig(root);
}
function work(overrides: Partial<Work> = {}) {
  const candidate = { sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), pr: 68, branch: 'graphyard/gy-68-1', author: 'worker' };
  return workFixture({ id: 'work-68', key: 'GY-68', title: 'Agent environments', priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:agent-env-discovery'] }],
    stage: 'review', revision: 9, policyRevision: 2, createdAt: '', updatedAt: '', stageEnteredAt: '', epoch: 1, candidate, submission: { epoch: 1, pr: 68 }, gates: [],
    observation: { at: new Date().toISOString(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true, files: [], scopeFiles: [], prState: 'open', draft: false },
    ...overrides });
}
const ready = () => work({ stage: 'ready', submission: null, candidate: null, observation: null } as any);
const herdr = (calls: string[][], answer: (args: string[]) => unknown = () => ({})) => (_command: string, args: string[]) => {
  calls.push(args);
  const custom = answer(args);
  if (custom !== undefined && custom !== null && typeof custom === 'object' && Object.keys(custom as object).length) return JSON.stringify(custom);
  // The typed launch is accepted and its runtime seen ready at once (GY-121 startedAtOnce).
  return startedAtOnce(args) ?? JSON.stringify({ result: args[0] === 'tab' && args[1] === 'create' ? { type: 'tab_created', root_pane: { pane_id: 'pane-1', tab_id: 'tab-1' }, tab: { tab_id: 'tab-1' } }
    : args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {} });
};
const tabEnvironment = (tab: string[]) => Object.fromEntries(tab.flatMap((value, index) => value === '--env' ? [tab[index + 1].split(/=(.*)/s).slice(0, 2)] : []));
const fast = { attempts: 3, pauseMs: 0, acceptMs: 1_000 };

test('integration:agent-env-discovery — onboarding discovers or creates one environment per agent account, reports which are logged in, and generates worker, reviewer and producer profiles from them', async () => {
  await rm(environments, { recursive: true, force: true }); await mkdir(environments, { recursive: true });
  const claudeA = await account(environments, 'claude-a', 'claude');
  await account(environments, 'claude-b', null);
  const codexHome = await account(environments, 'codex', 'codex');
  await account(environments, 'opencode-a', 'opencode');
  await account(environments, 'cursor-a', 'cursor');
  await mkdir(join(environments, 'notes')); await writeFile(join(environments, 'README.md'), '# not an environment');
  await codexUsage(codexHome, 20);
  const { root, credentialDirectory, setup } = await master();
  // master init already names what it found and which are logged in, without reading quota.
  assert.deepEqual(setup.agentEnvironments.discovered.map(entry => [entry.environment, entry.loggedIn]), [['claude-a', true], ['claude-b', false], ['codex', true], ['cursor-a', true], ['opencode-a', true]]);
  assert.match(setup.agentEnvironments.discovered.find(entry => entry.environment === 'claude-b')!.login!, /CLAUDE_CONFIG_DIR=.*claude-b.* claude, then \/login/);
  assert.match(setup.next, /master environments --apply/);
  assert.deepEqual((await discoverAgentEnvironments(environments)).map(entry => [entry.name, entry.kind]), [['claude-a', 'claude'], ['claude-b', 'claude'], ['codex', 'codex'], ['cursor-a', 'cursor'], ['opencode-a', 'opencode']]);

  // Principals the operator issued beside the coordinator credential; each is verified for its role.
  const workerA = await token(credentialDirectory, 'workers', 'graphyard-worker-1', 'worker-1-token-');
  await token(credentialDirectory, 'workers', 'graphyard-worker-2', 'worker-2-token-');
  await token(credentialDirectory, 'workers', 'mislabelled', 'producer-in-workers-');
  await token(credentialDirectory, 'producers', 'proof-runner', 'proof-runner-token-');
  const verify = async (value: string) => ({ actor: value.startsWith('worker-1-') ? { id: 'graphyard-worker-1', role: 'worker' } : value.startsWith('worker-2-') ? { id: 'graphyard-worker-2', role: 'worker' } : value.startsWith('proof-runner-') ? { id: 'proof-runner', role: 'producer', proofs: ['integration:*'] } : { id: 'someone', role: 'producer' } });
  // An existing hand-pinned reviewer is migrated onto the accounts, keeping its own home first.
  await saveReviewerProfile(root, { name: 'claude-reviewer', agentName: 'review-claude-1', kind: 'claude', environment: { CLAUDE_CONFIG_DIR: claudeA } });
  const probe = usage({ 'claude-a-oauth-token': { five: 10, seven: 40 } });

  const plan = await setupAgentEnvironments(root, { create: ['cursor'], probe, verify });
  assert.equal(plan.applied, false);
  assert.deepEqual(plan.environments.map(entry => [entry.environment, entry.loggedIn, entry.quota]), [['claude-a', true, 'available'], ['claude-b', false, 'unknown'], ['codex', true, 'available'], ['cursor-a', true, 'unknown'], ['opencode-a', true, 'unknown']]);
  assert.deepEqual(plan.environments.find(entry => entry.environment === 'claude-a')!.usage.map(entry => [entry.window, entry.percent]), [['5h', 10], ['7d', 40]]);
  assert.deepEqual(plan.environments.find(entry => entry.environment === 'codex')!.usage.map(entry => [entry.window, entry.percent]), [['7d', 20]]);
  assert.match(plan.environments.find(entry => entry.environment === 'claude-b')!.login!, /\/login/);
  assert.match(plan.created[0], /--apply/); assert.match(plan.next, /Rerun with --apply/);
  assert.equal((await loadMasterConfig(root)).environments, undefined, 'a plan writes nothing');
  await assert.rejects(stat(join(environments, 'cursor-b')), /ENOENT/);
  assert.equal(JSON.stringify(plan).includes('oauth-token'), false, 'no provider token appears in the report');

  const applied = await setupAgentEnvironments(root, { create: ['cursor'], apply: true, probe, verify });
  assert.deepEqual(applied.created, ['cursor-b']);
  assert.equal((await stat(join(environments, 'cursor-b'))).mode & 0o777, 0o700);
  assert.equal(applied.counts.loggedIn, 4, 'the new cursor-b has no login yet');
  assert.match(applied.next, /Log in the rest .*CURSOR_CONFIG_DIR=\S+ XDG_CONFIG_HOME=\S+ agent login/);
  // The fresh Claude homes get the one setting an unattended bypass-mode launch needs.
  assert.equal(JSON.parse(await readFile(join(claudeA, 'settings.json'), 'utf8')).skipDangerousModePermissionPrompt, true);
  const config = await loadMasterConfig(root);
  assert.deepEqual(config.environments!.map(entry => entry.name), ['claude-a', 'claude-b', 'codex', 'cursor-a', 'cursor-b', 'opencode-a']);
  const logged = ['claude-a', 'codex', 'cursor-a', 'opencode-a'];
  // Workers from the issued worker principals, never the mislabelled one.
  assert.deepEqual(config.workers.map(profile => [profile.name, profile.principal, profile.mode, profile.approvals]), [['graphyard-worker-1', 'graphyard-worker-1', 'launch', 'auto'], ['graphyard-worker-2', 'graphyard-worker-2', 'launch', 'auto']]);
  assert.equal(config.workers[0].credentialFile, workerA);
  for (const profile of config.workers) assert.deepEqual([...profile.accounts!].sort(), [...logged].sort(), `${profile.name} may run on every logged-in account`);
  assert.notEqual(config.workers[0].accounts![0], config.workers[1].accounts![0], 'consecutive profiles start on different accounts');
  assert.ok(applied.skipped.some(entry => entry.file.endsWith('mislabelled.token') && /not worker/.test(entry.reason)));
  // One reviewer per logged-in account, the migrated one first on its own home and no longer pinning it.
  assert.deepEqual(config.reviewers.map(profile => profile.name), ['claude-reviewer', 'review-claude-a', 'review-codex', 'review-cursor-a', 'review-opencode-a']);
  assert.equal(config.reviewers[0].accounts![0], 'claude-a'); assert.equal(config.reviewers[0].environment.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(config.reviewers.find(profile => profile.name === 'review-codex')!.accounts![0], 'codex');
  assert.equal(config.reviewers.find(profile => profile.name === 'review-codex')!.kind, 'codex');
  assert.equal(config.run.reviewerProfile, 'claude-reviewer');
  assert.deepEqual(config.producers.map(profile => [profile.name, profile.principal]), [['produce-proof-runner', 'proof-runner']]);
  assert.ok(config.producers[0].accounts!.every(name => logged.includes(name)));
  assert.ok([...config.workers, ...config.reviewers, ...config.producers].every(profile => !profile.accounts!.includes('claude-b')), 'a logged-out account is never generated into a profile');

  // Rerunning changes nothing; logging an account in adds it to every profile, after the chosen order.
  const again = await setupAgentEnvironments(root, { apply: true, probe, verify });
  assert.deepEqual(again.profiles, []);
  await account(environments, 'claude-b', 'claude', 'claude-b-oauth-token');
  const widened = await setupAgentEnvironments(root, { apply: true, probe: usage({ 'claude-a-oauth-token': { five: 10, seven: 40 }, 'claude-b-oauth-token': { five: 1, seven: 1 } }), verify });
  const after = await loadMasterConfig(root);
  assert.deepEqual(after.workers[0].accounts!.slice(0, 4), config.workers[0].accounts, 'an existing order is kept');
  assert.equal(after.workers[0].accounts!.at(-1), 'claude-b');
  assert.ok(widened.profiles.some(change => change.profile === 'review-claude-b' && change.action === 'added'));
});

test('integration:agent-quota-failover — every launch checks login and quota, skips an exhausted or logged-out account with its reason, and fails over to the next healthy one', async () => {
  const directory = await temporaryDirectory('quota');
  const homes = { spent: await account(directory, 'claude-a', 'claude'), out: await account(directory, 'claude-b', null), fresh: await account(directory, 'claude-c', 'claude'), codex: await account(directory, 'codex', 'codex'), codexB: await account(directory, 'codex-b', 'codex') };
  await codexUsage(homes.codex, 98);
  const { root, credentialDirectory } = await master({ reviewer: true });
  // The repository carries Claude project settings, as master start writes them: a Claude session
  // launched here must load its role file instead of inheriting the repository's rules.
  await mkdir(join(root, '.claude'), { recursive: true });
  await writeFile(join(root, '.claude', 'settings.local.json'), '{}\n');
  const probe = usage({ 'claude-a-oauth-token': { five: 3, seven: 100 }, 'claude-c-oauth-token': { five: 12, seven: 3 } });
  const credential = await token(credentialDirectory, 'workers', 'worker-a', 'worker-a-token-');
  const producerCredential = await token(credentialDirectory, 'producers', 'proof-runner', 'proof-runner-token-');
  let config = await configure(root, next => {
    next.environments = [{ name: 'claude-a', kind: 'claude', home: homes.spent }, { name: 'claude-b', kind: 'claude', home: homes.out }, { name: 'claude-c', kind: 'claude', home: homes.fresh }, { name: 'codex', kind: 'codex', home: homes.codex }, { name: 'codex-b', kind: 'codex', home: homes.codexB }];
    next.workers = [{ name: 'worker-a', principal: 'worker-a', agentName: 'eng-a', mode: 'launch', kind: 'codex', credentialFile: credential, agentArgs: ['--model', 'gpt-codex'], approvals: 'auto', environment: {}, accounts: ['codex', 'claude-a', 'claude-b', 'claude-c'] },
      { name: 'worker-spent', principal: 'worker-b', agentName: 'eng-b', mode: 'launch', kind: 'claude', credentialFile: credential, agentArgs: [], approvals: 'auto', environment: {}, accounts: ['claude-a', 'claude-b'] }];
    next.reviewers = [{ name: 'review-spent', agentName: 'review-a', kind: 'claude', agentArgs: [], approvals: 'auto', environment: {}, accounts: ['claude-a', 'claude-b'] },
      { name: 'review-fresh', agentName: 'review-c', kind: 'claude', agentArgs: [], approvals: 'auto', environment: {}, accounts: ['claude-c'] },
      { name: 'review-cross', agentName: 'review-x', kind: 'codex', agentArgs: [], approvals: 'auto', environment: {}, accounts: ['codex', 'claude-c'] }];
    next.producers = [{ name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'claude', credentialFile: producerCredential, agentArgs: [], approvals: 'auto', environment: {}, accounts: ['claude-b', 'claude-c'] },
      { name: 'producer-cross', principal: 'proof-runner', agentName: 'produce-x', kind: 'claude', credentialFile: producerCredential, agentArgs: [], approvals: 'auto', environment: {}, accounts: ['claude-a', 'claude-b', 'codex-b'] }];
    next.run.reviewerProfile = 'review-spent';
  });

  // Each account's own reason: a spent window with its reset, a missing login with its command.
  const spent = await checkAgentEnvironment(config.environments![0], { ...probe, ceilingPercent: 95 });
  assert.equal(spent.quota, 'exhausted'); assert.equal(spent.healthy, false); assert.match(spent.reason!, /claude-a quota is exhausted \(7d window at 100% until .*; ceiling 95%\)/);
  const out = await checkAgentEnvironment(config.environments![1], probe);
  assert.equal(out.loggedIn, false); assert.match(out.reason!, /claude-b is not logged in/); assert.match(out.login!, /claude-b/);
  const codex = await checkAgentEnvironment(config.environments![3], probe);
  assert.equal(codex.quota, 'exhausted'); assert.match(codex.reason!, /7d window at 98%/);
  assert.equal((await checkAgentEnvironment(config.environments![3], { ...probe, ceilingPercent: 99 })).quota, 'available', 'the ceiling is the operator\'s to set');
  await codexUsage(join(directory, 'codex-reset'), 100, -hour);
  await writeFile(join(directory, 'codex-reset/auth.json'), JSON.stringify({ tokens: { access_token: 't' } }));
  assert.equal((await checkAgentEnvironment({ name: 'codex-reset', kind: 'codex', home: join(directory, 'codex-reset') }, probe)).quota, 'available', 'a window past its reset is spendable again');
  assert.equal((await checkAgentEnvironment(config.environments![2], usage({ 'claude-c-oauth-token': 503 }))).quota, 'unknown', 'an unreadable quota does not block a launch');

  // The registry is the only authority for which account a launch runs on (GY-3030): each role
  // names its accounts in order, and this host reports each login's health before it chooses.
  const registry = (roles: Partial<Record<FleetRoleName, string[]>>): FleetProbe => ({ ...probe, smoke: async account => ({ ok: account.name === 'claude-c', error: account.name === 'claude-b' ? 'Not logged in' : 'Usage limit reached' }), registry: homeRegistry(config.environments!, roles) });
  // A fleet holding only the spent accounts, so GY-3092's fleet failover has nowhere to go.
  const spentFleet = (roles: Partial<Record<FleetRoleName, string[]>>): FleetProbe => ({ ...probe, smoke: async account => ({ ok: account.name === 'claude-c', error: account.name === 'claude-b' ? 'Not logged in' : 'Usage limit reached' }), registry: homeRegistry(config.environments!.filter(entry => ['claude-a', 'claude-b'].includes(entry.name)), roles) });
  const workers = registry({ worker: ['codex', 'claude-a', 'claude-b', 'claude-c'] }), spentWorkers = spentFleet({ worker: ['claude-a', 'claude-b'] });
  const selected = await selectAccount(config, 'worker', config.workers[0], { ...workers, work: 'GY-68' });
  assert.equal(selected.account!.name, 'claude-c');
  assert.deepEqual(selected.skipped.map(entry => entry.environment), ['codex', 'claude-a', 'claude-b']);
  await assert.rejects(selectAccount(config, 'worker', config.workers[1], spentWorkers), (error: any) => error instanceof NoHealthyAccountError && error.skipped.length === 2 && /claude-a quota is exhausted.*claude-b is not logged in/.test(error.message));

  // Worker dispatch: the exhausted Codex account is skipped before anything is claimed, and the
  // session starts on claude-c with that runtime, its home, and without the Codex-only arguments.
  const failover = recordedRuns(); let claims = 0;
  const dispatched = await dispatchWork(root, ready(), config.workers[0], { allWork: [ready()], prepare: async () => ({ epoch: ++claims, path: join(root, 'assigned'), base: 'c'.repeat(40) }), release: async () => {}, headless: failover.exec, probe: registry({ worker: ['codex', 'claude-a', 'claude-b', 'claude-c'] }) });
  const [worker] = failover.runs;
  assert.equal(worker!.env.CLAUDE_CONFIG_DIR, homes.fresh); assert.equal(worker!.env.GRAPHYARD_HERDR_AGENT_KIND, 'claude'); assert.equal(worker!.env.CODEX_HOME, undefined);
  // GY-93: the failed-over worker runs the account's runtime with its own settings file, and its request opens with the launch authorization (GY-3259).
  assert.equal(worker!.runtime, 'claude'); assert.equal(worker!.args[worker!.args.indexOf('--settings') + 1], sessionHarnessFile(root, 'worker', 'worker-a'));
  assert.ok(worker!.request.includes(launchAuthorization.replace(/\s+/g, ' ')), 'the request carries the launch authorization');
  assert.match(worker!.request, /Implement GY-68: /);
  assert.doesNotMatch(worker!.args.join(' '), /gpt-codex/);
  assert.equal(dispatched.account!.environment, 'claude-c'); assert.deepEqual(dispatched.account!.skipped.map(entry => entry.environment), ['codex', 'claude-a', 'claude-b']);
  let claimed = false;
  await assert.rejects(dispatchWork(root, ready(), config.workers[1], { allWork: [ready()], prepare: async () => { claimed = true; return { epoch: 9, path: root, base: 'c'.repeat(40) }; }, release: async () => {}, headless: recordedRuns().exec, probe: spentWorkers }), /No healthy agent account for worker profile worker-spent/);
  assert.equal(claimed, false, 'a profile with no healthy account claims nothing');

  // The durable loop reads the same health: the spent profile is unavailable, with reasons.
  // The registry's health is its role's, read from what this host reported: a role with a healthy account is available, one with none is not.
  assert.equal((await inspectWorkerCredentials(root, config.workers, workers))['worker-a'].available, true);
  const spentHealth = (await inspectWorkerCredentials(root, config.workers, spentWorkers))['worker-spent'] as { available: boolean; accounts?: { environment: string; healthy: boolean; reason: string | null }[] };
  assert.equal(spentHealth.available, false);
  assert.deepEqual(spentHealth.accounts?.map(entry => [entry.environment, entry.healthy]), [['claude-a', false], ['claude-b', false]]);
  assert.match(spentHealth.accounts!.map(entry => entry.reason).join('; '), /claude-a quota is exhausted.*; claude-b is not logged in/);
  assert.equal((await inspectProducerCredentials(root, config.producers, registry({ producer: ['claude-b', 'claude-c'] })))['producer-a'].available, true);

  // A reviewer launch: the configured profile has no healthy account, so it refuses before minting
  // a token; the automatic loop fails over to the next reviewer profile and says why.
  const registerLaunch = async () => ({ launch: 'fixture-launch' });
  let minted = 0;
  await assert.rejects(launchReview(root, work(), 'review-spent', [], new Date().toISOString(), { run: herdr([]), registerLaunch: async () => { minted++; return registerLaunch(); }, probe: spentFleet({ reviewer: ['claude-a', 'claude-b'] }) }), (error: any) => error.accountsExhausted === true);
  assert.equal(minted, 0); assert.deepEqual((await readReviewLedger(root)).reviews, []);
  const reviewCalls: string[][] = [];
  let reviewEnvironment: Record<string, string> = {};
  const reviewed = await launchReview(root, work(), 'review-fresh', [], new Date().toISOString(), { headless: (command, args, options) => { reviewEnvironment = options.env; return pendingHeadless(command, args, options); }, run: herdr(reviewCalls), registerLaunch, probe: registry({ reviewer: ['claude-c'] }) });
  assert.equal(reviewed.account!.environment, 'claude-c'); assert.equal(reviewEnvironment.CLAUDE_CONFIG_DIR, homes.fresh);
  const produceCalls: string[][] = [];
  const requested = { id: 'request-producer', kind: 'producer', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: 2, pr: 68, group: 'integration', proofs: ['integration:agent-quota-failover'], state: 'requested', requestedAt: new Date().toISOString(), reason: 'r' } as any;
  const producing = work({ autoDispatch: { review: null, producers: [requested], history: [] } } as any);
  const produced = await launchProducer(root, producing, requested, config.producers[0], [], new Date().toISOString(), { run: herdr(produceCalls), probe: registry({ producer: ['claude-b', 'claude-c'] }) });
  assert.equal(produced.account!.environment, 'claude-c'); assert.deepEqual(produced.account!.skipped.map(entry => entry.environment), ['claude-b']);
  assert.equal(tabEnvironment(produceCalls[0]).GRAPHYARD_TOKEN_FILE, producerCredential);

  // GY-1306's cross-runtime refusal lived on the per-profile account path GY-3030 removed: the
  // registry's role chooses the runtime, and the harness follows the account's runtime.

  const review = { id: 'request-review', kind: 'review', provider: 'github', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: 2, pr: 68, state: 'requested', requestedAt: new Date().toISOString(), reason: 'r' } as any;
  const item = work({ autoDispatch: { review, producers: [], history: [] } } as any);
  const tried: string[] = [];
  const effects: DispatchEffects = {
    snapshot: async () => ({ work: [item], now: new Date().toISOString() }), agents: () => [], credentials: async () => ({}),
    reconcileReviews: async () => ({ reviews: [] }), reconcileProducers: async () => ({ producers: [] }),
    launchReview: async (_work, _request, profile) => { tried.push(profile.name); if (profile.name === 'review-spent') throw new NoHealthyAccountError('No healthy agent account for reviewer profile review-spent: claude-a quota is exhausted', []); return {}; },
    launchProducer: async () => ({}), persist: async () => {},
  };
  const cursor = await readDispatchCursor(root, config);
  const tick = await runDispatchTick(config, cursor, effects);
  assert.deepEqual(tried, ['review-spent', 'review-fresh']);
  assert.equal(tick.launched[0].profile, 'review-fresh'); assert.match(tick.launched[0].failover![0], /review-spent: .*claude-a quota is exhausted/);

  const log = await readEnvironmentLog(config);
  assert.equal(JSON.stringify(log).includes('oauth-token'), false, 'the log never holds a provider token');
  assert.equal((await stat(join(credentialDirectory, 'masters', (await readdir(join(credentialDirectory, 'masters'))).find(name => name.endsWith('.environments.json'))!))).mode & 0o777, 0o600);
});

test('integration:prompt-delivery-confirmed — a launch counts only once the runtime visibly accepted its prompt; a dropped prompt is redelivered, or the session is closed and relaunched', async () => {
  // GY-93: a runtime with a request contract starts on its request and is never prompted. Since
  // GY-184 every launched runtime has one, so the confirmed paste delivery below is the path for the
  // loop's re-prompt and the reviewer's reminder only; a launch never pastes.
  // Herdr's own confirmation: the prompt must move the agent out of idle.
  // GY-1863: a stall is Herdr's 'accepted submission, no start within its own 5 s window', so each
  // stall first reads the pane and waits the acceptance window out; a wait that times out is what
  // judges the text dropped and delivers it again.
  const stalled = { error: { code: 'agent_prompt_stalled', message: 'agent did not start working within 5000ms' } };
  const timedOut = { error: { code: 'timeout', message: 'timed out' } };
  let prompts = 0, waits = 0; const calls: string[][] = [];
  const delivered = await deliverPrompt('opencode-worker', 'Implement GY-68', herdr(calls, args => args[1] === 'prompt' && ++prompts < 3 ? stalled : args[1] === 'wait' && ++waits < 3 ? timedOut : undefined), fast);
  assert.equal(delivered.attempts, 3);
  assert.deepEqual(calls[0], ['agent', 'read', 'opencode-worker', '--source', 'recent-unwrapped', '--lines', '80'], 'the pane is read before anything is typed, so a notice dialog never takes the submission as its own answer');
  assert.deepEqual(calls[1], ['agent', 'prompt', 'opencode-worker', 'Implement GY-68', '--wait', '--until', 'working', '--until', 'blocked', '--timeout', '1000']);
  assert.deepEqual(calls[2], ['agent', 'read', 'opencode-worker', '--source', 'recent-unwrapped', '--lines', '80'], 'a stall is read off the pane before anything is re-submitted');
  assert.deepEqual(calls[3], ['agent', 'wait', 'opencode-worker', '--until', 'working', '--until', 'blocked', '--timeout', '1000'], 'the submission Herdr accepted is waited out');
  // The final delivery's stall is waited out like any other: a slow start on the last submission is accepted, never judged deaf.
  let lastPrompts = 0; const last: string[][] = [];
  const slow = await deliverPrompt('slow', 'x', herdr(last, args => args[1] === 'prompt' ? (++lastPrompts, stalled) : args[1] === 'wait' && lastPrompts < 3 ? timedOut : undefined), fast);
  assert.equal(slow.attempts, 3); assert.equal(last.at(-1)![1], 'wait', 'the third submission is waited out, and that wait accepts it');
  const single = await deliverPrompt('single', 'x', herdr([], args => args[1] === 'prompt' ? stalled : undefined), { ...fast, attempts: 1 });
  assert.equal(single.attempts, 1, 'with one attempt the only submission is still waited out');
  await assert.rejects(deliverPrompt('dropped', 'x', herdr([], args => args[1] === 'prompt' || args[1] === 'wait' ? stalled : undefined), fast), (error: any) => error instanceof PromptNotAcceptedError && error.promptDropped && /after 3 deliveries/.test(error.message));
  const blocked: string[][] = [];
  await assert.rejects(deliverPrompt('blocked', 'x', herdr(blocked, () => ({ error: { code: 'agent_blocked', message: 'agent is blocked' } })), fast), /agent is blocked/);
  assert.equal(blocked.length, 2, 'a refusal other than a stall is not retried: the pre-submit read, then the one refused prompt');
  assert.equal(blocked[1][1], 'prompt');
  // The real CLI exits non-zero with the error JSON on its output.
  assert.equal(herdrErrorCode(Object.assign(new Error('Command failed: herdr agent prompt'), { stdout: '{"error":{"code":"agent_prompt_stalled","message":"m"}}' })), 'agent_prompt_stalled');
  const follow: string[][] = []; let followWaits = 0;
  assert.equal((await deliverPrompt('master', 'You are the master', herdr(follow, args => args[1] === 'wait' && ++followWaits === 1 ? { error: { code: 'timeout', message: 'timed out' } } : undefined), { ...fast, confirm: 'follow' })).attempts, 2);
  assert.deepEqual(follow.map(args => args[1]), ['read', 'prompt', 'wait', 'read', 'prompt', 'wait']);
  assert.equal(follow[1].at(-1), 'You are the master', 'the text still travels last on the follow confirmation\'s prompt call');

  const { root, credentialDirectory } = await master({ reviewer: true });
  // A reviewer on Muse, once prompted after start, starts on its own request: nothing is pasted, so no prompt can drop.
  await saveReviewerProfile(root, { name: 'review-muse', agentName: 'review-muse', kind: 'muse' });
  const reviewCalls: string[][] = [];
  const reviewed = await launchReview(root, work(), 'review-muse', [], new Date().toISOString(), { run: herdr(reviewCalls, args => args[1] === 'prompt' ? stalled : undefined), registerLaunch: async () => ({ launch: 'fixture-launch' }), prompt: fast, probe: { cacheMs: 0, registry: homeRegistry([{ name: 'muse-a', kind: 'muse', home: null }], { reviewer: ['muse-a'] }) } });
  assert.equal(reviewed.delivery, 'request'); assert.equal(reviewCalls.filter(args => args[1] === 'prompt').length, 0);

  // The loop relaunches such a session once before it records a refusal.
  const config = await loadMasterConfig(root);
  const review = { id: 'request-review', kind: 'review', provider: 'github', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: 2, pr: 68, state: 'requested', requestedAt: new Date().toISOString(), reason: 'r' } as any;
  const item = work({ autoDispatch: { review, producers: [], history: [] } } as any);
  let launches = 0;
  const effects: DispatchEffects = {
    snapshot: async () => ({ work: [item], now: new Date().toISOString() }), agents: () => [], credentials: async () => ({}),
    reconcileReviews: async () => ({ reviews: [] }), reconcileProducers: async () => ({ producers: [] }),
    launchReview: async () => { if (++launches === 1) throw new PromptNotAcceptedError('review-oc did not visibly accept its prompt'); return {}; },
    launchProducer: async () => ({}), persist: async () => {},
  };
  const tick = await runDispatchTick(config, await readDispatchCursor(root, config), effects);
  assert.equal(launches, 2); assert.equal(tick.launched[0].relaunched, true); assert.deepEqual(tick.refused, []);

  // A worker on Muse: one claim, one run, its request on the command line and never pasted.
  const credential = await token(credentialDirectory, 'workers', 'worker-oc', 'worker-oc-token-');
  const profile = { name: 'muse-worker', principal: 'worker-oc', agentName: 'eng-oc', mode: 'launch' as const, kind: 'muse' as const, credentialFile: credential, agentArgs: [], approvals: 'auto' as const, environment: {} };
  const muse = recordedRuns(); const claims: number[] = [];
  await dispatchWork(root, ready(), profile, { allWork: [ready()], prepare: async () => { claims.push(claims.length + 1); return { epoch: claims.length, path: join(root, `assigned-${claims.length}`), base: 'c'.repeat(40) }; }, release: async () => {}, headless: muse.exec,
    probe: { cacheMs: 0, registry: homeRegistry([{ name: 'muse-a', kind: 'muse', home: null }], { worker: ['muse-a'] }) } as FleetProbe });
  assert.deepEqual(claims, [1]); assert.equal(muse.runs.length, 1); assert.match(muse.runs[0]!.request, /Implement GY-68: /);
});

test('integration:max-autonomy-permissions — every launched agent gets its runtime\'s broadest non-interactive approval mode, the master harness covers what the master owns, and role credentials are unchanged', async () => {
  assert.deepEqual(agentLaunchPlan('claude', 'auto').args, ['--permission-mode', 'bypassPermissions']);
  assert.deepEqual(agentLaunchPlan('codex', 'auto').args.slice(0, 2), ['--ask-for-approval', 'never']);
  assert.deepEqual(agentLaunchPlan('cursor', 'auto').args, ['--force', '--trust']);
  const opencode = JSON.parse(agentLaunchPlan('opencode', 'auto').environment.OPENCODE_PERMISSION);
  for (const permission of ['*', 'edit', 'bash', 'webfetch', 'external_directory', 'doom_loop']) assert.equal(opencode[permission], 'allow', `opencode ${permission} is allowed`);
  assert.equal(agentLaunchPlan('opencode', 'prompt').applied, false, 'an explicit opt-out plans no recipe');
  assert.throws(() => accountLaunch({ kind: 'opencode', approvals: 'prompt', agentArgs: [], environment: {} }, null), /refuses to launch the opencode runtime with approvals "prompt"/, 'and is refused at launch (GY-184)');
  // Codex keeps its sandbox, widened to what the role needs: network, and the shared Git directory.
  const codex = accountLaunch({ kind: 'codex', approvals: 'auto', agentArgs: [], environment: {} }, null, { writable: ['/repo/.git'] });
  assert.deepEqual(codex.args.slice(-4), ['-c', 'sandbox_workspace_write.network_access=true', '--add-dir', '/repo/.git']);
  const directory = await temporaryDirectory('autonomy');
  const fresh = { name: 'claude-z', kind: 'claude' as const, home: await account(directory, 'claude-z', null) };
  assert.equal((await prepareAgentEnvironment(fresh)).length, 1); assert.deepEqual(await prepareAgentEnvironment(fresh), [], 'preparing is idempotent');
  assert.equal(JSON.parse(await readFile(join(fresh.home, 'settings.json'), 'utf8')).skipDangerousModePermissionPrompt, true);
  const opencodeAccount = { name: 'opencode-a', kind: 'opencode' as const, home: await account(directory, 'opencode-a', 'opencode') };
  assert.equal(accountLaunch({ kind: 'opencode', approvals: 'auto', agentArgs: [], environment: {} }, opencodeAccount).environment.XDG_DATA_HOME, opencodeAccount.home);

  const { root, credentialDirectory } = await master({ reviewer: true });
  const config = await configure(root, next => { next.run.smokeWorkflow = 'deploy-smoke.yml'; next.environments = [opencodeAccount]; });
  // Worker, reviewer and producer sessions: broadest approval, each with only its own role's credential.
  const credential = await token(credentialDirectory, 'workers', 'worker-oc', 'worker-oc-token-');
  const oc = recordedRuns();
  await dispatchWork(root, ready(), { name: 'oc', principal: 'worker-oc', agentName: 'eng-oc', mode: 'launch', kind: 'opencode', credentialFile: credential, agentArgs: [], approvals: 'auto', environment: {}, accounts: ['opencode-a'] }, { allWork: [ready()], prepare: async () => ({ epoch: 1, path: join(root, 'assigned'), base: 'c'.repeat(40) }), release: async () => {}, headless: oc.exec, probe: { cacheMs: 0, registry: homeRegistry([opencodeAccount], { worker: ['opencode-a'] }) } as FleetProbe });
  const workerTab = oc.runs[0]!.env;
  // GY-2959: the worker launch derives the repository-tree grant from the checkout it serves; the reviewer keeps the broad allow-all.
  const workerGrant = JSON.parse(workerTab.OPENCODE_PERMISSION).external_directory;
  assert.equal(workerGrant[`${root}/**`], 'allow'); assert.equal(workerGrant[`${root}/.graphyard/**`], 'allow'); assert.equal(workerGrant['*'], 'deny');
  assert.equal(workerTab.GRAPHYARD_TOKEN_FILE, credential);
  assert.equal(workerTab.GH_CONFIG_DIR, undefined); assert.equal(JSON.stringify(oc.runs).includes('worker-oc-token-'), false);
  await saveReviewerProfile(root, { name: 'review-oc', agentName: 'review-oc', kind: 'opencode', accounts: ['opencode-a'] });
  const reviewCalls: string[][] = [];
  let reviewTab: Record<string, string> = {};
  await launchReview(root, work(), 'review-oc', [], new Date().toISOString(), { headless: (command, args, options) => { reviewTab = options.env; return pendingHeadless(command, args, options); }, run: herdr(reviewCalls), registerLaunch: async () => ({ launch: 'fixture-launch' }), probe: { cacheMs: 0, registry: homeRegistry([opencodeAccount], { reviewer: ['opencode-a'] }) } });
  assert.equal(JSON.parse(reviewTab.OPENCODE_PERMISSION)['*'], 'allow'); assert.equal(reviewTab.GH_CONFIG_DIR, undefined, 'the host posts the answer; the model receives no callback credential');
  assert.equal(reviewTab.GRAPHYARD_TOKEN_FILE, undefined, 'a reviewer still holds no Mainworks credential');

  // The master itself launches with its broadest mode, on its own request (GY-93).
  const masterCalls: string[][] = [];
  await startMaster(root, 'codex', [], [], herdr(masterCalls));
  const start = expandTypedCommand(masterCalls.find(args => args[0] === 'pane' && args[1] === 'run')![3]);
  assert.equal(start.kind, 'codex'); assert.deepEqual(start.args.slice(0, 4), ['--ask-for-approval', 'never', '--sandbox', 'workspace-write']);
  assert.ok(start.args.includes('sandbox_workspace_write.network_access=true') && start.args.includes(join(credentialDirectory, 'masters')));
  assert.deepEqual(masterCalls.map(args => args[1]), ['create', 'run', 'get', 'read', 'process-info', 'rename'], 'typed, seen ready with no consent prompt on screen and foreground inspected (GY-130), named; nothing pasted'); assert.match(start.args.at(-1)!, /dedicated Mainworks master agent/);

  // The master harness covers everything the master owns, and still no merge path or credential
  // read: master.json is read, never edited — its owned settings change through `master config` —
  // the loop's systemd unit is exact, and no rule lets curl take arbitrary arguments.
  const plan = masterHarness(root, config, 'claude');
  const allow = plan.allow.map(entry => entry.rule), deny = plan.deny.map(entry => entry.rule);
  for (const rule of ['Read(./.graphyard/master.json)', 'Bash(systemctl --user restart graphyard-master.service)', 'Bash(systemctl --user stop graphyard-master.service)', 'Bash(journalctl --user -u graphyard-master.service:*)', 'Bash(railway redeploy:*)', 'Bash(railway deployment:*)', 'Bash(gh run rerun:*)', 'Bash(gh workflow run deploy-smoke.yml:*)', `Bash(node ${config.cliPath} master:*)`]) assert.ok(allow.includes(rule), `${rule} is the master's own`);
  for (const entry of plan.allow) assert.ok(entry.why.length > 30, `${entry.rule} explains itself`);
  for (const rule of allow) assert.doesNotMatch(rule, /merge|access_tokens|reviews|graphql|\.pem|\.token|credential|cookies/i);
  for (const rule of allow.filter(rule => rule.includes('master.json'))) assert.match(rule, /^Read\(/, `${rule} must not write the master's configuration file; the owned fields go through master config`);
  for (const rule of allow.filter(rule => /(^|[( ])curl /.test(rule))) assert.ok(!/\*/.test(rule), `${rule} would let curl take arbitrary arguments`);
  for (const rule of allow.filter(rule => /systemctl --user (restart|start|stop)/.test(rule))) assert.match(rule, /graphyard-master\.service\)$/, `${rule} must name the loop's unit exactly`);
  for (const rule of ['Bash(gh pr merge:*)', 'Bash(gh pr review:*)', 'Bash(gh api *pulls/*/merge*)', 'Bash(gh api *repos/*/merges*)', 'Bash(gh api graphql*mutation*)', 'Bash(git push:*)', 'Read(**/*.token)', 'Read(./.graphyard/connection.json)']) assert.ok(deny.includes(rule), `${rule} stays denied`);
  assert.equal(new Set(allow).size, allow.length, 'no rule is listed twice');
  assert.match(masterHarness(root, config, 'codex').manual!, /--ask-for-approval never .*network_access=true/);

  // The owned-fields path is the only configuration write a master session can reach: the owned
  // run settings and a profile's account order round-trip; autoMerge and credential paths are
  // unreachable from it and stay exactly as the operator set them.
  await configure(root, next => { next.autoMerge = false; });
  const before = await loadMasterConfig(root);
  assert.throws(() => masterSettingsFromArgs(['autoMerge=false']), /changes only what the master owns/, 'autoMerge is not an owned field');
  assert.throws(() => masterSettingsFromArgs([`credentialFile=${join(credentialDirectory, 'elsewhere.token')}`]), /changes only what the master owns/, 'credential paths are not owned fields');
  await assert.rejects(saveMasterSettings(root, { autoMerge: false } as any), /changes only what the master owns/, 'the writer refuses unknown fields too');
  const tuned = await saveMasterSettings(root, masterSettingsFromArgs(['intervalSeconds=25', 'quotaCeilingPercent=90', 'productionEnvironment=mainworks / production', 'accounts:review-oc=opencode-a']));
  const after = await loadMasterConfig(root);
  assert.deepEqual(tuned.changed, ['intervalSeconds', 'productionEnvironment', 'quotaCeilingPercent', 'accounts:review-oc']);
  assert.equal(after.run.intervalSeconds, 25); assert.equal(after.run.quotaCeilingPercent, 90);
  assert.equal(after.run.productionEnvironment, 'mainworks / production');
  assert.equal('autoMerge' in after, false, 'the retired setting is dropped');
  assert.equal(after.credentialFile, before.credentialFile, 'credential paths never move through the owned fields');
  assert.deepEqual(after.reviewers.find(profile => profile.name === 'review-oc')!.accounts, ['opencode-a']);
  await assert.rejects(saveMasterSettings(root, { intervalSeconds: null }), /can only be set, never cleared/);
  await assert.rejects(saveMasterSettings(root, { reviewerProfile: 'no-such' }), /No reviewer profile named no-such/);
  await assert.rejects(saveMasterSettings(root, { accounts: [{ profile: 'no-such', accounts: ['opencode-a'] }] }), /No worker, reviewer, or producer profile named no-such/);
  await assert.rejects(saveMasterSettings(root, masterSettingsFromArgs(['accounts:review-oc=claude-a'])), /claude-a is not a configured agent environment/);
  const cleared = await saveMasterSettings(root, masterSettingsFromArgs(['productionEnvironment=', 'accounts:review-oc=']));
  assert.equal(cleared.run.productionEnvironment, undefined, 'an optional owned field can be cleared');
  assert.equal((await loadMasterConfig(root)).reviewers.find(profile => profile.name === 'review-oc')!.accounts, undefined, 'an empty account list clears the pinned order');
});

// A registry runtime that names no home variable (GY-180): the kind's known variable carries the
// chosen account's home, and a home nothing can carry is refused before any session starts.
const registryAccount = (kind: string, home: string | null) => ({ name: `${kind}-b`, kind, home, fleet: { runtime: kind, model: 'm', modelId: null, session: 's-1', reason: 'chosen',
  contract: { kind, args: [], environment: {}, homeVariable: null, modelFlag: null, login: null, loginFile: null } } });

test('unit:registry-account-home-applied — a registry account of a runtime with no homeVariable launches on its own home through its kind\'s known variable', () => {
  const claude = accountLaunch({ approvals: 'auto', agentArgs: [], environment: {} }, registryAccount('claude', '/accounts/claude-b'));
  assert.equal(claude.environment.CLAUDE_CONFIG_DIR, '/accounts/claude-b', 'the session runs on the account it was chosen for');
  assert.equal(accountLaunch({ approvals: 'auto', agentArgs: [], environment: {} }, registryAccount('codex', '/accounts/codex-b')).environment.CODEX_HOME, '/accounts/codex-b');
  // A runtime's own variable still wins over the kind's.
  const named = registryAccount('claude', '/accounts/claude-b'); named.fleet.contract = { ...named.fleet.contract, homeVariable: 'OTHER_HOME' as never };
  const own = accountLaunch({ approvals: 'auto', agentArgs: [], environment: {} }, named).environment;
  assert.equal(own.OTHER_HOME, '/accounts/claude-b'); assert.equal(own.CLAUDE_CONFIG_DIR, undefined);
});

test('unit:unappliable-home-refused — an account whose home no variable can carry is refused before launch, naming the account and the missing variable', () => {
  assert.throws(() => accountLaunch({ approvals: 'auto', agentArgs: [], environment: {} }, registryAccount('muse', '/accounts/muse-b')),
    { name: 'Error', message: /^Mainworks refuses to launch account muse-b: its home \/accounts\/muse-b cannot be applied because runtime muse names no login-home variable and the muse kind has none known, so the session would run on the default login instead of muse-b\. Set the runtime's home variable with master registry runtime set NAME --home-variable VAR\.$/ });
  // An account with no home runs on the runtime's own login, as before.
  assert.equal(accountLaunch({ approvals: 'auto', agentArgs: [], environment: {} }, registryAccount('muse', null)).account, 'muse-b');
});

// GY-2959: OpenCode asks before reaching any path outside its launch directory, which a worker
// reaches as soon as it creates a second worktree (a bisect) or reads a sibling path — GY-98's
// worker sat at the prompt for good. The worker launch now derives the permission document from
// the checkout it serves: the repository tree is granted, everything outside it denied, and the
// instruction names the prompt beside the rm/mv one.
test('unit:opencode-launch-pregrants-repository-tree — an opencode worker launch carries the external-directory grant for the repository root and .graphyard (denied outside), and its instruction names the external-directory prompt', async () => {
  const opencodeAccount = { name: 'opencode-a2', kind: 'opencode' as const, home: await account(environments, 'opencode-a2', 'opencode') };
  const { root, credentialDirectory } = await master();
  try {
    await configure(root, next => { next.environments = [opencodeAccount]; });
    const credential = await token(credentialDirectory, 'workers', 'worker-oc2', 'worker-oc2-token-');
    const oc2 = recordedRuns();
    await dispatchWork(root, ready(), { name: 'oc2', principal: 'worker-oc2', agentName: 'eng-oc2', mode: 'launch', kind: 'opencode', credentialFile: credential, agentArgs: [], approvals: 'auto', environment: {}, accounts: ['opencode-a2'] }, { allWork: [ready()], prepare: async () => ({ epoch: 1, path: join(root, 'assigned'), base: 'c'.repeat(40) }), release: async () => {}, headless: oc2.exec, probe: { cacheMs: 0, registry: homeRegistry([opencodeAccount], { worker: ['opencode-a2'] }) } as FleetProbe });
    const grant = JSON.parse(oc2.runs[0]!.env.OPENCODE_PERMISSION).external_directory;
    assert.equal(grant[`${root}/**`], 'allow', 'the repository tree is granted: a bisect worktree beside the assigned one never prompts');
    assert.equal(grant[`${root}/.graphyard/**`], 'allow', 'the managed and bisect worktrees under .graphyard are granted beside it');
    assert.equal(grant['*'], 'deny', 'everything outside the repository is denied, so no other prompt waits for a person');
    assert.match(workerPrompt({ cliPath: launcher, kind: 'opencode' }, { key: 'GY-68', title: 'Agent environments' }, { principal: 'worker-oc2' }, 1), /external-directory prompt/, 'the launch instruction names the external-directory prompt');
    // A registry account's launch contract carries the same derivation.
    const fleet = accountLaunch({ kind: 'opencode', approvals: 'auto', agentArgs: [], environment: {} }, { ...registryAccount('opencode', null), name: 'opencode-a2' }, { repositoryRoot: root });
    assert.equal(JSON.parse(fleet.environment.OPENCODE_PERMISSION).external_directory[`${root}/.graphyard/**`], 'allow');
  } finally { await rm(join(environments, 'opencode-a2'), { recursive: true, force: true }); }
});
