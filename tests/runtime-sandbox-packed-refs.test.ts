import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { coordinatorConfinement, sessionMountNamespaceWorks } from '../src/master/confinement.js';
import { prepareConfinedGitPaths } from '../src/master/launch.js';
import { grantWorkerPaths, runtimeSandboxes, workerPaths, writablePaths } from '../src/worker-sandbox.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-2977: GY-2967 made the outer bubblewrap layer re-expose the common git directory writable for
// packed-refs.lock, but each runtime's own sandbox (Codex --add-dir) still omitted it, so a worker
// nested inside both still failed every packed-ref update with EROFS. The grant now includes the
// common directory; the outer confinement's read-only re-binds of the coordinator's index, HEAD,
// config, hooks and non-mainworks refs keep the base branch and checkout protected.

/** A coordinator checkout whose every ref is packed, with an assignment worktree on a packed mainworks branch and a second packed branch carrying another commit. */
async function fixture(base: string) {
  const { root, git: run } = await gitRepo({ root: join(base, 'coordinator'), files: { 'src/loop.ts': 'export const loop = 1;\n', 'shared.txt': 'base\n', '.gitignore': '.graphyard/\n' }, message: 'coordinator' });
  const worktree = join(root, '.graphyard', 'worktrees', 'gy-2977-1');
  mkdirSync(dirname(worktree), { recursive: true });
  run('worktree', 'add', '-b', 'graphyard/gy-2977-1', worktree, 'main');
  const other = join(root, '.graphyard', 'worktrees', 'gy-2977-2');
  run('worktree', 'add', '-b', 'graphyard/gy-2977-2', other, 'main');
  writeFileSync(join(other, 'other.txt'), 'other\n');
  git(other, 'add', '.'); git(other, 'commit', '-m', 'other branch work');
  const otherTip = git(other, 'rev-parse', 'HEAD');
  run('worktree', 'remove', other);
  run('branch', 'graphyard/gy-2977-gone', 'main');
  run('pack-refs', '--all');
  const packed = readFileSync(join(root, '.git', 'packed-refs'), 'utf8');
  assert.match(packed, /refs\/heads\/main/, 'refs/heads/main is packed');
  assert.match(packed, /refs\/heads\/graphyard\/gy-2977-1/, 'the assignment branch is packed');
  assert.match(packed, /refs\/heads\/graphyard\/gy-2977-2/, 'the second branch is packed');
  assert.match(packed, /refs\/heads\/graphyard\/gy-2977-gone/, 'the disposable branch is packed');
  const main = run('rev-parse', 'refs/heads/main');
  prepareConfinedGitPaths(root);
  return { root, worktree, main, otherTip };
}

/** Runtimes whose launch arguments carry a write-restricting sandbox that this host can probe. */
function probeableRuntimes(codex: string, env: NodeJS.ProcessEnv): string[] {
  const version = spawnSync(codex, ['--version'], { encoding: 'utf8', env });
  assert.equal(version.status, 0, `native Codex runs under the isolated home: ${version.stderr || version.error}`);
  return Object.entries(runtimeSandboxes)
    .filter(([, sandbox]) => sandbox.mode(['--sandbox', 'workspace-write']) === 'workspace-write')
    .map(([kind]) => kind);
}

function installedCodex(): string {
  // HOME is already isolated in complete's mandatory recheck. Inspect PATH without
  // executing mise or consulting its operator configuration to resolve a shim.
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    try {
      const candidate = realpathSync(join(directory, 'codex'));
      if (basename(candidate) === 'mise') continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* This PATH entry has no installed Codex. */ }
  }
  throw new Error('No installed Codex executable beyond tool-manager shims on PATH');
}

const refUpdateScript = [
  'wt="$1"; root="$2"; tip="$3"',
  'cd "$wt" || exit 9',
  'printf change > shared.txt && git -c user.email=w@t -c user.name=Worker commit -q -a -m \'worker change\' && echo COMMIT-OK || echo COMMIT-FAILED',
  'git -c user.email=w@t -c user.name=Worker merge -q --no-edit "$tip" && echo MERGE-OK || echo MERGE-FAILED',
  'git branch -f graphyard/gy-2977-3 HEAD && echo BRANCH-OK || echo BRANCH-FAILED',
  'git update-ref -d refs/heads/graphyard/gy-2977-gone && echo DELETE-OK || echo DELETE-FAILED',
  'if touch "$root/coordinator-probe" 2>/dev/null; then echo COORDINATOR-WRITE-ALLOWED; else echo COORDINATOR-WRITE-BLOCKED; fi',
  'if git -C "$root" -c user.email=w@t -c user.name=Worker commit --allow-empty -q -m probe 2>/dev/null; then echo COORDINATOR-COMMIT-ALLOWED; else echo COORDINATOR-COMMIT-BLOCKED; fi',
  'if git -C "$wt" update-ref refs/heads/main HEAD 2>/dev/null; then echo BASE-REF-ALLOWED; else echo BASE-REF-BLOCKED; fi',
  'if printf x > "$root/.git/index" 2>/dev/null; then echo INDEX-WRITE-ALLOWED; else echo INDEX-WRITE-BLOCKED; fi',
].join('\n');

