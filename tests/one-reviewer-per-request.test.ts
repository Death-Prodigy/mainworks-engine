import { type HeadlessExec } from '../src/headless-session.js';
import { loopStateClient, loopStateContext } from '../src/loop-state.js';
import { storedLoopState } from '../src/server/loop-state.js';
import { endRun, liveRuns } from '../src/runner/registry.js';
import { runRecord } from '../src/runner/types.js';
import { launchReview } from './helpers/pending-review.js';
import { until } from './helpers/until.js';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Observation, Principal, Work } from '../src/model.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { openReviewConflict, reconcileReviewConflict } from '../src/model/review-conflict.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { sessionAgentName } from '../src/master/profiles.js';
import { type HerdrAgent } from '../src/master/herdr.js';
import { readReviewLedger, reconcileReviews, reviewCommand, saveReviewerProfile, updateReviewLedger, type ReviewRecord } from '../src/reviewer.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick, type DispatchTick } from '../src/dispatch/tick.js';
import { type DispatchEffects } from '../src/dispatch/effects.js';
import { neededRework, standingVerdict } from '../src/daemon/rework.js';
import { startedAtOnce } from './helpers/launch-shell.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { hostMemoryVariable } from '../src/master/host-memory.js';
// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { workFixture } from './helpers/work-fixture.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { observationFixture } from './helpers/observation-fixture.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// Time-bomb allowance (GY-1694): the 2026-09-22 review submittedAt instants only order verdicts; items, requests and observations are stamped with new Date().

// GY-124: one review request yields one reviewer session and one verdict. Each test is named for
// the proof it produces: unit:one-reviewer-per-request and integration:conflicting-verdicts-surfaced.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const H = sha40('c1'), B = sha40('b1');
const reviewer = 'graphyard-reviewer[bot]';

function work(overrides: Partial<Work> = {}): Work {
  const candidate = { sha: H, baseSha: B, pr: 119, branch: 'graphyard/gy-114-1', author: 'implementer' };
  return workFixture({ id: 'work-114', key: 'GY-114', title: 'Supervisor install', priority: 0,
    criteria: [{ id: 'AC-1', text: 'Review', proofs: ['unit:x'] }], policy: { checks: [], review: true } as never, stage: 'review', revision: 7, policyRevision: 3, epoch: 1,
    workspaces: [{ host: 'h', path: '/w/gy-114', branch: 'graphyard/gy-114-1', epoch: 1, owner: 'implementer' }], candidate, submission: { epoch: 1, pr: 119 },
    observation: observationFixture(candidate), gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }], ...overrides });
}

/**
 * The review records every ledger write has left, kept in write order (GY-3663). The headless stub
 * reads it at the instant its runtime starts: a ledger read from the stub raced the launcher, which
 * clears `launching` once the runtime has had its startup observation window, so a loaded host read
 * too late. On a loaded ledger, the first read after each runtime start takes longer than that startup.
 */
const pinnedStartupMs = 50;
type Ledger = { written: Map<string, ReviewRecord>; started: () => void; loaded: boolean };
function mirrored<T>(body: (ledger: Ledger) => Promise<T>, loaded = false) {
  const written = new Map<string, ReviewRecord>();
  let slow = false;
  const started = () => { slow = loaded; };
  return loopStateContext.run(scope => {
    const client = storedLoopState(store, { id: 'fixture-coordinator', role: 'coordinator' }, scope);
    return {
      read: async kind => { if (slow) { slow = false; await new Promise(done => setTimeout(done, pinnedStartupMs + 50)); } return client.read(kind); },
      write: async (kind, records, removed = [], migrate) => {
        await client.write(kind, records, removed, migrate);
        if (kind !== 'reviews') return;
        for (const id of removed) written.delete(id);
        for (const record of records) written.set(String(record.id), structuredClone(record) as ReviewRecord);
      },
    };
  }, () => body({ written, started, loaded }));
}

