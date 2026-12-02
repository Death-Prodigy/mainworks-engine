import { launchReview } from './helpers/pending-review.js';
import { after } from 'node:test';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { gitRepo } from './helpers/git-repo.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import type { Store } from '../src/store.js';
import { apiRoutes } from '../src/server/index.js';
import { ledgerTables } from '../src/store/schema.js';
import { AgentRegistry, readRegistry } from '../src/agent-registry.js';
import { discoverHostLogins, fleetRoleHealth, proposeFleet } from '../src/fleet.js';
import { registryCommand } from '../src/cli/master-registry.js';
import { saveReviewerProfile } from '../src/reviewer.js';
import { atomicPrivateWrite, loadMasterConfig, setupMaster } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { selectAccount, type EnvironmentProbe } from '../src/master/environments.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, fleetRoles, fleetView, foldObservation, launchGraceMs, proposedRuntimes, sessionEnded, settleSessions, type AgentRegistry as Registry, type FleetSession, type FleetView } from '../src/model/registry.js';
import type { Principal, Work } from '../src/model.js';
import { FleetOverview, FleetReference, pastesCredential } from '../web/pages/fleet.js';
import { views, visibleViews } from '../web/pages/index.js';
import { startedAtOnce } from './helpers/launch-shell.js';
import { recordedRuns } from './helpers/headless-runs.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { dispatchKey } from '../src/daemon/reconcile.js';
import { workFixture } from './helpers/work-fixture.js';
import { api, apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
// Time-bomb allowance (GY-1694): the 2026-09-20 at/now/resetsAt trio is the fixed clock handed to fleetView, chooseSession and sessionEnded; Date.now() only builds relative expiries and reset times.

const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'master', role: 'coordinator' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const auditor: Principal = { id: 'auditor', role: 'reader' };
const producer: Principal = { id: 'proof-runner', role: 'producer' };
const principals = [operator, coordinator, worker, auditor, producer];
const tokens = new Map(principals.map(p => [p.id, `${p.id}-${'t'.repeat(40)}`]));
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const hour = 3_600_000, future = (ms = hour) => new Date(Date.now() + ms).toISOString();
const HOST = 'build-host-1';

let store: Store, url: string, scratch: string;

after(patchEnv({ CODEX_HOME: undefined }));
useTestStore('agent-registry', { credentials: principals.map(p => ({ ...p, token: tokens.get(p.id)! })) }, async ctx => {
  scratch = await temporaryDirectory('registry');
  ({ store, url } = ctx);
});

const call = (path: string, actor: Principal, data?: unknown, key?: string) => api(url, tokens.get(actor.id)!, path, { body: data, key });
const ok = (path: string, actor: Principal, data?: unknown) => apiOk(url, tokens.get(actor.id)!, path, { body: data });
/** Every test starts from an empty fleet: whatever a previous test registered is removed through the API. */
async function reset() {
  const document: Registry = await ok('agent-registry/document', operator);
  for (const role of document.roles) await ok(`agent-registry/roles/${role.name}/remove`, operator, { reason: 'test reset' });
  for (const runtime of document.runtimes) await ok(`agent-registry/runtimes/${runtime.name}/remove`, operator, { reason: 'test reset' });
  for (const model of document.models) await ok(`agent-registry/models/${model.name}/remove`, operator, { reason: 'test reset' });
  for (const session of (await ok('agent-registry/document', operator) as Registry).sessions.filter(entry => !entry.endedAt)) await ok(`agent-registry/sessions/${session.id}/end`, operator, { reason: 'test reset' });
}
const runtimeNamed = (name: string) => proposedRuntimes.find(runtime => runtime.name === name)!;

/** A login home as each agent CLI leaves it; the token inside is what the registry must never hold. */
async function login(directory: string, name: string, kind: 'claude' | 'codex' | null, secret = `${name}-oauth-token`) {
  const home = join(directory, name); await mkdir(home, { recursive: true });
  if (kind === 'claude') await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: secret, refreshToken: `${secret}-refresh`, expiresAt: Date.now() + 5 * hour } }), { mode: 0o600 });
  if (kind === 'codex') await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: secret, refresh_token: 'r' } }), { mode: 0o600 });
  return home;
}
/** The executor's network: the provider usage endpoint answers per stored login token, everything else is the real control plane. */
function network(byToken: Record<string, { five: number; seven: number; fiveResetsIn?: number }>): import('../src/fleet.js').FleetProbe {
  const fetcher = (async (target: string, init: any) => {
    if (!String(target).includes('api.anthropic.com')) return fetch(target, init);
    const entry = byToken[String(init.headers.Authorization).replace('Bearer ', '')];
    if (!entry) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ five_hour: { utilization: entry.five, resets_at: future(entry.fiveResetsIn ?? 2 * hour) }, seven_day: { utilization: entry.seven, resets_at: future(48 * hour) } }));
  }) as unknown as typeof fetch;
  return { fetch: fetcher, cacheMs: 0, smoke: async account => {
    const entry = byToken[`${account.name}-oauth-token`];
    if (!entry) return { ok: false, error: 'Not logged in' };
    return entry.seven >= 100 || entry.five >= 100
      ? { ok: false, error: `Usage limit reached: 7d window at 100%; resets at ${future(48 * hour)}` }
      : { ok: true, error: null };
  } };
}
/** A master installation bound to the test control plane; its master.json names no runtime account at all. */
async function master(workers: { name: string; principal: string; kind: string; agentArgs?: string[] }[] = []) {
  const root = await temporaryDirectory('repo', scratch), credentialDirectory = await temporaryDirectory('credentials', scratch);
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const bound = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
  await setupMaster(root, { url, token: tokens.get('master')!, cliPath: launcher, credentialDirectory, hostId: HOST, herdrWorkspace: 'workspace-mainworks' }, bound as typeof fetch);
  await mkdir(join(credentialDirectory, 'workers'), { recursive: true, mode: 0o700 });
  const config = await loadMasterConfig(root) as any;
  for (const entry of workers) {
    const credentialFile = join(credentialDirectory, 'workers', `${entry.name}.token`); await writeFile(credentialFile, `${entry.name}-token-`.padEnd(40, 'x'), { mode: 0o600 });
    config.workers.push({ name: entry.name, principal: entry.principal, agentName: entry.name, mode: 'launch', kind: entry.kind, credentialFile, agentArgs: entry.agentArgs ?? [], approvals: 'auto', environment: {} });
  }
  await atomicPrivateWrite(join(root, '.graphyard/master.json'), config);
  return { root, credentialDirectory, config: await loadMasterConfig(root) };
}
/** Herdr for the reviewer launches below: the launch starts its runtime at once (GY-121). */
const herdr = (calls: string[][]) => (_command: string, args: string[]) => {
  calls.push(args);
  return startedAtOnce(args) ?? JSON.stringify({ result: args[0] === 'tab' && args[1] === 'create' ? { type: 'tab_created', root_pane: { pane_id: 'pane-1', tab_id: 'tab-1' }, tab: { tab_id: 'tab-1' } }
    : args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {} });
};
let items = 0;
const readyWork = (key = `GY-${++items + 900}`) => workFixture({ id: `work-${key}`, key, title: 'Registry fixture', priority: 1, createdAt: '', updatedAt: '', stageEnteredAt: '', gates: [], systemDriven: undefined });
/** A candidate ready for its independent review, as the loop reads one out of the snapshot. */
function reviewWork(key: string, sha: string): Work {
  const candidate = { sha, baseSha: 'b'.repeat(40), pr: 93, branch: `graphyard/${key.toLowerCase()}-1`, author: 'implementer' };
  return { ...readyWork(key), stage: 'review', submission: { epoch: 1, pr: 93 }, candidate, epoch: 1,
    policy: { checks: ['test'], review: true, reviewProvider: 'github' },
    observation: { candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true, files: ['src/a.ts'], scopeFiles: [],
      at: new Date().toISOString(), prState: 'open', draft: false, baseTip: candidate.baseSha, baseTree: 'c'.repeat(40), baseTipContained: true } } as unknown as Work;
}
const registerReviewerSession = async () => ({ launch: 'fixture-launch' });

/** One executor action: a worker dispatch through the same code path `master run` and `master dispatch` take; its run stays live, holding its registry session. */
async function dispatch(root: string, config: any, profile: string, probe: EnvironmentProbe, failure?: string) {
  const item = readyWork(), worker = recordedRuns({ running: true, fail: () => failure ?? null });
  const result = await dispatchWork(root, item, config.workers.find((entry: any) => entry.name === profile), { allWork: [item], prepare: async () => ({ epoch: 1, path: join(root, 'assigned'), base: 'c'.repeat(40) }), release: async () => {}, headless: worker.exec, startupMs: worker.startupMs, probe })
    .finally(() => worker.forget());
  return Object.assign(result, { run: worker.runs[0] });
}

