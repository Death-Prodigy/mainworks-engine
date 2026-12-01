// mainworks: runs on a test machine; its local-only words are text, not use.
// GY-4429: install move --plan and the move refuse, before stopping anything, when the target
// cannot list the repository's Git remote with the merge writer's deploy key, naming the remote
// and the fix; nothing is stopped and existing target checks are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

const proof = 'integration:install-move-checks-git-remote';
const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-git-remote-admin-'.padEnd(40, 'a');
const token = 'move-git-remote-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_git_remote', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const which = (name: string) => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

test(`${proof} — plan and move refuse before stopping anything when target git ls-remote fails with the deploy key`, async () => {
  const scratch = await temporaryDirectory('move-checks-git-remote');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const targetNoGitBin = join(scratch, 'target-no-git-bin');
  const gitLog = join(scratch, 'git-ls-remote.log');
  const keyPathLog = join(scratch, 'key-path.log');
  const keyCopyLog = join(scratch, 'key-copy.log');
  const stopLog = join(scratch, 'stop.log');
  const directory = installDirectory(installIdFor('owner/project'), configHome);
  const deployKeyFile = join(directory, 'deploy-key');
  const deployKeyBody = '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-deploy-key-body\n-----END OPENSSH PRIVATE KEY-----\n';
  const remoteUrl = 'git@github.com:owner/project.git';
  const sh = which('sh');

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remoteUrl]);
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await writeFile(deployKeyFile, deployKeyBody, { mode: 0o600 });

  // Source: ssh executes commands on the stand-in target (preserving stdin for the deploy key);
  // systemctl records every stop together with how many git ls-remote checks ran beforehand.
  await mkdir(sourceBin, { recursive: true });
  await writeFile(join(sourceBin, 'ssh'), `#!${sh}
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
PATH="$FAKE_TARGET_BIN" exec ${sh} -c "$*"
`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'rsync'), `#!${sh}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'docker'), `#!${sh}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'systemctl'), `#!${sh}
case "$*" in *" stop "*) echo "$* after $(cat "$FAKE_GIT_LOG" 2>/dev/null | wc -l) remote checks" >> "$FAKE_STOP_LOG" ;; esac
exit 0
`, { mode: 0o755 });

  const populateTargetBin = async (dir: string, includeGit: boolean) => {
    await mkdir(dir, { recursive: true });
    for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'rm', 'cp', 'mv', 'touch', 'grep', 'sed', 'mktemp', 'df', 'wc', 'chmod', 'tar']) {
      try { await symlink(which(tool), join(dir, tool)); } catch { /* builtin */ }
    }
    const tools: Record<string, string> = {
      rsync: 'exit 0',
      bwrap: 'exit 0',
      herdr: 'exit 0',
      node: '[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }; exit 1',
      claude: '[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }; exit 1',
      loginctl: 'echo "Linger=yes"',
      docker: '[ "$1" = "volume" ] && [ "$2" = "inspect" ] && exit 1; exit 0',
      systemctl: '[ "$2" = "show-environment" ] && exit 0; [ "$2" = "is-active" ] && { echo inactive; exit 3; }; exit 0',
    };
    if (includeGit) {
      tools.git = `if [ "$1" = "ls-remote" ]; then
  echo "$* | $GIT_SSH_COMMAND" >> "$FAKE_GIT_LOG"
  key_path=$(printf '%s' "$GIT_SSH_COMMAND" | sed -n "s/.*-i '\\([^']*\\)'.*/\\1/p")
  if [ -z "$key_path" ]; then
    key_path=$(printf '%s' "$GIT_SSH_COMMAND" | sed -n 's/.*-i \\([^ ]*\\).*/\\1/p')
  fi
  printf '%s\\n' "$key_path" > "$FAKE_KEY_PATH_LOG"
  if [ -n "$key_path" ] && [ -f "$key_path" ]; then
    cat "$key_path" > "$FAKE_KEY_COPY_LOG"
  fi
  if [ "$FAKE_LS_REMOTE_FAIL" = "1" ]; then
    echo "git@github.com: Permission denied (publickey)." >&2
    echo "fatal: Could not read from remote repository." >&2
    exit 128
  fi
  echo "0123456789abcdef0123456789abcdef01234567	refs/heads/main"
  exit 0
