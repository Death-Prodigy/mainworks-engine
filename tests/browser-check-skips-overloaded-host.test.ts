import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { cgroupBrowserWorkers } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { withEnv } from './helpers/env.js';

// GY-4529: In the burst trials after GY-4482 (GY-4496 seq 4612138, GY-4503 seq 4613102 and 4615838,
// plus GY-4482 seq 4594852 and GY-4495), browser-tests/ ran on omarchypc-compute (32 cores) via a
// whole-remote trial whose load was only checked once at checkout, and cgroupBrowserWorkers() handed
// Playwright --workers=32 inside the uncapped-memory container, driving load to 40.87–139.47 on 32 cores.

async function seedDynamicHostLoad(root: string, name: string, cores: number, initialLoad: string) {
  const bin = join(root, 'hosts', name, 'bin');
  const loadFile = join(root, 'loadavg');
  const currentLoadFile = join(root, 'hosts', name, 'current-load');
  await writeFile(currentLoadFile, `${initialLoad}\n`);
  await writeFile(join(bin, 'nproc'), `#!/bin/sh\necho ${cores}\n`);
  await chmod(join(bin, 'nproc'), 0o755);
  await writeFile(
    join(bin, 'cut'),
    `#!/bin/sh\nfor arg; do\n  if [ "$arg" = ${JSON.stringify(loadFile)} ]; then\n    cat ${JSON.stringify(currentLoadFile)}\n    exit 0\n  fi\ndone\nexec /usr/bin/cut "$@"\n`,
  );
  await chmod(join(bin, 'cut'), 0o755);
  return {
    setLoad: async (load: string) => { await writeFile(currentLoadFile, `${load}\n`); },
  };
}

function browserCheckRepoConfig() {
  return JSON.stringify({
    delivery: {
      mergeGate: {
        perCandidate: [],
        preMerge: [
          {
            check: 'browser-tests/',
            command: 'node scripts/browser-check.mjs',
            source: 'script',
            reason: 'Dashboard changes run the browser suite',
            paths: ['web/'],
          },
          {
            check: 'test',
            command: 'node scripts/tests.mjs',
            source: 'script',
            reason: 'fixture',
            selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' },
          },
        ],
      },
    },
  });
}

