// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
import { localUnit } from '../src/install/local.js';

const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-disable-admin-'.padEnd(40, 'a');
const token = 'move-disable-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_disables_source', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

/** Fake systemctl script tracking running and enabled units in env-configured files. */
function fakeSystemctlScript(shPath: string, logVar: string, runningVar: string, enabledVar: string): string {
  return `#!${shPath}
echo "systemctl $*" >> "$${logVar}"
if [ "$1" = "--user" ]; then
  shift
fi
cmd="$1"
shift
case "$cmd" in
  show-environment|daemon-reload)
    exit 0
    ;;
  start)
    for u in "$@"; do
      if [ ! -f "$${runningVar}" ] || ! grep -qxF "$u" "$${runningVar}"; then
        echo "$u" >> "$${runningVar}"
      fi
    done
    exit 0
    ;;
  is-active)
    if [ -f "$${runningVar}" ] && grep -qxF "$1" "$${runningVar}"; then
      echo "active"
      exit 0
    fi
    echo "inactive"
    exit 3
    ;;
  stop)
    for u in "$@"; do
      if [ -f "$${runningVar}" ]; then
        grep -vxF "$u" "$${runningVar}" > "$${runningVar}.tmp" || true
        mv "$${runningVar}.tmp" "$${runningVar}"
      fi
    done
    exit 0
    ;;
  enable)
    now=0
    for u in "$@"; do
      if [ "$u" = "--now" ]; then
        now=1
        continue
      fi
      if [ ! -f "$${enabledVar}" ] || ! grep -qxF "$u" "$${enabledVar}"; then
        echo "$u" >> "$${enabledVar}"
      fi
      if [ "$now" = "1" ]; then
        if [ ! -f "$${runningVar}" ] || ! grep -qxF "$u" "$${runningVar}"; then
          echo "$u" >> "$${runningVar}"
        fi
      fi
    done
    exit 0
    ;;
  disable)
    now=0
    for u in "$@"; do
      if [ "$u" = "--now" ]; then
        now=1
        continue
      fi
      if [ -f "$${enabledVar}" ]; then
        grep -vxF "$u" "$${enabledVar}" > "$${enabledVar}.tmp" || true
        mv "$${enabledVar}.tmp" "$${enabledVar}"
      fi
      if [ "$now" = "1" ] && [ -f "$${runningVar}" ]; then
        grep -vxF "$u" "$${runningVar}" > "$${runningVar}.tmp" || true
        mv "$${runningVar}.tmp" "$${runningVar}"
      fi
    done
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`;
}

async function createStandInTargetBin(dir: string) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'rm', 'cp', 'touch', 'grep', 'sed', 'mktemp', 'mv']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  const shPath = which('sh');

  await writeFile(join(dir, 'rsync'), `#!${shPath}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(dir, 'git'), `#!${shPath}\necho "git version 2.43.0"\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), `#!${shPath}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(dir, 'claude'), `#!${shPath}\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n`, { mode: 0o755 });
  await writeFile(join(dir, 'node'), `#!${shPath}\n[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1\n`, { mode: 0o755 });
  await writeFile(join(dir, 'loginctl'), `#!${shPath}\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n`, { mode: 0o755 });
  await writeFile(join(dir, 'docker'), `#!${shPath}
echo "docker $*" >> "$FAKE_TARGET_LOG"
[ "$1" = "volume" ] && [ "$2" = "inspect" ] && exit 1
exit 0
`, { mode: 0o755 });
  await writeFile(join(dir, 'systemctl'), fakeSystemctlScript(shPath, 'FAKE_TARGET_LOG', 'FAKE_TARGET_RUNNING', 'FAKE_TARGET_ENABLED'), { mode: 0o755 });
  await writeFile(join(dir, 'curl'), `#!${shPath}
echo "curl $*" >> "$FAKE_TARGET_LOG"
case "$FAKE_HEALTH_MODE" in
  never)
    echo "curl: (7) Failed to connect to 127.0.0.1: Connection refused" >&2
    exit 7
    ;;
  healthy)
    printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_EXPECTED_COMMIT"
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`, { mode: 0o755 });
}

async function createStandInSourceBin(binDir: string) {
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
  await writeFile(join(binDir, 'rsync'), `#!${shPath}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(binDir, 'docker'), `#!${shPath}
echo "docker $*" >> "$FAKE_SOURCE_LOG"
exit 0
`, { mode: 0o755 });
  await writeFile(join(binDir, 'systemctl'), fakeSystemctlScript(shPath, 'FAKE_SOURCE_LOG', 'FAKE_SOURCE_RUNNING', 'FAKE_SOURCE_ENABLED'), { mode: 0o755 });
}

async function readLines(file: string): Promise<string[]> {
  try {
    return (await readFile(file, 'utf8')).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function writeLines(file: string, lines: string[]): Promise<void> {
  await writeFile(file, lines.length ? `${lines.join('\n')}\n` : '');
}

test('integration:install-move-disables-source — successful --start disables source loop, deploy and control-plane units and names them; rolled-back move keeps them enabled and running', async () => {
  const scratch = await temporaryDirectory('move-disables-source');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const units = join(xdgConfig, 'systemd', 'user');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const installId = installIdFor('owner/project');
  const directory = installDirectory(installId, configHome);

  const { head: movedCommit } = await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createStandInSourceBin(sourceBin);
  await createStandInTargetBin(targetBin);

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
  const deploySvc = deployUnitOf(recorded);
  const localSvc = localUnit(installId, configHome);
  const localAllUnits = [recorded.master, deploySvc, localSvc];
  for (const name of localAllUnits) {
    await writeFile(join(units, name), '[Service]\n');
  }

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
  await resetAccount();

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