// ---------------------------------------------------------------------------
// AC-1 — integration:agent-registry-model
// ---------------------------------------------------------------------------
test('integration:agent-registry-model — the control plane stores runtimes with launch contracts, accounts that reference a credential, models with cost and capability, and ordered roles with a concurrency limit, configured through the API, the CLI and the dashboard', async () => {
  await reset();
  const homes = await temporaryDirectory('homes', scratch);
  const claudeHome = await login(homes, 'claude-a', 'claude', 'claude-a-very-secret-oauth-token');
  const empty: FleetView = await ok('agent-registry', auditor);
  assert.equal(empty.configured, false); assert.deepEqual([empty.runtimes, empty.accounts, empty.roles], [[], [], []]);

  // Who may touch it: implementers and producers read nothing, a reader reads but never configures.
  for (const actor of [worker, producer]) { assert.equal((await call('agent-registry', actor)).status, 403, actor.id); assert.equal((await call('agent-registry/runtimes', actor, { runtime: runtimeNamed('claude'), reason: 'r' })).status, 403); }
  assert.equal((await call('agent-registry/runtimes', auditor, { runtime: runtimeNamed('claude'), reason: 'r' })).status, 403);
  assert.equal((await call('agent-registry/document', auditor)).status, 403, 'launch contracts and credential references are the executor\'s read');
  assert.equal((await call('status', worker)).body.fleet, null);

  // The order is runtime → account → role: each names the one before, and the refusal says so.
  const early = await call('agent-registry/accounts', operator, { account: { name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: HOST, home: claudeHome } }, reason: 'too early' });
  assert.equal(early.status, 409); assert.match(early.body.error, /Unknown runtime claude; add the runtime before its accounts/);
  assert.match((await call('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-a'], concurrency: 2 }, reason: 'too early' })).body.error, /Unknown account claude-a; add an account before the role that names it/);

  // API: every runtime the item names, each with its launch contract, and one added later that no code knows.
  for (const runtime of proposedRuntimes) await ok('agent-registry/runtimes', operator, { runtime, reason: `Register ${runtime.name}` });
  assert.deepEqual(proposedRuntimes.map(runtime => runtime.name).sort(), ['claude', 'codex', 'cursor', 'muse', 'opencode', 'pi']);
  await ok('agent-registry/runtimes', coordinator, { runtime: { name: 'aider', description: 'Added after release', launch: { kind: 'aider', args: ['--yes-always'], homeVariable: 'AIDER_HOME', modelFlag: '--model', login: 'AIDER_HOME={home} aider --login', loginFile: 'session.json' } }, reason: 'A runtime Mainworks has never heard of' });
  // A registry holds references, never secrets: not in a contract's environment, its arguments, or an account.
  for (const launch of [{ kind: 'x', environment: { ANTHROPIC_API_KEY: 'value' } }, { kind: 'x', args: ['--key', 'sk-ant-api03-abcdefghijklmnop'] }, { kind: 'x', environment: { GRAPHYARD_TOKEN_FILE: '/x' } }])
    assert.equal((await call('agent-registry/runtimes', operator, { runtime: { name: 'leaky', launch }, reason: 'r' })).status, 400, JSON.stringify(launch));
  await ok('agent-registry/models', operator, { model: { name: 'opus', provider: 'Anthropic', id: 'claude-opus-5', cost: { inputPerMTok: 15, outputPerMTok: 75 }, capability: { tier: 'frontier', contextTokens: 1_000_000 } }, reason: 'Record the model and its price' });
  assert.equal((await call('agent-registry/accounts', operator, { account: { name: 'bad', runtime: 'claude', model: 'opus', credential: { host: HOST, home: 'sk-ant-api03-not-a-path' } }, reason: 'r' })).status, 400, 'a credential is a reference to a login home, never the credential');
  assert.equal((await call('agent-registry/accounts', operator, { account: { name: 'bad', runtime: 'claude', model: 'opus', credential: { host: HOST, home: claudeHome }, token: 'x' }, reason: 'r' })).status, 400, 'an account has no field a secret could go in');

  // CLI: the same registry from any host that holds the coordinator credential.
  const cli = { read: (path: string) => ok(path, coordinator), write: (path: string, data: unknown) => ok(path, coordinator, data) };
  await registryCommand({ hostId: HOST }, ['model', 'set', 'gpt', '--id', 'gpt-5.2-codex', '--input-cost', '1.25', '--output-cost', '10', '--tier', 'strong', '--reason', 'Codex model'], cli);
  await registryCommand({ hostId: HOST }, ['account', 'set', 'claude-a', '--runtime', 'claude', '--model', 'opus', '--home', claudeHome, '--max-sessions', '2', '--reason', 'First Claude subscription'], cli);
  await registryCommand({ hostId: HOST }, ['account', 'set', 'codex-a', '--runtime', 'codex', '--model', 'gpt', '--home', join(homes, 'codex-a'), '--host', 'build-host-2', '--reason', 'Codex on the second host'], cli);
  await registryCommand({ hostId: HOST }, ['account', 'set', 'aider-a', '--runtime', 'aider', '--model', 'gpt', '--home', join(homes, 'aider-a'), '--reason', 'The later runtime has accounts like any other'], cli);
  await registryCommand({ hostId: HOST }, ['runtime', 'set', 'goose', '--kind', 'goose', '--arg=--yolo', '--home-variable', 'GOOSE_HOME', '--login', 'GOOSE_HOME={home} goose configure', '--reason', 'A runtime added from the CLI'], cli);
  assert.deepEqual((await ok('agent-registry/document', coordinator) as Registry).runtimes.find(runtime => runtime.name === 'goose')!.launch, { kind: 'goose', args: ['--yolo'], environment: {}, homeVariable: 'GOOSE_HOME', modelFlag: null, login: 'GOOSE_HOME={home} goose configure', loginFile: null });
  await assert.rejects(registryCommand({ hostId: HOST }, ['account', 'set', 'orphan', '--reason', 'r'], cli), /new account; name its --runtime and --model/);
  // A set names only what changes: the model moves, the credential reference and the limit stand.
  await registryCommand({ hostId: HOST }, ['model', 'set', 'sonnet', '--id', 'claude-sonnet-5', '--tier', 'fast', '--reason', 'Cheaper model'], cli);
  await registryCommand({ hostId: HOST }, ['account', 'set', 'claude-a', '--model', 'sonnet', '--reason', 'Run the cheaper model'], cli);
  const moved = (await ok('agent-registry/document', coordinator) as Registry).accounts.find(account => account.name === 'claude-a')!;
  assert.deepEqual([moved.model, moved.credential, moved.maxSessions], ['sonnet', { host: HOST, home: claudeHome }, 2]);
  await registryCommand({ hostId: HOST }, ['account', 'set', 'claude-a', '--model', 'opus', '--reason', 'Back to the frontier model'], cli);
  assert.match((await call('agent-registry/models/opus/remove', operator, { reason: 'r' })).body.error, /Model opus is what claude-a runs/);

  // Dashboard: the page posts to exactly these routes (each one served), and only to routes that exist.
  const page = await readFile(new URL('../web/pages/fleet.tsx', import.meta.url), 'utf8');
  const served = apiRoutes.flatMap(module => module.routes).filter(route => route.method !== 'GET').map(route => route.path);
  const posted = [...page.matchAll(/=> [`']agent-registry\/([^`']+)[`']/g)].map(match => `/api/agent-registry/${match[1].replace(/\$\{field\(form, 'collection'\)\}/, 'accounts').replace(/\$\{[^}]+\}/g, 'name')}`);
  assert.ok(posted.length >= 6, 'runtime, model, account, role, quota and remove forms');
  // GY-397: the browser's credential check reads the launch data only; the audit reason is prose that may name a token prefix.
  const formOf = (fields: Record<string, string>) => { const form = new FormData(); for (const [name, value] of Object.entries(fields)) form.append(name, value); return form; };
  assert.equal(pastesCredential(formOf({ tools: 'Read, sk-ant-api03-abcdefghijklmnop', reason: 'Pasting a key by mistake' })), true, 'a secret in launch data is refused');
  assert.equal(pastesCredential(formOf({ home: 'sk-ant-api03-abcdefghijklmnop', reason: 'r' })), true);
  assert.equal(pastesCredential(formOf({ tools: 'Read, Grep', reason: 'Rotated sk-ant-api03-abcdefghijklmnop out of the old home' })), false, 'a secret-shaped audit reason is still accepted');
  assert.equal(pastesCredential(formOf({ tools: 'Read, Grep', reason: 'Plain reason' })), false);
  for (const path of posted) assert.ok(served.some(route => typeof route === 'string' ? route === path : route.test(path)), `${path} is served`);
  assert.ok(visibleViews({ status: { actor: { role: 'admin' } }, features: {} } as any).some(view => view.id === 'agents') && !visibleViews({ status: { actor: { role: 'worker' } }, features: {} } as any).some(view => view.id === 'agents'));
  assert.ok(views.some(view => view.id === 'agents'));
  // What the role form submits, as the signed-in admin's browser sends it.
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-a', 'codex-a', 'aider-a'], concurrency: 3 }, reason: 'Prefer Claude, then Codex, then the newcomer' });
  await ok('agent-registry/roles', operator, { role: { name: 'reviewer', accounts: ['codex-a', 'claude-a'], concurrency: 1 }, reason: 'Review on a different model than the author' });
  await registryCommand({ hostId: HOST }, ['role', 'set', 'reviewer', '--concurrency', '2', '--reason', 'One more reviewer at a time'], cli);
  assert.deepEqual((await ok('agent-registry/document', coordinator) as Registry).roles.find(role => role.name === 'reviewer'), { name: 'reviewer', accounts: ['codex-a', 'claude-a'], concurrency: 2 }, 'the CLI changed the limit and kept the order');
  for (const name of ['producer', 'caretaker']) await ok('agent-registry/roles', operator, { role: { name, accounts: ['claude-a'], concurrency: 1 }, reason: `Configure ${name}` });
  // The master role (GY-898) is a capacity role like any other, but never more than one live session:
  // whatever the mutation asks, the stored concurrency is 1 (two masters break single-coordinator).
  await ok('agent-registry/roles', operator, { role: { name: 'master', accounts: ['claude-a'], concurrency: 4 }, reason: 'Configure the loop-launched master session' });
  assert.equal((await ok('agent-registry/document', coordinator) as Registry).roles.find(role => role.name === 'master')!.concurrency, 1, 'the master role is pinned to one live session');
  assert.equal((await call('agent-registry/roles', operator, { role: { name: 'janitor', accounts: ['claude-a'], concurrency: 1 }, reason: 'r' })).status, 400, 'an unknown role is refused');
  assert.equal((await call('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-a', 'claude-a'], concurrency: 1 }, reason: 'r' })).status, 400);

  // Observed quota state and reset time: marked by an operator here, observed by an executor's probe in the selection test.
  const resetsAt = future(6 * hour);
  await registryCommand({ hostId: HOST }, ['account', 'quota', 'aider-a', 'exhausted', '--resets-at', resetsAt, '--reason', 'Plan exhausted'], cli);
  const view: FleetView = await ok(`agent-registry?host=${HOST}`, auditor);
  assert.equal(view.configured, true);
  assert.deepEqual(view.roles.find(role => role.role === 'worker'), { role: 'worker', accounts: ['claude-a', 'codex-a', 'aider-a'], concurrency: 3, limit: 9, live: 0, next: 'claude-a', blocked: null, policy: { args: [], tools: [], model: null } });
  assert.deepEqual(fleetRoles.filter(name => view.roles.some(role => role.role === name)), [...fleetRoles]);
  const claude = view.accounts.find(account => account.name === 'claude-a')!;
  assert.deepEqual([claude.runtime, claude.model, claude.modelId, claude.cost, claude.capability?.tier, claude.host, claude.home, claude.maxSessions], ['claude', 'opus', 'claude-opus-5', { inputPerMTok: 15, outputPerMTok: 75 }, 'frontier', HOST, claudeHome, 2]);
  assert.deepEqual(claude.roles.map(entry => `${entry.role}:${entry.preference}/${entry.of}`), ['worker:1/3', 'reviewer:2/2', 'producer:1/1', 'caretaker:1/1', 'master:1/1']);
  const aider = view.accounts.find(account => account.name === 'aider-a')!;
  assert.deepEqual([aider.quota, aider.resetsAt, aider.quotaSource, aider.eligible], ['exhausted', resetsAt, 'operator', false]); assert.match(aider.ineligible!, /aider-a quota is exhausted until/);
  assert.equal(view.runtimes.find(runtime => runtime.name === 'aider')!.launch.homeVariable, 'AIDER_HOME');
  assert.deepEqual(view.runtimes.find(runtime => runtime.name === 'muse')!.launch.args, ['--approval-mode', 'never', '--trust-workspace']);

  // It is control-plane state, not a file: a second replica over the same database answers the same, the login secret
  // never reached it, every change is attributable history on the ledger every backup carries, and a retry is safe.
  const replica = await new AgentRegistry(store).document(coordinator);
  assert.deepEqual(replica, await ok('agent-registry/document', operator));
  assert.doesNotMatch(JSON.stringify(replica), /very-secret-oauth-token/);
  const history = await ok('agent-registry/history?limit=500', auditor);
  assert.ok(history.some((entry: any) => entry.kind === 'role.set' && entry.actor === 'operator' && entry.change.reason === 'Prefer Claude, then Codex, then the newcomer'));
  assert.ok(history.some((entry: any) => entry.kind === 'account.set' && entry.actor === 'master'), 'the CLI change is attributed to the coordinator identity it ran under');
  assert.ok(ledgerTables.includes('events'));
  assert.ok(Number((await store.pool.query("SELECT count(*) FROM events WHERE work_id IS NULL AND kind LIKE 'agent-registry.%'")).rows[0].count) >= history.length);
  const key = randomUUID(), body = { model: { name: 'haiku', id: 'claude-haiku-4-5' }, reason: 'Retry-safe' };
  const first = await call('agent-registry/models', operator, body, key), retried = await call('agent-registry/models', operator, body, key);
  assert.equal(first.body.revision, retried.body.revision);
  assert.equal((await call('agent-registry/models', operator, { ...body, reason: 'different' }, key)).status, 409);
});

