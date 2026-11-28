import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { runCaretaker } from '../src/master/caretaker.js';
import { runPlanner } from '../src/master/planner.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { startLoginHomeServer, ensureLoginHomeTokenFile } from '../src/login-home.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { Principal } from '../src/model.js';
import { withEnv } from './helpers/env.js';
import { credentialMaskFor, masterCredentialMask, credentialMaskWords, readOnlyMountWrapper, sessionMountNamespaceWorks } from '../src/master/confinement.js';
const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'master', role: 'coordinator' };
const tokens = new Map([['operator', 'operator-' + 'r'.repeat(40)], ['master', 'master-' + 'r'.repeat(40)]]);

test('integration:login-home-every-role-borrows — caretaker and planner on host B borrow host A login in memory', async () => {
  const dir = await temporaryDirectory('login-home-roles', process.cwd());
  const hostAHome = join(dir, 'host-a-claude'), hostBRoot = join(dir, 'host-b'), worktree = join(dir, 'worktree');
  const store = await withDatabase('login-home-roles');
  let closePlane: (() => Promise<void>) | undefined;
  let closeLoginHome: (() => Promise<void>) | undefined;
  try {
    await mkdir(hostAHome, { recursive: true, mode: 0o700 });
    await mkdir(hostBRoot, { recursive: true, mode: 0o700 });
    await mkdir(worktree, { recursive: true, mode: 0o700 });
    const v1Body = JSON.stringify({ claudeAiOauth: { accessToken: 'access-v1', refreshToken: 'refresh-v1' } });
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
      runtimes: [{ name: 'claude', launch: { kind: 'claude', args: ['--permission-mode', 'bypassPermissions'], environment: { PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: '.credentials.json' } }],
      models: [{ name: 'opus', id: 'claude-opus-4-6', cost: { inputPerMTok: 15, outputPerMTok: 75 }, capability: { tier: 'frontier', contextTokens: 200000 } }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'host-a', home: hostAHome } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }, { name: 'caretaker', accounts: ['claude-a'], concurrency: 1 }],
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


    const fakeBin = join(dir, 'bin'), seen = join(dir, 'homes.jsonl');
    await mkdir(fakeBin);
    await writeFile(join(fakeBin, 'claude'), `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.CLAUDE_CONFIG_DIR;
if (!home?.startsWith('/dev/shm/')) throw new Error('login was not borrowed in memory');
const credentials = JSON.parse(readFileSync(join(home, '.credentials.json'), 'utf8'));
const previousRuns = existsSync(${JSON.stringify(seen)}) ? readFileSync(${JSON.stringify(seen)}, 'utf8').trim().split('\\n').length : 0;
if (credentials.claudeAiOauth.accessToken !== 'access-v1' + '-refreshed'.repeat(previousRuns)) throw new Error('missing borrowed or refreshed login');
if (existsSync(join(home, 'projects'))) throw new Error('one-shot session restored prior transcripts');
mkdirSync(join(home, 'projects', 'work'), { recursive: true });
writeFileSync(join(home, 'projects', 'work', 'conversation.jsonl'), 'one-shot transcript');
credentials.claudeAiOauth.accessToken += '-refreshed';
writeFileSync(join(home, '.credentials.json'), JSON.stringify(credentials));
appendFileSync(${JSON.stringify(seen)}, JSON.stringify(home) + '\\n');
console.log('[]');
`, { mode: 0o755 });
    const config = masterConfigSchema.parse({ version: 1, url: plane.url, hostId: 'host-b',
      credentialFile: masterTokenFile, cliPath: resolve('bin/graphyard.mjs'), repository: 'owner/project',
      baseBranch: 'main', masterAgentName: 'master-b', workers: [], loginHome: { tokenFile: loginHomeTokenFile } });
    let calls = 0;
    let executionError: unknown;
    const headless: HeadlessExec = async (command, args, options) => {
      try {
        assert.ok(args.includes('login-home'), 'every role carries the login-home wrapper');
        assert.equal(args.includes('--conversation'), false, 'one-shot roles must not persist conversations');
        const { stdout } = await promisify(execFile)(command, args.map(arg => arg === 'claude' ? join(fakeBin, 'claude') : arg), { cwd: options.cwd,
          env: { ...options.env, PATH: `${fakeBin}:${process.env.PATH}` } });
        calls++;
        return stdout;
      } catch (error) { executionError = error; throw error; }
    };
    for (let cycle = 0; cycle < 2; cycle++) {
      await runCaretaker(hostBRoot, config, { headless });
      if (executionError) throw executionError;
      assert.equal(calls, cycle * 2 + 1, 'caretaker ran with the borrowed login');
      await runPlanner(hostBRoot, config, { brief: 'Build useful things', openTitles: [] }, {
        headless, flow: async () => null, workSnapshot: async () => ({ work: [] }), createWork: async () => null,
      });
      if (executionError) throw executionError;
      assert.equal(calls, cycle * 2 + 2, 'planner ran with the borrowed login');
    }
    const homes: string[] = (await readFile(seen, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(homes.length, 4);
    for (const home of homes) assert.equal(existsSync(home), false, 'session removes its borrowed home');
    assert.equal(JSON.parse(await readFile(credPath, 'utf8')).claudeAiOauth.accessToken, 'access-v1' + '-refreshed'.repeat(4));
    assert.equal(existsSync(join(hostAHome, '.mainworks-conversations')), false, 'one-shot transcripts are not stored on the login home');
    assert.equal(existsSync(join(hostBRoot, '.credentials.json')), false);
  } finally {
    await closeLoginHome?.();
    await closePlane?.();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const native of [false, true]) test(`integration:login-home-every-role-borrows — ${native ? 'confined sessions cannot read' : 'all role masks hide'} default and environment login-home tokens without loginHome config`, async () => {
  const dir = await temporaryDirectory('login-home-token-mask', process.cwd());
  const home = join(dir, 'home'), checkout = join(dir, 'checkout'), configHome = join(home, '.config', 'installation');
  const defaults = [join(home, '.config', 'mainworks', 'login-home.token'), join(home, '.config', 'graphyard', 'login-home.token')];
  const override = join(home, 'external', 'login-home.token'), configured = join(home, 'configured', 'login-home.token');
  const own = join(home, 'worker', 'token'), blank = join(dir, 'blank');
  try {
    await mkdir(checkout);
    await mkdir(configHome, { recursive: true });
    for (const path of [...defaults, override, configured, own, blank]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, path === own ? 'worker-token' : 'login-home-secret', { mode: path === blank ? 0 : 0o600 });
    }
    for (const key of ['MAINWORKS_LOGIN_HOME_TOKEN_FILE', 'GRAPHYARD_LOGIN_HOME_TOKEN_FILE']) {
      await withEnv({ HOME: home, MAINWORKS_LOGIN_HOME_TOKEN_FILE: undefined, GRAPHYARD_LOGIN_HOME_TOKEN_FILE: undefined, [key]: override }, async () => {
        for (const config of [{}, { loginHome: { tokenFile: configured } }]) {
          const secrets = [...defaults, override, ...(config.loginHome ? [configured] : [])];
          const masks = [credentialMaskFor(config, { credentialFile: own }, configHome), masterCredentialMask(config, [], configHome)];
          for (const mask of masks) {
            const words = credentialMaskWords(mask, [checkout], blank);
            for (const path of secrets) assert.ok(words.some((word, index) => word === path && words[index - 2] === '--ro-bind' && words[index - 1] === blank), `mask hides ${path}`);
            if (!native) continue;
            assert.equal(await sessionMountNamespaceWorks(), true, 'mount namespaces work on this host');
            const wrapper = readOnlyMountWrapper({ coordinatorRoot: checkout, sessionDirectory: checkout, credentialMask: mask, secretsBus: null });
            const script = `const fs = require('node:fs'); for (const path of ${JSON.stringify(secrets)}) { try { fs.readFileSync(path); process.exit(21); } catch {} } if (fs.readFileSync(${JSON.stringify(own)}, 'utf8') !== 'worker-token') process.exit(22);`;
            const result = spawnSync(wrapper[0]!, [...wrapper.slice(1), process.execPath, '-e', script], { cwd: checkout, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr || 'login-home token was readable or worker token was hidden');
          }
        }
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
