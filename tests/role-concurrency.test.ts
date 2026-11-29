import { launchLegacyReview as launchReview } from './helpers/pending-review.js';
import { startedAtOnce } from './helpers/launch-shell.js';

import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { reviewerProfileSchema, sessionAgentName, type MasterConfig } from '../src/master/profiles.js';
import { loadMasterConfig, setupMaster, saveProducerProfile } from '../src/master/config.js';
import { sessionNameLimit } from '../src/session-name.js';
import { type HerdrAgent } from '../src/master/herdr.js';
import type { FleetClient } from '../src/fleet.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, launchGraceMs, liveSessions, proposedRuntimes, type AgentRegistry, type FleetSession } from '../src/model/registry.js';
import { readReviewLedger, reconcileReviews, saveReviewerProfile } from '../src/reviewer.js';
import { launchProducer, reconcileProducers } from '../src/producer.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { type DispatchEffects } from '../src/dispatch/effects.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { lifecycle } from './helpers/work-lifecycle.js';
// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { observationFixture } from './helpers/observation-fixture.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// Time-bomb allowance (GY-1694): the 2026-09-21 `at` stamps the requested() fixtures; the tests stamp items, verdicts and registerLaunch expiry from the real clock alone.

// GY-107: one review and one proof run at a time fleet-wide, because each role had a single fixed
// session name. Each test is named for the proof it produces: integration:concurrent-reviews,
// integration:concurrent-producers, integration:role-concurrency-configured,
// and the docs check behind manual:capacity-sizing-onboarding-review.
// GY-122 adds unit:role-concurrency-deterministic-tags.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
// GY-883: the observed scope rides the public API path, the high lane, whose full path demands all three proof groups this file dispatches.
const publicRoute = { files: ['src/server/routes/a.ts'], scopeFiles: [{ path: 'src/server/routes/a.ts', status: 'modified' as const, sha: sha40('s'), additions: 1, deletions: 1, binary: false }] };
const B = sha40('b1');
const at = '2026-09-21T10:00:00.000Z';

/**
 * The first eight characters of a request id: the tag a session derived for it is named with. The
 * control plane mints a request id from the head, base, policy and the clock, so a suite that
 * kept those ids drew a fresh tag on every run, and the one tag in fifty that is all digits
 * (12345678, 00000000) exposed the misread this file guards against only when the draw fell on
 * it (GY-122). The tags are fixed here instead, per item: the reviews of the first three items
 * carry the two all-digit tags and a plain hex one, and every other review's tag is a fixed hex
 * digest of its item, so every run exercises the shape that failed.
 */
const fixedTags: Record<string, string[]> = { review: ['12345678', '00000000', 'a1b2c3d4'] };
const fixedTag = (n: number, slot: string) => fixedTags[slot]?.[n - 1] ?? createHash('sha256').update(`tag-${slot}-${n}`).digest('hex').slice(0, 8);
/** A fixed 32-hex request id for one of item N's requests: the slot's tag, then a digest of the item and slot. */
const fixedRequestId = (n: number, slot: string) => `${fixedTag(n, slot)}${createHash('sha256').update(['request', n, slot].join('\0')).digest('hex').slice(0, 24)}`;
/** A submitted, observed candidate for item N, with its review request recorded under a fixed id. */
function requested(n: number, overrides: Partial<Work> = {}, now = new Date()): Work {
  const candidate = { sha: sha40(`a${n}`), baseSha: B, pr: 200 + n, branch: `graphyard/gy-${200 + n}-1`, author: 'implementer' };
  const item = workFixture({ id: `work-${200 + n}`, key: `GY-${200 + n}`, title: `Item ${n}`, priority: 0,
    criteria: [{ id: 'AC-1', text: 'Unit', proofs: ['unit:concurrency'] }, { id: 'AC-2', text: 'Integration', proofs: ['integration:concurrency'] }, { id: 'AC-3', text: 'Manual', proofs: ['manual:concurrency'] }],
    policy: { checks: ['test', 'typecheck'], review: true, reviewProvider: 'github' }, stage: 'review', revision: 7, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
    workspaces: [{ host: 'h', path: `/w/gy-${200 + n}`, branch: candidate.branch, epoch: 1, owner: 'implementer' }], candidate, submission: { epoch: 1, pr: candidate.pr }, observation: observationFixture(candidate, publicRoute),
    gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }], ...overrides });
  // No proof holds the review (GY-1235): reconciliation raises the review request on the head at
  // once, and no producer request beside it.
  reconcileAutoDispatch(item, [item], now);
  if (item.autoDispatch?.review) item.autoDispatch.review = { ...item.autoDispatch.review, id: fixedRequestId(n, 'review') };
  return item;
}

