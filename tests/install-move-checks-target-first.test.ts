// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { moveInstall } from '../src/install/move.js';

const admin = 'move-prereq-admin-'.padEnd(40, 'a');
const token = 'move-prereq-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_target_first', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

/** A stand-in target with rsync and Docker present or not and user systemd answering or failing. */
const prerequisitesTarget = (dir: string, options: { rsync: boolean; docker: boolean; systemd: boolean }) => standInTarget(dir, {
  ...options.rsync ? {} : { rsync: null },
  ...options.docker ? {} : { docker: null },
  ...options.systemd ? {} : { systemctl: 'echo "Failed to connect to bus: No medium found" >&2\nexit 1' },
});

test('integration:install-move-checks-target-first — checks SSH, rsync, Docker, user systemd and writable install dir before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-target-first');
  const configHome = join(scratch, 'config');
  const sshBin = join(scratch, 'ssh-bin');
  const { root, directory, units, accountHost } = await moveFixture(scratch, { url, admin, token, configHome });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sshBin);
  const basePath = process.env.PATH ?? '';

  // 1. Target missing rsync: --plan and move both refuse naming rsync and its fix, with no unit stopped.
  const noRsyncBin = join(scratch, 'target-no-rsync');
  await prerequisitesTarget(noRsyncBin, { rsync: false, docker: true, systemd: true });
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
  await prerequisitesTarget(missingMultipleBin, { rsync: true, docker: false, systemd: false });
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
  await prerequisitesTarget(readyBin, { rsync: true, docker: true, systemd: true });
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