/** A master with two reviewer profiles — the two runtimes the incident launched. */
async function reviewerMaster(ledger: Ledger, slot = '1') {
  const { root, git } = await gitRepo({ label: `gy124-${slot}` }), credentials = await temporaryDirectory(`gy124-cred-${slot}`);
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const coordinator = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
  await setupMaster(root, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'wE' }, coordinator as typeof fetch);
  const agentNames = [`review-claude-${slot}`, `review-second-${slot}`] as const;
  await saveReviewerProfile(root, { name: 'claude-reviewer', agentName: agentNames[0], kind: 'claude' });
  await saveReviewerProfile(root, { name: 'second-reviewer', agentName: agentNames[1], kind: 'claude' });
  const loaded = await loadMasterConfig(root);
  // Herdr, stubbed: every tab created and every runtime started is logged, and at the moment a
  // runtime starts the ledger on disk is read, so the test sees what a reconciler would see then.
  const log = { tabs: [] as string[], started: [] as { pane: string; recorded: ReviewRecord[] }[] };
  let panes = 0;
  const run = async (_command: string, args: string[]) => {
    if (args[0] === 'pane' && args[1] === 'run') {
      const ledger = await readReviewLedger(root);
      log.started.push({ pane: args[2], recorded: ledger.reviews });
    }
    if (args[0] === 'tab' && args[1] === 'create') { const pane = `pane-${++panes}`; log.tabs.push(pane); return JSON.stringify({ result: { root_pane: { pane_id: pane, tab_id: `tab-${panes}` } } }); }
    return startedAtOnce(args) ?? JSON.stringify({ result: args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {} });
  };
  const headless: HeadlessExec = (_command, _args, options) => {
    ledger.started();
    log.tabs.push(options.run); log.started.push({ pane: options.run, recorded: [...ledger.written.values()] });
    return new Promise(() => {});
  };
  const registerLaunch = async () => ({ launch: 'fixture-launch' });
  return { root, credentials, loaded, agentNames, startupMs: ledger.loaded ? pinnedStartupMs : 0, run, headless, registerLaunch, log };
}

type Launcher = 'cycle' | 'dispatcher';
/**
 * The orders the two launchers can reach the ledger lock in, each driven explicitly rather than by
 * wall-clock (GY-1111): one launcher reserves first and the other arrives while it is still
 * launching (its record `launching`), or once its runtime has started; or both are released at once
 * and the lock alone picks. Whichever wins, exactly one session and one record result.
 */
const interleavings: { name: string; first: Launcher | null; at?: 'launching' | 'started' }[] = [
  { name: 'cycle reserves, dispatcher arrives while it launches', first: 'cycle', at: 'launching' },
  { name: 'cycle starts its runtime, then the dispatcher arrives', first: 'cycle', at: 'started' },
  { name: 'dispatcher reserves, cycle arrives while it launches', first: 'dispatcher', at: 'launching' },
  { name: 'dispatcher starts its runtime, then the cycle arrives', first: 'dispatcher', at: 'started' },
  { name: 'both released at once, the ledger lock picks', first: null },
];
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

/**
 * Two dispatch ticks launch for one request — the cycle's with the configured reviewer profile, the
 * dispatcher's with the other — each held at the door of launchReview until the interleaving lets it
 * in. Every launcher's own outcome is recorded where it calls launchReview: a tick settles a refusal
 * as one of its refused requests, so its return alone cannot say whether it launched or stood down.
 */
