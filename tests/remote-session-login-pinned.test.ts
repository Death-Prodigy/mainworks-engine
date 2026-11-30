import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runRemoteSession } from '../src/remote-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { until } from './helpers/until.js';

// GY-3790: tests/remote-session-login.test.ts flaked in GY-3785's merge trial because
// runRemoteSession's mirror() ran `git read-tree -u --reset <work>` followed by `git reset -q`.
// Between those two commands the mirrored file was already written to disk with its expected
// content while still staged in `.git/index` (`A  work.txt`), so an observer polling the worktree
// (such as `mirrored()` in tests/remote-session-login.test.ts) saw `A  work.txt` instead of
// `?? work.txt`.

test('unit:remote-session-login-pinned — mirrored uncommitted work never appears staged in .git/index', async () => {
  const dir = await temporaryDirectory('remote-session-login-pinned');
  const origin = join(dir, 'origin');
  const worktree = join(dir, 'worktree');
  const remote = join(dir, 'remote');
  const account = join(dir, 'account');
  const bin = join(dir, 'bin');
  const cli = join(dir, 'cli', 'graphyard.mjs');
  await mkdir(account, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(join(account, 'auth.json'), JSON.stringify({ token: 'pinned-token' }), { mode: 0o600 });
  await writeFile(cli, 'console.log("ok");\n');

  const { head: base } = await gitRepo({ root: origin, files: { 'tracked.txt': 'original\n', 'removed.txt': 'gone-soon\n' } });

  git(origin, 'worktree', 'add', '-q', '-b', 'graphyard/gy-pinned-1', worktree, base);
  git(dir, 'clone', '-q', origin, remote);

  // Build a snapshot commit + bundle matching what sessionBoot emits for uncommitted work:
  // one new untracked file (work.txt), one modified tracked file (tracked.txt), and one deleted tracked file (removed.txt).
  await writeFile(join(remote, 'work.txt'), 'mirrored-uncommitted-work\n');
  await writeFile(join(remote, 'tracked.txt'), 'modified-on-host\n');
  git(remote, 'rm', '-q', 'removed.txt');
  git(remote, 'add', '-A');
  const tree = git(remote, 'write-tree');
  const work = git(remote, 'commit-tree', tree, '-p', base, '-m', 'uncommitted work');
  git(remote, 'update-ref', 'refs/graphyard/work', work);
  const bundlePath = join(dir, 'work.bundle');
  git(remote, 'bundle', 'create', bundlePath, 'refs/graphyard/work', `^${base}`);
  const bundle = (await readFile(bundlePath)).toString('base64');

  // Minimal stand-in ssh & docker so runRemoteSession runs its real mirror() on `worktree` without nested bwrap.
  const frame = `\u001emainworks-work ${JSON.stringify({ head: base, work, bundle })}\n\u001emainworks-login {}\n`;
  const framePath = join(dir, 'frames.txt');
  await writeFile(framePath, frame);
  await writeFile(join(bin, 'docker'), `#!/bin/sh
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  echo "sha256:${'5e55'.repeat(16)}"
  exit 0
fi
exit 0
`);
  await chmod(join(bin, 'docker'), 0o755);
  await writeFile(join(bin, 'ssh'), `#!/bin/sh
if [ "$1" = "-G" ]; then
  echo "hostname 127.0.0.1"
  echo "user gy-compute"
  exit 0
fi
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
for last; do :; done
case "$last" in
  prepare-run\\ *) echo "run trial-pinned1" ;;
  run-session\\ *)
    IFS= read -r _req
    IFS= read -r _handover
    cat ${JSON.stringify(framePath)} >&2
    ;;
  clean\\ *) ;;
esac
exit 0
`);
  await chmod(join(bin, 'ssh'), 0o755);

  const observedDuringMirror: string[] = [];
  const wrappedRun: ChildRun = async (command, args, options) => {
    const result = await defaultChildRun(command, args, options);
    if (command === 'git' && args.includes('read-tree')) {
      // Exact check `mirrored()` in tests/remote-session-login.test.ts runs the moment `work.txt` appears on disk.
      observedDuringMirror.push(git(worktree, 'status', '--porcelain', '--', 'work.txt'));
    }
    return result;
  };

  const output: string[] = [];
  const sink = { write: (text: string) => { output.push(String(text)); return true; } } as unknown as NodeJS.WritableStream;
  await withEnv({ PATH: `${bin}:${process.env.PATH}` }, async () => {
    const code = await runRemoteSession({
      target: 'gy-compute@pinnedhost',
      worktree,
      homes: [account],
      cli,
      argv: ['codex'],
      env: {},
      image: 'graphyard-trial:pinned',
      run: wrappedRun,
      output: sink,
      errors: sink,
    });
    assert.equal(code, 0, output.join(''));
  });

  assert.deepEqual(
    observedDuringMirror,
    ['?? work.txt'],
    'the moment read-tree writes work.txt to the worktree, git status must report it untracked (?? work.txt), never staged (A  work.txt)',
  );
  assert.equal((await readFile(join(worktree, 'work.txt'), 'utf8')).trim(), 'mirrored-uncommitted-work');
  assert.equal((await readFile(join(worktree, 'tracked.txt'), 'utf8')).trim(), 'modified-on-host');
  assert.equal(
    execFileSync('git', ['-C', worktree, 'status', '--porcelain'], { encoding: 'utf8' }).trimEnd(),
    [' D removed.txt', ' M tracked.txt', '?? work.txt'].join('\n'),
  );
});

test('unit:remote-session-login-pinned — MAINWORKS_SESSION_SYNC_SECONDS controls live work mirroring interval', async () => {
  const dir = await temporaryDirectory('remote-session-sync-interval');
  const origin = join(dir, 'origin');
  const worktree = join(dir, 'worktree');
  const remote = join(dir, 'remote');
  const account = join(dir, 'account');
  const bin = join(dir, 'bin');
  const cli = join(dir, 'cli', 'graphyard.mjs');
  const sessionDir = join(dir, 'session');
  await mkdir(account, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(join(account, 'auth.json'), JSON.stringify({ token: 'sync-token' }), { mode: 0o600 });
  await writeFile(cli, 'console.log("ok");\n');
  const runtime = `#!/bin/sh
set -e
printf 'live-work\\n' > work.txt
: > .waiting
while [ ! -e .go ]; do sleep 0.02; done
`;
  await gitRepo({ root: origin, files: { 'bin/codex': runtime, '.gitignore': '.waiting\n.go\n' } });
  git(origin, 'update-index', '--chmod=+x', 'bin/codex');
  git(origin, 'commit', '-qm', 'executable');
  const head = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'worktree', 'add', '-q', '-b', 'graphyard/gy-sync-1', worktree, head);
  git(dir, 'clone', '-q', origin, remote);

  await writeFile(join(bin, 'docker'), `#!/bin/sh
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then echo "sha256:${'5e55'.repeat(16)}"; fi
exit 0
`);
  await chmod(join(bin, 'docker'), 0o755);
  // Stand-in ssh runs the real sessionBoot in `remote` (without nested bwrap), forwarding handover on stdin.
  await writeFile(join(bin, 'ssh'), `#!/usr/bin/python3
import json, os, subprocess, sys
args = sys.argv[1:]
if args[:1] == ['-G']:
    print('hostname 127.0.0.1\\nuser gy-compute')
    sys.exit(0)
if any(a in ('-fNM', '-O') for a in args):
    sys.exit(0)
last = args[-1]
if last.startswith('prepare-run '):
    print('run trial-sync1')
elif last.startswith('run-session '):
    req = json.loads(sys.stdin.buffer.readline())
    handover = sys.stdin.buffer.readline()
    argv = [w.replace('/tmp/mainworks-session', ${JSON.stringify(sessionDir)}) for w in req['argv']]
    env = {**os.environ, **req['env'], 'HOME': ${JSON.stringify(join(dir, 'home'))}, 'PATH': ${JSON.stringify(`${remote}/bin:${process.env.PATH}`)}}
    proc = subprocess.Popen(argv, cwd=${JSON.stringify(remote)}, env=env, stdin=subprocess.PIPE)
    proc.stdin.write(handover)
    proc.stdin.flush()
    code = proc.wait()
    sys.exit(code)
`);
  await chmod(join(bin, 'ssh'), 0o755);

  const output: string[] = [];
  const sink = { write: (text: string) => { output.push(String(text)); return true; } } as unknown as NodeJS.WritableStream;
  let elapsedMs = 0;
  await withEnv({ PATH: `${bin}:${process.env.PATH}`, MAINWORKS_SESSION_SYNC_SECONDS: '0.1' }, async () => {
    const session = runRemoteSession({
      target: 'gy-compute@synchost',
      worktree,
      hostsFile: join(dir, 'hosts.json'),
      homes: [account],
      cli,
      argv: [join(worktree, 'bin', 'codex')],
      env: { PATH: `${remote}/bin:${process.env.PATH}` },
      image: 'graphyard-trial:sync',
      output: sink,
      errors: sink,
    });
    await until(() => existsSync(join(remote, '.waiting')), 'runtime starts', 10_000, 25);
    const started = performance.now();
    await until(() => existsSync(join(worktree, 'work.txt')) && readFileSync(join(worktree, 'work.txt'), 'utf8') === 'live-work\n', 'work.txt mirrored', 10_000, 25);
    elapsedMs = performance.now() - started;
    await writeFile(join(remote, '.go'), '');
    assert.equal(await session, 0, output.join(''));
  });
  assert.ok(elapsedMs < 2000, `expected live work mirror under 2000 ms with MAINWORKS_SESSION_SYNC_SECONDS=0.1, took ${Math.round(elapsedMs)} ms`);
});
