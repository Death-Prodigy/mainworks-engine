// mainworks: runs on a test machine; its local-only words are text, not use.
// GY-4427: install move checks, from the target and before stopping anything, that the target reaches
// each build machine in hosts.json over SSH with the loop's key; an unreachable one is a warning line
// (never a refusal) in the plan and repeated in the move's summary; no build machines checks nothing.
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

const proof = 'integration:install-move-checks-build-machines';
const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-build-machines-admin-'.padEnd(40, 'a');
const token = 'move-build-machines-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_build_machines', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const which = (name: string) => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

test(`${proof} — plan and move warn once per build machine the target cannot reach over SSH, before stopping anything, and never refuse`, async () => {
  const scratch = await temporaryDirectory('move-checks-build-machines');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const machineDir = join(configHome, 'machine');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const buildLog = join(scratch, 'build-ssh.log');
  const stopLog = join(scratch, 'stop.log');
  const directory = installDirectory(installIdFor('owner/project'), configHome);
  const sh = which('sh');

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(machineDir, { recursive: true });
  const signingKey = join(machineDir, 'helper-signing-key');
  await writeFile(signingKey, 'fixture key\n', { mode: 0o600 });
  await writeFile(join(machineDir, 'hosts.json'), `${JSON.stringify([
    { target: 'gy-compute@build-a:2222', addedAt: '2026-11-01T00:00:00.000Z', login: 'vish@build-a' },
    { target: 'gy-compute@build-b:2222', addedAt: '2026-11-01T00:00:00.000Z', login: 'vish@build-b' },
  ], null, 2)}\n`);

  // Source: ssh runs each command on the stand-in target (PATH = target bin); rsync copies nothing;
  // systemctl records each stop together with how many build machines the target had been asked about by then.
  await mkdir(sourceBin, { recursive: true });
  await writeFile(join(sourceBin, 'ssh'), `#!${sh}
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
PATH="$FAKE_TARGET_BIN" exec ${sh} -c "$*"
`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'rsync'), `#!${sh}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'docker'), `#!${sh}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'systemctl'), `#!${sh}
case "$*" in *" stop "*) echo "$* after $(cat "$FAKE_BUILD_LOG" 2>/dev/null | wc -l) build checks" >> "$FAKE_STOP_LOG" ;; esac
exit 0
`, { mode: 0o755 });

  // Target: every prerequisite answers; its ssh reaches build-a (whose helper refuses the no-op command,
  // as the real shim does) and is refused by build-b, as OpenSSH words a key the machine does not authorize.
  await mkdir(targetBin, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'rm', 'cp', 'mv', 'touch', 'grep', 'sed', 'mktemp', 'df', 'wc', 'chmod', 'tar']) {
    try { await symlink(which(tool), join(targetBin, tool)); } catch { /* builtin */ }
  }
  for (const [name, body] of Object.entries({
    rsync: 'exit 0', git: 'echo "git version 2.43.0"', bwrap: 'exit 0', herdr: 'exit 0',
    node: '[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }; exit 1',
    claude: '[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }; exit 1',
    loginctl: 'echo "Linger=yes"',
    docker: '[ "$1" = "volume" ] && [ "$2" = "inspect" ] && exit 1; exit 0',
    systemctl: '[ "$2" = "show-environment" ] && exit 0; [ "$2" = "is-active" ] && { echo inactive; exit 3; }; exit 0',
    ssh: `echo "$*" >> "$FAKE_BUILD_LOG"
case "$*" in
  *gy-compute@build-a*) echo "graphyard-host-shim refuses: true" >&2; exit 1 ;;
  *gy-compute@build-b*) echo "gy-compute@build-b: Permission denied (publickey)." >&2; exit 255 ;;
esac
exit 255`,
  })) await writeFile(join(targetBin, name), `#!${sh}\n${body}\n`, { mode: 0o755 });

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1, url, credentialFile, repository: 'owner/project', baseBranch: 'main',
    cliPath: launcher, hostId: 'old-host', masterAgentName: 'master', workers: [],
  }));
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
      models: [{ name: 'default', id: null }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
      reason: 'fixture',
    },
  });

  const env = {
    PATH: `${sourceBin}:${process.env.PATH ?? ''}`, XDG_CONFIG_HOME: xdgConfig, MAINWORKS_CONFIG_HOME: configHome, GRAPHYARD_CONFIG_HOME: configHome,
    MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined,
    FAKE_TARGET_BIN: targetBin, FAKE_BUILD_LOG: buildLog, FAKE_STOP_LOG: stopLog,
  };
  const move = (...flags: string[]) => withEnv(env, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', ...flags], { cwd: root }))
    .then(({ stdout }) => JSON.parse(stdout));
  const lines = async (file: string) => existsSync(file) ? (await readFile(file, 'utf8')).split('\n').filter(Boolean) : [];
  const assertWarnsBuildB = (report: any, what: string) => {
    assert.deepEqual(report.refusals, [], `${what}: an unreachable build machine never refuses the move`);
    assert.equal(report.warnings?.length, 1, `${what}: one line for the one unreachable machine, got ${JSON.stringify(report.warnings)}`);
    const [line] = report.warnings as string[];
    assert.match(line, /gy-compute@build-b:2222/, `${what}: names the unreachable machine`);
    assert.doesNotMatch(line, /build-a/, `${what}: the reachable machine is not named`);
    assert.match(line, /mainworks host add vish@build-b/, `${what}: names the fix`);
    assert.ok(!line.includes('\n'), `${what}: one line`);
    assert.ok(String(report.next).includes(line), `${what}: the summary repeats the line, got ${report.next}`);
  };

  // 1. --plan: checks both machines from the target with the loop's key and stops nothing.
  const plan = await move('--plan');
  assert.equal(plan.applied, false);
  assertWarnsBuildB(plan, '--plan');
  const asked = await lines(buildLog);
  assert.equal(asked.length, 2, `the target is asked once per build machine: ${asked.join(' | ')}`);
  for (const [index, host] of ['build-a', 'build-b'].entries()) {
    assert.match(asked[index]!, /BatchMode=yes/);
    assert.ok(asked[index]!.includes(`-i ${signingKey}`), `offers the loop's helper key: ${asked[index]}`);
    assert.match(asked[index]!, new RegExp(`-p 2222 gy-compute@${host} true$`), `a no-op command on the machine's port: ${asked[index]}`);
  }
  assert.deepEqual(await lines(stopLog), [], '--plan stops nothing');

  // 2. The move itself: warns the same way, checks before the first stop, and still moves.
  await rm(buildLog, { force: true });
  const moved = await move();
  assert.equal(moved.applied, true, 'an unreachable build machine does not refuse the move');
  assertWarnsBuildB(moved, 'move');
  const stops = await lines(stopLog);
  assert.ok(stops.length > 0, 'the move stopped the source units');
  assert.match(stops[0]!, /after 2 build checks/, `both machines were checked before anything stopped: ${stops[0]}`);

  // 3. No build machines: nothing is checked and nothing is warned.
  await rm(join(machineDir, 'hosts.json'));
  await rm(buildLog, { force: true });
  const bare = await move('--plan');
  assert.deepEqual(bare.refusals, []);
  assert.deepEqual(bare.warnings, [], 'an install with no build machines warns about none');
  assert.deepEqual(await lines(buildLog), [], 'an install with no build machines checks nothing');
});