// ---------------------------------------------------------------------------
// AC-2 — integration:registry-driven-selection
// ---------------------------------------------------------------------------
test('integration:registry-driven-selection — an executor\'s action runs on the first account of its role that is placed on its host, logged in, within quota and under its limits; the choice and its reason are recorded; no runtime or account comes from code or a profile', async () => {
  await reset();
  const homes = await temporaryDirectory('homes', scratch);
  const spent = await login(homes, 'claude-spent', 'claude'), out = await login(homes, 'claude-out', null), fresh = await login(homes, 'claude-fresh', 'claude');
  const probe = network({ 'claude-spent-oauth-token': { five: 20, seven: 100 }, 'claude-fresh-oauth-token': { five: 5, seven: 10 } });
  for (const runtime of proposedRuntimes) await ok('agent-registry/runtimes', operator, { runtime, reason: 'register' });
  await ok('agent-registry/models', operator, { model: { name: 'opus', id: 'claude-opus-5', capability: { tier: 'frontier' } }, reason: 'model' });
  await ok('agent-registry/models', operator, { model: { name: 'muse-default' }, reason: 'model' });
  for (const [name, home, host] of [['claude-spent', spent, HOST], ['claude-out', out, HOST], ['claude-remote', join(homes, 'elsewhere'), 'build-host-2'], ['claude-fresh', fresh, HOST]] as const)
    await ok('agent-registry/accounts', operator, { account: { name, runtime: 'claude', model: 'opus', credential: { host, home }, maxSessions: name === 'claude-fresh' ? 1 : null }, reason: 'account' });
  await ok('agent-registry/accounts', operator, { account: { name: 'claude-off', runtime: 'claude', model: 'opus', credential: { host: HOST, home: fresh }, enabled: false }, reason: 'account' });
  await ok('agent-registry/accounts', operator, { account: { name: 'muse-a', runtime: 'muse', model: 'muse-default', credential: { host: HOST, home: null } }, reason: 'account' });
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-off', 'claude-spent', 'claude-out', 'claude-remote', 'claude-fresh'], concurrency: 2 }, reason: 'role' });
  await ok('agent-registry/roles', operator, { role: { name: 'producer', accounts: ['muse-a'], concurrency: 1 }, reason: 'role' });

  // The profile is a Mainworks identity and nothing else here: it says codex, with Codex-only
  // arguments, and names no account. The registry decides what actually runs.
  const { root, config } = await master([{ name: 'worker-a', principal: 'implementer', kind: 'codex', agentArgs: ['--model', 'gpt-codex-only'] }, { name: 'worker-b', principal: 'implementer-b', kind: 'codex' }, { name: 'worker-c', principal: 'implementer-c', kind: 'claude', agentArgs: ['--permission-mode', 'default'] }]);
  assert.equal(config.environments, undefined); assert.ok(config.workers.every(entry => !entry.accounts));
  const dispatched = await dispatch(root, config, 'worker-a', probe);
  assert.equal(dispatched.account!.environment, 'claude-fresh'); assert.equal(dispatched.account!.kind, 'claude');
  assert.deepEqual(dispatched.account!.skipped.map(entry => entry.environment), ['claude-off', 'claude-spent', 'claude-out', 'claude-remote']);
  const reasons = dispatched.account!.skipped.map(entry => entry.reason);
  assert.match(reasons[0], /claude-off is disabled/); assert.match(reasons[1], /claude-spent quota is exhausted until .*7d window at 100%/); assert.match(reasons[2], /claude-out is not logged in/); assert.match(reasons[3], /claude-remote is placed on build-host-2; this executor is build-host-1/);
  const run = dispatched.run!;
  assert.equal(run.env.CLAUDE_CONFIG_DIR, fresh); assert.equal(run.env.GRAPHYARD_HERDR_AGENT_KIND, 'claude'); assert.equal(run.env.CODEX_HOME, undefined);
  assert.equal(run.runtime, 'claude'); assert.deepEqual(run.args.slice(6, 10), ['--permission-mode', 'bypassPermissions', '--model', 'claude-opus-5'], 'the registry runtime\'s contract and the account\'s model, not the profile\'s runtime');
  assert.ok(!run.args.includes('gpt-codex-only'));

  // The choice and its reason are recorded in the control plane, with what the executor observed.
  const recorded: Registry = await ok('agent-registry/document', coordinator);
  const session = recorded.sessions.at(-1)!;
  assert.deepEqual([session.role, session.account, session.runtime, session.model, session.host, session.work, session.principal, session.selectedBy, session.endedAt], ['worker', 'claude-fresh', 'claude', 'opus', HOST, dispatched.work, 'implementer', 'master', null]);
  assert.match(session.reason, /claude-fresh is the first eligible account for worker \(preference 5 of 5; 1 of 10 concurrent\) — passed over claude-off is disabled; claude-spent quota is exhausted/);
  assert.deepEqual(session.skipped.map(entry => entry.account), ['claude-off', 'claude-spent', 'claude-out', 'claude-remote']);
  const observed = Object.fromEntries(recorded.accounts.map(account => [account.name, account.quota]));
  assert.deepEqual([observed['claude-spent'].state, observed['claude-spent'].source, observed['claude-spent'].observedBy, observed['claude-out'].loggedIn, observed['claude-fresh'].state], ['exhausted', 'probe', 'master', false, 'available']);
  assert.ok(Date.parse(observed['claude-spent'].resetsAt!) > Date.now(), 'the reset time the provider reported');
  assert.equal(observed['claude-remote'].observedAt, null, 'an executor vouches only for the logins on its own host');
  const selectedEvent = (await ok('agent-registry/history', auditor)).find((entry: any) => entry.kind === 'selected');
  assert.equal(selectedEvent.actor, 'master'); assert.equal(selectedEvent.change.session.reason, session.reason);

  // Under its limits: the account's session limit is passed over for the fleet's next usable account, which serves the launch (GY-3092); the role's concurrency limit is then refused, with its reason and recorded.
  const failed = await dispatch(root, config, 'worker-b', probe);
  assert.equal(failed.account!.environment, 'muse-a');
  await ok('agent-registry/accounts', operator, { account: { name: 'claude-fresh', runtime: 'claude', model: 'opus', credential: { host: HOST, home: fresh }, maxSessions: 5 }, reason: 'Raise the limit' });
  // GY-3285: the worker role runs its accounts times its concurrency, so one account at concurrency 2 is full with the two live sessions.
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-fresh'], concurrency: 2 }, reason: 'two workers at once' });
  await assert.rejects(dispatch(root, config, 'worker-b', probe), /role worker is at its concurrency limit \(2 of 2 live/);
  await assert.rejects(selectAccount(config, 'worker', config.workers[0], { ...probe, work: 'GY-777' }), /role worker is at its concurrency limit \(2 of 2 live: claude-fresh on GY-\d+, muse-a on GY-\d+\)/);
  const refused: FleetView = await ok(`agent-registry?host=${HOST}`, auditor);
  assert.match(refused.refusals.at(-1)!.reason, /concurrency limit/); assert.equal(refused.refusals.at(-1)!.work, 'GY-777');
  assert.equal(refused.roles.find(role => role.role === 'worker')!.live, 2); assert.match(refused.roles.find(role => role.role === 'worker')!.blocked!, /concurrency limit/);
  const before = (await ok('agent-registry/history?limit=500', auditor)).length;
  await assert.rejects(selectAccount(config, 'worker', config.workers[0], { ...probe, work: 'GY-777' }), /concurrency limit/);
  assert.equal((await ok('agent-registry/history?limit=500', auditor)).length, before, 'a loop that keeps asking records the same refusal once');

  // A launch that fails gives its session back at once, so its account and the role's slot are free again.
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-fresh'], concurrency: 3 }, reason: 'room for one more' });
  await assert.rejects(dispatch(root, config, 'worker-a', probe, 'the runtime could not be started'), /worker exited at once/);
  const released = (await ok('agent-registry/document', coordinator) as Registry).sessions.at(-1)!;
  assert.ok(released.endedAt); assert.match(released.endReason!, /worker launch for GY-\d+ failed: the claude worker exited at once/);
  // So does a launch refused for its effective arguments after the account was chosen: a role
  // policy restoring the approval prompt ends the session it reserved, not five minutes later
  // (GY-184). A registry role launches with its own policy, never the profile's arguments (GY-170).
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-fresh'], concurrency: 3, policy: { args: ['--permission-mode', 'default'], tools: [], model: null } }, reason: 'a policy that would bring the prompt back' });
  await assert.rejects(dispatch(root, config, 'worker-c', probe), /refuses to launch the claude runtime with --permission-mode default/);
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-fresh'], concurrency: 3 }, reason: 'the approval prompt stays off' });
  const refusedLaunch = (await ok('agent-registry/document', coordinator) as Registry).sessions.at(-1)!;
  assert.equal(refusedLaunch.principal, 'implementer-c'); assert.ok(refusedLaunch.endedAt, 'the refused launch gives its session back');
  assert.match(refusedLaunch.endReason!, /worker launch for GY-\d+ failed: Mainworks refuses to launch the claude runtime/);

  // A role missing from the registry cannot fall back to local profiles.
  await assert.rejects(selectAccount(config, 'reviewer', { name: 'review-a' }, probe), /must be configured in the control-plane registry/);

  // A launch that fails *after* the choice gives its session back on every path, not only the
  // worker's: the review launch registration fails here, and its account and the role's one slot are
  // free again at once rather than at the two-hour session cap.
  await ok('agent-registry/roles', operator, { role: { name: 'reviewer', accounts: ['claude-fresh'], concurrency: 1, policy: { args: ['--setting-sources', 'user'] } }, reason: 'one reviewer at a time' });
  await saveReviewerProfile(root, { name: 'reviewer-a', agentName: 'review-a', kind: 'claude' });
  const head = 'a'.repeat(40), reviewed = reviewWork('GY-960', head);
  await assert.rejects(launchReview(root, reviewed, 'reviewer-a', [], new Date().toISOString(),
    { run: herdr([]), probe, registerLaunch: async () => { throw new Error('the review launch could not be registered'); } }), /could not be registered/);
  const givenBack = (await ok('agent-registry/document', coordinator) as Registry).sessions.at(-1)!;
  assert.equal(givenBack.role, 'reviewer'); assert.ok(givenBack.endedAt, 'the session the failed launch chose is ended');
  assert.match(givenBack.endReason!, /reviewer launch for GY-960 failed: the review launch could not be registered/);

  // So the next attempt of the same request is selected, at a concurrency of 1, rather than being
  // refused by the session of its own first attempt.
  const relaunch = await launchReview(root, reviewed, 'reviewer-a', [], new Date().toISOString(), { run: herdr([]), probe, registerLaunch: registerReviewerSession });
  assert.equal(relaunch.account!.environment, 'claude-fresh');

  // A new head cannot steal an active reservation. Reconciliation ends the old session first.
  await assert.rejects(launchReview(root, reviewWork('GY-960', 'd'.repeat(40)), 'reviewer-a', [], new Date().toISOString(), { run: herdr([]), probe, registerLaunch: registerReviewerSession }), /concurrency limit/);
  const previousReview = (await ok('agent-registry/document', coordinator) as Registry).sessions.find(entry => entry.role === 'reviewer' && !entry.endedAt)!;
  await ok(`agent-registry/sessions/${previousReview.id}/end`, coordinator, { reason: 'the previous review ended' });
  const next = await launchReview(root, reviewWork('GY-960', 'd'.repeat(40)), 'reviewer-a', [], new Date().toISOString(), { run: herdr([]), probe, registerLaunch: registerReviewerSession });
  assert.equal(next.account!.environment, 'claude-fresh');

  // Proof groups run independently, but a racing request cannot replace either group's slot.
  await ok('agent-registry/roles', operator, { role: { name: 'producer', accounts: ['claude-fresh'], concurrency: 2 }, reason: 'two proof groups at a time' });
  const select = (group: string) => ok('agent-registry/select', coordinator, { role: 'producer', host: HOST, work: 'GY-961', group, observations: [] });
  const integration = await select('integration');
  assert.equal(integration.selected, true); assert.equal((await select('manual')).selected, true);
  assert.equal((await select('integration')).selected, false);
  await ok(`agent-registry/sessions/${integration.session.id}/end`, coordinator, { reason: 'the integration run ended' });
  assert.equal((await select('integration')).selected, true);
  const producers = (await ok('agent-registry/document', coordinator) as Registry).sessions.filter(entry => entry.role === 'producer' && entry.work === 'GY-961');
  assert.deepEqual(producers.filter(entry => !entry.endedAt).map(entry => entry.group), ['manual', 'integration']);

  // The one end the control plane cannot infer — a launcher killed mid-flight, a host that went
  // away — is an operator's own command rather than a wait for the session's outer cap.
  const stranded = producers.find(entry => !entry.endedAt)!;
  await registryCommand({ hostId: HOST }, ['session', 'end', stranded.id, '--reason', 'its executor host went away'],
    { read: path => ok(path, coordinator), write: (path, data) => ok(path, coordinator, data) });
  const ended = (await ok('agent-registry/document', coordinator) as Registry).sessions.find(entry => entry.id === stranded.id)!;
  assert.equal(ended.endReason, 'its executor host went away'); assert.ok(ended.endedAt);

  // An outage never hands a registry-decided role back to a file: nothing launches until the control plane answers.
  const down = { ...probe, fetch: (async (target: string, init: any) => String(target).includes('/api/agent-registry') ? new Response('bad gateway', { status: 502 }) : probe.fetch!(target, init)) as unknown as typeof fetch };
  await assert.rejects(selectAccount({ ...config, url: `${url}/` }, 'worker', config.workers[0], down), /agent registry .* answered 502/);
});

// ---------------------------------------------------------------------------
// AC-3 — integration:registry-live-capacity
// ---------------------------------------------------------------------------
test('integration:registry-live-capacity — capacity is a registry change with no restart and no file edit: an account added mid-run takes the next action, an exhausted one is skipped, and a removed runtime\'s roles fall back in order', async () => {
  await reset();
  const homes = await temporaryDirectory('homes', scratch);
  const homeA = await login(homes, 'claude-a', 'claude'), homeB = await login(homes, 'claude-b', 'claude'), codexHome = await login(homes, 'codex-a', 'codex');
  const probe = network({ 'claude-a-oauth-token': { five: 1, seven: 1 }, 'claude-b-oauth-token': { five: 1, seven: 1 } });
  await ok('agent-registry/apply', operator, { runtimes: [runtimeNamed('claude')], models: [{ name: 'opus', id: 'claude-opus-5' }], accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: HOST, home: homeA } }],
    roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 50 }, { name: 'reviewer', accounts: ['claude-a'], concurrency: 50 }], reason: 'The fleet at the start of the run' });

  // One run: the executor's configuration is loaded once and never again, and its file is never written.
  const { root, config } = await master([{ name: 'worker-a', principal: 'implementer', kind: 'claude' }]);
  const file = join(root, '.graphyard/master.json'), bytes = await readFile(file, 'utf8');
  const next = async () => { const result = await dispatch(root, config, 'worker-a', probe); return { account: result.account!.environment, kind: result.account!.kind, skipped: result.account!.skipped, tab: result.run!.env }; };
  assert.equal((await next()).account, 'claude-a');

  // Add an account mid-run, ahead of the one in use: the very next action runs on it.
  await ok('agent-registry/accounts', operator, { account: { name: 'claude-b', runtime: 'claude', model: 'opus', credential: { host: HOST, home: homeB } }, reason: 'A second subscription, mid-run' });
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-b', 'claude-a'], concurrency: 50 }, reason: 'Prefer the new account' });
  const added = await next();
  assert.equal(added.account, 'claude-b'); assert.equal(added.tab.CLAUDE_CONFIG_DIR, homeB);

  const smoke = probe.smoke!;
  probe.smoke = async account => account.name === 'claude-b' ? { ok: false, error: `Usage limit reached: The provider cut this plan off; resets at ${future(3 * hour)}` } : smoke(account);
  // Mark it exhausted: the next action skips it, says why, and runs on the next account in order.
  await ok('agent-registry/accounts/claude-b/quota', coordinator, { quota: { state: 'exhausted', resetsAt: future(3 * hour) }, reason: 'The provider cut this plan off' });
  const skipped = await next();
  assert.equal(skipped.account, 'claude-a'); assert.deepEqual(skipped.skipped.map(entry => entry.environment), ['claude-b']);
  assert.match(skipped.skipped[0].reason, /claude-b quota is exhausted until .*The provider cut this plan off/);
  // The mark stands against the executor's own probe, which reads a healthy window for that login: it is there for what a probe cannot see.
  const held = ((await ok('agent-registry/document', coordinator)) as Registry).accounts.find(account => account.name === 'claude-b')!.quota;
  assert.deepEqual([held.state, held.source, held.observedBy, held.loggedIn], ['exhausted', 'probe', 'master', true]);
  assert.equal((await next()).account, 'claude-a');

  // A whole runtime joins mid-run at the head of two roles, serves the next action, and is then removed entirely.
  await ok('agent-registry/apply', operator, { runtimes: [runtimeNamed('codex')], models: [{ name: 'gpt', id: 'gpt-5.2-codex' }], accounts: [{ name: 'codex-a', runtime: 'codex', model: 'gpt', credential: { host: HOST, home: codexHome } }],
    roles: [{ name: 'worker', accounts: ['codex-a', 'claude-b', 'claude-a'], concurrency: 50 }, { name: 'reviewer', accounts: ['codex-a', 'claude-a'], concurrency: 50 }], reason: 'Codex joins the fleet' });
  const codex = await next();
  assert.deepEqual([codex.account, codex.kind, codex.tab.CODEX_HOME], ['codex-a', 'codex', codexHome]);
  assert.equal((await selectAccount(config, 'reviewer', { name: 'review-a' }, { ...probe, work: 'GY-960' })).account!.name, 'codex-a');
  const removal = await ok('agent-registry/runtimes/codex/remove', operator, { reason: 'The Codex plan was cancelled' });
  assert.deepEqual(removal.removed, { accounts: ['codex-a'], roles: { worker: ['codex-a'], reviewer: ['codex-a'] } });
  const after: FleetView = await ok(`agent-registry?host=${HOST}`, auditor);
  assert.deepEqual([after.runtimes.map(runtime => runtime.name), after.roles.find(role => role.role === 'worker')!.accounts, after.roles.find(role => role.role === 'reviewer')!.accounts], [['claude'], ['claude-b', 'claude-a'], ['claude-a']]);
  assert.ok(after.sessions.filter(entry => entry.account === 'codex-a').every(entry => entry.endedAt), 'sessions of a removed account stop counting');
  const fallback = await next();
  assert.deepEqual([fallback.account, fallback.kind, fallback.skipped.map(entry => entry.environment)], ['claude-a', 'claude', ['claude-b']], 'worker falls back in its own order: the exhausted account is passed over, the next one serves');
  assert.equal((await selectAccount(config, 'reviewer', { name: 'review-a' }, { ...probe, work: 'GY-961' })).account!.name, 'claude-a', 'reviewer falls back too');
  probe.smoke = smoke;
  await ok('agent-registry/accounts/claude-b/quota', coordinator, { quota: { state: 'exhausted' }, reason: 'Check the renewed plan' });
  assert.equal((await next()).account, 'claude-b', 'and order is restored the moment the quota is');

  assert.equal(await readFile(file, 'utf8'), bytes, 'not one byte of the executor\'s file changed during the run');
  assert.doesNotMatch(bytes, /claude-a|claude-b|codex-a/, 'and it never named an account');
});

