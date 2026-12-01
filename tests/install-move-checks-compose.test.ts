// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { moveInstall } from '../src/install/move.js';

const admin = 'move-compose-admin-'.padEnd(40, 'a');
const token = 'move-compose-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_compose', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const composeTarget = (dir: string, options: { compose: boolean }) => standInTarget(dir, {
  docker: options.compose
    ? '[ "$1" = "info" ] && exit 0\n[ "$1" = "compose" ] && [ "$2" = "version" ] && { echo "Docker Compose version v2.29.7"; exit 0; }\nexit 1'
    : '[ "$1" = "info" ] && exit 0\nif [ "$1" = "compose" ]; then echo "docker: \'compose\' is not a docker command." >&2; exit 1; fi\nexit 1',
});

test('integration:install-move-checks-compose — verifies docker compose version on target before stopping a compose install', async () => {
  const scratch = await temporaryDirectory('move-checks-compose');
  const configHome = join(scratch, 'config');
  const sshBin = join(scratch, 'ssh-bin');
  const { root, directory, units, accountHost } = await moveFixture(scratch, { url, admin, token, configHome });
  await mkdir(join(directory, 'compose'), { recursive: true });
  await writeFile(join(directory, 'compose', 'compose.yaml'), 'services:\n  server:\n    image: mainworks-local:owner-project\n');
  await standInSource(sshBin);
  const basePath = process.env.PATH ?? '';

  // 1. Compose install moving to a target whose docker has no compose plugin:
  // --plan, move, and move --start all refuse in one line naming the compose plugin and its fix, with no unit stopped.
  const noComposeBin = join(scratch, 'target-no-compose');
  await composeTarget(noComposeBin, { compose: false });
  const stoppedNoCompose = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noComposeBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedNoCompose.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing compose plugin, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /compose plugin/i);
    assert.match(plan.refusals[0]!, /install/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'compose refusal is a single line');
    assert.deepEqual(stoppedNoCompose.calls, [], '--plan stops nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: stoppedNoCompose.stop,
        }),
        (error: Error) => {
          assert.match(error.message, /compose plugin/i);
          assert.match(error.message, /install/i);
          assert.ok(!error.message.includes('\n'), 'single missing piece refuses in one line');
          return true;
        },
      );
    }
    assert.deepEqual(stoppedNoCompose.calls, [], 'no unit was stopped when target lacks docker compose plugin');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
  });

  // 2. Compose install moving to a target with the compose plugin: --plan has no refusals.
  const readyBin = join(scratch, 'target-with-compose');
  await composeTarget(readyBin, { compose: true });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'ready target with compose plugin has no refusals');
  });

  // 3. Local install (postgres directory present) moving to a target without the compose plugin:
  // existing target checks are unchanged and do not require docker compose.
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noComposeBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'local install does not require docker compose plugin');
  });
});
