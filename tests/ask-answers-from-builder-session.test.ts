import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { api, apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { onSearchPath } from '../src/runtime-binary.js';

const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const HOST = 'builder-test-host';

// Stand-in Claude investigator: requires its account login under CLAUDE_CONFIG_DIR and writable XDG/run directories.
const loginRequiringClaude = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const input = fs.readFileSync(0, 'utf8');
const question = /Question: (.*)/.exec(input)?.[1];
const configDir = process.env.CLAUDE_CONFIG_DIR;
if (!configDir || !fs.existsSync(path.join(configDir, '.credentials.json'))) {
  console.log('Not logged in · Please run /login');
  process.exit(1);
}
for (const variable of ['XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
  const dir = process.env[variable];
  if (!dir) continue;
  try {
    const probeDir = path.join(dir, 'investigator-probe');
    fs.mkdirSync(probeDir, { recursive: true });
    fs.writeFileSync(path.join(probeDir, 'run.log'), 'ok\\n');
  } catch (error) {
    console.error('Error: ' + (error.code || 'EACCES') + ': ' + variable + ' not writable at ' + dir);
    process.exit(1);
  }
}
if (process.env.FAKE_RECORD) {
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({
    home: process.env.HOME ?? null,
    claudeConfigDir: configDir,
    xdgDataHome: process.env.XDG_DATA_HOME ?? null,
    xdgStateHome: process.env.XDG_STATE_HOME ?? null,
    xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
    xdgCacheHome: process.env.XDG_CACHE_HOME ?? null,
  }));
}
console.log(JSON.stringify({ summary: 'Builder ask answered: ' + question, evidence: ['README.md:1'] }));
`;

// Stand-in OpenCode investigator: fails with auth error when its XDG_DATA_HOME lacks opencode/auth.json.
const loginRequiringOpencode = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
if (argv.includes('--help')) { console.log('opencode run [message..]'); process.exit(0); }
fs.readFileSync(0, 'utf8');
const dataHome = process.env.XDG_DATA_HOME;
if (!dataHome || !fs.existsSync(path.join(dataHome, 'opencode', 'auth.json'))) {
  console.error('Error: EACCES: no opencode login at ' + (dataHome || 'unset'));
  process.exit(1);
}
console.log(JSON.stringify({ summary: 'OpenCode answered', evidence: ['README.md:1'] }));
`;

function pathWithout(...programs: string[]): string {
  const entries = (process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(delimiter).filter(Boolean);
  const kept = entries.filter(dir => programs.every(program => !onSearchPath(program, dir)));
  const nodeDir = dirname(process.execPath);
  if (!kept.includes(nodeDir) && programs.every(program => !onSearchPath(program, nodeDir))) kept.unshift(nodeDir);
  return kept.join(delimiter);
}

test('integration:ask-answers-from-builder-session — ask from a confined Builder environment answers with the investigator account login and writable run directory', async () => {
  const store = await withDatabase('ask-builder-session');
  await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  const tokens = {
    operator: 'operator-' + 'a'.repeat(32),
    worker: 'worker-' + 'w'.repeat(32),
    coordinator: 'coord-' + 'c'.repeat(32),
  };
  const { url, close } = await listen(server(engine, [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: tokens.operator },
    { id: 'worker', role: 'worker', token: tokens.worker },
    { id: 'host-loop', role: 'coordinator', token: tokens.coordinator },
  ]));
  const ok = (path: string, body?: unknown, token = tokens.operator) => apiOk(url, token, path, { body });
  const call = (path: string, body?: unknown, token = tokens.operator) => api(url, token, path, { body });

  const readonlyData = await temporaryDirectory('ask-builder-ro-data');
  const readonlyConfig = await temporaryDirectory('ask-builder-ro-config');
  const readonlyState = await temporaryDirectory('ask-builder-ro-state');
  let poller: ReturnType<typeof setInterval> | null = null;
  try {
    const item = await ok('work', {
      type: 'bug', priority: 1, title: 'Builder asks investigator',
      why: 'w', simplest: 's',
      criteria: [{ id: 'AC-1', text: 'Asked', proofs: ['e2e:create-work-item'] }],
    });
    const { root: repo } = await gitRepo({ label: 'ask-builder-repo', files: { 'README.md': 'hello\n' } });
    const runtimeBin = await temporaryDirectory('ask-builder-runtime-bin');
    const claudeHome = await temporaryDirectory('ask-builder-claude-home');
    const opencodeHome = await temporaryDirectory('ask-builder-opencode-home');
    const confinedHome = await temporaryDirectory('ask-builder-confined-home');
    const compileCache = await temporaryDirectory('ask-builder-compile-cache');
    const record = join(compileCache, 'record.json');

    writeFileSync(join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'valid-token' } }));
    writeFileSync(join(runtimeBin, 'claude'), loginRequiringClaude, { mode: 0o755 });
    writeFileSync(join(runtimeBin, 'opencode'), loginRequiringOpencode, { mode: 0o755 });
    symlinkSync(process.execPath, join(runtimeBin, 'node'));

    // Make Builder XDG directories read-only, matching Builder bwrap confinement.
    mkdirSync(join(readonlyData, 'opencode'), { recursive: true });
    chmodSync(readonlyData, 0o555);
    chmodSync(readonlyConfig, 0o555);
    chmodSync(readonlyState, 0o555);

    await ok('agent-registry/apply', {
      runtimes: [
        {
          name: 'claude',
          description: 'Registered Claude investigator',
          launch: {
            kind: 'claude',
            args: [],
            environment: { PATH: runtimeBin, FAKE_RECORD: record },
            homeVariable: 'CLAUDE_CONFIG_DIR',
            modelFlag: '--model',
            login: 'CLAUDE_CONFIG_DIR={home} claude, then /login',
            loginFile: '.credentials.json',
            toolsFlag: '--allowedTools',
          },
        },
        {
          name: 'opencode',
          description: 'Registered OpenCode investigator',
          launch: {
            kind: 'opencode',
            args: [],
            environment: { PATH: runtimeBin },
            homeVariable: 'XDG_DATA_HOME',
            modelFlag: '--model',
            login: 'XDG_DATA_HOME={home} opencode auth login',
            loginFile: 'opencode/auth.json',
            toolsFlag: '--allowedTools',
          },
        },
      ],
      models: [{ name: 'opus', provider: 'Anthropic', id: 'claude-opus-4', cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong', contextTokens: null } }],
      accounts: [
        { name: 'claude-c', runtime: 'claude', model: 'opus', credential: { host: HOST, home: claudeHome }, enabled: true, maxSessions: null },
        { name: 'opencode-a', runtime: 'opencode', model: 'opus', credential: { host: HOST, home: opencodeHome }, enabled: true, maxSessions: null },
      ],
      roles: [{ name: 'worker', accounts: ['claude-c', 'opencode-a'], concurrency: 1 }],
      reason: 'Register investigator accounts for builder ask test',
    });

    const builderEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: pathWithout('claude', 'codex', 'opencode', 'cursor-agent'),
      HOME: confinedHome,
      XDG_DATA_HOME: readonlyData,
      XDG_CONFIG_HOME: readonlyConfig,
      XDG_STATE_HOME: readonlyState,
      NODE_COMPILE_CACHE: compileCache,
      MAINWORKS_URL: url,
      MAINWORKS_TOKEN: tokens.worker,
      MAINWORKS_HOST_ID: HOST,
      GRAPHYARD_HERDR_AGENT_KIND: 'agy',
    };
    for (const key of [
      'GRAPHYARD_URL',
      'GRAPHYARD_TOKEN',
      'GRAPHYARD_TOKEN_FILE',
      'GRAPHYARD_HOST_ID',
      'GRAPHYARD_ASK_RUNTIME',
      'MAINWORKS_TOKEN_FILE',
      'MAINWORKS_ASK_RUNTIME',
      'CLAUDE_CONFIG_DIR',
      'CODEX_HOME',
      'CURSOR_CONFIG_DIR',
    ]) delete builderEnv[key];

    const runBuilderAsk = async (question: string) => {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, 'ask', item.key, question], { cwd: repo, env: builderEnv });
      return JSON.parse(stdout);
    };

    // 1. Standalone local fallback (no host coordinator polling): still gives the investigator a writable run dir and its own login.
    const localAnswer = await runBuilderAsk('What is in README locally?');
    assert.equal(localAnswer.failure, undefined, `expected investigator.answered, got failure: ${localAnswer.failure}`);
    assert.equal(localAnswer.kind, 'investigator.answered');
    assert.equal(localAnswer.summary, 'Builder ask answered: What is in README locally?');
    assert.deepEqual(localAnswer.evidence, ['README.md:1']);
    const seenLocal = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(seenLocal.claudeConfigDir, claudeHome);
    assert.notEqual(seenLocal.xdgDataHome, readonlyData);
    assert.notEqual(seenLocal.xdgConfigHome, readonlyConfig);
    assert.notEqual(seenLocal.xdgStateHome, readonlyState);

    // 2. Host-coordinator delegation (production Builder bwrap path): workers cannot poll coordinator endpoints, and the host pump runs outside Builder confinement.
    const forbidden = await call('investigator-asks/take', { host: HOST }, tokens.worker);
    assert.equal(forbidden.status, 403);

    const { investigatorAskPump } = await import('../src/daemon/investigator-ask.js');
    const pump = investigatorAskPump(repo, () => HOST, (path, body) => ok(path, body, tokens.coordinator));
    await pump(); // register coordinator as live on HOST
    poller = setInterval(() => { void pump().catch(() => {}); }, 50);

    const delegatedAnswer = await runBuilderAsk('What is in README via host?');
    assert.equal(delegatedAnswer.failure, undefined, `expected delegated investigator.answered, got failure: ${delegatedAnswer.failure}`);
    assert.equal(delegatedAnswer.kind, 'investigator.answered');
    assert.equal(delegatedAnswer.summary, 'Builder ask answered: What is in README via host?');
    assert.deepEqual(delegatedAnswer.evidence, ['README.md:1']);
    const seenHost = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(seenHost.claudeConfigDir, claudeHome, 'host-launched investigator uses the investigator account login home');
    assert.notEqual(seenHost.home, confinedHome, 'host-launched investigator does not run with the Builder confined HOME');
    assert.notEqual(seenHost.xdgDataHome, readonlyData);
    assert.notEqual(seenHost.xdgConfigHome, readonlyConfig);
    assert.notEqual(seenHost.xdgStateHome, readonlyState);

    // 3. When every runtime is unavailable, report every tried account and why in one line.
    rmSync(join(claudeHome, '.credentials.json'));
    const failed = await runBuilderAsk('What happens when no runtime is logged in?');
    assert.equal(failed.kind, 'investigator.failed');
    assert.equal(failed.summary, undefined);
    assert.doesNotMatch(failed.failure, /\n/);
    assert.match(failed.failure, /claude-c/, 'failure names claude-c');
    assert.match(failed.failure, /Not logged in/, 'failure gives claude-c reason');
    assert.match(failed.failure, /opencode-a/, 'failure names opencode-a');
    assert.match(failed.failure, /no opencode login/, 'failure gives opencode-a reason');
  } finally {
    if (poller) clearInterval(poller);
    chmodSync(readonlyData, 0o700);
    chmodSync(readonlyConfig, 0o700);
    chmodSync(readonlyState, 0o700);
    await close();
    await store.close();
  }
});
