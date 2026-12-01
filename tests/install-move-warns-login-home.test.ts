// mainworks: runs on a test machine; its local-only words are text, not use.
// GY-4470: install move --plan and the move warn, before stopping anything, when a login-home
// service is configured and the target cannot reach it, naming the service and the fix; an install
// without one checks nothing; the warning stops nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { apiOk } from './helpers/api.js';
import { launcher, moveFixture, standInSource, standInTarget, which } from './helpers/install-move.js';
import { startLoginHomeServer } from '../src/login-home.js';
import { atomicPrivateText, atomicPrivateWrite } from '../src/master/config.js';

const proof = 'integration:install-move-warns-login-home';
const execFileAsync = promisify(execFile);
const admin = 'move-login-home-admin-'.padEnd(40, 'a');
const token = 'move-login-home-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_warns_login_home', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

test(`${proof} — plan and move warn before stopping when target cannot reach configured login-home service; install without one checks nothing`, async () => {
  const scratch = await temporaryDirectory('move-warns-login-home');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const probeLog = join(scratch, 'probe.log');
  const stopLog = join(scratch, 'stop.log');
  const loginHomeDir = join(scratch, 'login-home-accounts');
  await mkdir(loginHomeDir, { recursive: true });
  const { root, directory } = await moveFixture(scratch, { url, admin, token, configHome });
  await mkdir(join(directory, 'postgres'), { recursive: true });

  // Start a real login-home service so we can test both reachable and unreachable states against a real URL.
  const loginHomeServer = await startLoginHomeServer({
    host: 'login-box',
    token: 'login-home-test-token',
    allowedHomes: [loginHomeDir],
  });
  const loginHomeUrl = loginHomeServer.url;

  try {
    // Source: ssh runs each command on the stand-in target; systemctl records each stop together
    // with how many login-home probes had already run.
    await standInSource(sourceBin, {
      rsync: 'exit 0',
      docker: 'exit 0',
      systemctl: `case "$*" in *" stop "*) echo "$* after $(cat "$FAKE_PROBE_LOG" 2>/dev/null | wc -l) probes" >> "$FAKE_STOP_LOG" ;; esac
exit 0`,
    });

    // Target: all required prerequisites pass; curl logs every probe and calls the real curl binary.
    const realCurl = which('curl');
    await standInTarget(targetBin, {
      git: 'echo "git version 2.43.0"',
      herdr: 'exit 0',
      node: '[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }; exit 1',
      claude: '[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }; exit 1',
      loginctl: 'echo "Linger=yes"',
      docker: '[ "$1" = "volume" ] && [ "$2" = "inspect" ] && exit 1; exit 0',
      systemctl: '[ "$2" = "show-environment" ] && exit 0; [ "$2" = "is-active" ] && { echo inactive; exit 3; }; exit 0',
      curl: `echo "$*" >> "$FAKE_PROBE_LOG"\nexec ${JSON.stringify(realCurl)} "$@"`,
    }, ['rm', 'cp', 'mv', 'touch', 'grep', 'sed', 'mktemp', 'df', 'wc', 'chmod', 'tar']);

    const move = (...flags: string[]) => withEnv({
      PATH: `${sourceBin}:${process.env.PATH ?? ''}`,
      XDG_CONFIG_HOME: xdgConfig, MAINWORKS_CONFIG_HOME: configHome, GRAPHYARD_CONFIG_HOME: configHome,
      MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined,
      FAKE_TARGET_BIN: targetBin, FAKE_PROBE_LOG: probeLog, FAKE_STOP_LOG: stopLog,
    }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', ...flags], { cwd: root }))
      .then(({ stdout }) => JSON.parse(stdout));

    const lines = async (file: string) => existsSync(file) ? (await readFile(file, 'utf8')).split('\n').filter(Boolean) : [];
    const setLoginHome = (host: string | null, target?: string | null) => apiOk(url, admin, 'agent-registry/login-home', {
      body: { host, ...(target !== undefined ? { target } : {}), reason: 'test' },
    });

    const assertWarnsLoginHome = (report: any, what: string, expectHost = true) => {
      assert.deepEqual(report.refusals, [], `${what}: unreachable login-home never refuses the move`);
      assert.equal(report.warnings?.length, 1, `${what}: one warning line, got ${JSON.stringify(report.warnings)}`);
      const [line] = report.warnings as string[];
      assert.match(line, /target-host/, `${what}: names the target host`);
      assert.match(line, /login-home/i, `${what}: mentions login-home service`);
      assert.ok(line.includes(loginHomeUrl), `${what}: names the login-home URL (${loginHomeUrl}), got ${line}`);
      if (expectHost) assert.match(line, /login-box/, `${what}: names the login-home host`);
      assert.match(line, /login-home serve|Tailscale|firewall/i, `${what}: names the fix`);
      assert.ok(!line.includes('\n'), `${what}: single line`);
      assert.ok(String(report.next).includes(line), `${what}: summary repeats the warning, got ${report.next}`);
    };

    // 1. Install WITHOUT a login-home service configured: checks nothing, no warning.
    const planWithout = await move('--plan');
    assert.deepEqual(planWithout.refusals, []);
    assert.deepEqual(planWithout.warnings, [], 'install without login-home produces no warning');
    assert.deepEqual(await lines(probeLog), [], 'install without login-home probes nothing on target');

    // 2. Configure login-home in the registry while the service IS reachable: probed once, no warning.
    await setLoginHome('login-box', loginHomeUrl);
    const planReachable = await move('--plan');
    assert.deepEqual(planReachable.refusals, []);
    assert.deepEqual(planReachable.warnings, [], 'reachable login-home produces no warning');
    assert.equal((await lines(probeLog)).length, 1, 'reachable login-home was probed once');
    assert.ok((await lines(probeLog))[0]!.includes(`${loginHomeUrl}/health`), 'probe hit /health');

    // 3. Stop the login-home server so the target cannot reach it.
    await loginHomeServer.close();

    // 3a. --plan warns naming the service and the fix, and stops nothing.
    await rm(probeLog, { force: true });
    await rm(stopLog, { force: true });
    const planUnreachable = await move('--plan');
    assert.equal(planUnreachable.applied, false);
    assertWarnsLoginHome(planUnreachable, '--plan (unreachable)');
    assert.equal((await lines(probeLog)).length, 1, 'unreachable login-home was probed once');
    assert.deepEqual(await lines(stopLog), [], '--plan stops nothing');

    // 3b. Real move warns BEFORE stopping anything, and still moves.
    await rm(probeLog, { force: true });
    await rm(stopLog, { force: true });
    const moved = await move();
    assert.equal(moved.applied, true, 'login-home warning does not stop the move');
    assertWarnsLoginHome(moved, 'move (unreachable)');
    const stops = await lines(stopLog);
    assert.ok(stops.length > 0, 'the move stopped the source install');
    assert.match(stops[0]!, /after 1 probes/, `login-home was probed before anything stopped: ${stops[0]}`);

    // 4. Login-home configured via master.json (without registry.loginHome): also warns on --plan.
    await setLoginHome(null);
    const masterFile = join(root, '.graphyard', 'master.json');
    const master = JSON.parse(await readFile(masterFile, 'utf8'));
    const lhTokenFile = join(configHome, 'login-home.token');
    await atomicPrivateText(lhTokenFile, 'login-home-test-token');
    await atomicPrivateWrite(masterFile, { ...master, loginHome: { url: loginHomeUrl, tokenFile: lhTokenFile } });
    await rm(probeLog, { force: true });
    const planFromConfig = await move('--plan');
    assert.equal(planFromConfig.applied, false);
    assertWarnsLoginHome(planFromConfig, '--plan (master.json loginHome)', false);
    assert.equal((await lines(probeLog)).length, 1, 'master.json login-home was probed once');
  } finally {
    await loginHomeServer.close().catch(() => {});
  }
});
