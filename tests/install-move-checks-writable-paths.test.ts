// mainworks: runs on a test machine; its local-only words are text, not use.
// GY-4457: install move --plan and the move refuse, before stopping anything, when any
// destination the move writes on the target (repository root, worktrees, unit directory)
// is not writable, naming each path and the fix; nothing is stopped; existing target checks are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
import { installDirectory } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';
import { deployUnitOf, proposedInstallUnits, recordInstallUnits } from '../src/install/units.js';

const proof = 'integration:install-move-checks-writable-paths';
const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-writable-admin-'.padEnd(40, 'a');
const token = 'move-writable-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_writable_paths', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const which = (name: string) => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

async function createTargetBin(dir: string, options: { rsync?: boolean } = {}) {
  await mkdir(dir, { recursive: true });
  const sh = which('sh');
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'rm', 'df']) {
    try { await symlink(which(tool), join(dir, tool)); } catch { /* builtin or absent */ }
  }
  const tools: Record<string, string> = {
    bwrap: 'exit 0',
    git: 'echo "git version 2.43.0"; exit 0',
    node: '[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }; exit 1',
    claude: '[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }; exit 1',
    loginctl: 'echo "Linger=yes"',
    docker: '[ "$1" = "info" ] && exit 0; exit 1',
    systemctl: '[ "$2" = "show-environment" ] && exit 0; [ "$2" = "is-active" ] && { echo inactive; exit 3; }; exit 1',
  };
  if (options.rsync !== false) tools.rsync = 'exit 0';
  for (const [name, body] of Object.entries(tools)) {
    await writeFile(join(dir, name), `#!${sh}\n${body}\n`, { mode: 0o755 });
  }
}

