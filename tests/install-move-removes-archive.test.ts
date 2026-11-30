// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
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
const admin = 'move-rm-arc-admin-'.padEnd(40, 'a');
const token = 'move-rm-arc-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_removes_archive', {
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

/**
 * Stand-in target bin directory whose filesystem root for copied/removed archives is
 * `$FAKE_TARGET_FS`, separate from the source host's filesystem.
 */
async function createStandInTargetBin(dir: string) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'cp', 'touch', 'grep', 'sed', 'mktemp', 'mv', 'df']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  await symlink(process.execPath, join(dir, 'node'));
  const shPath = which('sh');
  const realRm = which('rm');

  await writeFile(join(dir, 'loginctl'), `#!${shPath}\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n`, { mode: 0o755 });
  await writeFile(join(dir, 'rsync'), `#!${shPath}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(dir, 'git'), `#!${shPath}\necho "git version 2.43.0"\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), `#!${shPath}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(dir, 'claude'), `#!${shPath}\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n`, { mode: 0o755 });

  // Target `rm` deletes inside $FAKE_TARGET_FS when targeting an absolute path.
  await writeFile(join(dir, 'rm'), `#!${shPath}
echo "target-rm $*" >> "$FAKE_TARGET_LOG"
if [ "$FAKE_FAIL_TARGET_RM" = "1" ]; then
  echo "ssh: connection closed" >&2
  exit 255
fi
flags=""
for arg in "$@"; do
  case "$arg" in
    -*) flags="$flags $arg" ;;
    /*) ${realRm} $flags "$FAKE_TARGET_FS$arg" || exit $? ;;
    *) ${realRm} $flags "$arg" || exit $? ;;
  esac
done
exit 0
`, { mode: 0o755 });

  await writeFile(join(dir, 'docker'), `#!${shPath}
echo "target-docker $*" >> "$FAKE_TARGET_LOG"
case "$1" in
  info)
    exit 0
    ;;
  image)
    exit 0
    ;;
  run)
    in_dir=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-v" ]; then
        case "$arg" in
          *:/in) in_dir="\${arg%:/in}" ;;
        esac
      fi
      prev="$arg"
    done
    if [ -n "$in_dir" ]; then
      if [ ! -f "$FAKE_TARGET_FS$in_dir/graphyard-data.tar" ]; then
        echo "tar: missing $FAKE_TARGET_FS$in_dir/graphyard-data.tar" >&2
        exit 1
      fi
      echo "restored:$FAKE_TARGET_FS$in_dir/graphyard-data.tar" >> "$FAKE_TARGET_LOG"
    fi
    exit 0
    ;;
  volume)
    sub="$2"
    vol="$3"
    mkdir -p "$FAKE_TARGET_VOLUMES"
    case "$sub" in
      inspect)
        [ -f "$FAKE_TARGET_VOLUMES/$vol" ] && { echo "[{\\"Name\\":\\"$vol\\"}]"; exit 0; }
        echo "Error: no such volume: $vol" >&2
        exit 1
        ;;
      create)
        touch "$FAKE_TARGET_VOLUMES/$vol"
        exit 0
        ;;
      rm)
        ${realRm} -f "$FAKE_TARGET_VOLUMES/$vol"
        exit 0
        ;;
      *) exit 1 ;;
    esac
    ;;
  compose)
    shift
    while [ "$1" = "--project-directory" ]; do shift 2; done
    case "$1" in
      version) echo "Docker Compose version v2.29.7"; exit 0 ;;
      up|stop|down) exit 0 ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });

  await writeFile(join(dir, 'systemctl'), `#!${shPath}
echo "target-systemctl $*" >> "$FAKE_TARGET_LOG"
[ "$1" = "--user" ] && shift
cmd="$1"
shift
case "$cmd" in
  show-environment|daemon-reload) exit 0 ;;
  start)
    for u in "$@"; do echo "$u" >> "$FAKE_TARGET_RUNNING"; done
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
  enable) exit 0 ;;
  stop)
    for u in "$@"; do
      if [ -f "$FAKE_TARGET_RUNNING" ]; then
        grep -vxF "$u" "$FAKE_TARGET_RUNNING" > "$FAKE_TARGET_RUNNING.tmp" || true
        mv "$FAKE_TARGET_RUNNING.tmp" "$FAKE_TARGET_RUNNING"
      fi
    done
    exit 0
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

  await writeFile(join(dir, 'curl'), `#!${shPath}
case "$FAKE_HEALTH_MODE" in
  never)
    echo "curl: (7) Failed to connect" >&2
    exit 7
    ;;
  healthy)
    printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_EXPECTED_COMMIT"
    exit 0
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
}

/**
 * Stand-in source bin directory:
 * - `docker run ... -v <dir>:/out ... -cf /out/graphyard-data.tar` creates a real archive file on source.
 * - `rsync` copies `graphyard-data.tar` into `$FAKE_TARGET_FS<dest>` on the target host.
 * - `ssh` dispatches remote commands to `$FAKE_TARGET_BIN`.
 */
async function createStandInSourceBin(binDir: string) {
  await mkdir(binDir, { recursive: true });
  const shPath = which('sh');
  const realMkdir = which('mkdir');
  const realDirname = which('dirname');
  const realCp = which('cp');

  await writeFile(join(binDir, 'ssh'), `#!${shPath}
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
`, { mode: 0o755 });

  await writeFile(join(binDir, 'rsync'), `#!${shPath}
src=""
dst=""
for arg in "$@"; do
  case "$arg" in
    -*) ;;
    *)
      if [ -z "$src" ]; then src="$arg"; else dst="$arg"; fi
      ;;
  esac
