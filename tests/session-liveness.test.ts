import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import type { Observation, Principal, Work } from '../src/model.js';
import {
  attachCommand, boundHeads, endedRuntimeStates,
  sessionLiveness, sessionRole, sessionVanishGraceMs, supersededSession,
  type RuntimeSession, type SessionHandle,
} from '../src/model/sessions.js';
import { runtimeEndedStates } from '../src/harness.js';
import { runtimeAdapters } from '../src/master/runtimes.js';
import { closureHandle, launchedSessionHandle, reconcileSessionLiveness, sessionHandleKey } from '../src/dispatch/session-sweep.js';
import { dispatchEffects, type DispatchEffects } from '../src/dispatch/effects.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { sessionAgentName } from '../src/master/profiles.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { selectAccount } from '../src/master/environments.js';
import { launchGraceMs } from '../src/model/registry.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { lifecycle } from './helpers/work-lifecycle.js';
// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { itemObservation } from './helpers/observation-fixture.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// Time-bomb allowance (GY-1694): boundAt 2026-09-01 is config fixture and the 2026-09-21 instants are explicit past now/at arguments; the Date.now()-relative offsets (tomorrow, over) move with the wall clock.

/**
 * GY-113: a session was recorded as running until something ended it, so a session that crashed,
 * was killed, or whose runtime dropped it stayed recorded as running for good — and every reader
 * believed the record, including the launcher's own busy check, which is why a dead session held
 * its role slot until a person noticed.
 *
 * Each test that produces a proof is named for it, so acceptance evidence maps to one executed case
 * per proof: integration:dead-session-reconciled, integration:slot-released-on-death,
 * integration:superseded-session-closed and
 * manual:session-liveness-docs-review.
 *
 * The dispatcher under test is the one `master run` builds; only the launchers and the runtime
 * inventory each tick reads are stubbed, because a runtime that no longer reports a session is
 * exactly the input the sweep exists to read.
 */

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
const coordinator: Principal = { id: 'executor-a', role: 'coordinator' };
const producer: Principal = { id: 'ci-runner', role: 'producer', proofs: ['integration:session-liveness'] };
const PROOF = 'integration:session-liveness';
const head = 'a'.repeat(40), base = 'b'.repeat(40), nextHead = 'd'.repeat(40), mergeSha = 'c'.repeat(40);
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);

let store: Store, engine: Engine;
useTestStore('session-liveness', { principals: [operator, worker, coordinator, producer] }, ctx => { ({ store, engine } = ctx); });

const reload = async (item: Work | string) => (await store.list()).find(entry => entry.id === (typeof item === 'string' ? item : item.id))!;
let sequence = 0;
/** An item whose only proof is a manual one no producer may run, so its candidate raises a review request and no producer request. */
const reviewOnly = { criteria: [{ id: 'AC-1', text: 'Read it', proofs: ['manual:by-hand', 'e2e:fixture'] }] };
const submitted = (overrides: Record<string, unknown> = {}) => lifecycle(engine, operator, { type: 'chore',  title: `Session liveness ${++sequence}`, criteria: [{ id: 'AC-1', text: 'Proven', proofs: [PROOF, 'e2e:fixture'] }], ...overrides }, { claim: worker, submit: {} });

const fleetConfig = loopConfig({
  credentialFile: '/outside/master.token', cliPath: '/outside/graphyard.mjs', githubAppId: 15368, hostId: 'host-1', masterAgentName: 'm', herdrWorkspace: 'wF',
  workers: [{ name: 'claude-worker', principal: worker.id, agentName: 'work-claude', mode: 'launch', kind: 'claude', credentialFile: '/outside/worker.token', approvals: 'auto' }],
  reviewer: { appId: 4242, installationId: 99, slug: 'graphyard-reviewer', credentialFile: '/outside/reviewer.json', boundAt: '2026-09-01T00:00:00.000Z' },
  // Concurrency 1 declared: the automatic profile's unset concurrency reads as automaticReviewerConcurrency (GY-1072), and these tests are about one slot.
  reviewers: [{ name: 'claude-reviewer', agentName: 'review-claude', kind: 'claude', approvals: 'auto', concurrency: 1 }],
  producers: [{ name: 'claude-producer', principal: producer.id, agentName: 'proof-claude', kind: 'claude', credentialFile: '/outside/producer.token', approvals: 'auto' }],
  run: { reviewerProfile: 'claude-reviewer' },
});