async function race(master: Awaited<ReturnType<typeof reviewerMaster>>, order: (typeof interleavings)[number]) {
  await updateReviewLedger(master.root, current => { current.reviews = []; });
  const nowIso = new Date().toISOString();
  for (const entry of liveRuns()) {
    if (master.agentNames.some(prefix => entry.name === prefix || entry.name.startsWith(`${prefix}-`))) {
      entry.run.cancel('race reset');
      endRun(entry.name, runRecord('claude', { events: [] }, null, nowIso, nowIso));
    }
  }
  master.log.tabs.length = 0; master.log.started.length = 0;
  // Both ticks launch their configured reviewer profile; the dispatcher's is wired to the second
  // one, as the incident's two sessions ran two runtimes.
  const { loaded } = master;
  const config = { ...loaded, run: { ...loaded.run, reviewerProfile: 'claude-reviewer' } };
  // GY-3030: the registry is the only authority for the reviewer's slot; both launchers ask one
  // registry, fresh for each race, so the session the winner holds never carries into the next.
  const fleet = registryFixture(loaded.hostId, ['claude'], ['reviewer']).probe;
  // A review is requested only once the head's mechanical proofs pass (GY-115): prove it first.
  const item = work({ evidence: [{ id: 'evidence-1', proof: 'unit:x', sha: H, baseSha: B, policyRevision: 3, producer: 'ci-runner', trusted: true, result: 'pass', executed: 3, skipped: 0, at: new Date().toISOString() }] } as Partial<Work>);
  reconcileAutoDispatch(item, [item], new Date());
  const request = item.autoDispatch!.review!;
  const agents: HerdrAgent[] = [];
  const other = (who: Launcher): Launcher => who === 'cycle' ? 'dispatcher' : 'cycle';
  const door = { cycle: deferred(), dispatcher: deferred() }, arrived = { cycle: deferred(), dispatcher: deferred() }, minting = { cycle: deferred(), dispatcher: deferred() }, settled = { cycle: deferred(), dispatcher: deferred() };
  const outcomes: Partial<Record<Launcher, { launched: boolean; error?: string }>> = {};
  // A token is minted after the reservation is written and before any tab exists: holding the first
  // launcher there keeps its record `launching` while the second one is let in.
  const registerLaunch = (who: Launcher) => async () => { minting[who].resolve(); if (order.at === 'launching' && order.first === who) await settled[other(who)].promise; return master.registerLaunch(); };
  const launch = (who: Launcher, profile: string) => (work: Work, dispatch: { id: string }, herdr: { name?: string }[], observedAt: string) => {
    arrived[who].resolve();
    return door[who].promise
      .then(() => launchReview(master.root, work, profile, herdr, observedAt, { run: master.run, headless: master.headless, headlessStartupMs: master.startupMs, probe: fleet, registerLaunch: registerLaunch(who), requestId: dispatch.id, verificationMaps: async () => [], sessionHost: async () => null }))
      .then(result => { outcomes[who] = { launched: true }; settled[who].resolve(); return result; }, error => { outcomes[who] = { launched: false, error: error.message }; settled[who].resolve(); throw error; });
  };
  // A dispatch tick, launching through the real launcher with WHO's profile.
  const effects = (who: Launcher): DispatchEffects => ({
    snapshot: async () => ({ work: [item], now: new Date().toISOString() }), agents: () => agents,
    credentials: async profiles => Object.fromEntries(profiles.map(profile => [profile.name, { available: true, reason: null }])),
    reconcileReviews: async () => ({ reviews: (await readReviewLedger(master.root)).reviews }), reconcileProducers: async () => ({ producers: [] }),
    launchReview: (work, dispatch, profile, herdr, observedAt) => launch(who, profile.name)(work, dispatch, herdr, observedAt),
    launchProducer: async () => { throw new Error('no producer is under test'); }, persist: async () => {},
  });
  const second = { ...config, run: { ...config.run, reviewerProfile: 'second-reviewer' } };
  const both = Promise.allSettled([runDispatchTick(config, emptyDispatchCursor(config), effects('cycle')), runDispatchTick(second, emptyDispatchCursor(second), effects('dispatcher'))]);
  await Promise.all([arrived.cycle.promise, arrived.dispatcher.promise]);
  if (!order.first) { door.cycle.resolve(); door.dispatcher.resolve(); }
  else {
    door[order.first].resolve();
    // A first launcher that fails before it mints settles instead: the race goes on and its assertions name the failure, rather than waiting forever.
    await Promise.race([(order.at === 'launching' ? minting : settled)[order.first].promise, settled[order.first].promise]);
    door[other(order.first)].resolve();
  }
  const [tick, dispatched] = await both;
  return { config, item, request, agents, outcomes, tick, dispatched };
}

