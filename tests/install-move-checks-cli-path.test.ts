// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { atomicPrivateText, atomicPrivateWrite } from '../src/master/config.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { moveInstall } from '../src/install/move.js';
import { installDirectory } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';
import { deployUnitOf, proposedInstallUnits, recordInstallUnits } from '../src/install/units.js';

const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-cli-path-admin-'.padEnd(40, 'a');
const token = 'move-cli-path-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_cli_path', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

async function createTargetBin(dir: string, options: { git?: boolean } = {}) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  await writeFile(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'docker'), '#!/bin/sh\n[ "$1" = "info" ] && exit 0\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'systemctl'), '#!/bin/sh\n[ "$1" = "--user" ] && [ "$2" = "show-environment" ] && exit 0\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'loginctl'), '#!/bin/sh\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n', { mode: 0o755 });
  if (options.git !== false) {
    await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  }
  await writeFile(join(dir, 'node'), '#!/bin/sh\n[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), '#!/bin/sh\ncase "$*" in */bin/true*) exit 0 ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
}

async function createStandInSsh(binDir: string) {
  await mkdir(binDir, { recursive: true });
  const shPath = which('sh');
  const script = `#!${shPath}
while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"
shift
cmd="$*"
if [ -n "$FAKE_SSH_LOG" ]; then
  printf '%s\\n' "$cmd" >> "$FAKE_SSH_LOG"
fi
PATH="$FAKE_TARGET_BIN" exec ${shPath} -c "$cmd"
`;
  await writeFile(join(binDir, 'ssh'), script, { mode: 0o755 });
}

test('integration:install-move-checks-cli-path — checks config.cliPath on target when outside copied directories before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-cli-path');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const units = join(xdgConfig, 'systemd', 'user');
  const sshBin = join(scratch, 'ssh-bin');
  const directory = installDirectory(installIdFor('owner/project'), configHome);

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createStandInSsh(sshBin);

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);

  const writeMaster = async (cliPath: string) => {
    await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
      version: 1,
      url,
      credentialFile,
      repository: 'owner/project',
      baseBranch: 'main',
      cliPath,
      hostId: 'old-host',
      masterAgentName: 'master',
      workers: [],
    }));
  };

  const recorded = await recordInstallUnits(root, proposedInstallUnits(root, 'owner/project', units));
  for (const name of [recorded.master, deployUnitOf(recorded)]) {
    await writeFile(join(units, name), '[Service]\n');
  }
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
      models: [{ name: 'default', id: null }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
      reason: 'fixture',
    },
  });
  const accountHost = async () => (await apiOk(url, token, 'agent-registry/document')).accounts[0].credential.host as string;
  const basePath = process.env.PATH ?? '';

  const stopRecorder = () => {
    const calls: string[][] = [];
    return { calls, stop: async (commands: string[][]) => { calls.push(...commands); } };
  };

  const readyBin = join(scratch, 'target-ready');
  await createTargetBin(readyBin);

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
  await createTargetBin(noGitBin, { git: false });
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
