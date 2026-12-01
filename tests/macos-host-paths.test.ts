import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { ChildProcessError, runChild } from '../src/child-runner.js';
import { flockCommand } from '../src/flock.js';
import { launchAgentPath, launchdLabel, launchdLogPath, launchdSystemctl, launchdUnit, unitPlist } from '../src/install/launchd.js';
import { detectLoopSupervisorUnit, installLoopSupervisor, supervisorSupport } from '../src/install/loop-unit.js';
import { supervisingUnit } from '../src/master/loop-restart.js';
import { claudeAccount, claudeKeychainLogin, claudeKeychainService } from '../src/master/environment-quota.js';
import { psRows, sessionCpuMs } from '../src/session-watch.js';

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return run();
  } finally {
    if (previous) Object.defineProperty(process, 'platform', previous);
  }
}

async function withPlatformAsync<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    if (previous) Object.defineProperty(process, 'platform', previous);
  }
}

test('unit:macos-host-paths — darwin writes and loads KeepAlive/RunAtLoad LaunchAgents for loop, deploy watch and control plane units', async () => {
  const home = await temporaryDirectory('macos-launchd');
  const root = join(home, 'repo');
  const cliDir = join(home, 'cli dir');
  const cliPath = join(cliDir, 'mainworks.mjs');
  mkdirSync(root, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(cliPath, '#!/usr/bin/env node\n');

  const unit = 'mainworks-master-acme-app.service';
  const env = { HOME: home, PATH: '/usr/bin:/bin' };
  const text = [
    '[Service]',
    'WorkingDirectory=%h/repo',
    'Environment="PATH=/opt/bin:/usr/bin"',
    'ExecStart=/usr/bin/node "%h/cli dir/mainworks.mjs" master run',
    'Restart=always',
    'RestartSec=10',
    '',
  ].join('\n');

  const plist = unitPlist(text, unit, env);
  assert.equal(launchdLabel(unit), 'com.mainworks.mainworks-master-acme-app');
  assert.match(plist, /<key>Label<\/key><string>com\.mainworks\.mainworks-master-acme-app<\/string>/);
  assert.match(plist, new RegExp(`<array><string>/usr/bin/node</string><string>${home}/cli dir/mainworks.mjs</string><string>master</string><string>run</string></array>`));
  assert.match(plist, new RegExp(`<key>WorkingDirectory</key><string>${home}/repo</string>`));
  assert.match(plist, /<key>PATH<\/key><string>\/opt\/bin:\/usr\/bin<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, new RegExp(`<key>StandardOutPath</key><string>${launchdLogPath(unit, env)}</string>`));

  // Restart=on-failure maps to SuccessfulExit=false; Restart=no maps to false; missing ExecStart throws.
  assert.match(unitPlist('[Service]\nExecStart=/bin/true\nRestart=on-failure\n', unit, env), /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  assert.match(unitPlist('[Service]\nExecStart=/bin/true\nRestart=no\n', unit, env), /<key>KeepAlive<\/key><false\/>/);
  assert.throws(() => unitPlist('[Service]\nRestart=always\n', unit, env), /no ExecStart/);

  // Real systemctl verb mapping onto launchctl, including enable, show, restart, stop, disable (inverse) and errors.
  const unitDir = join(home, '.config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, unit), text);
  const calls: string[][] = [];
  const running = new Set<string>();
  const runLaunchctl = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'print') {
      const label = args[1]!.split('/').at(-1)!;
      if (!running.has(label)) throw new Error('Could not find service');
      return 'state = running\npid = 4242\n';
    }
    if (args[0] === 'bootstrap') running.add(args[2]!.split('/').at(-1)!.replace(/\.plist$/, ''));
    if (args[0] === 'bootout') running.delete(args[1]!.split('/').at(-1)!);
    return '';
  };

  launchdSystemctl(['--user', 'enable', '--now', unit], env, runLaunchctl);
  const plistPath = launchAgentPath(unit, env);
  assert.equal(readFileSync(plistPath, 'utf8'), plist);
  assert.deepEqual(calls.find(args => args[0] === 'bootstrap')?.slice(2), [plistPath]);
  assert.equal(launchdSystemctl(['--user', 'is-enabled', unit], env, runLaunchctl).trim(), 'enabled');
  assert.equal(launchdSystemctl(['--user', 'is-active', unit], env, runLaunchctl).trim(), 'active');
  assert.match(
    launchdSystemctl(['--user', 'show', '--property=LoadState', '--property=ActiveState', '--property=MainPID', '--property=ExecStart', unit], env, runLaunchctl),
    /^LoadState=loaded\nActiveState=active\nMainPID=4242\nExecStart=\{ path=\/usr\/bin\/node ; argv\[\]=\/usr\/bin\/node .* master run ; \}$/,
  );

  launchdSystemctl(['--user', 'restart', unit], env, runLaunchctl);
  assert.deepEqual(calls.at(-1)?.slice(0, 2), ['kickstart', '-k']);

  // Updating an already-loaded unit followed by enable --now and restart must reload via bootout+bootstrap, not kickstart.
  const updatedText = text.replace('master run', 'master run --interval 30');
  writeFileSync(join(unitDir, unit), updatedText);
  calls.length = 0;
  launchdSystemctl(['--user', 'enable', '--now', unit], env, runLaunchctl);
  assert.equal(readFileSync(plistPath, 'utf8'), plist, 'enable --now leaves an already-loaded plist for restart to reload');
  launchdSystemctl(['--user', 'restart', unit], env, runLaunchctl);
  assert.equal(readFileSync(plistPath, 'utf8'), unitPlist(updatedText, unit, env));
  assert.deepEqual(
    calls.filter(args => args[0] === 'bootout' || args[0] === 'bootstrap' || args[0] === 'kickstart').map(args => args[0]),
    ['bootout', 'bootstrap'],
    'restarting an updated unit reloads it with bootout + bootstrap instead of kickstart',
  );

  launchdSystemctl(['--user', 'disable', '--now', unit], env, runLaunchctl);
  assert.equal(existsSync(plistPath), false, 'disable removes the LaunchAgent plist');
  assert.throws(() => launchdSystemctl(['--user', 'is-active', unit], env, runLaunchctl), /inactive/);
  assert.throws(() => launchdSystemctl(['--user', 'is-enabled', unit], env, runLaunchctl), /disabled/);
  assert.throws(() => launchdSystemctl(['--user', 'enable', 'missing.service'], env, runLaunchctl), /not found/);
  assert.throws(() => launchdSystemctl(['--user', 'unknown-verb', unit], env, runLaunchctl), /no launchd equivalent/);

  // launchdUnit and detectLoopSupervisorUnit identify the running loop unit from XPC_SERVICE_NAME.
  assert.equal(launchdUnit({ XPC_SERVICE_NAME: 'com.mainworks.mainworks-master-acme-app' }), unit);
  assert.equal(launchdUnit({ XPC_SERVICE_NAME: 'com.apple.Finder' }), null);
  withEnv({ XPC_SERVICE_NAME: 'com.mainworks.mainworks-master-acme-app' }, () => {
    assert.equal(detectLoopSupervisorUnit({ cgroup: null }), unit);
  });

  // Real entrypoint: installLoopSupervisor on darwin writes both loop and deploy watch LaunchAgents.
  const installHome = await temporaryDirectory('macos-install-loop');
  const installEnv = { HOME: installHome, PATH: '/usr/bin:/bin' };
  const installRoot = join(installHome, 'checkout');
  const installCliPath = join(installHome, 'bin', 'mainworks.mjs');
  mkdirSync(join(installHome, 'bin'), { recursive: true });
  writeFileSync(installCliPath, '#!/usr/bin/env node\n');
  mkdirSync(join(installRoot, '.graphyard'), { recursive: true });
  writeFileSync(join(installRoot, '.graphyard', 'master.json'), '{}');
  writeFileSync(
    join(installRoot, '.graphyard', 'units.json'),
    JSON.stringify({ version: 1, slug: 'acme-app', master: 'mainworks-master-acme-app.service', alias: false }),
  );
  const installCalls: string[][] = [];
  const installRunning = new Set<string>();
  const darwinRun = (command: string, args: string[]) => {
    if (command === 'loginctl') return '';
    if (command === 'systemctl') {
      return launchdSystemctl(args, installEnv, lArgs => {
        installCalls.push(lArgs);
        if (lArgs[0] === 'print') {
          const label = lArgs[1]!.split('/').at(-1)!;
          if (!installRunning.has(label)) throw new Error('not loaded');
          return 'state = running\npid = 777\n';
        }
        if (lArgs[0] === 'bootstrap') installRunning.add(lArgs[2]!.split('/').at(-1)!.replace(/\.plist$/, ''));
        if (lArgs[0] === 'bootout') installRunning.delete(lArgs[1]!.split('/').at(-1)!);
        return '';
      });
    }
    throw new Error(`unexpected command: ${command}`);
  };

  assert.equal(supervisorSupport({ platform: 'darwin', env: installEnv, run: darwinRun }).supported, true);
  const installed = await installLoopSupervisor(
    { root: installRoot, cliPath: installCliPath, execPath: process.execPath, intervalSeconds: 15, repository: 'acme/app', unit: 'mainworks-master-acme-app.service' },
    { platform: 'darwin', env: installEnv, home: installHome, temporaryDirectories: [], run: darwinRun },
  );
  assert.equal(installed.supported, true);
  assert.equal(installed.installed, true);
  assert.equal(installed.enabled, true);
  assert.equal(installed.active, true);
  const loopPlist = launchAgentPath('mainworks-master-acme-app.service', installEnv);
  const deployPlist = launchAgentPath('mainworks-deploy-acme-app.service', installEnv);
  assert.ok(existsSync(loopPlist), 'loop LaunchAgent plist was written');
  assert.ok(existsSync(deployPlist), 'deploy watch LaunchAgent plist was written');
  assert.match(readFileSync(loopPlist, 'utf8'), /<key>KeepAlive<\/key><true\/>/);
  assert.match(readFileSync(deployPlist, 'utf8'), /<key>RunAtLoad<\/key><true\/>/);

  // Re-running installLoopSupervisor with a changed unit reloads both loop and deploy jobs (bootout + bootstrap), not kickstart.
  const nextCliPath = join(installHome, 'bin', 'mainworks-v2.mjs');
  writeFileSync(nextCliPath, '#!/usr/bin/env node\n');
  installCalls.length = 0;
  const updatedInstall = await installLoopSupervisor(
    { root: installRoot, cliPath: nextCliPath, execPath: process.execPath, intervalSeconds: 15, repository: 'acme/app', unit: 'mainworks-master-acme-app.service' },
    { platform: 'darwin', env: installEnv, home: installHome, temporaryDirectories: [], run: darwinRun },
    { replace: true },
  );
  assert.equal(updatedInstall.wrote, 'updated');
  assert.equal(updatedInstall.active, true);
  assert.match(readFileSync(loopPlist, 'utf8'), /mainworks-v2\.mjs/);
  assert.match(readFileSync(deployPlist, 'utf8'), /mainworks-v2\.mjs/);
  const reloadVerbs = installCalls.filter(args => args[0] === 'bootout' || args[0] === 'bootstrap' || args[0] === 'kickstart');
  assert.deepEqual(
    reloadVerbs.map(args => args[0]),
    ['bootout', 'bootstrap', 'bootout', 'bootstrap'],
    'updated deploy and loop units both reload via bootout + bootstrap through installLoopSupervisor',
  );

  // supervisingUnit inspects the darwin unit rather than returning null.
  const supervised = await supervisingUnit(
    installRoot,
    { cliPath: nextCliPath },
    {
      platform: 'darwin',
      host: { home: installHome },
      systemctl: args => darwinRun('systemctl', ['--user', ...args]),
    },
  );
  assert.deepEqual(supervised, { unit: 'mainworks-master-acme-app.service', mainPid: 777 });
});

test('unit:macos-host-paths — darwin locks via flock(2) with real contention and release, while Linux keeps flock(1)', async () => {
  const [darwinCmd, darwinNonblockArgs] = flockCommand(null, 'darwin');
  assert.equal(darwinCmd, '/usr/bin/python3');
  assert.equal(darwinNonblockArgs.at(-1), '-1');
  const [, darwinWaitArgs] = flockCommand(30, 'darwin');
  assert.equal(darwinWaitArgs.at(-1), '30');

  assert.deepEqual(flockCommand(null, 'linux'), ['flock', ['--exclusive', '--nonblock', '3']]);
  assert.deepEqual(flockCommand(30, 'linux'), ['flock', ['--exclusive', '--wait', '30', '3']]);

  // Real lock acquisition, contention failure (exit 1), and release on close using the darwin flock(2) helper.
  const dir = await temporaryDirectory('macos-flock');
  const lockFile = join(dir, 'slot.lock');
  const fd1 = openSync(lockFile, 'a');
  const fd2 = openSync(lockFile, 'a');
  try {
    await runChild(...flockCommand(null, 'darwin'), { extraFds: [fd1] });
    await assert.rejects(
      () => runChild(...flockCommand(null, 'darwin'), { extraFds: [fd2] }),
      (error: unknown) => error instanceof ChildProcessError && error.status === 1 && !error.timedOut,
      'second holder fails with exit 1 while first fd holds the flock(2) lock',
    );
    closeSync(fd1);
    await runChild(...flockCommand(null, 'darwin'), { extraFds: [fd2] });
  } finally {
    try { closeSync(fd1); } catch {}
    try { closeSync(fd2); } catch {}
  }
});

test('unit:macos-host-paths — darwin reads process tables and CPU through ps', async () => {
  const parsed = psRows([
    '  7   1   0:01.50 Mon Nov 30 10:00:00 2026',
    ' 12   7   1:02:03 Mon Nov 30 10:05:00 2026',
    ' 99   7 1-00:00:01 Sun Nov 29 10:00:00 2026',
    'malformed line',
    '',
  ].join('\n'));
  assert.deepEqual(parsed.get(7), { ppid: 1, identity: 'Mon Nov 30 10:00:00 2026', cpuMs: 1500 });
  assert.deepEqual(parsed.get(12), { ppid: 7, identity: 'Mon Nov 30 10:05:00 2026', cpuMs: 3_723_000 });
  assert.deepEqual(parsed.get(99), { ppid: 7, identity: 'Sun Nov 29 10:00:00 2026', cpuMs: 86_401_000 });
  assert.equal(parsed.size, 3);

  // Stub process.platform as darwin and verify sessionCpuMs reads live ps output without touching /proc.
  const cpuMs = withPlatform('darwin', () => sessionCpuMs(process.pid));
  assert.equal(typeof cpuMs, 'number');
  assert.ok(cpuMs >= 0 && Number.isFinite(cpuMs), `expected finite non-negative CPU ms from ps, got ${cpuMs}`);
});

test('unit:macos-host-paths — darwin reads Claude OAuth login from Keychain when .credentials.json is absent, while Linux skips Keychain', async () => {
  const home = await temporaryDirectory('macos-keychain');
  const service = claudeKeychainService(home);
  assert.match(service, /^Claude Code-credentials-[0-9a-f]{8}$/);

  // On Linux, claudeKeychainLogin returns null without invoking security.
  let invoked = false;
  assert.equal(
    await withPlatformAsync('linux', () => claudeKeychainLogin(home, async () => { invoked = true; return '{}'; })),
    null,
  );
  assert.equal(invoked, false, 'Linux never queries macOS Keychain');

  // On darwin, claudeKeychainLogin reads the service entry and claudeAccount recognises the login.
  const seenServices: string[] = [];
  const fakePayload = JSON.stringify({ claudeAiOauth: { accessToken: 'tok-darwin-123' } });
  const keychainRead = async (svc: string) => {
    seenServices.push(svc);
    return fakePayload;
  };
  const parsed = await withPlatformAsync('darwin', () => claudeKeychainLogin(home, keychainRead));
  assert.deepEqual(seenServices, [service]);
  assert.equal(parsed?.claudeAiOauth?.accessToken, 'tok-darwin-123');

  const account = await withPlatformAsync('darwin', () =>
    claudeAccount(
      { home, name: 'claude-darwin', kind: 'claude' } as any,
      {
        fetch: async () => new Response(JSON.stringify({ five_hour: { utilization: 12, resets_at: '2026-12-01T16:00:00Z' } }), { status: 200 }),
        keychain: keychainRead,
      } as any,
      Date.parse('2026-12-01T15:00:00Z'),
    ),
  );
  assert.equal(account.loggedIn, true);
});
