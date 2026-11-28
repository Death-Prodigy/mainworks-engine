import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { startHeadlessWorker } from '../src/headless-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { sessionBoot } from '../src/remote-session.js';
import { startLoginHomeServer, createLoginHomeClient, ensureLoginHomeTokenFile, withBorrowedLogin } from '../src/login-home.js';

test('integration:login-home-rework-resumes-conversation — a custom one-shot contract does not retain worker transcripts', async () => {
  const dir = await temporaryDirectory('login-home-one-shot');
  try {
    let words: string[] = [];
    const started = await startHeadlessWorker({
      name: 'worker', work: 'GY-9904', subject: 'one shot', epoch: 1,
      principal: 'worker', account: 'claude-a', kind: 'claude', args: [], environment: {},
      contract: { args: [], headlessArgs: ['--print', '{request}'] },
      directory: dir, root: dir, prompt: 'perform one task', supervisor: [],
      timeoutMs: 30_000, startupMs: 30_000,
      loginHome: { url: 'http://host-a:1234', host: 'host-a', tokenFile: join(dir, 'token'),
        account: 'claude-a', home: '/host-a-only/login', sessionId: 'one-shot', holder: 'host-b',
        cliPath: resolve('bin/graphyard.mjs') },
      exec: async (_command, args) => { words = args; return ''; },
    });
    assert.equal(started.ended?.ok, true);
    assert.ok(words.includes('login-home'), 'one-shot sessions still borrow the account login');
    assert.equal(words.includes('--conversation'), false, 'a contract with no continue form must not retain transcripts');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [kind, variable, state] of [
  ['claude', 'CLAUDE_CONFIG_DIR', 'projects/work/conversation-1.jsonl'],
  ['codex', 'CODEX_HOME', 'sessions/2026/11/28/conversation-1.jsonl'],
  ['opencode', 'XDG_DATA_HOME', 'opencode/storage/session/project/conversation-1.json'],
]) test(`integration:login-home-rework-resumes-conversation — ${kind} finds its conversation after the first borrowed home is removed`, async () => {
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
    await writeFile(join(bin, kind!), `#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
if (process.argv.includes('--help')) { console.log('--standalone'); process.exit(0); }
const home = process.env[${JSON.stringify(variable)}];
if (!home || !home.startsWith('/dev/shm/')) process.exit(21);
if (readFileSync(join(home, '.credentials.json'), 'utf8') !== ${JSON.stringify(v1)}) process.exit(22);
appendFileSync(${JSON.stringify(homesFile)}, home + '\\n');
const transcript = join(home, ${JSON.stringify(state)});
const folder = dirname(transcript);
if (process.argv.includes('--resume') || process.argv.includes('resume') || process.argv.includes('--session')) {
  if (readFileSync(transcript, 'utf8') !== 'first attempt context') throw new Error('conversation missing');
  writeFileSync(join(home, '.credentials.json'), ${JSON.stringify(v2)});
} else {
  mkdirSync(folder, { recursive: true });
  writeFileSync(transcript, 'first attempt context');
}

`, { mode: 0o755 });
    const run = async (session?: string) => {
      let executionError: unknown;
      const started = await startHeadlessWorker({
        name: 'worker-resume', work: 'GY-9903', subject: 'rework', epoch: session ? 2 : 1,
        principal: 'worker', account: 'claude-a', kind: kind!, args: [],
        environment: { PATH: `${bin}:${process.env.PATH ?? ''}`, [variable!]: home },
        directory: dir, root: dir, prompt: session ? 'continue work' : 'first attempt', session,
        supervisor: [], timeoutMs: 30_000, startupMs: 30_000,
        loginHome: { url: loginHome.url, host: 'host-a', tokenFile, account: 'claude-a', home,
          homeVariable: variable!, sessionId: session ? 'rework' : 'initial', holder: session ? 'host-c' : 'host-b',
          factory: 'owner/project', cliPath: resolve('bin/graphyard.mjs') },
        exec: async (command, args, options) => {
          try {
            assert.ok(args.includes('login-home'), 'resume carries the borrowing wrapper');
            // The borrowing CLI is a real process; name the fixture explicitly so an installed
            // runtime on the test host can never receive this request.
            const runtime = args.indexOf('--') + 1;
            assert.equal(args[runtime], kind);
            const fixtureArgs = [...args];
            fixtureArgs.splice(runtime, 1, process.execPath, join(bin, kind!));
            return (await promisify(execFile)(command, fixtureArgs, { cwd: options.cwd, env: options.env, timeout: 20_000 })).stdout;
          } catch (error) { executionError = error; throw error; }
        },
      });
      if (executionError) throw executionError;
      assert.equal(started.ended?.ok, true);
    };
    await run();
    const firstHome = (await readFile(homesFile, 'utf8')).trim();
    assert.equal(existsSync(firstHome), false, 'first home is gone before rework');
    await run('conversation-1');
    assert.equal(await readFile(credentials, 'utf8'), v2, 'resumed session writes refreshed tokens back to A');
    const homes = (await readFile(homesFile, 'utf8')).trim().split('\n');
    assert.equal(homes.length, 2, 'both attempts borrow a login');
    assert.notEqual(homes[0], homes[1]);
    for (const memoryHome of homes) assert.equal(existsSync(memoryHome), false);
    const client = createLoginHomeClient({ url: loginHome.url, host: 'host-a', token });
    const next = await client.lend({ account: 'claude-a', home, sessionId: 'next', holder: 'host-b' });
    assert.equal(next.canRefresh, true, 'resume releases the refresh lease');
    await client.release({ account: 'claude-a', leaseId: next.leaseId! });
  } finally {
    await loginHome.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('integration:login-home-rework-resumes-conversation — another work item retains its state without the refresh lease', async () => {
  const home = await temporaryDirectory('login-home-concurrent-state');
  const token = 'fixture-token';
  const credentials = JSON.stringify({ tokens: { access_token: 'access', refresh_token: 'refresh' } });
  await writeFile(join(home, 'auth.json'), credentials);
  const server = await startLoginHomeServer({ host: 'host-a', token, allowedHomes: [home] });
  const client = createLoginHomeClient({ url: server.url, host: 'host-a', token });
  try {
    const holder = await client.lend({ account: 'codex', home, holder: 'host-b', sessionId: 'one', conversation: 'repo:GY-1' });
    await withBorrowedLogin(client, { account: 'codex', home, holder: 'host-c', sessionId: 'two', conversation: 'repo:GY-2' }, async ({ memoryHome, canRefresh }) => {
      assert.equal(canRefresh, false);
      await mkdir(join(memoryHome, 'sessions'));
      await writeFile(join(memoryHome, 'sessions', 'two.jsonl'), 'second work context');
      await writeFile(join(memoryHome, 'auth.json'), 'must not replace the login');
    });
    assert.equal(await readFile(join(home, 'auth.json'), 'utf8'), credentials);
    await client.release({ account: 'codex', leaseId: holder.leaseId! });
    const resumed = await client.lend({ account: 'codex', home, holder: 'host-c', sessionId: 'three', conversation: 'repo:GY-2' });
    assert.equal(Buffer.from(resumed.conversationFiles!['sessions/two.jsonl']!, 'base64').toString(), 'second work context');
    await client.release({ account: 'codex', leaseId: resumed.leaseId! });
    const other = await client.lend({ account: 'codex', home, holder: 'host-b', sessionId: 'four', conversation: 'repo:GY-1' });
    assert.deepEqual(other.conversationFiles, {}, 'one work item never reads another work item\'s conversation');
    await client.release({ account: 'codex', leaseId: other.leaseId! });
  } finally {
    await server.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('integration:login-home-rework-resumes-conversation — build-machine handover returns new and unchanged conversation files', async () => {
  const dir = await temporaryDirectory('login-home-remote-state');
  const memory = await temporaryDirectory('login-home-remote-state', '/dev/shm');
  const repo = await gitRepo({ label: 'login-home-remote-state', files: { 'README.md': 'fixture' } });
  const transcript = join(memory, 'sessions', 'conversation.jsonl');
  const unchanged = join(memory, 'sessions', 'prior.jsonl');
  try {
    const output = await new Promise<string>((done, reject) => {
      const child = spawn('python3', ['-I', '-c', sessionBoot.replaceAll('/tmp/mainworks-session', join(dir, 'session')),
        process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(transcript)}, 'new conversation')`],
      { cwd: repo.root, env: { ...process.env, HOME: memory }, stdio: ['pipe', 'pipe', 'pipe'] });
      let printed = '';
      child.stderr.on('data', data => { printed += data; });
      child.on('error', reject);
      child.on('close', code => code === 0 ? done(printed) : reject(new Error(printed)));
      child.stdin.write(JSON.stringify({ files: { [unchanged]: Buffer.from('prior context').toString('base64') }, back: [], conversation: [join(memory, 'sessions')] }) + '\n');
    });
    const frame = output.split('\n').find(line => line.startsWith('\u001emainworks-login '));
    assert.ok(frame, 'remote session sends its final home state');
    const files = JSON.parse(frame.slice('\u001emainworks-login '.length));
    assert.equal(Buffer.from(files[transcript], 'base64').toString(), 'new conversation');
    assert.equal(Buffer.from(files[unchanged], 'base64').toString(), 'prior context', 'snapshot retains unchanged transcripts too');
  } finally {
    await rm(memory, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});
