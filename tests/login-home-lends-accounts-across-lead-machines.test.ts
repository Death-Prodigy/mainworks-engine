import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startHeadlessWorker } from '../src/headless-session.js';
import { withDatabase } from './helpers/postgres.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { registryCommand } from '../src/cli/master-registry.js';
import { hostCommands } from '../src/cli/hosts.js';
import { selectFleetSession } from '../src/fleet.js';
import { accountRuntimeChecks } from '../src/host-readiness.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { startLoginHomeServer, createLoginHomeClient, ensureLoginHomeTokenFile, loginHomeUnitContent, withBorrowedLogin } from '../src/login-home.js';
import type { Principal, Work } from '../src/model.js';
import type { AgentRegistry as Registry } from '../src/model/registry.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import { accountStatus } from '../web/agent-status.js';
import { FleetOverview, whyText } from '../web/pages/fleet.js';

const proof = 'integration:login-home-lends-accounts-across-lead-machines';

const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'master', role: 'coordinator' };
const tokens = new Map<string, string>([
  ['operator', `operator-${'t'.repeat(40)}`],
  ['master', `master-${'t'.repeat(40)}`],
]);

test(`${proof} — host B dispatches local and build-machine sessions borrowing host A login in memory without --home from B disk, refreshed tokens land only on A, one refresh lease at a time, and host A down reads login home unreachable`, async () => {
  const dir = await temporaryDirectory('login-home');
  const hostAHome = join(dir, 'host-a-claude');
  const hostBDir = join(dir, 'host-b-disk');
  const store = await withDatabase('login-home');
  let closePlane: (() => Promise<void>) | undefined;
  let closeLoginHome: (() => Promise<void>) | undefined;

  try {
    await mkdir(hostAHome, { recursive: true, mode: 0o700 });
    await mkdir(hostBDir, { recursive: true, mode: 0o700 });
    const v1Body = JSON.stringify({ claudeAiOauth: { accessToken: 'access-v1', refreshToken: 'refresh-v1' } });
    await writeFile(join(hostAHome, '.credentials.json'), v1Body, { mode: 0o600 });

    await store.init();
    const engine = new Engine(store, 120, 'owner/project');
    const plane = await listen(server(engine, [
      { ...operator, token: tokens.get('operator')! },
      { ...coordinator, token: tokens.get('master')! },
    ]));
    closePlane = plane.close;

    const ok = (path: string, actor: Principal, body?: unknown) =>
      apiOk(plane.url, tokens.get(actor.id)!, path, { body });

    // Start the real login-home server on host A, verifying auto token creation & systemd unit content.
    const loginHomeTokenFile = join(dir, 'login-home.token');
    const createdToken = ensureLoginHomeTokenFile(loginHomeTokenFile);
    assert.equal(createdToken.created, true);
    assert.equal(ensureLoginHomeTokenFile(loginHomeTokenFile).created, false);
    const loginHomeToken = createdToken.token;
    const unit = loginHomeUnitContent({ execPath: '/usr/bin/node', cliPath: '/opt/mainworks.mjs', host: 'host-a', tokenFile: loginHomeTokenFile, homes: [hostAHome], bind: '100.64.0.1', port: 4395 });
    assert.match(unit, /ExecStart=.*host login-home serve/);
    assert.match(unit, /Restart=on-failure/);

    const loginHomeSrv = await startLoginHomeServer({
      host: 'host-a',
      token: loginHomeToken,
      allowedHomes: [hostAHome],
      leaseTtlMs: 300,
    });
    closeLoginHome = loginHomeSrv.close;

    // Register runtime, model, accounts placed on host-a and host-c, and a worker role.
    await ok('agent-registry/apply', operator, {
      runtimes: [{ name: 'claude', launch: { kind: 'claude', args: ['--permission-mode', 'bypassPermissions'], environment: {}, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: '.credentials.json' } }],
      models: [{ name: 'opus', id: 'claude-opus-4-6', cost: { inputPerMTok: 15, outputPerMTok: 75 }, capability: { tier: 'frontier', contextTokens: 200000 } }],
      accounts: [
        { name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'host-a', home: hostAHome } },
        { name: 'claude-c', runtime: 'claude', model: 'opus', credential: { host: 'host-c', home: join(dir, 'host-c-claude') } },
      ],
      roles: [{ name: 'worker', accounts: ['claude-a', 'claude-c'], concurrency: 2 }],
      reason: 'seed accounts on host-a and host-c',
    });

    // Mark claude-a logged in on host-a.
    await ok('agent-registry/observe', coordinator, {
      host: 'host-a',
      observations: [{ account: 'claude-a', quota: { state: 'available', loggedIn: true, reason: null, resetsAt: null } }],
    });

    // Before naming a login home, host-b gets 'placed on host-a'.
    const beforeView = await ok('agent-registry?host=host-b', operator);
    assert.match(beforeView.accounts.find((a: any) => a.name === 'claude-a')?.ineligible ?? '', /placed on host-a/);

    // 1. Name host-a as the login home via CLI (one command).
    const operatorTokenFile = join(dir, 'operator.token');
    await writeFile(operatorTokenFile, `${tokens.get('operator')}\n`, { mode: 0o600 });
    await registryCommand(
      { hostId: 'host-a', url: plane.url, credentialFile: operatorTokenFile } as any,
      ['login-home', 'set', 'host-a', '--target', loginHomeSrv.url, '--reason', 'host-a holds agent logins'],
      { read: path => ok(path, operator), write: (path, data) => ok(path, operator, data) },
    );

    // 4. Placement check accepts the login home for host-b, while still refusing host-c.
    const afterView = await ok('agent-registry?host=host-b', operator);
    assert.equal(afterView.loginHome?.host, 'host-a');
    assert.equal(afterView.accounts.find((a: any) => a.name === 'claude-a')?.ineligible, null);
    assert.match(afterView.accounts.find((a: any) => a.name === 'claude-c')?.ineligible ?? '', /placed on host-c/);

    // Host readiness on host-b includes accounts placed on the login home (host-a).
    const fakeBin = join(dir, 'bin');
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const readiness = accountRuntimeChecks(await ok('agent-registry/document', operator), 'host-b', fakeBin);
    assert.ok(readiness.some(line => line.status === 'pass' && line.detail.includes('claude-a')), 'host-b readiness checks claude-a on login home');

    // 2. Host B dispatches a local worker session using claude-a through dispatchWork.
    //    The session wraps its runtime with `host login-home run`, borrows host A's login in memory,
    //    refreshes it to v2, and writes v2 back ONLY to host A's disk.
    const repo = await gitRepo({ label: 'login-home-repo', files: { 'README.md': 'hello\n' } });
    const baseHead = repo.head;

    const masterTokenFile = join(dir, 'master.token');
    await writeFile(masterTokenFile, `${tokens.get('master')}\n`, { mode: 0o600 });
    const workerTokenFile = join(dir, 'worker.token');
    await writeFile(workerTokenFile, `${tokens.get('master')}\n`, { mode: 0o600 });
    const fakeCli = join(dir, 'fake-cli.mjs');
    await writeFile(fakeCli, '#!/usr/bin/env node\n', { mode: 0o755 });

    await mkdir(join(repo.root, '.graphyard'), { recursive: true, mode: 0o700 });
    const workerProfile: WorkerProfile = {
      name: 'worker-1',
      agentName: 'worker-1',
      principal: 'worker-1',
      credentialFile: workerTokenFile,
      mode: 'launch',
      approvals: 'auto',
      agentArgs: [],
      environment: {},
    };
    await writeFile(join(repo.root, '.graphyard', 'master.json'), JSON.stringify({
      version: 1,
      url: plane.url,
      hostId: 'host-b',
      masterAgentName: 'master-b',
      repository: 'owner/project',
      baseBranch: 'main',
      credentialFile: masterTokenFile,
      cliPath: fakeCli,
      workers: [workerProfile],
      reviewers: [],
      producers: [],
      run: { intervalSeconds: 20, producerTimeoutMinutes: 120 },
      loginHome: { tokenFile: loginHomeTokenFile },
    }), { mode: 0o600 });

    const work = {
      id: 'w-9901',
      key: 'GY-9901',
      title: 'Test login home dispatch',
      summary: 's',
      why: 'w',
      simplest: 'x',
      criteria: [{ id: 'AC-1', text: 'works', proofs: [] }],
      stage: 'build',
      ready: true,
      releasedBy: 'operator',
      epoch: 0,
      lease: null,
      submission: null,
      reworkRequested: false,
      dependencies: [],
      exclusiveResources: [],
      plannedFiles: [],
      observationWindow: null,
    } as unknown as Work;

    const v2Body = JSON.stringify({ claudeAiOauth: { accessToken: 'access-v2', refreshToken: 'refresh-v2' } });
    let capturedLocalArgs: string[] = [];
    await dispatchWork(repo.root, work, workerProfile, {
      probe: { cacheMs: 0 },
      remoteHost: async () => null,
      prepare: async () => ({ epoch: 1, path: repo.root, branch: 'graphyard/gy-9901-1', base: baseHead }),
      release: async () => {},
      headless: async (_command, args) => {
        capturedLocalArgs = args;
        // Verify the local session wraps with `host login-home run` (session-owned borrow/write-back).
        const runIdx = args.indexOf('login-home');
        assert.ok(runIdx >= 0 && args[runIdx + 1] === 'run', `expected host login-home run wrapper in argv: ${args.join(' ')}`);
        // Execute the real `host login-home run` handler with a mock runtime that refreshes v1 -> v2.
        const sep = args.indexOf('--', runIdx);
        assert.ok(sep > runIdx);
        const lhFlags = args.slice(runIdx + 2, sep);
        const flagVal = (f: string) => { const i = lhFlags.indexOf(f); return i >= 0 ? lhFlags[i + 1] : undefined; };
        assert.equal(flagVal('--account'), 'claude-a');
        assert.equal(flagVal('--home'), hostAHome);
        assert.equal(flagVal('--home-var'), 'CLAUDE_CONFIG_DIR');
        const mockRuntime = join(dir, 'mock-local-runtime.mjs');
        await writeFile(mockRuntime, `
          import { readFileSync, writeFileSync } from 'node:fs';
          import { join } from 'node:path';
          const home = process.env.CLAUDE_CONFIG_DIR;
          if (!home || home === ${JSON.stringify(hostAHome)} || home.startsWith(${JSON.stringify(hostBDir)})) process.exit(42);
          const before = JSON.parse(readFileSync(join(home, '.credentials.json'), 'utf8'));
          if (before.claudeAiOauth.accessToken !== 'access-v1') process.exit(43);
          writeFileSync(join(home, '.credentials.json'), ${JSON.stringify(v2Body)}, { mode: 0o600 });
        `, { mode: 0o755 });
        const hostCmd = hostCommands.find(c => c.name === 'host')!;
        await hostCmd.run({
          id: 'login-home',
          args: ['run', ...lhFlags, '--', process.execPath, mockRuntime],
        } as any, undefined as any);
        assert.equal(process.exitCode ?? 0, 0);
        return 'done';
      },
    });
    assert.ok(capturedLocalArgs.length > 0);
    assert.equal(await readFile(join(hostAHome, '.credentials.json'), 'utf8'), v2Body, 'refreshed token from local session on host B lands on host A');
    assert.equal(existsSync(join(hostBDir, '.credentials.json')), false, 'no login file copied to host B disk');

    // AC-2: Host B dispatches a worker to a remote build machine.
    // Verify remote worker launch NEVER hands over --home or any path from host B's disk.
    let capturedRemoteArgs: string[] = [];
    await dispatchWork(repo.root, work, workerProfile, {
      probe: { cacheMs: 0 },
      remoteHost: async () => 'gy-compute@builder-1',
      prepare: async () => ({ epoch: 2, path: repo.root, branch: 'graphyard/gy-9901-2', base: baseHead }),
      release: async () => {},
      headless: async (_command, args) => {
        capturedRemoteArgs = args;
        return 'done';
      },
    });
    const sessionIdx = capturedRemoteArgs.indexOf('session');
    assert.ok(sessionIdx >= 0 && capturedRemoteArgs[sessionIdx - 1] === 'host', 'expected host session in remote dispatch argv');
    const remoteSep = capturedRemoteArgs.indexOf('--', sessionIdx);
    const remoteFlags = capturedRemoteArgs.slice(sessionIdx + 1, remoteSep);
    assert.equal(remoteFlags.includes('--home'), false, `AC-2: remote worker launch must never pass --home: ${remoteFlags.join(' ')}`);
    assert.equal(remoteFlags.some(w => w.startsWith(hostBDir) || w.startsWith('/dev/shm/')), false, `AC-2: remote worker launch must not pass launching host disk or tmpfs paths: ${remoteFlags.join(' ')}`);
    assert.ok(remoteFlags.includes('--login-home-url'), 'remote worker launch passes --login-home-url');
    assert.ok(remoteFlags.includes('--login-home-dir'), 'remote worker launch passes --login-home-dir');
    assert.ok(remoteFlags.includes('--conversation'), 'resumable build-machine sessions retain their conversation');

    await ok('agent-registry/apply', operator, {
      runtimes: [{ name: 'claude', launch: { kind: 'claude', args: [], headlessArgs: ['--print', '{request}'], environment: {}, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: '.credentials.json' } }],
      reason: 'use a one-shot launch contract',
    });
    await dispatchWork(repo.root, work, workerProfile, {
      probe: { cacheMs: 0 },
      remoteHost: async () => 'gy-compute@builder-1',
      prepare: async () => ({ epoch: 3, path: repo.root, branch: 'graphyard/gy-9901-3', base: baseHead }),
      release: async () => {},
      headless: async (_command, args) => { capturedRemoteArgs = args; return 'done'; },
    });
    assert.ok(capturedRemoteArgs.includes('--login-home-url'), 'one-shot build-machine sessions still borrow logins');
    assert.equal(capturedRemoteArgs.includes('--conversation'), false, 'a remote contract with no continue form must not retain transcripts');

    // Exercise the login-home client handover (same protocol remote build sessions use) refreshing v2 -> v3.
    const lhClient = createLoginHomeClient({ url: loginHomeSrv.url, host: 'host-a', token: loginHomeToken });
    const refreshedPath = join(hostAHome, '.credentials.json');
    const v3Body = JSON.stringify({ claudeAiOauth: { accessToken: 'access-v3', refreshToken: 'refresh-v3' } });
    const buildBorrow = await lhClient.lend({ account: 'claude-a', home: hostAHome, sessionId: 'build-sess-1', holder: 'host-b', factory: 'owner/project' });
    assert.equal(buildBorrow.canRefresh, true);
    assert.equal(Buffer.from(buildBorrow.files[refreshedPath]!, 'base64').toString('utf8'), v2Body);
    const buildReturn = await lhClient.returnFiles({
      account: 'claude-a',
      home: hostAHome,
      leaseId: buildBorrow.leaseId!,
      files: { [refreshedPath]: Buffer.from(v3Body).toString('base64') },
    });
    assert.equal(buildReturn.accepted, true);
    assert.equal(await readFile(refreshedPath, 'utf8'), v3Body, 'refreshed token from build session lands only on host A');

    // 3. Two concurrent sessions on claude-a: only the first holds the refresh lease and receives refreshToken.
    const s1 = await lhClient.lend({ account: 'claude-a', home: hostAHome, sessionId: 'sess-1', holder: 'host-b' });
    assert.equal(s1.canRefresh, true);
    assert.ok(s1.leaseId);
    const s1Creds = JSON.parse(Buffer.from(s1.files[refreshedPath]!, 'base64').toString('utf8'));
    assert.equal(s1Creds.claudeAiOauth.accessToken, 'access-v3');
    assert.equal(s1Creds.claudeAiOauth.refreshToken, 'refresh-v3', 'lease holder receives the refresh token');

    let s2SawRefreshToken = true;
    await withBorrowedLogin(lhClient, { account: 'claude-a', home: hostAHome, sessionId: 'sess-2', holder: 'host-b' }, async ({ memoryHome, canRefresh, leaseId }) => {
      assert.equal(canRefresh, false, 'second concurrent session does not hold the refresh lease');
      assert.equal(leaseId, null);
      const s2Creds = JSON.parse(await readFile(join(memoryHome, '.credentials.json'), 'utf8'));
      assert.equal(s2Creds.claudeAiOauth.accessToken, 'access-v3', 'second session still receives the access token');
      s2SawRefreshToken = 'refreshToken' in s2Creds.claudeAiOauth;
      assert.equal(s2SawRefreshToken, false, 'second session does NOT receive the refresh token so its runtime cannot rotate it');
      await writeFile(join(memoryHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'rogue-v4', refreshToken: 'rogue-refresh' } }), { mode: 0o600 });
    });
    assert.equal(s2SawRefreshToken, false);
    assert.equal(await readFile(refreshedPath, 'utf8'), v3Body, 'second session runtime cannot overwrite host A token');

    // Direct /return without a valid lease is rejected.
    const s2Return = await lhClient.returnFiles({
      account: 'claude-a',
      home: hostAHome,
      leaseId: 'not-a-valid-lease',
      files: { [refreshedPath]: Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'rogue-v4', refreshToken: 'rogue-refresh' } })).toString('base64') },
    });
    assert.equal(s2Return.accepted, false);
    assert.equal(await readFile(refreshedPath, 'utf8'), v3Body, 'non-lease holder cannot overwrite host A token');

    // Session 1 returns its refreshed token: accepted and lease released.
    const v4Body = JSON.stringify({ claudeAiOauth: { accessToken: 'access-v4', refreshToken: 'refresh-v4' } });
    const s1Return = await lhClient.returnFiles({
      account: 'claude-a',
      home: hostAHome,
      leaseId: s1.leaseId!,
      files: { [refreshedPath]: Buffer.from(v4Body).toString('base64') },
    });
    assert.equal(s1Return.accepted, true);
    assert.equal(await readFile(refreshedPath, 'utf8'), v4Body);

    // Abandoned lease expires after TTL when holder disappears.
    const abandoned = await lhClient.lend({ account: 'claude-a', home: hostAHome, sessionId: 'sess-abandoned', holder: 'host-b' });
    assert.equal(abandoned.canRefresh, true);
    await new Promise(resolve => setTimeout(resolve, 350));
    const afterExpiry = await lhClient.lend({ account: 'claude-a', home: hostAHome, sessionId: 'sess-after-expiry', holder: 'host-b' });
    assert.equal(afterExpiry.canRefresh, true, 'lease is released when holder disappears');
    await lhClient.release({ account: 'claude-a', leaseId: afterExpiry.leaseId! });

    // 5. Host A goes down: accounts read 'login home unreachable' with host A's name,
    //    never a false 'not logged in', and are never removed.
    await closeLoginHome();
    closeLoginHome = undefined;

    await assert.rejects(
      selectFleetSession(
        { url: plane.url, hostId: 'host-b', credentialFile: masterTokenFile, repository: 'owner/project', loginHome: { tokenFile: loginHomeTokenFile } },
        'worker',
        { name: 'worker' },
        { cacheMs: 0 },
      ),
      (error: Error) => {
        assert.match(error.message, /login home unreachable \(host-a\)/);
        assert.doesNotMatch(error.message, /is not logged in/);
        return true;
      },
    );

    const downView = await ok('agent-registry?host=host-b', operator);
    const downA = downView.accounts.find((a: any) => a.name === 'claude-a');
    assert.ok(downA, 'account is never removed when login home is unreachable');
    assert.equal(downA.loggedIn, true, 'loggedIn is never falsely flipped to false');
    assert.match(downA.ineligible, /login home unreachable \(host-a\)/);
    assert.doesNotMatch(downA.ineligible, /not logged in/);

    // Settings › Agents renders the unreachable state in plain words without a false 'Sign-in needed' or account-name prefix.
    const now = Date.now();
    const downStatus = accountStatus(downA, downView, now);
    assert.equal(downStatus.chip, 'unavailable');
    assert.equal(downStatus.reason, 'login home unreachable (host-a)');
    const downWhy = whyText(downA, downStatus, downView, now);
    assert.equal(downWhy.text, 'login home unreachable');
    const page = renderToStaticMarkup(createElement(FleetOverview, { fleet: downView, now }));
    const rowStart = page.indexOf('data-account-row="claude-a"');
    assert.ok(rowStart >= 0, 'claude-a has a row in Settings › Agents');
    const rowHtml = page.slice(rowStart, page.indexOf('</tr>', rowStart));
    assert.ok(rowHtml.includes('<td data-label="Why" class="why" title="login home unreachable (host-a)">login home unreachable</td>'), `expected plain unreachable text in Why cell, got: ${rowHtml}`);
    assert.ok(!rowHtml.includes('Sign-in needed'), `row must never show false Sign-in needed: ${rowHtml}`);
    assert.ok(!rowHtml.includes('claude-a: login home unreachable'), `row must omit account-name prefix: ${rowHtml}`);

    const doc: Registry = await ok('agent-registry/document', operator);
    assert.ok(doc.accounts.some(a => a.name === 'claude-a'), 'account remains in registry document');
  } finally {
    await closeLoginHome?.();
    await closePlane?.();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test(`${proof} — a local rework whose conversation is gone borrows again for its fresh fallback`, async () => {
  const dir = await temporaryDirectory('login-home-fresh');
  const home = join(dir, 'host-a');
  const bin = join(dir, 'bin');
  await mkdir(home);
  await mkdir(bin);
  const credentials = join(home, '.credentials.json');
  const v1 = JSON.stringify({ claudeAiOauth: { accessToken: 'v1', refreshToken: 'r1' } });
  const v2 = JSON.stringify({ claudeAiOauth: { accessToken: 'v2', refreshToken: 'r2' } });
  await writeFile(credentials, v1);
  const tokenFile = join(dir, 'login-home.token');
  const { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: 'host-a', token, allowedHomes: [home] });
  const homesFile = join(dir, 'memory-homes');
  try {
    await writeFile(join(bin, 'claude'), `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.CLAUDE_CONFIG_DIR;
if (!home || !home.startsWith('/dev/shm/')) process.exit(21);
if (readFileSync(join(home, '.credentials.json'), 'utf8') !== ${JSON.stringify(v1)}) process.exit(22);
appendFileSync(${JSON.stringify(homesFile)}, home + '\\n');
if (process.argv.includes('--resume')) {
  console.error('No conversation found with session ID: gone');
  process.exit(1);
}
writeFileSync(join(home, '.credentials.json'), ${JSON.stringify(v2)});
`, { mode: 0o755 });
    let fallbackRan = false;
    let executionError: unknown;
    const started = await startHeadlessWorker({
      name: 'worker-fresh', work: 'GY-9903', subject: 'rework', epoch: 1,
      principal: 'worker', account: 'claude-a', kind: 'claude', args: [],
      environment: { PATH: `${bin}:${process.env.PATH ?? ''}`, CLAUDE_CONFIG_DIR: home },
      directory: dir, root: dir, prompt: 'resume work', session: 'gone', freshPrompt: 'start work',
      supervisor: [], timeoutMs: 30_000, startupMs: 30_000,
      loginHome: { url: loginHome.url, host: 'host-a', tokenFile, account: 'claude-a', home,
        homeVariable: 'CLAUDE_CONFIG_DIR', sessionId: 'rework', holder: 'host-b', cliPath: resolve('bin/graphyard.mjs') },
      exec: async (command, args, options) => {
        try {
          const execute = promisify(execFile);
          await assert.rejects(execute(command, args, { cwd: options.cwd, env: options.env }), /No conversation found/);
          const fresh: string[] = JSON.parse(await readFile(join(options.run, 'fresh.json'), 'utf8'));
          await execute(fresh[0]!, fresh.slice(1), { cwd: options.cwd, env: options.env });
          fallbackRan = true;
          return 'done';
        } catch (error) { executionError = error; throw error; }
      },
    });
    if (executionError) throw executionError;
    assert.equal(started.ended?.ok, true, 'fresh fallback succeeds with a borrowed login');
    assert.equal(fallbackRan, true);
    assert.equal(await readFile(credentials, 'utf8'), v2, 'fresh fallback writes refreshed tokens back to A');
    const homes = (await readFile(homesFile, 'utf8')).trim().split('\n');
    assert.equal(homes.length, 2, 'resume and fallback each borrow a login');
    assert.notEqual(homes[0], homes[1]);
    for (const memoryHome of homes) assert.equal(existsSync(memoryHome), false);
    const client = createLoginHomeClient({ url: loginHome.url, host: 'host-a', token });
    const next = await client.lend({ account: 'claude-a', home, sessionId: 'next', holder: 'host-b' });
    assert.equal(next.canRefresh, true, 'fallback releases the refresh lease');
    await client.release({ account: 'claude-a', leaseId: next.leaseId! });
  } finally {
    await loginHome.close();
    await rm(dir, { recursive: true, force: true });
  }
});