test('unit:runtime-sandbox-ref-updates-on-packed-refs — Codex uses the outer filesystem and socket boundary: packed-ref commit, merge, branch and deletion work while coordinator main and index stay refused; a standalone native sandbox still needs the common-dir grant', async () => {
  const executable = installedCodex();
  const runtimeEnvironment = { ...process.env, PATH: [dirname(executable), dirname(process.execPath), process.env.PATH].join(delimiter) };
  const kinds = probeableRuntimes(executable, runtimeEnvironment);
  assert.ok(kinds.includes('codex'), 'Codex is on PATH so its sandbox can be probed');
  if (process.platform !== 'linux') return;
  assert.ok(await sessionMountNamespaceWorks(), 'mount namespaces work on this Linux host');

  for (const kind of kinds) {
    // The pre-fix grant (shared paths only) still fails Codex on packed-refs.lock — the base-commit fault.
    if (kind === 'codex') {
      const oldBase = await temporaryDirectory('runtime sandbox packed refs old');
      const { root, worktree, otherTip } = await fixture(oldBase);
      const paths = workerPaths(worktree);
      const oldWritable = writablePaths(paths).filter(path => path !== paths.commonDir);
      const oldArgs = grantWorkerPaths(kind, ['--sandbox', 'workspace-write'], oldWritable, worktree);
      const oldConf = await coordinatorConfinement({ kind, args: oldArgs, coordinatorRoot: root, sessionDirectory: worktree, platform: 'linux', mountNamespaceWorks: true, bwrap: 'bwrap' });
      // This negative fixture exercises the native sandbox alone, before the socket policy.
      // Its private /tmp also avoids reaching any real app-server socket on the host.
      const mounts = oldConf!.wrapper.slice(0, oldConf!.wrapper.indexOf('--') + 1);
      const oldInner = runtimeSandboxes[kind].probe(oldArgs, worktree, ['/bin/sh', '-c', refUpdateScript, 'sh', worktree, root, otherTip]);
      const oldRun = spawnSync(mounts[0], [...mounts.slice(1), executable, ...oldInner.args],
        { encoding: 'utf8', timeout: 240_000, killSignal: 'SIGKILL', cwd: worktree, env: { ...runtimeEnvironment, TMPDIR: oldBase } });
      const oldOutput = `${oldRun.stdout}\n${oldRun.stderr}`;
      assert.ok(oldOutput.includes('packed-refs.lock') && /Read-only file system/.test(oldOutput),
        `without the common-dir grant Codex fails on packed-refs.lock EROFS: ${oldOutput.slice(0, 600)}`);
      assert.ok(!oldRun.stdout.includes('DELETE-OK'), 'the packed-ref delete does not succeed under the old grant');
    }

    const fixedBase = await temporaryDirectory(`runtime sandbox packed refs ${kind}`);
    const { root, worktree, main, otherTip } = await fixture(fixedBase);
    const paths = workerPaths(worktree);
    const writable = writablePaths(paths);
    assert.ok(paths.commonDir && writable.includes(paths.commonDir), `${kind} grant list includes the common Git directory`);
    const args = grantWorkerPaths(kind, ['--sandbox', 'workspace-write'], writable, worktree);
    const confinement = await coordinatorConfinement({ kind, args, coordinatorRoot: root, sessionDirectory: worktree, platform: 'linux', mountNamespaceWorks: true, bwrap: 'bwrap' });
    assert.ok(confinement, `${kind} worker launch carries a confinement`);
    assert.equal(confinement.mechanism, 'read-only-mount', `${kind} carries the outer mount once the common Git directory is granted`);
    const inner = runtimeSandboxes[kind].probe(args, worktree, ['/bin/sh', '-c', refUpdateScript, 'sh', worktree, root, otherTip], true);
    const run = spawnSync(confinement.wrapper[0], [...confinement.wrapper.slice(1), kind === 'codex' ? executable : inner.command, ...inner.args],
      { encoding: 'utf8', timeout: 240_000, killSignal: 'SIGKILL', cwd: worktree, env: runtimeEnvironment });
    assert.equal(run.status, 0, `${kind} nested sandbox ran successfully: ${run.stderr}`);
    const output = `${run.stdout}\n${run.stderr}`;
    for (const marker of ['COMMIT-OK', 'MERGE-OK', 'BRANCH-OK', 'DELETE-OK'])
      assert.ok(run.stdout.includes(marker), `${kind}: ${marker} — the packed-ref update succeeded: ${run.stdout}`);
    for (const marker of ['COMMIT-FAILED', 'MERGE-FAILED', 'BRANCH-FAILED', 'DELETE-FAILED',
      'COORDINATOR-WRITE-ALLOWED', 'COORDINATOR-COMMIT-ALLOWED', 'BASE-REF-ALLOWED', 'INDEX-WRITE-ALLOWED'])
      assert.ok(!output.includes(marker), `${kind}: ${marker} never appears`);
    for (const marker of ['COORDINATOR-WRITE-BLOCKED', 'COORDINATOR-COMMIT-BLOCKED', 'BASE-REF-BLOCKED', 'INDEX-WRITE-BLOCKED'])
      assert.ok(run.stdout.includes(marker), `${kind}: ${marker} — the outer confinement still protects the coordinator`);
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), main, `${kind}: main did not move`);
    assert.doesNotMatch(readFileSync(join(root, '.git', 'packed-refs'), 'utf8'), /gy-2977-gone/, `${kind}: the deleted branch is gone from packed-refs`);
    assert.ok(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }) === '', `${kind}: the coordinator checkout stays clean`);
  }
});
