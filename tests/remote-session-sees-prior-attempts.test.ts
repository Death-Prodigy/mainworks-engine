import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runRemoteSession } from '../src/remote-session.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-4593 AC-1 & AC-2: a Builder session started on a build machine for epoch N of an item can read
// every earlier attempt branch of that item (graphyard/<key>-M for M < N) and its commits; nothing
// else is copied (no other item's branches, no higher-epoch branches, no unrelated branches).

const proof = 'integration:remote-session-sees-prior-attempts';
const image = 'graphyard-trial:remote-prior-attempts';
const target = 'gy-compute@priorhost';

let dir: string, mainRepo: string, mirror: string, cli: string, hostsFile: string, fakeBin: string;
let baseTip: string, epoch1Head: string, epoch2Head: string, otherItemHead: string, higherEpochHead: string, unrelatedHead: string;
let restoreEnv: (() => void) | undefined;

const makeRun = (runId: string): ChildRun => async (command, args, options) => {
  if (command === 'docker') return `sha256:${'516c'.repeat(16)}\n`;
  if (command === 'ssh') {
    if (args.includes('-G')) return 'hostname 127.0.0.1\nuser gy-compute\n';
    const cmd = args.at(-1) ?? '';
    if (args.includes('-fNM') || args.includes('-O') || cmd.startsWith('clean ')) return '';
    if (cmd.startsWith('prepare-run ')) return `run ${runId}\n`;
  }
  return defaultChildRun(command, args, options);
};

