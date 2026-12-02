import { installedMaster } from './helpers/installed-master.js';
import { launchReview, pendingHeadless } from './helpers/pending-review.js';
import { saveProducerLedger } from '../src/producer.js';
import { saveReviewLedger } from '../src/reviewer.js';
import { describe, test as nodeTest } from 'node:test';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Work } from '../src/model.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { liveMasterConfig, loadMasterConfig, masterConfigChanges, removeProducerProfile, replaceProducerProfile, saveProducerProfile } from '../src/master/config.js';
import { assertOutsideWorktrees } from '../src/private-file.js';
import { autonomousSession, dispatchWork, workerPrompt } from '../src/master/dispatch.js';
import { selectAccount } from '../src/master/environments.js';
import { type MasterConfig, type MasterRun, type WorkerProfile } from '../src/master/profiles.js';
import { masterHarness, prepareSessionHarness, sessionHarnessFile, sessionHarnessPlan, workerHarnessPlan } from '../src/master/harness.js';
import { sustainedActivityMs } from '../src/master/launch.js';
import { launchAuthorization } from '../src/repository-setup.js';
import { autonomyContract } from '../src/autonomy.js';
import { expandTypedCommand, startedAtOnce } from './helpers/launch-shell.js';
import { recordedRuns } from './helpers/headless-runs.js';
import { until } from './helpers/until.js';
import { repositoryClaudeConfig, writeHarnessPermissions } from '../src/harness.js';
import { readReviewLedger, reconcileReviews, removeReviewerProfile, reviewIdleGraceMs, reviewPrompt, saveReviewerProfile, type ReviewRecord } from '../src/reviewer.js';
import { launchProducer, producerIdleGraceMs, producerPrompt, readProducerLedger, reconcileProducers, sessionRetry, sessionRetryBaseMs, sessionRetryLimit, unstartedRetryLimit, type ProducerRecord } from '../src/producer.js';
import { emptyDispatchCursor, readDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { type DispatchEffects } from '../src/dispatch/effects.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { readDaemonState } from '../src/daemon/state.js';
import { noteConfigReload, runDaemon } from '../src/daemon/run.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { hostname } from 'node:os';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
// Time-bomb allowance (GY-1694): the 2026-09-19 at dates the fixture item (createdAt/stageEnteredAt, already past) and the 2026-10-09 lock start is only rendered; the launcher runs on the real clock with relative registerLaunch expiries.

// Each test is named for the proof it produces (GY-69): integration:producer-session-retry,
// integration:master-config-reload, integration:master-profile-management,
// integration:loop-missing-worktree, integration:role-scoped-harness-rules,
// integration:principal-rotation-safety and unit:autonomous-session-prompts.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const H = sha40('a1'), B = sha40('b1');
const at = '2026-09-19T10:00:00.000Z';
const clock = Date.parse(at);
const iso = (offsetMs: number) => new Date(clock + offsetMs).toISOString();
const coordinatorToken = 'coordinator-token-'.padEnd(40, 'x');

function work(overrides: Partial<Work> = {}): Work {
  const candidate = { sha: H, baseSha: B, pr: 69, branch: 'graphyard/gy-69-1', author: 'implementer' };
  return workFixture({ id: 'work-69', key: 'GY-69', title: 'Master loop resilience', type: 'bug', priority: 0,
    criteria: [{ id: 'AC-1', text: 'Retry', proofs: ['integration:producer-session-retry', 'unit:autonomous-session-prompts'] }],
    policy: { checks: ['test'], review: true, reviewProvider: 'github' }, stage: 'review', revision: 7, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
    workspaces: [{ host: 'h', path: '/w/gy-69', branch: 'graphyard/gy-69-1', epoch: 1, owner: 'implementer' }], candidate, submission: { epoch: 1, pr: 69 },
    observation: observationFixture(candidate), gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }], ...overrides });
}
/**
 * Under GitHub delivery (GY-1235) the control plane requests a review at once and no producer. The
 * retry schedule, the role rules and the session prompts are the launcher's, whatever raised the
 * request: this fixture holds the review request reconciliation raises beside producer requests
 * standing on the record for the head's two proof groups, so one tick exercises both launchers.
 */
const requested = (overrides: Partial<Work> = {}) => {
  const item = work(overrides); reconcileAutoDispatch(item, [item], new Date());
  const producer = (group: 'unit' | 'integration', proofs: string[]) => ({ kind: 'producer' as const, group, proofs, sha: H, baseSha: B, policyRevision: 1, pr: 69, reason: 'a standing producer request', id: `producer-${group}`, requestedAt: at, state: 'requested' as const });
  item.autoDispatch!.producers = [producer('unit', ['unit:autonomous-session-prompts']), producer('integration', ['integration:producer-session-retry'])];
  return item;
};

const herdr = (calls: string[][], extra: (args: string[]) => unknown = () => undefined) => (_command: string, args: string[]) => {
  calls.push(args);
  const special = extra(args);
  if (special !== undefined) return JSON.stringify({ result: special });
  // The typed launch is accepted and its runtime seen ready at once (GY-121 startedAtOnce).
  return startedAtOnce(args) ?? JSON.stringify({ result: args[0] === 'tab' ? { root_pane: { pane_id: 'pane-1', tab_id: 'tab-1' } } : args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {} });
};
const producerVerify = (principal: string) => async () => ({ actor: { id: principal, role: 'producer', proofs: ['unit:*', 'integration:*'] } });
const registerLaunch = async () => ({ launch: 'fixture-launch' });
/** GY-3030: the registry is the only authority for a session's slot; each launch takes one from a fresh in-memory registry. */
const fleet = (runtime = 'claude') => registryFixture(hostname(), [runtime], ['worker', 'reviewer', 'producer']).probe;
function masterConfig(credentialFile: string, overrides: Partial<Omit<MasterConfig, 'run'>> & { run?: Partial<MasterRun> } = {}): MasterConfig {
  return loopConfig({ credentialFile, cliPath: launcher, producers: [{ name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'claude', credentialFile: join(credentialFile, '..', 'producer-a.token') }], ...overrides });
}
function stubDispatch(items: () => Work[], log: string[], overrides: Partial<DispatchEffects> = {}): DispatchEffects & { reviews: any[]; producers: any[] } {
  const reviews: any[] = [], producers: any[] = [];
  return { reviews, producers, ...dispatchEffectsFixture({
    snapshot: async () => ({ work: items(), now: new Date().toISOString() }),
    reconcileReviews: async () => ({ reviews }), reconcileProducers: async () => ({ producers }),
    launchReview: async (item, request, profile) => { log.push(`review:${item.key}:${profile.name}`); reviews.push({ requestId: request.id, state: 'pending', requestedAt: new Date().toISOString() }); },
    launchProducer: async (item, request, profile) => { log.push(`producer:${request.group}:${profile.name}`); producers.push({ requestId: request.id, state: 'pending', requestedAt: new Date().toISOString() }); },
    ...overrides,
  }) };
}
const daemonEffects = (overrides: Partial<DaemonEffects> = {}, log: string[] = []): DaemonEffects => loopEffects({
  credentials: async profiles => Object.fromEntries(profiles.map(item => [item.name, { available: true, reason: null }])),
  snapshot: async () => ({ work: [], now: iso(0) }), closeSession: pane => { log.push(`close:${pane}`); }, dispatch: async item => { log.push(`dispatch:${item.key}`); },
  ...overrides,
});

