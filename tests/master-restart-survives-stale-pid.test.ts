import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { restartMasterLoop } from '../src/master/loop-restart.js';
import { healthVerdict, liveEffects, runUpgrade, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import { systemdCommandLineWords } from '../src/install/units.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { InstallRecord } from '../src/install/secrets.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';

const repositoryRoot = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

/** A PID guaranteed not to exist (a child that has already exited). */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.ok(child.pid && child.pid > 0, 'spawned a real child to obtain a dead PID');
  return child.pid;
}

/** A fake systemd user manager backed by the real unit file on disk. */
function fileBackedSystemd(unitPath: string, unit: string, options: {
  initialPid?: number;
  initialActive?: string;
  failStartFor?: (execStart: string) => string | null;
  silentFailFor?: (execStart: string) => boolean;
} = {}) {
  let loadedExecStart = '';
  let loadedWorkingDir = '';
  let active = options.initialActive ?? 'active';
  let mainPid = options.initialPid ?? 4242;
  let nextPid = mainPid + 100;
  const calls: string[][] = [];

  const reloadFromDisk = async () => {
    const text = await readFile(unitPath, 'utf8');
    loadedExecStart = /^ExecStart=(.+)$/m.exec(text)?.[1]?.trim() ?? '';
    loadedWorkingDir = /^WorkingDirectory=(.+)$/m.exec(text)?.[1]?.trim() ?? '';
  };

  const formatExecStart = (raw: string) => {
    const words = systemdCommandLineWords(raw);
    return `{ path=${words[0] ?? ''} ; argv[]=${words.join(' ')} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;
  };

  const systemctl = async (args: string[]) => {
    calls.push(args);
    if (!loadedExecStart) await reloadFromDisk();
    if (args[0] === 'show-environment') return 'HOME=/tmp\n';
    if (args[0] === 'daemon-reload') {
      await reloadFromDisk();
      return '';
    }
    if (args[0] === 'show') {
      return [
        'LoadState=loaded',
        `ActiveState=${active}`,
        `MainPID=${mainPid}`,
        `WorkingDirectory=${loadedWorkingDir}`,
        `ExecStart=${formatExecStart(loadedExecStart)}`,
      ].join('\n') + '\n';
    }
    if (args[0] === 'stop') {
      active = 'inactive';
      mainPid = 0;
      return '';
    }
    if (args[0] === 'restart' || args[0] === 'start') {
      const failReason = options.failStartFor?.(loadedExecStart) ?? null;
      if (failReason) {
        active = 'failed';
        mainPid = 0;
        throw new Error(failReason);
      }
      if (options.silentFailFor?.(loadedExecStart)) {
        active = 'failed';
        mainPid = 0;
        return '';
      }
      active = 'active';
      mainPid = nextPid++;
      return '';
    }
    return '';
  };

  return {
    calls,
    systemctl,
    state: () => ({ active, mainPid, execStart: loadedExecStart }),
  };
}

async function releaseTree(base: string, sha: string) {
  const tree = join(base, 'cli-releases', sha);
  await mkdir(join(tree, 'bin'), { recursive: true });
  await mkdir(join(tree, '.graphyard'), { recursive: true });
  await writeFile(join(tree, 'bin', 'graphyard.mjs'), '#!/usr/bin/env node\n');
  await writeFile(join(tree, '.graphyard', 'cli-ready'), `${sha}\n`);
  return { root: tree, launcher: join(tree, 'bin', 'graphyard.mjs') };
}

test('integration:master-restart-survives-stale-pid — master restart survives ESRCH from a stale PID, rewrites the unit ExecStart to the target release, leaves the old unit active if the new one cannot start, and upgrade health confirms the loop CLI commit equals the server', async () => {
  const home = await temporaryDirectory('restart-stale-home');
  const root = await temporaryDirectory('restart-stale-repo');
  const releases = await temporaryDirectory('restart-stale-releases');
  await gitRepo({ root });
  await mkdir(join(root, '.graphyard'), { recursive: true });

  const oldSha = '9'.repeat(40);
  const targetSha = '1'.repeat(40);
  const oldRelease = await releaseTree(releases, oldSha);
  const targetRelease = await releaseTree(releases, targetSha);

  const unit = 'graphyard-master-owner-project.service';
  const unitDir = join(home, '.config', 'systemd', 'user');
  const unitPath = join(unitDir, unit);
  await mkdir(unitDir, { recursive: true });
  await writeFile(join(root, '.graphyard', 'units.json'), JSON.stringify({ version: 1, slug: 'owner-project', master: unit, alias: false }));
  await writeFile(join(root, '.graphyard', 'master.json'), JSON.stringify({ repository: 'owner/project' }));

  const oldUnitText = [
    '[Unit]',
    'Description=Mainworks master coordination loop (owner/project)',
    '',
    '[Service]',
    `WorkingDirectory=${root}`,
    `ExecStart=/usr/bin/node ${oldRelease.launcher} master run`,
    'Restart=always',
    '',
  ].join('\n');
  await writeFile(unitPath, oldUnitText);

  const config = {
    hostId: 'this-host',
    cliPath: oldRelease.launcher,
    repository: 'owner/project',
    run: { intervalSeconds: 20 },
  } as unknown as MasterConfig;

  // 1. Stale PID (dead process -> ESRCH) + unit ExecStart naming old release:
  //    master restart treats ESRCH as already stopped, rewrites ExecStart to targetRelease,
  //    and ends with the unit active and running targetRelease.
  const stale = deadPid();
  const manager = fileBackedSystemd(unitPath, unit, { initialPid: stale, initialActive: 'inactive' });
  const restarted = await restartMasterLoop(
    root,
    config,
    { pid: stale, host: 'this-host', heartbeatAt: new Date().toISOString() },
    { systemctl: manager.systemctl, host: { home }, platform: 'linux', targetCli: targetRelease.launcher },
  );
  assert.equal(restarted.supervisor, unit);
  assert.equal(restarted.mismatch, null);
  assert.ok(restarted.started && restarted.started > 0, 'unit started with a live MainPID');
  assert.equal(manager.state().active, 'active', 'unit ends active');
  assert.ok(manager.state().execStart.includes(targetRelease.launcher), `systemd runs target release: ${manager.state().execStart}`);
  const writtenUnit = await readFile(unitPath, 'utf8');
  assert.match(writtenUnit, new RegExp(`^ExecStart=/usr/bin/node ${targetRelease.launcher.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} master run$`, 'm'));

  // 1b. Race where holder is alive at initial check and exits (ESRCH) before SIGTERM is delivered:
  //     stopProcess treats ESRCH as already stopped and continues to restart the unit.
  await writeFile(unitPath, oldUnitText);
  const racingChild = spawn('sleep', ['30']);
  const racingExited = new Promise<void>(resolve => racingChild.once('exit', () => resolve()));
  const baseRace = fileBackedSystemd(unitPath, unit, { initialPid: 4242, initialActive: 'active' });
  let killedDuringShow = false;
  const raceSystemctl = async (args: string[]) => {
    if (!killedDuringShow && args[0] === 'show' && racingChild.pid) {
      killedDuringShow = true;
      racingChild.kill('SIGKILL');
      await racingExited;
    }
    return baseRace.systemctl(args);
  };
  const raceRestarted = await restartMasterLoop(
    root,
    config,
    { pid: racingChild.pid!, host: 'this-host', heartbeatAt: new Date().toISOString() },
    { systemctl: raceSystemctl, host: { home }, platform: 'linux', targetCli: targetRelease.launcher },
  );
  assert.equal(raceRestarted.supervisor, unit);
  assert.deepEqual(raceRestarted.unsupervised, { pid: racingChild.pid, result: 'stopped' });
  assert.equal(baseRace.state().active, 'active');
  assert.ok(baseRace.state().execStart.includes(targetRelease.launcher));

  // 2. Unit cannot start with target release (both systemctl error and silent-exit-to-failed):
  //    master restart reports the failure in one line and leaves the previous unit active, never stopped.
  for (const mode of ['throws', 'silent-fail'] as const) {
    await writeFile(unitPath, oldUnitText);
    const brokenRelease = await releaseTree(releases, 'b'.repeat(40));
    const failing = fileBackedSystemd(unitPath, unit, {
      initialPid: 4242,
      initialActive: 'active',
      failStartFor: mode === 'throws' ? exec => exec.includes(brokenRelease.launcher) ? `Job for ${unit} failed.\nSee systemctl status.` : null : undefined,
      silentFailFor: mode === 'silent-fail' ? exec => exec.includes(brokenRelease.launcher) : undefined,
    });
    let thrown: Error | null = null;
    try {
      await restartMasterLoop(
        root,
        config,
        { pid: 4242, host: 'this-host', heartbeatAt: new Date().toISOString() },
        { systemctl: failing.systemctl, host: { home }, platform: 'linux', targetCli: brokenRelease.launcher },
      );
    } catch (error) {
      thrown = error as Error;
    }
    assert.ok(thrown, `${mode}: master restart must fail when the unit cannot start`);
    assert.equal(thrown.message.includes('\n'), false, `${mode}: error must be one line, got: ${JSON.stringify(thrown.message)}`);
    assert.equal(failing.state().active, 'active', `${mode}: previous unit must still be active, never left stopped`);
    assert.ok(failing.state().execStart.includes(oldRelease.launcher), `${mode}: previous unit still runs old release`);
    assert.equal(await readFile(unitPath, 'utf8'), oldUnitText, `${mode}: unit file restored to previous ExecStart`);
  }

  // 3. Upgrade health step confirms the loop unit's CLI commit equals the server's.
  const record = { installId: 'owner-project', repository: 'owner/project', provider: 'compose', baseBranch: 'main', reviewPolicy: 'agent', principals: [] } as unknown as InstallRecord;
  const upgradeInputs: UpgradeInputs = {
    cliRoot: targetRelease.root,
    repoRoot: root,
    current: { version: `unreleased ${oldSha.slice(0, 12)}`, revision: oldSha, released: false },
    target: { version: `unreleased ${targetSha.slice(0, 12)}`, revision: targetSha, schema: 46 },
    databaseSchema: 46,
    install: record,
    url: 'http://127.0.0.1:4310',
    backupFile: join(home, 'backup.json'),
    cliChanges: [],
  };
  const plan = upgradePlan(upgradeInputs);
  const healthOnly = { ...plan, steps: plan.steps.filter(step => step.id === 'health') };
  const recordFile = join(home, 'upgrade.json');
  const serverHealthy = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, healthy: true, version: upgradeInputs.target.version, commit: targetSha }),
  });

  // While unit still points at oldRelease, upgrade health fails on CLI/server commit mismatch.
  await writeFile(unitPath, oldUnitText);
  const mismatchedHealth = await runUpgrade(healthOnly, liveEffects(upgradeInputs, recordFile, serverHealthy, { host: { home } }));
  assert.equal(mismatchedHealth.ok, false, 'health step must fail when loop unit CLI commit != server commit');
  if (!mismatchedHealth.ok) {
    assert.equal(mismatchedHealth.failed, 'health');
    assert.match(mismatchedHealth.error, new RegExp(oldSha.slice(0, 12)));
    assert.match(mismatchedHealth.error, new RegExp(targetSha.slice(0, 12)));
  }

  // After master restart rewrites the unit onto targetRelease, upgrade health passes.
  const afterRestart = fileBackedSystemd(unitPath, unit, { initialPid: stale, initialActive: 'inactive' });
  await restartMasterLoop(
    root,
    config,
    { pid: stale, host: 'this-host', heartbeatAt: new Date().toISOString() },
    { systemctl: afterRestart.systemctl, host: { home }, platform: 'linux', targetCli: targetRelease.launcher },
  );
  const matchedHealth = await runUpgrade(healthOnly, liveEffects(upgradeInputs, recordFile, serverHealthy, { host: { home } }));
  assert.deepEqual(matchedHealth, { ok: true, steps: ['health'] }, 'health step passes once loop unit CLI commit equals server commit');

  // Direct healthVerdict check.
  await healthVerdict(await serverHealthy(), upgradeInputs.target.version, targetSha);
  await assert.rejects(healthVerdict(await serverHealthy(), upgradeInputs.target.version, oldSha), new RegExp(oldSha.slice(0, 12)));

  // 4. Real CLI entrypoint: `node bin/graphyard.mjs master restart` with a stale PID in daemon state
  //    and a fake systemctl on PATH rewrites the unit's ExecStart to this checkout's CLI and starts it.
  const cliHome = await temporaryDirectory('restart-cli-home');
  const cliRepo = await temporaryDirectory('restart-cli-repo');
  const fakeBin = join(cliHome, 'fake-bin');
  const cliUnitDir = join(cliHome, '.config', 'systemd', 'user');
  await mkdir(fakeBin, { recursive: true });
  await mkdir(cliUnitDir, { recursive: true });
  await mkdir(join(cliRepo, '.graphyard'), { recursive: true });
  await gitRepo({ root: cliRepo });

  const cliUnit = 'graphyard-master-owner-cli.service';
  const cliUnitPath = join(cliUnitDir, cliUnit);
  const credFile = join(cliHome, 'coordinator.token');
  const daemonStateFile = join(cliHome, 'coordinator.daemon.json');
  await writeFile(credFile, `${'a'.repeat(32)}\n`, { mode: 0o600 });
  const statusServer = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, repository: 'owner/cli', baseBranch: 'main', githubAppId: 1, actor: { id: 'master', role: 'coordinator' } }));
  });
  try {
  await writeFile(daemonStateFile, JSON.stringify({
    version: 1,
    repository: 'owner/cli',
    url: statusServer.url,
    lock: { id: 'loop-1', pid: deadPid(), host: 'this-host', startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() },
    cycles: 0,
    actions: {},
    sessions: [],
    hosts: [],
    master: { pane: null },
  }), { mode: 0o600 });
  await writeFile(join(cliRepo, '.graphyard', 'units.json'), JSON.stringify({ version: 1, slug: 'owner-cli', master: cliUnit, alias: false }));
  await writeFile(join(cliRepo, '.graphyard', 'master.json'), JSON.stringify({
    version: 1,
    url: statusServer.url,
    credentialFile: credFile,
    cliPath: oldRelease.launcher,
    repository: 'owner/cli',
    baseBranch: 'main',
    githubAppId: 1,
    hostId: 'this-host',
    masterAgentName: 'master',
  }), { mode: 0o600 });
  await writeFile(cliUnitPath, [
    '[Service]',
    `WorkingDirectory=${cliRepo}`,
    `ExecStart=/usr/bin/node ${oldRelease.launcher} master run`,
    '',
  ].join('\n'));

  const stateFile = join(cliHome, 'systemd-state.json');
  await writeFile(stateFile, JSON.stringify({ active: 'inactive', mainPid: 0, execStart: `/usr/bin/node ${oldRelease.launcher} master run` }));
  const systemctlShim = join(fakeBin, 'systemctl');
  await writeFile(systemctlShim, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2).filter(a => a !== '--user');
const stateFile = ${JSON.stringify(stateFile)};
const unitPath = ${JSON.stringify(cliUnitPath)};
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
if (args[0] === 'show-environment') { process.stdout.write('HOME=${cliHome}\\n'); process.exit(0); }
if (args[0] === 'daemon-reload') {
  const text = readFileSync(unitPath, 'utf8');
  state.execStart = /^ExecStart=(.+)$/m.exec(text)?.[1]?.trim() ?? state.execStart;
  writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === 'show') {
  const words = state.execStart.split(/\\s+/);
  process.stdout.write([
    'LoadState=loaded',
    'ActiveState=' + state.active,
    'MainPID=' + state.mainPid,
    'WorkingDirectory=' + ${JSON.stringify(cliRepo)},
    'ExecStart={ path=' + words[0] + ' ; argv[]=' + words.join(' ') + ' ; ignore_errors=no }',
  ].join('\\n') + '\\n');
  process.exit(0);
}
if (args[0] === 'restart' || args[0] === 'start') {
  state.active = 'active';
  state.mainPid = 7777;
  writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
process.exit(0);
`);
  await chmod(systemctlShim, 0o755);

  const { stdout: cliOut } = await execFileAsync(process.execPath, [join(repositoryRoot, 'bin', 'graphyard.mjs'), 'master', 'restart'], {
    cwd: cliRepo,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: cliHome,
      XDG_CONFIG_HOME: join(cliHome, '.config'),
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    },
  });
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.supervisor, cliUnit);
  assert.equal(parsed.started, 7777);
  const cliUnitAfter = await readFile(cliUnitPath, 'utf8');
  assert.ok(cliUnitAfter.includes(join(repositoryRoot, 'bin', 'graphyard.mjs')), `real CLI master restart rewrote unit ExecStart to target CLI: ${cliUnitAfter}`);
  } finally {
    await statusServer.close();
  }
});
