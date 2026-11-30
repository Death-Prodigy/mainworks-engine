import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { readHostReadings, refreshHostHelper } from '../src/hosts.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { outdatedShimAttention } from '../src/merge-writer/remote-shards.js';
import { encodeLoopHosts, loopHostsHeader, loopPresenceHeader, loopSupervisionHeader } from '../src/model/loop-presence.js';
import HomePage from '../web/pages/home.js';
import HumanRequestsPage from '../web/pages/human-requests.js';
import { apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-4278 AC-1 & AC-2: A helper update that fails because the machine's helper cannot read
// MAINWORKS_SIGNERS (KeyError 'MAINWORKS_SIGNERS') raises one Needs-you entry naming the machine
// and the exact one-time host add command, stops retrying that update hourly, and the status line
// says the same instead of 'the loop retries hourly'; the entry clears once the machine reports
// the current helper.

const proof = 'integration:old-helper-asks-owner-once';
const target = 'gy-compute@vish-msi-compute';
const login = 'vish@vish-msi-compute';
const machine = 'vish-msi-compute';
const oldDigest = '4'.repeat(64);
const loopToken = 'old-helper-asks-owner-once-loop-token-xxxx';

let serverUrl = '';
useTestStore('old-helper-asks-owner-once', {
  repository: 'fixture/helpers',
  credentials: [{ id: 'loop', role: 'coordinator', sessionKind: 'ai', token: loopToken }],
}, ctx => { ctx.engine.gitRunner = null; serverUrl = ctx.url; });

const config = masterConfigSchema.parse({
  version: 1,
  url: 'https://graphyard.example',
  credentialFile: '/outside/coordinator.token',
  cliPath: '/bin/graphyard',
  repository: 'fixture/helpers',
  baseBranch: 'main',
  githubAppId: 1234,
  hostId: 'vishrog',
  masterAgentName: 'graphyard-master-helpers',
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

function oldHelperScript(counterFile: string, verbs: readonly string[], failBody: string): string {
  return `#!/bin/sh
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${oldDigest}"
    echo "verbs ${verbs.join(' ')}"
    echo "user 1001 gy-compute"
    echo "compose 2.fixture"
    echo "cores 16"
    echo "load 0.50"
    echo "cpu 100 0 100 800 0 0 0 0 0 0"
    echo "runs 0"
    ;;
  update-shim\\ *)
    echo x >> ${JSON.stringify(counterFile)}
    ${failBody}
    ;;
  *)
    echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2
    exit 1
    ;;
esac
`;
}

function currentHelperScript(counterFile: string): string {
  return `#!/bin/sh
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${hostShimDigest}"
    echo "verbs ${hostShimVerbs.join(' ')}"
    echo "user 1001 gy-compute"
    echo "compose 2.fixture"
    echo "cores 16"
    echo "load 0.50"
    echo "cpu 100 0 100 800 0 0 0 0 0 0"
    echo "runs 0"
    ;;
  update-shim\\ *)
    echo x >> ${JSON.stringify(counterFile)}
    exit 0
    ;;
  *)
    echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2
    exit 1
    ;;
esac
`;
}

async function updateAttempts(counterFile: string): Promise<number> {
  try { return (await readFile(counterFile, 'utf8')).split('\n').filter(Boolean).length; }
  catch { return 0; }
}

const mergedWorkFixture = [{
  id: 'work-merged-1',
  key: 'GY-1',
  title: 'Merged task',
  stage: 'done',
  type: 'feature',
  priority: 2,
  epoch: 1,
  revision: 1,
  createdAt: '2026-11-29T10:00:00.000Z',
  updatedAt: '2026-11-29T11:00:00.000Z',
  stageEnteredAt: '2026-11-29T11:00:00.000Z',
  delivery: { outcome: 'merged', mergedAt: '2026-11-29T11:00:00.000Z', prNumber: 1, mergeCommit: 'a'.repeat(40) },
}];

test(`${proof} — missing MAINWORKS_SIGNERS raises one Needs-you entry with host add command, stops hourly retries, updates status line, and clears once current`, async t => {
  patchEnv({ GRAPHYARD_CONFIG_HOME: await temporaryDirectory('old-helper-owner-once-config') }, t);
  const hosts = await shardHosts('old-helper-owner-once', [machine], {});
  const hostsJson = join(hosts.root, 'hosts.json');
  const knownHosts = join(hosts.root, 'known_hosts');
  const counterFile = join(hosts.root, 'update-attempts.log');
  await writeFile(hostsJson, JSON.stringify([{ target, login, addedAt: '2026-11-20T00:00:00.000Z' }]));

  // Stand-in pre-GY-3891 helper on an sshd that strips SetEnv: update-shim fails with Python KeyError: 'MAINWORKS_SIGNERS'.
  const keyErrorFail = `unset MAINWORKS_SIGNERS; exec python3 -I -c "import os; os.environ['MAINWORKS_SIGNERS']"`;
  await writeFile(hosts.shim, oldHelperScript(counterFile, hostShimVerbs, keyErrorFail));

  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });

  let clock = Date.parse('2026-11-29T16:00:00.000Z');
  const now = () => clock;
  const state = emptyDaemonState(config);
  const launcher = new Launcher();
  const effects: DaemonEffects = {
    ...baseEffects(now),
    hostReadings: previous => readHostReadings(previous, { file: hostsJson, knownHosts, run, local: 'vishrog', update: true }),
    refreshHostHelper: (host, hostLogin) => refreshHostHelper(host, { run, knownHosts, login: hostLogin }),
  };

  // Pass 1: discovers older helper, attempts update once, fails with KeyError 'MAINWORKS_SIGNERS'.
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  assert.equal(await updateAttempts(counterFile), 1, 'attempts the helper update once');

  const afterFail = state.hosts.find(h => h.host === target)!;
  assert.equal(afterFail.away, false, 'host stays ready');
  assert.equal(afterFail.older, true, 'host is still marked older');
  assert.match(afterFail.updateError ?? '', /KeyError.*MAINWORKS_SIGNERS/, 'records KeyError MAINWORKS_SIGNERS');

  // Status attention line for a listed machine says the exact host add command instead of 'the loop retries hourly'.
  const listed = new Set([machine]);
  const attention = outdatedShimAttention(state.hosts, listed);
  assert.equal(attention.length, 1, 'one attention line for the machine');
  assert.match(attention[0]!.next, /mainworks host add vish@vish-msi-compute/, 'status line names the exact host add command');
  assert.doesNotMatch(attention[0]!.next, /the loop retries hourly/i, 'status line does not claim hourly retries');

  // Push loop hosts to the real control plane and render Needs you (both HumanRequestsPage and HomePage).
  const fetchStatus = async () => {
    await apiOk(serverUrl, loopToken, 'work-snapshot', {
      headers: {
        [loopPresenceHeader]: '15',
        [loopSupervisionHeader]: 'autonomous',
        [loopHostsHeader]: encodeLoopHosts(state.hosts),
      },
    });
    return apiOk(serverUrl, loopToken, 'status');
  };

  const statusAfterFail = await fetchStatus();
  const needsYouHtml = renderToStaticMarkup(createElement(HumanRequestsPage, { work: [], status: statusAfterFail, observedAt: clock } as never));
  const homeHtml = renderToStaticMarkup(createElement(HomePage, { work: mergedWorkFixture, status: statusAfterFail, observedAt: clock, setView: () => {}, setSelected: () => {}, setCreating: () => {}, api: async () => ({}) } as never));

  assert.equal((needsYouHtml.match(/data-host-owner-add=/g) ?? []).length, 1, 'exactly one Needs-you entry on HumanRequestsPage');
  assert.ok(needsYouHtml.includes(machine), 'Needs-you entry names the machine');
  assert.ok(needsYouHtml.includes('mainworks host add vish@vish-msi-compute'), 'Needs-you entry names the exact host add command');
  assert.match(needsYouHtml, /1 action waits on you/, 'Needs-you header counts the entry');
  assert.equal((homeHtml.match(/data-host-owner-add=/g) ?? []).length, 1, 'exactly one Needs-you entry on HomePage');
  assert.ok(homeHtml.includes('mainworks host add vish@vish-msi-compute'), 'HomePage Needs-you entry names the exact host add command');

  // Pass 2 & 3 (2 hours and 4 hours later — past the 1-hour retry window): NO further update attempts.
  clock += 2 * 3_600_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  clock += 2 * 3_600_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  assert.equal(await updateAttempts(counterFile), 1, 'stops retrying hourly: no further update attempts after 2h and 4h');
  assert.match(state.hosts.find(h => h.host === target)?.updateError ?? '', /MAINWORKS_SIGNERS/, 'missing-signers error stays standing');

  // Inverse action: owner runs host add, so the machine now reports the current helper.
  await writeFile(hosts.shim, currentHelperScript(counterFile));
  clock += 15_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  assert.equal(await updateAttempts(counterFile), 1, 'no extra update attempt once current');

  const afterFixed = state.hosts.find(h => h.host === target)!;
  assert.equal(afterFixed.older, undefined, 'older clears once current');
  assert.equal(afterFixed.updateError, undefined, 'updateError clears once current');
  assert.deepEqual(outdatedShimAttention(state.hosts, listed), [], 'status attention line clears once current');

  const statusAfterFixed = await fetchStatus();
  const clearedNeedsYou = renderToStaticMarkup(createElement(HumanRequestsPage, { work: [], status: statusAfterFixed, observedAt: clock } as never));
  const clearedHome = renderToStaticMarkup(createElement(HomePage, { work: mergedWorkFixture, status: statusAfterFixed, observedAt: clock, setView: () => {}, setSelected: () => {}, setCreating: () => {}, api: async () => ({}) } as never));
  assert.equal((clearedNeedsYou.match(/data-host-owner-add=/g) ?? []).length, 0, 'Needs-you entry clears on HumanRequestsPage');
  assert.match(clearedNeedsYou, /Nothing is waiting on you/, 'Needs-you page returns to clear');
  assert.equal((clearedHome.match(/data-host-owner-add=/g) ?? []).length, 0, 'Needs-you entry clears on HomePage');
});

test(`${proof} — readHostReadings missing-verb path also stops retrying on missing MAINWORKS_SIGNERS, while other errors still retry hourly`, async t => {
  patchEnv({ GRAPHYARD_CONFIG_HOME: await temporaryDirectory('old-helper-owner-once-verbs-config') }, t);
  const hosts = await shardHosts('old-helper-owner-once-verbs', [machine], {});
  const hostsJson = join(hosts.root, 'hosts.json');
  const knownHosts = join(hosts.root, 'known_hosts');
  const counterFile = join(hosts.root, 'verb-update-attempts.log');
  await writeFile(hostsJson, JSON.stringify([{ target, login, addedAt: '2026-11-20T00:00:00.000Z' }]));

  // Missing a non-trial verb (e.g. run-e2e:1) so readHostReadings itself invokes updateHostShim.
  const missingVerbList = hostShimVerbs.filter(v => v !== 'run-e2e:1');
  const keyErrorFail = `unset MAINWORKS_SIGNERS; exec python3 -I -c "import os; os.environ['MAINWORKS_SIGNERS']"`;
  await writeFile(hosts.shim, oldHelperScript(counterFile, missingVerbList, keyErrorFail));

  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });

  const first = await readHostReadings([], { file: hostsJson, knownHosts, run, local: 'vishrog', update: true });
  assert.equal(await updateAttempts(counterFile), 1);
  const failed = first.find(h => h.host === target)!;
  assert.match(failed.updateError ?? '', /MAINWORKS_SIGNERS/);

  // Simulate 2 hours having passed since updateFailedAt: still must NOT retry!
  const aged = first.map(h => h.host === target ? { ...h, updateFailedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : h);
  const second = await readHostReadings(aged, { file: hostsJson, knownHosts, run, local: 'vishrog', update: true });
  assert.equal(await updateAttempts(counterFile), 1, 'readHostReadings does not retry missing-signers error after 2 hours');
  assert.match(second.find(h => h.host === target)?.updateError ?? '', /MAINWORKS_SIGNERS/);

  // Contrast: a transient error (Disk quota exceeded) DOES retry after 1 hour and keeps 'the loop retries hourly'.
  const transientCounter = join(hosts.root, 'transient-attempts.log');
  await writeFile(hosts.shim, oldHelperScript(transientCounter, missingVerbList, `echo "Disk quota exceeded" >&2; exit 1`));
  const t1 = await readHostReadings([], { file: hostsJson, knownHosts, run, local: 'vishrog', update: true });
  assert.equal(await updateAttempts(transientCounter), 1);
  const tAttention = outdatedShimAttention(t1, new Set([machine]));
  assert.match(tAttention[0]!.next, /the loop retries hourly/, 'transient error still says the loop retries hourly');
  const tAged = t1.map(h => h.host === target ? { ...h, updateFailedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : h);
  await readHostReadings(tAged, { file: hostsJson, knownHosts, run, local: 'vishrog', update: true });
  assert.equal(await updateAttempts(transientCounter), 2, 'transient error still retries after 1 hour');
});
