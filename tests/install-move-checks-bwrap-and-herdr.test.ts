// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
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

const admin = 'move-bwrap-herdr-admin-'.padEnd(40, 'a');
const token = 'move-bwrap-herdr-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_bwrap_and_herdr', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

async function createTargetBin(
  dir: string,
  options: { bwrap: 'ok' | 'fail' | 'missing'; herdr: 'ok' | 'missing' },
) {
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
  await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'node'), '#!/bin/sh\n[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  if (options.bwrap === 'ok') {
    await writeFile(join(dir, 'bwrap'), '#!/bin/sh\ncase "$*" in */bin/true*) exit 0 ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  } else if (options.bwrap === 'fail') {
    await writeFile(join(dir, 'bwrap'), '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n', { mode: 0o755 });
  }
  if (options.herdr === 'ok') {
    await writeFile(join(dir, 'herdr'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "herdr 0.9.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  }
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

test('integration:install-move-checks-bwrap-and-herdr — checks bwrap and conditional herdr on target before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-bwrap-and-herdr');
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
  const cliPath = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
  const writeMaster = async (extra: { herdrWorkspace?: string; herdrInstance?: { configHome: string; session: string } } = {}) => {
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
      ...extra,
    }));
  };
  await writeMaster();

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

  // 1. Target where bwrap fails (e.g. unprivileged namespaces blocked):
  // --plan, move, and move --start refuse in one line naming bwrap/bubblewrap and its fix, with no unit stopped.
  const failingBwrapBin = join(scratch, 'target-bwrap-fail');
  await createTargetBin(failingBwrapBin, { bwrap: 'fail', herdr: 'missing' });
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
  await createTargetBin(missingBwrapBin, { bwrap: 'missing', herdr: 'missing' });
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
  await createTargetBin(noHerdrBin, { bwrap: 'ok', herdr: 'missing' });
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
  await createTargetBin(readyHerdrBin, { bwrap: 'ok', herdr: 'ok' });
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
