import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startHeadlessWorker } from '../src/headless-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { startLoginHomeServer, createLoginHomeClient, ensureLoginHomeTokenFile } from '../src/login-home.js';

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
            return (await promisify(execFile)(command, args, { cwd: options.cwd, env: options.env })).stdout;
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