test('e2e:single-account-exhaustion-keeps-pipeline-running — worker, reviewer, producer and master all on one exhausted account run on the second usable account with no registry change, and the first account leads again once its hold ends; a second role account\'s window resetting within the hour with quota unused is spent first', async () => {
  await reset();
  const homes = await temporaryDirectory('homes', scratch);
  const homeA = await login(homes, 'claude-one', 'claude'), homeB = await login(homes, 'claude-two', 'claude');
  await ok('agent-registry/apply', operator, { runtimes: [runtimeNamed('claude')], models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: [{ name: 'claude-one', runtime: 'claude', model: 'opus', credential: { host: HOST, home: homeA } }, { name: 'claude-two', runtime: 'claude', model: 'opus', credential: { host: HOST, home: homeB } }],
    roles: fleetRoles.map(name => ({ name, accounts: ['claude-one'], concurrency: 5 })), reason: 'Every role on one account; a second account in no role' });
  const { root, config } = await master([{ name: 'worker-a', principal: 'implementer', kind: 'claude' }]);
  const before: Registry = await ok('agent-registry/document', operator);
  const spent = network({ 'claude-one-oauth-token': { five: 10, seven: 100 }, 'claude-two-oauth-token': { five: 1, seven: 1 } });

  // The worker launch runs on the second account; with what it observed folded in, the loop's gate reads every role launchable through the fleet.
  const worker = await dispatch(root, config, 'worker-a', spent);
  assert.equal(worker.account!.environment, 'claude-two'); assert.equal(worker.run!.env.CLAUDE_CONFIG_DIR, homeB);
  for (const role of fleetRoles) {
    const health = (await fleetRoleHealth(config, role, spent))!;
    assert.deepEqual([health.available, health.failover], [true, 'claude-two'], `${role}: the role is launchable through the fleet`);
  }
  for (const [role, work] of [['reviewer', 'GY-3201'], ['producer', 'GY-3202'], ['master', undefined], ['caretaker', undefined]] as const) {
    const chosen = await selectAccount(config, role, { name: `${role}-a` }, { ...spent, work });
    assert.equal(chosen.account!.name, 'claude-two', `${role} fails over`);
    assert.ok(chosen.account && 'fleet' in chosen.account);
    assert.match(chosen.account.fleet.reason, /failing over: none of the role's own 1 accounts can serve it;.*claude-one quota is exhausted/);
  }
  const history = (await ok('agent-registry/history', auditor)).filter((entry: any) => entry.kind === 'failover' && entry.change.failover.account === 'claude-two');
  assert.deepEqual(history.map((entry: any) => [entry.change.failover.role, entry.change.failover.account]).sort(), fleetRoles.map(role => [role, 'claude-two']).sort());
  for (const entry of history) assert.match(entry.change.failover.reason, /claude-one quota is exhausted/);

  // No registry change was made for any of it: the roles still name only the first account.
  const after: Registry = await ok('agent-registry/document', operator);
  assert.deepEqual(after.roles, before.roles); assert.deepEqual(after.accounts.map(account => [account.name, account.enabled]), before.accounts.map(account => [account.name, account.enabled]));

  // The hold ends (the provider's window resets): the very next launch of each role prefers the first account again.
  const renewed = network({ 'claude-one-oauth-token': { five: 1, seven: 1 }, 'claude-two-oauth-token': { five: 1, seven: 1 } });
  renewed.now = () => Date.now() + 49 * hour;
  assert.equal((await dispatch(root, config, 'worker-a', renewed)).account!.environment, 'claude-one');
  for (const [role, work] of [['reviewer', 'GY-3203'], ['producer', 'GY-3204']] as const)
    assert.equal((await selectAccount(config, role, { name: `${role}-a` }, { ...renewed, work })).account!.name, 'claude-one', `${role} returns to its own account`);

  // With both accounts serving worker, the second one's 5-hour window resetting in 30 minutes at 40% used is spent first, the reason naming its reset (GY-3197).
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-one', 'claude-two'], concurrency: 5 }, reason: 'Both accounts serve worker' });
  const expiring = network({ 'claude-one-oauth-token': { five: 1, seven: 1 }, 'claude-two-oauth-token': { five: 40, seven: 10, fiveResetsIn: 30 * 60_000 } });
  const soon = await selectAccount(config, 'worker', { name: 'worker-a' }, { ...expiring, work: 'GY-3205' });
  assert.equal(soon.account!.name, 'claude-two');
  assert.ok(soon.account && 'fleet' in soon.account);
  assert.match(soon.account.fleet.reason, /preference 2 of 2.*chosen first: its 5h window resets at \S+ with 60% unused/);
});

// ---------------------------------------------------------------------------
// AC-4 — unit:registry-visibility
// ---------------------------------------------------------------------------
test('unit:registry-visibility — the fleet view and the dashboard show each account\'s runtime, model, role eligibility, live sessions, quota and reset time, and the reason any account is ineligible', () => {
  const at = '2026-09-20T12:00:00.000Z', now = Date.parse(at), context = { actor: 'operator', at }, resetsAt = '2026-09-20T17:00:00.000Z';
  let registry = emptyRegistry();
  const change = (kind: Parameters<typeof applyRegistryMutation>[1], input: unknown) => { registry = applyRegistryMutation(registry, kind, input, context).registry; };
  change('apply', { runtimes: [runtimeNamed('claude'), runtimeNamed('codex')], models: [{ name: 'opus', id: 'claude-opus-5', cost: { inputPerMTok: 15, outputPerMTok: 75 }, capability: { tier: 'frontier', contextTokens: 1_000_000 } }, { name: 'gpt', id: 'gpt-5.2-codex' }],
    accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: HOST, home: '/agents/claude-a' }, maxSessions: 1 }, { name: 'claude-b', runtime: 'claude', model: 'opus', credential: { host: HOST, home: '/agents/claude-b' } },
      { name: 'codex-a', runtime: 'codex', model: 'gpt', credential: { host: 'build-host-2', home: '/agents/codex-a' } }, { name: 'codex-out', runtime: 'codex', model: 'gpt', credential: { host: HOST, home: '/agents/codex-out' } }, { name: 'idle', runtime: 'codex', model: 'gpt', credential: { host: HOST, home: '/agents/idle' }, enabled: false }],
    roles: [{ name: 'worker', accounts: ['claude-a', 'claude-b', 'codex-a'], concurrency: 4 }, { name: 'reviewer', accounts: ['codex-out', 'claude-b'], concurrency: 1 }, { name: 'producer', accounts: ['claude-b'], concurrency: 0 }], reason: 'fixture' });
  change('account.quota', { name: 'claude-b', quota: { state: 'exhausted', loggedIn: true, resetsAt, usage: [{ window: '7d', percent: 100, resetsAt }] }, reason: 'weekly window spent' });
  foldObservation(registry.accounts.find(account => account.name === 'codex-out')!, { loggedIn: false, state: 'unknown', usage: [], resetsAt: null, reason: null }, { actor: 'master', at });
  const session = (overrides: Partial<FleetSession>): FleetSession => ({ id: randomUUID(), role: 'worker', account: 'claude-a', runtime: 'claude', model: 'opus', host: HOST, work: 'GY-5', principal: 'implementer', selectedAt: at, selectedBy: 'master', reason: 'claude-a is the first eligible account for worker', skipped: [], endedAt: null, endReason: null, ...overrides });
  registry.sessions.push(session({}));

  const view = fleetView(registry, now, HOST), byName = Object.fromEntries(view.accounts.map(account => [account.name, account]));
  assert.deepEqual(Object.fromEntries(view.accounts.map(account => [account.name, account.ineligible])), {
    'claude-a': 'claude-a is at its session limit (1 of 1 live)', 'claude-b': `claude-b quota is exhausted until ${resetsAt} (weekly window spent)`, 'codex-a': 'codex-a is placed on build-host-2; this executor is build-host-1', 'codex-out': 'codex-out is not logged in', idle: 'idle is disabled' });
  assert.deepEqual([byName['claude-a'].runtime, byName['claude-a'].model, byName['claude-a'].modelId, byName['claude-a'].capability!.tier, byName['claude-a'].cost], ['claude', 'opus', 'claude-opus-5', 'frontier', { inputPerMTok: 15, outputPerMTok: 75 }]);
  assert.deepEqual(byName['claude-b'].roles, [{ role: 'worker', preference: 2, of: 3 }, { role: 'reviewer', preference: 2, of: 2 }, { role: 'producer', preference: 1, of: 1 }]);
  assert.deepEqual(byName['claude-a'].liveSessions.map(entry => [entry.role, entry.work, entry.since]), [['worker', 'GY-5', at]]);
  assert.deepEqual([byName['claude-b'].quota, byName['claude-b'].resetsAt, byName['claude-b'].usage[0].percent, byName['claude-b'].loggedIn], ['exhausted', resetsAt, 100, true]);
  assert.match(view.roles.find(role => role.role === 'worker')!.blocked!, /no eligible account for worker: claude-a is at its session limit.*claude-b quota is exhausted.*codex-a is placed on build-host-2/);
  assert.match(view.roles.find(role => role.role === 'producer')!.blocked!, /role producer is paused \(concurrency 0\)/);
  assert.ok(view.attention.some(line => /idle serves no role/.test(line)) && view.attention.some(line => /role master is not configured/.test(line)));
  // Past its reset an exhausted account is spendable again without anyone touching it, and a freed session frees its account.
  assert.equal(fleetView(registry, Date.parse(resetsAt) + 1, HOST).accounts.find(account => account.name === 'claude-b')!.eligible, true);
  assert.equal(chooseSession(registry, { role: 'worker', host: 'build-host-2' }, now).account?.name, 'codex-a', 'placement is judged for the executor asking');

  // Sessions end on their own: the control plane already knows what each was launched for.
  const later = now + launchGraceMs + 1, leased = (owner: string, expiresAt: string) => ({ key: 'GY-5', stage: 'build', lease: { owner, epoch: 1, expiresAt }, autoDispatch: null }) as any;
  assert.equal(sessionEnded(session({}), undefined, now + 1000), null, 'live through the launch grace, before the claim exists');
  assert.equal(sessionEnded(session({}), leased('implementer', new Date(later + hour).toISOString()), later), null);
  assert.match(sessionEnded(session({}), leased('implementer', at), later)!, /GY-5 holds no live lease/);
  assert.match(sessionEnded(session({}), leased('someone-else', new Date(later + hour).toISOString()), later)!, /leased to someone-else/);
  assert.match(sessionEnded(session({ role: 'reviewer' }), { key: 'GY-5', stage: 'review', lease: null, autoDispatch: { review: null, producers: [], history: [] } } as any, later)!, /no standing review request/);
  assert.equal(sessionEnded(session({ role: 'reviewer' }), { key: 'GY-5', stage: 'review', lease: null, autoDispatch: { review: { state: 'requested' }, producers: [], history: [] } } as any, later), null);
  assert.equal(sessionEnded(session({ role: 'master', work: null }), undefined, now + 12 * hour), null, 'the master session holds its slot until the loop ends it');
  assert.match(sessionEnded(session({ role: 'master', work: null }), undefined, now + 49 * hour)!, /older than any session runs/);
  const settled = structuredClone(registry); settled.sessions.push(session({ id: 'newer', selectedAt: new Date(now + 1000).toISOString() }));
  assert.deepEqual(settleSessions(settled, [], new Date(now + 2000).toISOString()).map(entry => entry.endReason), ['superseded by the claude-a session launched for GY-5']);

  // Dashboard: the page renders the same view; roles and runtimes sit in its Advanced fold (GY-3560).
  const page = renderToStaticMarkup(createElement(FleetOverview, { fleet: view })) + renderToStaticMarkup(createElement(FleetReference, { fleet: view }));
  for (const shown of ['claude-b · claude · opus (claude-opus-5) · ineligible', `Ineligible: claude-b quota is exhausted until ${resetsAt} (weekly window spent)`, 'worker (2 of 3), reviewer (2 of 2), producer (1 of 1)', 'Quota: exhausted — 7d 100%', 'worker on GY-5 since', '(limit 1)', 'Ineligible: codex-out is not logged in', 'Login: logged out', 'Ineligible: codex-a is placed on build-host-2', '$15 in / $75 out per MTok', 'Capability: frontier',
    'worker · 1 of 12 running · next: none', 'claude-a → claude-b → codex-a', 'role producer is paused (concurrency 0)', 'Credential by reference: /agents/claude-a on build-host-1', 'CLAUDE_CONFIG_DIR'])
    assert.ok(page.includes(shown.replaceAll('\'', '&#x27;')), shown);
  assert.ok(page.includes(new Date(resetsAt).toLocaleString()), 'the reset time');
});