/**
 * The control-plane agent registry (GY-3030), the only authority for a role's slots: one claude
 * account on this host in the reviewer role, whose concurrency an operator changes live with
 * `master registry role set` — the dispatcher reads it on the next launch, with no restart.
 */
function reviewerRegistry(host: string, concurrency: number) {
  const at = new Date().toISOString(), context = { actor: 'operator', at };
  const role = (concurrency: number) => ({ name: 'reviewer' as const, accounts: ['claude-fixture'], concurrency });
  let registry: AgentRegistry = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'default', id: null }],
    accounts: [{ name: 'claude-fixture', runtime: 'claude', model: 'default', credential: { host, home: null } }], roles: [role(concurrency)], reason: 'fixture',
  }, context).registry;
  const client: FleetClient = {
    document: async () => structuredClone(registry),
    select: async request => {
      const choice = chooseSession(registry, request, Date.now());
      if (!choice.account) return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision };
      const session: FleetSession = { id: `session-${registry.sessions.length + 1}`, role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name, host: request.host,
        work: request.work, principal: request.principal, group: request.group, selectedAt: at, selectedBy: 'master', reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null };
      registry = { ...registry, sessions: [...registry.sessions, session] };
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async (id, reason) => { registry = { ...registry, sessions: registry.sessions.map(session => session.id === id && !session.endedAt ? { ...session, endedAt: new Date().toISOString(), endReason: reason } : session) }; },
  };
  return {
    client, probe: { registry: client, quota: false, cacheMs: 0 } as const,
    live: () => liveSessions(registry).map(session => session.work),
    setConcurrency: (next: number) => { registry = applyRegistryMutation(registry, 'role.set', { role: role(next), reason: `concurrency ${next}` }, context).registry; },
  };
}

/**
 * A master with a stubbed Herdr: every typed launch becomes a visible
 * agent, every `pane close` removes one, and each tab gets its own pane; its launches take their
 * slots from the registry, whose reviewer role runs `concurrency` sessions at once.
 */
