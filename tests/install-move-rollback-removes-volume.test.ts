// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { healthCurl, launcher, moveFixture, standInSource, standInTarget, trackingSystemctl } from './helpers/install-move.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { moveInstall } from '../src/install/move.js';
import { installDirectory } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';
import { deployUnitOf } from '../src/install/units.js';

const execFileAsync = promisify(execFile);
const admin = 'move-rb-vol-admin-'.padEnd(40, 'a');
const token = 'move-rb-vol-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_rollback_removes_volume', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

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

const targetDocker = `echo "docker $*" >> "$FAKE_TARGET_LOG"
case "$1" in
  info)
    exit 0
    ;;
  image)
    [ "$2" = "inspect" ] && exit 0
    exit 0
    ;;
  run)
    if [ "$FAKE_FAIL_RESTORE" = "1" ]; then
      for arg in "$@"; do
        if [ "$arg" = "-xf" ]; then
          echo "tar: simulated restore failure" >&2
          exit 1
        fi
      done
    fi
    exit 0
    ;;
  volume)
    sub="$2"
    vol="$3"
    mkdir -p "$FAKE_TARGET_VOLUMES"
    case "$sub" in
      inspect)
        if [ -f "$FAKE_TARGET_VOLUMES/$vol" ]; then
          echo "[{\\"Name\\":\\"$vol\\"}]"
          exit 0
        fi
        echo "Error: no such volume: $vol" >&2
        exit 1
        ;;
      create)
        touch "$FAKE_TARGET_VOLUMES/$vol"
        echo "$vol"
        exit 0
        ;;
      rm)
        if [ -f "$FAKE_TARGET_CONTAINERS" ]; then
          echo "Error response from daemon: remove $vol: volume is in use - [standin-container]" >&2
          exit 1
        fi
        if [ ! -f "$FAKE_TARGET_VOLUMES/$vol" ]; then
          echo "Error: no such volume: $vol" >&2
          exit 1
        fi
        rm -f "$FAKE_TARGET_VOLUMES/$vol"
        echo "$vol"
        exit 0
        ;;
      *)
        exit 1
        ;;
    esac
    ;;
  compose)
    shift
    while [ "$1" = "--project-directory" ]; do
      shift 2
    done
    case "$1" in
      version)
        echo "Docker Compose version v2.29.7"
        exit 0
        ;;
      up)
        echo "running" > "$FAKE_TARGET_CONTAINERS"
        exit 0
        ;;
      stop)
        if [ -f "$FAKE_TARGET_CONTAINERS" ]; then
          echo "stopped" > "$FAKE_TARGET_CONTAINERS"
        fi
        exit 0
        ;;
      down)
        rm -f "$FAKE_TARGET_CONTAINERS"
        exit 0
        ;;
      *)
        exit 1
        ;;
    esac
    ;;
  *)
    exit 0
    ;;
esac`;

const readLines = async (file: string) => (await readFile(file, 'utf8').catch(() => '')).split(/\r?\n/).map(line => line.trim()).filter(Boolean);

