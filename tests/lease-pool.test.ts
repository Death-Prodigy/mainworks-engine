import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { Engine, RenewalFault } from '../src/engine.js';
import { renewalFaultEvent } from '../src/engine/leases.js';
import { server } from '../src/server.js';
import { leaseCommands, leasePoolConnections } from '../src/store/pools.js';
import { isConfirmedCoordinationRefusal } from '../src/cli/context.js';
import { renewalGraceMs, supervise } from '../src/session-watch.js';
import type { Principal, Work } from '../src/model.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { api } from './helpers/api.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-558: lease renewals timed out waiting for a connection behind slow report and observation
// queries, and live workers lost their leases. Each test is named for the proof it produces.
const operator: Principal = { id: 'lease-pool-operator', role: 'admin', sessionKind: 'human' };
const engineer: Principal = { id: 'lease-pool-worker', role: 'worker', sessionKind: 'ai' };
const rival: Principal = { id: 'lease-pool-rival', role: 'worker', sessionKind: 'ai' };
const tokens: Record<string, string> = { [operator.id]: `operator-token-${'o'.repeat(32)}`, [engineer.id]: `worker-token-${'w'.repeat(32)}`, [rival.id]: `rival-token-${'r'.repeat(32)}` };
const credentials = [operator, engineer, rival].map(principal => ({ ...principal, token: tokens[principal.id] }));
let connection: string;

before(async () => {
  connection = await databaseUrl('lease-pool');
  const store = new Store(connection); await store.init(); await store.close();
});

function engineOn(store: Store, leaseSeconds = 120) {
  const engine = new Engine(store, leaseSeconds, 'owner/project');
  engine.principals = [operator, engineer, rival];
  return engine;
}
const ready = (engine: Engine, title: string, criteria: { id: string; text: string; proofs: string[] }[] = [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }]) => lifecycle(engine, operator, { type: 'chore',  title, criteria });
const claimed = (engine: Engine, title: string, actor = engineer) => lifecycle(engine, operator, { type: 'chore',  title, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }] }, { claim: actor, workspace: { host: 'lease-pool-host' } });
async function listening(engine: Engine) {
  const { url, close: closeHttp } = await listen(server(engine, credentials));
  const post = (actor: Principal, path: string, body: unknown) => api(url, tokens[actor.id], path, { method: 'POST', body, signal: AbortSignal.timeout(15_000) });
  const get = (actor: Principal, path: string) => api(url, tokens[actor.id], path, { signal: AbortSignal.timeout(15_000) });
  const close = async () => { await closeHttp(); };
  return { post, get, close };
}
/** Hold every connection a pool may open, so nothing else can get one from it. */
async function exhaust(pool: pg.Pool) {
  const max = (pool as unknown as { options: { max: number } }).options.max;
  const held = await Promise.all(Array.from({ length: max }, () => pool.connect()));
  assert.equal(pool.totalCount, max); assert.equal(pool.idleCount, 0);
  return held;
}
/** Sleep until a wall-clock instant. */
const wait = (at: number) => delay(Math.max(0, at - Date.now()));
const timed = async <T>(run: () => Promise<T>) => { const started = performance.now(); const value = await run(); return { value, ms: performance.now() - started }; };

