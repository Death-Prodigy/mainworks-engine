import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { readRemoteShardRuns, runShardsOnHosts, type HostReading, type PlacedHost } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { hostShardRoom, slotsDirectoryVariable, writeMachines } from '../src/master/verification-slots.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { dockerCalls, shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { withEnv } from './helpers/env.js';

// GY-4447: Trial shard placement never starts a shard on a build machine whose 1-minute load
// exceeds its core count, whichever install caused the load; the trial's placement step names
// the machine skipped and its load; when every build machine is over, the shard runs on the
// Lead machine as today when the Lead machine is under its cores.

const proof = 'integration:placement-skips-overloaded-host';

async function seedHostLoad(root: string, name: string, cores: number, load: string) {
  const bin = join(root, 'hosts', name, 'bin');
  const loadFile = join(root, 'loadavg');
  await writeFile(join(bin, 'nproc'), `#!/bin/sh\necho ${cores}\n`);
  await chmod(join(bin, 'nproc'), 0o755);
  await writeFile(
    join(bin, 'cut'),
    `#!/bin/sh\nfor arg; do\n  if [ "$arg" = ${JSON.stringify(loadFile)} ]; then\n    echo ${load}\n    exit 0\n  fi\ndone\nexec /usr/bin/cut "$@"\n`,
  );
  await chmod(join(bin, 'cut'), 0o755);
}

test(`${proof} — skips a stand-in machine reporting load 74 on 32 cores (even with shares.json), places shards on the other machine, and names the skip in the placement step`, { timeout: 120_000 }, async () => {
  const image = 'mainworks-trial:overloaded-fixture';
  const hosts = await shardHosts('placement-skips-overloaded', ['overloaded', 'healthy'], { [image]: `sha256:${'4447'.repeat(16)}` });
  await seedHostLoad(hosts.root, 'overloaded', 32, '74.00');
  await seedHostLoad(hosts.root, 'healthy', 16, '2.00');
  // Shared host with per-install shares.json (the exact production shape that handed shards to an overloaded machine).
  await mkdir(join(hosts.home('overloaded'), '.graphyard'), { recursive: true });
  await writeFile(join(hosts.home('overloaded'), '.graphyard', 'shares.json'), JSON.stringify({
    host: 'overloaded',
    totals: { shards: 8, containers: 8, sessions: 4 },
    owner: { shards: 4, containers: 4, sessions: 2 },
    installs: {},
  }, null, 2));

  const files = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/d.test.ts'];
  const { root, sha } = await shardRepository('placement-overloaded-repo', files);
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  const timings: string[] = [];
  await withEnv({ GRAPHYARD_TRIAL_IMAGE: image }, async () => {
    const result = await runTrial({
      root,
      base: await temporaryDirectory('placement-overloaded-base'),
      mergeSha: sha,
      changedFiles: files,
      timeoutMs: 90_000,
      cores: 4,
      run,
      retries: 0,
      onTiming: step => timings.push(step),
      remote: { hosts: ['gy-compute@overloaded', 'gy-compute@healthy'] },
    });

    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual({ passed: result.tests.passed, failed: result.tests.failed }, { passed: files.length, failed: [] }, result.logTail);

    const shardSteps = timings.filter(step => /^tests: shard \d+/.test(step));
    assert.ok(shardSteps.length > 0, `expected shard timing steps: ${JSON.stringify(timings)}`);
    assert.ok(shardSteps.every(step => step.includes('gy-compute@healthy')), `every shard must run on healthy, got: ${JSON.stringify(shardSteps)}`);
    assert.ok(shardSteps.every(step => !step.includes('overloaded')), `no shard may run on overloaded, got: ${JSON.stringify(shardSteps)}`);
    assert.deepEqual(dockerCalls(hosts.state('overloaded')), [], 'overloaded host must not start any container');

    const placementStep = timings.find(step => step.startsWith('tests: ') && step.includes('lanes'));
    assert.ok(placementStep, `expected placement step in timings: ${JSON.stringify(timings)}`);
    assert.match(placementStep, /overloaded/i, `placement step must name the skipped machine: ${placementStep}`);
    assert.match(placementStep, /74\b.*32\b/, `placement step must name the skipped machine's load and cores: ${placementStep}`);

    const [record] = readRemoteShardRuns(root);
    const skippedHost = record?.hosts.find(entry => entry.name === 'gy-compute@overloaded');
    assert.match(skippedHost?.reason ?? '', /overloaded.*74.*32/i, `remote shard run must record overload reason: ${JSON.stringify(skippedHost)}`);
  });
});

