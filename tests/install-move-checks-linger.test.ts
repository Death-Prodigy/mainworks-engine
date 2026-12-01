// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { launcher, moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { moveInstall } from '../src/install/move.js';

const execFileAsync = promisify(execFile);
const admin = 'move-linger-admin-'.padEnd(40, 'a');
const token = 'move-linger-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_linger', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

/** A ready stand-in target whose loginctl reports Linger=LINGER for the expanded user, or fails; RSYNC false drops rsync. */
const lingerTarget = (dir: string, options: { linger: 'yes' | 'no' | 'fail'; rsync?: boolean }) => standInTarget(dir, {
  ...options.rsync === false ? { rsync: null } : {},
  loginctl: options.linger === 'fail'
    ? 'echo "Failed to connect to bus: No such file or directory" >&2\nexit 1'
    : `if [ -n "$FAKE_LOGINCTL_LOG" ]; then echo "$*" >> "$FAKE_LOGINCTL_LOG"; fi
if [ "$1" = "show-user" ] && [ -n "$2" ] && [ "$2" != '$USER' ] && [ "$3" = "-p" ] && [ "$4" = "Linger" ]; then
  echo "Linger=${options.linger}"
  exit 0
fi
exit 1`,
}, ['id']);

test('integration:install-move-checks-linger — refuses before stopping anything when user systemd linger is disabled on target', async () => {
  const scratch = await temporaryDirectory('move-checks-linger');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'mainworks');
  const sourceBin = join(scratch, 'source-bin');
  const { root, directory, units, accountHost } = await moveFixture(scratch, { url, admin, token, configHome });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sourceBin, {
    systemctl: 'if [ -n "$FAKE_STOP_LOG" ]; then echo "systemctl $*" >> "$FAKE_STOP_LOG"; fi\nexit 0',
    rsync: 'if [ -n "$FAKE_COPY_LOG" ]; then echo "rsync $*" >> "$FAKE_COPY_LOG"; fi\nexit 0',
    tailscale: 'exit 1',
  });
  const basePath = process.env.PATH ?? '';

  // 1. Target reporting Linger=no: --plan, move, move --start, and the CLI entrypoint all refuse
  //    in one line naming `loginctl enable-linger`, stopping nothing and re-pointing no account.
  const lingerOffBin = join(scratch, 'target-linger-off');
  await lingerTarget(lingerOffBin, { linger: 'no' });
  const stopLog = join(scratch, 'stop.log');
  const copyLog = join(scratch, 'copy.log');
  const loginctlLog = join(scratch, 'loginctl.log');
  const stoppedOff = stopRecorder();
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    XDG_CONFIG_HOME: xdgConfig,
    MAINWORKS_CONFIG_HOME: configHome,
    GRAPHYARD_CONFIG_HOME: configHome,
    FAKE_TARGET_BIN: lingerOffBin,
    FAKE_STOP_LOG: stopLog,
    FAKE_COPY_LOG: copyLog,
    FAKE_LOGINCTL_LOG: loginctlLog,
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedOff.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for Linger=no, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /linger/i);
    assert.match(plan.refusals[0]!, /loginctl enable-linger/);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'linger refusal is a single line');
    assert.deepEqual(stoppedOff.calls, [], '--plan stops nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: stoppedOff.stop,
        }),
        (error: Error) => {
          assert.match(error.message, /linger/i);
          assert.match(error.message, /loginctl enable-linger/);
          assert.ok(!error.message.includes('\n'), 'single linger refusal is one line');
          return true;
        },
      );
    }
    assert.deepEqual(stoppedOff.calls, [], 'no unit stopped when target linger is off');
    assert.equal(await accountHost(), 'old-host', 'no account re-pointed when target linger is off');

    // Verify loginctl was called with an expanded user name (not literal $USER).
    const loginctlCalls = (await readFile(loginctlLog, 'utf8')).trim().split('\n');
    assert.ok(loginctlCalls.length >= 1, 'loginctl show-user was called on target');
    assert.match(loginctlCalls[0]!, /^show-user \S+ -p Linger$/);

    // Exercise the real CLI entrypoint for both --plan and move.
    const { stdout: planOut } = await execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--plan'], { cwd: root });
    const cliPlan = JSON.parse(planOut);
    assert.equal(cliPlan.applied, false);
    assert.equal(cliPlan.refusals.length, 1);
    assert.match(cliPlan.refusals[0]!, /loginctl enable-linger/);
    assert.ok(!cliPlan.refusals[0]!.includes('\n'));

    await assert.rejects(
      execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host'], { cwd: root }),
      (error: Error & { stderr?: string }) => {
        const message = (error.stderr || error.message).trim();
        assert.match(message, /loginctl enable-linger/);
        assert.ok(!message.includes('\n'), 'CLI refusal is one line');
        return true;
      },
    );
    assert.equal(await readFile(stopLog, 'utf8').catch(() => ''), '', 'CLI move stopped no unit');
    assert.equal(await readFile(copyLog, 'utf8').catch(() => ''), '', 'CLI move copied nothing');
  });

  // 2. Target reporting Linger=yes: --plan has no refusals.
  const lingerOnBin = join(scratch, 'target-linger-on');
  await lingerTarget(lingerOnBin, { linger: 'yes' });
  await withEnv({ PATH: `${sourceBin}:${basePath}`, FAKE_TARGET_BIN: lingerOnBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'target with Linger=yes has no refusals');
  });

  // 3. Target where loginctl fails: refuses naming loginctl enable-linger, stops nothing.
  const lingerFailBin = join(scratch, 'target-linger-fail');
  await lingerTarget(lingerFailBin, { linger: 'fail' });
  const stoppedFail = stopRecorder();
  await withEnv({ PATH: `${sourceBin}:${basePath}`, FAKE_TARGET_BIN: lingerFailBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedFail.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal when loginctl fails, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /loginctl enable-linger/);
    assert.ok(!plan.refusals[0]!.includes('\n'));
    assert.deepEqual(stoppedFail.calls, []);
  });

  // 4. Target with both rsync missing and Linger=no: existing target checks remain unchanged alongside linger refusal.
  const missingRsyncAndLingerBin = join(scratch, 'target-no-rsync-no-linger');
  await lingerTarget(missingRsyncAndLingerBin, { linger: 'no', rsync: false });
  await withEnv({ PATH: `${sourceBin}:${basePath}`, FAKE_TARGET_BIN: missingRsyncAndLingerBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 2, `expected rsync + linger refusals, got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /rsync/i.test(line)), 'rsync refusal present');
    assert.ok(plan.refusals.some(line => /loginctl enable-linger/.test(line)), 'linger refusal present');
  });
});
