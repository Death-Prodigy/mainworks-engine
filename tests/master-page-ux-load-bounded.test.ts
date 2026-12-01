import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDashboardBuilt } from './helpers/run-tests.js';

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
async function runNodeTestFile(file: string, env: NodeJS.ProcessEnv): Promise<{ code: number; durationMs: number; stdout: string; stderr: string }> {
  const startedAt = Date.now();
  const childEnv = { ...env };
  // Clear parent node:test runner context so the nested `node --test` actually executes the file.
  delete childEnv.NODE_TEST_CONTEXT;
  return await new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--test', file], {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', (code, signal) => {
      resolve({ code: code ?? (signal ? 1 : 0), durationMs: Date.now() - startedAt, stdout, stderr });
    });
  });
}

test('integration:master-page-ux-load-bounded — master-page-ux load tests bound cores to their browser workers and pass a bounded run', async () => {
  // GY-4420: master-page-ux-pane-change-under-load.test.ts now injects fixed API/terminal delays
  // on a single worker without generating CPU load; master-page-ux-stable.test.ts keeps bounded workers.
  const files = [
    'tests/master-page-ux-stable.test.ts',
  ] as const;

  const harnessSource = await readFile(join(process.cwd(), 'tests/helpers/master-ux-harness.ts'), 'utf8');
  assert.match(harnessSource, /taskset/, 'master-ux-harness pins CPU affinity with taskset');
  assert.match(harnessSource, /streams\.endAll\(\)/, 'master-ux-harness stops active in-process herdr streams synchronously on slot reset');

  for (const file of files) {
    const source = await readFile(join(process.cwd(), file), 'utf8');
    // Neither test may start synthetic busy-loop workers exceeding its browser workers or across all cores.
    assert.doesNotMatch(
      source,
      /startBusyLoops\([^)]*availableParallelism\(\)/,
      `${file} must never spin busy loops across every core of the machine`,
    );
    assert.doesNotMatch(
      source,
      /new\s+Worker\(/,
      `${file} must not spawn extra CPU load workers beyond its browser workers`,
    );
    assert.doesNotMatch(
      source,
      /const\s+workers\s*=\s*4\b/,
      `${file} must not hardcode workers = 4 ignoring PLAYWRIGHT_WORKERS, cgroup limits and CPU bounds`,
    );
    assert.match(source, /boundedMasterUxWorkers/, `${file} bounds workers and CPU affinity to its own cores`);
    assert.match(source, /PLAYWRIGHT_WORKERS:/, `${file} passes bounded PLAYWRIGHT_WORKERS to Playwright`);
    assert.match(source, /GRAPHYARD_BROWSER_DIST:/, `${file} reuses the built dashboard bundle`);
  }

  const harness = await import('./helpers/master-ux-harness.js') as Record<string, any>;
  assert.equal(typeof harness.boundedMasterUxWorkers, 'function', 'boundedMasterUxWorkers is exported from master-ux-harness');

  const on24 = harness.boundedMasterUxWorkers({ env: {}, cgroup: null, allowedCpus: Array.from({ length: 24 }, (_, i) => i) });
  assert.equal(on24.workers, 4, 'caps at 4 workers on a 24-core host');
  assert.equal(on24.pinnedCpus.length, 4, 'pins to at most 4 cores on a 24-core host');

  const on4 = harness.boundedMasterUxWorkers({ env: {}, cgroup: null, allowedCpus: [0, 1, 2, 3] });
  assert.equal(on4.workers, 2, 'caps at half the cores (2) on a 4-core host so sibling shards keep cores');
  assert.equal(on4.pinnedCpus.length, 2, 'pins to 2 cores on a 4-core host, never all 4');

  const on2 = harness.boundedMasterUxWorkers({ env: {}, cgroup: null, allowedCpus: [0, 1] });
  assert.equal(on2.workers, 1, 'caps at 1 worker on a 2-core host');
  assert.equal(on2.pinnedCpus.length, 1, 'pins to 1 core on a 2-core host, never both');

  const withEnv = harness.boundedMasterUxWorkers({ env: { PLAYWRIGHT_WORKERS: '2' }, cgroup: null, allowedCpus: Array.from({ length: 24 }, (_, i) => i) });
  assert.equal(withEnv.workers, 2, 'respects PLAYWRIGHT_WORKERS');
  assert.equal(withEnv.pinnedCpus.length, 2, 'pins only as many cores as browser workers');

  const withCgroup = harness.boundedMasterUxWorkers({ env: {}, cgroup: 2, allowedCpus: Array.from({ length: 24 }, (_, i) => i) });
  assert.equal(withCgroup.workers, 2, 'respects cgroupBrowserWorkers()');
  assert.equal(withCgroup.pinnedCpus.length, 2, 'pins only as many cores as cgroup-bounded browser workers');

  await ensureDashboardBuilt(process.cwd());
  const runEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // Exercise all 4 parallel workers in a single bounded run of each load test so the proof
    // stays under 30 s instead of repeating 10 times.
    MASTER_UX_REPEAT: process.env.MASTER_UX_BOUNDED_REPEAT ?? '4',
  };

  for (const file of files) {
    const result = await runNodeTestFile(file, runEnv);
    assert.equal(
      result.code,
      0,
      `${file} failed (${(result.durationMs / 1000).toFixed(1)} s):\n${result.stderr.slice(-2_000)}\n${result.stdout.slice(-3_000)}`,
    );
    assert.match(
      result.stdout,
      /pass [1-9]\d*/,
      `${file} must execute and pass at least one test:\n${result.stdout.slice(-2_000)}`,
    );
    assert.ok(
      result.durationMs < 60_000,
      `${file} took ${(result.durationMs / 1000).toFixed(1)} s (must stay under 60 s)`,
    );
  }
});
