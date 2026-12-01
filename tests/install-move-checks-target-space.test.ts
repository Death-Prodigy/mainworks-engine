// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
const admin = 'move-space-admin-'.padEnd(40, 'a');
const token = 'move-space-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_target_space', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

async function createTargetBin(dir: string, options: { rsync?: boolean; compose?: boolean } = {}) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  if (options.rsync !== false) {
    await writeFile(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  await writeFile(join(dir, 'systemctl'), '#!/bin/sh\n[ "$1" = "--user" ] && [ "$2" = "show-environment" ] && exit 0\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'node'), '#!/bin/sh\n[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'loginctl'), '#!/bin/sh\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n', { mode: 0o755 });
  const dockerScript = options.compose
    ? '#!/bin/sh\n[ "$1" = "info" ] && exit 0\n[ "$1" = "compose" ] && [ "$2" = "version" ] && { echo "Docker Compose version v2.29.7"; exit 0; }\nexit 1\n'
    : '#!/bin/sh\n[ "$1" = "info" ] && exit 0\nexit 1\n';
  await writeFile(join(dir, 'docker'), dockerScript, { mode: 0o755 });
  // POSIX `df -Pk <dir>` stand-in returning the configured available KiB.
  await writeFile(join(dir, 'df'), `#!/bin/sh
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/fake 1048576 0 \${FAKE_DF_AVAIL_KB:-1048576} 1% /"
`, { mode: 0o755 });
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
  await writeFile(join(binDir, 'rsync'), `#!${shPath}
if [ -n "$FAKE_COPY_LOG" ]; then echo "rsync $*" >> "$FAKE_COPY_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(binDir, 'tailscale'), `#!${shPath}\nexit 1\n`, { mode: 0o755 });
  await writeFile(join(binDir, 'systemctl'), `#!${shPath}
if [ -n "$FAKE_STOP_LOG" ]; then echo "systemctl $*" >> "$FAKE_STOP_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(binDir, 'docker'), `#!${shPath}
if [ "$1" = "system" ] && [ "$2" = "df" ]; then
  if [ -n "$FAKE_VOLUME_NAME" ] && [ -n "$FAKE_VOLUME_SIZE" ]; then
    printf '{"Volumes":[{"Name":"%s","Size":"%s"}]}\\n' "$FAKE_VOLUME_NAME" "$FAKE_VOLUME_SIZE"
    exit 0
  fi
  printf '{"Volumes":[]}\\n'
  exit 0
fi
if [ -n "$FAKE_STOP_LOG" ]; then echo "docker $*" >> "$FAKE_STOP_LOG"; fi
exit 0
`, { mode: 0o755 });
}

function assertNamesBothSizes(line: string) {
  assert.ok(!line.includes('\n'), `expected single-line refusal, got: ${JSON.stringify(line)}`);
  const sizes = line.match(/\b\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB|KB|MB|GB|TB)\b/g) ?? [];
  assert.ok(sizes.length >= 2, `expected refusal to name both free and required sizes, got: ${line}`);
}

test('integration:install-move-checks-target-space — refuses before stopping or copying when target free space is below copy size plus 20%', async () => {
  const scratch = await temporaryDirectory('move-checks-target-space');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const units = join(xdgConfig, 'systemd', 'user');
  const sourceBin = join(scratch, 'source-bin');
  const readyBin = join(scratch, 'target-ready');
  const noRsyncBin = join(scratch, 'target-no-rsync');
  const installId = installIdFor('owner/project');
  const directory = installDirectory(installId, configHome);

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  // Write a 2 MiB database payload so copy size is ~2.0 MiB and copy + 20% is ~2.4 MiB.
  await writeFile(join(directory, 'postgres', 'base.dat'), Buffer.alloc(2 * 1024 * 1024, 0x61));
  await mkdir(units, { recursive: true });
  await createSourceBin(sourceBin);
  await createTargetBin(readyBin, { rsync: true, compose: true });
  await createTargetBin(noRsyncBin, { rsync: false, compose: true });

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
