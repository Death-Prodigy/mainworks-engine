import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { selectFleetSession } from '../src/fleet.js';
import { startHeadlessWorker, spawnHeadless, workerRunsDirectory } from '../src/headless-session.js';
import { liveRun } from '../src/runner/registry.js';
import { runFiles } from '../src/runner/pi.js';
import { startLoginHomeServer, createLoginHomeClient, ensureLoginHomeTokenFile } from '../src/login-home.js';
import type { Principal } from '../src/model.js';

const proof = 'integration:login-home-writeback-survives-planned-stop';

const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'master', role: 'coordinator' };
const tokens = new Map<string, string>([
  ['operator', `operator-${'w'.repeat(40)}`],
  ['master', `master-${'w'.repeat(40)}`],
]);

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test(`${proof} — stopping the Lead while a session refreshes still writes the refreshed token back to the login home and frees the lease`, async () => {
  const dir = await temporaryDirectory('login-home-stop');
  const hostAHome = join(dir, 'host-a-claude');
  const hostBRoot = join(dir, 'host-b-root');
  const worktree = join(dir, 'worktree');
  const store = await withDatabase('login-home-stop');
  let closePlane: (() => Promise<void>) | undefined;
  let closeLoginHome: (() => Promise<void>) | undefined;

  try {
    await mkdir(hostAHome, { recursive: true, mode: 0o700 });
    await mkdir(hostBRoot, { recursive: true, mode: 0o700 });
    await mkdir(worktree, { recursive: true, mode: 0o700 });
    const v1Body = JSON.stringify({ claudeAiOauth: { accessToken: 'access-v1', refreshToken: 'refresh-v1' } });
    const v2Body = JSON.stringify({ claudeAiOauth: { accessToken: 'access-v2', refreshToken: 'refresh-v2' } });
    const credPath = join(hostAHome, '.credentials.json');
    await writeFile(credPath, v1Body, { mode: 0o600 });

    await store.init();
    const engine = new Engine(store, 120, 'owner/project');
    const plane = await listen(server(engine, [
      { ...operator, token: tokens.get('operator')! },
      { ...coordinator, token: tokens.get('master')! },
    ]));
    closePlane = plane.close;

    const ok = (path: string, actor: Principal, body?: unknown) =>
      apiOk(plane.url, tokens.get(actor.id)!, path, { body });

    const loginHomeTokenFile = join(dir, 'login-home.token');
    const { token: loginHomeToken } = ensureLoginHomeTokenFile(loginHomeTokenFile);
    const loginHomeSrv = await startLoginHomeServer({
      host: 'host-a',
      token: loginHomeToken,
      allowedHomes: [hostAHome],
      leaseTtlMs: 30_000,
    });
    closeLoginHome = loginHomeSrv.close;

    await ok('agent-registry/apply', operator, {
      runtimes: [{ name: 'claude', launch: { kind: 'claude', args: ['--permission-mode', 'bypassPermissions'], environment: {}, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: '.credentials.json' } }],
      models: [{ name: 'opus', id: 'claude-opus-4-6', cost: { inputPerMTok: 15, outputPerMTok: 75 }, capability: { tier: 'frontier', contextTokens: 200000 } }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'host-a', home: hostAHome } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }],
      reason: 'seed claude-a on host-a',
    });
    await ok('agent-registry/observe', coordinator, {
      host: 'host-a',
      observations: [{ account: 'claude-a', quota: { state: 'available', loggedIn: true, reason: null, resetsAt: null } }],
    });
    await ok('agent-registry/login-home', operator, {
      host: 'host-a',
      target: loginHomeSrv.url,
      reason: 'host-a is the login home',
    });

    const masterTokenFile = join(dir, 'master.token');
    await writeFile(masterTokenFile, `${tokens.get('master')}\n`, { mode: 0o600 });

    // Select the account on host B.
    const selected = await selectFleetSession(
      { url: plane.url, hostId: 'host-b', credentialFile: masterTokenFile, repository: 'owner/project', loginHome: { tokenFile: loginHomeTokenFile } },
      'worker',
      { name: 'worker-stop' },
      { cacheMs: 0 },
    );
    assert.ok(selected.account);
    assert.ok(selected.account.loginHome, 'selected account carries loginHome handover metadata');

    // Create a fake `claude` binary on PATH that signals startup, waits for `proceed`, refreshes
    // `.credentials.json` inside its borrowed in-memory CLAUDE_CONFIG_DIR, and exits 0.
    const startedFile = join(dir, 'worker-started');
    const memoryHomeFile = join(dir, 'memory-home-path');
    const proceedFile = join(dir, 'proceed');
    const fakeBin = join(dir, 'bin');
    await mkdir(fakeBin, { recursive: true });
    const fakeClaude = join(fakeBin, 'claude');
    await writeFile(fakeClaude, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.CLAUDE_CONFIG_DIR;
if (!home) process.exit(21);
const before = JSON.parse(readFileSync(join(home, '.credentials.json'), 'utf8'));
if (before.claudeAiOauth.accessToken !== 'access-v1') process.exit(22);
writeFileSync(${JSON.stringify(memoryHomeFile)}, home);
writeFileSync(${JSON.stringify(startedFile)}, 'started');
while (!existsSync(${JSON.stringify(proceedFile)})) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
writeFileSync(join(home, '.credentials.json'), ${JSON.stringify(v2Body)}, { mode: 0o600 });
`, { mode: 0o755 });

    // Launch a real detached headless worker via startHeadlessWorker + spawnHeadless.
    // The supervisor is a pass-through `env` (or direct node cli) so `host login-home run` runs
    // inside the detached process tree.
    const cliPath = resolve(process.cwd(), 'bin/graphyard.mjs');
    let settleCalled = false;
    const started = await startHeadlessWorker({
      name: 'worker-stop-1',
      work: 'GY-9902',
      subject: 'GY-9902: survive planned stop',
      epoch: 1,
      principal: 'worker-stop',
      account: 'claude-a',
      kind: 'claude',
      args: ['--permission-mode', 'bypassPermissions'],
      contract: selected.account.fleet.contract,
      environment: { PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      directory: worktree,
      prompt: 'do work',
      root: hostBRoot,
      exec: spawnHeadless,
      supervisor: [],
      timeoutMs: 60_000,
      startupMs: 50,
      loginHome: { ...selected.account.loginHome, cliPath },
      settle: async () => { settleCalled = true; },
    });
    assert.equal(started.ended, null, 'worker outlives startup window');

    // Wait until the worker has actually started inside its borrowed in-memory home.
    await waitFor(() => existsSync(startedFile), 15_000, 'worker startup');
    const memoryHome = (await readFile(memoryHomeFile, 'utf8')).trim();
    assert.notEqual(memoryHome, hostAHome, 'worker runs against an ephemeral in-memory home, not host A disk');

    // While the worker is running, host A's refresh lease is held by this session.
    const lhClient = createLoginHomeClient({ url: loginHomeSrv.url, host: 'host-a', token: loginHomeToken });
    const concurrent = await lhClient.lend({ account: 'claude-a', home: hostAHome, sessionId: 'other-sess', holder: 'host-b' });
    assert.equal(concurrent.canRefresh, false, 'detached worker currently holds the refresh lease');

    // Planned stop of the Lead: detach the running session without calling selected.release()!
    const live = liveRun('worker-stop-1');
    assert.ok(live, 'worker is registered as a live run before planned stop');
    live.run.detach?.();

    // Now let the detached worker refresh the token and exit while the Lead is stopped.
    await writeFile(proceedFile, 'go');
    const exitFile = runFiles(join(workerRunsDirectory(hostBRoot), started.id)).exit;
    await waitFor(() => existsSync(exitFile), 15_000, 'detached worker exit');
    assert.equal((await readFile(exitFile, 'utf8')).trim(), '0', 'detached worker exited 0');

    // Verify:
    // 1. Lead's settle/release was NOT called (Lead was stopped/detached).
    assert.equal(settleCalled, false, 'Lead settle() was not called after planned stop detach');
    // 2. The refreshed v2 token landed on host A!
    assert.equal(await readFile(credPath, 'utf8'), v2Body, 'refreshed token is written back to login home after planned stop');
    // 3. The refresh lease on host A is freed!
    const after = await lhClient.lend({ account: 'claude-a', home: hostAHome, sessionId: 'next-sess', holder: 'host-b' });
    assert.equal(after.canRefresh, true, 'refresh lease is freed after detached session ends');
    await lhClient.release({ account: 'claude-a', leaseId: after.leaseId! });
    // 4. The ephemeral in-memory home was cleaned up.
    assert.equal(existsSync(memoryHome), false, 'ephemeral in-memory login home was removed');
  } finally {
    await closeLoginHome?.();
    await closePlane?.();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