test('integration:browser-check-skips-overloaded-host — browser-tests/ avoids a remote trial host whose load exceeds its cores after checkout, and runs there when healthy', { timeout: 120_000 }, async () => {
  const image = 'mainworks-trial:browser-overloaded-fixture';
  const hosts = await shardHosts('browser-check-overloaded', ['omarchy'], { [image]: `sha256:${'4529'.repeat(16)}` });
  const loadControl = await seedDynamicHostLoad(hosts.root, 'omarchy', 32, '2.00');
  const markerDir = await temporaryDirectory('browser-check-markers');
  const remoteMarker = join(markerDir, 'ran-where.txt');

  const files = ['tests/a.test.ts'];
  const { root, sha } = await shardRepository('browser-check-overloaded-repo', files, {
    'graphyard.json': browserCheckRepoConfig(),
    'web/main.tsx': 'export const ok = true;\n',
    'scripts/browser-check.mjs': `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(remoteMarker)}, process.cwd() + '\\n');\nconsole.log('browser-check ok');\n`,
  });

  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    if (command === 'node' && (args[0] === 'scripts/tests.mjs' || args[0] === 'scripts/browser-check.mjs')) {
      return defaultChildRun(command, args, { ...options, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  // Case 1: omarchy starts healthy at checkout (load 2 on 32 cores), then spikes to load 50.41 before browser-tests/.
  const overloadedTimings: string[] = [];
  let spiked = false;
  await withEnv({ GRAPHYARD_TRIAL_IMAGE: image }, async () => {
    const result = await runTrial({
      root,
      base: await temporaryDirectory('browser-overloaded-base'),
      mergeSha: sha,
      changedFiles: ['web/main.tsx', ...files],
      timeoutMs: 90_000,
      cores: 4,
      run,
      retries: 0,
      trialHost: 'gy-compute@omarchy',
      onStep: step => {
        if (!spiked && step.startsWith('build on omarchy')) {
          spiked = true;
          void loadControl.setLoad('50.41');
        }
      },
      onTiming: step => overloadedTimings.push(step),
    });

    assert.equal(result.build, 'pass', result.logTail);
    assert.equal(result.checks?.['browser-tests/'], 'pass', result.logTail);
    assert.ok(
      overloadedTimings.includes('tests: browser-tests/'),
      `browser-tests/ must fall back locally when omarchy is overloaded, timings: ${JSON.stringify(overloadedTimings)}`,
    );
    assert.ok(
      !overloadedTimings.includes('tests: browser-tests/ on omarchy'),
      `browser-tests/ must NOT run on overloaded omarchy, timings: ${JSON.stringify(overloadedTimings)}`,
    );
    assert.ok(
      overloadedTimings.some(step => /placement: skipped omarchy.*overloaded.*50\.41.*32/i.test(step)),
      `placement skip must name omarchy and its load 50.41 on 32 cores, timings: ${JSON.stringify(overloadedTimings)}`,
    );
    const ranWhere = (await readFile(remoteMarker, 'utf8')).trim().split('\n');
    assert.equal(ranWhere.length, 1);
    assert.ok(!ranWhere[0]!.includes(hosts.home('omarchy')), `browser-check must not have executed inside omarchy home: ${ranWhere[0]}`);
  });

  // Case 2 (inverse): when omarchy stays healthy (load 2.00 on 32 cores), browser-tests/ runs on omarchy.
  await loadControl.setLoad('2.00');
  const healthyTimings: string[] = [];
  await withEnv({ GRAPHYARD_TRIAL_IMAGE: image }, async () => {
    const result = await runTrial({
      root,
      base: await temporaryDirectory('browser-healthy-base'),
      mergeSha: sha,
      changedFiles: ['web/main.tsx', ...files],
      timeoutMs: 90_000,
      cores: 4,
      run,
      retries: 0,
      trialHost: 'gy-compute@omarchy',
      onTiming: step => healthyTimings.push(step),
    });

    assert.equal(result.build, 'pass', result.logTail);
    assert.equal(result.checks?.['browser-tests/'], 'pass', result.logTail);
    assert.ok(
      healthyTimings.includes('tests: browser-tests/ on omarchy'),
      `healthy omarchy should run browser-tests/ remotely, timings: ${JSON.stringify(healthyTimings)}`,
    );
  });
});

test('unit:cgroup-browser-workers-bounded — uncapped-memory 32-core container caps Playwright workers instead of spawning 32 browsers', () => {
  const readFrom = (entries: Record<string, string>) => (path: string) => {
    if (!(path in entries)) throw new Error(`ENOENT: ${path}`);
    return entries[path]!;
  };

  const omarchy32 = cgroupBrowserWorkers(readFrom({
    '/sys/fs/cgroup/memory.max': 'max\n',
    '/sys/fs/cgroup/cpu.max': '3200000 100000\n',
  }));
  assert.ok(omarchy32 !== null && omarchy32 <= 8, `expected <= 8 browser workers on 32-core uncapped-memory container, got ${omarchy32}`);

  const local8 = cgroupBrowserWorkers(readFrom({
    '/sys/fs/cgroup/memory.max': 'max\n',
    '/sys/fs/cgroup/cpu.max': '800000 100000\n',
  }));
  assert.equal(local8, 4, '8-core uncapped-memory container gets half its CPU quota (4 workers)');

  const memoryCapped = cgroupBrowserWorkers(readFrom({
    '/sys/fs/cgroup/memory.max': String(Math.floor(2.6 * 2 ** 30)) + '\n',
    '/sys/fs/cgroup/cpu.max': '3200000 100000\n',
  }));
  assert.equal(memoryCapped, 2, '2.6 GiB memory-capped container still caps at 2 workers');

  const unconstrained = cgroupBrowserWorkers(readFrom({
    '/sys/fs/cgroup/memory.max': 'max\n',
    '/sys/fs/cgroup/cpu.max': 'max 100000\n',
  }));
  assert.equal(unconstrained, null, 'unconstrained host returns null');
});
