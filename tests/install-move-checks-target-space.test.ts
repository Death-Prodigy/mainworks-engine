// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { launcher, moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { moveInstall } from '../src/install/move.js';
import { installIdFor } from '../src/install/types.js';

const execFileAsync = promisify(execFile);
const admin = 'move-space-admin-'.padEnd(40, 'a');
const token = 'move-space-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_target_space', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

/** A ready compose-capable stand-in target whose `df -Pk` reports $FAKE_DF_AVAIL_KB available; RSYNC false drops rsync. */
const spaceTarget = (dir: string, options: { rsync: boolean }) => standInTarget(dir, {
  ...options.rsync ? {} : { rsync: null },
  docker: '[ "$1" = "info" ] && exit 0\n[ "$1" = "compose" ] && [ "$2" = "version" ] && { echo "Docker Compose version v2.29.7"; exit 0; }\nexit 1',
  df: 'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/fake 1048576 0 ${FAKE_DF_AVAIL_KB:-1048576} 1% /"',
});

function assertNamesBothSizes(line: string) {
  assert.ok(!line.includes('\n'), `expected single-line refusal, got: ${JSON.stringify(line)}`);
  const sizes = line.match(/\b\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB|KB|MB|GB|TB)\b/g) ?? [];
  assert.ok(sizes.length >= 2, `expected refusal to name both free and required sizes, got: ${line}`);
}