done
case "$dst" in
  *:*)
    remote_path="\${dst#*:}"
    if [ "$FAKE_FAIL_ARCHIVE_COPY" = "1" ] && [ "\${remote_path##*/}" = "graphyard-data.tar" ]; then
      echo "rsync: connection unexpectedly closed" >&2
      exit 255
    fi
    if [ -f "$src" ]; then
      ${realMkdir} -p "$FAKE_TARGET_FS$(${realDirname} "$remote_path")"
      ${realCp} "$src" "$FAKE_TARGET_FS$remote_path"
    fi
    ;;
esac
exit 0
`, { mode: 0o755 });

  await writeFile(join(binDir, 'docker'), `#!${shPath}
echo "source-docker $*" >> "$FAKE_SOURCE_LOG"
case "$1" in
  run)
    out_dir=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-v" ]; then
        case "$arg" in
          *:/out) out_dir="\${arg%:/out}" ;;
        esac
      fi
      prev="$arg"
    done
    if [ -n "$out_dir" ]; then
      printf 'fake-postgres-volume-tar-bytes\\n' > "$out_dir/graphyard-data.tar"
    fi
    exit 0
    ;;
  compose)
    shift
    while [ "$1" = "--project-directory" ]; do shift 2; done
    if [ "$1" = "start" ] && [ "$FAKE_FAIL_SOURCE_START" = "1" ]; then
      echo "simulated source compose start failure" >&2
      exit 1
    fi
    exit 0
    ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });

  await writeFile(join(binDir, 'systemctl'), `#!${shPath}
echo "source-systemctl $*" >> "$FAKE_SOURCE_LOG"
exit 0
`, { mode: 0o755 });
}