async function createStubCheckout(name: string, startSha: string): Promise<string> {
  await chmod(mirror, 0o755);
  const checkout = join(dir, `remote-${name}`, 'repo');
  git(dir, 'clone', '-q', '--local', '--no-hardlinks', '--no-checkout', mirror, checkout);
  git(checkout, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', startSha);
  await chmod(mirror, 0o000);
  return checkout;
}

before(async () => {
  dir = await temporaryDirectory('remote-session-prior-attempts');
  mainRepo = join(dir, 'repo');

  await gitRepo({ root: mainRepo, files: { 'README.md': 'base\n' } });
  git(mainRepo, 'config', 'user.name', 'Worker');
  git(mainRepo, 'config', 'user.email', 'worker@example.com');
  baseTip = git(mainRepo, 'rev-parse', 'HEAD');

  // Mirror on the stub build machine only holds baseTip (as after a prior trial or base sync).
  mirror = join(dir, 'mirror.git');
  git(dir, 'clone', '-q', '--bare', mainRepo, mirror);

  // Earlier attempt 1 of GY-4593 with its own commit.
  git(mainRepo, 'checkout', '-qb', 'graphyard/gy-4593-1', baseTip);
  await writeFile(join(mainRepo, 'epoch1.txt'), 'work from epoch 1\n');
  git(mainRepo, 'add', 'epoch1.txt');
  git(mainRepo, 'commit', '-qm', 'epoch 1 commit');
  epoch1Head = git(mainRepo, 'rev-parse', 'HEAD');

  // Another item's branch — must NOT be copied.
  git(mainRepo, 'checkout', '-qb', 'graphyard/gy-9999-1', baseTip);
  await writeFile(join(mainRepo, 'other.txt'), 'other item work\n');
  git(mainRepo, 'add', 'other.txt');
  git(mainRepo, 'commit', '-qm', 'other item commit');
  otherItemHead = git(mainRepo, 'rev-parse', 'HEAD');

  // A higher-epoch branch of the same item — must NOT be copied for epoch 2.
  git(mainRepo, 'checkout', '-qb', 'graphyard/gy-4593-3', baseTip);
  await writeFile(join(mainRepo, 'epoch3.txt'), 'future epoch 3 work\n');
  git(mainRepo, 'add', 'epoch3.txt');
  git(mainRepo, 'commit', '-qm', 'epoch 3 commit');
  higherEpochHead = git(mainRepo, 'rev-parse', 'HEAD');

  // An unrelated non-graphyard branch — must NOT be copied.
  git(mainRepo, 'checkout', '-qb', 'feature/unrelated', baseTip);
  await writeFile(join(mainRepo, 'unrelated.txt'), 'unrelated work\n');
  git(mainRepo, 'add', 'unrelated.txt');
  git(mainRepo, 'commit', '-qm', 'unrelated commit');
  unrelatedHead = git(mainRepo, 'rev-parse', 'HEAD');

  // Return mainRepo to main.
  git(mainRepo, 'checkout', '-q', 'main');

  // Epoch-2 branch (used for epoch-3 test) with its own commit.
  git(mainRepo, 'checkout', '-qb', 'graphyard/gy-4593-2', baseTip);
  await writeFile(join(mainRepo, 'epoch2.txt'), 'work from epoch 2\n');
  git(mainRepo, 'add', 'epoch2.txt');
  git(mainRepo, 'commit', '-qm', 'epoch 2 commit');
  epoch2Head = git(mainRepo, 'rev-parse', 'HEAD');
  git(mainRepo, 'checkout', '-q', 'main');

  const tools = join(dir, 'tools');
  cli = join(tools, 'bin', 'graphyard.mjs');
  await mkdir(join(tools, 'bin'), { recursive: true });
  await writeFile(cli, 'console.log("ok");\n');

  hostsFile = join(dir, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 1, addedAt: new Date().toISOString() }]));

  const remoteCli = join(dir, 'remote-cli', 'graphyard.mjs');
  const remoteHome = join(dir, 'remote-home');
  fakeBin = join(dir, 'bin');
  await mkdir(fakeBin, { recursive: true });
  await writeFile(join(fakeBin, 'ssh'), `#!${process.execPath}
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const cmd = args.at(-1) ?? '';
if (args.includes('-fNM') || args.includes('-O') || cmd.startsWith('clean ')) process.exit(0);
if (cmd.startsWith('prepare-run ')) { console.log('run trial-prior01'); process.exit(0); }
if (!cmd.startsWith('run-session ')) process.exit(1);

const lines = [];
const rl = createInterface({ input: process.stdin });
let child = null;
rl.on('line', line => {
  if (!child) {
    lines.push(line);
    if (lines.length < 2) return;
    const req = JSON.parse(lines[0]);
    const handover = JSON.parse(lines[1]);
    const coordCli = ${JSON.stringify(cli)};
    const remCli = ${JSON.stringify(remoteCli)};
    if (handover.files && coordCli in handover.files) {
      handover.files[remCli] = handover.files[coordCli];
      delete handover.files[coordCli];
    }
    const checkout = process.env.STUB_REMOTE_CHECKOUT;
    const sessionDir = ${JSON.stringify(join(dir, 'session'))};
    const argv = req.argv.map(word => word.replace('/tmp/mainworks-session', sessionDir));
    const env = { ...process.env, ...req.env, HOME: ${JSON.stringify(remoteHome)}, GRAPHYARD_CLI: remCli };
    child = spawn(argv[0], argv.slice(1), { cwd: checkout, env, stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.write(JSON.stringify(handover) + '\\n');
    child.on('close', code => process.exit(code ?? 1));
    return;
  }
  child.stdin.write(line + '\\n');
});
rl.on('close', () => { if (child) child.stdin.end(); });
`, { mode: 0o755 });

  restoreEnv = patchEnv({ PATH: `${fakeBin}:${join(process.execPath, '..')}:${process.env.PATH}` });
});

after(async () => {
  restoreEnv?.();
  if (mirror) await chmod(mirror, 0o755).catch(() => {});
});

