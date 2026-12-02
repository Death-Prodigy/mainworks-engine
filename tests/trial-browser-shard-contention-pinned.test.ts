import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import * as remoteShards from '../src/merge-writer/remote-shards.js';
import { HostDroppedError, isLoadTestFile, runShardsOnHosts, type HostReading, type PlacedHost } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { withEnv } from './helpers/env.js';

// GY-4574: Five browser-driving checks failed together in GY-4568's full-suite merge trial on
// c2e20897a79e (trial-aat1qlmr on gy-compute) and passed on rerun:
//   - tests/master-page-ux-pane-change-under-load.test.ts (loadTestFiles)
//   - tests/live-terminal-reconnects-pinned.test.ts (chromium.launch, unisolated)
//   - tests/owner-relayed-answer.test.ts (chromium.launch, unisolated)
//   - tests/human-decisions-pinned.test.ts (4 Playwright workers, unisolated)
//   - tests/master-page-ux-load-bounded.test.ts (spawns master-page-ux-stable.test.ts, unisolated)
//
// Cause: only two browser test files were in loadTestFiles, so the other ~24 browser-launching
// test files landed at the head of separate regular shards and launched simultaneously on one
// machine alongside a load shard, starving Chromium into 5 s Playwright timeouts.

const proof = 'unit:trial-pinned';
const reading = (name: string, cores: number, busy = 0): HostReading => ({ name, cores, busy, steal: 0, celsius: 60, limit: 92, away: false });

interface RunRecord {
  machine: string;
  files: string[];
  startedAt: number;
  finishedAt: number;
}

const maxConcurrentOnMachine = (records: readonly RunRecord[], machine: string): number => {
  const events: { at: number; delta: number }[] = [];
  for (const r of records) {
    if (r.machine !== machine) continue;
    events.push({ at: r.startedAt, delta: 1 }, { at: r.finishedAt, delta: -1 });
  }
  // End events before start events at the exact same millisecond.
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  let active = 0, peak = 0;
  for (const event of events) {
    active += event.delta;
    if (active > peak) peak = active;
  }
  return peak;
};