// Four independent cases with disjoint state (only producer-session-retry touches Postgres;
// only master-config-reload emits SIGUSR2; none touches the in-process headless runner registry;
// each owns its own git checkout and temporary directories).
describe('isolated resilience cases', { concurrency: true }, () => {
test('integration:producer-session-retry — a failed or expired producer session is relaunched for the same request on a widening, bounded schedule, and master status shows the attempts and the next retry', async () => {
  // The schedule: one session per request at a time; a failed or expired one waits 1, 4 then 16 minutes; four sessions in all.
  const failedAt = (minutes: number, state = 'failed') => ({ requestId: 'r1', state, requestedAt: iso(minutes * 60_000 - 30_000), closedAt: iso(minutes * 60_000), resolution: 'the session finished (done) without trusted evidence' });
  assert.deepEqual(sessionRetry([], 'r1', clock), { requestId: 'r1', attempts: 0, started: 0, neverStarted: 0, lost: 0, limit: sessionRetryLimit, unstartedLimit: unstartedRetryLimit, last: null, launch: true, settled: false, nextAt: null, exhausted: false });
  assert.equal(sessionRetry([{ requestId: 'r1', state: 'pending', requestedAt: iso(0) }], 'r1', clock + 3_600_000).settled, true, 'a live session is never doubled');
  for (const state of ['completed', 'cancelled']) assert.equal(sessionRetry([{ requestId: 'r1', state, requestedAt: iso(0) }], 'r1', clock).settled, true, `a ${state} session settles the request`);
  const once = [failedAt(0)];
  assert.equal(sessionRetry(once, 'r1', clock + sessionRetryBaseMs - 1).launch, false);
  assert.equal(sessionRetry(once, 'r1', clock + sessionRetryBaseMs).launch, true);
  assert.equal(sessionRetry(once, 'r1', clock).nextAt, iso(sessionRetryBaseMs));
  const twice = [failedAt(0), failedAt(10, 'expired')];
  assert.equal(sessionRetry(twice, 'r1', clock).nextAt, iso(10 * 60_000 + 4 * sessionRetryBaseMs), 'an expired session retries like a failed one, on a wider interval');
  const thrice = [...twice, failedAt(40)];
  assert.equal(sessionRetry(thrice, 'r1', clock).nextAt, iso(40 * 60_000 + 16 * sessionRetryBaseMs));
  const exhausted = sessionRetry([...thrice, failedAt(80)], 'r1', clock + 86_400_000);
  assert.deepEqual([exhausted.attempts, exhausted.launch, exhausted.exhausted], [4, false, true]);

  const { root, credentials, token } = await installedMaster('resilience', { input: { herdrWorkspace: 'wE' } });
  const credential = await token('producer');
  await saveProducerProfile(root, { name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'claude', agentArgs: ['--setting-sources', 'user'], credentialFile: credential, concurrency: 1 }, producerVerify('proof-runner'));
  const config = await loadMasterConfig(root);
  const item = requested();
  const request = item.autoDispatch!.producers.find(entry => entry.group === 'integration')!;
  const calls: string[][] = [];
  const first = await launchProducer(root, item, request, config.producers[0], [], new Date().toISOString(), { run: herdr(calls), probe: fleet() });
  assert.equal(first.attempt, 1);
  // The session takes up its request (GY-93: acknowledged after sustained activity), then
  // finishes without submitting; after the grace period it is recorded failed, not left pending.
  // Every session's Herdr name is derived per request and attempt (GY-3030: no local slot count keeps the fixed name).
  const { agentName: firstName, requestedAt: firstAt } = (await readProducerLedger(root)).producers[0];
  const working = [{ name: firstName, pane_id: 'pane-1', agent_status: 'working' }];
  const idle = [{ name: firstName, pane_id: 'pane-1', agent_status: 'done' }];
  const start = Date.parse(firstAt);
  await reconcileProducers(root, config, [item], working, { run: herdr([]), now: () => new Date(start + 1000) });
  const acknowledged = await reconcileProducers(root, config, [item], working, { run: herdr([]), now: () => new Date(start + 1000 + sustainedActivityMs) });
  assert.equal(acknowledged.producers[0].acknowledgedAt, new Date(start + 1000 + sustainedActivityMs).toISOString());
  const finishedAt = start + 2000 + sustainedActivityMs;
  await reconcileProducers(root, config, [item], idle, { run: herdr([]), now: () => new Date(finishedAt) });
  const settled = await reconcileProducers(root, config, [item], idle, { run: herdr([]), now: () => new Date(finishedAt + producerIdleGraceMs) });
  assert.equal(settled.producers[0].state, 'failed');
  assert.match(settled.producers[0].resolution!, /^the session finished \(done\) without trusted evidence/);
  // The same request is launched again: the next attempt, not a refusal.
  // The old pane, still visible, does not hold the retry back: the next attempt has a name of its own.
  const second = await launchProducer(root, item, request, config.producers[0], idle, new Date().toISOString(), { run: herdr([]), probe: fleet() });
  assert.equal(second.attempt, 2); assert.equal(second.requestId, request.id);
  await assert.rejects(launchProducer(root, item, request, config.producers[0], [], new Date().toISOString(), { run: herdr([]), probe: fleet() }), /already pending/);
  const ledger = await readProducerLedger(root);
  assert.deepEqual(ledger.producers.map(record => [record.requestId, record.attempt, record.state]), [[request.id, 1, 'failed'], [request.id, 2, 'pending']]);
  // At the limit the launcher refuses the request itself, whatever the loop asks.
  ledger.producers = [1, 2, 3, 4].map(attempt => ({ ...ledger.producers[0], id: randomUUID(), attempt, state: 'expired' as const }));
  await saveProducerLedger(root, ledger);
  await assert.rejects(launchProducer(root, item, request, config.producers[0], [], new Date().toISOString(), { run: herdr([]), probe: fleet() }), /no further automatic attempt/);
  void credentials;

  // The loop: a failed session waits for its retry time, then is relaunched for the same request; a reviewer session likewise.
  const directory = await temporaryDirectory('resilience-loop');
  {
    const coordinator = join(directory, 'coordinator.token'); await writeFile(coordinator, coordinatorToken, { mode: 0o600 });
    const config = masterConfig(coordinator, { reviewer: { appId: 5678, installationId: 91011, slug: 'graphyard-reviewer', credentialFile: join(directory, 'reviewer.json'), boundAt: at }, reviewers: [{ name: 'claude-reviewer', agentName: 'review-claude-1', kind: 'claude', agentArgs: [], approvals: 'auto', environment: {} }] });
    const item = requested();
    const log: string[] = [];
    // GY-3030: each launch takes its slot from the registry, one live session per role here; a
    // settled session is ended there, as the reconcile ends it, and frees the slot.
    const registry = registryFixture(config.hostId, ['claude'], ['reviewer', 'producer'], 1), sessionOf = new Map<string, string>();
    const take = async (role: 'reviewer' | 'producer', work: Work, request: { id: string; group?: string }, profile: { name: string }) => {
      await selectAccount(config, role, profile, { ...registry.probe, work: work.key, group: request.group });
      // GY-3642: review and producer launches take their slots side by side, so each finds its own role's newest session.
      sessionOf.set(request.id, registry.sessions().filter(session => session.role === role).at(-1)!.id);
    };
    const settle = async (record: any, change: object) => { Object.assign(record, change); await registry.client.end(sessionOf.get(record.requestId)!, 'settled'); };
    const effects = stubDispatch(() => [item], log, {
      launchReview: async (work, request, profile) => { await take('reviewer', work, request, profile); log.push(`review:${work.key}:${profile.name}`); effects.reviews.push({ requestId: request.id, state: 'pending', requestedAt: new Date().toISOString() }); },
      launchProducer: async (work, request, profile) => { await take('producer', work, request, profile); log.push(`producer:${request.group}:${profile.name}`); effects.producers.push({ requestId: request.id, state: 'pending', requestedAt: new Date().toISOString() }); },
    });
    const cursor = emptyDispatchCursor(config);
    const t0 = Date.now();
    const first = await runDispatchTick(config, cursor, effects, () => t0);
    assert.deepEqual([...log].sort(), ['producer:unit:producer-a', 'review:GY-69:claude-reviewer'], 'the one producer slot takes the first group; the second waits for it');
    assert.match(first.waiting.find(entry => entry.requestId === 'producer-integration')!.reason, /waits for a producer slot.*role producer is at its concurrency limit/);
    const unit = effects.producers[0];
    await settle(unit, { state: 'failed', closedAt: new Date(t0).toISOString(), resolution: 'the session finished (done) without trusted evidence for unit:autonomous-session-prompts (missing)' });
    await settle(effects.reviews[0], { state: 'expired', closedAt: new Date(t0).toISOString(), resolution: 'the reviewer token expired without a verdict' });
    const waiting = await runDispatchTick(config, cursor, effects, () => t0 + 1000);
    const unitWait = waiting.waiting.find(entry => entry.requestId === unit.requestId)!;
    assert.match(unitWait.reason, /producer session attempt 1 failed: the session finished \(done\) without trusted evidence .*; attempt 2 of 4 at /);
    assert.match(waiting.waiting.find(entry => entry.kind === 'review')!.reason, /reviewer session attempt 1 expired: .*attempt 2 of 4 at/);
    assert.deepEqual(log.slice(2), ['producer:integration:producer-a'], 'nothing relaunches before its retry time; the freed slot takes the group that waited');
    await runDispatchTick(config, cursor, effects, () => t0 + sessionRetryBaseMs + 1);
    assert.deepEqual(log.slice(3), ['review:GY-69:claude-reviewer'], 'the review is launched again once due; the unit retry waits for the slot the integration session holds');
    await settle(effects.producers[1], { state: 'completed', closedAt: new Date(t0).toISOString(), resolution: 'trusted passing evidence recorded for integration:producer-session-retry' });
    await runDispatchTick(config, cursor, effects, () => t0 + sessionRetryBaseMs + 2);
    assert.deepEqual(log.slice(4), ['producer:unit:producer-a'], 'the same request is launched again once a slot frees');
    assert.deepEqual(effects.producers.filter(record => record.requestId === unit.requestId).map(record => record.state), ['failed', 'pending']);
  }
});

nodeTest('integration:master-config-reload — a running loop adopts master.json changes to profiles, workspace, run settings without a restart, and refuses a change to what it is bound to by name', async () => {
  const { root, token } = await installedMaster('resilience', { input: { herdrWorkspace: 'wE' } });
  const initial = await loadMasterConfig(root);
  const live = liveMasterConfig(root, initial);
  const file = join(root, '.graphyard/master.json');
  const write = async (change: (config: any) => void) => { const config = JSON.parse(await readFile(file, 'utf8')); change(config); await writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 }); await chmod(file, 0o600); };
  assert.deepEqual((await live.reload()).changed, [], 'an unchanged file changes nothing');
  const credential = await token('producer-b');
  await write(config => { config.producers = [{ name: 'producer-b', principal: 'proof-runner-b', agentName: 'produce-b', kind: 'claude', credentialFile: credential }]; config.herdrWorkspace = 'wF'; config.autoMerge = false; config.run.intervalSeconds = 31; config.run.reviewerProfile = 'claude-reviewer'; });
  const adopted = await live.reload();
  assert.equal(adopted.refused, null);
  assert.deepEqual(adopted.changed, ['herdrWorkspace', 'producers', 'run.intervalSeconds', 'run.reviewerProfile']);
  assert.deepEqual([live.current.producers.map(profile => profile.name), live.current.herdrWorkspace, live.current.run.intervalSeconds], [['producer-b'], 'wF', 31]);
  // A change to what the loop is bound to is refused by name; every other change in the same write waits with it.
  await write(config => { config.url = 'https://elsewhere.example'; config.baseBranch = 'release'; config.autoMerge = true; });
  const refused = await live.reload();
  assert.match(refused.refused!, /master\.json changes baseBranch, url, which a running master loop is bound to; restart master run to adopt them/);
  assert.equal(live.current.url, 'https://graphyard.example');
  await writeFile(file, '{ not json', { mode: 0o600 });
  assert.match((await live.reload()).refused!, /could not be reloaded .*keeps the settings it last loaded/);
  assert.deepEqual(masterConfigChanges(initial, { ...initial, run: { ...initial.run, intervalSeconds: 30 } }), { changed: ['run.intervalSeconds'], bound: [] });

  // The coordination loop adopts configuration between cycles and records a standing refusal once.
  const directory = await temporaryDirectory('resilience-daemon');
  const coordinator = join(directory, 'coordinator.token'); await writeFile(coordinator, coordinatorToken, { mode: 0o600 });
  const manual = masterConfig(coordinator, {}), automatic = masterConfig(coordinator, { herdrWorkspace: 'wF' });
  const mergeable = work({ stage: 'merge', gates: [{ name: 'merge', passed: true, reasons: [] }] });
  const log: string[] = [];
  let cycles = 0;
  const reloads = [
    { config: manual, changed: [], refused: null, at: iso(0) },
    { config: automatic, changed: ['herdrWorkspace'], refused: null, at: iso(1000) },
    { config: automatic, changed: [], refused: '.graphyard/master.json changes url, which a running master loop is bound to; restart master run to adopt it', at: iso(2000) },
    { config: automatic, changed: [], refused: '.graphyard/master.json changes url, which a running master loop is bound to; restart master run to adopt it', at: iso(3000) },
  ];
  const state = loopState(manual);
  // Cycles are counted at the reload that opens each one, not per snapshot read.
  const effects = daemonEffects({ snapshot: async () => { if (cycles >= 4) process.emit('SIGUSR2' as NodeJS.Signals); return { work: [mergeable], now: iso(0) }; } }, log);
  const result = await runDaemon(manual, state, effects, { intervalMs: 5, identity: { pid: process.pid, host: 'machine-a' }, signals: ['SIGUSR2'], log: () => {}, reload: async () => reloads[Math.min(cycles++, reloads.length - 1)] });
  assert.equal(result.cycles.length, 4);
  const actions = Object.values(state.actions);
  assert.ok(actions.some(action => action.kind === 'config' && /Adopted .*herdrWorkspace/.test(action.detail)));
  assert.equal(actions.filter(action => action.kind === 'config' && action.state === 'failed' && /bound to; restart master run/.test(action.detail)).length, 1, 'a standing refusal is recorded once');
  assert.equal(state.config!.refused, reloads[3].refused);
  const noted = await noteConfigReload(loopState(manual), reloads[2], async () => {});
  assert.equal(noted[0].state, 'failed');

});

