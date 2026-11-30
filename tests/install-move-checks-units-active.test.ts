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
const admin = 'move-units-active-admin-'.padEnd(40, 'a');
const token = 'move-units-active-coord-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_units_active', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

/** Fake systemctl script tracking running/enabled units and supporting is-active and crash simulation. */
function fakeSystemctlScript(shPath: string, logVar: string, runningVar: string, enabledVar: string, crashVar?: string): string {
  const crashCheck = crashVar
    ? `if [ -n "$${crashVar}" ] && [ "$u" = "$${crashVar}" ]; then
        continue
      fi`
    : '';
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
      ${crashCheck}
      if [ ! -f "$${runningVar}" ] || ! grep -qxF "$u" "$${runningVar}"; then
        echo "$u" >> "$${runningVar}"
      fi
    done
    exit 0
    ;;
  is-active)
    unit="$1"
    if [ -f "$${runningVar}" ] && grep -qxF "$unit" "$${runningVar}"; then
      echo "active"
      exit 0
    fi
    echo "failed"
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
        ${crashCheck}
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
  await writeFile(join(dir, 'docker'), `#!${shPath}\necho "docker $*" >> "$FAKE_TARGET_LOG"\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(dir, 'systemctl'), fakeSystemctlScript(shPath, 'FAKE_TARGET_LOG', 'FAKE_TARGET_RUNNING', 'FAKE_TARGET_ENABLED', 'FAKE_CRASH_UNIT'), { mode: 0o755 });
  await writeFile(join(dir, 'journalctl'), `#!${shPath}
echo "journalctl $*" >> "$FAKE_TARGET_LOG"
unit=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-u" ]; then
    unit="$2"
    shift 2
    continue
  fi
  shift
done
echo "Nov 30 03:00:00 target-host $unit[4242]: $FAKE_JOURNAL_LINE"
exit 0
`, { mode: 0o755 });
  await writeFile(join(dir, 'curl'), `#!${shPath}
echo "curl $*" >> "$FAKE_TARGET_LOG"
printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_EXPECTED_COMMIT"
exit 0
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

test('integration:install-move-checks-units-active — --start rolls back without disabling source when a started unit exits after start, and succeeds unchanged when all stay active', async () => {
  const scratch = await temporaryDirectory('move-checks-units-active');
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
  const allUnits = [recorded.master, deploySvc, localSvc];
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

  // 1. AC-1 & AC-2: Target /healthz is healthy, but the loop unit exits right after start -> rolls back, names unit and last journal line, source is not disabled.
  {
    const sourceLog = join(scratch, 'crash-src-log.txt');
    const sourceRunning = join(scratch, 'crash-src-running.txt');
    const sourceEnabled = join(scratch, 'crash-src-enabled.txt');
    const targetLog = join(scratch, 'crash-tgt-log.txt');
    const targetRunning = join(scratch, 'crash-tgt-running.txt');
    const targetEnabled = join(scratch, 'crash-tgt-enabled.txt');
    const journalLine = 'Error: missing master credential on target';
    await writeLines(sourceRunning, allUnits);
    await writeLines(sourceEnabled, allUnits);

    const startedAt = Date.now();
    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_SOURCE_RUNNING: sourceRunning,
      FAKE_SOURCE_ENABLED: sourceEnabled,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_TARGET_ENABLED: targetEnabled,
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_CRASH_UNIT: recorded.master,
      FAKE_JOURNAL_LINE: journalLine,
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          healthTimeoutMs: 2_000,
          healthIntervalMs: 100,
          unitSettleMs: 150,
        }),
        (error: Error) => {
          assert.ok(error.message.includes(recorded.master), `error should name the inactive unit ${recorded.master}: ${error.message}`);
          assert.ok(error.message.includes(journalLine), `error should include the unit's last journal line: ${error.message}`);
          assert.match(error.message, /still runs on old-host/i, `error should confirm source restored: ${error.message}`);
          return true;
        },
      );
    });

    assert.ok(Date.now() - startedAt >= 100, 'move must wait the settle period before checking unit state');
    const srcLogLines = await readLines(sourceLog);
    assert.ok(!srcLogLines.some(line => line.includes('systemctl --user disable')), `source must not be disabled on rollback: ${JSON.stringify(srcLogLines)}`);
    assert.deepEqual((await readLines(sourceEnabled)).sort(), [...allUnits].sort(), 'source units must remain enabled');
    assert.deepEqual((await readLines(sourceRunning)).sort(), [...allUnits].sort(), 'source units must all be restarted');
    assert.deepEqual(await readLines(targetRunning), [], 'target must have no running units after rollback');
    assert.deepEqual(await readLines(targetEnabled), [], 'target must have no enabled units after rollback');
    assert.equal(await accountHost(), 'old-host', 'registry account must point back to old-host');

    const tgtLogLines = await readLines(targetLog);
    const healthIdx = tgtLogLines.findIndex(line => line.startsWith('curl '));
    const activeIdx = tgtLogLines.findLastIndex(line => line.includes(`systemctl --user is-active ${recorded.master}`));
    assert.ok(healthIdx >= 0 && activeIdx > healthIdx, `is-active must run after /healthz check: ${JSON.stringify(tgtLogLines)}`);
  }

  // 2. AC-1: When all started units stay active, move --start via the real CLI entrypoint succeeds unchanged and disables source.
  {
    const sourceLog = join(scratch, 'ok-src-log.txt');
    const sourceRunning = join(scratch, 'ok-src-running.txt');
    const sourceEnabled = join(scratch, 'ok-src-enabled.txt');
    const targetLog = join(scratch, 'ok-tgt-log.txt');
    const targetRunning = join(scratch, 'ok-tgt-running.txt');
    const targetEnabled = join(scratch, 'ok-tgt-enabled.txt');
    await writeLines(sourceRunning, allUnits);
    await writeLines(sourceEnabled, allUnits);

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
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_CRASH_UNIT: '',
      FAKE_JOURNAL_LINE: '',
    }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--start'], { cwd: root }));

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.applied, true);
    assert.equal(parsed.started, true);
    assert.deepEqual([...(parsed.disabled ?? [])].sort(), [...allUnits].sort(), 'move output names all disabled source units');
    assert.deepEqual(await readLines(sourceRunning), [], 'successful --start stops all source units');
    assert.deepEqual(await readLines(sourceEnabled), [], 'successful --start disables all source units');
    assert.deepEqual((await readLines(targetRunning)).sort(), [...allUnits].sort(), 'all target units are running');
    assert.deepEqual((await readLines(targetEnabled)).sort(), [...allUnits].sort(), 'all target units are enabled');
    assert.equal(await accountHost(), 'target-host', 'registry account points to target-host');

    const tgtLogLines = await readLines(targetLog);
    const healthIdx = tgtLogLines.findIndex(line => line.startsWith('curl '));
    const enableIdx = tgtLogLines.findIndex(line => line.includes('systemctl --user enable '));
    for (const unit of allUnits) {
      const idx = tgtLogLines.findLastIndex(line => line.includes(`systemctl --user is-active ${unit}`));
      assert.ok(idx > healthIdx && idx < enableIdx, `is-active for ${unit} must run after /healthz and before enable: ${JSON.stringify(tgtLogLines)}`);
    }
  }
});