test(`${proof} — epoch-2 session on a build machine reads epoch-1 branch and commits, cherry-picks it, and receives nothing else`, { timeout: 120_000 }, async () => {
  const worktree = join(dir, 'worktrees', 'GY-4581-2');
  git(mainRepo, 'checkout', '-qb', 'graphyard/gy-4581-1', baseTip);
  await writeFile(join(mainRepo, 'gy4581-e1.txt'), 'gy-4581 epoch 1 work\n');
  git(mainRepo, 'add', 'gy4581-e1.txt');
  git(mainRepo, 'commit', '-qm', 'gy-4581 epoch 1 commit');
  const gy4581Epoch1 = git(mainRepo, 'rev-parse', 'HEAD');
  git(mainRepo, 'checkout', '-qb', 'graphyard/gy-4581-3', baseTip);
  await writeFile(join(mainRepo, 'gy4581-e3.txt'), 'gy-4581 future epoch 3\n');
  git(mainRepo, 'add', 'gy4581-e3.txt');
  git(mainRepo, 'commit', '-qm', 'gy-4581 epoch 3 commit');
  const gy4581Epoch3 = git(mainRepo, 'rev-parse', 'HEAD');
  git(mainRepo, 'checkout', '-q', 'main');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'graphyard/gy-4581-2', worktree, baseTip);

  const remoteCheckout = await createStubCheckout('epoch2', baseTip);
  const runtimeScript = join(fakeBin, 'run-epoch2.sh');
  await writeFile(runtimeScript, `#!/bin/sh
set -e
echo "checking epoch-2 prior attempts"
# Prior attempt commit and branch must be readable.
git cat-file -e "$EPOCH1_HEAD"
test "$(git cat-file -t "$EPOCH1_HEAD")" = "commit"
test "$(git rev-parse graphyard/gy-4581-1)" = "$EPOCH1_HEAD"
test "$(git show graphyard/gy-4581-1:gy4581-e1.txt)" = "gy-4581 epoch 1 work"

# Nothing else may be copied: other items, higher epochs, unrelated branches.
if git cat-file -e "$OTHER_ITEM_HEAD" 2>/dev/null; then echo "other item commit leaked" >&2; exit 1; fi
if git rev-parse --verify graphyard/gy-9999-1 >/dev/null 2>&1; then echo "other item branch leaked" >&2; exit 1; fi
if git cat-file -e "$HIGHER_EPOCH_HEAD" 2>/dev/null; then echo "higher epoch commit leaked" >&2; exit 1; fi
if git rev-parse --verify graphyard/gy-4581-3 >/dev/null 2>&1; then echo "higher epoch branch leaked" >&2; exit 1; fi
if git cat-file -e "$UNRELATED_HEAD" 2>/dev/null; then echo "unrelated commit leaked" >&2; exit 1; fi
if git rev-parse --verify feature/unrelated >/dev/null 2>&1; then echo "unrelated branch leaked" >&2; exit 1; fi

# Cherry-picking the earlier attempt works and mirrors back to the coordinator worktree.
git cherry-pick graphyard/gy-4581-1
`, { mode: 0o755 });

  const restoreCheckout = patchEnv({ STUB_REMOTE_CHECKOUT: remoteCheckout });
  const output: string[] = [];
  const sink = { write: (text: string) => { output.push(String(text)); return true; } } as unknown as NodeJS.WritableStream;
  try {
    const code = await runRemoteSession({
      target,
      worktree,
      hostsFile,
      noLocal: true,
      homes: [],
      cli,
      argv: [runtimeScript],
      env: {
        PATH: process.env.PATH!,
        EPOCH1_HEAD: gy4581Epoch1,
        OTHER_ITEM_HEAD: otherItemHead,
        HIGHER_EPOCH_HEAD: gy4581Epoch3,
        UNRELATED_HEAD: unrelatedHead,
      },
      image,
      run: makeRun('trial-prior02'),
      output: sink,
      errors: sink,
    });
    assert.equal(code, 0, output.join(''));
    assert.equal((await readFile(join(worktree, 'gy4581-e1.txt'), 'utf8')).trim(), 'gy-4581 epoch 1 work', 'cherry-picked file mirrored back to coordinator worktree');
    assert.equal(git(worktree, 'log', '-1', '--format=%s'), 'gy-4581 epoch 1 commit');
  } finally {
    restoreCheckout();
  }
});