/** One race's verdict: one session, one record reserved before its runtime started, and the other launcher stood down. */
async function assertOneSession(master: Awaited<ReturnType<typeof reviewerMaster>>, order: (typeof interleavings)[number], result: Awaited<ReturnType<typeof race>>) {
  const { outcomes, tick, dispatched, request } = result;
  const seen = `${order.name}: ${JSON.stringify(outcomes)}`;
  assert.equal(tick.status, 'fulfilled', seen);
  // Neither tick fails for the race: it launched, or it stood down for the session that did.
  assert.equal(dispatched.status, 'fulfilled', `${seen} ${dispatched.status === 'rejected' ? (dispatched.reason as Error).message : ''}`);
  assert.equal(master.log.tabs.length, 1, `one headless run for one request, got ${master.log.tabs.length} — ${seen}`);
  assert.equal(master.log.started.length, 1, `one runtime started — ${seen}`);
  const launched = (['cycle', 'dispatcher'] as const).filter(who => outcomes[who]?.launched);
  assert.equal(launched.length, 1, `one launcher launched — ${seen}`);
  const [winner] = launched, loser = winner === 'cycle' ? 'dispatcher' : 'cycle';
  if (order.first) assert.equal(winner, order.first, seen);
  // The other launcher reached launchReview and was refused there: neither launcher stood down without the other launching.
  assert.equal(outcomes[loser]?.launched, false, `the other launcher stood down — ${seen}`);
  assert.match(outcomes[loser]!.error!, /one review request is answered by one session/, seen);
  if (order.at) assert.match(outcomes[loser]!.error!, order.at === 'launching' ? /is already being launched/ : /is already pending/, seen);
  const ledger = await readReviewLedger(master.root);
  assert.equal(ledger.reviews.length, 1, `one record for one session — ${seen}`);
  const [record] = ledger.reviews;
  assert.deepEqual([record.requestId, record.state, record.pane, record.launching, record.attempt], [request.id, 'pending', null, undefined, 1], seen);
  assert.equal(record.profile, winner === 'cycle' ? 'claude-reviewer' : 'second-reviewer', seen);
  // Each tick reports what it did: the winner's its launch, the other's none.
  const ticks = { cycle: (tick as PromiseFulfilledResult<DispatchTick>).value, dispatcher: (dispatched as PromiseFulfilledResult<DispatchTick>).value };
  assert.equal(ticks[winner].launched.length, 1, seen);
  assert.equal(ticks[loser].launched.length, 0, seen);
  // The record existed, as a reservation for this very session, before its runtime was started.
  const atStart = master.log.started[0].recorded;
  assert.equal(atStart.length, 1); assert.equal(atStart[0].id, record.id); assert.equal(atStart[0].launching, true); assert.equal(atStart[0].requestId, request.id);
  return record;
}

