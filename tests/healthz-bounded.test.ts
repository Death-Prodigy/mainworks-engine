import { describe, test } from 'node:test';
import { patchEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { healthCheckQueryGraceMs, healthCheckWaitMs, healthRoutes, repositoryRootCause } from '../src/server/routes/health.js';

const execFileAsync = promisify(execFile);

// On a fresh process the reconciliation step can hold every pooled connection for minutes; an
// unbounded SELECT 1 then failed the deploy's health check. The probe is bounded like the resource checks.
/**
 * A pool as pg-pool presents it to the probe: `queued` puts the probe's request behind a full pool
 * (no idle client, the waiting count rises when it asks), and `handedAt` hands it a client that long
 * after it asked, when the probe leaves the queue and runs `query` on that client.
 */
function probe(query: () => Promise<unknown>, options: { queued?: boolean; handedAt?: number } = { queued: true }) {
  let waiting = 0;
  const client = { query, release: () => {} };
  const pool = {
    get waitingCount() { return waiting; }, idleCount: options.queued ? 0 : 1,
    connect: () => {
      if (!options.queued) return Promise.resolve(client);
      waiting++;
      return new Promise(resolve => { if (options.handedAt !== undefined) setTimeout(() => { waiting--; resolve(client); }, options.handedAt).unref(); });
    },
  };
  const services = { engine: { store: { pool } }, github: null, build: { commit: 'c'.repeat(40), protocol: 1 } } as any;
  const context = { services, url: new URL('http://plane/healthz'), send: () => { throw new Error('the busy pool is not a 503'); } } as any;
  return healthRoutes.routes[0].handle(context, []);
}

// Keep individual proof names and bind the complete suite to GY-3035's regression proof.
// Each case creates its own pool (outstandingProbes is keyed by pool), so the 3 s bound waits run concurrently.
describe('unit:healthz-bounded', { concurrency: true }, () => {
test('unit:healthz-select-bounded — /healthz answers within its bound while the pool is busy, naming the busy pool as the cause', async () => {
  const started = Date.now();
  const body = await probe(() => new Promise(() => {})) as any;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= healthCheckWaitMs - 50 && elapsed < healthCheckWaitMs + 1000, `answered in ${elapsed} ms`);
  assert.equal(body.ok, true);
  assert.equal(body.writable, null);
  assert.equal(body.resources, null);
  assert.deepEqual(body.causes, [`database probe did not finish within ${healthCheckWaitMs} ms; the pool is busy`]);
  assert.equal(body.commit, 'c'.repeat(40));
});

test('unit:healthz-select-bounded — a database the process cannot reach still fails the probe', async () => {
  await assert.rejects(probe(() => Promise.reject(new Error('connect ECONNREFUSED')), { queued: false }), /ECONNREFUSED/);
});

test('unit:healthz-select-bounded — a probe that held a connection the database never answered fails within the bound', async () => {
  const started = Date.now();
  // Not queued behind a full pool (nothing waiting for a client): a blackholed connection, not a busy pool.
  await assert.rejects(probe(() => new Promise(() => {}), { queued: false }), /database is unreachable/);
  assert.ok(Date.now() - started < healthCheckWaitMs + 1000);
});

test('unit:healthz-select-bounded — a probe queued behind the busy pool and handed a client just before the bound is still the busy pool, not an unreachable database', async () => {
  // The waiting count is back to zero at the deadline; the probe's own queueing is what counts.
  const body = await probe(() => new Promise(() => {}), { queued: true, handedAt: healthCheckWaitMs - 100 }) as any;
  assert.equal(body.ok, true);
  assert.deepEqual(body.causes, [`database probe did not finish within ${healthCheckWaitMs} ms; the pool is busy`]);
});

test('unit:healthz-select-bounded — a probe that queued briefly, then held its client for most of the bound without an answer, fails as an unreachable database', async () => {
  // Having queued once is not a pass: the probe owned a connection the database never answered on.
  const handedAt = healthCheckWaitMs - healthCheckQueryGraceMs - 1000;
  await assert.rejects(probe(() => new Promise(() => {}), { queued: true, handedAt }), /held its pooled connection for \d+ ms without an answer; the database is unreachable/);
});

test('unit:healthz-select-bounded — a probe abandoned on an unanswered connection fails the next probe at once, without taking another pool slot', async () => {
  // A blackholed network: the first probe opens a connection that never answers. Were the next probes
  // to ask the pool too, their abandoned attempts would fill it and later probes would queue and read as the busy pool.
  let connects = 0, waiting = 0;
  const pool = {
    get waitingCount() { return waiting; }, get idleCount() { return connects === 0 ? 1 : 0; },
    connect: () => { connects++; return new Promise(() => {}); },
  };
  const services = { engine: { store: { pool } }, github: null, build: { commit: 'c'.repeat(40), protocol: 1 } } as any;
  const context = { services, url: new URL('http://plane/healthz'), send: () => { throw new Error('not a 503'); } } as any;
  await assert.rejects(healthRoutes.routes[0].handle(context, []), /was not waiting for a pooled connection; the database is unreachable/);
  const started = Date.now();
  await assert.rejects(healthRoutes.routes[0].handle(context, []), /an earlier database probe was not waiting for a pooled connection and is still waiting on the database; the database is unreachable/);
  assert.ok(Date.now() - started < 100);
  assert.equal(connects, 1);
});

test('unit:healthz-select-bounded — while a probe is still queued behind the saturated pool, later health requests join it rather than queueing another acquisition', async () => {
  // Readiness and liveness calls every few seconds against a pool saturated for minutes must not
  // grow the wait queue: abandoned probes would take the freed clients ahead of the plane's work.
  let connects = 0, waiting = 0;
  const pool = {
    get waitingCount() { return waiting; }, idleCount: 0,
    connect: () => { connects++; waiting++; return new Promise(() => {}); },
  };
  const services = { engine: { store: { pool } }, github: null, build: { commit: 'c'.repeat(40), protocol: 1 } } as any;
  const context = { services, url: new URL('http://plane/healthz'), send: () => { throw new Error('the busy pool is not a 503'); } } as any;
  const bodies = await Promise.all([healthRoutes.routes[0].handle(context, []), healthRoutes.routes[0].handle(context, [])]) as any[];
  const later = await healthRoutes.routes[0].handle(context, []) as any;
  for (const body of [...bodies, later]) assert.deepEqual(body.causes, [`database probe did not finish within ${healthCheckWaitMs} ms; the pool is busy`]);
  assert.equal(connects, 1, 'one acquisition waits in the pool queue, however many requests asked');
});

test('unit:healthz-unreadable-repository-root — a GRAPHYARD_REPOSITORY_ROOT that is missing or not a readable Git work tree is a /healthz cause naming the path and the plane is not healthy; a readable one adds none (GY-2054)', async t => {
  const scratch = await temporaryDirectory('healthz-repository-root');
  const savedRoot = process.env.GRAPHYARD_REPOSITORY_ROOT;
  patchEnv({ GRAPHYARD_REPOSITORY_ROOT: savedRoot }, t);
  // Set and restore GRAPHYARD_REPOSITORY_ROOT synchronously around each route call (repositoryRootCause reads it before the first await), so concurrent cases never observe it.
  const withRoot = <T>(root: string, fn: () => T): T => {
    process.env.GRAPHYARD_REPOSITORY_ROOT = root;
    try { return fn(); } finally {
      if (savedRoot === undefined) delete process.env.GRAPHYARD_REPOSITORY_ROOT;
      else process.env.GRAPHYARD_REPOSITORY_ROOT = savedRoot;
    }
  };
  const missing = join(scratch, 'reclaimed-worktree'), plain = join(scratch, 'plain'), checkout = join(scratch, 'checkout');
    await Promise.all([mkdir(plain), execFileAsync('git', ['init', '-q', checkout])]);
    assert.equal(await repositoryRootCause(missing), `repository root ${missing} (GRAPHYARD_REPOSITORY_ROOT) is missing; submitted heads cannot be observed`);
    assert.equal(await repositoryRootCause(plain), `repository root ${plain} (GRAPHYARD_REPOSITORY_ROOT) is not a readable Git work tree; submitted heads cannot be observed`);
    assert.equal(await repositoryRootCause(checkout), null);
    assert.equal(await repositoryRootCause(''), null, 'a server given no repository root reports nothing about one');
    // The route itself: the cause joins the others and the plane is unhealthy; a readable root leaves the verdict alone.
    const unreadable = withRoot(missing, () => probe(() => new Promise(() => {})));
    const readable = withRoot(checkout, () => probe(() => new Promise(() => {})));
    // `?strict` with an unreadable root answers 503 on both busy answers — the probe queued behind a
    // saturated pool, and resource checks past their bound — while a readable root's busy answer stays 200.
    const strict = (root: string, path: 'probe' | 'resources') => withRoot(root, () => {
      const hang = () => new Promise<never>(() => {});
      const client = { query: (sql: string) => sql === 'SELECT 1' ? Promise.resolve({}) : hang(), release: () => {} };
      let waiting = 0;
      const pool = path === 'probe'
        ? { get waitingCount() { return waiting; }, idleCount: 0, connect: () => { waiting++; return hang(); }, query: hang }
        : { waitingCount: 0, idleCount: 1, connect: () => Promise.resolve(client), query: hang };
      const services = { engine: { store: { pool } }, github: null, build: { commit: 'c'.repeat(40), protocol: 1 } } as any;
      let answered: { status: number; body: any } = { status: 200, body: null };
      const context = { services, url: new URL('http://plane/healthz?strict'), send: (status: number, body: any) => { answered = { status, body }; return body; } } as any;
      return Promise.resolve(healthRoutes.routes[0].handle(context, [])).then(body => answered.body ? answered : { status: 200, body });
    });
    const slowChecks = Promise.all([unreadable, readable, strict(missing, 'probe'), strict(plain, 'resources'), strict(checkout, 'probe'), strict(checkout, 'resources')]);
    // `?ready` before startup validation completes: the 503 body names the unreadable root too, never healthy.
    const ready = (root: string) => withRoot(root, () => {
      const pool = { waitingCount: 0, idleCount: 1, connect: () => Promise.resolve({ query: async () => ({}), release: () => {} }) };
      const services = { engine: { store: { pool } }, github: null, readiness: false, build: { commit: 'c'.repeat(40), protocol: 1 } } as any;
      let answered: { status: number; body: any } | null = null;
      const context = { services, url: new URL('http://plane/healthz?ready'), send: (status: number, body: any) => { answered = { status, body }; return body; } } as any;
      return Promise.resolve(healthRoutes.routes[0].handle(context, [])).then(() => answered!);
    });
    const notReady = await ready(missing);
    assert.equal(notReady.status, 503);
    assert.equal(notReady.body.healthy, false);
    assert.equal(notReady.body.ok, false);
    assert.deepEqual(notReady.body.causes, ['startup validation has not completed', `repository root ${missing} (GRAPHYARD_REPOSITORY_ROOT) is missing; submitted heads cannot be observed`]);
    const readyFine = await ready(checkout);
    assert.equal(readyFine.status, 503);
    assert.equal(readyFine.body.healthy, true);
    assert.deepEqual(readyFine.body.causes, ['startup validation has not completed']);
    const [broken, fine, queuedBroken, resourcesBroken, queuedFine, resourcesFine] = await slowChecks as any[];
    assert.equal(broken.healthy, false);
    assert.equal(broken.ok, false);
    assert.ok(broken.causes.some((cause: string) => cause.includes(missing)), broken.causes.join('; '));
    assert.equal(fine.healthy, true);
    assert.deepEqual(fine.causes, [`database probe did not finish within ${healthCheckWaitMs} ms; the pool is busy`]);
    for (const [answered, root, cause] of [[queuedBroken, missing, 'the pool is busy'], [resourcesBroken, plain, 'the database pool is busy']] as const) {
      assert.equal(answered.status, 503, `strict answers 503 when ${cause} and the root is unreadable`);
      assert.equal(answered.body.healthy, false);
      assert.ok(answered.body.causes.some((text: string) => text.includes(cause)), answered.body.causes.join('; '));
      assert.ok(answered.body.causes.some((text: string) => text.includes(root)), answered.body.causes.join('; '));
    }
    for (const answered of [queuedFine, resourcesFine]) {
      assert.equal(answered.status, 200, 'a healthy busy-pool answer stays 200 under ?strict');
      assert.equal(answered.body.healthy, true);
    }
});

});