/**
 * The dispatcher `master run` builds, reached through the coordinator mutation the loop passes it,
 * with only the outside world stubbed: the runtime inventory, the ledger reconciliations and the
 * two launchers. `agents` is a live closure, so a test kills a session by taking it out of the list.
 */
function dispatcher(items: () => Promise<Work[]>, runtime: () => RuntimeSession[] | null, now: () => number = Date.now, overrides: Partial<DispatchEffects> = {}): DispatchEffects {
  const production = dispatchEffects('/outside', () => fleetConfig, {
    // The tick reads its clock from the snapshot the control plane answered with, so a test that
    // moves time past the grace moves it here.
    snapshot: async () => ({ work: await items(), now: new Date(now()).toISOString() }),
    mutate: async (path: string, body: unknown) => {
      const [, id, command] = path.split('/');
      return engine.execute(coordinator, command as any, id, body, randomUUID());
    },
    run: () => { throw new Error('this test reaches no launcher of its own'); },
  });
  return {
    ...production,
    // GY-3030: production reads the host's session inventory (session-inventory.ts); this test's runtime listing stands in for it through `agents`.
    inventory: undefined,
    agents: () => runtime() as any,
    credentials: async profiles => Object.fromEntries(profiles.map(profile => [profile.name, { available: true, reason: null }])),
    reconcileReviews: async () => ({ reviews: [] }),
    reconcileProducers: async () => ({ producers: [] }),
    launchReview: async () => ({ pane: 'pane-review' }),
    launchProducer: async () => ({ pane: 'pane-proof' }),
    persist: async () => {},
    ...overrides,
  };
}

/**
 * Work delivered the way production reaches it — an authorized, verified, independently observed
 * merge — while a review session it launched is still running. The handle is recorded before the
 * merge, because a delivered item accepts no new one: what is under test is that the record of a
 * session the item outran can still be closed.
 */
async function delivered(sessionId: string) {
  let item = await submitted();
  const approved = (overrides: Partial<Observation> = {}): Observation => ({ ...itemObservation(item, head, base, overrides), reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }] });
  item = await engine.observe(item.id, (await reload(item)).revision, approved());
  await engine.execute(coordinator, 'session', item.id, { id: sessionId, kind: 'review', runtime: 'claude', host: 'host-1', agentName: 'review-claude',
    pane: `pane-${sessionId}`, role: 'review', head, subject: `${item.key}: review ${head.slice(0, 12)}`, state: 'running' }, randomUUID());
  item = await engine.execute(producer, 'evidence', item.id, { proof: PROOF, sha: head, baseSha: base, policyRevision: 1, result: 'pass', executed: 5, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } }, randomUUID());
  item = await engine.observe(item.id, (await reload(item)).revision, approved());
  await delay(5); const mergedAt = ((await store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date).toISOString(); await delay(5);
  // GY-2010: delivered as production delivers it, by the merge writer's ledger records.
  return deliverThroughLedger(engine, item.id, sha40('de11'), mergedAt);
}

const running = async (item: Work) => (await reload(item)).sessions!.filter(handle => handle.state === 'running');
const handleOf = async (item: Work, id: string) => (await reload(item)).sessions!.find(handle => handle.id === id)!;

// ---- AC-1: the record is reconciled against the runtime ---------------------------------------

