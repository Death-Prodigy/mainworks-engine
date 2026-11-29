import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildRun } from '../src/child-runner.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { writeDaemonState, emptyDaemonState } from '../src/daemon/state.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { addHost, readHostReadings, readHosts, setHostSessions } from '../src/hosts.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { slotsDirectoryVariable, writeMachines } from '../src/master/verification-slots.js';
import { recordRemoteShardRun } from '../src/merge-writer/remote-shards.js';
import { encodeLoopHosts, loopHosts } from '../src/model/loop-presence.js';
import { withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4245 AC-1: With two factories using one build machine, lead status shows that machine once,
// naming both factories, and never shows a host add instruction for a listed machine.

const proof = 'e2e:workers-shows-shared-machine-once';
const target = 'gy-compute@shared-box';
const olderVerbs = hostShimVerbs.filter(v => v !== 'run-e2e:1' && v !== 'run-session:1').join(' ');

const probeOutput = (shim: string, verbs: string) => [
  `shim ${shim}`,
  `verbs ${verbs}`,
  'user 1001 gy-compute',
  'compose 2.30.0',
  'cores 16',
  'load 2.00',
  'temp-median 54',
  'cpu 100 0 100 800 0 0 0 0 0 0',
  'runs 1',
].join('\n');

test(`${proof} — two real factories record themselves on the shared machine list, lead status shows it once naming both factories and drops host add prompts`, async () => {
  const dir = await temporaryDirectory('workers-shared-machine-status');
  const configHome = join(dir, 'config');
  const heavyDir = join(dir, 'heavy-jobs');
  const { root } = await gitRepo({ root: join(dir, 'repo'), files: { 'base.txt': 'base' } });
  await mkdir(join(configHome, 'machine'), { recursive: true });

  const file = join(configHome, 'machine', 'hosts.json');
  const knownHosts = join(configHome, 'machine', 'known_hosts');

  const currentRun: ChildRun = async (command, args) => {
    if (command === 'sh') return probeOutput(hostShimDigest, hostShimVerbs.join(' '));
    if (command === 'ssh' && args.includes('-G')) return 'user vish\nhostname shared-box\nport 22\n';
    if (command === 'ssh' && args.includes('echo mainworks-plain-shell')) return '';
    if (command === 'ssh') return probeOutput(hostShimDigest, hostShimVerbs.join(' '));
    return '';
  };

  // Factory A adds the shared build machine and opens it to 2 sessions.
  const added = await addHost(target, { file, knownHosts, run: currentRun, factory: 'owner/factory-alpha' });
  assert.equal(added.added, true, 'factory A adds the shared build machine');
  await setHostSessions(target, 2, { file, run: currentRun });

  // Factory B uses the same shared machine list with no host add; its loop probes an older helper lacking run-session and run-e2e.
  const olderRun: ChildRun = async (command, args) => {
    if (command === 'sh') return probeOutput(hostShimDigest, hostShimVerbs.join(' '));
    if (command === 'ssh' && args.includes('-G')) return 'user vish\nhostname shared-box\nport 22\n';
    if (command === 'ssh') return probeOutput('1'.repeat(64), olderVerbs);
    return '';
  };

  const readings = await readHostReadings([], { file, knownHosts, run: olderRun, local: 'lead-host', factory: 'owner/factory-beta' });
  const listed = await readHosts(file);
  assert.equal(listed.length, 1, 'shared machine list holds one record for the shared build machine');
  assert.deepEqual(listed[0]!.factories, ['owner/factory-alpha', 'owner/factory-beta'], 'both factories are recorded on the shared machine');

  const remoteReadings = readings.filter(reading => !reading.local);
  assert.equal(remoteReadings.length, 1, 'readHostReadings produces one reading for the shared machine');
  assert.deepEqual(remoteReadings[0]!.factories, ['owner/factory-alpha', 'owner/factory-beta']);
  assert.ok(remoteReadings[0]!.takesNone, 'older helper lacking run-session produces a takesNone reason');

  // Loop header round-trip preserves factories and deduplicates if duplicates ever arrive.
  const encoded = encodeLoopHosts([...readings, { ...remoteReadings[0]!, factories: ['owner/factory-beta'] }]);
  const decoded = loopHosts(encoded)!;
  const decodedRemote = decoded.filter(h => !h.local);
  assert.equal(decodedRemote.length, 1, 'loopHosts deduplicates shared machine');
  assert.deepEqual(decodedRemote[0]!.factories, ['owner/factory-alpha', 'owner/factory-beta']);

  // Write machines.json and daemon state with the reading, plus a remote shard run so remoteShards is populated.
  writeMachines(heavyDir, readings.map(reading => ({
    name: reading.host,
    local: reading.local,
    away: reading.away,
    cores: reading.cores,
    busy: reading.busy ?? null,
    celsius: reading.celsius,
    ...(reading.factories?.length ? { factories: reading.factories } : {}),
  })));
  recordRemoteShardRun(root, {
    at: '2026-11-29T10:00:00.000Z',
    host: 'lead-host',
    shards: 4,
    remote: 4,
    wallMs: 5_000,
    queuedWhileIdle: 0,
    celsius: 54,
    hosts: [{ name: target, away: false, celsius: 54, freeCores: 14 }],
  });

  const master = {
    url: 'http://127.0.0.1:5',
    repository: 'owner/factory-alpha',
    credentialFile: join(dir, 'coordinator.token'),
    hostId: 'lead-host',
    baseBranch: 'main',
    workers: [],
    run: { intervalSeconds: 30 },
  } as unknown as MasterConfig;
  await withEnv({ MAINWORKS_CONFIG_HOME: configHome, GRAPHYARD_CONFIG_HOME: undefined, [slotsDirectoryVariable]: heavyDir }, async () => {
    const state = emptyDaemonState(master);
    state.hosts = readings as typeof state.hosts;
    await writeDaemonState(master, state);

    const report = await masterStatusReport(
      root,
      master,
      async path => path === 'work-snapshot' ? { work: [], now: '2026-11-29T11:00:00.000Z' } : {},
      async () => '',
    );

    // 1. heavyJobs.machines shows shared-box once, naming both factories.
    const boxLines = report.heavyJobs.machines.filter((line: string) => line.includes('shared-box'));
    assert.equal(boxLines.length, 1, `expected one machine line for shared-box, got: ${JSON.stringify(report.heavyJobs.machines)}`);
    assert.ok(boxLines[0]!.includes('owner/factory-alpha') && boxLines[0]!.includes('owner/factory-beta'), `machine line names both factories: ${boxLines[0]}`);

    // 2. remoteShards.hosts shows shared-box once, naming both factories.
    assert.ok(report.remoteShards, 'remoteShards is populated');
    const shardHosts = report.remoteShards.hosts.filter((h: { name: string }) => h.name.includes('shared-box'));
    assert.equal(shardHosts.length, 1, `expected one remoteShards host for shared-box, got: ${JSON.stringify(report.remoteShards.hosts)}`);
    assert.deepEqual((shardHosts[0] as { factories?: string[] }).factories, ['owner/factory-alpha', 'owner/factory-beta']);

    // 3. builderSessions shows shared-box once, carries takesNone without a host add prompt.
    const builderHosts = report.builderSessions.hosts.filter((h: { host: string }) => h.host.includes('shared-box'));
    assert.equal(builderHosts.length, 1, `expected one builderSessions host for shared-box, got: ${JSON.stringify(report.builderSessions.hosts)}`);
    assert.ok(builderHosts[0]!.takesNone?.includes('takes no sessions'), `builderSessions keeps the takesNone reason: ${builderHosts[0]!.takesNone}`);

    // 4. Nowhere in lead status (attention, heavyJobs, remoteShards, builderSessions) is a host add instruction shown for the listed machine.
    const serialized = JSON.stringify({
      attention: report.attention,
      heavyJobs: report.heavyJobs,
      remoteShards: report.remoteShards,
      builderSessions: report.builderSessions,
    });
    assert.doesNotMatch(serialized, /host add/i, `lead status must never ask for host add on a listed machine: ${serialized}`);
  });
});

test(`${proof} — recordHost merges factories across calls for the same machine and reads MAINWORKS_REPOSITORY when factory is omitted`, async () => {
  const dir = await temporaryDirectory('workers-shared-machine-record');
  const file = join(dir, 'hosts.json');
  const knownHosts = join(dir, 'known_hosts');
  const run: ChildRun = async (command, args) => {
    if (command === 'ssh' && args.includes('-G')) return 'user vish\nhostname shared-box\nport 22\n';
    if (command === 'ssh-keyscan') return 'shared-box ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISharedBoxHostKey12345678901234567890123456\n';
    if (command === 'ssh' && args.includes('echo mainworks-plain-shell')) return '';
    return probeOutput(hostShimDigest, hostShimVerbs.join(' '));
  };
  await withEnv({ MAINWORKS_REPOSITORY: 'owner/factory-one' }, async () => {
    const first = await addHost(target, { file, knownHosts, run });
    assert.equal(first.added, true);
  });
  const second = await addHost(`${target}:2222`, { file, knownHosts, run, factory: 'owner/factory-two' });
  assert.equal(second.added, false);
  const listed = await readHosts(file);
  assert.equal(listed.length, 1, 'same machine under another port keeps one entry');
  assert.deepEqual(listed[0]!.factories, ['owner/factory-one', 'owner/factory-two']);
});
