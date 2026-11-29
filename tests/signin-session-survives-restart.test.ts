import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { signInDatabase, signInProcess, signInServerBundle, signInServerBundleVariable, signInServerModule } from './helpers/sign-in-process.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';

test('integration:signin-session-survives-restart — persisted digests authenticate after process restart, until expiry or sign-out', async () => {
  // From the prebuilt bundle: loading src/server/auth.ts's module tree through tsx cost this file 1.5 s (GY-4251).
  const { HumanSignIn, maxSignInLinks, maxSignInSessions, signInLinkTtlMs, signInSessionTtlMs } = await signInServerModule();
  const database = await signInDatabase();
  let http = await signInProcess(database.url);
  const call = (path: string, token: string, body?: object) => fetch(http.url + '/api/' + path, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  try {
    const link = await (await call('sign-in-links', 'test-human-operator', {})).json() as { code: string };
    const session = await (await call('sign-in', '', { code: link.code })).json() as { token: string; actor: object; expiresAt: string };
    assert.equal((await call('sign-in', '', { code: link.code })).status, 401);
    const rows = (await database.store.pool.query('SELECT * FROM human_sign_in_sessions')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].token_hash, createHash('sha256').update(session.token).digest('hex'));
    assert.deepEqual(rows[0].actor, session.actor);
    assert.equal(rows[0].expires_at.toISOString(), session.expiresAt);
    assert.ok(!JSON.stringify(rows).includes(session.token));
    await http.close();
    http = await signInProcess(database.url);
    assert.equal((await call('status', session.token)).status, 200);
    assert.equal((await call('sign-out', session.token, {})).status, 200);
    assert.equal((await database.store.pool.query('SELECT * FROM human_sign_in_sessions')).rowCount, 0);
    assert.equal((await call('status', session.token)).status, 401);

    const nextLink = await (await call('sign-in-links', 'test-human-operator', {})).json() as { code: string };
    const next = await (await call('sign-in', '', { code: nextLink.code })).json() as { token: string };
    await database.store.pool.query("UPDATE human_sign_in_sessions SET expires_at=clock_timestamp()-interval '1 second'");
    assert.equal((await call('status', next.token)).status, 401);

    let now = Date.now();
    const table = new HumanSignIn(database.store, () => now);
    const issuer = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
    for (const principal of [{ ...issuer, role: 'worker' as const }, { ...issuer, sessionKind: 'ai' as const }, { id: 'operator', role: 'admin' as const }])
      assert.throws(() => table.issue(principal, true), /Only the operator|human session/);
    assert.throws(() => table.issue(issuer, false), /Only the operator/);
    const old = table.issue(issuer, true);
    now += signInLinkTtlMs;
    await assert.rejects(table.redeem(old.code), /expired/);
    const evictedLink = table.issue(issuer, true);
    for (let i = 0; i < maxSignInLinks; i++) table.issue(issuer, true);
    await assert.rejects(table.redeem(evictedLink.code), /expired/);
    const first = await table.redeem(table.issue(issuer, true).code);
    assert.equal(Date.parse(first.expiresAt), now + signInSessionTtlMs);
    now++;
    // Concurrent redeemers share the database cap, even from separate server instances: a full table
    // replaces its least recently used session (first) instead of refusing a sign-in (GY-4072).
    const other = new HumanSignIn(database.store, () => now);
    const attempts = await Promise.all(Array.from({ length: maxSignInSessions }, (_, i) => {
      const owner = i % 2 ? table : other;
      return owner.redeem(owner.issue(issuer, true).code);
    }));
    assert.equal((await database.store.pool.query('SELECT * FROM human_sign_in_sessions')).rowCount, maxSignInSessions);
    assert.equal(await other.authenticate(first.token), null);
    for (const result of attempts) assert.deepEqual(await other.authenticate(result.token), result.actor);
    await other.signOut(attempts[0].token);
    const replacement = await table.redeem(table.issue(issuer, true).code);
    assert.deepEqual(await other.authenticate(replacement.token), replacement.actor);
    now += signInSessionTtlMs;
    assert.equal(await other.authenticate(replacement.token), null);
    const fresh = await other.redeem(other.issue(issuer, true).code);
    assert.deepEqual(await table.authenticate(fresh.token), fresh.actor);
    assert.equal((await database.store.pool.query('SELECT * FROM human_sign_in_sessions')).rowCount, 1);
  } finally { await http.close(); await database.close(); }
});

test('integration:signin-session-survives-restart-stable — the case runs five times in a row and every run passes', async () => {
  // The batch gate's flaky failure (GY-3134): the browser case passed or failed on the same commit.
  // The case's own machinery — the dashboard polling across a deliberately restarted control plane —
  // is what had to become deterministic, so this proof runs the case itself, one worker, five
  // consecutive times; any failing run fails the command.
  // Reuse the already-built dashboard bundle and the parent runner's shared Postgres cluster (GY-4173),
  // and this process's sign-in server bundle, so each repetition's fresh worker skips the build (GY-4251).
  await ensureDashboardBuilt(process.cwd());
  const finished = await runTests({
    browser: true,
    args: ['--repeat-each=5', '--workers=1', 'browser-tests/signin-session-survives-restart.spec.ts'],
    environment: { ...process.env, GRAPHYARD_BROWSER_DIST: resolve('dist'), [signInServerBundleVariable]: await signInServerBundle() },
    stdio: 'pipe',
  });
  assert.equal(finished.code, 0, `a run of the case failed; five in a row must each pass:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-4_000)}`);
});
