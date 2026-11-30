// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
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
const admin = 'move-start-admin-'.padEnd(40, 'a');
const token = 'move-start-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_start_and_roll_back', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

/**
 * Stand-in target bin directory with basic POSIX tools plus fake rsync, docker,
 * systemctl (tracks running/enabled units in state files) and curl (answers
 * according to FAKE_HEALTH_MODE).
 */
async function createStandInTargetBin(dir: string) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'rm', 'cp', 'touch', 'grep', 'sed', 'mktemp']) {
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
[ "$1" = "info" ] && exit 0
# Trial image probe (docker run --rm --network none --entrypoint true ...): pretend image is present.
[ "$1" = "run" ] && exit 0
[ "$1" = "image" ] && [ "$2" = "inspect" ] && exit 0
exit 0
`, { mode: 0o755 });

  await writeFile(join(dir, 'systemctl'), `#!${shPath}
echo "systemctl $*" >> "$FAKE_TARGET_LOG"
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
      echo "$u" >> "$FAKE_TARGET_RUNNING"
    done
    exit 0
    ;;
  is-active)
    if [ -f "$FAKE_TARGET_RUNNING" ] && grep -qxF "$1" "$FAKE_TARGET_RUNNING"; then
      echo "active"
      exit 0
    fi
    echo "inactive"
    exit 3
    ;;
  enable)
    for u in "$@"; do
      if [ "$u" = "--now" ]; then
        now=1
        continue
      fi
      echo "$u" >> "$FAKE_TARGET_ENABLED"
      if [ "$now" = "1" ]; then
        echo "$u" >> "$FAKE_TARGET_RUNNING"
      fi
    done
    exit 0
    ;;
  stop)
    for u in "$@"; do
      if [ -f "$FAKE_TARGET_RUNNING" ]; then
        grep -vxF "$u" "$FAKE_TARGET_RUNNING" > "$FAKE_TARGET_RUNNING.tmp" || true
        mv "$FAKE_TARGET_RUNNING.tmp" "$FAKE_TARGET_RUNNING"
      fi
    done
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`, { mode: 0o755 });
  await symlink(which('mv'), join(dir, 'mv'));

  await writeFile(join(dir, 'curl'), `#!${shPath}
echo "curl $*" >> "$FAKE_TARGET_LOG"
count=0
if [ -f "$FAKE_HEALTH_COUNT" ]; then
  count=$(cat "$FAKE_HEALTH_COUNT")