test('unit:one-reviewer-per-request — the cycle step and the dispatcher launching for the same request in one tick start one session with one record, recorded before its runtime starts', async () => {
  await mirrored(async ledger => {
    const [, master] = await Promise.all([sessionProviderContract(), reviewerMaster(ledger)]);
    // GY-1111: the dispatcher losing used to read as "both stood down" — its refusal is settled as its
    // result (GY-1090), not thrown — so each launcher's outcome is now read where it launches, and
    // every order the two can reach the ledger in is driven explicitly.
    let last!: Awaited<ReturnType<typeof race>>, record!: ReviewRecord;
    for (const order of interleavings) { last = await race(master, order); record = await assertOneSession(master, order, last); }
    const { item, request, agents } = last;

    // `master review`, the third launcher, is refused for the same request while the session is pending.
    await assert.rejects(reviewCommand(master.root, ['GY-114', 'second-reviewer'], { work: [item], now: new Date().toISOString() }, agents, { run: master.run, headless: master.headless, registerLaunch: master.registerLaunch }), /already pending on c1fffff/);
    assert.equal(master.log.tabs.length, 1);

    // A Herdr session serving the request refuses a launch even when the ledger has no pending
    // record for it — here the settled record whose pane Herdr could not close.
    await updateReviewLedger(master.root, current => { current.reviews = current.reviews.map(entry => ({ ...entry, state: 'failed' as const, closeFailure: 'Herdr could not close pane' })); });
    await assert.rejects(launchReview(master.root, item, 'second-reviewer', [{ name: record.agentName }], new Date().toISOString(), { run: master.run, headless: master.headless, registerLaunch: master.registerLaunch, requestId: request.id }),
      new RegExp(`Reviewer session ${record.agentName} is already visible in Herdr for GY-114 review request ${request.id}`));
    // So does a session a multi-session profile named for the request, with no record at all.
    await updateReviewLedger(master.root, current => { current.reviews = []; });
    await saveReviewerProfile(master.root, { name: 'many-reviewer', agentName: 'review-many', kind: 'claude', concurrency: 3 });
    const derived = sessionAgentName({ agentName: 'review-many', concurrency: 3 }, { id: request.id, requestId: request.id, attempt: 2 });
    await assert.rejects(launchReview(master.root, item, 'second-reviewer', [{ name: derived }], new Date().toISOString(), { run: master.run, headless: master.headless, registerLaunch: master.registerLaunch, requestId: request.id }),
      new RegExp(`Reviewer session ${derived} is already visible in Herdr`));
    assert.equal(master.log.tabs.length, 1, 'no refused launch created a tab');

    // A reservation whose launcher died mid-launch is failed by reconciliation once it is stale,
    // and a reconciliation never drops a record a launcher reserved while it was running.
    const stale: ReviewRecord = { ...record, id: randomUUID(), state: 'pending', launching: true, pane: null, requestedAt: new Date(Date.now() - 11 * 60_000).toISOString() };
    const running: ReviewRecord = { ...record, id: randomUUID(), state: 'pending', pane: 'pane-running', agentName: 'review-claude-1' };
    // The dead launcher's row predates GY-3990's reservations (written verbatim), so the running session's own reserves the head.
    await updateReviewLedger(master.root, current => { current.reviews = []; });
    await (await loopStateClient(master.root)).write('reviews', [stale], [], true);
    await updateReviewLedger(master.root, current => { current.reviews.push(running); });
    let concurrent: ReviewRecord | null = null;
    const reconciled = await reconcileReviews(master.root, await loadMasterConfig(master.root), { run: master.run, work: [item], agents: [], observe: () => {
      // While the pass is reading GitHub, another launcher reserves a record for another item.
      if (!concurrent) { concurrent = { ...record, key: 'GY-115', id: randomUUID(), state: 'pending', launching: true, pane: null, requestedAt: new Date().toISOString() }; void updateReviewLedger(master.root, current => { current.reviews.push(concurrent!); }); }
      return null;
    } });
    const after = await until(async () => {
      const ledger = await readReviewLedger(master.root);
      return ledger.reviews.some(entry => entry.id === concurrent?.id) ? ledger : null;
    }, 'concurrent review reservation is saved', 200, 10);
    assert.equal(after.reviews.find(entry => entry.id === stale.id)?.state, 'failed');
    assert.match(after.reviews.find(entry => entry.id === stale.id)!.resolution!, /never confirmed its runtime started/);
    assert.ok(reconciled.changed >= 1);
    assert.ok(concurrent, 'the pass read GitHub for the running session');
    assert.equal(after.reviews.find(entry => entry.id === concurrent!.id)?.launching, true, 'the reservation made during the pass survives its save');
    assert.ok(after.reviews.find(entry => entry.id === running.id)?.idleSince, 'and the pass still records what it changed');
  });
});

test('unit:one-reviewer-per-request-pinned — with the ledger read after a runtime starts slower than its startup, the session still started under its own launching reservation', async () => {
  await Promise.all([interleavings[1], interleavings[4]].map((order, index) => mirrored(async ledger => {
    const master = await reviewerMaster(ledger, `pinned-${index}`);
    await assertOneSession(master, order, await race(master, order));
  }, true)));
});