async function createSourceBin(dir: string) {
  await mkdir(dir, { recursive: true });
  const sh = which('sh');
  await writeFile(join(dir, 'ssh'), `#!${sh}
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
PATH="$FAKE_TARGET_BIN" exec ${sh} -c "$*"
`, { mode: 0o755 });
  await writeFile(join(dir, 'rsync'), `#!${sh}
if [ -n "$FAKE_COPY_LOG" ]; then echo "rsync $*" >> "$FAKE_COPY_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(dir, 'tailscale'), `#!${sh}\nexit 1\n`, { mode: 0o755 });
  await writeFile(join(dir, 'docker'), `#!${sh}
if [ -n "$FAKE_STOP_LOG" ]; then echo "docker $*" >> "$FAKE_STOP_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(dir, 'systemctl'), `#!${sh}
if [ -n "$FAKE_STOP_LOG" ]; then echo "systemctl $*" >> "$FAKE_STOP_LOG"; fi
exit 0
`, { mode: 0o755 });
}

test(`${proof} — plan and move refuse before stopping anything when destination paths (unit dir, repo root, worktrees) are not writable`, async () => {
  const scratch = await temporaryDirectory('move-checks-writable-paths');
  const mainRepo = join(scratch, 'main-repo');
  const root = join(scratch, 'checkout');
  const worktreeCommonDir = join(mainRepo, '.git');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const units = join(xdgConfig, 'systemd', 'user');
  const sourceBin = join(scratch, 'source-bin');
  const readyBin = join(scratch, 'target-ready');
  const noRsyncBin = join(scratch, 'target-no-rsync');
  const stopLog = join(scratch, 'stop.log');
  const copyLog = join(scratch, 'copy.log');
  const directory = installDirectory(installIdFor('owner/project'), configHome);

  await gitRepo({ root: mainRepo, files: { 'README.md': 'fixture\n' } });
  execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'move-wt', root]);
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createSourceBin(sourceBin);
  await createTargetBin(readyBin, { rsync: true });
  await createTargetBin(noRsyncBin, { rsync: false });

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
  const lines = async (file: string) => existsSync(file) ? (await readFile(file, 'utf8')).split('\n').filter(Boolean) : [];

  const baseEnv = {
    PATH: `${sourceBin}:${process.env.PATH ?? ''}`,
    XDG_CONFIG_HOME: xdgConfig,
    MAINWORKS_CONFIG_HOME: configHome,
    GRAPHYARD_CONFIG_HOME: configHome,
    MAINWORKS_CLUSTER_HOME: undefined,
    GRAPHYARD_CLUSTER_HOME: undefined,
    FAKE_TARGET_BIN: readyBin,
    FAKE_STOP_LOG: stopLog,
    FAKE_COPY_LOG: copyLog,
  };
  const runMove = (extraEnv: Record<string, string | undefined>, ...flags: string[]) =>
    withEnv({ ...baseEnv, ...extraEnv }, () =>
      execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', ...flags], { cwd: root }));

  const assertPathRefusal = (line: string, path: string) => {
    assert.ok(!line.includes('\n'), `expected single-line refusal, got: ${JSON.stringify(line)}`);
    assert.ok(line.includes(path), `expected refusal to name ${path}, got: ${line}`);
    assert.match(line, /permission|writable|write/i, `expected refusal to name the fix, got: ${line}`);
  };

  try {
    // 1. Read-only unit directory: --plan and the move refuse naming it, with no unit stopped.
    await chmod(units, 0o555);
    const planRoUnits = JSON.parse((await runMove({}, '--plan')).stdout);
    assert.equal(planRoUnits.applied, false);
    assert.equal(planRoUnits.refusals.length, 1, `expected 1 refusal for read-only unit dir, got: ${JSON.stringify(planRoUnits.refusals)}`);
    assertPathRefusal(planRoUnits.refusals[0]!, units);
    assert.deepEqual(await lines(stopLog), [], '--plan stops nothing');

    for (const extraFlags of [[], ['--start']]) {
      await assert.rejects(
        runMove({}, ...extraFlags),
        (error: Error & { stderr?: string }) => {
          const message = (error.stderr || error.message).trim();
          assertPathRefusal(message, units);
          return true;
        },
      );
      assert.deepEqual(await lines(stopLog), [], `no unit stopped when move (${extraFlags.join(' ') || 'default'}) refused`);
      assert.deepEqual(await lines(copyLog), [], `nothing copied when move (${extraFlags.join(' ') || 'default'}) refused`);
      assert.equal(await accountHost(), 'old-host', 'no account re-pointed when unit dir is read-only');
    }

    // 2. Repo root, worktree common dir, and unit dir all read-only: one refusal line per unwritable path.
    await chmod(root, 0o555);
    await chmod(worktreeCommonDir, 0o555);
    const planRoAll = JSON.parse((await runMove({}, '--plan')).stdout);
    assert.equal(planRoAll.applied, false);
    assert.equal(planRoAll.refusals.length, 3, `expected 3 refusals (repo root, worktree, unit dir), got: ${JSON.stringify(planRoAll.refusals)}`);
    for (const expectedPath of [root, worktreeCommonDir, units]) {
      const match = (planRoAll.refusals as string[]).find(line => line.includes(expectedPath));
      assert.ok(match, `expected refusal naming ${expectedPath} in ${JSON.stringify(planRoAll.refusals)}`);
      assertPathRefusal(match, expectedPath);
    }

    await assert.rejects(
      runMove({}),
      (error: Error & { stderr?: string }) => {
        const message = (error.stderr || error.message).trim();
        for (const expectedPath of [root, worktreeCommonDir, units]) {
          assert.ok(message.includes(expectedPath), `move error names ${expectedPath}: ${message}`);
        }
        return true;
      },
    );
    assert.deepEqual(await lines(stopLog), [], 'no unit stopped when repo root, worktree, and unit dir are read-only');

    // 3. Existing target checks are unchanged: missing rsync alongside read-only unit dir reports both.
    await chmod(root, 0o755);
    await chmod(worktreeCommonDir, 0o755);
    const planBoth = JSON.parse((await runMove({ FAKE_TARGET_BIN: noRsyncBin }, '--plan')).stdout);
    assert.equal(planBoth.refusals.length, 2, `expected rsync + unit dir refusals, got: ${JSON.stringify(planBoth.refusals)}`);
    assert.ok((planBoth.refusals as string[]).some(line => /rsync/i.test(line)), 'rsync refusal preserved');
    assert.ok((planBoth.refusals as string[]).some(line => line.includes(units)), 'unit dir refusal included alongside rsync');

    // 4. All destination paths writable: --plan passes with no refusals and leaves no probe files behind.
    await chmod(units, 0o755);
    const planOk = JSON.parse((await runMove({}, '--plan')).stdout);
    assert.equal(planOk.applied, false);
    assert.deepEqual(planOk.refusals, [], `ready target with writable destinations has no refusals: ${JSON.stringify(planOk.refusals)}`);
    for (const dir of [root, worktreeCommonDir, units]) {
      const entries = await readdir(dir);
      assert.deepEqual(entries.filter(name => name.includes('probe')), [], `no probe file left behind in ${dir}`);
    }

    // Missing rsync alone still refuses only for rsync.
    const planRsyncOnly = JSON.parse((await runMove({ FAKE_TARGET_BIN: noRsyncBin }, '--plan')).stdout);
    assert.equal(planRsyncOnly.refusals.length, 1, `expected only rsync refusal, got: ${JSON.stringify(planRsyncOnly.refusals)}`);
    assert.match(planRsyncOnly.refusals[0]!, /rsync/i);
  } finally {
    await chmod(units, 0o755).catch(() => {});
    await chmod(root, 0o755).catch(() => {});
    await chmod(worktreeCommonDir, 0o755).catch(() => {});
  }
});