fi
count=$((count + 1))
echo "$count" > "$FAKE_HEALTH_COUNT"
case "$FAKE_HEALTH_MODE" in
  never)
    echo "curl: (7) Failed to connect to 127.0.0.1: Connection refused" >&2
    exit 7
    ;;
  wrong-commit)
    printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_WRONG_COMMIT"
    exit 0
    ;;
  second-try)
    if [ "$count" -lt 2 ]; then
      echo "curl: (7) Failed to connect to 127.0.0.1: Connection refused" >&2
      exit 7
    fi
    printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_EXPECTED_COMMIT"
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`, { mode: 0o755 });
}

/** Stand-in `ssh` and `rsync` on PATH for the source side. */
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
}

async function readLines(file: string): Promise<string[]> {
  try {
    return (await readFile(file, 'utf8')).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

test('integration:install-move-start-and-roll-back — --start starts target over SSH, waits for moved commit on health, rolls back on failure, and without --start behaves as today', async () => {
  const scratch = await temporaryDirectory('move-start-roll-back');
  const root = join(scratch, 'checkout');
  const configHome = join(scratch, 'config');
  const units = join(scratch, 'units');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const directory = installDirectory(installIdFor('owner/project'), configHome);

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
  const localSvc = localUnit(installIdFor('owner/project'), configHome);
  const allUnits = [recorded.master, deployUnitOf(recorded), localSvc];
  for (const name of allUnits) {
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

  const makeSourceTracker = () => {
    const running = new Set<string>(allUnits);
    const stop = async (commands: string[][]) => {
      for (const cmd of commands) {
        const unit = cmd.at(-1)!;
        running.delete(unit);
      }
    };
    const start = async (commands: string[][]) => {
      for (const cmd of commands) {
        const unit = cmd.at(-1)!;
        running.add(unit);
      }
    };
    return { running, stop, start };
  };

  // 1. AC-2: Move with --start to a stand-in target whose health never answers -> target stopped, source running again, account back on old-host, error names failed step and output.
  {
    const targetLog = join(scratch, 'never-log.txt');
    const targetRunning = join(scratch, 'never-running.txt');
    const targetEnabled = join(scratch, 'never-enabled.txt');
    const healthCount = join(scratch, 'never-count.txt');
    const source = makeSourceTracker();

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_COUNT: healthCount,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_WRONG_COMMIT: '0'.repeat(40),
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          stop: source.stop,
          start: source.start,
          healthTimeoutMs: 500,
          healthIntervalMs: 100,
        }),
        (error: Error) => {
          assert.match(error.message, /health/i, `error should name the failed health step: ${error.message}`);
          assert.match(error.message, /Connection refused/i, `error should include the failed step output: ${error.message}`);
          assert.match(error.message, /still runs on old-host/i, `error should confirm source restored: ${error.message}`);
          return true;
        },
      );
    });

    const log = await readLines(targetLog);
    assert.ok(log.some(line => line.includes('systemctl --user start ') || line.includes('systemctl --user enable --now ')), `target units must have been started: ${JSON.stringify(log)}`);
    assert.ok(log.some(line => line.includes('systemctl --user stop ')), `target units must have been stopped on rollback: ${JSON.stringify(log)}`);
    assert.deepEqual(await readLines(targetRunning), [], 'target must have no running units after rollback');
    assert.deepEqual([...source.running].sort(), [...allUnits].sort(), 'source units (control plane and loop) must all be running again');
    assert.equal(await accountHost(), 'old-host', 'registry account must point back to old-host');
  }

  // 2. AC-1: Target health answers 200 but with a different commit -> rolls back, stops target, restarts source.
  {
    const targetLog = join(scratch, 'wrong-log.txt');
    const targetRunning = join(scratch, 'wrong-running.txt');
    const targetEnabled = join(scratch, 'wrong-enabled.txt');
    const healthCount = join(scratch, 'wrong-count.txt');
    const source = makeSourceTracker();

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_COUNT: healthCount,
      FAKE_HEALTH_MODE: 'wrong-commit',
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_WRONG_COMMIT: '0'.repeat(40),
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          stop: source.stop,
          start: source.start,
          healthTimeoutMs: 500,
          healthIntervalMs: 100,
        }),
        (error: Error) => {
          assert.match(error.message, /health/i);
          assert.ok(error.message.includes('0'.repeat(12)) || error.message.includes(movedCommit.slice(0, 12)), `error should mention commit mismatch: ${error.message}`);
          return true;
        },
      );
    });

    assert.deepEqual(await readLines(targetRunning), [], 'target must be stopped when health reports wrong commit');
    assert.deepEqual([...source.running].sort(), [...allUnits].sort(), 'source must be running again after commit mismatch');
    assert.equal(await accountHost(), 'old-host', 'account must stay on old-host after commit mismatch');
  }

  // 3. AC-1: Without --start, move behaves as today (does not start target or probe health).
  {
    const targetLog = join(scratch, 'nostart-log.txt');
    const targetRunning = join(scratch, 'nostart-running.txt');
    const targetEnabled = join(scratch, 'nostart-enabled.txt');
    const healthCount = join(scratch, 'nostart-count.txt');
    const source = makeSourceTracker();

    const result = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_COUNT: healthCount,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_WRONG_COMMIT: '0'.repeat(40),
    }, () => moveInstall(root, { to: 'target-host' }, {
      configHome,
      unitDirectory: units,
      stop: source.stop,
      start: source.start,
    }));

    assert.equal(result.applied, true);
    assert.match(result.next, /^On target-host, run:/);
    assert.deepEqual(await readLines(targetRunning), [], 'without --start, target units are not started');
    assert.deepEqual(await readLines(healthCount), [], 'without --start, target health is not probed');
    assert.deepEqual([...source.running], [], 'source stays stopped after successful move');
    assert.equal(await accountHost(), 'target-host', 'account points to target-host');

    // Reset account back to old-host for the next check.
    await apiOk(url, admin, 'agent-registry/apply', {
      body: {
        runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
        models: [{ name: 'default', id: null }],
        accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
        roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
        reason: 'reset for --start success check',
      },
    });
  }

  // 4. AC-1: Real CLI entrypoint accepts `--start` with `--plan` (changes nothing, no unknown-option error).
  {
    const targetLog = join(scratch, 'cli-plan-log.txt');
    const { stdout } = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: targetLog,
      MAINWORKS_CONFIG_HOME: configHome,
      GRAPHYARD_CONFIG_HOME: configHome,
    }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--plan', '--start'], { cwd: root }));
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.applied, false);
    assert.deepEqual(parsed.refusals, []);
  }

  // 5. AC-1: Move with --start succeeds when target health answers healthy with the moved commit.
  {
    const targetLog = join(scratch, 'ok-log.txt');
    const targetRunning = join(scratch, 'ok-running.txt');
    const targetEnabled = join(scratch, 'ok-enabled.txt');
    const healthCount = join(scratch, 'ok-count.txt');
    const source = makeSourceTracker();

    const result = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_HEALTH_COUNT: healthCount,
      FAKE_HEALTH_MODE: 'second-try',
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_WRONG_COMMIT: '0'.repeat(40),
    }, () => moveInstall(root, { to: 'target-host', start: true }, {
      configHome,
      unitDirectory: units,
      stop: source.stop,
      start: source.start,
      healthTimeoutMs: 2_000,
      healthIntervalMs: 100,
    }));

    assert.equal(result.applied, true);
    assert.equal(result.started, true);
    assert.deepEqual((await readLines(targetRunning)).sort(), [...allUnits].sort(), 'all target units are running');
    assert.deepEqual((await readLines(targetEnabled)).sort(), [...allUnits].sort(), 'all target units are enabled');
    assert.deepEqual([...source.running], [], 'source remains stopped after successful --start');
    assert.equal(await accountHost(), 'target-host', 'account points to target-host');
  }
});
