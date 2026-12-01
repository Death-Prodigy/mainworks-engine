// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { atomicPrivateWrite } from '../src/master/config.js';
import { moveInstall } from '../src/install/move.js';

const admin = 'move-bwrap-herdr-admin-'.padEnd(40, 'a');
const token = 'move-bwrap-herdr-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_bwrap_and_herdr', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const bwrapTarget = (dir: string, options: { bwrap: 'ok' | 'fail' | 'missing'; herdr: 'ok' | 'missing' }) => standInTarget(dir, {
  bwrap: { ok: 'case "$*" in */bin/true*) exit 0 ;; *) exit 1 ;; esac', fail: 'echo "bwrap: setting up uid map: Permission denied" >&2\nexit 1', missing: null }[options.bwrap],
  herdr: options.herdr === 'ok' ? '[ "$1" = "--version" ] && { echo "herdr 0.9.0"; exit 0; }\nexit 1' : null,
});

test('integration:install-move-checks-bwrap-and-herdr — checks bwrap and conditional herdr on target before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-bwrap-and-herdr');
  const configHome = join(scratch, 'config');
  const sshBin = join(scratch, 'ssh-bin');
  const { root, directory, units, accountHost } = await moveFixture(scratch, { url, admin, token, configHome });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sshBin);
  const masterFile = join(root, '.graphyard', 'master.json'), fixtureMaster = JSON.parse(await readFile(masterFile, 'utf8'));
  const writeMaster = (extra: { herdrWorkspace?: string; herdrInstance?: { configHome: string; session: string } } = {}) =>
    atomicPrivateWrite(masterFile, { ...fixtureMaster, ...extra });
  const basePath = process.env.PATH ?? '';

  // 1. Target where bwrap fails (e.g. unprivileged namespaces blocked):
  // --plan, move, and move --start refuse in one line naming bwrap/bubblewrap and its fix, with no unit stopped.
  const failingBwrapBin = join(scratch, 'target-bwrap-fail');
  await bwrapTarget(failingBwrapBin, { bwrap: 'fail', herdr: 'missing' });
  const stoppedBwrapFail = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: failingBwrapBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedBwrapFail.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal when bwrap fails, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /bubblewrap|bwrap/i);
    assert.match(plan.refusals[0]!, /install|namespace/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'bwrap refusal is a single line');
    assert.deepEqual(stoppedBwrapFail.calls, [], '--plan stops nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: stoppedBwrapFail.stop,
        }),
        (error: Error) => {
          assert.match(error.message, /bubblewrap|bwrap/i);
          assert.match(error.message, /install|namespace/i);
          assert.ok(!error.message.includes('\n'), 'single bwrap failure refuses in one line');
          return true;
        },
      );
    }
    assert.deepEqual(stoppedBwrapFail.calls, [], 'no unit was stopped when bwrap fails on target');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
  });

  // 2. Target missing bwrap entirely: also refuses in one line naming bwrap/bubblewrap and its fix.
  const missingBwrapBin = join(scratch, 'target-bwrap-missing');
  await bwrapTarget(missingBwrapBin, { bwrap: 'missing', herdr: 'missing' });
  const stoppedBwrapMissing = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: missingBwrapBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedBwrapMissing.stop,
    });
    assert.equal(plan.refusals.length, 1, `expected 1 refusal when bwrap is missing, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /bubblewrap|bwrap/i);
    assert.match(plan.refusals[0]!, /install/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'missing bwrap refusal is a single line');
    assert.deepEqual(stoppedBwrapMissing.calls, []);
  });

  // 3. Install without Herdr moving to a target with working bwrap and no herdr:
  // --plan has no refusals and never checks for herdr on the target.
  const noHerdrBin = join(scratch, 'target-no-herdr');
  await bwrapTarget(noHerdrBin, { bwrap: 'ok', herdr: 'missing' });
  const sshLog = join(scratch, 'ssh-no-herdr.log');
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noHerdrBin, FAKE_SSH_LOG: sshLog }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'install without Herdr has no refusals on target lacking herdr');
  });
  const loggedCommands = await readFile(sshLog, 'utf8');
  assert.ok(!/^'?herdr(?:'|\b)/m.test(loggedCommands), `install without Herdr must never check for herdr, saw:\n${loggedCommands}`);

  // 4. Install WITH Herdr configured (herdrWorkspace) moving to a target lacking herdr:
  // --plan, move, and move --start refuse in one line naming herdr and its fix, with no unit stopped.
  await writeMaster({ herdrWorkspace: 'ws-main' });
  const stoppedNoHerdr = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noHerdrBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedNoHerdr.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing herdr, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /herdr/i);
    assert.match(plan.refusals[0]!, /install/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'herdr refusal is a single line');
    assert.deepEqual(stoppedNoHerdr.calls, [], '--plan stops nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: stoppedNoHerdr.stop,
        }),
        (error: Error) => {
          assert.match(error.message, /herdr/i);
          assert.match(error.message, /install/i);
          assert.ok(!error.message.includes('\n'), 'single missing herdr refuses in one line');
          return true;
        },
      );
    }
    assert.deepEqual(stoppedNoHerdr.calls, [], 'no unit was stopped when target lacks herdr');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
  });

  // 5. Install WITH Herdr configured moving to a target where both bwrap fails and herdr is missing:
  // both refusals appear, one line each, nothing stopped.
  const stoppedBoth = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: failingBwrapBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedBoth.stop,
    });
    assert.equal(plan.refusals.length, 2, `expected 2 refusals (bwrap and herdr), got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /bubblewrap|bwrap/i.test(line)), `expected bwrap refusal in ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /herdr/i.test(line)), `expected herdr refusal in ${JSON.stringify(plan.refusals)}`);
    for (const line of plan.refusals) assert.ok(!line.includes('\n'), `each refusal is one line: ${line}`);
    assert.deepEqual(stoppedBoth.calls, []);
  });

  // 6. Install WITH Herdr configured moving to a target with both working bwrap and working herdr:
  // --plan has no refusals.
  const readyHerdrBin = join(scratch, 'target-ready-herdr');
  await bwrapTarget(readyHerdrBin, { bwrap: 'ok', herdr: 'ok' });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyHerdrBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'ready target with bwrap and herdr has no refusals');
  });

  // 7. Install with legacy herdrInstance (no herdrWorkspace) also requires herdr on target.
  await writeMaster({ herdrInstance: { configHome: join(scratch, 'herdr-config'), session: 'mw-main' } });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noHerdrBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing herdr with herdrInstance, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /herdr/i);
  });
});
