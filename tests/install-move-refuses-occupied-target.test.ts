// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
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

const admin = 'move-occupied-admin-'.padEnd(40, 'a');
const token = 'move-occupied-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_refuses_occupied_target', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

async function reserveEphemeralPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => accept());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>(accept => server.close(() => accept()));
  return port;
}

async function occupyPort(port: number): Promise<() => Promise<void>> {
  const server = createServer();
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => accept());
  });
  return () => new Promise<void>(accept => server.close(() => accept()));
}

async function createTargetBin(dir: string, options: { existingVolume?: string }) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  // Use the real Node binary so the target port probe runs for real against 127.0.0.1:<port>.
  await symlink(process.execPath, join(dir, 'node'));
  await writeFile(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'systemctl'), '#!/bin/sh\n[ "$1" = "--user" ] && [ "$2" = "show-environment" ] && exit 0\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'loginctl'), '#!/bin/sh\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  const volumeCheck = options.existingVolume
    ? `if [ "$1" = "volume" ] && [ "$2" = "inspect" ] && [ "$3" = "${options.existingVolume}" ]; then echo '[{"Name":"${options.existingVolume}"}]'; exit 0; fi\n`
    : 'if [ "$1" = "volume" ] && [ "$2" = "inspect" ]; then echo "Error: no such volume: $3" >&2; exit 1; fi\n';
  await writeFile(join(dir, 'docker'), `#!/bin/sh
[ "$1" = "info" ] && exit 0
[ "$1" = "compose" ] && [ "$2" = "version" ] && { echo "Docker Compose version v2.29.7"; exit 0; }
${volumeCheck}exit 1
`, { mode: 0o755 });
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
PATH="$FAKE_TARGET_BIN" exec ${shPath} -c "$cmd"
`;
  await writeFile(join(binDir, 'ssh'), script, { mode: 0o755 });
}

test('integration:install-move-refuses-occupied-target — refuses before stopping when target already has the database volume or occupies the install port', async () => {
  const scratch = await temporaryDirectory('move-refuses-occupied-target');
  const root = join(scratch, 'checkout');
  const configHome = join(scratch, 'config');
  const units = join(scratch, 'units');
  const sshBin = join(scratch, 'ssh-bin');
  const installId = installIdFor('owner/project');
  const directory = installDirectory(installId, configHome);
  const volume = `graphyard-${installId}_graphyard-data`;
  const movedPort = await reserveEphemeralPort();

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'compose'), { recursive: true });
  await writeFile(join(directory, 'compose', 'compose.yaml'), `services:
  server:
    image: mainworks-local:${installId}
    ports: ["127.0.0.1:${movedPort}:3000"]
`);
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

  const recorders = () => {
    const stopped: string[][] = [];
    const executed: string[][] = [];
    return {
      stopped,
      executed,
      stop: async (commands: string[][]) => { stopped.push(...commands); },
      run: async (program: string, args: string[]) => { executed.push([program, ...args]); },
    };
  };

  // 1. Target already has the database volume: --plan, move, and move --start refuse in one line naming the volume and its fix, with nothing stopped or copied.
  const volumeExistsBin = join(scratch, 'target-volume-exists');
  await createTargetBin(volumeExistsBin, { existingVolume: volume });
  const recVolume = recorders();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: volumeExistsBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: recVolume.stop,
      run: recVolume.run,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for existing volume, got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals[0]!.includes(volume), `refusal must name volume ${volume}: ${plan.refusals[0]}`);
    assert.match(plan.refusals[0]!, /remove|rename/i, `refusal must name a fix: ${plan.refusals[0]}`);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'volume refusal is a single line');
    assert.deepEqual(recVolume.stopped, [], '--plan stops nothing');
    assert.deepEqual(recVolume.executed, [], '--plan copies nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: recVolume.stop,
          run: recVolume.run,
        }),
        (error: Error) => {
          assert.ok(error.message.includes(volume), `error must name volume ${volume}: ${error.message}`);
          assert.match(error.message, /remove|rename/i);
          assert.ok(!error.message.includes('\n'), 'single volume refusal is one line');
          return true;
        },
      );
    }
    assert.deepEqual(recVolume.stopped, [], 'no unit was stopped when target already has the database volume');
    assert.deepEqual(recVolume.executed, [], 'nothing was copied when target already has the database volume');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
  });

  // 2. Target has no existing volume, but something listens on the install port:
  // --plan, move, and move --start refuse in one line naming the port and its fix, with nothing stopped or copied.
  const cleanVolumeBin = join(scratch, 'target-clean-volume');
  await createTargetBin(cleanVolumeBin, {});
  const recPort = recorders();
  const releasePort = await occupyPort(movedPort);
  try {
    await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: cleanVolumeBin }, async () => {
      const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
        configHome,
        unitDirectory: units,
        stop: recPort.stop,
        run: recPort.run,
      });
      assert.equal(plan.applied, false);
      assert.equal(plan.refusals.length, 1, `expected 1 refusal for occupied port ${movedPort}, got: ${JSON.stringify(plan.refusals)}`);
      assert.ok(plan.refusals[0]!.includes(String(movedPort)), `refusal must name port ${movedPort}: ${plan.refusals[0]}`);
      assert.match(plan.refusals[0]!, /stop|free|port/i, `refusal must name a fix: ${plan.refusals[0]}`);
      assert.ok(!plan.refusals[0]!.includes('\n'), 'port refusal is a single line');
      assert.deepEqual(recPort.stopped, [], '--plan stops nothing');
      assert.deepEqual(recPort.executed, [], '--plan copies nothing');

      for (const start of [false, true]) {
        await assert.rejects(
          moveInstall(root, { to: 'target-host', start }, {
            configHome,
            unitDirectory: units,
            stop: recPort.stop,
            run: recPort.run,
          }),
          (error: Error) => {
            assert.ok(error.message.includes(String(movedPort)), `error must name port ${movedPort}: ${error.message}`);
            assert.match(error.message, /stop|free|port/i);
            assert.ok(!error.message.includes('\n'), 'single port refusal is one line');
            return true;
          },
        );
      }
      assert.deepEqual(recPort.stopped, [], 'no unit was stopped when target port is taken');
      assert.deepEqual(recPort.executed, [], 'nothing was copied when target port is taken');
      assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
    });

    // 3. Target has BOTH the database volume and something listening on the port: one line each, nothing stopped.
    const recBoth = recorders();
    await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: volumeExistsBin }, async () => {
      const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
        configHome,
        unitDirectory: units,
        stop: recBoth.stop,
        run: recBoth.run,
      });
      assert.equal(plan.applied, false);
      assert.equal(plan.refusals.length, 2, `expected 2 refusals (volume and port), got: ${JSON.stringify(plan.refusals)}`);
      assert.ok(plan.refusals.some(line => line.includes(volume)), `expected volume refusal in ${JSON.stringify(plan.refusals)}`);
      assert.ok(plan.refusals.some(line => line.includes(String(movedPort))), `expected port refusal in ${JSON.stringify(plan.refusals)}`);
      for (const line of plan.refusals) assert.ok(!line.includes('\n'), `each refusal is one line: ${line}`);
      assert.deepEqual(recBoth.stopped, []);
      assert.deepEqual(recBoth.executed, []);
    });
  } finally {
    await releasePort();
  }

  // 4. Free target (neither volume nor port taken): --plan has no refusals.
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: cleanVolumeBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'free target has no refusals');
  });
});