test(`${proof} — epoch-4 session reads every earlier attempt branch (epochs 1..3) and handles branches with no unique commits`, { timeout: 120_000 }, async () => {
  const worktree3 = join(dir, 'worktrees', 'GY-4593-4');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'graphyard/gy-4593-4', worktree3, baseTip);

  const remoteCheckout = await createStubCheckout('epoch4', baseTip);
  const runtimeScript = join(fakeBin, 'run-epoch4.sh');
  await writeFile(runtimeScript, `#!/bin/sh
set -e
echo "checking epoch-4 prior attempts"
git cat-file -e "$EPOCH1_HEAD"
git cat-file -e "$EPOCH2_HEAD"
git cat-file -e "$EPOCH3_HEAD"
test "$(git rev-parse graphyard/gy-4593-1)" = "$EPOCH1_HEAD"
test "$(git rev-parse graphyard/gy-4593-2)" = "$EPOCH2_HEAD"
test "$(git rev-parse graphyard/gy-4593-3)" = "$EPOCH3_HEAD"
if git cat-file -e "$OTHER_ITEM_HEAD" 2>/dev/null; then echo "other item leaked" >&2; exit 1; fi
`, { mode: 0o755 });

  const restoreCheckout = patchEnv({ STUB_REMOTE_CHECKOUT: remoteCheckout });
  const output: string[] = [];
  const sink = { write: (text: string) => { output.push(String(text)); return true; } } as unknown as NodeJS.WritableStream;
  try {
    const code = await runRemoteSession({
      target,
      worktree: worktree3,
      hostsFile,
      noLocal: true,
      homes: [],
      cli,
      argv: [runtimeScript],
      env: {
        PATH: process.env.PATH!,
        EPOCH1_HEAD: epoch1Head,
        EPOCH2_HEAD: epoch2Head,
        EPOCH3_HEAD: higherEpochHead,
        OTHER_ITEM_HEAD: otherItemHead,
      },
      image,
      run: makeRun('trial-prior04'),
      output: sink,
      errors: sink,
    });
    assert.equal(code, 0, output.join(''));
  } finally {
    restoreCheckout();
  }

  // Empty-bundle case: epoch 1 stayed at baseTip (no new commits), epoch 2 starts at baseTip.
  git(mainRepo, 'branch', 'graphyard/gy-4588-1', baseTip);
  const worktreeEmpty = join(dir, 'worktrees', 'GY-4588-2');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'graphyard/gy-4588-2', worktreeEmpty, baseTip);
  const remoteEmpty = await createStubCheckout('empty', baseTip);
  const emptyScript = join(fakeBin, 'run-empty.sh');
  await writeFile(emptyScript, `#!/bin/sh
set -e
test "$(git rev-parse graphyard/gy-4588-1)" = "$BASE_TIP"
`, { mode: 0o755 });

  const restoreEmpty = patchEnv({ STUB_REMOTE_CHECKOUT: remoteEmpty });
  const emptyOut: string[] = [];
  const emptySink = { write: (text: string) => { emptyOut.push(String(text)); return true; } } as unknown as NodeJS.WritableStream;
  try {
    const code = await runRemoteSession({
      target,
      worktree: worktreeEmpty,
      hostsFile,
      noLocal: true,
      homes: [],
      cli,
      argv: [emptyScript],
      env: { PATH: process.env.PATH!, BASE_TIP: baseTip },
      image,
      run: makeRun('trial-prior05'),
      output: emptySink,
      errors: emptySink,
    });
    assert.equal(code, 0, emptyOut.join(''));
  } finally {
    restoreEmpty();
  }
});