test(`${proof} — when every build machine is over its cores, shards run on the Lead machine and both skips are named`, { timeout: 120_000 }, async () => {
  const image = 'mainworks-trial:all-overloaded-fixture';
  const hosts = await shardHosts('placement-all-overloaded', ['busy-a', 'busy-b'], { [image]: `sha256:${'4448'.repeat(16)}` });
  await seedHostLoad(hosts.root, 'busy-a', 32, '74.00');
  await seedHostLoad(hosts.root, 'busy-b', 16, '20.50');
  for (const name of ['busy-a', 'busy-b']) {
    await mkdir(join(hosts.home(name), '.graphyard'), { recursive: true });
    await writeFile(join(hosts.home(name), '.graphyard', 'shares.json'), JSON.stringify({
      host: name,
      totals: { shards: 8, containers: 8, sessions: 4 },
      owner: { shards: 4, containers: 4, sessions: 2 },
      installs: {},
    }, null, 2));
  }

  const files = ['tests/a.test.ts', 'tests/b.test.ts'];
  const { root, sha } = await shardRepository('placement-all-overloaded-repo', files);
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  const timings: string[] = [];
  await withEnv({ GRAPHYARD_TRIAL_IMAGE: image }, async () => {
    const result = await runTrial({
      root,
      base: await temporaryDirectory('placement-all-overloaded-base'),
      mergeSha: sha,
      changedFiles: files,
      timeoutMs: 90_000,
      cores: 4,
      run,
      retries: 0,
      onTiming: step => timings.push(step),
      remote: { hosts: ['gy-compute@busy-a', 'gy-compute@busy-b'] },
    });

    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual({ passed: result.tests.passed, failed: result.tests.failed }, { passed: files.length, failed: [] }, result.logTail);

    const shardSteps = timings.filter(step => /^tests: shard \d+/.test(step));
    assert.ok(shardSteps.length > 0, `expected shard timing steps: ${JSON.stringify(timings)}`);
    assert.ok(shardSteps.every(step => !step.includes(' on ')), `all shards must fall back to Lead machine: ${JSON.stringify(shardSteps)}`);
    assert.deepEqual(dockerCalls(hosts.state('busy-a')), [], 'busy-a must not start any container');
    assert.deepEqual(dockerCalls(hosts.state('busy-b')), [], 'busy-b must not start any container');

    const placementStep = timings.find(step => step.startsWith('tests: ') && step.includes('lanes'));
    assert.ok(placementStep, `expected placement step in timings: ${JSON.stringify(timings)}`);
    assert.match(placementStep, /busy-a.*74.*32/i, `placement step must name busy-a and its load: ${placementStep}`);
    assert.match(placementStep, /busy-b.*20\.5.*16/i, `placement step must name busy-b and its load: ${placementStep}`);
  });
});

test(`${proof} — runShardsOnHosts and hostShardRoom refuse an overloaded host even when shares.json grants room`, async () => {
  const dir = await temporaryDirectory('overloaded-shard-room');
  const slotsDir = join(dir, 'heavy-jobs');
  await mkdir(slotsDir, { recursive: true });
  writeMachines(slotsDir, [
    { name: 'lead', local: true, away: false, cores: 16, busy: 2, celsius: 55 },
    { name: 'gy-compute@omarchy', away: false, cores: 32, busy: 74, celsius: 60, share: { shards: 4, shardsTotal: 8, shardsOthers: 0 } },
    { name: 'gy-compute@steady', away: false, cores: 16, busy: 16, celsius: 60, share: { shards: 4, shardsTotal: 8, shardsOthers: 0 } },
  ]);
  await withEnv({ [slotsDirectoryVariable]: slotsDir }, async () => {
    assert.equal(hostShardRoom(slotsDir, 'gy-compute@omarchy'), 0, 'host with load 74 on 32 cores gets 0 shard room');
    assert.ok(hostShardRoom(slotsDir, 'gy-compute@steady') > 0, 'host at load == cores (not exceeding) keeps its share');
  });

  const reading = (name: string, cores: number, busy: number): HostReading => ({ name, cores, busy, steal: 0, celsius: 60, limit: 92, away: false });
  const hosts: PlacedHost<string>[] = [
    { name: 'lead', room: 4, reading: reading('lead', 16, 2) },
    { name: 'gy-compute@omarchy', remote: 'gy-compute@omarchy', room: 4, reading: reading('gy-compute@omarchy', 32, 74) },
    { name: 'gy-compute@healthy', remote: 'gy-compute@healthy', room: 4, reading: reading('gy-compute@healthy', 16, 2) },
  ];
  const placed = await runShardsOnHosts({ count: 4, hosts, breadth: 1, run: async () => {} });
  assert.deepEqual(placed.ran, ['gy-compute@healthy', 'gy-compute@healthy', 'gy-compute@healthy', 'gy-compute@healthy']);
});