async function fleet(profiles: { reviewers: Record<string, unknown>[]; producers: { name: string; principal: string; agentName: string; concurrency?: number }[] }, concurrency = 1) {
  const root = await temporaryDirectory('concurrency'), credentialDirectory = await temporaryDirectory('concurrency-credentials');
  execFileSync('git', ['init', '-q', root]); execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/project.git'], { cwd: root });
  const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
  await setupMaster(root, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: launcher, credentialDirectory, herdrWorkspace: 'wC' }, coordinatorStatus as typeof fetch);
  for (const profile of profiles.reviewers) await saveReviewerProfile(root, { agentArgs: ['--setting-sources', 'user'], ...profile });
  for (const profile of profiles.producers) {
    const credentialFile = join(credentialDirectory, `${profile.name}.token`); await writeFile(credentialFile, `${profile.principal}-token-`.padEnd(40, 'x'), { mode: 0o600 });
    await saveProducerProfile(root, { ...profile, kind: 'claude', credentialFile }, async () => ({ actor: { id: profile.principal, role: 'producer', proofs: ['unit:*', 'integration:*', 'manual:*'] } }));
  }
  const agents: HerdrAgent[] = [];
  const calls: string[][] = [];
  /** The Herdr inventory each launch saw at the moment it started its session. */
  const seen: Record<string, string[]> = {};
  let panes = 0;
  const run = (_command: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'tab' && args[1] === 'create') { panes++; return JSON.stringify({ result: { root_pane: { pane_id: `pane-${panes}`, tab_id: `tab-${panes}` } } }); }
    // The typed launch starts its runtime at once; the session is named when Herdr sees it started (GY-121).
    if (args[0] === 'agent' && args[1] === 'rename') { seen[args[3]] = agents.map(agent => agent.name!); agents.push({ name: args[3], pane_id: args[2], agent_status: 'working' }); return JSON.stringify({ result: {} }); }
    if (args[0] === 'pane' && args[1] === 'close') { const index = agents.findIndex(agent => agent.pane_id === args[2]); if (index >= 0) agents.splice(index, 1); return JSON.stringify({ result: {} }); }
    if (args[0] === 'pane' && args[1] === 'list') return JSON.stringify({ result: { panes: [] } });
    return startedAtOnce(args, 'working') ?? JSON.stringify({ result: {} });
  };
  const registerLaunch = async () => ({ launch: 'fixture-launch' });
  const config = await loadMasterConfig(root);
  const registry = reviewerRegistry(config.hostId!, concurrency);
  /**
   * The loop's clock, past the launch grace of every registry session: a settled review whose pane
   * is gone has its registry session ended by the next tick's reconciliation (GY-2945), so its slot frees.
   */
  const clock = () => Date.now() + launchGraceMs + 1_000;
  /** The dispatcher wired to the real launchers, the stubbed Herdr, the registry and a live configuration. */
  const effects = (items: () => Work[], config: () => MasterConfig): DispatchEffects => ({
    snapshot: async () => ({ work: items(), now: new Date(clock()).toISOString() }),
    registry: () => registry.client.document(),
    endRegistrySession: (session, reason) => registry.client.end(session.id, reason),
    agents: () => [...agents],
    credentials: async list => Object.fromEntries(list.map(profile => [profile.name, { available: true, reason: null }])),
    reconcileReviews: (work, herdr) => reconcileReviews(root, config(), { run, work, agents: herdr, observe: () => null }),
    reconcileProducers: (work, herdr) => reconcileProducers(root, config(), work, herdr, { run }),
    launchReview: (work, request, profile, herdr, observedAt) => launchReview(root, work, profile.name, herdr, observedAt, { run, registerLaunch, requestId: request.id, probe: registry.probe }),
    launchProducer: (work, request, profile, herdr, observedAt) => launchProducer(root, work, request, profile, herdr, observedAt, { run }),
    persist: async () => {},
  });
  return { root, credentialDirectory, agents, calls, seen, run, registerLaunch, registry, clock, effects };
}
const starts = (calls: string[][]) => calls.filter(call => call[0] === 'agent' && call[1] === 'rename').map(call => call[3]);
const tag = (requestId: string) => requestId.slice(0, 8);

