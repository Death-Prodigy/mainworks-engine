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
import { fakeTailscale } from './helpers/fake-tailscale.js';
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
const admin = 'move-clear-serve-admin-'.padEnd(40, 'a');
const token = 'move-clear-serve-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_clears_source_serve', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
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
[ "$1" = "info" ] && exit 0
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

  await writeFile(join(dir, 'tailscale'), `#!${shPath}
echo "tailscale $*" >> "$FAKE_TARGET_LOG"
[ "$1" = "status" ] && { printf '{"Self":{"Online":true,"DNSName":"moved-box.tail-net.ts.net.","TailscaleIPs":["100.64.0.9"]}}\\n'; exit 0; }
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
  await writeFile(join(binDir, 'systemctl'), `#!${shPath}\nexit 0\n`, { mode: 0o755 });
}

async function readJson(file: string): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return {};
  }
}

test('integration:install-move-clears-source-serve — successful install move --start turns off the source tailscale serve mapping and names it in the summary; rollback leaves it in place; other ports are untouched', async () => {
  const scratch = await temporaryDirectory('move-clears-source-serve');
  const root = join(scratch, 'checkout');
  const configHome = join(scratch, 'config');
  const units = join(scratch, 'units');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const sourceTailscaleDir = join(scratch, 'source-tailscale');
  const directory = installDirectory(installIdFor('owner/project'), configHome);
  const { head: movedCommit } = await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createStandInSourceBin(sourceBin);
  await createStandInTargetBin(targetBin);
  const sourceTailscaleBin = await fakeTailscale(sourceTailscaleDir, {
    ID: 'nOLDHOST',
    DNSName: 'old-box.tail-net.ts.net.',
    TailscaleIPs: ['100.64.0.2'],
    Online: true,
  });

  const port = new URL(url).port;
  const otherPort = String(Number(port) + 17);
  const otherHttpsPort = '8447';
  await writeFile(join(sourceTailscaleDir, 'serve.json'), JSON.stringify({
    [port]: `http://127.0.0.1:${port}`,
    [otherPort]: `http://127.0.0.1:${otherPort}`,
  }));
  await writeFile(join(sourceTailscaleDir, 'served-https.json'), JSON.stringify({
    [otherHttpsPort]: `http://127.0.0.1:${otherPort}`,
  }));

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1, url, credentialFile, repository: 'owner/project', baseBranch: 'main', cliPath: launcher, hostId: 'old-host', masterAgentName: 'master', workers: [],
  }));
  const recorded = await recordInstallUnits(root, proposedInstallUnits(root, 'owner/project', units));
  for (const name of [recorded.master, deployUnitOf(recorded), localUnit(installIdFor('owner/project'), configHome)]) {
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

  const envPath = `${sourceBin}:${sourceTailscaleBin}:${process.env.PATH ?? ''}`;

  // 1. Rolled-back --start move must leave the source tailscale serve mapping intact.
  await withEnv({
    PATH: envPath,
    FAKE_TARGET_BIN: targetBin,
    FAKE_TARGET_LOG: join(scratch, 'rb-target-log.txt'),
    FAKE_TARGET_RUNNING: join(scratch, 'rb-running.txt'),
    FAKE_TARGET_ENABLED: join(scratch, 'rb-enabled.txt'),
    FAKE_HEALTH_COUNT: join(scratch, 'rb-count.txt'),
    FAKE_HEALTH_MODE: 'never',
    FAKE_EXPECTED_COMMIT: movedCommit,
  }, async () => {
    await assert.rejects(
      moveInstall(root, { to: 'target-host', start: true }, {
        configHome,
        unitDirectory: units,
        stop: async () => {},
        start: async () => {},
        disable: async () => {},
        healthTimeoutMs: 400,
        healthIntervalMs: 100,
        unitSettleMs: 0,
      }),
      /still runs on old-host/i,
    );
  });

  const afterRollbackHttp = await readJson(join(sourceTailscaleDir, 'serve.json'));
  const afterRollbackHttps = await readJson(join(sourceTailscaleDir, 'served-https.json'));
  assert.equal(afterRollbackHttp[port], `http://127.0.0.1:${port}`, 'rolled-back move must keep source tailscale serve mapping for the install');
  assert.equal(afterRollbackHttp[otherPort], `http://127.0.0.1:${otherPort}`, 'rolled-back move must not touch other HTTP serve mappings');
  assert.equal(afterRollbackHttps[otherHttpsPort], `http://127.0.0.1:${otherPort}`, 'rolled-back move must not touch other HTTPS serve mappings');

  // 2. Successful --start move via the real CLI entrypoint turns off the install's source mapping,
  //    names it in the summary, and leaves mappings for other ports untouched.
  const { stdout } = await withEnv({
    PATH: envPath,
    GRAPHYARD_CONFIG_HOME: configHome,
    MAINWORKS_CONFIG_HOME: configHome,
    XDG_CONFIG_HOME: configHome,
    FAKE_TARGET_BIN: targetBin,
    FAKE_TARGET_LOG: join(scratch, 'ok-target-log.txt'),
    FAKE_TARGET_RUNNING: join(scratch, 'ok-running.txt'),
    FAKE_TARGET_ENABLED: join(scratch, 'ok-enabled.txt'),
    FAKE_HEALTH_COUNT: join(scratch, 'ok-count.txt'),
    FAKE_HEALTH_MODE: 'second-try',
    FAKE_EXPECTED_COMMIT: movedCommit,
  }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--start'], { cwd: root }));

  const parsed = JSON.parse(stdout) as { applied: boolean; started: boolean; disabled?: string[]; next: string };
  assert.equal(parsed.applied, true);
  assert.equal(parsed.started, true);

  const afterSuccessHttp = await readJson(join(sourceTailscaleDir, 'serve.json'));
  const afterSuccessHttps = await readJson(join(sourceTailscaleDir, 'served-https.json'));
  assert.equal(afterSuccessHttp[port], undefined, `successful move must remove source tailscale serve mapping for port ${port}: ${JSON.stringify(afterSuccessHttp)}`);
  assert.equal(afterSuccessHttp[otherPort], `http://127.0.0.1:${otherPort}`, 'successful move must never touch other HTTP serve mappings');
  assert.equal(afterSuccessHttps[otherHttpsPort], `http://127.0.0.1:${otherPort}`, 'successful move must never touch other HTTPS serve mappings');

  assert.ok(
    (parsed.disabled ?? []).some(entry => /tailscale/i.test(entry) && entry.includes(port)),
    `disabled list must name the cleared source tailscale serve mapping for port ${port}: ${JSON.stringify(parsed.disabled)}`,
  );
  assert.match(parsed.next, new RegExp(`tailscale serve.*${port}`, 'i'), `move summary must name the turned-off source tailscale serve mapping: ${parsed.next}`);
  assert.match(parsed.next, new RegExp(`Open it on your tailnet at http://moved-box\\.tail-net\\.ts\\.net:${port}\\.`));
});