test('integration:install-move-removes-archive — removes graphyard-data.tar on both hosts after --start, removes target then source after source restarts on rollback, and keeps it without --start', async () => {
  const scratch = await temporaryDirectory('move-removes-archive');
  const root = join(scratch, 'checkout');
  const configHome = join(scratch, 'config');
  const units = join(scratch, 'units');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const targetFs = join(scratch, 'target-fs');
  const targetVolumes = join(scratch, 'target-volumes');
  const installId = installIdFor('owner/project');
  const directory = installDirectory(installId, configHome);
  const sourceArchive = join(directory, 'graphyard-data.tar');
  const targetArchive = join(targetFs, directory, 'graphyard-data.tar');
  const movedPort = await reserveEphemeralPort();

  const { head: movedCommit } = await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'compose'), { recursive: true });
  const composeContent = `name: graphyard-${installId}
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
  server:
    image: mainworks-local:${installId}
    ports: ["127.0.0.1:${movedPort}:3000"]
    restart: unless-stopped
`;
  await writeFile(join(directory, 'compose', 'compose.yaml'), composeContent, 'utf8');
  await mkdir(units, { recursive: true });
  await mkdir(targetFs, { recursive: true });
  await mkdir(targetVolumes, { recursive: true });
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
  for (const name of [recorded.master, deployUnitOf(recorded)]) {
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

  // 1. Rolled-back --start move: target archive is deleted immediately, source archive is kept
  //    until the source control plane is restarted, then deleted once source is running again,
  //    and the rollback summary names both removed archives.
  {
    const sourceLog = join(scratch, 'rb-src.log');
    const targetLog = join(scratch, 'rb-tgt.log');
    const targetRunning = join(scratch, 'rb-tgt-running.txt');
    let sourceArchiveExistedWhenRestartingPlane = false;
    let targetArchiveGoneWhenRestartingPlane = false;

    let errMessage = '';
    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_FS: targetFs,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          healthTimeoutMs: 300,
          healthIntervalMs: 100,
          start: async commands => {
            if (commands.some(cmd => cmd.includes('compose') && cmd.includes('start'))) {
              sourceArchiveExistedWhenRestartingPlane = existsSync(sourceArchive);
              targetArchiveGoneWhenRestartingPlane = !existsSync(targetArchive);
            }
          },
        }),
        error => {
          errMessage = (error as Error).message;
          return /still runs on old-host/i.test(errMessage);
        },
      );
    });

    assert.equal(targetArchiveGoneWhenRestartingPlane, true, 'target archive must be deleted before restarting source');
    assert.equal(sourceArchiveExistedWhenRestartingPlane, true, 'source archive must be kept until source is running again');
    assert.equal(existsSync(targetArchive), false, 'target graphyard-data.tar must be gone after rollback');
    assert.equal(existsSync(sourceArchive), false, 'source graphyard-data.tar must be gone once source is running again');
    assert.match(errMessage, /graphyard-data\.tar.*target-host/, `rollback summary must name removed target archive: ${errMessage}`);
    assert.match(errMessage, /graphyard-data\.tar.*old-host/, `rollback summary must name removed source archive: ${errMessage}`);
  }

  // 2. Rolled-back --start move where restarting source FAILS: target archive is deleted,
  //    source archive is KEPT because source is not running again.
  {
    const sourceLog = join(scratch, 'rb-fail-src.log');
    const targetLog = join(scratch, 'rb-fail-tgt.log');
    const targetRunning = join(scratch, 'rb-fail-tgt-running.txt');

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_FS: targetFs,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_FAIL_SOURCE_START: '1',
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          healthTimeoutMs: 300,
          healthIntervalMs: 100,
        }),
        /could not be fully undone/i,
      );
    });

    assert.equal(existsSync(targetArchive), false, 'target graphyard-data.tar must be deleted even if source restart fails');
    assert.equal(existsSync(sourceArchive), true, 'source graphyard-data.tar must be kept when source fails to restart');
    await rm(sourceArchive, { force: true });
    await resetAccount();
  }

  // 2b. Rolled-back --start move where archive copy fails because SSH to target dropped
  //     (so target rm also fails): rollback still restarts source, repoints accounts back to
  //     source, removes the source archive, and notes the target rm failure.
  {
    const sourceLog = join(scratch, 'rb-ssh-drop-src.log');
    const targetLog = join(scratch, 'rb-ssh-drop-tgt.log');
    const targetRunning = join(scratch, 'rb-ssh-drop-tgt-running.txt');
    let errMessage = '';

    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_FS: targetFs,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_HEALTH_MODE: 'never',
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_FAIL_ARCHIVE_COPY: '1',
      FAKE_FAIL_TARGET_RM: '1',
    }, async () => {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          healthTimeoutMs: 300,
          healthIntervalMs: 100,
        }),
        error => {
          errMessage = (error as Error).message;
          return /still runs on old-host/i.test(errMessage);
        },
      );
    });

    assert.equal(existsSync(sourceArchive), false, 'source graphyard-data.tar must be deleted once source restarts even when target rm fails');
    assert.match(errMessage, /could not remove .*graphyard-data\.tar on target-host/, `rollback must note failed target rm: ${errMessage}`);
    assert.match(errMessage, /claude-a point at old-host again/, `rollback must repoint accounts back to source: ${errMessage}`);
    assert.match(errMessage, /removed .*graphyard-data\.tar on old-host/, `rollback must name removed source archive: ${errMessage}`);
    const registry = await apiOk(url, token, 'agent-registry/document') as { accounts: { name: string; credential: { host: string } }[] };
    assert.equal(registry.accounts.find(a => a.name === 'claude-a')?.credential.host, 'old-host', 'account must be repointed back to old-host');
  }

  // 3. Move WITHOUT --start (--into DIR): keeps graphyard-data.tar for start.sh.
  {
    const intoDir = join(scratch, 'into-target');
    const sourceLog = join(scratch, 'into-src.log');
    await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_SOURCE_LOG: sourceLog,
    }, async () => {
      const moved = await moveInstall(root, { to: 'target-host', into: intoDir }, {
        configHome,
        unitDirectory: units,
      });
      assert.equal(moved.applied, true);
      assert.equal(moved.started, false);
    });

    assert.equal(existsSync(join(intoDir, directory, 'graphyard-data.tar')), true, 'move without --start (--into) must keep graphyard-data.tar for start.sh');
    assert.equal(existsSync(join(intoDir, 'start.sh')), true, 'start.sh must exist for --into move');
    await rm(sourceArchive, { force: true });
    await resetAccount();
  }

  // 4. Successful --start move via the real CLI entrypoint: graphyard-data.tar is deleted on
  //    both source and target, and the summary names what it removed.
  {
    const sourceLog = join(scratch, 'ok-src.log');
    const targetLog = join(scratch, 'ok-tgt.log');
    const targetRunning = join(scratch, 'ok-tgt-running.txt');
    const xdgConfig = join(scratch, 'xdg');
    await mkdir(join(xdgConfig, 'systemd', 'user'), { recursive: true });
    for (const name of [recorded.master, deployUnitOf(recorded)]) {
      await writeFile(join(xdgConfig, 'systemd', 'user', name), '[Service]\n');
    }

    const { stdout } = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      XDG_CONFIG_HOME: xdgConfig,
      MAINWORKS_CONFIG_HOME: configHome,
      GRAPHYARD_CONFIG_HOME: configHome,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_FS: targetFs,
      FAKE_TARGET_VOLUMES: targetVolumes,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_HEALTH_MODE: 'healthy',
      FAKE_EXPECTED_COMMIT: movedCommit,
    }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--start'], {
      cwd: root,
      encoding: 'utf8',
    }));

    const parsed = JSON.parse(stdout) as { applied: boolean; started: boolean; removed?: string[]; next: string };
    assert.equal(parsed.applied, true);
    assert.equal(parsed.started, true);
    assert.equal(existsSync(sourceArchive), false, 'source graphyard-data.tar must be gone after --start succeeds');
    assert.equal(existsSync(targetArchive), false, 'target graphyard-data.tar must be gone after --start succeeds');
    const tgtLogText = await readFile(targetLog, 'utf8');
    assert.match(tgtLogText, /restored:.*graphyard-data\.tar/, 'target must have restored from graphyard-data.tar before deleting it');
    assert.ok(Array.isArray(parsed.removed) && parsed.removed.length === 2, `removed must name both archives, got: ${JSON.stringify(parsed.removed)}`);
    assert.match(parsed.next, /graphyard-data\.tar.*old-host/, `summary must name removed source archive: ${parsed.next}`);
    assert.match(parsed.next, /graphyard-data\.tar.*target-host/, `summary must name removed target archive: ${parsed.next}`);
  }

  // 5. Successful --start move where target rm fails: move still completes and reports the failed delete.
  {
    await resetAccount();
    await writeFile(join(directory, 'compose', 'compose.yaml'), composeContent, 'utf8');
    const sourceLog = join(scratch, 'ok-rm-fail-src.log');
    const targetLog = join(scratch, 'ok-rm-fail-tgt.log');
    const targetRunning = join(scratch, 'ok-rm-fail-tgt-running.txt');
    const targetVolumes2 = join(scratch, 'target-volumes-2');
    await mkdir(targetVolumes2, { recursive: true });

    const moved = await withEnv({
      PATH: `${sourceBin}:${basePath}`,
      FAKE_TARGET_BIN: targetBin,
      FAKE_TARGET_FS: targetFs,
      FAKE_TARGET_VOLUMES: targetVolumes2,
      FAKE_TARGET_LOG: targetLog,
      FAKE_TARGET_RUNNING: targetRunning,
      FAKE_SOURCE_LOG: sourceLog,
      FAKE_HEALTH_MODE: 'healthy',
      FAKE_EXPECTED_COMMIT: movedCommit,
      FAKE_FAIL_TARGET_RM: '1',
    }, () => moveInstall(root, { to: 'target-host', start: true }, {
      configHome,
      unitDirectory: units,
      healthTimeoutMs: 300,
      healthIntervalMs: 100,
    }));

    assert.equal(moved.applied, true);
    assert.equal(moved.started, true);
    assert.equal(existsSync(sourceArchive), false, 'source graphyard-data.tar must be gone even when target rm fails');
    assert.match(moved.next, /could not remove .*graphyard-data\.tar on target-host/, `summary must note failed target rm: ${moved.next}`);
    await rm(targetArchive, { force: true });
  }
});
