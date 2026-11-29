import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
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

test('e2e:older-host-helper-refreshed — registers a build machine with an older helper, refreshes it on the loop pass, and status clears its older mark', async t => {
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