test('integration:concurrent-reviews — a registry reviewer role with concurrency 3 runs three reviews at once, each session named for its request, and the second launches while the first runs', async () => {
  const host = await fleet({ reviewers: [{ name: 'claude-reviewer', agentName: 'review-claude', kind: 'claude' }], producers: [] }, 3);
  const config = await loadMasterConfig(host.root);
  const items = [requested(1), requested(2), requested(3)];
  const requests = items.map(item => item.autoDispatch!.review!);
  const tick = await runDispatchTick(config, emptyDispatchCursor(config), host.effects(() => items, () => config), host.clock);
  // Three sessions run concurrently under the limit: one per item, launched in the same tick.
  assert.deepEqual(tick.launched.filter(entry => entry.kind === 'review').map(entry => [entry.work, entry.profile]), [['GY-201', 'claude-reviewer'], ['GY-202', 'claude-reviewer'], ['GY-203', 'claude-reviewer']]);
  assert.deepEqual(tick.waiting.filter(entry => entry.kind === 'review'), []);
  const pending = (await readReviewLedger(host.root)).reviews.filter(record => record.state === 'pending');
  assert.equal(pending.length, 3);
  assert.deepEqual(pending.map(record => record.agentName), requests.map(request => `review-claude-${tag(request.id)}`), 'each session is named for the request it answers');
  assert.equal(new Set(pending.map(record => record.agentName)).size, 3);
  assert.deepEqual(pending.map(record => [record.key, record.sha, record.requestId]), items.map((item, index) => [item.key, item.candidate!.sha, requests[index].id]));
  assert.deepEqual(host.agents.map(agent => agent.name), pending.map(record => record.agentName), 'all three are visible in Herdr at once');
  // The second review launched while the first was running, and the third while both were.
  assert.deepEqual(host.seen[pending[1].agentName], [pending[0].agentName]);
  assert.deepEqual(host.seen[pending[2].agentName], [pending[0].agentName, pending[1].agentName]);
  assert.deepEqual(host.registry.live(), ['GY-201', 'GY-202', 'GY-203'], 'each holds one of the registry role\'s three slots');
  for (const call of host.calls.filter(entry => entry[0] === 'tab')) assert.ok(call.some(argument => /review · review-claude-[0-9a-f]{8}$/.test(argument)), 'the tab label carries the session name');
  // A fourth request waits on the registry's limit, by name, rather than being refused as a failure.
  const fourth = requested(4);
  const full = await runDispatchTick(config, emptyDispatchCursor(config), host.effects(() => [...items, fourth], () => config), host.clock);
  assert.deepEqual(full.launched.filter(entry => entry.kind === 'review'), []); assert.deepEqual(full.refused, []);
  const held = full.waiting.find(entry => entry.kind === 'review')!;
  assert.equal(held.work, 'GY-204'); assert.match(held.reason, /waits for a reviewer slot, launched on the first tick one frees: .*role reviewer is at its concurrency limit \(3 of 3 live: claude-fixture on GY-201, claude-fixture on GY-202, claude-fixture on GY-203\)/);
  await assert.rejects(launchReview(host.root, fourth, 'claude-reviewer', host.agents, new Date().toISOString(), { run: host.run, registerLaunch: host.registerLaunch, requestId: fourth.autoDispatch!.review!.id, probe: host.registry.probe }), /role reviewer is at its concurrency limit \(3 of 3 live/);
  // A verdict settles one session; the next tick ends its registry session and its slot goes to the waiting request.
  const verdict = { state: 'APPROVED', reviewer: 'graphyard-reviewer[bot]', reviewId: 77, submittedAt: new Date().toISOString() };
  await reconcileReviews(host.root, config, { run: host.run, work: items, agents: host.agents, observe: record => record.key === 'GY-201' ? verdict : null });
  assert.equal(host.agents.length, 2);
  const freed = await runDispatchTick(config, emptyDispatchCursor(config), host.effects(() => [...items.slice(1), fourth], () => config), host.clock);
  assert.deepEqual(freed.registryClosed?.map(entry => entry.work), ['GY-201']);
  assert.deepEqual(freed.launched.filter(entry => entry.kind === 'review').map(entry => entry.work), ['GY-204']);
  assert.equal(starts(host.calls).at(-1), `review-claude-${tag(fourth.autoDispatch!.review!.id)}`);
  // A relaunch for the same request takes the attempt into its name, so it never collides with the pane it replaces.
  assert.equal(sessionAgentName(config.reviewers[0], { id: randomUUID(), requestId: requests[1].id, attempt: 2 }), `review-claude-${tag(requests[1].id)}-2`);
});

// The control plane's side of the same independence rule, on a real database: the principal that
// held an assignment on an item is refused that item's evidence and stays trusted on every other.
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const runnerAsWorker: Principal = { id: 'proof-runner', role: 'worker' };
const runner: Principal = { id: 'proof-runner', role: 'producer', proofs: ['unit:*', 'integration:*'] };
const runnerB: Principal = { id: 'proof-runner-b', role: 'producer', proofs: ['unit:*', 'integration:*'] };
let store: Store, engine: Engine;
useTestStore('role-concurrency', {}, ctx => {
  ({ store, engine } = ctx);
  engine = new Engine(store, 120, 'owner/project'); engine.principals = [operator, runner, runnerB];
});

test('integration:concurrent-producers — the control plane refuses evidence for an item from the principal that held an assignment on it, and trusts the same principal on an item it never touched', async () => {
  const H = sha40('c1');
  const submitted = async (title: string, claimant: Principal, pr: number) => {
    const item = await lifecycle(engine, operator, { type: 'chore',  title, criteria: [{ id: 'AC-1', text: 'Unit', proofs: ['unit:concurrency', 'e2e:fixture'] }] }, { claim: claimant, submit: { pr } });
    return engine.observe(item.id, item.revision, observationFixture({ sha: H, baseSha: B, pr, branch: item.workspaces[0].branch, author: claimant.id }, publicRoute));
  };
  const worker: Principal = { id: 'builder', role: 'worker' };
  const touched = await submitted('Implemented by the runner principal', runnerAsWorker, 301);
  const untouched = await submitted('Implemented by a worker', worker, 302);
  assert.ok(touched.implementers?.includes('proof-runner'));
  await assert.rejects(engine.execute(runner, 'evidence', touched.id, { proof: 'unit:concurrency', sha: H, baseSha: B, policyRevision: 1, result: 'pass', executed: 2, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } }, randomUUID()), /requires a producer identity distinct from its implementers; proof-runner has held an assignment on it/);
  const other = await engine.execute(runnerB, 'evidence', touched.id, { proof: 'unit:concurrency', sha: H, baseSha: B, policyRevision: 1, result: 'pass', executed: 2, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } }, randomUUID());
  assert.equal(other.evidence.at(-1)!.trusted, true, 'an independent producer still proves the item');
  const own = await engine.execute(runner, 'evidence', untouched.id, { proof: 'unit:concurrency', sha: H, baseSha: B, policyRevision: 1, result: 'pass', executed: 2, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } }, randomUUID());
  assert.equal(own.evidence.at(-1)!.trusted, true, 'the same principal is trusted on an item it never implemented');
  assert.ok(own.autoDispatch!.producers.every(request => request.group !== 'unit'), 'trusted evidence satisfies the unit request');
});

