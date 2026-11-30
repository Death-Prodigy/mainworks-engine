import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { hostShimDigest, hostShimScript } from '../src/host-shim.js';
import * as hostsModule from '../src/hosts.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { encodeLoopHosts, loopHosts, loopHostsHeader, loopPresenceHeader, loopSupervisionHeader } from '../src/model/loop-presence.js';
import { apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { fakeHosts, ownerLogin } from './helpers/fake-hosts.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

const config = masterConfigSchema.parse({
  version: 1,
  url: 'https://graphyard.example',
  credentialFile: '/outside/coordinator.token',
  cliPath: '/bin/graphyard',
  repository: 'owner/project',
  baseBranch: 'main',
  githubAppId: 1234,
  hostId: 'vishrog',
  masterAgentName: 'graphyard-master-project',
  workers: [],
  run: {},
});

const baseEffects = (now: () => number): DaemonEffects => ({
  snapshot: async () => ({ work: [], now: new Date(now()).toISOString() }),
  agents: () => [],
  credentials: async () => ({}),
  closeSession: () => {},
  dispatch: async () => {},
  persist: async () => {},
  dispatchTick: async () => {},
  recordSession: async () => {},
  removeWorktree: async () => true,
});

const loopToken = 'older-host-helper-loop-token-xxxxxxxxxxxx';
let serverUrl = '';
useTestStore('older-host-helper-refreshed', {
  repository: 'fixture/helpers',
  credentials: [{ id: 'loop', role: 'coordinator', sessionKind: 'ai', token: loopToken }],
}, ctx => { ctx.engine.gitRunner = null; serverUrl = ctx.url; });

test('unit:older-host-helper-refreshed — a host reading with older:true requests refresh once while in flight, clears on the next reading, and records updateError on failure in status', async () => {
  const target = 'gy-compute@vish-msi-compute';
  let clock = Date.parse('2026-11-29T16:00:00.000Z');
  const now = () => clock;
  const olderReading: hostsModule.HostReading = {
    host: target,
    login: 'vish@vish-msi-compute',
    at: new Date(clock).toISOString(),
    away: false,
    older: true,
    cores: 16,
    celsius: 62,
    steal: 0,
    runs: 0,
    busy: 1,
    stat: null,
  };
  const currentReading: hostsModule.HostReading = {
    host: target,
    login: 'vish@vish-msi-compute',
    at: new Date(clock + 15_000).toISOString(),
    away: false,
    cores: 16,
    celsius: 60,
    steal: 0,
    runs: 0,
    busy: 1,
    stat: null,
  };

  let refreshed = false;
  const requests: string[] = [];
  let finishRefresh!: (result: string | null) => void;
  const launcher = new Launcher();
  const state = emptyDaemonState(config);
  const effects: DaemonEffects = {
    ...baseEffects(now),
    hostReadings: async () => [refreshed ? currentReading : olderReading],
    refreshHostHelper: async host => {
      requests.push(host);
      return await new Promise<string | null>(resolve => { finishRefresh = resolve; });
    },
  };

  // Pass 1: sees older:true and starts a single in-flight refresh.
  await runCycle(config, state, effects, now, launcher, () => {});
  assert.deepEqual(requests, [target], 'refresh is requested for the older host');

  // Pass 2 while still in flight: does not start a duplicate refresh.
  clock += 15_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  assert.deepEqual(requests, [target], 'refresh is requested only once while in flight');

  // Complete the refresh; the next host reading clears older.
  refreshed = true;
  finishRefresh(null);
  await launcher.idle();
  clock += 15_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  const cleared = state.hosts.find(h => h.host === target)!;
  assert.equal(cleared.older, undefined, 'older clears on the next host reading');
  assert.equal(cleared.updateError, undefined);

  // Failure path: records updateError with the command's own message and shows it in status.
  const failedState = emptyDaemonState(config);
  const failedRequests: string[] = [];
  const commandMessage = 'graphyard-host-shim refuses the update: no key this host was prepared with signed it';
  const failedEffects: DaemonEffects = {
    ...baseEffects(now),
    hostReadings: async () => [{ ...olderReading, at: new Date(clock).toISOString() }],
    refreshHostHelper: async host => {
      failedRequests.push(host);
      return commandMessage;
    },
  };
  await runCycle(config, failedState, failedEffects, now, undefined, () => {});
  assert.deepEqual(failedRequests, [target]);
  const failedHost = failedState.hosts.find(h => h.host === target)!;
  assert.equal(failedHost.updateError, commandMessage, 'updateError keeps the command message');
  const encoded = encodeLoopHosts(failedState.hosts);
  const decoded = loopHosts(encoded)!.find(h => h.host === target)!;
  assert.equal(decoded.updateError, commandMessage, 'updateError survives the status loop-hosts header');

  // Within the retry window, the next pass preserves updateError and does not re-request.
  clock += 15_000;
  await runCycle(config, failedState, failedEffects, now, undefined, () => {});
  assert.deepEqual(failedRequests, [target], 'failed refresh is not spammed on the next pass');
  assert.equal(failedState.hosts.find(h => h.host === target)!.updateError, commandMessage);
});

/**
 * Stand-in for the stale pre-MAINWORKS_SIGNERS helper on vish-msi-compute:
 * the root helper omits MAINWORKS_SIGNERS from env, and update-shim indexes
 * os.environ['MAINWORKS_SIGNERS'] directly, raising KeyError: 'MAINWORKS_SIGNERS'
 * whenever sshd does not forward SetEnv.
 */
function staleHelperPredatingSigners(olderDigest: string): string {
  const exportLine = 'export MAINWORKS_SHIM="${2:-$HOME}/.graphyard/shims/${0##*/}-${SSH_CLIENT%% *}" MAINWORKS_SIGNERS=/etc/ssh/graphyard_helper_signers';
  const lookupLine = "    for candidate in (os.environ.get('MAINWORKS_SIGNERS'),";
  assert.ok(hostShimScript.includes(exportLine), 'hostShimScript exports MAINWORKS_SIGNERS');
  assert.ok(hostShimScript.includes(lookupLine), 'hostShimScript update-shim signers lookup matches expected form');
  return hostShimScript
    .replace(hostShimDigest, olderDigest)
    .replace(exportLine, 'export MAINWORKS_SHIM="${2:-$HOME}/.graphyard/shims/${0##*/}-${SSH_CLIENT%% *}"')
    .replace(lookupLine, "    for candidate in (os.environ['MAINWORKS_SIGNERS'],");
}

async function setupStaleHostFixture(label: string, olderDigest: string, t: TestContext) {
  const localHome = await temporaryDirectory(`${label}-home`);
  const configHome = await temporaryDirectory(`${label}-config`);
  patchEnv({ HOME: localHome, GRAPHYARD_CONFIG_HOME: configHome }, t);
  const hosts = await fakeHosts(label, [{ name: 'vish-msi-compute' }]);
  await mkdir(join(localHome, '.ssh'), { recursive: true });
  await writeFile(join(localHome, '.ssh', 'id_ed25519.pub'), `${hosts.publicKey}\n`);
  // Install the stale helper on the host (root helper omits MAINWORKS_SIGNERS, update-shim raises KeyError 'MAINWORKS_SIGNERS').
  await hosts.prepare('vish-msi-compute', { shim: { script: staleHelperPredatingSigners(olderDigest), digest: olderDigest } });
  // Authorize the owner login SSH door on the host (the existing SSH door).
  const ownerHome = hosts.home('vish-msi-compute', ownerLogin);
  await mkdir(join(ownerHome, '.ssh'), { recursive: true });
  await writeFile(join(ownerHome, '.ssh', 'authorized_keys'), `${hosts.publicKey}\n`);
  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  return { hosts, run, target: 'gy-compute@vish-msi-compute', login: `${ownerLogin}@vish-msi-compute`, knownHosts: join(hosts.root, 'known_hosts') };
}

test('unit:stale-helper-without-signers-is-replaced — refreshing a host whose installed helper predates MAINWORKS_SIGNERS replaces it with the current helper and records no updateError', async t => {
  const olderDigest = 'b'.repeat(64);
  const { hosts, run, target, login, knownHosts } = await setupStaleHostFixture('stale-no-signers-unit', olderDigest, t);

  // Confirm the host starts on the stale helper.
  const before = await hostsModule.probeHost(target, run, knownHosts, login);
  assert.equal(before.ok, true);
  assert.equal(before.shim, olderDigest, 'host starts on the stale pre-MAINWORKS_SIGNERS helper');

  // Refresh replaces the stale helper over the existing SSH door with no updateError.
  const error = await hostsModule.refreshHostHelper(target, { run, knownHosts, login });
  assert.equal(error, null, `refreshHostHelper should succeed without KeyError MAINWORKS_SIGNERS, got: ${error}`);

  const after = await hostsModule.probeHost(target, run, knownHosts, login);
  assert.equal(after.ok, true);
  assert.equal(after.shim, hostShimDigest, 'host now runs the current helper');
  const signersFile = await readFile(join(hosts.host('vish-msi-compute'), 'etc', 'ssh', 'graphyard_helper_signers'), 'utf8');
  assert.ok(signersFile.includes(hostsModule.helperSigner()), 'helper signers file carries this coordinator signing key');

  // Failure path: when the login SSH door is unavailable, refreshHostHelper preserves the KeyError MAINWORKS_SIGNERS reason.
  await hosts.prepare('vish-msi-compute', { shim: { script: staleHelperPredatingSigners(olderDigest), digest: olderDigest } });
  await rm(join(hosts.home('vish-msi-compute', ownerLogin), '.ssh', 'authorized_keys'));
  const failed = await hostsModule.refreshHostHelper(target, { run, knownHosts, login });
  assert.match(failed ?? '', /KeyError.*MAINWORKS_SIGNERS/, 'preserves the missing-signers error when login fallback is unavailable');
});

test('e2e:older-host-helper-refreshed — registers a build machine with an older helper (including a stale pre-MAINWORKS_SIGNERS helper), refreshes it on the loop pass, and status clears its older mark and updateError', async t => {
  // Part 1: stale pre-MAINWORKS_SIGNERS helper (the version vish-msi-compute runs) with a standing KeyError from the prior release.
  const staleDigest = 'c'.repeat(64);
  const stale = await setupStaleHostFixture('older-helper-stale-e2e', staleDigest, t);
  const staleFile = join(stale.hosts.root, 'hosts.json');
  await writeFile(staleFile, JSON.stringify([{ target: stale.target, login: stale.login, addedAt: '2026-11-28T00:00:00Z' }]));

  let staleClock = Date.parse('2026-11-30T03:32:00.000Z');
  const staleNow = () => staleClock;
  const staleState = emptyDaemonState(config);
  // Simulate state persisted from the prior serving release (e731e84e) where KeyError MAINWORKS_SIGNERS was recorded.
  staleState.hosts = [{
    host: stale.target,
    login: stale.login,
    at: new Date(staleClock - 60_000).toISOString(),
    away: false,
    older: true,
    updateError: "KeyError: 'MAINWORKS_SIGNERS'",
    updateFailedAt: new Date(staleClock - 60_000).toISOString(),
    cores: 16,
    celsius: 60,
    steal: 0,
    runs: 0,
    busy: 1,
    stat: null,
  }];
  const staleEffects: DaemonEffects = {
    ...baseEffects(staleNow),
    hostReadings: previous => hostsModule.readHostReadings(previous, { file: staleFile, knownHosts: stale.knownHosts, run: stale.run, local: 'here', update: true }),
    refreshHostHelper: (host, login) => hostsModule.refreshHostHelper(host, { run: stale.run, knownHosts: stale.knownHosts, login }),
  };

  await runCycle(config, staleState, staleEffects, staleNow, undefined, () => {});
  staleClock += 15_000;
  await runCycle(config, staleState, staleEffects, staleNow, undefined, () => {});
  await apiOk(serverUrl, loopToken, 'work-snapshot', {
    headers: { [loopPresenceHeader]: '15', [loopSupervisionHeader]: 'autonomous', [loopHostsHeader]: encodeLoopHosts(staleState.hosts) },
  });
  const staleStatus = await apiOk(serverUrl, loopToken, 'status') as { hosts: Array<{ host: string; away: boolean; older?: boolean; updateError?: string }> };
  const refreshedStale = staleStatus.hosts.find(h => h.host === stale.target)!;
  assert.equal(refreshedStale.away, false);
  assert.equal(refreshedStale.older, undefined, 'status clears older:true after replacing stale pre-MAINWORKS_SIGNERS helper');
  assert.equal(refreshedStale.updateError, undefined, 'status clears updateError after replacing stale pre-MAINWORKS_SIGNERS helper');

  // Part 2: standard older helper (post-MAINWORKS_SIGNERS) updates without sudo, and a refused update records updateError.
  patchEnv({ GRAPHYARD_CONFIG_HOME: await temporaryDirectory('older-helper-e2e-config') }, t);
  const hosts = await shardHosts('older-helper-e2e', ['box'], {});
  const target = 'gy-compute@box';
  const file = join(hosts.root, 'hosts.json');
  const knownHosts = join(hosts.root, 'known_hosts');
  await writeFile(file, JSON.stringify([{ target, login: 'vish@box', addedAt: '2026-11-28T00:00:00Z' }]));

  const own = join(hosts.home('box'), '.graphyard/shims/graphyard-host-shim-');
  await mkdir(join(hosts.home('box'), '.graphyard/shims'), { recursive: true });
  const installed = hostShimScript.replaceAll('/etc/ssh/graphyard_helper_signers', join(hosts.root, 'mainworks-helper-signers'));
  // An older helper whose digest differs from this release's but still speaks every current verb (the GY-4145 case).
  const olderDigest = 'a'.repeat(64);
  await writeFile(own, installed.replace(hostShimDigest, olderDigest));
  await writeFile(hosts.shim, `#!/bin/sh
exec /usr/bin/env -i HOME="$HOME" PATH="$PATH" SSH_ORIGINAL_COMMAND="$SSH_ORIGINAL_COMMAND" MAINWORKS_SHIM="$HOME/.graphyard/shims/graphyard-host-shim-" /bin/sh "$HOME/.graphyard/shims/graphyard-host-shim-" "$@"
`);

  const run: ChildRun = (command, args, options) => {
    assert.notEqual(command, 'sudo');
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  // Before the loop refreshes it, status shows the registered machine with older:true.
  const initialReadings = await hostsModule.readHostReadings([], { file, knownHosts, run, local: 'here', update: true });
  assert.equal(initialReadings.find(h => h.host === target)?.older, true, 'machine starts marked older:true');
  await apiOk(serverUrl, loopToken, 'work-snapshot', {
    headers: { [loopPresenceHeader]: '15', [loopSupervisionHeader]: 'autonomous', [loopHostsHeader]: encodeLoopHosts(initialReadings) },
  });
  const beforeStatus = await apiOk(serverUrl, loopToken, 'status') as { hosts: Array<{ host: string; away: boolean; older?: boolean; updateError?: string }> };
  assert.equal(beforeStatus.hosts.find(h => h.host === target)?.older, true, 'status shows older:true before refresh');

  // The loop pass sees older:true and refreshes the helper without a person.
  const refresh = (hostsModule as { refreshHostHelper?: (target: string, options?: { run?: ChildRun; knownHosts?: string; login?: string }) => Promise<string | null> }).refreshHostHelper;
  assert.equal(typeof refresh, 'function', 'refreshHostHelper is exported');
  let clock = Date.parse('2026-11-29T16:05:00.000Z');
  const now = () => clock;
  const state = emptyDaemonState(config);
  const effects: DaemonEffects = {
    ...baseEffects(now),
    hostReadings: previous => hostsModule.readHostReadings(previous, { file, knownHosts, run, local: 'here', update: true }),
    refreshHostHelper: (host, login) => refresh!(host, { run, knownHosts, login }),
  };

  await runCycle(config, state, effects, now, undefined, () => {});
  // Next host reading picks up the refreshed helper and clears older:true.
  clock += 15_000;
  await runCycle(config, state, effects, now, undefined, () => {});
  await apiOk(serverUrl, loopToken, 'work-snapshot', {
    headers: { [loopPresenceHeader]: '15', [loopSupervisionHeader]: 'autonomous', [loopHostsHeader]: encodeLoopHosts(state.hosts) },
  });
  const afterStatus = await apiOk(serverUrl, loopToken, 'status') as { hosts: Array<{ host: string; away: boolean; older?: boolean; updateError?: string }> };
  const updated = afterStatus.hosts.find(h => h.host === target)!;
  assert.equal(updated.away, false);
  assert.equal(updated.older, undefined, 'status clears older:true after the loop refreshes the helper');
  assert.equal(updated.updateError, undefined);

  // Failed refresh records updateError with the command's own message and shows in status.
  await writeFile(own, installed.replace(hostShimDigest, olderDigest));
  const refusingRun: ChildRun = (command, args, options) => {
    if (command === 'sh' && args[1]?.includes('update-shim ')) {
      return Promise.reject(Object.assign(new Error('exit 1'), { status: 1, stderr: 'graphyard-host-shim refuses: update-shim\n' }));
    }
    return run(command, args, options);
  };
  const failedState = emptyDaemonState(config);
  const failedEffects: DaemonEffects = {
    ...baseEffects(now),
    hostReadings: previous => hostsModule.readHostReadings(previous, { file, knownHosts, run: refusingRun, local: 'here', update: true }),
    refreshHostHelper: (host, login) => refresh!(host, { run: refusingRun, knownHosts, login }),
  };
  await runCycle(config, failedState, failedEffects, now, undefined, () => {});
  await apiOk(serverUrl, loopToken, 'work-snapshot', {
    headers: { [loopPresenceHeader]: '15', [loopSupervisionHeader]: 'autonomous', [loopHostsHeader]: encodeLoopHosts(failedState.hosts) },
  });
  const failedStatus = await apiOk(serverUrl, loopToken, 'status') as { hosts: Array<{ host: string; away: boolean; older?: boolean; updateError?: string }> };
  assert.equal(failedStatus.hosts.find(h => h.host === target)?.updateError, 'graphyard-host-shim refuses: update-shim', 'status shows updateError with the command message');
});
