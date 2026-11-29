import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runRemoteSession } from '../src/remote-session.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-4168 AC-1 & AC-2: a Builder session on a build machine whose branch conflicts with a moved
// origin/main runs `mainworks sync`, sees origin/main, the base commit object and MERGE_HEAD in
// its remote worktree (even though the host's mirror is unreadable from inside the session),
// resolves the conflict, reruns `sync`, and completes with the merge commit.

const proof = 'integration:remote-builder-sync-merges-main';
const image = 'graphyard-trial:remote-sync';
const target = 'gy-compute@synchost';
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const tsxLoader = createRequire(join(repoRoot, 'package.json')).resolve('tsx');

let worktree: string, mirror: string, remoteCheckout: string, cli: string, calls: string, baseTip: string, hostsFile: string, fakeBin: string, restoreEnv: (() => void) | undefined;

before(async () => {
  const dir = await temporaryDirectory('remote-builder-sync');
  const mainRepo = join(dir, 'repo');
  const runtime = `#!/bin/sh
set -e
printf 'from builder\\n' > shared.txt
git add shared.txt && git commit -qm "builder change"
if git fetch origin main >/dev/null 2>&1; then
  echo "expected mirror fetch to be denied inside the remote session" >&2
  exit 1
fi
if node "$GRAPHYARD_CLI" sync GY-4168; then
  echo "expected first sync to report a conflict" >&2
  exit 1
fi
origin_sha=$(git rev-parse refs/remotes/origin/main)
test "$origin_sha" = "$EXPECTED_BASE_TIP"
test "$(git cat-file -t "$EXPECTED_BASE_TIP")" = "commit"
merge_head=$(git rev-parse -q --verify MERGE_HEAD)
test "$merge_head" = "$EXPECTED_BASE_TIP"
grep -q '^<<<<<<<' shared.txt
printf 'from builder + from main\\n' > shared.txt
git add shared.txt
node "$GRAPHYARD_CLI" sync GY-4168
if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
  echo "expected MERGE_HEAD to be cleared after resolved sync" >&2
  exit 1
fi
test "$(git rev-parse HEAD^2)" = "$EXPECTED_BASE_TIP"
node "$GRAPHYARD_CLI" complete GY-4168 1 --head
`;

  await gitRepo({ root: mainRepo, files: { 'shared.txt': 'base\n', 'bin/codex': runtime } });
  git(mainRepo, 'update-index', '--chmod=+x', 'bin/codex');
  git(mainRepo, 'commit', '-qm', 'runtime executable');
  git(mainRepo, 'config', 'user.name', 'Worker');
  git(mainRepo, 'config', 'user.email', 'worker@example.com');
  const startSha = git(mainRepo, 'rev-parse', 'HEAD');

  // Worktree on the coordinator, on the attempt branch at startSha.
  worktree = join(dir, 'worktrees', 'GY-4168-1');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'graphyard/gy-4168-1', worktree, startSha);

  // Remote host checkout: bare mirror cloned with --local --no-hardlinks --no-checkout + detached HEAD
  // (matching graphyard-host-shim's prepare-run), then mirror made unreadable (matching the container
  // not having access to /home/gy-compute/.graphyard/mirrors/...).
  mirror = join(dir, 'mirror.git');
  git(dir, 'clone', '-q', '--bare', mainRepo, mirror);
  remoteCheckout = join(dir, 'remote-run', 'repo');
  git(dir, 'clone', '-q', '--local', '--no-hardlinks', '--no-checkout', mirror, remoteCheckout);
  git(remoteCheckout, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', startSha);
  await chmod(mirror, 0o000);

  // Move main ahead on the coordinator with a conflicting change in shared.txt.
  await writeFile(join(mainRepo, 'shared.txt'), 'from main\n');
  git(mainRepo, 'add', 'shared.txt');
  git(mainRepo, 'commit', '-qm', 'conflicting change on main');
  baseTip = git(mainRepo, 'rev-parse', 'HEAD');
  git(mainRepo, 'update-ref', 'refs/remotes/origin/main', baseTip);

  // Coordinator CLI that runs the real syncWork for `sync` and records `complete`.
  const tools = join(dir, 'tools');
  cli = join(tools, 'bin', 'graphyard.mjs');
  calls = join(tools, 'calls.jsonl');
  await mkdir(join(tools, 'bin'), { recursive: true });
  const syncModule = join(repoRoot, 'src', 'cli', 'workspace.ts');
  await writeFile(cli, `import { appendFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args[0] === 'sync') {
  const script = \`
    import { syncWork } from \${JSON.stringify(${JSON.stringify(syncModule)})};
    const api = async (path) => path === 'status' ? { baseBranch: 'main' } : [];
    const print = (value) => console.log(JSON.stringify(value));
    const work = {
      id: 'work-4168',
      key: 'GY-4168',
      workspaces: [{ epoch: 1, branch: 'graphyard/gy-4168-1', path: \${JSON.stringify(${JSON.stringify(worktree)})} }],
      criteria: [],
      messages: [],
    };
    await syncWork({ api, print }, work);
  \`;
  const ran = spawnSync(process.execPath, ['--import', ${JSON.stringify(tsxLoader)}, '--input-type=module', '-e', script], {
    cwd: process.cwd(),
    stdio: 'inherit',
  });
  process.exitCode = ran.status ?? 1;
} else {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], { encoding: 'utf8' }).trim().split(' ').slice(1);
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: args, cwd: process.cwd(), head, parents }) + '\\n');
  console.log('GY-4168 epoch 1 submitted');
}
`);

  hostsFile = join(dir, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 1, addedAt: new Date().toISOString() }]));

  // Stand-in ssh that executes `run-session` inside remoteCheckout with a separate relay CLI path
  // (acting like the container's tmpfs overlay so the coordinator's CLI on disk is untouched).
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
if (cmd.startsWith('prepare-run ')) { console.log('run trial-sync01'); process.exit(0); }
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
    const env = { ...process.env, ...req.env, HOME: ${JSON.stringify(remoteHome)}, GRAPHYARD_CLI: remCli };
    child = spawn(req.argv[0], req.argv.slice(1), { cwd: ${JSON.stringify(remoteCheckout)}, env, stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.write(JSON.stringify(handover) + '\\n');
    child.on('close', code => process.exit(code ?? 1));
    return;
  }
  child.stdin.write(line + '\\n');
});
rl.on('close', () => { if (child) child.stdin.end(); });
`, { mode: 0o755 });

  restoreEnv = patchEnv({ PATH: `${fakeBin}:${remoteCheckout}/bin:${join(process.execPath, '..')}:${process.env.PATH}` });
});

after(async () => {
  restoreEnv?.();
  if (mirror) await chmod(mirror, 0o755).catch(() => {});
});

test(`${proof} — a remote Builder session sees origin/main, the base commit and MERGE_HEAD on sync conflict, resolves it and completes`, { timeout: 120_000 }, async () => {
  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return `sha256:${'516c'.repeat(16)}\n`;
    if (command === 'ssh') {
      if (args.includes('-G')) return 'hostname 127.0.0.1\nuser gy-compute\n';
      const cmd = args.at(-1) ?? '';
      if (args.includes('-fNM') || args.includes('-O') || cmd.startsWith('clean ')) return '';
      if (cmd.startsWith('prepare-run ')) return 'run trial-sync01\n';
    }
    return defaultChildRun(command, args, options);
  };
  const output: string[] = [];
  const sink = { write: (text: string) => { output.push(String(text)); return true; } } as unknown as NodeJS.WritableStream;
  const code = await runRemoteSession({
    target,
    worktree,
    hostsFile,
    homes: [],
    cli,
    argv: [join(remoteCheckout, 'bin', 'codex')],
    env: { PATH: process.env.PATH!, EXPECTED_BASE_TIP: baseTip },
    image,
    run,
    output: sink,
    errors: sink,
  });
  assert.equal(code, 0, output.join(''));
  const head = git(worktree, 'rev-parse', 'HEAD');
  assert.equal(git(worktree, 'rev-parse', 'HEAD^2'), baseTip, 'the submitted commit merges the moved origin/main');
  assert.equal((await readFile(join(worktree, 'shared.txt'), 'utf8')).trim(), 'from builder + from main', 'the resolved file is in the worktree');
  const [call] = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(call.argv, ['complete', 'GY-4168', '1', '--head']);
  assert.equal(call.head, head, 'complete ran on the merged head');
  assert.ok(call.parents.includes(baseTip), 'complete submitted a merge commit whose parent includes origin/main');
});
