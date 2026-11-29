import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildRun } from '../src/child-runner.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { writeDaemonState, emptyDaemonState } from '../src/daemon/state.js';
import { hostShimVerbs } from '../src/host-shim.js';
import { readHostReadings, readHosts } from '../src/hosts.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { slotsDirectoryVariable, writeMachines } from '../src/master/verification-slots.js';
import { recordRemoteShardRun } from '../src/merge-writer/remote-shards.js';
import { encodeLoopHosts, loopHosts } from '../src/model/loop-presence.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4245 AC-1: With two factories using one build machine, lead status shows that machine once,
// naming both factories, and never shows a host add instruction for a listed machine.

const proof = 'e2e:workers-shows-shared-machine-once';
const target = 'gy-compute@shared-box';
const olderVerbs = hostShimVerbs.filter(v => v !== 'run-e2e:1').join(' ');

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

test(`${proof} — shared machine list groups two factories per machine, lead status shows it once naming both factories and drops host add prompts`, async () => {
  const dir = await temporaryDirectory('workers-shared-machine-status');
  const configHome = join(dir, 'config');
  const heavyDir = join(dir, 'heavy-jobs');
  const root = join(dir, 'repo');
  await mkdir(join(configHome, 'machine'), { recursive: true });
  await mkdir(root, { recursive: true });

  // Two factory entries in the shared machine list pointing to the same build machine.
  const file = join(configHome, 'machine', 'hosts.json');
  await writeFile(file, JSON.stringify([
    { target, addedAt: '2026-11-28T00:00:00.000Z', login: 'vish@shared-box', sessions: 2, factory: 'factory-alpha' },
    { target, addedAt: '2026-11-28T01:00:00.000Z', login: 'vish@shared-box', sessions: 2, factory: 'factory-beta' },
  ]));

  const listed = await readHosts(file);
  assert.equal(listed.length, 1, 'readHosts groups duplicate entries for the same build machine into one record');
  assert.deepEqual(listed[0]!.factories, ['factory-alpha', 'factory-beta']);

  const run: ChildRun = async (command, args) => {
    if (command === 'sh') return probeOutput('a'.repeat(64), hostShimVerbs.join(' '));
    if (command === 'ssh' && args.includes('-G')) return 'user vish\nhostname shared-box\nport 22\n';
    if (command === 'ssh') return probeOutput('1'.repeat(64), olderVerbs);
    return '';
  };

  const readings = await readHostReadings([], { file, knownHosts: join(configHome, 'machine', 'known_hosts'), run, local: 'lead-host' });
  const remoteReadings = readings.filter(reading => !reading.local);
  assert.equal(remoteReadings.length, 1, 'readHostReadings produces one reading for the shared machine');
  assert.deepEqual(remoteReadings[0]!.factories, ['factory-alpha', 'factory-beta']);

  // Loop header round-trip preserves factories and deduplicates if duplicates ever arrive.
  const encoded = encodeLoopHosts([...readings, { ...remoteReadings[0]!, factories: ['factory-beta'] }]);
  const decoded = loopHosts(encoded)!;
  const decodedRemote = decoded.filter(h => !h.local);
  assert.equal(decodedRemote.length, 1, 'loopHosts deduplicates shared machine');
  assert.deepEqual(decodedRemote[0]!.factories, ['factory-alpha', 'factory-beta']);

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
  await withEnv({ GRAPHYARD_CONFIG_HOME: configHome, [slotsDirectoryVariable]: heavyDir }, async () => {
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
    assert.ok(boxLines[0]!.includes('factory-alpha') && boxLines[0]!.includes('factory-beta'), `machine line names both factories: ${boxLines[0]}`);

    // 2. remoteShards.hosts shows shared-box once, naming both factories.
    assert.ok(report.remoteShards, 'remoteShards is populated');
    const shardHosts = report.remoteShards.hosts.filter((h: { name: string }) => h.name.includes('shared-box'));
    assert.equal(shardHosts.length, 1, `expected one remoteShards host for shared-box, got: ${JSON.stringify(report.remoteShards.hosts)}`);
    assert.deepEqual((shardHosts[0] as { factories?: string[] }).factories, ['factory-alpha', 'factory-beta']);

    // 3. builderSessions shows shared-box once.
    const builderHosts = report.builderSessions.hosts.filter((h: { host: string }) => h.host.includes('shared-box'));
    assert.equal(builderHosts.length, 1, `expected one builderSessions host for shared-box, got: ${JSON.stringify(report.builderSessions.hosts)}`);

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