// ---------------------------------------------------------------------------
// AC-5 — setup discovers the host and proposes a registry (the onboarding review is manual:registry-onboarding-review)
// ---------------------------------------------------------------------------
test('integration:registry-setup-proposal — setup discovers the logged-in CLIs and their accounts, proposes a registry, and a new installation reaches a working fleet with no hand-written profile; the onboarding guide adds a runtime, an account and a role in that order', async t => {
  await reset();
  const directory = await temporaryDirectory('environments', scratch), home = await temporaryDirectory('home', scratch);
  // opencode keeps its login under XDG_DATA_HOME, which a host may set outside `home`; pin it to
  // the isolated home so discovery sees only the logins this test created.
  patchEnv({ XDG_DATA_HOME: join(home, '.local/share') }, t);
  const isolated = await login(directory, 'claude-b', 'claude'); await login(directory, 'claude-c', null); const codexHome = await login(directory, 'codex-a', 'codex');
  await login(home, '.claude', 'claude');
  const logins = await discoverHostLogins({ directory, home, executables: name => name === 'muse' });
  assert.deepEqual(logins.map(entry => [entry.name, entry.runtime, entry.loggedIn, entry.source]), [['claude-b', 'claude', true, 'environment'], ['claude-c', 'claude', false, 'environment'], ['codex-a', 'codex', true, 'environment'], ['claude', 'claude', true, 'default-home'], ['muse', 'muse', null, 'executable']]);
  assert.match(logins[1].login!, /CLAUDE_CONFIG_DIR=.*claude-c.* claude, then \/login/);

  const cli = { read: (path: string) => ok(path, coordinator), write: (path: string, data: unknown) => ok(path, coordinator, data) };
  const preview = await registryCommand({ hostId: HOST }, ['propose', '--directory', directory], cli, { home, executables: name => name === 'muse' }) as any;
  assert.equal(preview.applied, false); assert.match(preview.next, /--apply/);
  assert.deepEqual(preview.proposal.runtimes.map((runtime: any) => runtime.name), ['claude', 'codex', 'muse']);
  assert.deepEqual(preview.proposal.accounts.map((account: any) => [account.name, account.runtime, account.model, account.credential.home]), [['claude-b', 'claude', 'claude-default', isolated], ['codex-a', 'codex', 'codex-default', codexHome], ['claude', 'claude', 'claude-default', join(home, '.claude')], ['muse', 'muse', 'muse-default', null]]);
  // The master role is proposed beside the others (GY-2939), so the loop's master session launches on a fresh install — carrying only the runtimes it can run (GY-3093).
  assert.deepEqual(preview.proposal.roles.map((role: any) => role.name), fleetRoles); assert.ok(preview.proposal.roles.every((role: any) => role.concurrency >= 1));
  assert.equal(preview.proposal.roles.find((role: any) => role.name === 'master').accounts.join(), 'claude-b,codex-a,claude');
  assert.ok(preview.proposal.roles.filter((role: any) => role.name !== 'master').every((role: any) => role.accounts.join() === 'claude-b,codex-a,claude,muse'));
  assert.equal((await ok('agent-registry', auditor) as FleetView).configured, false, 'a proposal stores nothing');

  const applied = await registryCommand({ hostId: HOST }, ['propose', '--directory', directory, '--apply'], cli, { home, executables: name => name === 'muse' }) as any;
  assert.equal(applied.applied, true); assert.equal(applied.registry.configured, true);
  // A working fleet, with no profile account written by hand: the first dispatch runs on a discovered login.
  const { root, config } = await master([{ name: 'worker-a', principal: 'implementer', kind: 'codex' }]);
  const first = await dispatch(root, config, 'worker-a', network({ 'claude-b-oauth-token': { five: 1, seven: 1 } }));
  assert.equal(first.account!.environment, 'claude-b'); assert.equal(first.run!.env.CLAUDE_CONFIG_DIR, isolated);
  // Running it again proposes only what is new, and never reorders what an operator arranged.
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['codex-a', 'claude-b'], concurrency: 7 }, reason: 'An operator\'s own order' });
  await writeFile(join(directory, 'claude-c', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'claude-c-token', refreshToken: 'r', expiresAt: Date.now() + hour } }));
  const again = proposeFleet(await discoverHostLogins({ directory, home, executables: () => false }), HOST, await ok('agent-registry/document', coordinator));
  assert.deepEqual([again.runtimes, again.accounts.map(account => account.name)], [[], ['claude-c']]);
  assert.deepEqual(again.roles.find(role => role.name === 'worker'), { name: 'worker', accounts: ['codex-a', 'claude-b', 'claude-c'], concurrency: 7 });
});