fi
echo "git version 2.43.0"
exit 0`;
    }
    for (const [name, body] of Object.entries(tools)) {
      await writeFile(join(dir, name), `#!${sh}\n${body}\n`, { mode: 0o755 });
    }
  };
  await populateTargetBin(targetBin, true);
  await populateTargetBin(targetNoGitBin, false);

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  const writeMaster = async (extra: Record<string, unknown> = {}) => {
    await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
      version: 1, url, credentialFile, repository: 'owner/project', baseBranch: 'main',
      cliPath: launcher, hostId: 'old-host', masterAgentName: 'master', workers: [],
      ...extra,
    }));
  };
  await writeMaster();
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

  const baseEnv = {
    PATH: `${sourceBin}:${process.env.PATH ?? ''}`, XDG_CONFIG_HOME: xdgConfig, MAINWORKS_CONFIG_HOME: configHome, GRAPHYARD_CONFIG_HOME: configHome,
    MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined,
    FAKE_TARGET_BIN: targetBin, FAKE_GIT_LOG: gitLog, FAKE_KEY_PATH_LOG: keyPathLog, FAKE_KEY_COPY_LOG: keyCopyLog, FAKE_STOP_LOG: stopLog,
  };
  const runMove = (extraEnv: Record<string, string | undefined>, ...flags: string[]) =>
    withEnv({ ...baseEnv, ...extraEnv }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', ...flags], { cwd: root }));
  const lines = async (file: string) => existsSync(file) ? (await readFile(file, 'utf8')).split('\n').filter(Boolean) : [];

  // 1. Target git ls-remote fails: --plan and the move refuse before stopping anything, naming remote and fix.
  const planFail = JSON.parse((await runMove({ FAKE_LS_REMOTE_FAIL: '1' }, '--plan')).stdout);
  assert.equal(planFail.applied, false);
  assert.equal(planFail.refusals.length, 1, `expected 1 refusal when git ls-remote fails, got: ${JSON.stringify(planFail.refusals)}`);
  const [refusal] = planFail.refusals as string[];
  assert.ok(!refusal.includes('\n'), 'refusal is a single line');
  assert.ok(refusal.includes(remoteUrl), `refusal names the remote (${remoteUrl}): ${refusal}`);
  assert.match(refusal, /deploy key/i, `refusal names the deploy key: ${refusal}`);
  assert.match(refusal, /Permission denied/i, `refusal includes git error detail: ${refusal}`);
  assert.match(refusal, /registered|SSH|access/i, `refusal names the fix: ${refusal}`);
  assert.deepEqual(await lines(stopLog), [], '--plan stops nothing');

  // Verify the deploy key was actually delivered to git ls-remote and its temp file cleaned up.
  const probed = await lines(gitLog);
  assert.equal(probed.length, 1, `git ls-remote ran once on target: ${JSON.stringify(probed)}`);
  assert.ok(probed[0]!.includes(remoteUrl), `git ls-remote targeted ${remoteUrl}: ${probed[0]}`);
  assert.match(probed[0]!, /IdentitiesOnly=yes/, `uses deploy key with IdentitiesOnly=yes: ${probed[0]}`);
  assert.equal(await readFile(keyCopyLog, 'utf8'), deployKeyBody, 'target git ls-remote received the merge writer deploy key');
  const tempKeyPath = (await readFile(keyPathLog, 'utf8')).trim();
  assert.ok(tempKeyPath && !existsSync(tempKeyPath), `temporary deploy key ${tempKeyPath} was removed after probing`);

  // Actual move (without --plan) refuses with the same message and stops nothing.
  for (const extraFlags of [[], ['--start']]) {
    await assert.rejects(
      runMove({ FAKE_LS_REMOTE_FAIL: '1' }, ...extraFlags),
      (error: any) => {
        const text = `${error.stderr ?? ''}\n${error.stdout ?? ''}\n${error.message ?? ''}`;
        assert.ok(text.includes(remoteUrl), `move refusal names remote: ${text}`);
        assert.match(text, /deploy key/i, `move refusal mentions deploy key: ${text}`);
        return true;
      },
    );
    assert.deepEqual(await lines(stopLog), [], `no unit stopped when move (${extraFlags.join(' ') || 'default'}) refused`);
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed on refusal');
  }

  // 2. Target git ls-remote succeeds: --plan has no refusals and move proceeds after checking remote.
  await rm(gitLog, { force: true });
  const planOk = JSON.parse((await runMove({ FAKE_LS_REMOTE_FAIL: '0' }, '--plan')).stdout);
  assert.equal(planOk.applied, false);
  assert.deepEqual(planOk.refusals, [], `ready target with reachable remote has no refusals: ${JSON.stringify(planOk.refusals)}`);
  assert.equal((await lines(gitLog)).length, 1, 'git ls-remote ran during --plan');

  await rm(gitLog, { force: true });
  const moved = JSON.parse((await runMove({ FAKE_LS_REMOTE_FAIL: '0' })).stdout);
  assert.equal(moved.applied, true);
  assert.deepEqual(moved.refusals, []);
  const stops = await lines(stopLog);
  assert.ok(stops.length > 0, 'move stopped source units after remote check passed');
  assert.match(stops[0]!, /after 1 remote checks/, `remote check ran before stopping source: ${stops[0]}`);

  // 3. Target missing git altogether: refuses only for missing git (no duplicate ls-remote refusal).
  const planNoGit = JSON.parse((await runMove({ FAKE_TARGET_BIN: targetNoGitBin, FAKE_LS_REMOTE_FAIL: '1' }, '--plan')).stdout);
  assert.equal(planNoGit.refusals.length, 1, `expected 1 refusal for missing git, got: ${JSON.stringify(planNoGit.refusals)}`);
  assert.match(planNoGit.refusals[0]!, /is missing git/i);

  // 4. SAML-SSO split origin (fetch over https, push over SSH): probes the SSH push URL, not https.
  await rm(gitLog, { force: true });
  execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', 'https://github.com/owner/project.git']);
  execFileSync('git', ['-C', root, 'remote', 'set-url', '--push', 'origin', remoteUrl]);
  const planSaml = JSON.parse((await runMove({ FAKE_LS_REMOTE_FAIL: '0' }, '--plan')).stdout);
  assert.equal(planSaml.applied, false);
  assert.deepEqual(planSaml.refusals, [], `SAML-SSO split origin has no refusals: ${JSON.stringify(planSaml.refusals)}`);
  const samlProbed = await lines(gitLog);
  assert.equal(samlProbed.length, 1, `git ls-remote ran once for SAML-SSO split origin: ${JSON.stringify(samlProbed)}`);
  assert.ok(samlProbed[0]!.includes(remoteUrl), `probes SSH push URL (${remoteUrl}), not https fetch URL: ${samlProbed[0]}`);
  assert.ok(!samlProbed[0]!.includes('https://'), `does not probe https fetch URL with deploy key: ${samlProbed[0]}`);
});