test('unit:lease-pool-isolated — renewal, claim, complete, blocked and defer obtain a connection within 2 s while every other pool is exhausted', async () => {
  assert.ok(leasePoolConnections >= 2, 'the product default gives lease commands more than one connection');
  assert.deepEqual([...leaseCommands].sort(), ['blocked', 'claim', 'defer', 'heartbeat', 'submit'], 'renewal, claim, complete (submit), blocked and defer are the lease commands');
  const store = new Store(connection, { max: 2, connectionTimeoutMs: 500 });
  assert.equal((store.leasePool as unknown as { options: { max: number } }).options.max, leasePoolConnections, 'the lease pool is sized by the product default in store/pools.ts');
  const engine = engineOn(store);
  const http = await listening(engine);
  try {
    const work = await claimed(engine, 'isolated-renewal');
    const open = await ready(engine, 'isolated-claim');
    // GY-1726: a post-deploy follow-up whose reading cannot exist yet, deferred by its worker under the same exhaustion.
    const followUp = await lifecycle(engine, operator, { type: 'chore',  title: 'isolated-defer', criteria: [{ id: 'AC-1', text: 'The serving release reads clean', proofs: ['manual:lease-pool-on-serving-release', 'e2e:fixture'] }] }, { claim: engineer });
    // Every pool but the lease pool — the general pool, and the report pool where the store has one —
    // is held to its last connection, as slow report and observation queries held it in production.
    const others = Object.entries(store).filter((entry): entry is [string, pg.Pool] => entry[1] instanceof pg.Pool && entry[1] !== store.leasePool);
    assert.ok(others.some(([name]) => name === 'pool'), 'the general pool is among the pools exhausted');
    const held = (await Promise.all(others.map(([, pool]) => exhaust(pool)))).flat();
    try {
      const renewal = await timed(() => http.post(engineer, `work/${work.id}/heartbeat`, { epoch: work.epoch }));
      assert.equal(renewal.value.status, 200, JSON.stringify(renewal.value.body));
      assert.ok(renewal.ms < 2000, `the heartbeat, authentication included, completed in ${Math.round(renewal.ms)} ms`);
      // A report with a reason ends the attempt (GY-1008), so the one timed here is the null report
      // a leased worker sends: the same command on the same pool, and the attempt goes on to submit.
      const blocked = await timed(() => http.post(engineer, `work/${work.id}/blocked`, { epoch: work.epoch, reason: null }));
      assert.equal(blocked.value.status, 200, JSON.stringify(blocked.value.body)); assert.ok(blocked.ms < 2000, `blocked completed in ${Math.round(blocked.ms)} ms`);
      const deferred = await timed(() => http.post(engineer, `work/${followUp.id}/defer`, { epoch: followUp.epoch, notBefore: new Date(Date.now() + 86_400_000).toISOString(), reason: 'the window has not elapsed' }));
      assert.equal(deferred.value.status, 200, JSON.stringify(deferred.value.body)); assert.ok(deferred.ms < 2000, `defer completed in ${Math.round(deferred.ms)} ms`);
      assert.deepEqual([deferred.value.body.lease, deferred.value.body.blocker, deferred.value.body.observationWindow?.basis], [null, null, 'worker-reading'], 'defer ended the attempt and holds the window');
      const claim = await timed(() => http.post(rival, `work/${open.id}/claim`, {}));
      assert.equal(claim.value.status, 200, JSON.stringify(claim.value.body)); assert.ok(claim.ms < 2000, `claim completed in ${Math.round(claim.ms)} ms`);
      const head = 'a'.repeat(40);
      const number = await http.post(engineer, `work/${work.id}/submit`, { epoch: work.epoch, pr: 558 });
      assert.match(number.body.error, /never a pull request number[^]*--head/, 'the HTTP route refuses a pull request number');
      engine.gitRunner = async args => ({ status: 0, stdout: args[0] === 'diff' ? '' : head, stderr: '' });
      const complete = await timed(() => http.post(engineer, `work/${work.id}/submit`, { epoch: work.epoch, head }));
      assert.equal(complete.value.status, 200, JSON.stringify(complete.value.body)); assert.ok(complete.ms < 2000, `complete completed in ${Math.round(complete.ms)} ms`);
      assert.equal(complete.value.body.candidate.sha, head);
    } finally { for (const client of held) client.release(); }
    // The other way round: with every lease connection held, status and reconciliation still run,
    // because neither ever takes a lease connection.
    const leases = await exhaust(store.leasePool);
    try {
      const status = await timed(() => http.get(operator, 'status'));
      assert.equal(status.value.status, 200); assert.ok(status.ms < 5000, `status answered in ${Math.round(status.ms)} ms without a lease connection`);
      await engine.reconcile();
    } finally { for (const client of leases) client.release(); }
  } finally { await http.close(); await store.close(); }
});

