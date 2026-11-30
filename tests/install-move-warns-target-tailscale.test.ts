// mainworks: runs on a test machine; its local-only words are text, not use.
// GY-4449: install move --plan and the move warn, before stopping anything, when the source serves
// the install on Tailscale and the target's Tailscale is missing or offline; a source not served on
// Tailscale checks nothing; nothing is stopped by the warning.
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
import { fakeTailscale } from './helpers/fake-tailscale.js';
import { atomicPrivateText, atomicPrivateWrite } from '../src/master/config.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { installDirectory } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';

const proof = 'integration:install-move-warns-target-tailscale';
const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-target-tailscale-admin-'.padEnd(40, 'a');
const token = 'move-target-tailscale-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_warns_target_tailscale', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const which = (name: string) => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

test(`${proof} — plan and move warn before stopping when source is on Tailscale and target Tailscale is offline or missing; non-Tailscale source checks nothing`, async () => {
  const scratch = await temporaryDirectory('move-warns-target-tailscale');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const sourceTailscaleDir = join(scratch, 'source-tailscale');
  const tsLog = join(scratch, 'target-tailscale.log');
  const stopLog = join(scratch, 'stop.log');
  const directory = installDirectory(installIdFor('owner/project'), configHome);
  const sh = which('sh');
  const serverPort = new URL(url).port;

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });

  const sourceTailscaleBin = await fakeTailscale(sourceTailscaleDir, {
    ID: 'nOLDHOST',
    DNSName: 'old-box.tail-net.ts.net.',
    TailscaleIPs: ['100.64.0.2'],
    Online: true,
  });
  // Source serves this install's port on Tailscale.
  await writeFile(join(sourceTailscaleDir, 'serve.json'), JSON.stringify({
    [serverPort]: `http://127.0.0.1:${serverPort}`,
  }));

  // Source: ssh runs each command on the stand-in target (PATH = target bin); rsync copies nothing;
  // systemctl records each stop together with how many target tailscale checks ran by then.
  await mkdir(sourceBin, { recursive: true });
  await writeFile(join(sourceBin, 'ssh'), `#!${sh}
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
PATH="$FAKE_TARGET_BIN" exec ${sh} -c "$*"
`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'rsync'), `#!${sh}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'docker'), `#!${sh}\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(sourceBin, 'systemctl'), `#!${sh}
case "$*" in *" stop "*) echo "$* after $(cat "$FAKE_TS_LOG" 2>/dev/null | wc -l) tailscale checks" >> "$FAKE_STOP_LOG" ;; esac
exit 0
`, { mode: 0o755 });

  // Target: all required prerequisites pass; tailscale behavior is controlled by FAKE_TS_MODE.
  await mkdir(targetBin, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'rm', 'cp', 'mv', 'touch', 'grep', 'sed', 'mktemp', 'df', 'wc', 'chmod', 'tar']) {
    try { await symlink(which(tool), join(targetBin, tool)); } catch { /* builtin */ }
  }
  const writeTargetTailscale = () => writeFile(join(targetBin, 'tailscale'), `#!${sh}
echo "$*" >> "$FAKE_TS_LOG"
case "$FAKE_TS_MODE" in
  offline)
    printf '{"Self":{"Online":false,"DNSName":"target-box.tail-net.ts.net.","TailscaleIPs":[]}}\\n'
    exit 0
    ;;
  online)
    printf '{"Self":{"Online":true,"DNSName":"target-box.tail-net.ts.net.","TailscaleIPs":["100.64.0.9"]}}\\n'
    exit 0
    ;;
  *)
    echo "Tailscale is stopped." >&2
    exit 1
    ;;