nodeTest('integration:master-profile-management — producer profiles can be replaced and removed, reviewer profiles removed, and status flags an unbound reviewer App', async () => {
  const { root, token } = await installedMaster('resilience', { input: { herdrWorkspace: 'w1V' } });
  const a = await token('producer-a'), b = await token('producer-b'), c = await token('producer-c');
  await saveProducerProfile(root, { name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'claude', credentialFile: a }, producerVerify('proof-runner'));
  await saveProducerProfile(root, { name: 'producer-b', principal: 'proof-runner-b', agentName: 'produce-b', kind: 'claude', credentialFile: b }, producerVerify('proof-runner-b'));
  // Replace keeps the name and re-verifies the credential against the new principal.
  await assert.rejects(replaceProducerProfile(root, { name: 'producer-a', principal: 'proof-runner-c', agentName: 'produce-c', kind: 'codex', credentialFile: c }, producerVerify('someone-else')), /does not match the profile principal/);
  await assert.rejects(replaceProducerProfile(root, { name: 'producer-a', principal: 'proof-runner-b', agentName: 'produce-c', kind: 'codex', credentialFile: c }, producerVerify('proof-runner-b')), /must be unique/);
  await assert.rejects(replaceProducerProfile(root, { name: 'missing', principal: 'proof-runner-c', agentName: 'produce-c', kind: 'codex', credentialFile: c }, producerVerify('proof-runner-c')), /Unknown producer profile missing; add it with master producer add/);
  const replaced = await replaceProducerProfile(root, { name: 'producer-a', principal: 'proof-runner-c', agentName: 'produce-c', kind: 'codex', credentialFile: c }, producerVerify('proof-runner-c'));
  assert.deepEqual([replaced.replaced, replaced.principal, replaced.agentName], ['producer-a', { from: 'proof-runner', to: 'proof-runner-c' }, { from: 'produce-a', to: 'produce-c' }]);
  assert.deepEqual((await loadMasterConfig(root)).producers.map(profile => [profile.name, profile.principal, profile.kind]), [['producer-a', 'proof-runner-c', 'codex'], ['producer-b', 'proof-runner-b', 'claude']]);
  const removed = await removeProducerProfile(root, 'producer-b');
  assert.deepEqual([removed.removed, removed.producers], ['producer-b', 1]);
  await assert.rejects(removeProducerProfile(root, 'producer-b'), /Unknown producer profile producer-b/);
  assert.match((await removeProducerProfile(root, 'producer-a')).next, /No producer profile remains/);

  // Reviewer profiles: removing the automatic one clears the setting that named it.
  await saveReviewerProfile(root, { name: 'claude-reviewer', agentName: 'review-claude-1', kind: 'claude' });
  await saveReviewerProfile(root, { name: 'cursor-reviewer', agentName: 'review-cursor-1', kind: 'cursor' });
  const file = join(root, '.graphyard/master.json'); const config = JSON.parse(await readFile(file, 'utf8')); config.run.reviewerProfile = 'claude-reviewer'; await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const reviewer = await removeReviewerProfile(root, 'claude-reviewer');
  assert.deepEqual([reviewer.removed, reviewer.clearedAutomatic, reviewer.automatic], ['claude-reviewer', true, 'cursor-reviewer']);
  assert.equal((await loadMasterConfig(root)).run.reviewerProfile, undefined);
  await assert.rejects(removeReviewerProfile(root, 'claude-reviewer'), /Unknown reviewer profile/);
  // The commands are part of the CLI and the guide.
  const help = await readFile(new URL('../src/cli/master.ts', import.meta.url), 'utf8');
  for (const command of ['lead producer add FILE | replace FILE | remove NAME', 'lead reviewer add FILE | remove NAME']) assert.ok(help.includes(command), `${command} is in CLI help`);
});