test('integration:install-move-checks-target-space — refuses before stopping or copying when target free space is below copy size plus 20%', async () => {
  const scratch = await temporaryDirectory('move-checks-target-space');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const sourceBin = join(scratch, 'source-bin');
  const readyBin = join(scratch, 'target-ready');
  const noRsyncBin = join(scratch, 'target-no-rsync');
  const installId = installIdFor('owner/project');
  const { root, directory, units, accountHost } = await moveFixture(scratch, { url, admin, token, configHome, units: join(xdgConfig, 'systemd', 'user') });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  // Write a 2 MiB database payload so copy size is ~2.0 MiB and copy + 20% is ~2.4 MiB.
  await writeFile(join(directory, 'postgres', 'base.dat'), Buffer.alloc(2 * 1024 * 1024, 0x61));
  await standInSource(sourceBin, {
    rsync: 'if [ -n "$FAKE_COPY_LOG" ]; then echo "rsync $*" >> "$FAKE_COPY_LOG"; fi\nexit 0',
    tailscale: 'exit 1',
    systemctl: 'if [ -n "$FAKE_STOP_LOG" ]; then echo "systemctl $*" >> "$FAKE_STOP_LOG"; fi\nexit 0',
    docker: `if [ "$1" = "system" ] && [ "$2" = "df" ]; then
  if [ -n "$FAKE_VOLUME_NAME" ] && [ -n "$FAKE_VOLUME_SIZE" ]; then
    printf '{"Volumes":[{"Name":"%s","Size":"%s"}]}\\n' "$FAKE_VOLUME_NAME" "$FAKE_VOLUME_SIZE"
    exit 0
  fi
  printf '{"Volumes":[]}\\n'
  exit 0
fi
if [ -n "$FAKE_STOP_LOG" ]; then echo "docker $*" >> "$FAKE_STOP_LOG"; fi
exit 0`,
  });
  await spaceTarget(readyBin, { rsync: true });
  await spaceTarget(noRsyncBin, { rsync: false });
  const basePath = process.env.PATH ?? '';

  // 1. Local install with ~2.0 MiB to copy: 2150 KiB (~2.1 MiB) free is above raw copy size
  //    but below copy size + 20% (~2.4 MiB), so --plan, move, and move --start must all refuse
  //    in one line naming both sizes, stopping and copying nothing.
  const copyLog = join(scratch, 'copy.log');
  const stopLog = join(scratch, 'stop.log');
  const stoppedShort = stopRecorder();
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    XDG_CONFIG_HOME: xdgConfig,
    MAINWORKS_CONFIG_HOME: configHome,
    GRAPHYARD_CONFIG_HOME: configHome,
    FAKE_TARGET_BIN: readyBin,
    FAKE_DF_AVAIL_KB: '2150',
    FAKE_COPY_LOG: copyLog,
    FAKE_STOP_LOG: stopLog,
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedShort.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 space refusal, got: ${JSON.stringify(plan.refusals)}`);
    assertNamesBothSizes(plan.refusals[0]!);
    assert.deepEqual(stoppedShort.calls, [], '--plan stops nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: stoppedShort.stop,
        }),
        (error: Error) => {
          assertNamesBothSizes(error.message);
          return true;
        },
      );
    }
    assert.deepEqual(stoppedShort.calls, [], 'no unit stopped when target lacks headroom');
    assert.equal(await accountHost(), 'old-host', 'no account re-pointed when target lacks headroom');
    assert.equal(await readFile(copyLog, 'utf8').catch(() => ''), '', 'nothing copied when target lacks headroom');

    // Exercise the real CLI entrypoint for both --plan and the move.
    const { stdout: planOut } = await execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--plan'], { cwd: root });
    const cliPlan = JSON.parse(planOut);
    assert.equal(cliPlan.applied, false);
    assert.equal(cliPlan.refusals.length, 1);
    assertNamesBothSizes(cliPlan.refusals[0]!);

    await assert.rejects(
      execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host'], { cwd: root }),
      (error: Error & { stderr?: string }) => {
        const message = (error.stderr || error.message).trim();
        assertNamesBothSizes(message);
        return true;
      },
    );
    assert.equal(await readFile(stopLog, 'utf8').catch(() => ''), '', 'CLI move stopped no unit when short on space');
    assert.equal(await readFile(copyLog, 'utf8').catch(() => ''), '', 'CLI move copied nothing when short on space');
  });

  // 2. Same install when target reports plenty of space (10 MiB = 10240 KiB): --plan has no refusals.
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    FAKE_TARGET_BIN: readyBin,
    FAKE_DF_AVAIL_KB: '10240',
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'target with enough headroom has no refusals');
  });

  // 3. Existing target checks are unchanged: missing rsync with enough space refuses only for rsync;
  //    missing rsync AND short on space reports both refusals (one line each).
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    FAKE_TARGET_BIN: noRsyncBin,
    FAKE_DF_AVAIL_KB: '10240',
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.refusals.length, 1, `expected only rsync refusal, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /rsync/i);
  });
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    FAKE_TARGET_BIN: noRsyncBin,
    FAKE_DF_AVAIL_KB: '512',
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.refusals.length, 2, `expected rsync + space refusals, got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /rsync/i.test(line)));
    const spaceLine = plan.refusals.find(line => !/rsync/i.test(line));
    assert.ok(spaceLine, 'expected space refusal alongside rsync refusal');
    assertNamesBothSizes(spaceLine);
  });

  // 4. Compose install: database volume size from Docker is included in the required headroom.
  await rm(join(directory, 'postgres'), { recursive: true, force: true });
  await mkdir(join(directory, 'compose'), { recursive: true });
  await writeFile(join(directory, 'compose', 'compose.yaml'), 'services:\n  server:\n    image: mainworks-local:owner-project\n');
  const volumeName = `graphyard-${installId}_graphyard-data`;
  const stoppedCompose = stopRecorder();
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    FAKE_TARGET_BIN: readyBin,
    FAKE_VOLUME_NAME: volumeName,
    FAKE_VOLUME_SIZE: '50MB',
    FAKE_DF_AVAIL_KB: '51200', // 50 MiB (~52.4 MB) free < 50 MB + 20% (~60 MB)
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedCompose.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 space refusal for compose volume, got: ${JSON.stringify(plan.refusals)}`);
    assertNamesBothSizes(plan.refusals[0]!);

    await assert.rejects(
      moveInstall(root, { to: 'target-host' }, {
        configHome,
        unitDirectory: units,
        stop: stoppedCompose.stop,
      }),
      (error: Error) => {
        assertNamesBothSizes(error.message);
        return true;
      },
    );
    assert.deepEqual(stoppedCompose.calls, [], 'compose move stops no unit when target lacks space for database archive');
  });

  // 5. Compose install passes when target has enough headroom for files + 50 MB database archive + 20%.
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    FAKE_TARGET_BIN: readyBin,
    FAKE_VOLUME_NAME: volumeName,
    FAKE_VOLUME_SIZE: '50MB',
    FAKE_DF_AVAIL_KB: '102400', // 100 MiB free > ~60 MB needed
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'compose install with enough target headroom has no refusals');
  });
});
