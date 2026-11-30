import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import * as remoteShards from '../src/merge-writer/remote-shards.js';
import { HostDroppedError, runShardsOnHosts, type HostReading, type PlacedHost } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { withEnv } from './helpers/env.js';

// GY-4315: load-generating test files never run at the same time as another load-marked file on the
// same machine in a trial, while other test files still share machines as today.

const proof = 'integration:load-tests-never-share-a-machine';
const reading = (name: string, cores: number, busy = 0): HostReading => ({ name, cores, busy, steal: 0, celsius: 60, limit: 92, away: false });

interface RunRecord {
  machine: string;
  files: string[];
  startedAt: number;
  finishedAt: number;
}

test(`${proof} — a trial with three load-marked files and two machines never runs two load-marked files on one machine at overlapping times, while other files still share machines`, { timeout: 120_000 }, async () => {
  const image = 'mainworks-trial:load-placement';
  const hosts = await shardHosts('load-placement-trial', ['box-a'], { [image]: `sha256:${'ab12'.repeat(16)}` });
  const loadFiles = [
    'tests/master-page-ux-stable.test.ts',
    'tests/master-page-ux-pane-change-under-load.test.ts',
    'tests/events-retention-bounded.test.ts',
  ];
  const regularFiles = [
    'tests/regular-a.test.ts',
    'tests/regular-b.test.ts',
    'tests/regular-c.test.ts',
    'tests/regular-d.test.ts',
  ];
  const files = [...loadFiles, ...regularFiles];
  const logFile = join(hosts.root, 'shard-runs.jsonl');

  const { root, sha } = await shardRepository('load-placement-repo', files, {
    'scripts/tests.mjs': `import { readFileSync, appendFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const machine = process.cwd().includes('/.graphyard/runs/') ? 'gy-compute@box-a' : 'local';
const list = readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean);
const startedAt = Date.now();
await new Promise(resolve => setTimeout(resolve, 250));
const finishedAt = Date.now();
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ machine, files: list, startedAt, finishedAt }) + '\\n');
for (const file of list) appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: finishedAt - startedAt }) + '\\n');
`,
  });

  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  await withEnv({ GRAPHYARD_TRIAL_IMAGE: image }, async () => {
    const result = await runTrial({
      root,
      base: await temporaryDirectory('load-placement-base'),
      mergeSha: sha,
      changedFiles: files,
      timeoutMs: 90_000,
      cores: 4,
      run,
      retries: 0,
      remote: { hosts: ['gy-compute@box-a'], read: async () => [reading('local', 4, 0), reading('gy-compute@box-a', 4, 0)] },
    });
    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual({ passed: result.tests.passed, failed: result.tests.failed }, { passed: files.length, failed: [] }, result.logTail);
  });

  const records: RunRecord[] = (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const loadSet = new Set(loadFiles);

  // Every load-marked file must run in its own shard (never packed alongside another load-marked file).
  for (const record of records) {
    const inShard = record.files.filter(file => loadSet.has(file));
    assert.ok(inShard.length <= 1, `two load-marked files shared one shard on ${record.machine}: ${inShard.join(', ')}`);
  }

  // No two load-marked files may run on the same machine at overlapping times.
  const loadRuns = records.flatMap(record => record.files.filter(file => loadSet.has(file)).map(file => ({ ...record, file })));
  assert.equal(loadRuns.length, loadFiles.length, `expected all ${loadFiles.length} load-marked files to run`);
  for (let i = 0; i < loadRuns.length; i++) {
    for (let j = i + 1; j < loadRuns.length; j++) {
      const a = loadRuns[i]!, b = loadRuns[j]!;
      if (a.machine !== b.machine) continue;
      const overlaps = a.startedAt < b.finishedAt && b.startedAt < a.finishedAt;
      assert.equal(overlaps, false, `load-marked files overlapped on ${a.machine}: ${a.file} [${a.startedAt}..${a.finishedAt}] vs ${b.file} [${b.startedAt}..${b.finishedAt}]`);
    }
  }

  // Both machines should be used across the three load-marked files.
  const loadMachines = new Set(loadRuns.map(entry => entry.machine));
  assert.equal(loadMachines.size, 2, `expected load-marked files to use both machines, saw: ${[...loadMachines].join(', ')}`);

  // Other (non-load-marked) files still share a machine concurrently as today.
  const regularRuns = records.filter(record => record.files.some(file => !loadSet.has(file)));
  let regularSharedMachine = false;
  for (let i = 0; i < regularRuns.length; i++) {
    for (let j = i + 1; j < regularRuns.length; j++) {
      const a = regularRuns[i]!, b = regularRuns[j]!;
      if (a.machine === b.machine && a.startedAt < b.finishedAt && b.startedAt < a.finishedAt) regularSharedMachine = true;
    }
  }
  assert.equal(regularSharedMachine, true, `expected non-load-marked shards to still share a machine concurrently: ${JSON.stringify(regularRuns)}`);
});

test(`${proof} — a dropped host re-queues its load-marked shard without overlapping another load shard, regular shards are not head-of-line blocked, and every marked file exists`, async () => {
  const marked = (remoteShards as { loadTestFiles?: readonly string[] }).loadTestFiles;
  assert.ok(Array.isArray(marked) && marked.length > 0, 'loadTestFiles is declared as a non-empty list');
  for (const file of marked) {
    assert.ok(existsSync(join(process.cwd(), file)), `marked load test file exists: ${file}`);
  }
  for (const required of [
    'tests/master-page-ux-stable.test.ts',
    'tests/master-page-ux-pane-change-under-load.test.ts',
    'tests/events-retention-bounded.test.ts',
    'tests/locked-read-holds-under-db-load.test.ts',
  ]) {
    assert.ok(marked.includes(required), `03:19Z co-scheduled load test is marked: ${required}`);
  }

  const hosts: PlacedHost<string>[] = [
    { name: 'local', room: 4, reading: reading('local', 4, 0) },
    { name: 'box-a', remote: 'box-a', room: 4, reading: reading('box-a', 4, 0) },
  ];
  // Shards 0, 1, 2 are load-marked; shard 3 is regular.
  // box-a drops shard 0; shard 0 must re-queue and never overlap with shard 1 on local.
  // Meanwhile shard 3 (regular) must start immediately alongside load shards without waiting.
  const load = [true, true, true, false];
  const activeLoad = new Map<string, number>();
  let maxConcurrentLoadOnOneHost = 0;
  let regularRanAlongsideLoad = false;
  let droppedOnce = false;

  const result = await runShardsOnHosts({
    count: 4,
    hosts,
    breadth: 1,
    load,
    run: async (host, index) => {
      if (load[index]) {
        const next = (activeLoad.get(host.name) ?? 0) + 1;
        activeLoad.set(host.name, next);
        maxConcurrentLoadOnOneHost = Math.max(maxConcurrentLoadOnOneHost, next);
        try {
          if (index === 0 && host.name === 'box-a' && !droppedOnce) {
            droppedOnce = true;
            await new Promise(resolve => setTimeout(resolve, 20));
            throw new HostDroppedError('box-a', 'connection closed');
          }
          await new Promise(resolve => setTimeout(resolve, 40));
        } finally {
          activeLoad.set(host.name, (activeLoad.get(host.name) ?? 1) - 1);
        }
      } else {
        if ((activeLoad.get(host.name) ?? 0) > 0) regularRanAlongsideLoad = true;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
  } as Parameters<typeof runShardsOnHosts<string>>[0] & { load: readonly boolean[] });

  assert.equal(result.ran.length, 4);
  assert.deepEqual(result.dropped, ['box-a']);
  assert.equal(maxConcurrentLoadOnOneHost, 1, 'no two load-marked shards ever overlapped on one machine, even after a host drop');
  assert.equal(regularRanAlongsideLoad, true, 'regular shard ran alongside a load shard without being head-of-line blocked');
});