test('integration:dead-session-reconciled — a session the runtime no longer reports is closed with an outcome naming that it vanished, by a sweep on a bounded interval rather than by anything reporting in', async () => {
  const item = await submitted();
  // A coordination session, so nothing but liveness decides it: recorded running, with the runtime
  // coordinates its launcher registered — the pane it holds and the runtime's own name for it.
  const handle = { id: 'coordination-1', kind: 'coordination' as const, runtime: 'claude', host: 'host-1', workspace: 'wF',
    agentName: 'watch-claude', pane: 'pane-77', attach: 'herdr pane attach pane-77 --workspace wF',
    transcript: '/home/agent/.claude/coordination.jsonl', subject: `${item.key}: shepherding the candidate`, state: 'running' as const };
  await engine.execute(coordinator, 'session', item.id, handle, randomUUID());
  assert.equal((await handleOf(item, handle.id)).state, 'running');
  assert.equal((await handleOf(item, handle.id)).agentName, 'watch-claude', 'the launcher registered the name the runtime listing is matched against');

  // One cursor across the ticks, as the loop keeps one: what a sweep observed about the runtime is
  // what the next sweep measures its grace against.
  const cursor = emptyDispatchCursor(fleetConfig);
  const snapshot = async () => [await reload(item)];
  const key = sessionHandleKey(item.id, handle.id);

  // While the runtime reports the pane, the record is believed: the sweep closes nothing.
  const listed: RuntimeSession[] = [{ name: 'watch-claude', pane_id: 'pane-77', agent_status: 'working' }];
  const effects = dispatcher(snapshot, () => listed);
  const before = await runDispatchTick(fleetConfig, cursor, effects);

  assert.deepEqual(before.closed, [], 'a live session is not touched');
  assert.deepEqual(cursor.sessionMisses, {}, 'and the runtime reported it, so nothing is missing');
  assert.equal((await handleOf(item, handle.id)).state, 'running');

  // A session sitting at its prompt is live, whatever Herdr calls it. `done` is the at-prompt state
  // a headless fleet sees most — the same underlying state as `idle`, differing only in whether
  // somebody focused the tab — and closing its handle would take the attach command away at the
  // one moment somebody needs it.
  for (const state of ['done', 'idle', 'blocked']) {
    const at = () => Date.now() + 86_400_000;
    listed[0] = { name: 'watch-claude', pane_id: 'pane-77', agent_status: state };
    const tick = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => listed, at), at);
    assert.deepEqual(tick.closed, [], `a session reported ${state} is waiting at its prompt, however long it has waited`);
  }
  listed[0] = { name: 'watch-claude', pane_id: 'pane-77', agent_status: 'working' };

  // The session dies: its pane is gone from the runtime's listing. Nothing reports that — a session
  // that died reports nothing, which is the whole reason this is a sweep — and the record stands
  // until the sweep contradicts it.
  listed.length = 0;
  const young = await runDispatchTick(fleetConfig, cursor, effects);
  assert.deepEqual(young.closed, [], 'a handle younger than the grace is left alone; its runtime may simply not have listed it yet');
  assert.deepEqual(Object.keys(cursor.sessionMisses), [key], 'the sweep records the first tick that missed it');

  // One listing that comes back short is not a death: the runtime reports the pane again, the
  // grace starts over, and a sweep a day later still finds a live session.
  listed.push({ name: 'watch-claude', pane_id: 'pane-77', agent_status: 'working' });
  const tomorrow = () => Date.now() + 86_400_000;
  const recovered = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => listed, tomorrow), tomorrow);
  assert.deepEqual(recovered.closed, [], 'a session the runtime reports again is not gone, whatever the last tick missed');
  assert.deepEqual(cursor.sessionMisses, {}, 'and it is no longer missing, so the grace is counted afresh');

  // Gone for good this time. Past the grace, on the next sweep, and within the bound the loop
  // declares: the record closes.
  listed.length = 0;
  const missedAt = Date.parse((await handleOf(item, handle.id)).updatedAt) + 1000;
  const missed = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => listed, () => missedAt), () => missedAt);
  assert.deepEqual(missed.closed, [], 'the sweep that first misses it closes nothing');
  const late = new Date(missedAt + sessionVanishGraceMs + 1000);
  const swept = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => listed, () => late.getTime()), () => late.getTime());
  assert.equal(swept.closed.length, 1, `the sweep closed one record; it closed ${JSON.stringify(swept.closed)}`);
  assert.deepEqual([swept.closed[0].key, swept.closed[0].id, swept.closed[0].cause], [item.key, handle.id, 'vanished']);
  assert.deepEqual(swept.closeFailures, []);

  const closed = await handleOf(item, handle.id);
  assert.equal(closed.state, 'finished', 'the record no longer says running');
  assert.ok(closed.endedAt, 'and it carries when it ended');
  assert.match(closed.outcome!, /^vanished: the claude runtime on host-1 has not reported pane pane-77 for \d+s/, 'the outcome names that it vanished');
  assert.match(closed.outcome!, /after its last observed activity at/);
  assert.equal(attachCommand(closed), 'host-1:/home/agent/.claude/coordination.jsonl', 'and a closed session still links its transcript');

  // The sweep is idempotent.
  const againAt = () => late.getTime() + 60_000;
  const again = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => listed, againAt), againAt);
  assert.deepEqual(again.closed, [], 'a record already closed is not closed twice');
  assert.deepEqual(cursor.sessionMisses, {}, 'and a closed handle is no longer tracked as missing');

  // The rule, directly: an unreadable runtime is never evidence that a session is gone, a handle
  // with no coordinate has nothing to be reconciled against, and neither is a handle this host's
  // runtime was never asked about.
  const live = { pane: 'pane-77', agentName: 'watch-claude', runtime: 'claude', host: 'host-1' };
  assert.equal(sessionLiveness(live, null), 'unknown');
  assert.equal(sessionLiveness({ pane: null, agentName: null, runtime: 'claude', host: 'host-1' }, []), 'unreconciled');
  assert.equal(sessionLiveness(live, []), 'vanished');
  assert.equal(sessionLiveness(live, [], runtimeEndedStates, 'host-1'), 'vanished');
  assert.equal(sessionLiveness(live, [], runtimeEndedStates, 'host-2'), 'unknown', 'this loop never asked the runtime on the host that launched it');
  assert.equal(sessionLiveness(live, [{ pane_id: 'pane-77', agent_status: 'killed' }]), 'ended');
  assert.equal(sessionLiveness(live, [{ pane_id: 'pane-77', agent_status: 'done' }]), 'live', 'a session waiting at a prompt still holds its pane');
  assert.equal(sessionLiveness(live, [{ pane_id: 'pane-77', agent_status: 'blocked' }]), 'live');
  assert.equal(sessionLiveness(live, [{ pane_id: 'pane-77', agent_status: 'idle' }]), 'live');
  const unreadable = reconcileSessionLiveness(await store.list(), null, new Date(late.getTime() + 86_400_000));
  assert.deepEqual(unreadable.closures.filter(closure => closure.cause === 'vanished'), [], 'an unreadable runtime would otherwise close every session on the graph at once');
  // The terminal vocabulary is the runtime's own, none of the at-prompt states are in it, and
  // Muse's names are not Claude's.
  assert.deepEqual([...runtimeEndedStates('unknown-runtime')], [...endedRuntimeStates]);
  assert.ok(runtimeEndedStates('muse').includes('terminated') && !endedRuntimeStates.includes('terminated'));
  assert.ok(runtimeAdapters().some(adapter => adapter.kind === 'muse' && adapter.endedStates));

  // A handle another host launched is left to that host's loop, however long this one has not
  // reported it: the slot it holds is that host's to free.
  await engine.execute(coordinator, 'session', item.id, { ...handle, id: 'coordination-elsewhere', host: 'host-2', pane: 'pane-99' }, randomUUID());
  const day = new Date(late.getTime() + 86_400_000);
  const foreignMisses = { [sessionHandleKey(item.id, 'coordination-elsewhere')]: late.toISOString() };
  const foreign = reconcileSessionLiveness([await reload(item)], [], day, { states: runtimeEndedStates, hostId: 'host-1', missing: foreignMisses });
  assert.deepEqual(foreign.closures, [], 'host-1 never asked the runtime on host-2');
  assert.deepEqual(foreign.missing, {}, 'and does not track a handle it cannot judge');
  const owner = reconcileSessionLiveness([await reload(item)], [], day, { states: runtimeEndedStates, hostId: 'host-2', missing: foreignMisses });
  assert.deepEqual(owner.closures.map(closure => [closure.id, closure.cause]), [['coordination-elsewhere', 'vanished']], 'the host that launched it closes it');
  await engine.execute(coordinator, 'session', item.id, { ...handle, id: 'coordination-elsewhere', host: 'host-2', pane: 'pane-99', state: 'finished', outcome: 'closed by its own host' }, randomUUID());

  // A runtime that still lists the session but reports it over is the same closure, said
  // differently — and only a runtime that reports exits at all has such a state to report.
  await engine.execute(coordinator, 'session', item.id, { ...handle, id: 'coordination-2', runtime: 'muse', pane: 'pane-78' }, randomUUID());
  const over = new Date(Date.now() + sessionVanishGraceMs + 1000);
  const listing = [{ name: 'watch-claude', pane_id: 'pane-78', agent_status: 'terminated' }];
  const ended = reconcileSessionLiveness([await reload(item)], listing, over, { states: runtimeEndedStates, hostId: 'host-1' });
  assert.deepEqual(ended.closures.map(closure => [closure.id, closure.cause]), [['coordination-2', 'ended']]);
  assert.match(ended.closures[0].outcome, /reports pane pane-78 as terminated, so the session is over/);
  assert.deepEqual(closureHandle(ended.closures[0]), { id: 'coordination-2', kind: 'coordination', runtime: 'muse', host: 'host-1', subject: handle.subject, state: 'finished', outcome: ended.closures[0].outcome });
  const atPrompt = reconcileSessionLiveness([await reload(item)], [{ name: 'watch-claude', pane_id: 'pane-78', agent_status: 'done' }], over, { states: runtimeEndedStates, hostId: 'host-1' });
  assert.deepEqual(atPrompt.closures, [], 'and a session the runtime still lists at its prompt is closed by nothing');
});