test('integration:minted-worker-heartbeat-uses-the-lease-pool — with the general pool exhausted, a loop-minted worker renews its lease within one second', async () => {
  const store = new Store(connection, { max: 2, connectionTimeoutMs: 500 });
  const engine = engineOn(store);
  const loop = { id: 'lease-pool-loop', role: 'coordinator' as const, sessionKind: 'ai' as const, token: `loop-token-${'l'.repeat(32)}` };
  const { url, close } = await listen(server(engine, [...credentials, loop]));
  const post = (token: string, path: string, body: unknown) => api(url, token, path, { method: 'POST', body, signal: AbortSignal.timeout(15_000) });
  try {
    const minted = await post(loop.token, 'worker-identities', { id: 'minted-lease-worker' });
    assert.equal(minted.status, 200, JSON.stringify(minted.body));
    const token = minted.body.token as string;
    const open = await ready(engine, 'minted-renewal');
    const claim = await post(token, `work/${open.id}/claim`, {});
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const held = await exhaust(store.pool);
    try {
      const renewal = await timed(() => post(token, `work/${open.id}/heartbeat`, { epoch: claim.body.epoch }));
      assert.equal(renewal.value.status, 200, JSON.stringify(renewal.value.body));
      assert.ok(renewal.ms < 1000, `the minted worker's heartbeat, authentication included, completed in ${Math.round(renewal.ms)} ms`);
      assert.equal(renewal.value.body.lease.owner, 'minted-lease-worker');
      assert.ok(Date.parse(renewal.value.body.lease.expiresAt) > Date.parse(claim.body.lease.expiresAt), 'the lease was renewed');
    } finally { for (const client of held) client.release(); }
  } finally { await close(); await store.close(); }
});

test('unit:server-fault-keeps-lease — a renewal that failed server-side keeps its lease for one more period; a lease nobody renews still expires', async () => {
  const leaseSeconds = 2;
  const store = new Store(connection);
  const engine = engineOn(store, leaseSeconds);
  // A renewal fails server-side the way the incident's did: the transaction cannot get a connection.
  const failNext = () => {
    const transaction = store.transaction.bind(store);
    store.transaction = (async () => { store.transaction = transaction; throw new Error('timeout exceeded when trying to connect'); }) as Store['transaction'];
  };
  const reload = async (work: Work) => (await store.list()).find(item => item.id === work.id)!;

  // Overlap all three 2 s lease windows: silent and graced are claimed first so they never shrink
  // kept's grace window; graced faults early (~0.2 s) so its grace ends before reconcile (~2.4 s),
  // while kept faults late (~1.2 s) so its grace still has ~0.8 s left when reconcile runs.
  const silent = await claimed(engine, 'stopped-renewing');
  const graced = await claimed(engine, 'fault-lapses');
  const kept = await claimed(engine, 'fault-kept');
  const gracedAt = Date.parse(graced.lease!.expiresAt) - leaseSeconds * 1000;
  const claimedAt = Date.parse(kept.lease!.expiresAt) - leaseSeconds * 1000;
  await wait(gracedAt + 200);
  failNext();
  await assert.rejects(engine.execute(engineer, 'heartbeat', graced.id, { epoch: graced.epoch }, randomUUID()), RenewalFault);
  const gracedFault = Date.parse((await store.events(graced.id)).find(event => event.kind === renewalFaultEvent)!.payload.at);
  await wait(claimedAt + 1200);
  failNext();
  const refusal = await engine.execute(engineer, 'heartbeat', kept.id, { epoch: kept.epoch }, randomUUID()).then(() => null, error => error);
  assert.ok(refusal instanceof RenewalFault, `the failed renewal is answered as a server-side fault: ${refusal}`);
  assert.equal(refusal.status, 503);
  assert.ok(refusal.grace, 'the fault was recorded');
  const faults = (await store.events(kept.id)).filter(event => event.kind === renewalFaultEvent);
  assert.equal(faults.length, 1, 'the server records the failed attempt');
  assert.equal(faults[0].payload.owner, engineer.id); assert.equal(faults[0].payload.epoch, kept.epoch);
  const faultAt = Date.parse(faults[0].payload.at);
  assert.equal(refusal.grace!.at, faults[0].payload.at, 'the record carries the time the renewal arrived');
  assert.equal(Date.parse(refusal.grace!.graceUntil), faultAt + leaseSeconds * 1000, 'the grace is one lease period from the failure');
  assert.equal(renewalGraceMs(Object.assign(new Error(JSON.stringify({ error: refusal.message, renewalFault: refusal.grace }))))! > 0, true, 'the supervisor reads the grace from the 503 body');
  // Past all three leases' own expiry and graced's grace, reconciliation keeps kept (still inside its grace) and expires graced and silent.
  await wait(Math.max(claimedAt + leaseSeconds * 1000, Date.parse(silent.lease!.expiresAt), gracedFault + leaseSeconds * 1000) + 200);
  await engine.reconcile();
  let stored = await reload(kept);
  assert.ok(stored.lease, 'the lease survived its expiry');
  assert.equal(Date.parse(stored.lease!.expiresAt), faultAt + leaseSeconds * 1000);
  assert.equal((stored.lease as { renewalFault?: { at: string } }).renewalFault?.at, faults[0].payload.at);
  await assert.rejects(engine.execute(rival, 'claim', kept.id, {}, randomUUID()), /active owner/);
  // A second failure before a successful renewal earns nothing more: one further period, once.
  failNext();
  const again = await engine.execute(engineer, 'heartbeat', kept.id, { epoch: kept.epoch }, randomUUID()).then(() => null, error => error);
  assert.ok(again instanceof RenewalFault);
  assert.equal(Date.parse(again.grace!.graceUntil), faultAt + leaseSeconds * 1000, 'a repeated failure does not extend the grace');
  // The supervisor kept retrying; its next renewal succeeds and the lease is ordinary again.
  const renewed = await engine.execute(engineer, 'heartbeat', kept.id, { epoch: kept.epoch }, randomUUID());
  assert.ok(Date.parse(renewed.lease!.expiresAt) > faultAt + leaseSeconds * 1000, 'a successful renewal extends the lease as usual');
  assert.equal((renewed.lease as { renewalFault?: unknown }).renewalFault, undefined, 'and clears the fault');

  // Lapsed after the grace: a fault extends by one period only, and then the lease is lost.
  stored = await reload(graced);
  assert.equal(stored.lease, null, 'the lease is lost one period after the failure without a renewal');

  // Stopped renewing: no failure recorded, and the lease expires exactly as before.
  stored = await reload(silent);
  assert.equal(stored.lease, null, 'a lease nobody renews still expires');
  assert.ok((await store.events(silent.id)).some(event => event.kind === 'lease.expired'), 'and its loss is recorded as today');
  await store.close();
});