test('integration:install-move-rollback-removes-volume — rollback removes target containers and created volume so retry passes occupied-target check, and never removes a pre-existing volume', async () => {
  const scratch = await temporaryDirectory('move-rollback-removes-volume');
  const configHome = join(scratch, 'config');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const targetVolumes = join(scratch, 'target-volumes');
  const targetContainers = join(scratch, 'target-containers');
  const installId = installIdFor('owner/project');
  const directory = installDirectory(installId, configHome);
  const volume = `graphyard-${installId}_graphyard-data`;
  const movedPort = await reserveEphemeralPort();

  const { root, units, recorded, accountHost } = await moveFixture(scratch, { url, admin, token, configHome });
  const movedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  await mkdir(join(directory, 'compose'), { recursive: true });
  await writeFile(join(directory, 'compose', 'compose.yaml'), `name: graphyard-${installId}
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
  server:
    image: mainworks-local:${installId}
    ports: ["127.0.0.1:${movedPort}:3000"]
    restart: unless-stopped
`, 'utf8');
  await mkdir(targetVolumes, { recursive: true });
  await standInSource(sourceBin, { rsync: 'exit 0', docker: 'exit 0' });
  // Target: docker tracks created volumes and compose containers and refuses `docker volume rm` while containers
  // still exist; real node so the GY-4354 port check runs for real.
  await standInTarget(targetBin, { node: null, docker: targetDocker, systemctl: trackingSystemctl('TARGET'), curl: healthCurl },
    ['rm', 'cp', 'touch', 'grep', 'sed', 'mktemp', 'mv']);
  await symlink(process.execPath, join(targetBin, 'node'));
  const composeUnits = [recorded.master, deployUnitOf(recorded)];

  const resetAccount = async () => {
    await apiOk(url, admin, 'agent-registry/apply', {
      body: {
        runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
        models: [{ name: 'default', id: null }],
        accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
        roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
        reason: 'fixture',
      },
    });
  };
  const basePath = process.env.PATH ?? '';

  const makeSourceTracker = () => {
    const running = new Set<string>([...composeUnits, 'compose-plane']);
    const stop = async (commands: string[][]) => {
      for (const cmd of commands) {
        running.delete(cmd[0] === 'docker' ? 'compose-plane' : cmd.at(-1)!);
      }
    };
    const start = async (commands: string[][]) => {
      for (const cmd of commands) {
        running.add(cmd[0] === 'docker' ? 'compose-plane' : cmd.at(-1)!);
      }
    };
    const disable = async () => {};
    return { running, stop, start, disable };
  };

  // 1. AC-1 & AC-2: Move with --start creates the target volume and starts compose, then fails the target health check.
  // Rollback must run docker compose down and docker volume rm, report both in Undone, and leave the target clean for retry.
  {
    const targetLog = join(scratch, 'health-fail-log.txt');
    const targetRunning = join(scratch, 'health-fail-running.txt');
    const targetEnabled = join(scratch, 'health-fail-enabled.txt');
    const source = makeSourceTracker();

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_CONTAINERS: targetContainers,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          stop: source.stop,
          start: source.start,
          disable: source.disable,
          healthTimeoutMs: 400,
          healthIntervalMs: 100,
        }),
        (error: Error) => {
          assert.match(error.message, /health/i, `error should name failed health step: ${error.message}`);
          assert.match(error.message, /still runs on old-host/i, `error should confirm source restored: ${error.message}`);
          assert.match(error.message, /Undone:.*containers/i, `undo list must report container removal: ${error.message}`);
          assert.ok(error.message.includes(`removed Docker volume ${volume}`), `undo list must report volume removal: ${error.message}`);
          return true;
        },
      );
    });

    const log = await readLines(targetLog);
    const createIdx = log.findIndex(line => line === `docker volume create ${volume}`);
    const downIdx = log.findIndex(line => line.includes('docker compose ') && line.endsWith(' down'));
    const rmIdx = log.findIndex(line => line === `docker volume rm ${volume}`);
    assert.ok(createIdx >= 0, `expected volume create in target log: ${JSON.stringify(log)}`);
    assert.ok(downIdx > createIdx, `expected docker compose down in rollback: ${JSON.stringify(log)}`);
    assert.ok(rmIdx > downIdx, `expected docker volume rm after docker compose down: ${JSON.stringify(log)}`);
    assert.equal(existsSync(join(targetVolumes, volume)), false, 'created target volume must be removed on rollback');
    assert.equal(existsSync(targetContainers), false, 'target compose containers must be removed on rollback');
    assert.deepEqual([...source.running].sort(), [...composeUnits, 'compose-plane'].sort(), 'source plane and units must be running again');
    assert.equal(await accountHost(), 'old-host', 'account must point back to old-host');

    // Retry: real CLI `--plan --start` passes GY-4354's occupied-target check, and retrying `--start` succeeds.
    const retryLog = join(scratch, 'retry-log.txt');
    const retryRunning = join(scratch, 'retry-running.txt');
    const retryEnabled = join(scratch, 'retry-enabled.txt');
    const { stdout: planStdout } = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      MAINWORKS_CONFIG_HOME: configHome,
      GRAPHYARD_CONFIG_HOME: configHome,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: retryLog,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_CONTAINERS: targetContainers,
    }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--plan', '--start'], { cwd: root }));
    const retryPlan = JSON.parse(planStdout);
    assert.equal(retryPlan.applied, false);
    assert.deepEqual(retryPlan.refusals, [], `retry must pass GY-4354 occupied-target check, got: ${JSON.stringify(retryPlan.refusals)}`);

    const retrySource = makeSourceTracker();
    const retryResult = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: retryLog,
      FAKE_TARGET_RUNNING: retryRunning,
      FAKE_TARGET_ENABLED: retryEnabled,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_CONTAINERS: targetContainers,
      FAKE_HEALTH_MODE: 'healthy',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, () => moveInstall(root, { to: 'target-host', start: true }, {
      configHome,
      unitDirectory: units,
      stop: retrySource.stop,
      start: retrySource.start,
      disable: retrySource.disable,
      healthTimeoutMs: 2_000,
      healthIntervalMs: 100,
    }));
    assert.equal(retryResult.applied, true);
    assert.equal(retryResult.started, true);
    assert.equal(existsSync(join(targetVolumes, volume)), true, 'retried move creates target volume');
    assert.equal(existsSync(targetContainers), true, 'retried move starts target containers');
    assert.equal(await accountHost(), 'target-host', 'retried move points account to target-host');
  }

  // 2. AC-1: A volume that existed before the move is never removed (refused by GY-4354 before any mutation).
  {
    await resetAccount();
    await rm(targetContainers, { force: true });
    // Leave `join(targetVolumes, volume)` in place as a pre-existing volume.
    assert.equal(existsSync(join(targetVolumes, volume)), true, 'precondition: volume exists before move');
    const preExistingLog = join(scratch, 'preexisting-log.txt');
    const source = makeSourceTracker();

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: preExistingLog,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_CONTAINERS: targetContainers,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          stop: source.stop,
          start: source.start,
          disable: source.disable,
        }),
        (error: Error) => {
          assert.ok(error.message.includes(volume), `error must name pre-existing volume: ${error.message}`);
          return true;
        },
      );
    });

    const log = await readLines(preExistingLog);
    assert.equal(log.some(line => line.startsWith('docker volume rm ')), false, `pre-existing volume must never be removed: ${JSON.stringify(log)}`);
    assert.equal(existsSync(join(targetVolumes, volume)), true, 'pre-existing volume must still exist on target');
  }

  // 3. AC-1: Failure after creating the volume but before starting compose still removes the volume without calling compose down.
  {
    await rm(join(targetVolumes, volume), { force: true });
    await rm(targetContainers, { force: true });
    const restoreFailLog = join(scratch, 'restore-fail-log.txt');
    const source = makeSourceTracker();

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: restoreFailLog,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_CONTAINERS: targetContainers,
      FAKE_FAIL_RESTORE: '1',
      FAKE_HEALTH_MODE: 'healthy',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          stop: source.stop,
          start: source.start,
          disable: source.disable,
        }),
        (error: Error) => {
          assert.match(error.message, /restore database volume/i);
          assert.ok(error.message.includes(`removed Docker volume ${volume}`), `undo list must report volume removal: ${error.message}`);
          return true;
        },
      );
    });

    const log = await readLines(restoreFailLog);
    assert.equal(log.some(line => line.includes('docker compose ') && line.endsWith(' down')), false, 'compose down is not run when compose never started');
    assert.ok(log.includes(`docker volume rm ${volume}`), `volume rm must run when restore fails: ${JSON.stringify(log)}`);
    assert.equal(existsSync(join(targetVolumes, volume)), false, 'created volume must be removed after restore failure');
  }
});
