// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { launcher, moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { atomicPrivateWrite } from '../src/master/config.js';
import { moveInstall } from '../src/install/move.js';

const execFileAsync = promisify(execFile);
const admin = 'move-cli-path-admin-'.padEnd(40, 'a');
const token = 'move-cli-path-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_cli_path', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

test('integration:install-move-checks-cli-path — checks config.cliPath on target when outside copied directories before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-cli-path');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const units = join(xdgConfig, 'systemd', 'user');
  const sshBin = join(scratch, 'ssh-bin');

  const { root, directory, accountHost } = await moveFixture(scratch, { url, admin, token, configHome, units });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sshBin);

  const masterFile = join(root, '.graphyard', 'master.json');
  const writeMaster = async (cliPath: string) => {
    await atomicPrivateWrite(masterFile, { ...JSON.parse(await readFile(masterFile, 'utf8')), cliPath });
  };
  const basePath = process.env.PATH ?? '';

  const readyBin = join(scratch, 'target-ready');
  await standInTarget(readyBin);

  // 1. cliPath outside copied directories and missing on target: --plan, move, and move --start
  // refuse in one line naming the path and fix, with no unit stopped and no account re-pointed.
  const externalCliPath = join(scratch, 'external-cli', 'bin', 'graphyard.mjs');
  await writeMaster(externalCliPath);

  const stoppedMissing = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedMissing.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing external cliPath, got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals[0]!.includes(externalCliPath), `refusal must name ${externalCliPath}: ${plan.refusals[0]}`);
    assert.match(plan.refusals[0]!, /install|copy|point/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'external cliPath refusal is a single line');
    assert.deepEqual(stoppedMissing.calls, [], '--plan stops nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: stoppedMissing.stop,
        }),
        (error: Error) => {
          assert.ok(error.message.includes(externalCliPath), `error must name ${externalCliPath}: ${error.message}`);
          assert.match(error.message, /install|copy|point/i);
          assert.ok(!error.message.includes('\n'), 'single missing cliPath refuses in one line');
          return true;
        },
      );
    }
    assert.deepEqual(stoppedMissing.calls, [], 'no unit was stopped when target lacks external cliPath');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');

    // Real CLI entrypoint refuses --plan (reporting the refusal) and refuses the move (non-zero exit).
    const cliEnv = {
      ...process.env,
      PATH: `${sshBin}:${basePath}`,
      FAKE_TARGET_BIN: readyBin,
      XDG_CONFIG_HOME: xdgConfig,
      MAINWORKS_CONFIG_HOME: configHome,
      GRAPHYARD_CONFIG_HOME: configHome,
    };
    const { stdout: planStdout } = await execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--plan'], { cwd: root, env: cliEnv });
    assert.ok(planStdout.includes(externalCliPath), `CLI --plan output must name ${externalCliPath}: ${planStdout}`);
    await assert.rejects(
      execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host'], { cwd: root, env: cliEnv }),
      (error: Error & { stderr?: string; stdout?: string }) => {
        const combined = `${error.stderr ?? ''}\n${error.stdout ?? ''}\n${error.message}`;
        assert.ok(combined.includes(externalCliPath), `CLI move refusal must name ${externalCliPath}: ${combined}`);
        return true;
      },
    );
  });

  // 2. Existing target checks remain unchanged alongside the missing external cliPath check.
  const noGitBin = join(scratch, 'target-no-git');
  await standInTarget(noGitBin, { git: null });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noGitBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.refusals.length, 2, `expected 2 refusals (git and cliPath), got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /\bgit\b/i.test(line)), `expected git refusal in ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => line.includes(externalCliPath)), `expected cliPath refusal in ${JSON.stringify(plan.refusals)}`);
  });

  // 3. When external cliPath exists on the target, --plan has no refusals.
  await mkdir(dirname(externalCliPath), { recursive: true });
  await writeFile(externalCliPath, '#!/usr/bin/env node\n', { mode: 0o755 });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'ready target with external cliPath present has no refusals');
  });
  await rm(join(scratch, 'external-cli'), { recursive: true, force: true });

  // 4. cliPath inside copied directories (checkout root or install directory) is NOT checked on the target.
  for (const [label, insideCliPath] of [
    ['root', join(root, 'bin', 'graphyard.mjs')],
    ['install-dir', join(directory, 'deploy', 'build', 'bin', 'graphyard.mjs')],
  ] as const) {
    await writeMaster(insideCliPath);
    const sshLog = join(scratch, `ssh-inside-${label}.log`);
    await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin, FAKE_SSH_LOG: sshLog }, async () => {
      const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
        configHome,
        unitDirectory: units,
        stop: async () => { assert.fail('--plan must not stop anything'); },
      });
      assert.equal(plan.applied, false);
      assert.deepEqual(plan.refusals, [], `cliPath inside ${label} must not be refused even if absent on target`);
    });
    const logged = await readFile(sshLog, 'utf8');
    assert.ok(!logged.includes(insideCliPath), `cliPath inside ${label} must not be probed on target, saw:\n${logged}`);
  }
});