esac
`, { mode: 0o755 });

  for (const [name, body] of Object.entries({
    rsync: 'exit 0', git: 'echo "git version 2.43.0"', bwrap: 'exit 0', herdr: 'exit 0',
    node: '[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }; exit 1',
    claude: '[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }; exit 1',
    loginctl: 'echo "Linger=yes"',
    docker: '[ "$1" = "volume" ] && [ "$2" = "inspect" ] && exit 1; exit 0',
    systemctl: '[ "$2" = "show-environment" ] && exit 0; [ "$2" = "is-active" ] && { echo inactive; exit 3; }; exit 0',
  })) await writeFile(join(targetBin, name), `#!${sh}\n${body}\n`, { mode: 0o755 });
  await writeTargetTailscale();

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

  const move = (mode: string, ...flags: string[]) => withEnv({
    PATH: `${sourceBin}:${sourceTailscaleBin}:${process.env.PATH ?? ''}`,
    XDG_CONFIG_HOME: xdgConfig, MAINWORKS_CONFIG_HOME: configHome, GRAPHYARD_CONFIG_HOME: configHome,
    MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined,
    FAKE_TARGET_BIN: targetBin, FAKE_TS_LOG: tsLog, FAKE_STOP_LOG: stopLog, FAKE_TS_MODE: mode,
  }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', ...flags], { cwd: root }))
    .then(({ stdout }) => JSON.parse(stdout));

  const lines = async (file: string) => existsSync(file) ? (await readFile(file, 'utf8')).split('\n').filter(Boolean) : [];
  const assertWarnsTailscale = (report: any, what: string) => {
    assert.deepEqual(report.refusals, [], `${what}: target Tailscale offline/missing never refuses the move`);
    assert.equal(report.warnings?.length, 1, `${what}: one warning line, got ${JSON.stringify(report.warnings)}`);
    const [line] = report.warnings as string[];
    assert.match(line, /target-host/, `${what}: names the target host`);
    assert.match(line, /Tailscale/i, `${what}: mentions Tailscale`);
    assert.match(line, /tailscale up|sign in/i, `${what}: names the fix`);
    assert.ok(!line.includes('\n'), `${what}: single line`);
    assert.ok(String(report.next).includes(line), `${what}: summary repeats the warning, got ${report.next}`);
  };

  // 1. --plan with source served on Tailscale and target Tailscale offline: warns and stops nothing.
  const planOffline = await move('offline', '--plan');
  assert.equal(planOffline.applied, false);
  assertWarnsTailscale(planOffline, '--plan (offline)');
  assert.deepEqual(await lines(tsLog), ['status --json'], 'target tailscale status was checked once');
  assert.deepEqual(await lines(stopLog), [], '--plan stops nothing');

  // 2. Real move with source served on Tailscale and target Tailscale offline: warns before stopping, and still moves.
  await rm(tsLog, { force: true });
  await rm(stopLog, { force: true });
  const moved = await move('offline');
  assert.equal(moved.applied, true, 'target Tailscale warning does not stop the move');
  assertWarnsTailscale(moved, 'move (offline)');
  const stops = await lines(stopLog);
  assert.ok(stops.length > 0, 'the move stopped the source install');
  assert.match(stops[0]!, /after 1 tailscale checks/, `target Tailscale was checked before anything stopped: ${stops[0]}`);

  // 3. --plan with target Tailscale missing (not installed): warns naming the fix.
  await rm(tsLog, { force: true });
  await rm(join(targetBin, 'tailscale'));
  const planMissing = await move('missing', '--plan');
  assert.equal(planMissing.applied, false);
  assertWarnsTailscale(planMissing, '--plan (missing)');

  // 4. --plan with target Tailscale online: no warning.
  await writeTargetTailscale();
  await rm(tsLog, { force: true });
  const planOnline = await move('online', '--plan');
  assert.deepEqual(planOnline.refusals, []);
  assert.deepEqual(planOnline.warnings, [], 'online target Tailscale produces no warning');
  assert.deepEqual(await lines(tsLog), ['status --json'], 'target tailscale status was checked when source is on Tailscale');

  // 5. Source NOT served on Tailscale (serving only an unrelated port): target tailscale is never checked.
  await writeFile(join(sourceTailscaleDir, 'serve.json'), JSON.stringify({
    '9999': 'http://127.0.0.1:9999',
  }));
  await rm(tsLog, { force: true });
  const planNotServed = await move('offline', '--plan');
  assert.deepEqual(planNotServed.refusals, []);
  assert.deepEqual(planNotServed.warnings, [], 'a source not served on Tailscale produces no Tailscale warning');
  assert.deepEqual(await lines(tsLog), [], 'a source not served on Tailscale checks nothing on target');
});