// ---------------------------------------------------------------------------
// GY-974 — a role's concurrency is counted from settled registry sessions
// ---------------------------------------------------------------------------
/**
 * A stored registry holding the worker role's full concurrency: two worker sessions, past their
 * launch grace, each launched for a work item leased to its principal. `lapse` expires those leases,
 * as when their workers die without anyone ending the sessions.
 */
async function fullWorkerRole() {
  await reset();
  const homes = await temporaryDirectory('homes', scratch);
  const home = await login(homes, 'claude-w', 'claude');
  await ok('agent-registry/runtimes', operator, { runtime: runtimeNamed('claude'), reason: 'register' });
  await ok('agent-registry/models', operator, { model: { name: 'opus', id: 'claude-opus-5', capability: { tier: 'frontier' } }, reason: 'model' });
  await ok('agent-registry/accounts', operator, { account: { name: 'claude-w', runtime: 'claude', model: 'opus', credential: { host: HOST, home } }, reason: 'account' });
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-w'], concurrency: 2 }, reason: 'role' });
  const keys = [`GY-${++items + 900}`, `GY-${++items + 900}`];
  for (const key of keys)
    await store.pool.query('INSERT INTO work_items(id,document) VALUES($1,$2)', [randomUUID(), JSON.stringify({ ...readyWork(key), stage: 'build', epoch: 1, lease: { owner: 'implementer', epoch: 1, expiresAt: future() } })]);
  for (const key of keys) assert.equal((await ok('agent-registry/select', coordinator, { role: 'worker', host: HOST, work: key, principal: 'implementer', observations: [] })).selected, true);
  // Past their launch grace, so only the leases keep them live.
  const stored = await readRegistry(store.pool), launched = new Date(Date.now() - launchGraceMs - 60_000).toISOString();
  for (const session of stored.sessions.filter(entry => !entry.endedAt && keys.includes(entry.work!))) session.selectedAt = launched;
  await store.pool.query('UPDATE agent_registry SET document = $1', [JSON.stringify(stored)]);
  const { root, config } = await master([{ name: 'worker-a', principal: 'implementer', kind: 'claude' }]);
  const probe = network({ 'claude-w-oauth-token': { five: 1, seven: 1 } });
  const lapse = async () => { for (const key of keys) await store.pool.query(`UPDATE work_items SET document = jsonb_set(document, '{lease,expiresAt}', to_jsonb($2::text)) WHERE document->>'key' = $1`, [key, new Date(Date.now() - 60_000).toISOString()]); };
  const cleanup = () => store.pool.query("DELETE FROM work_items WHERE document->>'key' = ANY($1::text[])", [keys]);
  return { keys, root, config, probe, lapse, cleanup };
}