test(`${proof} — a trial never overlaps load-marked browser tests with each other or with single-browser shards on one machine, and caps concurrent browser shards per machine`, { timeout: 120_000 }, async () => {
  const image = 'mainworks-trial:browser-shard-cap';
  const hosts = await shardHosts('browser-shard-cap-trial', ['box-a'], { [image]: `sha256:${'cd34'.repeat(16)}` });
  const loadBrowserFiles = [
    'tests/master-page-ux-pane-change-under-load.test.ts',
    'tests/human-decisions-pinned.test.ts',
    'tests/master-page-ux-load-bounded.test.ts',
  ];
  const singleBrowserFiles = [
    'tests/live-terminal-reconnects-pinned.test.ts',
    'tests/owner-relayed-answer.test.ts',
    'tests/signin-session-survives-restart.test.ts',
    'tests/browser-extra-a.test.ts',
  ];
  const regularFiles = [
    'tests/regular-a.test.ts',
    'tests/regular-b.test.ts',
    'tests/regular-c.test.ts',
    'tests/regular-d.test.ts',
  ];
  const files = [...loadBrowserFiles, ...singleBrowserFiles, ...regularFiles];
  const logFile = join(hosts.root, 'shard-runs.jsonl');

  const extraFiles: Record<string, string> = {
    'tests/master-page-ux-pane-change-under-load.test.ts': "runTests({ browser: true, args: ['pane'] });\n",
    'tests/human-decisions-pinned.test.ts': "runTests({ browser: true, args: ['--workers=2'] });\n",
    'tests/master-page-ux-load-bounded.test.ts': "const files = ['tests/master-page-ux-stable.test.ts'];\n",
    'tests/live-terminal-reconnects-pinned.test.ts': "const browser = await chromium.launch();\n",
    'tests/owner-relayed-answer.test.ts': "const browser = await chromium.launch();\n",
    'tests/signin-session-survives-restart.test.ts': "runTests({ browser: true, args: ['signin'] });\n",
    'tests/browser-extra-a.test.ts': "const browser = await chromium.launch();\n",
    'scripts/select.mjs': `console.log(process.argv.slice(2).join('\\n'));\n`,
    'scripts/tests.mjs': `import { readFileSync, appendFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const machine = process.cwd().includes('/.graphyard/runs/') ? 'gy-compute@box-a' : 'local';
const list = readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean);
const startedAt = Date.now();
await new Promise(resolve => setTimeout(resolve, 200));
const finishedAt = Date.now();
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ machine, files: list, startedAt, finishedAt }) + '\\n');
for (const file of list) appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: finishedAt - startedAt }) + '\\n');
`,
  };

  const { root, sha } = await shardRepository('browser-shard-cap-repo', files, extraFiles);

  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  await withEnv({ GRAPHYARD_TRIAL_IMAGE: image }, async () => {
    const result = await runTrial({
      root,
      base: await temporaryDirectory('browser-shard-cap-base'),
      mergeSha: sha,
      changedFiles: files,
      timeoutMs: 90_000,
      cores: 8,
      trialHost: 'gy-compute@box-a',
      run,
      retries: 0,
      remote: { hosts: ['gy-compute@box-a'], read: async () => [reading('local', 8, 0), reading('gy-compute@box-a', 8, 0)] },
    });
    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual({ passed: result.tests.passed, failed: result.tests.failed }, { passed: files.length, failed: [] }, result.logTail);
  });

  const records: RunRecord[] = (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const loadSet = new Set(loadBrowserFiles);
  const browserSet = new Set(singleBrowserFiles);

  // Every load and browser file must run in its own shard (never packed together in one shard).
  for (const record of records) {
    const sensitive = record.files.filter(file => loadSet.has(file) || browserSet.has(file));
    assert.ok(sensitive.length <= 1, `browser/load files shared one shard on ${record.machine}: ${sensitive.join(', ')}`);
  }

  // No load-marked file may overlap with another load-marked file OR a browser shard on the same machine.
  const loadRuns = records.flatMap(record => record.files.filter(file => loadSet.has(file)).map(file => ({ ...record, file })));
  const browserRuns = records.flatMap(record => record.files.filter(file => browserSet.has(file)).map(file => ({ ...record, file })));
  assert.equal(loadRuns.length, loadBrowserFiles.length);
  assert.equal(browserRuns.length, singleBrowserFiles.length);

  for (let i = 0; i < loadRuns.length; i++) {
    for (let j = i + 1; j < loadRuns.length; j++) {
      const a = loadRuns[i]!, b = loadRuns[j]!;
      if (a.machine !== b.machine) continue;
      assert.equal(a.startedAt < b.finishedAt && b.startedAt < a.finishedAt, false,
        `load shards overlapped on ${a.machine}: ${a.file} vs ${b.file}`);
    }
    for (const b of browserRuns) {
      const a = loadRuns[i]!;
      if (a.machine !== b.machine) continue;
      assert.equal(a.startedAt < b.finishedAt && b.startedAt < a.finishedAt, false,
        `load shard overlapped with browser shard on ${a.machine}: ${a.file} vs ${b.file}`);
    }
  }

  // Single-browser shards must never exceed maxBrowserShardsPerHost (2) concurrently on one machine.
  const cap = (remoteShards as { maxBrowserShardsPerHost?: number }).maxBrowserShardsPerHost ?? 2;
  for (const machine of new Set(browserRuns.map(r => r.machine))) {
    const peak = maxConcurrentOnMachine(browserRuns, machine);
    assert.ok(peak <= cap, `browser shards exceeded cap ${cap} on ${machine}: saw ${peak} concurrent`);
  }

  // Regular (non-load, non-browser) files still share the machine concurrently.
  const regularRuns = records.filter(record => record.files.some(file => !loadSet.has(file) && !browserSet.has(file)));
  assert.ok(regularRuns.length > 0, 'regular shards ran');
  const peakRegular = Math.max(...[...new Set(regularRuns.map(r => r.machine))].map(m => maxConcurrentOnMachine(regularRuns, m)));
  assert.ok(peakRegular >= 2, `regular shards should still run concurrently on a host, saw peak ${peakRegular}`);
});

test(`${proof} — all five GY-4574 files in this repository are classified as load or browser tests, and dropped browser shards re-queue without exceeding the cap`, async () => {
  const isBrowser = (remoteShards as { isBrowserTestFile?: (file: string, text: string) => boolean }).isBrowserTestFile;
  assert.equal(typeof isBrowser, 'function', 'isBrowserTestFile must be exported from remote-shards');

  // Verify the actual repository files from GY-4574's flake burst.
  for (const file of [
    'tests/master-page-ux-pane-change-under-load.test.ts',
    'tests/human-decisions-pinned.test.ts',
    'tests/master-page-ux-load-bounded.test.ts',
  ]) {
    assert.equal(isLoadTestFile(file), true, `${file} must be in loadTestFiles`);
  }
  for (const file of [
    'tests/live-terminal-reconnects-pinned.test.ts',
    'tests/owner-relayed-answer.test.ts',
  ]) {
    const text = await readFile(join(process.cwd(), file), 'utf8');
    assert.equal(isBrowser!(file, text), true, `${file} must be recognized by isBrowserTestFile`);
  }

  // Re-queue on drop: 1 load shard + 3 browser shards + 2 regular shards across 2 hosts;
  // remote drops its first browser shard and it re-queues locally without exceeding cap or overlapping load.
  const hosts: PlacedHost<string>[] = [
    { name: 'local', room: 6, reading: reading('local', 8, 0) },
    { name: 'box', remote: 'box', room: 6, reading: reading('box', 8, 0) },
  ];
  const active = new Map<string, { load: number; browser: number }>([
    ['local', { load: 0, browser: 0 }],
    ['box', { load: 0, browser: 0 }],
  ]);
  let droppedOnce = false;
  const result = await runShardsOnHosts({
    count: 6,
    hosts,
    breadth: 1,
    load: [true, false, false, false, false, false],
    browser: [false, true, true, true, false, false],
    run: async (host, index) => {
      const state = active.get(host.name)!;
      if (index === 0) {
        assert.equal(state.load, 0, `load shard overlapped load on ${host.name}`);
        assert.equal(state.browser, 0, `load shard overlapped browser on ${host.name}`);
        state.load++;
      } else if (index >= 1 && index <= 3) {
        assert.equal(state.load, 0, `browser shard ${index} overlapped load on ${host.name}`);
        assert.ok(state.browser < 2, `browser shard ${index} exceeded cap 2 on ${host.name}`);
        state.browser++;
      }
      try {
        await new Promise(resolve => setTimeout(resolve, 40));
        if (host.remote === 'box' && index >= 1 && index <= 3 && !droppedOnce) {
          droppedOnce = true;
          throw new HostDroppedError('box', 'connection reset');
        }
      } finally {
        if (index === 0) state.load--;
        else if (index >= 1 && index <= 3) state.browser--;
      }
    },
  } as Parameters<typeof runShardsOnHosts<string>>[0] & { browser: readonly boolean[] });
  assert.deepEqual(result.dropped, ['box']);
  assert.equal(result.ran.length, 6);
});
