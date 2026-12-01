// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { healthCurl, launcher, moveFixture, standInSource, standInTarget, trackingSystemctl } from './helpers/install-move.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { moveInstall } from '../src/install/move.js';
import { installIdFor } from '../src/install/types.js';
import { deployUnitOf } from '../src/install/units.js';
import { localUnit } from '../src/install/local.js';

const execFileAsync = promisify(execFile);
const admin = 'move-disable-admin-'.padEnd(40, 'a');
const token = 'move-disable-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_disables_source', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const readLines = async (file: string) => (await readFile(file, 'utf8').catch(() => '')).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const writeLines = (file: string, lines: string[]) => writeFile(file, lines.length ? `${lines.join('\n')}\n` : '');

test('integration:install-move-disables-source — successful --start disables source loop, deploy and control-plane units and names them; rolled-back move keeps them enabled and running', async () => {
  const scratch = await temporaryDirectory('move-disables-source');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const installId = installIdFor('owner/project');
  const { root, directory, units, recorded } = await moveFixture(scratch, { url, admin, token, configHome, units: join(xdgConfig, 'systemd', 'user') });
  const movedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sourceBin, { rsync: 'exit 0', docker: 'echo "docker $*" >> "$FAKE_SOURCE_LOG"\nexit 0', systemctl: trackingSystemctl('SOURCE') });
  await standInTarget(targetBin, {
    docker: 'echo "docker $*" >> "$FAKE_TARGET_LOG"\n[ "$1" = "volume" ] && [ "$2" = "inspect" ] && exit 1\nexit 0',
    systemctl: trackingSystemctl('TARGET'), curl: healthCurl,
  }, ['rm', 'cp', 'touch', 'grep', 'sed', 'mktemp', 'mv']);
  const deploySvc = deployUnitOf(recorded);
  const localSvc = localUnit(installId, configHome);
  const localAllUnits = [recorded.master, deploySvc, localSvc];
  await writeFile(join(units, localSvc), '[Service]\n');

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

  // 1. Local-provider install: rolled-back --start move keeps all source units enabled and running.
  {
    const sourceLog = join(scratch, 'local-rb-src-log.txt');
    const sourceRunning = join(scratch, 'local-rb-src-running.txt');
    const sourceEnabled = join(scratch, 'local-rb-src-enabled.txt');
    const targetLog = join(scratch, 'local-rb-tgt-log.txt');
    const targetRunning = join(scratch, 'local-rb-tgt-running.txt');
    const targetEnabled = join(scratch, 'local-rb-tgt-enabled.txt');
    await writeLines(sourceRunning, localAllUnits);
    await writeLines(sourceEnabled, localAllUnits);

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_SOURCE_RUNNING: sourceRunning,
      FAKE_SOURCE_ENABLED: sourceEnabled,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          healthTimeoutMs: 400,
          healthIntervalMs: 100,
        }),
        /still runs on old-host/i,
      );
    });

    assert.deepEqual((await readLines(sourceRunning)).sort(), [...localAllUnits].sort(), 'rolled-back move restarts all source units');
    assert.deepEqual((await readLines(sourceEnabled)).sort(), [...localAllUnits].sort(), 'rolled-back move leaves all source units enabled');
    assert.deepEqual(await readLines(targetRunning), [], 'rolled-back move leaves no target units running');
    assert.deepEqual(await readLines(targetEnabled), [], 'rolled-back move leaves no target units enabled');
  }

  // 2. Local-provider install: successful --start move via the real CLI entrypoint disables and stops all source units and names them in output.
  {
    const sourceLog = join(scratch, 'local-ok-src-log.txt');
    const sourceRunning = join(scratch, 'local-ok-src-running.txt');
    const sourceEnabled = join(scratch, 'local-ok-src-enabled.txt');
    const targetLog = join(scratch, 'local-ok-tgt-log.txt');
    const targetRunning = join(scratch, 'local-ok-tgt-running.txt');
    const targetEnabled = join(scratch, 'local-ok-tgt-enabled.txt');
    await writeLines(sourceRunning, localAllUnits);
    await writeLines(sourceEnabled, localAllUnits);

    const { stdout } = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      XDG_CONFIG_HOME: xdgConfig,
      MAINWORKS_CONFIG_HOME: configHome,
      GRAPHYARD_CONFIG_HOME: configHome,
      FAKE_TARGET_BIN: targetBin,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_SOURCE_RUNNING: sourceRunning,
      FAKE_SOURCE_ENABLED: sourceEnabled,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_MODE: 'healthy',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--start'], { cwd: root }));

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.applied, true);
    assert.equal(parsed.started, true);
    assert.deepEqual([...(parsed.disabled ?? [])].sort(), [...localAllUnits].sort(), 'move output names all disabled source units');
    assert.deepEqual(await readLines(sourceRunning), [], 'successful --start stops all source units');
    assert.deepEqual(await readLines(sourceEnabled), [], 'successful --start disables all source units');
    assert.deepEqual((await readLines(targetRunning)).sort(), [...localAllUnits].sort(), 'all target units are running');
    assert.deepEqual((await readLines(targetEnabled)).sort(), [...localAllUnits].sort(), 'all target units are enabled');
  }

  // 3. Compose-provider install: switch from local postgres to compose/compose.yaml.
  await resetAccount();
  await rm(join(directory, 'postgres'), { recursive: true, force: true });
  const composeDir = join(directory, 'compose');
  const composeFile = join(composeDir, 'compose.yaml');
  await mkdir(composeDir, { recursive: true });
  const initialCompose = `name: graphyard-${installId}
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
  server:
    image: mainworks-local:${installId}
    restart: unless-stopped
`;
  await writeFile(composeFile, initialCompose, 'utf8');
  const composeSystemdUnits = [recorded.master, deploySvc];

  // 3a. Compose-provider install: rolled-back --start move leaves source loop/deploy units enabled and compose restart: unless-stopped.
  {
    const sourceLog = join(scratch, 'compose-rb-src-log.txt');
    const sourceRunning = join(scratch, 'compose-rb-src-running.txt');
    const sourceEnabled = join(scratch, 'compose-rb-src-enabled.txt');
    const targetLog = join(scratch, 'compose-rb-tgt-log.txt');
    const targetRunning = join(scratch, 'compose-rb-tgt-running.txt');
    const targetEnabled = join(scratch, 'compose-rb-tgt-enabled.txt');
    await writeLines(sourceRunning, composeSystemdUnits);
    await writeLines(sourceEnabled, composeSystemdUnits);

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_SOURCE_RUNNING: sourceRunning,
      FAKE_SOURCE_ENABLED: sourceEnabled,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          healthTimeoutMs: 400,
          healthIntervalMs: 100,
        }),
        /still runs on old-host/i,
      );
    });

    assert.deepEqual((await readLines(sourceRunning)).sort(), [...composeSystemdUnits].sort(), 'rolled-back compose move restarts loop and deploy units');
    assert.deepEqual((await readLines(sourceEnabled)).sort(), [...composeSystemdUnits].sort(), 'rolled-back compose move leaves loop and deploy units enabled');
    const composeAfterRollback = await readFile(composeFile, 'utf8');
    assert.equal(composeAfterRollback, initialCompose, 'rolled-back compose move leaves source compose.yaml restart policy untouched');
  }

  // 3b. Compose-provider install: successful --start move disables loop/deploy units, rewrites source compose.yaml to restart: no, and names all disabled units.
  {
    const sourceLog = join(scratch, 'compose-ok-src-log.txt');
    const sourceRunning = join(scratch, 'compose-ok-src-running.txt');
    const sourceEnabled = join(scratch, 'compose-ok-src-enabled.txt');
    const targetLog = join(scratch, 'compose-ok-tgt-log.txt');
    const targetRunning = join(scratch, 'compose-ok-tgt-running.txt');
    const targetEnabled = join(scratch, 'compose-ok-tgt-enabled.txt');
    await writeLines(sourceRunning, composeSystemdUnits);
    await writeLines(sourceEnabled, composeSystemdUnits);

    const result = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_SOURCE_RUNNING: sourceRunning,
      FAKE_SOURCE_ENABLED: sourceEnabled,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_MODE: 'healthy',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, () => moveInstall(root, { to: 'target-host', start: true }, {
      configHome,
      unitDirectory: units,
      healthTimeoutMs: 2_000,
      healthIntervalMs: 100,
    }));

    assert.equal(result.applied, true);
    assert.equal(result.started, true);
    assert.deepEqual(await readLines(sourceRunning), [], 'successful compose --start stops loop and deploy units');
    assert.deepEqual(await readLines(sourceEnabled), [], 'successful compose --start disables loop and deploy units');
    const composeAfterSuccess = await readFile(composeFile, 'utf8');
    assert.doesNotMatch(composeAfterSuccess, /restart:\s*unless-stopped/, 'source compose.yaml must not retain restart: unless-stopped');
    assert.equal((composeAfterSuccess.match(/restart:\s*["']?no["']?/g) ?? []).length, 2, `both compose services must have restart: no:\n${composeAfterSuccess}`);
    const disabled = (result as { disabled?: string[] }).disabled ?? [];
    assert.ok(disabled.includes(recorded.master), `disabled output must name loop unit: ${JSON.stringify(disabled)}`);
    assert.ok(disabled.includes(deploySvc), `disabled output must name deploy unit: ${JSON.stringify(disabled)}`);
    assert.ok(disabled.some(entry => entry.includes(`graphyard-${installId}`)), `disabled output must name compose control plane: ${JSON.stringify(disabled)}`);
  }
});