nodeTest('unit:master-restart-supervised — master restart goes through this install\'s active unit and reports its new MainPID, a stopped loop\'s process exits within its bound, and a holder outside the unit is named in status', async () => {
  const { restartMasterLoop, supervisingUnit, recordLockRefusal, readLockRefusal } = await import('../src/master/loop-restart.js');
  const { spawn } = await import('node:child_process');
  const unit = 'graphyard-master.service';
  // A fake user manager: the unit's state, and every command it was given.
  const systemd = (cliPath: string, state: { active: string; directory: string; mainPid: number; next?: number; reachable?: boolean; jobs?: string; command?: string }) => {
    const calls: string[][] = [];
    const systemctl = (args: string[]) => {
      calls.push(args);
      if (state.reachable === false) throw new Error('Failed to connect to bus: No medium found');
      if (args[0] === 'restart') state.mainPid = state.next ?? state.mainPid + 1;
      if (args[0] === 'list-jobs') return state.jobs ?? '';
      return args[0] === 'show' ? `LoadState=loaded\nActiveState=${state.active}\nMainPID=${state.mainPid}\nWorkingDirectory=${state.directory}\nExecStart={ path=/usr/bin/node ; argv[]=${state.command ?? `/usr/bin/node ${cliPath} master run`} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n` : '';
    };
    return { calls, systemctl };
  };
  const fixture = async (label: string) => {
    const { root } = await gitRepo({ label }), home = await temporaryDirectory(`${label}-home`);
    const launched = join(root, 'launched.txt'), cliPath = join(root, 'cli.mjs');
    await writeFile(cliPath, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(launched)}, process.argv.slice(2).join(' '));\n`);
    const config = { hostId: 'this-host', cliPath, repository: 'owner/project', run: { intervalSeconds: 20 } } as unknown as MasterConfig;
    return { root, home, launched, cliPath, config, host: { home } };
  };
  const exited = (child: ReturnType<typeof spawn>) => new Promise<number | null>(done => child.exitCode !== null || child.signalCode !== null ? done(child.exitCode) : child.once('exit', code => done(code)));

  // Four independent sub-cases, each with its own checkout, home directory, launcher marker and
  // child processes, so their 300 ms negative-spawn waits, detached launches and exitWhenStopped
  // subprocesses overlap without sharing mutable state.
  await Promise.all([
    (async () => {
      const { root, launched, cliPath, config, host } = await fixture('restart-active');
      // AC-1: an active unit rooted here is restarted through systemd; the loop holding the lock outside
      // it is stopped first, no detached `master run` is spawned, and the unit's new MainPID is reported.
      const outside = spawn('sleep', ['30']);
      const supervised = systemd(cliPath, { active: 'active', directory: root, mainPid: 4242, next: 5151 });
      const restarted = await restartMasterLoop(root, config, { pid: outside.pid!, host: 'this-host', heartbeatAt: new Date().toISOString() }, { systemctl: supervised.systemctl, host, platform: 'linux' });
      assert.equal(restarted.supervisor, unit); assert.equal(restarted.started, 5151); assert.equal(restarted.stopped, 4242); assert.equal(restarted.log, null);
      assert.deepEqual(restarted.unsupervised, { pid: outside.pid, result: 'stopped' });
      await exited(outside);
      assert.ok(supervised.calls.some(args => args.join(' ') === `restart ${unit}`), 'systemctl --user restart of the unit');
      await new Promise(done => setTimeout(done, 300));
      assert.equal(existsSync(launched), false, 'no detached master run is spawned beside the unit');
      // A unit waiting out its RestartSec (MainPID 0) is still the supervisor.
      assert.deepEqual(await supervisingUnit(root, config, { systemctl: systemd(cliPath, { active: 'activating', directory: root, mainPid: 0 }).systemctl, host, platform: 'linux' }), { unit, mainPid: 0 });
    })(),
    (async () => {
      const { root, launched, cliPath, config, host } = await fixture('restart-stopping');
      // A unit stopping on its way to a queued restart (deactivating), or down with a start or restart
      // job queued, is still the supervisor: master restart goes through it, never a detached run that
      // the queued restart's loop would then contend with for the lock.
      const stopping = systemd(cliPath, { active: 'deactivating', directory: root, mainPid: 6161, next: 7171, jobs: `812 ${unit} restart waiting\n` });
      const raced = await restartMasterLoop(root, config, null, { systemctl: stopping.systemctl, host, platform: 'linux' });
      assert.deepEqual({ supervisor: raced.supervisor, stopped: raced.stopped, started: raced.started, log: raced.log }, { supervisor: unit, stopped: 6161, started: 7171, log: null });
      assert.ok(stopping.calls.some(args => args.join(' ') === `restart ${unit}`), 'a deactivating unit is restarted through systemd');
      assert.deepEqual(await supervisingUnit(root, config, { systemctl: systemd(cliPath, { active: 'deactivating', directory: root, mainPid: 6161 }).systemctl, host, platform: 'linux' }), { unit, mainPid: 6161 }, 'deactivating with no job listed');
      for (const job of ['restart', 'start'])
        assert.deepEqual(await supervisingUnit(root, config, { systemctl: systemd(cliPath, { active: 'failed', directory: root, mainPid: 0, jobs: `90 ${unit} ${job} waiting\n` }).systemctl, host, platform: 'linux' }), { unit, mainPid: 0 }, `failed with a ${job} job queued`);
      await new Promise(done => setTimeout(done, 300));
      assert.equal(existsSync(launched), false, 'no detached master run beside a stopping unit');
    })(),
    (async () => {
      const { root, home, launched, cliPath, config, host } = await fixture('restart-detached');
      // Another checkout's unit, or no systemd: not this install's supervisor. This checkout's unit is,
      // whatever its active state (GY-3337): `systemctl restart` starts it, and a detached `master run`
      // beside an installed unit is the crash-looping fault this command exists to prevent.
      for (const state of [{ active: 'active', directory: home, mainPid: 9 }, { active: 'inactive', directory: root, mainPid: 0 }, { active: 'inactive', directory: root, mainPid: 0, jobs: `91 ${unit} stop waiting\n92 other.service restart waiting\n` }, { active: 'failed', directory: root, mainPid: 0 }])
        assert.deepEqual(await supervisingUnit(root, config, { systemctl: systemd(cliPath, { active: state.active, directory: state.directory, mainPid: state.mainPid, ...(state.jobs ? { jobs: state.jobs } : {}) }).systemctl, host, platform: 'linux' }),
          state.directory === root ? { unit, mainPid: state.mainPid } : null, JSON.stringify(state));
      assert.equal(await supervisingUnit(root, config, { systemctl: systemd(cliPath, { active: 'active', directory: root, mainPid: 9 }).systemctl, host, platform: 'win32' }), null);
      // A unit rooted here whose effective ExecStart (a drop-in override) no longer runs this install's
      // `master run` — another command, another executable or another CLI, even one ending in `master run` — is not the loop's supervisor.
      for (const command of ['/usr/bin/sleep infinity', `/usr/bin/node ${cliPath} master status`, '/bin/echo master run', `/bin/echo ${cliPath} master run`, `/usr/bin/node ${join(home, 'cli.mjs')} master run`, `/usr/bin/node ${cliPath} master run --once`])
        assert.equal(await supervisingUnit(root, config, { systemctl: systemd(cliPath, { active: 'active', directory: root, mainPid: 9, command }).systemctl, host, platform: 'linux' }), null, command);
      const echoing = systemd(cliPath, { active: 'active', directory: root, mainPid: 9, command: '/bin/echo master run' });
      assert.equal((await restartMasterLoop(root, config, null, { systemctl: echoing.systemctl, host, platform: 'linux' })).supervisor, null, 'a unit running another executable is never restarted as the loop');
      assert.ok(!echoing.calls.some(args => args[0] === 'restart'), 'no systemctl restart of a unit that would start no coordinator loop');
      await until(() => existsSync(launched), 'detached master run launches', 5_000, 20);
      assert.equal(await readFile(launched, 'utf8'), 'master run', 'it takes the detached restart instead'); await rm(launched);
      // The install's own Node, under any interpreter path, running its own CLI is the loop.
      assert.deepEqual(await supervisingUnit(root, config, { systemctl: systemd(cliPath, { active: 'active', directory: root, mainPid: 9, command: `/home/operator/.nvm/versions/node/v22.4.0/bin/node ${cliPath} master run` }).systemctl, host, platform: 'linux' }), { unit, mainPid: 9 });
      // An unreachable manager with this checkout's unit file installed refuses rather than spawn a second loop.
      const unreachable = systemd(cliPath, { active: 'active', directory: root, mainPid: 9, reachable: false });
      assert.equal(await supervisingUnit(root, config, { systemctl: unreachable.systemctl, host, platform: 'linux' }), null, 'no unit file: the detached restart stands');
      await mkdir(join(home, '.config/systemd/user'), { recursive: true });
      await writeFile(join(home, '.config/systemd/user', unit), `[Service]\nWorkingDirectory=${root}\nExecStart=node cli.mjs master run\n`);
      await assert.rejects(restartMasterLoop(root, config, null, { systemctl: unreachable.systemctl, host, platform: 'linux' }), /could not be asked about graphyard-master\.service.*systemctl --user restart graphyard-master\.service/);
      assert.equal(existsSync(launched), false);

      // Without a unit of this install — another checkout's unit is not it (GY-3337): the detached
      // restart, the loop is stopped and `master run` started detached.
      const loop = spawn('sleep', ['30']);
      const detached = await restartMasterLoop(root, config, { pid: loop.pid!, host: 'this-host', heartbeatAt: new Date().toISOString() }, { systemctl: systemd(cliPath, { active: 'active', directory: home, mainPid: 0 }).systemctl, host, platform: 'linux' });
      assert.equal(detached.supervisor, null); assert.equal(detached.stopped, loop.pid); assert.ok(detached.started && detached.log);
      await until(() => existsSync(launched), 'detached master run launches', 5_000, 20);
      assert.equal(await readFile(launched, 'utf8'), 'master run');

      // AC-3: a refused run records the holder.
      const lock = { pid: process.pid, host: 'this-host', heartbeatAt: new Date().toISOString(), startedAt: '2026-10-09T18:40:00.000Z' };
      await recordLockRefusal(root, lock); const refusal = await recordLockRefusal(root, lock);
      assert.equal(refusal.count, 2); assert.deepEqual(await readLockRefusal(root), refusal);
    })(),
    (async () => {
      // AC-2: a loop that was signalled exits within its stop bound though a handle would keep it alive,
      // and one that printed its stop summary exits after the grace.
      const { build } = await import('esbuild');
      const { symlink } = await import('node:fs/promises');
      const { pathToFileURL } = await import('node:url');
      const bundleDir = await temporaryDirectory('loop-restart-bundle');
      await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(bundleDir, 'node_modules'));
      const bundled = join(bundleDir, 'loop-restart.mjs');
      await build({ entryPoints: [fileURLToPath(new URL('../src/master/loop-restart.ts', import.meta.url))], outfile: bundled, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', logLevel: 'warning' });
      const module = pathToFileURL(bundled).href;
      const child = (body: string) => spawn(process.execPath, ['--input-type=module', '-e', `const { exitWhenStopped } = await import(${JSON.stringify(module)}); ${body} setInterval(() => {}, 1000); console.log('ready');`], { stdio: ['ignore', 'pipe', 'inherit'] });
      const ready = (childProcess: ReturnType<typeof spawn>) => new Promise<void>((done, fail) => {
        childProcess.stdout!.once('data', () => done());
        childProcess.once('exit', code => fail(new Error(`exitWhenStopped helper exited before ready (code ${code})`)));
      });
      await Promise.all([
        (async () => {
          const signalled = child(`exitWhenStopped(process, { boundMs: 50 }); process.on('SIGTERM', () => console.log('stopping'));`);
          await ready(signalled);
          const signalledAt = Date.now(); signalled.kill('SIGTERM');
          assert.equal(await exited(signalled), 0); assert.ok(Date.now() - signalledAt < 5_000, 'exited within the bound');
        })(),
        (async () => {
          const summarised = child(`exitWhenStopped(process, { graceMs: 25 }).stopped();`);
          await ready(summarised);
          assert.equal(await exited(summarised), 0);
        })(),
      ]);
    })(),
  ]);
});
});

test('integration:loop-missing-worktree — the loop survives a registered worktree whose path is missing or hidden, and the example unit does not hide proof worktrees', async () => {
  const { root, credentials } = await installedMaster('resilience', { input: { herdrWorkspace: 'wE' } });
  const outside = await temporaryDirectory('resilience-proof');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  const missing = join(outside, 'graphyard-proof-gy-69-missing'), hiddenParent = join(outside, 'private'), hidden = join(hiddenParent, 'graphyard-proof-gy-69-hidden');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', missing], { cwd: root });
  await mkdir(hiddenParent);
  execFileSync('git', ['worktree', 'add', '-q', '--detach', hidden], { cwd: root });
  await rm(missing, { recursive: true, force: true });
  await chmod(hiddenParent, 0o000);
  try {
    assert.match(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' }), /graphyard-proof-gy-69-missing/, 'git still registers the removed worktree');
    // Everything the loop reads at start and on every cycle resolves the worktree inventory.
    const config = await loadMasterConfig(root);
    assert.equal((await readDaemonState(root, config)).cycle, 0);
    assert.equal((await readDispatchCursor(root, config)).ticks, 0);
    await assertOutsideWorktrees(root, credentials, 'Credential directory');
    // A target inside an existing worktree is still refused.
    await assert.rejects(assertOutsideWorktrees(root, join(root, '.graphyard'), 'Credential directory'), /must be outside every worktree/);
  } finally { await chmod(hiddenParent, 0o700); }
  const unit = await readFile(new URL('../examples/master/graphyard-master.service', import.meta.url), 'utf8');
  assert.doesNotMatch(unit, /^PrivateTmp=yes/m, 'a private /tmp would hide every proof worktree from the loop');
  assert.match(unit, /^PrivateTmp=no$/m);
});

test('integration:role-scoped-harness-rules — worker, reviewer and producer sessions launch with their own role rules and never load the master\'s: a worker may push its branch, the master may not', async () => {
  // The plans: the master denies every push; a worker may push exactly its assigned branch.
  const input = { cliPath: launcher, repository: 'owner/project', baseBranch: 'main', credentialHome: '/home/x/.config/graphyard', credentialDirectories: ['/home/x/.config/graphyard/masters'] };
  const worker = sessionHarnessPlan({ ...input, role: 'worker', kind: 'claude', branch: 'graphyard/gy-69-4' });
  const reviewer = sessionHarnessPlan({ ...input, role: 'reviewer', kind: 'claude', pr: 69 });
  const producer = sessionHarnessPlan({ ...input, role: 'producer', kind: 'claude' });
  const rules = (plan: { allow: { rule: string }[]; deny: { rule: string }[] }, list: 'allow' | 'deny') => plan[list].map(entry => entry.rule);
  // Claude Code's Bash rule forms used here: `Bash(prefix:*)`, a `*` glob, or an exact command.
  const matches = (rule: string, command: string) => {
    const body = rule.match(/^Bash\((.*)\)$/)?.[1]; if (!body) return false;
    if (body.endsWith(':*')) return command === body.slice(0, -2) || command.startsWith(`${body.slice(0, -2)} `);
    return new RegExp(`^${body.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(command);
  };
  const denied = (deny: string[], command: string) => deny.some(rule => matches(rule, command));
  assert.ok(rules(worker, 'allow').includes('Bash(git push origin graphyard/gy-69-4)'));
  assert.equal(denied(rules(worker, 'deny'), 'git push origin graphyard/gy-69-4'), false, 'nothing in the worker rules blocks its own push');
  assert.equal(denied(rules(worker, 'deny'), 'git push origin main'), true);
  assert.equal(denied(rules(worker, 'deny'), 'git push --force origin graphyard/gy-69-4'), true);
  assert.equal(denied(rules(reviewer, 'deny'), 'git push origin graphyard/gy-69-4'), true);
  assert.equal(denied(rules(producer, 'deny'), 'git push origin graphyard/gy-69-4'), true);
  assert.ok(rules(reviewer, 'allow').includes(`Bash(node ${input.cliPath} review post:*)`));
  // The merge deny names merge endpoints, so a verdict body that mentions merging is not refused.
  assert.equal(denied(rules(reviewer, 'deny'), `node ${input.cliPath} review post --event APPROVE --body safe to merge`), false);
  assert.equal(denied(rules(reviewer, 'deny'), 'gh api --method POST repos/owner/project/pulls/69/reviews -f event=APPROVE -f body=safe'), true, 'a raw review call is denied (GY-1492)');
  for (const command of ['gh api --method PUT repos/owner/project/pulls/69/merge', 'gh api --method POST repos/owner/project/merges -f base=main', 'gh api graphql -f query=mutation{mergePullRequest}']) {
    for (const plan of [worker, reviewer, producer]) assert.equal(denied(rules(plan, 'deny'), command), true, `${command} stays denied`);
  }
  assert.equal(sessionHarnessPlan({ ...input, role: 'worker', kind: 'codex', branch: 'b' }).allow.length, 0, 'runtimes that do not read Claude settings get no generated rules');
  assert.throws(() => sessionHarnessPlan({ ...input, role: 'worker', kind: 'claude' }), /names the assigned branch/);

  const { root, credentials, token } = await installedMaster('resilience', { input: { herdrWorkspace: 'wE' } });
  const config = await loadMasterConfig(root);
  const master = masterHarness(root, config, 'claude');
  const masterDeny = rules(master, 'deny');
  assert.equal(denied(masterDeny, 'git push origin graphyard/gy-69-4'), true, 'the master cannot push');
  assert.equal(denied(masterDeny, `gh api --method POST repos/owner/project/pulls/69/reviews -f commit_id=${H} -f event=APPROVE`), true, 'the master cannot post a verdict');
  // An ancestor's settings also require isolation, even before this repository has its own.
  const inherited = await prepareSessionHarness(root, config, { role: 'producer', kind: 'claude', profile: 'p' });
  assert.deepEqual(inherited.args, await repositoryClaudeConfig(root) ? ['--setting-sources', 'user', '--settings', inherited.file] : []);
  // Install the master's rules where Claude Code loads them for every session under the repository.
  await writeHarnessPermissions(root, master, true);

  // Worker: launched under watch with only user settings plus its own file.
  {
    const credential = await token('worker');
    const profile: WorkerProfile = { name: 'claude-worker', principal: 'graphyard-claude-1', agentName: 'engineering-claude-1', mode: 'launch', kind: 'claude', credentialFile: credential, agentArgs: [], approvals: 'auto', environment: {} };
    const worker = recordedRuns();
    await dispatchWork(root, work({ stage: 'ready', submission: null, candidate: null, observation: null, gates: [{ name: 'ready', passed: true, reasons: [] }] }), profile,
      { prepare: async () => ({ epoch: 4, path: join(root, 'assigned'), base: 'c'.repeat(40), branch: 'graphyard/gy-69-4' }), release: async () => {}, headless: worker.exec, probe: fleet() });
    const workerFile = sessionHarnessFile(root, 'worker', 'claude-worker');
    const [run] = worker.runs;
    // GY-93: the one-task run loads only user settings plus its own file; its request opens with the
    // launch authorization a role file would carry, then the work itself (GY-3259).
    assert.equal(run!.runtime, 'claude');
    assert.deepEqual(run!.args.slice(run!.args.indexOf('--setting-sources'), run!.args.indexOf('--setting-sources') + 4), ['--setting-sources', 'user', '--settings', workerFile]);
    assert.ok(run!.request.includes(launchAuthorization.replace(/\s+/g, ' ')), 'the launch authorization leads the request'); assert.match(run!.request, /Implement GY-69: /);
    const workerSettings = JSON.parse(await readFile(workerFile, 'utf8'));
    assert.ok(workerSettings.permissions.allow.includes('Bash(git push origin graphyard/gy-69-4)'));
    assert.equal(denied(workerSettings.permissions.deny, 'git push origin graphyard/gy-69-4'), false, 'the only deny rules the worker loads cannot block its push');
    const blocking = masterDeny.filter(rule => matches(rule, 'git push origin graphyard/gy-69-4'));
    assert.deepEqual(blocking, ['Bash(git push:*)']);
    for (const rule of blocking) assert.equal(workerSettings.permissions.deny.includes(rule), false, `the master's ${rule} never reaches the worker`);
    assert.ok(workerSettings.permissions.deny.some((rule: string) => rule.startsWith('Read(') && rule.includes(credentials)), 'credentials stay unreadable');
    assert.deepEqual(workerSettings.permissions.allow, workerHarnessPlan({ cliPath: launcher, branch: 'graphyard/gy-69-4', baseBranch: 'main', credentialHome: credentials }).allow.map(entry => entry.rule), 'the worker role file carries the worker rules the worktree gets');

    // Reviewer: its own file allows exactly the verdict the master's rules deny.
    await saveReviewerProfile(root, { name: 'claude-reviewer', agentName: 'review-claude-1', kind: 'claude' });
    const reviewCalls: string[][] = []; let reviewArgs: string[] = [];
    await launchReview(root, work(), 'claude-reviewer', [], new Date().toISOString(), { headless: (command, args, options) => { reviewArgs = args; return pendingHeadless(command, args, options); }, headlessStartupMs: 0, run: herdr(reviewCalls), probe: fleet(), registerLaunch });
    const reviewerFile = sessionHarnessFile(root, 'reviewer', 'claude-reviewer');
    assert.equal(reviewCalls.some(args => args[0] === 'pane'), false);
    assert.equal(reviewArgs[reviewArgs.indexOf('--permission-mode') + 1], 'bypassPermissions');
    assert.equal(reviewArgs[reviewArgs.indexOf('--settings') + 1], reviewerFile);
    assert.match(reviewArgs.at(-1)!, /You are the independent Mainworks reviewer/);
    const reviewerSettings = JSON.parse(await readFile(reviewerFile, 'utf8'));
    assert.ok(reviewerSettings.permissions.allow.includes(`Bash(node ${config.cliPath} review post:*)`));
    assert.equal(denied(reviewerSettings.permissions.deny, `node ${config.cliPath} review post --event APPROVE`), false, 'the master deny on review calls cannot block the reviewer');
    assert.equal(denied(reviewerSettings.permissions.deny, 'git push origin main'), true);

    // Producer: likewise, with its own evidence command.
    const producerCredential = await token('producer');
    await saveProducerProfile(root, { name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'claude', credentialFile: producerCredential }, producerVerify('proof-runner'));
    const item = requested();
    const produceCalls: string[][] = [];
    await launchProducer(root, item, item.autoDispatch!.producers[0], (await loadMasterConfig(root)).producers[0], [], new Date().toISOString(), { run: herdr(produceCalls), probe: fleet() });
    const producerFile = sessionHarnessFile(root, 'producer', 'producer-a');
    const typedProduce = expandTypedCommand(produceCalls[1][3]);
    assert.deepEqual(typedProduce.args.slice(-7, -3), ['--setting-sources', 'user', '--settings', producerFile]);
    assert.match(typedProduce.args.at(-1)!, /^You are an independent Mainworks proof producer/, 'the request is the positional prompt (GY-93)');
    const producerSettings = JSON.parse(await readFile(producerFile, 'utf8'));
    assert.ok(producerSettings.permissions.allow.includes(`Bash(node ${launcher} evidence:*)`));
    assert.ok(producerSettings.permissions.deny.includes('Bash(git push:*)'));
    // Each file lives under the ignored .graphyard directory, never in a worktree it is launched for.
    for (const file of [workerFile, reviewerFile, producerFile]) assert.ok(file.startsWith(join(root, '.graphyard/harness/')));
  }
  // A runtime that does not read Claude settings is launched with its profile arguments unchanged.
  await saveReviewerProfile(root, { name: 'cursor-reviewer', agentName: 'review-cursor-1', kind: 'cursor' });
  const ledger = await readReviewLedger(root); ledger.reviews = []; await saveReviewLedger(root, ledger);
  const cursorCalls: string[][] = []; let cursorArgs: string[] = [];
  await launchReview(root, work(), 'cursor-reviewer', [], new Date().toISOString(), { headless: (command, args, options) => { cursorArgs = args; return pendingHeadless(command, args, options); }, headlessStartupMs: 0, run: herdr(cursorCalls), probe: fleet('cursor'), registerLaunch });
  assert.equal(cursorCalls.some(args => args[0] === 'pane'), false);
  assert.deepEqual(cursorArgs.slice(0, -1), ['--force', '--trust', '-p', '--output-format', 'json']);
  assert.ok(cursorArgs.at(-1)!.startsWith(`${autonomyContract} You are the independent Mainworks reviewer`));

});

