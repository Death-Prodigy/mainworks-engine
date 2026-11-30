// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-serve-admin-'.padEnd(40, 'a');
const token = 'move-serve-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_serves_on_tailnet', {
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


/** Stand-in tailscale on the target: logs every call; status answers this node's tailnet name. */
async function addStandInTailscale(dir: string) {
  await writeFile(join(dir, 'tailscale'), `#!${which('sh')}
echo "tailscale $*" >> "$FAKE_TARGET_LOG"
[ "$1" = "status" ] && { printf '{"Self":{"Online":true,"DNSName":"moved-box.tail-net.ts.net.","TailscaleIPs":["100.64.0.9"]}}\\n'; exit 0; }
exit 0
`, { mode: 0o755 });
}

async function moveWithStart(withTailscale: boolean) {
  const scratch = await temporaryDirectory(`move-serve-${withTailscale ? 'tailnet' : 'none'}`);
  const root = join(scratch, 'checkout');
  const configHome = join(scratch, 'config');
  const units = join(scratch, 'units');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const targetLog = join(scratch, 'target-log.txt');
  const directory = installDirectory(installIdFor('owner/project'), configHome);
  const { head: movedCommit } = await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createStandInSourceBin(sourceBin);
  await createStandInTargetBin(targetBin);
  if (withTailscale) await addStandInTailscale(targetBin);
  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1, url, credentialFile, repository: 'owner/project', baseBranch: 'main', cliPath: launcher, hostId: 'old-host', masterAgentName: 'master', workers: [],
  }));
  const recorded = await recordInstallUnits(root, proposedInstallUnits(root, 'owner/project', units));
  for (const name of [recorded.master, deployUnitOf(recorded), localUnit(installIdFor('owner/project'), configHome)]) await writeFile(join(units, name), '[Service]\n');
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
      models: [{ name: 'default', id: null }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
      reason: 'fixture',
    },
  });
  const result = await withEnv({
    PATH: `${sourceBin}:${process.env.PATH ?? ''}`,
    FAKE_TARGET_BIN: targetBin,
    FAKE_TARGET_LOG: targetLog,
    FAKE_TARGET_RUNNING: join(scratch, 'running.txt'),
    FAKE_TARGET_ENABLED: join(scratch, 'enabled.txt'),
    FAKE_HEALTH_COUNT: join(scratch, 'count.txt'),
    FAKE_HEALTH_MODE: 'second-try',
    FAKE_EXPECTED_COMMIT: movedCommit,
  }, () => moveInstall(root, { to: 'target-host', start: true }, {
    configHome, unitDirectory: units, stop: async () => {}, start: async () => {}, disable: async () => {}, healthTimeoutMs: 2_000, healthIntervalMs: 100,
  }));
  return { result, log: await readLines(targetLog) };
}

test('integration:install-move-serves-on-tailnet — a --start move serves the moved port on the target tailnet, never a funnel, and a target without Tailscale gets one line', async () => {
  const port = new URL(url).port;
  const served = await moveWithStart(true);
  assert.equal(served.result.started, true);
  assert.ok(served.log.some(line => line.startsWith(`tailscale serve --bg --http=${port} http://127.0.0.1:${port}`)), `the target must serve the moved port on its tailnet: ${JSON.stringify(served.log)}`);
  assert.ok(!served.log.some(line => /funnel/.test(line)), `the move must never open a public funnel: ${JSON.stringify(served.log)}`);
  assert.match(served.result.next, new RegExp(`Open it on your tailnet at http://moved-box\\.tail-net\\.ts\\.net:${port}\\.`));

  const bare = await moveWithStart(false);
  assert.equal(bare.result.applied, true);
  assert.equal(bare.result.started, true);
  assert.ok(!bare.log.some(line => line.startsWith('tailscale ')), 'no stand-in tailscale on this target');
  assert.match(bare.result.next, /Tailscale is not running on target-host/);
});