test('unit:role-health-counts-settled-sessions — with a role\'s full concurrency of live worker sessions whose work items hold no live lease, fleetRoleHealth reports the role available (running 0) and the next dispatch selects an account; with live leases the role is still full', async () => {
  const fleet = await fullWorkerRole();
  try {
    const full = (await fleetRoleHealth(fleet.config, 'worker', fleet.probe))!;
    assert.deepEqual([full.available, full.running], [false, 2], 'two leased workers fill the role');
    assert.match(full.reason!, /role worker is at its concurrency limit \(2 of 2 live\)/);
    await fleet.lapse();
    const health = (await fleetRoleHealth(fleet.config, 'worker', fleet.probe))!;
    assert.deepEqual([health.available, health.running, health.reason], [true, 0, null], 'sessions whose leases lapsed hold no slot, with no launch in between');
    const dispatched = await dispatch(fleet.root, fleet.config, 'worker-a', fleet.probe);
    assert.equal(dispatched.account!.environment, 'claude-w');
    assert.match((await ok('agent-registry/document', coordinator) as Registry).sessions.at(-1)!.reason, /claude-w is the first eligible account for worker .*1 of 2 concurrent/);
  } finally { await fleet.cleanup(); }
});

test('unit:settled-sessions-end-without-a-launch — the loop\'s registry read shows every session settleSessions ends as ended, without writing (GY-4005), and the next registry write records each end with its reason', async () => {
  const fleet = await fullWorkerRole();
  try {
    const before = (await ok('agent-registry/history?limit=500', auditor)).length;
    await fleetRoleHealth(fleet.config, 'worker', fleet.probe);
    await fleet.lapse();
    // The read the loop makes each cycle, and nothing else: no select, no end, no dispatch.
    await fleetRoleHealth(fleet.config, 'worker', fleet.probe);
    assert.equal((await ok('agent-registry/history?limit=500', auditor)).length, before, 'a read never writes');
    const read = await ok('agent-registry/document', coordinator) as Registry;
    for (const key of fleet.keys) assert.equal(read.sessions.find(entry => entry.work === key)!.endReason, `${key} holds no live lease`, 'the read shows the session ended');
    // The next write records each end, with its reason, in the change it appends.
    await ok('agent-registry/select', coordinator, { role: 'worker', host: HOST, work: `GY-${++items + 900}`, principal: 'implementer', observations: [] });
    const history = await ok('agent-registry/history?limit=500', auditor);
    assert.deepEqual(history.slice(0, history.length - before).map((entry: any) => entry.kind), ['selected']);
    assert.deepEqual(history[0].change.ended.map((entry: any) => [entry.role, entry.account, entry.work, entry.reason]).sort(),
      fleet.keys.map(key => ['worker', 'claude-w', key, `${key} holds no live lease`]));
    const stored = await readRegistry(store.pool);
    for (const key of fleet.keys) {
      const session = stored.sessions.find(entry => entry.work === key)!;
      assert.ok(session.endedAt); assert.equal(session.endReason, `${key} holds no live lease`);
    }
    const row = (await store.pool.query("SELECT payload FROM events WHERE kind = 'agent-registry.selected' ORDER BY seq DESC LIMIT 1")).rows[0].payload;
    assert.equal('registry' in row, false, 'the event carries the change, not the whole document');
    assert.deepEqual([row.revision, row.fields.includes('sessions')], [stored.revision, true], 'and the revision and the fields it changed');
    // The next write records no end again.
    await fleetRoleHealth(fleet.config, 'worker', fleet.probe);
    await ok('agent-registry/select', coordinator, { role: 'worker', host: HOST, work: `GY-${++items + 900}`, principal: 'implementer', observations: [] });
    const later = await ok('agent-registry/history?limit=500', auditor);
    assert.equal(later.slice(0, later.length - history.length).flatMap((entry: any) => entry.change.ended ?? []).filter((entry: any) => fleet.keys.includes(entry.work)).length, 0, 'an ended session is recorded once');
  } finally { await fleet.cleanup(); }
});

test('integration:single-account-codex-review — separate principals share one login only after owner opt-in and worker completion', async () => {
  await reset();
  await ok('agent-registry/runtimes', operator, { runtime: runtimeNamed('codex'), reason: 'register' });
  await ok('agent-registry/models', operator, { model: { name: 'gpt', provider: 'openai' }, reason: 'model' });
  await ok('agent-registry/accounts', operator, { account: { name: 'codex-only', runtime: 'codex', model: 'gpt', credential: { host: HOST, home: null } }, reason: 'account' });
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['codex-only'], concurrency: 1 }, reason: 'role' });
  const reviewRole = { name: 'reviewer', accounts: ['codex-only'], concurrency: 2 };
  await ok('agent-registry/roles', operator, { role: reviewRole, reason: 'role' });
  const built = await ok('agent-registry/select', coordinator, { role: 'worker', host: HOST, work: 'GY-7800', principal: 'implementer' });
  const select = (principal: string) => ok('agent-registry/select', coordinator, { role: 'reviewer', host: HOST, work: 'GY-7800', principal });
  assert.equal((await select('separate-reviewer')).selected, false);
  await ok('agent-registry/roles', operator, { role: { ...reviewRole, policy: { separateCodexReview: true } }, reason: 'owner requests separate Codex sessions' });
  assert.equal((await select('separate-reviewer')).selected, false, 'active implementation is not reviewable');
  await ok(`agent-registry/sessions/${built.session.id}/end`, coordinator, { reason: 'implementation completed' });
  assert.equal((await select('implementer')).selected, false, 'same principal cannot self-review');
  const review = await select('separate-reviewer');
  assert.equal(review.selected, true);
  assert.equal(review.session.account, built.session.account);
  assert.notEqual(review.session.id, built.session.id);
  assert.notEqual(review.session.principal, built.session.principal);
  assert.match(review.session.reason, /owner-enabled separate Codex review session/);
});