test('unit:autonomous-session-prompts — reviewer, producer and worker sessions are told to decide and act on their own, and one that ends waiting on input is recorded as failed with the reason', async () => {
  const config = loopConfig({ credentialFile: '/outside/masters/c.token', cliPath: launcher, hostId: 'h', masterAgentName: 'm' });
  const binding = { key: 'GY-69', id: 'work-69', pr: 69, sha: H, baseSha: B, policyRevision: 1, author: 'implementer', branch: 'graphyard/gy-69-1', group: 'unit' as const, proofs: ['unit:autonomous-session-prompts'], requestId: 'r' };
  const prompts = { reviewer: reviewPrompt(config, binding), producer: producerPrompt(config, binding, { principal: 'proof-runner' }), worker: workerPrompt(config, { key: 'GY-69', title: 'Resilience' }, { principal: 'graphyard-claude-1' }, 4) };
  for (const fragment of ['Decide and act on your own', 'Never stop to ask a human for confirmation', 'never end your turn with a question', 'never offer a menu of options', 'naming the exact command that was blocked and its error', 'A session that ends waiting on input is recorded as failed']) assert.ok(prompts.producer.includes(fragment), `the producer prompt states: ${fragment}`);
  // GY-3489: the worker brief states autonomy once, positively.
  assert.ok(prompts.worker.includes('You decide and act on your own; end with complete or a recorded blocker naming the command and its error'), 'the worker prompt states autonomy');
  for (const fragment of ['Decide and act on your own', 'post exactly one verdict, APPROVE or REQUEST_CHANGES', 'Never ask a human for confirmation or end waiting on input', 'mistyped or nonexistent exploratory path or guessed command is not itself an operational blocker', 'then retry the authorized read', 'necessary input remains unavailable through authorized equivalent reads', 'genuine permission, identity, binding or runtime failure prevents judging it', 'name the necessary command and its error, then stop', 'Do not blanket-ignore errors', 'Record a genuine blocker as one review posted with --event COMMENT', 'After posting, stop']) {
    assert.ok(prompts.reviewer.includes(fragment), `the reviewer prompt states: ${fragment}`);
  }
  assert.doesNotMatch(prompts.reviewer, /If a command you need is refused or cannot succeed/);
  assert.match(prompts.producer, /submit pass or fail evidence for every proof of the group/); assert.match(prompts.producer, /submit that proof as result fail/);
  assert.ok(prompts.worker.includes(`node ${launcher} blocked GY-69 4 REASON`), 'the worker prompt names its blocked command');
  assert.equal(autonomousSession('x', 'y').startsWith('Decide and act on your own: x.'), true);

  // A producer or reviewer session Herdr reports blocked is recorded failed with that reason.
  const { root, token } = await installedMaster('resilience', { input: { herdrWorkspace: 'wE' } });
  const credential = await token('producer');
  await saveProducerProfile(root, { name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'claude', agentArgs: ['--setting-sources', 'user'], credentialFile: credential, concurrency: 1 }, producerVerify('proof-runner'));
  const master = await loadMasterConfig(root);
  const item = requested();
  await launchProducer(root, item, item.autoDispatch!.producers[0], master.producers[0], [], new Date().toISOString(), { run: herdr([]), probe: fleet() });
  const { agentName: producerName, requestedAt: producerAt } = (await readProducerLedger(root)).producers[0];
  const started = Date.parse(producerAt);
  const blocked = [{ name: producerName, pane_id: 'pane-1', agent_status: 'blocked' }];
  await reconcileProducers(root, master, [item], blocked, { run: herdr([]), now: () => new Date(started + 1000) });
  const producer: ProducerRecord = (await reconcileProducers(root, master, [item], blocked, { run: herdr([]), now: () => new Date(started + 1000 + producerIdleGraceMs) })).producers[0];
  assert.equal(producer.state, 'failed');
  assert.match(producer.resolution!, /ended waiting on input \(Herdr reports it blocked\) instead of deciding on its own/);

  await saveReviewerProfile(root, { name: 'claude-reviewer', agentName: 'review-claude-1', kind: 'claude', agentArgs: ['--setting-sources', 'user'] });
  await launchReview(root, work(), 'claude-reviewer', [], new Date().toISOString(), { headlessStartupMs: 0, run: herdr([]), probe: fleet(), registerLaunch, requestId: 'review-request' });
  const { agentName: reviewName, requestedAt: reviewAt } = (await readReviewLedger(root)).reviews[0];
  const reviewStart = Date.parse(reviewAt);
  const reviewAgents = [{ name: reviewName, pane_id: 'pane-1', agent_status: 'blocked' }];
  const pending = await reconcileReviews(root, master, { run: herdr([]), observe: () => null, work: [work()], agents: reviewAgents, now: () => new Date(reviewStart + 1000) });
  assert.equal(pending.reviews[0].state, 'pending', 'a grace period first');
  const review: ReviewRecord = (await reconcileReviews(root, master, { run: herdr([]), observe: () => null, work: [work()], agents: reviewAgents, now: () => new Date(reviewStart + 1000 + reviewIdleGraceMs) })).reviews[0];
  assert.equal(review.state, 'failed'); assert.equal(review.attempt, 1);
  assert.match(review.resolution!, /the reviewer session ended waiting on input \(Herdr reports it blocked\) instead of deciding on its own, without a verdict/);
  // A session Herdr cannot read is never judged finished.
  const reviewLedger = await readReviewLedger(root); reviewLedger.reviews[0] = { ...reviewLedger.reviews[0], state: 'pending', idleSince: undefined, closedAt: undefined, resolution: undefined };
  await saveReviewLedger(root, reviewLedger);
  const blind = await reconcileReviews(root, master, { run: herdr([]), observe: () => null, work: [work()], agents: null, now: () => new Date(reviewStart + 10 * 60_000) });
  assert.equal(blind.reviews[0].state, 'pending'); assert.equal(blind.reviews[0].idleSince, undefined);
});