// ---- AC-2: a role slot is never held by a session that is not live ----------------------------

test('integration:slot-released-on-death — the role slot a dead session held in the control-plane registry is released by reconciled liveness, so a request refused for the busy slot launches once the session holding it dies', async () => {
  // An item whose candidate needs a review and no producer session, so this test is about one slot.
  const held = await submitted(reviewOnly);
  await engine.observe(held.id, (await reload(held)).revision, itemObservation(await reload(held), head, base));
  const item = await reload(held);
  const review = item.autoDispatch!.review!;
  assert.equal(review.state, 'requested', 'the control plane asked for a review of this head');
  assert.deepEqual(item.autoDispatch!.producers, [], 'and asked for no producer session, so one slot is the whole story');

  // GY-3030: the control-plane registry is the only slot authority. Its reviewer role runs one
  // session at a time, and a session it granted is recorded on another item, whose own candidate
  // asks for nothing, and is still reported by the runtime: the one slot is taken.
  const other = await submitted(reviewOnly);
  await engine.observe(other.id, (await reload(other)).revision, itemObservation(await reload(other), head, base, { reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }] }));
  assert.equal((await reload(other)).autoDispatch?.review ?? null, null, 'nothing is requested for the item the busy session sits on');
  const fleet = registryFixture('host-1', ['claude'], ['reviewer'], 1);
  const granted = await fleet.client.select({ role: 'reviewer', host: 'host-1', work: other.key, group: null, principal: null, observations: [] });
  const busySession = granted.session!.id;
  const busy = launchedSessionHandle('review', { ...review, id: 'review-elsewhere' }, `${other.key}: review elsewhere`, 'host-1', { pane: 'pane-90', agentName: 'review-claude' }, 'claude', 'wF');
  await engine.execute(coordinator, 'session', other.id, busy, randomUUID());
  assert.equal((await handleOf(other, 'review-elsewhere')).agentName, 'review-claude', 'the handle carries the runtime name and pane its session runs under');

  // The launcher takes its slot from the registry; the review ledger names the registry session the busy review runs under.
  const profile = fleetConfig.reviewers[0];
  const ledger = [{ id: 'busy-record', key: other.key, sha: head, profile: profile.name, agentName: 'review-claude', pane: 'pane-90', session: busySession, state: 'pending', requestId: 'review-elsewhere', requestedAt: new Date().toISOString() }];
  const overrides: Partial<DispatchEffects> = {
    reconcileReviews: async () => ({ reviews: ledger }) as never,
    launchReview: async work => { await selectAccount(fleetConfig, 'reviewer', profile, { ...fleet.probe, work: work.key }); return { pane: 'pane-review' }; },
    registry: () => fleet.client.document(),
    endRegistrySession: (session, reason) => fleet.client.end(session.id, reason),
  };
  const listed: RuntimeSession[] = [{ name: 'review-claude', pane_id: 'pane-90', agent_status: 'working' }];
  const snapshot = async () => [await reload(item), await reload(other)];
  // One cursor across the ticks, as the loop keeps one.
  const cursor = emptyDispatchCursor(fleetConfig);
  const refused = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => listed, Date.now, overrides));
  assert.deepEqual(refused.launched, [], 'nothing launched while a live session holds the registry slot');
  const wait = refused.waiting.find(entry => entry.kind === 'review' && entry.work === item.key);
  assert.match(wait!.reason, /waits for a reviewer slot.*concurrency limit/, `the request waits on the limit; it waited on ${JSON.stringify(refused.waiting)}`);

  // The registry session alone holds the slot, even when this host's runtime has not listed the
  // session: inside the launch grace nothing is judged, and the handle is not judged dead either.
  const unlisted = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => [], Date.now, overrides));
  assert.deepEqual(unlisted.launched, [], 'a session the runtime has not listed yet still holds its slot inside the grace');
  assert.deepEqual([unlisted.closed, unlisted.registryClosed], [[], []], 'and is not judged dead for it');
  assert.deepEqual(Object.keys(cursor.sessionMisses), [sessionHandleKey(other.id, 'review-elsewhere')],
    'the sweep only notes that the runtime did not report it, for the next sweep to measure the grace against');

  // The session is killed. Past both graces the sweep closes its record and notes the registry
  // session's missing pane; the next tick ends that registry session and launches the request that
  // was refused for its slot — no hand-ended session, no operator in between.
  const after = new Date(Math.max(Date.parse((await handleOf(other, 'review-elsewhere')).updatedAt) + sessionVanishGraceMs, Date.parse(granted.session!.selectedAt) + launchGraceMs) + 1000);
  const dead = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => [], () => after.getTime(), overrides), () => after.getTime());
  assert.deepEqual(dead.closed.map(closure => [closure.key, closure.id, closure.cause]), [[other.key, 'review-elsewhere', 'vanished']]);
  assert.equal((await handleOf(other, 'review-elsewhere')).state, 'finished');
  assert.match((await handleOf(other, 'review-elsewhere')).outcome!, /vanished/);
  assert.deepEqual([dead.registryClosed, Object.keys(cursor.registryMisses)], [[], [busySession]], 'one missing listing of its pane ends no registry session');
  const nextAt = () => after.getTime() + 1000;
  const launched = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => [], nextAt, overrides), nextAt);
  assert.deepEqual(launched.registryClosed?.map(entry => [entry.work, entry.id, entry.pane]), [[other.key, busySession, 'pane-90']], 'the second consecutive miss ends the dead session\'s registry slot');
  assert.deepEqual(launched.launched.map(entry => [entry.kind, entry.work, entry.profile]), [['review', item.key, 'claude-reviewer']],
    `the next request for that role launched rather than being refused; the tick waited on ${JSON.stringify(launched.waiting)}`);

  // And the freshly launched session now holds the slot itself, in the registry and under the name the launcher gave it.
  const fresh = (await running(item)).find(handle => handle.kind === 'review')!;
  assert.deepEqual([fresh.agentName, fresh.role, fresh.head], [sessionAgentName(profile, { id: review.id, requestId: review.id }), 'review', review.sha]);
  assert.deepEqual(fleet.sessions().filter(session => !session.endedAt).map(session => [session.role, session.work]), [['reviewer', item.key]]);
  const againAt = () => after.getTime() + 2000;
  const busyAgain = await runDispatchTick(fleetConfig, cursor, dispatcher(snapshot, () => [{ name: fresh.agentName!, pane_id: 'pane-review', agent_status: 'working' }], againAt, overrides), againAt);
  assert.deepEqual(busyAgain.launched, [], 'and a second launch for the same role waits on it');
});