test('unit:server-fault-keeps-lease — the supervisor keeps renewing through a recorded server-side failure past its local deadline', async () => {
  const dir = await temporaryDirectory('lease-pool'); const marker = join(dir, 'done');
  const leaseMs = 800;
  let calls = 0, renewedAfterDeadline = false;
  const started = performance.now();
  const fault = () => {
    const now = new Date();
    return Object.assign(new Error(JSON.stringify({ error: 'Lease renewal failed server-side', renewalFault: { at: now.toISOString(), graceUntil: new Date(now.getTime() + leaseMs).toISOString(), now: now.toISOString() } })), { confirmedRefusal: isConfirmedCoordinationRefusal(503, { error: 'x' }) });
  };
  const supervising = supervise(process.execPath, ['-e', `const fs = require('node:fs'); setInterval(() => { if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0); }, 20);`], 1, async () => {
    calls++;
    const elapsed = performance.now() - started;
    // The launch renewal succeeds; every renewal fails server-side until well past the local deadline.
    if (calls > 1 && elapsed < leaseMs + 400) throw fault();
    if (calls > 1) renewedAfterDeadline = true;
    return { updatedAt: new Date().toISOString(), lease: { epoch: 1, expiresAt: new Date(Date.now() + leaseMs).toISOString() } };
  }, { intervalMs: 60, retryMs: 30, retryMaxMs: 80, safetyMarginMs: 150, graceMs: 50, session: {} });
  let settled = false; void supervising.then(() => { settled = true; }, () => { settled = true; });
  await until(() => renewedAfterDeadline || settled, 'renewal retries past the original deadline', 10_000);
  await delay(100);
  assert.equal(settled, false, 'the worker was not stopped at its local deadline');
  assert.ok(renewedAfterDeadline, `renewal was retried past the original ${leaseMs} ms deadline and succeeded (${calls} calls)`);
  await writeFile(marker, '');
  assert.equal(await supervising, 0);
  // Without a recorded grace the failure is no reason to outlive the lease.
  assert.equal(renewalGraceMs(new Error(JSON.stringify({ error: 'Internal error; consult server logs' }))), null);
  assert.equal(renewalGraceMs(new TypeError('fetch failed')), null);
});