test('unit:master-early-stop — a stop signal received during the loop\'s startup ends it before any cycle, and a startup that fails leaves no listener', async () => {
  const directory = await temporaryDirectory('early-stop');
  const coordinator = join(directory, 'coordinator.token'); await writeFile(coordinator, coordinatorToken, { mode: 0o600 });
  const master = masterConfig(coordinator);
  const listeners = () => process.listenerCount('SIGUSR2');
  const before = listeners();
  // The supervisor's SIGTERM arrives while startup awaits its first cursor write, before any cycle:
  // the loop records it and runs no cycle, reads no snapshot, dispatches nothing, and logs its stop.
  let snapshots = 0, persisted = 0;
  const log: string[] = [];
  const effects = daemonEffects({ persist: async () => { if (persisted++ === 0) process.emit('SIGUSR2' as NodeJS.Signals); }, snapshot: async () => { snapshots++; return { work: [], now: iso(0) }; } });
  // A loop that missed the early stop would cycle and wait for one: the backstop stops it, so a regression fails here rather than hangs.
  const backstop = setTimeout(() => process.emit('SIGUSR2' as NodeJS.Signals), 5_000);
  const result = await runDaemon(master, loopState(master), effects, { intervalMs: 60_000, identity: { pid: process.pid, host: 'machine-a' }, signals: ['SIGUSR2'], log: line => log.push(line) }).finally(() => clearTimeout(backstop));
  assert.equal(result.stopped, true); assert.equal(result.cycles.length, 0, 'no cycle runs after a stop received during startup'); assert.equal(snapshots, 0);
  assert.ok(log.some(line => /stopping: left/.test(line)), 'an orderly stop is logged');
  assert.equal(listeners(), before, 'the stop listener is removed');
  // A startup refused on another host's live loop lock rejects and leaves no listener behind.
  const held = loopState(master); held.lock = { pid: process.pid + 1, host: 'machine-b', heartbeatAt: new Date().toISOString() } as any;
  await assert.rejects(runDaemon(master, held, daemonEffects(), { intervalMs: 60_000, identity: { pid: process.pid, host: 'machine-a' }, signals: ['SIGUSR2'], log: () => {} }), /Another Mainworks master loop holds/);
  assert.equal(listeners(), before, 'a failed startup removes its listener');
});