/** Rounds of every interleaving the repeatable proof runs; the PR records the consecutive whole-file runs. */
const repeatRounds = 10;
test('unit:one-reviewer-per-request-repeatable — every interleaving of the cycle step and the dispatcher, repeated, starts one session with one record each time', async () => {
  // GY-4371: run the 10 rounds across 5 isolated masters (distinct repos, ledgers and agentNames)
  // in parallel so all 50 races and every assertion still run without serializing 50× on one ledger.
  const workers = 5;
  await Promise.all(Array.from({ length: workers }, (_, worker) => mirrored(async ledger => {
    const master = await reviewerMaster(ledger, `rep-${worker}`);
    for (let round = worker + 1; round <= repeatRounds; round += workers)
      for (const order of interleavings) await assertOneSession(master, { ...order, name: `round ${round}, ${order.name}` }, await race(master, order));
  })));
});

// ---- Conflicting verdicts on one head: a real Postgres, the observation stubbed ----------------

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const implementer: Principal = { id: 'implementer', role: 'worker' };
const producer: Principal = { id: 'ci-runner', role: 'producer', proofs: ['unit:x'] };
/** The mechanical proof passing on the observed head: a review is requested only after it (GY-115). */
const proven = (item: Work) => engine.execute(producer, 'evidence', item.id, { proof: 'unit:x', sha: item.candidate!.sha, baseSha: item.candidate!.baseSha, policyRevision: item.policyRevision, result: 'pass', executed: 3, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 }, scopeFiles: ['src/a.ts'] }, randomUUID());
let store: Store, engine: Engine;
useTestStore('one-reviewer-per-request', {}, async ctx => {
  ({ store, engine } = ctx);
  process.env[hostMemoryVariable] = 'unreadable';
  process.env.GRAPHYARD_DATA_HOME = await temporaryDirectory('gy124-data');
  engine = new Engine(store, 120, 'owner/project'); engine.principals = [operator, implementer, producer];
});

/** Create rejects retired providers; the default accepts the actual session verdict route. */
async function sessionProviderContract() {
  const input = { type: 'chore', title: 'Session review only', criteria: [{ id: 'AC-1', text: 'Review', proofs: ['unit:x', 'e2e:fixture'] }] };
  for (const reviewProvider of ['codex', 'agent'])
    await assert.rejects(engine.execute(operator, 'create', null, { ...input, policy: { reviewProvider } }, randomUUID()), /github/);
  let item = await engine.execute(operator, 'create', null, input, randomUUID());
  assert.equal(item.policy.reviewProvider, undefined, 'the omitted provider uses session review');
  item = await engine.execute(operator, 'ready', item.id, {}, randomUUID());
  item = await engine.execute(implementer, 'claim', item.id, {}, randomUUID());
  item = await engine.execute(implementer, 'workspace', item.id, { epoch: 1, host: 'machine-a', path: `/tmp/gy124/${item.id}`, branch: `graphyard/${item.key.toLowerCase()}-1` }, randomUUID());
  item = await engine.execute(implementer, 'submit', item.id, { epoch: 1, pr: 121 }, randomUUID());
  const candidate = { sha: H, baseSha: B, pr: 121, branch: item.workspaces[0].branch, author: implementer.id };
  item = await engine.observe(item.id, item.revision, observationFixture(candidate, { source: 'control-plane', files: ['src/store/pools.ts'] }));
  assert.equal(item.gates.find(gate => gate.name === 'review')!.passed, false);
  const coordinator = { id: 'session-launcher', role: 'coordinator' as const, token: 'launcher-credential-'.padEnd(40, 'x') };
  const { url: baseUrl, close } = await listen(server(engine, [coordinator]));
  const post = (path: string, token: string, body: unknown) => apiOk(baseUrl, token, `work/${item.id}/${path}`, { method: 'POST', body });
  try {
    const token = randomBytes(32).toString('hex');
    await post('review-launch', coordinator.token, { reviewer: 'independent-session', head: H, baseTip: B, tokenHash: createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 3600000).toISOString() });
    await post('review-verdict', token, { event: 'APPROVE', body: 'AC-1 met.', sha: H, token });
    const recorded = await store.workItem(item.id);
    assert.equal(recorded!.gates.find(gate => gate.name === 'review')!.passed, true);
    assert.equal(recorded!.observation!.reviews[0].source, 'control-plane');
  } finally { await close(); engine.principals = [operator, implementer, producer]; } }