test('integration:reviewer-provider-diversity — the select route reads the implementer\'s provider from the retained worker session, else the ledger\'s selected events, and records the reviewer choice', async () => {
  await reset();
  for (const name of ['claude', 'codex']) await ok('agent-registry/runtimes', operator, { runtime: runtimeNamed(name), reason: 'register' });
  await ok('agent-registry/models', operator, { model: { name: 'opus', provider: 'anthropic' }, reason: 'model' });
  await ok('agent-registry/models', operator, { model: { name: 'gpt', provider: 'openai' }, reason: 'model' });
  await ok('agent-registry/accounts', operator, { account: { name: 'codex-r', runtime: 'codex', model: 'gpt', credential: { host: HOST, home: null } }, reason: 'account' });
  await ok('agent-registry/accounts', operator, { account: { name: 'claude-r', runtime: 'claude', model: 'opus', credential: { host: HOST, home: null } }, reason: 'account' });
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['codex-r'], concurrency: 5 }, reason: 'role' });
  await ok('agent-registry/roles', operator, { role: { name: 'reviewer', accounts: ['codex-r', 'claude-r'], concurrency: 5 }, reason: 'role' });
  const select = (role: string, work: string) => ok('agent-registry/select', coordinator, { role, host: HOST, work, principal: role === 'worker' ? 'implementer' : null, observations: [] });

  // A retained worker session on openai: the reviewer passes over codex-r for claude-r.
  assert.equal((await select('worker', 'GY-7001')).session.account, 'codex-r');
  const review = await select('reviewer', 'GY-7001');
  assert.equal(review.session.account, 'claude-r');
  assert.deepEqual(review.session.skipped, [{ account: 'codex-r', reason: "codex-r shares the implementer's provider openai on GY-7001" }]);
  assert.match(review.session.reason, /claude-r is the first eligible account for reviewer \(preference 2 of 2; .*\) on provider anthropic, not the implementer's openai/);

  // A worker session the registry no longer retains is read from the ledger's agent-registry.selected events.
  const current = await readRegistry(store.pool);
  const ledgerSession = { id: randomUUID(), role: 'worker', account: 'codex-r', runtime: 'codex', model: 'gpt', host: HOST, work: 'GY-7002', principal: 'implementer', selectedAt: new Date().toISOString(), selectedBy: 'master', reason: 'earlier', skipped: [], endedAt: null, endReason: null };
  await store.pool.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', ['master', 'agent-registry.selected', JSON.stringify({ change: { session: ledgerSession }, registry: current })]);
  assert.equal((await select('reviewer', 'GY-7002')).session.account, 'claude-r');

  // An implementer provider that is unknown chooses exactly as before.
  const unknown = await select('reviewer', 'GY-7003');
  assert.equal(unknown.session.account, 'codex-r'); assert.deepEqual(unknown.session.skipped, []);
});

// Both proofs traverse HTTP registry selection, worker dispatch, and the loop's master-wake decision.
for (const proof of ['integration:normal-capacity-wait', 'e2e:normal-capacity-wait']) test(`${proof} — live role saturation stays queued until release; real failures still wake`, async () => {
  await reset();
  const homes = await temporaryDirectory('normal-capacity', scratch);
  const home = await login(homes, 'capacity-worker', 'claude');
  await ok('agent-registry/runtimes', operator, { runtime: runtimeNamed('claude'), reason: 'fixture' });
  await ok('agent-registry/models', operator, { model: { name: 'opus', id: 'claude-opus-5' }, reason: 'fixture' });
  await ok('agent-registry/accounts', operator, { account: { name: 'capacity-worker', runtime: 'claude', model: 'opus', credential: { host: HOST, home }, maxSessions: 5 }, reason: 'fixture' });
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['capacity-worker'], concurrency: 2 }, reason: 'fixture' });
  const { root, config } = await master([{ name: 'queued-worker', principal: 'implementer', kind: 'claude' }]);
  const probe = network({ 'capacity-worker-oauth-token': { five: 5, seven: 10 } });
  const occupied = [];
  for (const key of ['GY-8001', 'GY-8002']) occupied.push(await selectAccount(config, 'worker', config.workers[0], { ...probe, work: key }));
  const item = readyWork('GY-8003'), state = emptyDaemonState(config), prompts: string[] = [];
  let now = Date.now(), claims = 0, mode = 'normal';
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [item], now: new Date(now).toISOString() }),
    agents: () => [{ name: config.masterAgentName, pane_id: 'master-pane', agent_status: 'working' }],
    credentials: async () => ({ 'queued-worker': { available: true, reason: null } }),
    closeSession: () => {}, persist: async () => {},
    dispatch: async (work, profile, _agents, snapshot) => { const worker = recordedRuns({ running: true, fail: () => mode === 'launcher' ? 'the launcher could not start the run' : null }); return dispatchWork(root, work, profile, { allWork: [work], prepare: async () => {
      claims++;
      return { epoch: 1, path: join(root, 'assigned'), base: 'c'.repeat(40) };
    }, release: async () => {}, observedAt: snapshot.now, headless: worker.exec, startupMs: worker.startupMs, probe: mode === 'unreadable' ? { ...probe, fetch: async () => { throw new Error('registry unreadable'); } } : probe }).finally(() => worker.forget()); },
    masterSession: { launch: async () => { throw new Error('master already visible'); }, wake: async (_target, text) => { prompts.push(text); } },
  };
  const cycle = () => runCycle(config, state, effects, () => now);
  for (let i = 0; i < 5; i++) {
    await cycle();
    assert.equal(state.actions[dispatchKey(item)].state, 'waiting');
    assert.match(state.actions[dispatchKey(item)].detail, /worker slot.*role worker is at its concurrency limit/);
    assert.deepEqual(state.launchBackoff, {});
    assert.equal(claims, 0);
    assert.deepEqual(prompts, []);
  }
  // Capacity waits do not suppress the bounded open-work heartbeat.
  now += 31 * 60_000;
  await cycle();
  assert.equal(prompts.length, 1); assert.match(prompts[0], /coordinator heartbeat/);
  await occupied[0].release!('fixture slot released');
  await cycle();
  assert.equal(claims, 1); assert.equal(state.actions[dispatchKey(item)].state, 'done');
  await cycle();
  assert.equal(claims, 1, 'a successful launch is never duplicated');
  const registry = await ok('agent-registry/document', coordinator) as Registry;
  assert.equal(registry.sessions.filter(session => !session.endedAt).length, 2, 'role limit is preserved');
  for (const session of registry.sessions.filter(session => !session.endedAt)) await ok(`agent-registry/sessions/${session.id}/end`, coordinator, { reason: 'fixture completed' });
  for (const failure of ['launcher', 'unreadable']) {
    mode = failure;
    delete state.actions[dispatchKey(item)];
    state.launchBackoff = {};
    await cycle();
    assert.equal(state.actions[dispatchKey(item)].state, 'failed');
    assert.match(state.actions[dispatchKey(item)].detail, failure === 'launcher' ? /worker exited at once/ : /registry unreadable/);
    await cycle(); // asynchronous launch settles before the next wake decision
    assert.match(prompts.at(-1)!, failure === 'launcher' ? /worker exited at once/ : /registry unreadable/);
  }
  assert.equal(claims, 2, 'an unreadable registry claims no lease');
});

test('integration:registry-unchanged-observation-no-receipt — AgentRegistry.observe writes no receipt when foldObservations reports unchanged, writes one for a real change, and replays a real change from its receipt', async () => {
  await reset();
  await ok('agent-registry/runtimes', operator, { runtime: runtimeNamed('claude'), reason: 'register' });
  await ok('agent-registry/models', operator, { model: { name: 'opus', id: 'claude-opus-5' }, reason: 'model' });
  await ok('agent-registry/accounts', operator, { account: { name: 'claude-obs', runtime: 'claude', model: 'opus', credential: { host: HOST, home: null } }, reason: 'account' });
  await ok('agent-registry/roles', operator, { role: { name: 'worker', accounts: ['claude-obs'], concurrency: 2 }, reason: 'role' });

  const receiptCount = async () => Number((await store.pool.query('SELECT count(*) AS count FROM receipts')).rows[0].count);
  const available = { host: HOST, observations: [{ account: 'claude-obs', quota: { loggedIn: true, state: 'available' as const } }] };
  const exhausted = { host: HOST, observations: [{ account: 'claude-obs', quota: { loggedIn: true, state: 'exhausted' as const, reason: '5h limit' } }] };

  const before = await receiptCount();
  const key1 = randomUUID();
  const first = await call('agent-registry/observe', coordinator, available, key1);
  assert.equal(first.status, 200);
  assert.equal(first.body.changed, true);
  assert.equal(await receiptCount(), before + 1, 'a real change writes exactly one receipt');

  // Idempotent replay of the real change returns the stored receipt without writing another.
  const replay = await call('agent-registry/observe', coordinator, available, key1);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body);
  assert.equal(await receiptCount(), before + 1, 'replaying a real change writes no second receipt');

  // Reusing the real-change key with different input is still rejected.
  const conflict = await call('agent-registry/observe', coordinator, exhausted, key1);
  assert.equal(conflict.status, 409);

  // Observing the same unchanged registry state many times with fresh keys writes no receipts.
  const passes = 25;
  for (let i = 0; i < passes; i++) {
    const unchanged = await call('agent-registry/observe', coordinator, available, randomUUID());
    assert.equal(unchanged.status, 200);
    assert.deepEqual(unchanged.body, { changed: false, revision: first.body.revision });
  }
  assert.equal(await receiptCount(), before + 1, `observing unchanged state ${passes} times must not grow receipts`);

  // A subsequent real change still writes exactly one receipt and replays cleanly.
  const key2 = randomUUID();
  const second = await call('agent-registry/observe', coordinator, exhausted, key2);
  assert.equal(second.status, 200);
  assert.equal(second.body.changed, true);
  assert.equal(second.body.revision, first.body.revision + 1);
  assert.equal(await receiptCount(), before + 2, 'a subsequent real change writes exactly one receipt');
  const replay2 = await call('agent-registry/observe', coordinator, exhausted, key2);
  assert.equal(replay2.status, 200);
  assert.deepEqual(replay2.body, second.body);
  assert.equal(await receiptCount(), before + 2);
});
