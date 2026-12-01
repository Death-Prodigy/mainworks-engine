// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
const admin = 'move-linger-admin-'.padEnd(40, 'a');
const token = 'move-linger-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_linger', {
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
  options: { linger: 'yes' | 'no' | 'fail'; rsync?: boolean },
) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'id']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  if (options.rsync !== false) {
    await writeFile(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  await writeFile(join(dir, 'docker'), '#!/bin/sh\n[ "$1" = "info" ] && exit 0\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'systemctl'), '#!/bin/sh\n[ "$1" = "--user" ] && [ "$2" = "show-environment" ] && exit 0\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'node'), '#!/bin/sh\n[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  const loginctlScript = options.linger === 'fail'
    ? '#!/bin/sh\necho "Failed to connect to bus: No such file or directory" >&2\nexit 1\n'
    : `#!/bin/sh
if [ -n "$FAKE_LOGINCTL_LOG" ]; then echo "$*" >> "$FAKE_LOGINCTL_LOG"; fi
if [ "$1" = "show-user" ] && [ -n "$2" ] && [ "$2" != '$USER' ] && [ "$3" = "-p" ] && [ "$4" = "Linger" ]; then
  echo "Linger=${options.linger}"
  exit 0
fi
exit 1
`;
  await writeFile(join(dir, 'loginctl'), loginctlScript, { mode: 0o755 });
}

async function createSourceBin(binDir: string) {
  await mkdir(binDir, { recursive: true });
  const shPath = which('sh');
  const sshScript = `#!${shPath}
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
  await writeFile(join(binDir, 'ssh'), sshScript, { mode: 0o755 });
  await writeFile(join(binDir, 'systemctl'), `#!${shPath}
if [ -n "$FAKE_STOP_LOG" ]; then echo "systemctl $*" >> "$FAKE_STOP_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(binDir, 'rsync'), `#!${shPath}
if [ -n "$FAKE_COPY_LOG" ]; then echo "rsync $*" >> "$FAKE_COPY_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(binDir, 'tailscale'), `#!${shPath}\nexit 1\n`, { mode: 0o755 });
}

test('integration:install-move-checks-linger — refuses before stopping anything when user systemd linger is disabled on target', async () => {
  const scratch = await temporaryDirectory('move-checks-linger');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'mainworks');
  const units = join(scratch, 'units');
  const sourceBin = join(scratch, 'source-bin');
  const directory = installDirectory(installIdFor('owner/project'), configHome);

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createSourceBin(sourceBin);

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1,
    url,
    credentialFile,
    repository: 'owner/project',
    baseBranch: 'main',
    cliPath: launcher,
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

  // 1. Target reporting Linger=no: --plan, move, move --start, and the CLI entrypoint all refuse
  //    in one line naming `loginctl enable-linger`, stopping nothing and re-pointing no account.
  const lingerOffBin = join(scratch, 'target-linger-off');
  await createTargetBin(lingerOffBin, { linger: 'no' });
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
  await createTargetBin(lingerOnBin, { linger: 'yes' });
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
  await createTargetBin(lingerFailBin, { linger: 'fail' });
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
  await createTargetBin(missingRsyncAndLingerBin, { linger: 'no', rsync: false });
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
