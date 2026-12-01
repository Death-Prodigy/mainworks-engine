// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { moveInstall } from '../src/install/move.js';

const admin = 'move-runtime-clis-admin-'.padEnd(40, 'a');
const token = 'move-runtime-clis-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_runtime_clis', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

/** A ready stand-in target with exactly the runtime CLIs RUNTIMES. */
const runtimesTarget = (dir: string, runtimes: readonly string[]) => standInTarget(dir, {
  bwrap: 'case "$*" in */bin/true*) exit 0 ;; *) exit 1 ;; esac',
  claude: null,
  ...Object.fromEntries(runtimes.map(cli => [cli, `[ "$1" = "--version" ] && { echo "${cli} 1.0.0"; exit 0; }\nexit 1`])),
});

test('integration:install-move-checks-runtime-clis — checks configured account runtime CLIs on target before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-runtime-clis');
  const configHome = join(scratch, 'config');
  const sshBin = join(scratch, 'ssh-bin');
  const agyRuntime = {
    name: 'agy',
    description: 'Antigravity CLI',
    launch: { kind: 'agy', args: [], environment: {}, homeVariable: null, modelFlag: null, login: null, loginFile: null },
  };
  const { root, directory, units } = await moveFixture(scratch, { url, admin, token, configHome, registry: {
    runtimes: [...proposedRuntimes.filter(r => ['claude', 'codex', 'pi'].includes(r.name)), agyRuntime],
    accounts: [
      { name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } },
      { name: 'codex-a', runtime: 'codex', model: 'default', credential: { host: 'old-host', home: null } },
    ],
    roles: [{ name: 'worker', accounts: ['claude-a', 'codex-a'], concurrency: 1 }],
  } });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sshBin);
  const accountHosts = async () => (await apiOk(url, token, 'agent-registry/document')).accounts.map((a: any) => a.credential.host as string);
  const basePath = process.env.PATH ?? '';

  // 1. Target has claude but lacks codex: --plan, move, and move --start refuse naming codex only,
  // with no unit stopped, and never check unused runtimes (pi, agy).
  const noCodexBin = join(scratch, 'target-no-codex');
  await runtimesTarget(noCodexBin, ['claude']);
  const noCodexLog = join(scratch, 'ssh-no-codex.log');
  const stoppedNoCodex = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noCodexBin, FAKE_SSH_LOG: noCodexLog }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedNoCodex.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing codex, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /\bcodex\b/i);
    assert.match(plan.refusals[0]!, /install/i);
    assert.doesNotMatch(plan.refusals[0]!, /\b(claude|pi|agy)\b/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'codex refusal is a single line');
    assert.deepEqual(stoppedNoCodex.calls, [], '--plan stops nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: stoppedNoCodex.stop,
        }),
        (error: Error) => {
          assert.match(error.message, /\bcodex\b/i);
          assert.match(error.message, /install/i);
          assert.doesNotMatch(error.message, /\b(claude|pi|agy)\b/i);
          assert.ok(!error.message.includes('\n'), 'single missing CLI refuses in one line');
          return true;
        },
      );
    }
    assert.deepEqual(stoppedNoCodex.calls, [], 'no unit was stopped when target lacks codex');
    assert.deepEqual(await accountHosts(), ['old-host', 'old-host'], 'no account was re-pointed');
  });
  const loggedNoCodex = await readFile(noCodexLog, 'utf8');
  assert.match(loggedNoCodex, /^'?claude'? '?--version'?$/m, 'claude --version was checked');
  assert.match(loggedNoCodex, /^'?codex'? '?--version'?$/m, 'codex --version was checked');
  assert.ok(!/^'?(pi|agy)(?:'|\b)/m.test(loggedNoCodex), `unused runtimes must never be checked, saw:\n${loggedNoCodex}`);

  // 2. Target lacks both claude and codex: both refusals appear, one line each, nothing stopped.
  const noRuntimesBin = join(scratch, 'target-no-runtimes');
  await runtimesTarget(noRuntimesBin, []);
  const stoppedBoth = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noRuntimesBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedBoth.stop,
    });
    assert.equal(plan.refusals.length, 2, `expected 2 refusals (claude and codex), got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /\bclaude\b/i.test(line) && /install/i.test(line)), `expected claude refusal in ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /\bcodex\b/i.test(line) && /install/i.test(line)), `expected codex refusal in ${JSON.stringify(plan.refusals)}`);
    for (const line of plan.refusals) assert.ok(!line.includes('\n'), `each refusal is one line: ${line}`);
    assert.deepEqual(stoppedBoth.calls, []);
  });

  // 3. Target has both claude and codex (still lacking unused pi and agy): --plan has no refusals.
  const readyBin = join(scratch, 'target-ready');
  await runtimesTarget(readyBin, ['claude', 'codex']);
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'ready target with claude and codex has no refusals');
  });

  // 4. Duplicate accounts on one runtime (two claude accounts) plus a pi account:
  // each used CLI is checked once and refused once when missing.
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: [...proposedRuntimes.filter(r => ['claude', 'codex', 'pi'].includes(r.name)), agyRuntime],
      models: [{ name: 'default', id: null }],
      accounts: [
        { name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } },
        { name: 'claude-b', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } },
        { name: 'codex-a', runtime: 'codex', model: 'default', credential: { host: 'old-host', home: null } },
        { name: 'pi-a', runtime: 'pi', model: 'default', credential: { host: 'old-host', home: null } },
      ],
      roles: [{ name: 'worker', accounts: ['claude-a', 'claude-b', 'codex-a', 'pi-a'], concurrency: 1 }],
      reason: 'fixture-dedupe',
    },
  });
  const dedupeLog = join(scratch, 'ssh-dedupe.log');
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin, FAKE_SSH_LOG: dedupeLog }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing pi, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /\bpi\b/i);
    assert.match(plan.refusals[0]!, /install/i);
  });
  const claudeChecks = (await readFile(dedupeLog, 'utf8')).split('\n').filter(line => /^'?claude'? '?--version'?$/.test(line));
  assert.equal(claudeChecks.length, 1, 'claude --version is checked once even with two claude accounts');

  // 5. Accounts on another host and disabled accounts on the source host are ignored:
  // a target with only claude is not refused when codex lives on a separate worker host
  // and pi is disabled on old-host.
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: [...proposedRuntimes.filter(r => ['claude', 'codex', 'pi'].includes(r.name)), agyRuntime],
      models: [{ name: 'default', id: null }],
      accounts: [
        { name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } },
        { name: 'codex-a', runtime: 'codex', model: 'default', credential: { host: 'worker-box', home: null } },
        { name: 'pi-a', runtime: 'pi', model: 'default', enabled: false, credential: { host: 'old-host', home: null } },
      ],
      roles: [{ name: 'worker', accounts: ['claude-a', 'codex-a'], concurrency: 1 }],
      reason: 'fixture-remote-and-disabled',
    },
  });
  const remoteLog = join(scratch, 'ssh-remote.log');
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noCodexBin, FAKE_SSH_LOG: remoteLog }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'accounts on another host or disabled on source do not refuse the move');
  });
  const loggedRemote = await readFile(remoteLog, 'utf8');
  assert.match(loggedRemote, /^'?claude'? '?--version'?$/m, 'claude --version was checked for enabled source-host account');
  assert.ok(!/^'?(codex|pi|agy)(?:'|\b)/m.test(loggedRemote), `remote and disabled account runtimes must not be checked, saw:\n${loggedRemote}`);
});