test('integration:conflicting-verdicts-surfaced — APPROVED then CHANGES_REQUESTED on one head for one request is a conflict: both recorded, attention raised, neither acted on, and a fresh review resolves it', async () => {
  let item = await lifecycle(engine, operator, { type: 'chore',  title: 'Two verdicts on one head', criteria: [{ id: 'AC-1', text: 'Review', proofs: ['unit:x', 'e2e:fixture'] }] }, { claim: implementer, submit: { pr: 119 } });
  const observed = (reviews: Observation['reviews']): Observation => observationFixture({ sha: H, baseSha: B, pr: 119, branch: item.workspaces[0].branch }, { reviews });
  item = await proven(await engine.observe(item.id, item.revision, observed([])));
  const request = item.autoDispatch!.review!;
  assert.equal(request.state, 'requested');

  // The first session approves: the request is satisfied and the review gate passes.
  item = await engine.observe(item.id, item.revision, observed([{ id: 501, reviewer, sha: H, state: 'APPROVED', submittedAt: '2026-09-22T08:00:16Z' }]));
  assert.ok(item.gates.find(gate => gate.name === 'review')!.passed);
  assert.equal(item.autoDispatch!.review, null);
  assert.equal(openReviewConflict(item), null);

  // A second session of the same identity requests changes on the same head a minute later.
  // GitHub now reports that one as the identity's latest; it does not silently replace the first.
  item = await engine.observe(item.id, item.revision, observed([{ id: 502, reviewer, sha: H, state: 'CHANGES_REQUESTED', submittedAt: '2026-09-22T08:01:23Z' }]));
  const conflict = openReviewConflict(item)!;
  assert.ok(conflict, 'the request is marked conflicted');
  assert.deepEqual([conflict.state, conflict.sha, conflict.reviewer, conflict.requestId], ['conflicted', H, reviewer, request.id]);
  assert.deepEqual(conflict.verdicts.map(verdict => [verdict.id, verdict.state, verdict.reviewer]), [[501, 'APPROVED', reviewer], [502, 'CHANGES_REQUESTED', reviewer]], 'both verdicts and reviewers are recorded');
  const raised = (await store.events(item.id)).filter(event => event.kind === 'review.conflicted');
  assert.equal(raised.length, 1); assert.deepEqual(raised[0].payload.details.verdicts.map((verdict: { id: number }) => verdict.id), [501, 502]);
  // Neither verdict is acted on: no approval passes the gate, no change request stands, no rework is requested.
  const review = item.gates.find(gate => gate.name === 'review')!;
  assert.equal(review.passed, false);
  assert.ok(!review.reasons.some(reason => /Outstanding change requests/.test(reason)), 'the change request is not acted on');
  assert.equal(item.reworkRequested, false);
  assert.equal(standingVerdict(item), null, 'no standing verdict asks for rework');
  assert.equal(neededRework(item), null, 'the loop applies no rework');
  assert.notEqual(item.nextAction?.kind, 'request-rework');
  assert.ok(!item.observation!.reviews.some(entry => entry.id === 501 || entry.id === 502), 'both verdicts are withheld from what the gates read');
  // A fresh review of the head is requested in its place.
  const fresh = (item as Work).autoDispatch!.review as typeof request | null;
  assert.equal(fresh?.state, 'requested'); assert.notEqual(fresh!.id, request.id);
  // Re-reading the same provider state changes nothing.
  const again = await engine.observe(item.id, item.revision, observed([{ id: 502, reviewer, sha: H, state: 'CHANGES_REQUESTED', submittedAt: '2026-09-22T08:01:23Z' }]));
  assert.equal(openReviewConflict(again)?.at, conflict.at); assert.equal((await store.events(item.id)).filter(event => event.kind === 'review.conflicted').length, 1);
  item = again;

  // The fresh review resolves it, and only that verdict is acted on.
  item = await engine.observe(item.id, item.revision, observed([{ id: 503, reviewer, sha: H, state: 'CHANGES_REQUESTED', submittedAt: '2026-09-22T08:30:00Z' }]));
  assert.equal(openReviewConflict(item), null);
  assert.equal(item.reviewConflict!.state, 'resolved'); assert.equal(item.reviewConflict!.resolvedBy!.id, 503);
  assert.equal((await store.events(item.id)).filter(event => event.kind === 'review.conflict-resolved').length, 1);
  assert.match(standingVerdict(item)!.reason, /requested changes/, 'the fresh verdict is the one the loop acts on');

  // A person is not the reviewer identity: approving and then requesting changes on one head is
  // their latest word, and that change request still blocks — no conflict, nothing withheld.
  let human = await lifecycle(engine, operator, { type: 'chore',  title: 'A person changes their mind', criteria: [{ id: 'AC-1', text: 'Review', proofs: ['unit:x', 'e2e:fixture'] }] }, { claim: implementer, submit: { pr: 120 } });
  const byHuman = (reviews: Observation['reviews']): Observation => observationFixture({ sha: H, baseSha: B, pr: 120, branch: human.workspaces[0].branch }, { reviews });
  human = await proven(await engine.observe(human.id, human.revision, byHuman([])));
  assert.equal(human.autoDispatch!.review!.state, 'requested');
  human = await engine.observe(human.id, human.revision, byHuman([{ id: 601, reviewer: 'maintainer', sha: H, state: 'APPROVED', submittedAt: '2026-09-22T09:00:00Z' }]));
  assert.ok(human.gates.find(gate => gate.name === 'review')!.passed);
  human = await engine.observe(human.id, human.revision, byHuman([{ id: 602, reviewer: 'maintainer', sha: H, state: 'CHANGES_REQUESTED', submittedAt: '2026-09-22T09:02:00Z' }]));
  assert.equal(openReviewConflict(human), null, "a person's second verdict is no conflict");
  assert.equal((await store.events(human.id)).filter(event => event.kind === 'review.conflicted').length, 0);
  assert.ok(human.observation!.reviews.some(entry => entry.id === 602), 'the change request reaches the gates');
  const blocked = human.gates.find(gate => gate.name === 'review')!;
  assert.equal(blocked.passed, false);
  assert.ok(blocked.reasons.some(reason => /Outstanding change requests/.test(reason)), 'the change request still blocks');
  // A reviewer-identity approval afterwards does not override it.
  human = await engine.observe(human.id, human.revision, byHuman([{ id: 602, reviewer: 'maintainer', sha: H, state: 'CHANGES_REQUESTED', submittedAt: '2026-09-22T09:02:00Z' }, { id: 603, reviewer, sha: H, state: 'APPROVED', submittedAt: '2026-09-22T09:10:00Z' }]));
  assert.equal(human.gates.find(gate => gate.name === 'review')!.passed, false);
  assert.ok(human.observation!.reviews.some(entry => entry.id === 602));

  // Two reviewer-identity verdicts that answered no recorded request are not grouped as one request's answers.
  const unrequested = work();
  reconcileReviewConflict(unrequested, new Date());
  unrequested.observation = { ...unrequested.observation!, reviews: [{ id: 701, reviewer, sha: H, state: 'APPROVED', submittedAt: '2026-09-22T10:00:00Z' }] };
  reconcileReviewConflict(unrequested, new Date());
  unrequested.observation = { ...unrequested.observation!, reviews: [{ id: 702, reviewer, sha: H, state: 'CHANGES_REQUESTED', submittedAt: '2026-09-22T10:01:00Z' }] };
  assert.deepEqual(reconcileReviewConflict(unrequested, new Date()), []);
  assert.equal(openReviewConflict(unrequested), null);
  assert.ok(unrequested.observation.reviews.some(entry => entry.id === 702));
});
