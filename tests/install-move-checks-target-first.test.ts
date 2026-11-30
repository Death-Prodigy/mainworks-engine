// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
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

const admin = 'move-prereq-admin-'.padEnd(40, 'a');
const token = 'move-prereq-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_target_first', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

/**
 * Stand-in target bin directory containing only basic POSIX tools plus the requested
 * target tools (rsync, docker, systemctl), so `command -v` and probes reflect the exact
 * stand-in target without leaking host binaries.
 */
async function createTargetBin(dir: string, options: { rsync?: boolean; docker?: boolean; systemd?: boolean }) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  if (options.rsync) {
    await writeFile(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  if (options.docker) {
    await writeFile(join(dir, 'docker'), '#!/bin/sh\n[ "$1" = "info" ] && exit 0\nexit 1\n', { mode: 0o755 });
  }
  if (options.systemd === true) {
    await writeFile(join(dir, 'systemctl'), '#!/bin/sh\n[ "$1" = "--user" ] && [ "$2" = "show-environment" ] && exit 0\nexit 1\n', { mode: 0o755 });
  } else if (options.systemd === false) {
    await writeFile(join(dir, 'systemctl'), '#!/bin/sh\necho "Failed to connect to bus: No medium found" >&2\nexit 1\n', { mode: 0o755 });
  }
  await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'node'), '#!/bin/sh\n[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'loginctl'), '#!/bin/sh\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n', { mode: 0o755 });
}

/** Stand-in `ssh` on PATH that runs remote commands under `FAKE_TARGET_BIN` or fails when `FAKE_SSH_FAIL=1`. */
async function createStandInSsh(binDir: string) {
  await mkdir(binDir, { recursive: true });
  const shPath = which('sh');
  const script = `#!${shPath}
if [ "$FAKE_SSH_FAIL" = "1" ]; then
  echo "Permission denied (publickey)." >&2
  exit 255
fi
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
PATH="$FAKE_TARGET_BIN" exec ${shPath} -c "$cmd"
`;
  await writeFile(join(binDir, 'ssh'), script, { mode: 0o755 });
}

test('integration:install-move-checks-target-first — checks SSH, rsync, Docker, user systemd and writable install dir before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-target-first');
  const root = join(scratch, 'checkout');
  const configHome = join(scratch, 'config');
  const units = join(scratch, 'units');
  const sshBin = join(scratch, 'ssh-bin');
  const directory = installDirectory(installIdFor('owner/project'), configHome);

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createStandInSsh(sshBin);

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1,
    url,
    credentialFile,
    repository: 'owner/project',
    baseBranch: 'main',
    cliPath: fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url)),
    hostId: 'old-host',
    masterAgentName: 'master',
    workers: [],
  }));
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

  // 1. Target missing rsync: --plan and move both refuse naming rsync and its fix, with no unit stopped.
  const noRsyncBin = join(scratch, 'target-no-rsync');
  await createTargetBin(noRsyncBin, { rsync: false, docker: true, systemd: true });
  const stoppedNoRsync = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noRsyncBin, FAKE_SSH_FAIL: undefined }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedNoRsync.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing rsync, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /rsync/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'refusal is a single line');
    assert.deepEqual(stoppedNoRsync.calls, [], '--plan stops nothing');

    await assert.rejects(
      moveInstall(root, { to: 'target-host' }, {
        configHome,
        unitDirectory: units,
        stop: stoppedNoRsync.stop,
      }),
      (error: Error) => {
        assert.match(error.message, /rsync/i);
        assert.ok(!error.message.includes('\n'), 'single missing piece refuses in one line');
        return true;
      },
    );
    assert.deepEqual(stoppedNoRsync.calls, [], 'no unit was stopped when target lacks rsync');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
  });

  // 2. Target does not answer over SSH: --plan and move refuse naming SSH, with no unit stopped.
  const stoppedNoSsh = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noRsyncBin, FAKE_SSH_FAIL: '1' }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedNoSsh.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 SSH refusal, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /ssh/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'SSH refusal is a single line');

    await assert.rejects(
      moveInstall(root, { to: 'target-host' }, {
        configHome,
        unitDirectory: units,
        stop: stoppedNoSsh.stop,
      }),
      /ssh/i,
    );
    assert.deepEqual(stoppedNoSsh.calls, [], 'no unit was stopped when SSH fails');
  });

  // 3. Target missing Docker, user systemd, and writable install directory: one line per missing piece, nothing stopped.
  const missingMultipleBin = join(scratch, 'target-missing-multiple');
  await createTargetBin(missingMultipleBin, { rsync: true, docker: false, systemd: false });
  const stoppedMultiple = stopRecorder();
  await chmod(directory, 0o500);
  try {
    await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: missingMultipleBin, FAKE_SSH_FAIL: undefined }, async () => {
      const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
        configHome,
        unitDirectory: units,
        stop: stoppedMultiple.stop,
      });
      assert.equal(plan.applied, false);
      assert.equal(plan.refusals.length, 3, `expected 3 refusals (Docker, user systemd, install dir), got: ${JSON.stringify(plan.refusals)}`);
      assert.ok(plan.refusals.some(line => /docker/i.test(line)), `expected Docker refusal in ${JSON.stringify(plan.refusals)}`);
      assert.ok(plan.refusals.some(line => /systemd/i.test(line)), `expected user systemd refusal in ${JSON.stringify(plan.refusals)}`);
      assert.ok(plan.refusals.some(line => line.includes(directory)), `expected install directory refusal in ${JSON.stringify(plan.refusals)}`);
      for (const line of plan.refusals) assert.ok(!line.includes('\n'), `each refusal is one line: ${line}`);

      await assert.rejects(
        moveInstall(root, { to: 'target-host' }, {
          configHome,
          unitDirectory: units,
          stop: stoppedMultiple.stop,
        }),
        (error: Error) => {
          assert.match(error.message, /docker/i);
          assert.match(error.message, /systemd/i);
          assert.ok(error.message.includes(directory));
          return true;
        },
      );
      assert.deepEqual(stoppedMultiple.calls, [], 'no unit was stopped when target lacks Docker, user systemd and write permission');
    });
  } finally {
    await chmod(directory, 0o700);
  }

  // 4. Ready target (SSH, rsync, Docker, user systemd, writable install dir): --plan has no refusals.
  const readyBin = join(scratch, 'target-ready');
  await createTargetBin(readyBin, { rsync: true, docker: true, systemd: true });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin, FAKE_SSH_FAIL: undefined }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'ready target has no refusals');
    assert.equal(plan.next, 'Rerun without --plan to move the install');
  });
});