test('integration:role-concurrency-configured — concurrency is declared per role in the control-plane registry and honoured by the dispatcher: raising it starts more sessions on the next tick without a restart, lowering it drains without stopping a running one', async () => {
  const host = await fleet({ reviewers: [{ name: 'claude-reviewer', agentName: 'review-claude', kind: 'claude' }], producers: [] }, 1);
  const config = await loadMasterConfig(host.root);
  const items = [requested(1), requested(2), requested(3)];
  const effects = host.effects(() => items, () => config);
  const cursor = emptyDispatchCursor(config);
  // Concurrency 1: one review runs, two wait on the registry's limit — nothing is refused, nothing fails.
  const one = await runDispatchTick(config, cursor, effects, host.clock);
  assert.deepEqual(one.launched.map(entry => entry.work), ['GY-201']);
  const limit = 'waits for a reviewer slot, launched on the first tick one frees: role reviewer is at its concurrency limit (1 of 1 live: claude-fixture on GY-201)';
  assert.deepEqual(one.waiting.filter(entry => entry.kind === 'review').map(entry => [entry.work, entry.reason]), [['GY-202', limit], ['GY-203', limit]]);
  assert.deepEqual(starts(host.calls), [`review-claude-${tag(items[0].autoDispatch!.review!.id)}`], 'every session is named for its request');
  // Raised to 3 in the registry mid-run: the next tick launches the two that waited, on the same loop.
  host.registry.setConcurrency(3);
  const more = await runDispatchTick(config, cursor, effects, host.clock);
  assert.deepEqual(more.launched.map(entry => entry.work), ['GY-202', 'GY-203']); assert.deepEqual(more.waiting.filter(entry => entry.kind === 'review'), []);
  assert.equal(host.agents.length, 3);
  assert.deepEqual(starts(host.calls), items.map(item => `review-claude-${tag(item.autoDispatch!.review!.id)}`), 'each session is named for its request');
  // A profile name near the runtime's 32-character limit still gets a distinct, launchable name per request.
  const long = { name: 'long', agentName: 'review-claude-on-the-second-acct', concurrency: 2 };
  const derived = sessionAgentName(long, { id: randomUUID(), requestId: items[1].autoDispatch!.review!.id });
  assert.ok(derived.length <= sessionNameLimit && derived.endsWith(`-${tag(items[1].autoDispatch!.review!.id)}`) && derived !== long.agentName, derived);
  assert.equal(sessionAgentName(long, { id: randomUUID(), requestId: items[1].autoDispatch!.review!.id, attempt: 3 }).length <= sessionNameLimit, true);
  // Lowered to 1 while three run: nothing is stopped, nothing new launches until the sessions drain.
  host.registry.setConcurrency(1);
  const fourth = requested(4);
  const closesBefore = host.calls.filter(call => call[0] === 'pane' && call[1] === 'close').length;
  const drain = await runDispatchTick(config, cursor, host.effects(() => [...items, fourth], () => config), host.clock);
  assert.deepEqual(drain.launched, []); assert.deepEqual(drain.refused, []);
  assert.equal(host.calls.filter(call => call[0] === 'pane' && call[1] === 'close').length, closesBefore, 'lowering the limit kills no running session');
  assert.equal(host.agents.length, 3); assert.equal((await readReviewLedger(host.root)).reviews.filter(record => record.state === 'pending').length, 3);
  assert.match(drain.waiting.find(entry => entry.kind === 'review' && entry.work === 'GY-204')!.reason, /at its concurrency limit \(3 of 1 live/);
  assert.deepEqual(host.registry.live(), ['GY-201', 'GY-202', 'GY-203']);
  // Two verdicts drain to one running session: still at the limit of one; a third frees the slot.
  const verdict = (key: string) => ({ state: 'APPROVED', reviewer: 'graphyard-reviewer[bot]', reviewId: Number(key.slice(3)), submittedAt: new Date().toISOString() });
  await reconcileReviews(host.root, config, { run: host.run, work: items, agents: host.agents, observe: record => ['GY-201', 'GY-202'].includes(record.key) ? verdict(record.key) : null });
  assert.equal(host.agents.length, 1);
  const still = await runDispatchTick(config, cursor, host.effects(() => [items[2], fourth], () => config), host.clock);
  assert.deepEqual(still.registryClosed?.map(entry => entry.work), ['GY-201', 'GY-202'], 'the settled sessions give their registry slots back');
  assert.deepEqual(still.launched, []); assert.match(still.waiting.find(entry => entry.kind === 'review')!.reason, /\(1 of 1 live: claude-fixture on GY-203\)/);
  await reconcileReviews(host.root, config, { run: host.run, work: items, agents: host.agents, observe: record => record.key === 'GY-203' ? verdict(record.key) : null });
  const drained = await runDispatchTick(config, cursor, host.effects(() => [fourth], () => config), host.clock);
  assert.deepEqual(drained.launched.map(entry => entry.work), ['GY-204']);
  assert.equal(starts(host.calls).at(-1), `review-claude-${tag(fourth.autoDispatch!.review!.id)}`);
  // The profile schema still bounds a declared concurrency.
  assert.equal(reviewerProfileSchema.safeParse({ name: 'r', agentName: 'review-r', kind: 'claude', concurrency: 0 }).success, false);
  assert.equal(reviewerProfileSchema.safeParse({ name: 'r', agentName: 'review-r', kind: 'claude', concurrency: 21 }).success, false);
  assert.equal(reviewerProfileSchema.safeParse({ name: 'r', agentName: 'review-r', kind: 'claude', concurrency: 2.5 }).success, false);
});

test('unit:role-concurrency-deterministic-tags — this suite\'s request ids are fixed rather than drawn from the clock, and include the all-digit tags that once made integration:role-concurrency-configured fail one run in fifty', () => {
  const items = [requested(1), requested(2), requested(3), requested(4)];
  assert.deepEqual(items.slice(0, 3).map(item => tag(item.autoDispatch!.review!.id)), ['12345678', '00000000', 'a1b2c3d4']);
  assert.ok(items.slice(0, 2).every(item => /^\d{8}$/.test(tag(item.autoDispatch!.review!.id))), 'the first two items carry all-digit tags');
  assert.deepEqual(items.map(item => item.autoDispatch!.review!.id), [requested(1), requested(2), requested(3), requested(4)].map(item => item.autoDispatch!.review!.id), 'the same item gets the same id on every run');
  assert.deepEqual(items.map(item => item.autoDispatch!.review!.id), [requested(1, {}, new Date(0)), requested(2, {}, new Date(0)), requested(3, {}, new Date(0)), requested(4, {}, new Date(0))].map(item => item.autoDispatch!.review!.id), 'the clock has no say in the id');
  const ids = items.map(item => item.autoDispatch!.review!.id);
  assert.equal(new Set(ids).size, ids.length, 'every item\'s request is its own id');
  assert.ok(ids.every(id => /^[0-9a-f]{32}$/.test(id)), ids.join(', '));
  // No producer request stands beside the review (GY-1235), so the review's tag is the only one an item's sessions carry.
  assert.ok(items.every(item => item.autoDispatch!.producers.length === 0));
  // The names the configured test derives from these ids, on both the plain and the digest-shortened profile, end in their tag.
  const short = { name: 'claude-reviewer', agentName: 'review-claude', concurrency: 3 }, long = { name: 'long', agentName: 'review-claude-on-the-second-acct', concurrency: 2 };
  for (const item of items) for (const profile of [short, long]) {
    const name = sessionAgentName(profile, { id: randomUUID(), requestId: item.autoDispatch!.review!.id });
    assert.ok(name.endsWith(`-${tag(item.autoDispatch!.review!.id)}`), `${profile.agentName} counts ${name}`);
  }
});

// GY-122: what the launcher derives, whatever reads it back. The names stay inside the runtime's limit and end in
// their tag, with the attempt after the first, for hex and all-digit tags on a plain and a digest-shortened profile.
test('unit:profile-session-name-shape — every name sessionAgentName derives stays inside the runtime\'s limit and ends in its tag, with the attempt after the first, for hex and all-digit tags on a plain and a digest-shortened profile', () => {
  const short = { name: 'claude-reviewer', agentName: 'review-claude', concurrency: 3 };
  const long = { name: 'long', agentName: 'review-claude-on-the-second-acct', concurrency: 2 };
  for (const profile of [short, long]) for (const requestTag of ['a1b2c3d4', '12345678', '00000000']) for (const attempt of [undefined, 1, 12]) {
    const name = sessionAgentName(profile, { id: randomUUID(), requestId: `${requestTag}-${randomUUID()}`, ...(attempt === undefined ? {} : { attempt }) });
    assert.ok(name.length <= sessionNameLimit && name.endsWith(attempt !== undefined && attempt > 1 ? `-${requestTag}-${attempt}` : `-${requestTag}`), name);
  }
  // A profile name near the limit is digest-shortened: an all-digit tag then follows the eight-hex digest.
  assert.match(sessionAgentName(long, { id: randomUUID(), requestId: '12345678-0000-4000-8000-000000000000' }), /^review-claude-[0-9a-f]{8}-12345678$/);
});
