// mainworks: runs on a test machine; its local-only words are text, not use.
// GY-4457: install move --plan and the move refuse, before stopping anything, when any
// destination the move writes on the target (repository root, worktrees, unit directory)
// is not writable, naming each path and the fix; nothing is stopped; existing target checks are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { launcher, moveFixture, standInSource, standInTarget } from './helpers/install-move.js';

const proof = 'integration:install-move-checks-writable-paths';
const execFileAsync = promisify(execFile);
const admin = 'move-writable-admin-'.padEnd(40, 'a');
const token = 'move-writable-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_writable_paths', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const writableTarget = (dir: string, rsync: boolean) => standInTarget(dir, {
  systemctl: '[ "$2" = "show-environment" ] && exit 0; [ "$2" = "is-active" ] && { echo inactive; exit 3; }; exit 1',
  loginctl: 'echo "Linger=yes"',
  ...rsync ? {} : { rsync: null },
}, ['rm', 'df']);

test(`${proof} — plan and move refuse before stopping anything when destination paths (unit dir, repo root, worktrees) are not writable`, async () => {
  const scratch = await temporaryDirectory('move-checks-writable-paths');
  const mainRepo = join(scratch, 'main-repo');
  const worktreeCommonDir = join(mainRepo, '.git');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const units = join(xdgConfig, 'systemd', 'user');
  const sourceBin = join(scratch, 'source-bin');
  const readyBin = join(scratch, 'target-ready');
  const noRsyncBin = join(scratch, 'target-no-rsync');
  const stopLog = join(scratch, 'stop.log');
  const copyLog = join(scratch, 'copy.log');

  const { root, directory, accountHost } = await moveFixture(scratch, {
    url, admin, token, configHome, units,
    checkout: async root => {
      await gitRepo({ root: mainRepo, files: { 'README.md': 'fixture\n' } });
      execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'move-wt', root]);
    },
  });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sourceBin, {
    rsync: 'if [ -n "$FAKE_COPY_LOG" ]; then echo "rsync $*" >> "$FAKE_COPY_LOG"; fi\nexit 0',
    tailscale: 'exit 1',
    docker: 'if [ -n "$FAKE_STOP_LOG" ]; then echo "docker $*" >> "$FAKE_STOP_LOG"; fi\nexit 0',
    systemctl: 'if [ -n "$FAKE_STOP_LOG" ]; then echo "systemctl $*" >> "$FAKE_STOP_LOG"; fi\nexit 0',
  });
  await writableTarget(readyBin, true);
  await writableTarget(noRsyncBin, false);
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