// ---- AC-3: a session bound to something that moved on is ended --------------------------------

test('integration:superseded-session-closed — a review or proof session for a candidate that merged, a superseded head, or an item returned to a worker is closed with the reason, and one item never holds two live sessions for the same role and head', async () => {
  const at = new Date('2026-09-21T12:00:00.000Z');
  const sessionOn = async (item: Work, id: string, kind: 'review' | 'proof', sha: string, group?: 'integration') =>
    engine.execute(coordinator, 'session', item.id, {
      id, kind, runtime: 'claude', host: 'host-1', agentName: `${kind}-claude`, pane: `pane-${id}`,
      role: group ? `proof:${group}` : kind, head: sha, subject: `${item.key}: ${kind} ${sha.slice(0, 12)}`, state: 'running' as const,
    }, randomUUID());
  // The runtime still reports every one of these panes: supersession is the item's judgment, not
  // the runtime's, so a session that is alive and well is closed all the same.
  const alive = (item: Work) => (item.sessions ?? []).filter(handle => handle.state === 'running')
    .map(handle => ({ name: handle.agentName!, pane_id: handle.pane!, agent_status: 'working' }));

  // 1. The candidate merged. Nothing the session produces can bind a candidate any more.
  let merged = await submitted();
  await engine.observe(merged.id, (await reload(merged)).revision, itemObservation(await reload(merged), head, base));
  await sessionOn(await reload(merged), 'review-merged', 'review', head);
  merged = await reload(merged);
  await engine.observe(merged.id, merged.revision, { ...itemObservation(merged, head, base), merged: true, mergeSha, mergedAt: at.toISOString() });
  merged = await reload(merged);
  const mergedClosures = reconcileSessionLiveness([merged], alive(merged), at, { states: runtimeEndedStates, hostId: 'host-1' }).closures;
  assert.equal(mergedClosures.length, 1, `exactly one closure; got ${JSON.stringify(mergedClosures)}`);
  assert.equal(mergedClosures[0].cause, 'superseded');
  assert.match(mergedClosures[0].outcome, new RegExp(`^superseded: the candidate it was bound to merged as ${mergeSha.slice(0, 12)}$`));

  // 2. A superseded head. The item observed a new candidate, so the session reads a commit nobody
  //    is waiting for; the reason names the head it held and the head that replaced it.
  let moved = await submitted();
  await engine.observe(moved.id, (await reload(moved)).revision, itemObservation(await reload(moved), head, base));
  await sessionOn(await reload(moved), 'proof-old-head', 'proof', head, 'integration');
  moved = await reload(moved);
  await engine.observe(moved.id, moved.revision, itemObservation(moved, nextHead, base));
  moved = await reload(moved);
  assert.deepEqual(boundHeads(moved), [nextHead], 'the item holds one head, and it is not the one the session was launched for');
  const movedClosures = reconcileSessionLiveness([moved], alive(moved), at, { states: runtimeEndedStates, hostId: 'host-1' }).closures;
  assert.equal(movedClosures.length, 1, `exactly one closure; got ${JSON.stringify(movedClosures)}`);
  assert.deepEqual([movedClosures[0].cause, movedClosures[0].role], ['superseded', 'proof:integration']);
  assert.equal(movedClosures[0].outcome, `superseded: head ${head.slice(0, 12)} was superseded by ${nextHead.slice(0, 12)}`);

  // 3. The item went back to a worker. A session reading the old head is over whatever it is doing.
  let returned = await submitted();
  await engine.observe(returned.id, (await reload(returned)).revision, itemObservation(await reload(returned), head, base));
  await sessionOn(await reload(returned), 'review-returned', 'review', head);
  returned = await engine.execute(operator, 'rework', (await reload(returned)).id, { reason: 'the finding needs a new head', previousWorkerStopped: true }, randomUUID());
  returned = await engine.execute(worker, 'claim', returned.id, {}, randomUUID());
  assert.ok(returned.lease && returned.reworkRequested, 'the item is held by a worker again');
  const returnedClosures = reconcileSessionLiveness([returned], alive(returned), at, { states: runtimeEndedStates, hostId: 'host-1' }).closures;
  assert.equal(returnedClosures.length, 1, `exactly one closure; got ${JSON.stringify(returnedClosures)}`);
  assert.equal(returnedClosures[0].cause, 'superseded');
  assert.equal(returnedClosures[0].outcome, `superseded: ${returned.key} was returned to a worker for rework, so the next candidate is requested afresh`);
  // A live worker lease says the same thing once the rework flag is cleared by the next submission.
  const reclaimed = { ...structuredClone(returned), reworkRequested: false } as Work;
  assert.match(supersededSession(reclaimed, { kind: 'proof', head }, at)!, new RegExp(`^${returned.key} was returned to a worker \\(${worker.id} holds epoch ${returned.lease!.epoch}`));
  // An implementation session is never superseded here: its lease decides what it may still do,
  // and ending its handle would take the attach command away from a worker being stopped.
  assert.equal(supersededSession(returned, { kind: 'implementation', head }, at), null);

  // The loop writes each of those back through the coordinator mutation it already holds.
  const items = [merged, moved, returned].map(item => item.id);
  const tick = await runDispatchTick(fleetConfig, emptyDispatchCursor(fleetConfig),
    dispatcher(async () => Promise.all(items.map(id => reload(id))), () => [...alive(merged), ...alive(moved), ...alive(returned)], () => at.getTime()), () => at.getTime());
  assert.deepEqual(tick.closed.map(closure => closure.id).sort(), ['proof-old-head', 'review-merged', 'review-returned']);
  assert.ok(tick.closed.every(closure => closure.cause === 'superseded'));
  // A fresh review the new head of `moved` requests may launch beside them; none of the superseded sessions is left running.
  for (const id of items) assert.deepEqual((await running(await reload(id))).filter(handle => ['proof-old-head', 'review-merged', 'review-returned'].includes(handle.id)), [], `nothing superseded is left running on ${id}`);
  const stored = await handleOf(await reload(items[0]), 'review-merged');
  assert.deepEqual([stored.state, stored.role, stored.head], ['finished', 'review', head]);
  assert.match(stored.outcome!, /^superseded: the candidate it was bound to merged/);

  // And one item holds one live session per role and head: a second review of the same head
  // supersedes the first, while a second proof *group* on that head is its own slot and stands.
  let doubled = await submitted();
  await engine.observe(doubled.id, (await reload(doubled)).revision, itemObservation(await reload(doubled), head, base));
  await sessionOn(await reload(doubled), 'review-first', 'review', head);
  await sessionOn(await reload(doubled), 'proof-integration', 'proof', head, 'integration');
  await sessionOn(await reload(doubled), 'review-second', 'review', head);
  doubled = await reload(doubled);
  const duplicates = reconcileSessionLiveness([doubled], alive(doubled), at, { states: runtimeEndedStates, hostId: 'host-1' }).closures;
  assert.deepEqual(duplicates.map(closure => [closure.id, closure.cause]), [['review-first', 'duplicate']],
    `only the older session for the doubled slot closes; got ${JSON.stringify(duplicates)}`);
  assert.equal(duplicates[0].outcome, `superseded: session review-second holds the same role (review) on head ${head.slice(0, 12)}, and one item holds one live session per role and head`);
  assert.equal(sessionRole({ kind: 'proof', role: 'proof:integration' }), 'proof:integration');
  assert.equal(sessionRole({ kind: 'review', role: null }), 'review', 'a handle with no registered slot occupies the one its kind names');
  // Two implementation handles under one attempt are the worker's own record of its sessions, not
  // a doubled slot: an implementation session is no more collapsed here than it is superseded
  // above, because its lease is what says which attempt may still act.
  const attempt = (id: string): SessionHandle => ({ ...structuredClone(doubled.sessions!.find(handle => handle.id === 'review-first')!), id, kind: 'implementation', role: null, state: 'running' });
  const attempts = { ...structuredClone(doubled), sessions: [attempt('impl-first'), attempt('impl-second')] } as Work;
  assert.deepEqual(reconcileSessionLiveness([attempts], alive(attempts), at, { states: runtimeEndedStates, hostId: 'host-1' }).closures, [],
    'an implementation handle is never closed as a duplicate of another attempt session');

  // A delivered item is the largest population of stale `running` records there is: a review or a
  // proof session is usually still running when its candidate merges. Delivery makes an item's
  // decisions immutable, and closing a handle is not a decision — it binds no candidate, decides
  // no gate and ends no lease — so the sweep's closure is written back like any other. A refusal
  // here would leave the record running for good and retry every tick, which is the exact
  // condition GY-113 exists to end.
  const landed = await delivered('review-delivered');
  assert.equal(landed.stage, 'done', `the item is delivered; it is ${landed.stage}`);
  assert.equal((await handleOf(landed, 'review-delivered')).state, 'running', 'and it carried a running review session across the merge');
  const deliveredSweep = reconcileSessionLiveness([landed], alive(landed), at, { states: runtimeEndedStates, hostId: 'host-1' });
  assert.deepEqual(deliveredSweep.closures.map(closure => [closure.id, closure.cause]), [['review-delivered', 'superseded']]);
  assert.equal(deliveredSweep.closures[0].outcome, `superseded: ${landed.key} was delivered, so nothing this session produces can bind a candidate`);
  const deliveredTick = await runDispatchTick(fleetConfig, emptyDispatchCursor(fleetConfig),
    dispatcher(async () => [await reload(landed)], () => alive(landed), () => at.getTime()), () => at.getTime());
  assert.deepEqual(deliveredTick.closeFailures, [], 'the closure is written back, not refused as a mutation of delivered work');
  assert.deepEqual(deliveredTick.closed.map(closure => closure.id), ['review-delivered']);
  const settled = await handleOf(landed, 'review-delivered');
  assert.equal(settled.state, 'finished', 'the record on the delivered item is closed, which is what AC-3 asks for');
  assert.match(settled.outcome!, /was delivered, so nothing this session produces can bind a candidate$/);
  assert.equal((await reload(landed)).stage, 'done', 'and the delivery itself is untouched');
  assert.deepEqual((await reload(landed)).violations, [], 'no gate was re-judged by the closure');
  const quiet = await runDispatchTick(fleetConfig, emptyDispatchCursor(fleetConfig),
    dispatcher(async () => [await reload(landed)], () => alive(landed), () => at.getTime()), () => at.getTime());
  assert.deepEqual([quiet.closed, quiet.closeFailures], [[], []], 'and the next tick has nothing left to say about it');
  // Every other write a delivered item refuses is refused as before: only the closure of a handle
  // it already carries passes, and only as a closure.
  await assert.rejects(engine.execute(coordinator, 'session', landed.id, { id: 'review-after-delivery', kind: 'review', runtime: 'claude', host: 'host-1', subject: 'a new session on delivered work', state: 'running' }, randomUUID()),
    /Delivered work is immutable/, 'no new session may be recorded on a delivered item');
  await assert.rejects(engine.execute(coordinator, 'session', landed.id, { id: 'review-delivered', kind: 'review', runtime: 'claude', host: 'host-1', subject: 'reopened', state: 'running' }, randomUUID()),
    /Delivered work is immutable/, 'and a closed handle cannot be reopened to hold a slot again');
});
