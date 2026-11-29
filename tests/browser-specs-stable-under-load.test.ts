import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { availableParallelism } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { cgroupBrowserWorkers, ensureDashboardBuilt } from './helpers/run-tests.js';

const staticContentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
};

/** Serves the built dashboard bundle from memory so Playwright does not spawn `vite preview` under CPU load. */
async function startStaticServer(distDir: string) {
  const root = resolve(distDir);
  const indexFile = join(root, 'index.html');
  const cache = new Map<string, { type: string; body: Buffer }>();
  const load = (file: string) => {
    let entry = cache.get(file);
    if (!entry) {
      entry = { type: staticContentTypes[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) };
      cache.set(file, entry);
    }
    return entry;
  };
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const candidate = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    const inRoot = candidate === root || candidate.startsWith(`${root}${sep}`);
    const file = inRoot && existsSync(candidate) && statSync(candidate).isFile() ? candidate : indexFile;
    const entry = load(file);
    res.writeHead(200, { 'content-type': entry.type });
    res.end(entry.body);
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok());
  });
  const port = (server.address() as { port: number }).port;
  const close = () => new Promise<void>(ok => { server.close(() => ok()); });
  return { port, close };
}

/** Spawns Playwright directly with core dumps disabled, returning its exit code and captured output. */
function runPlaywright(cliPath: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(done => {
    const child = spawn('/bin/sh', ['-c', 'ulimit -c 0 && exec "$@"', 'sh', process.execPath, cliPath, ...args], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    child.on('close', (status, signal) => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      done({ code: status ?? (signal ? 1 : 0), stdout, stderr });
    });
  });
}

/** Parses a Linux CPU list like "0-3,8,10-11" into individual CPU indices. */
function parseCpuList(list: string): number[] {
  const cpus: number[] = [];
  for (const part of list.trim().split(',')) {
    if (!part) continue;
    const [start, end] = part.split('-').map(Number);
    if (!Number.isInteger(start)) continue;
    for (let cpu = start; cpu <= (Number.isInteger(end) ? end : start); cpu++) cpus.push(cpu);
  }
  return cpus;
}

/** Reads the process's current allowed CPU list on Linux, or null elsewhere. */
function currentCpuList(): string | null {
  try {
    return readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

/** Pins this process (and the threads/children it spawns) to `cpuList`; call the returned function in `finally` to restore. */
function pinToCpus(cpuList: string | null, originalList: string | null): () => void {
  if (!cpuList || !originalList) return () => {};
  const result = spawnSync('taskset', ['-cp', cpuList, String(process.pid)], { stdio: 'ignore' });
  if (result.status !== 0) return () => {};
  return () => { spawnSync('taskset', ['-cp', originalList, String(process.pid)], { stdio: 'ignore' }); };
}

/** Starts `count` CPU busy loops; call the returned function in `finally` to stop them all. */
function startBusyLoops(count: number) {
  const workers = Array.from({ length: count }, () => new Worker('while (true) {}', { eval: true }));
  return () => Promise.allSettled(workers.map(worker => worker.terminate()));
}

test('integration:browser-specs-stable-under-load — dashboard.spec.ts and work-list.spec.ts wait on settled state and pass under bounded CPU load', async () => {
  const dashboardSpec = readFileSync(join(process.cwd(), 'browser-tests/dashboard.spec.ts'), 'utf8');
  const workListSpec = readFileSync(join(process.cwd(), 'browser-tests/work-list.spec.ts'), 'utf8');

  // Pin the trace-identified causes so this proof fails deterministically on the base tip:
  // 1. dashboard.spec.ts must not re-fetch /api/work-snapshot via page.evaluate inside /api/board's route handler.
  assert.doesNotMatch(dashboardSpec, /page\.evaluate\(\(\) => fetch\('\/api\/work-snapshot'/, 'dashboard.spec.ts serves /api/board from the observed snapshot instead of nested page.evaluate(fetch)');
  // 2. dashboard.spec.ts waits for the initial poll to settle before advancing the fake clock, and drives the history-poll test with page.clock rather than a real 5 s timer.
  const historyPollBody = dashboardSpec.split("test('polling retains loaded history when an event refresh fails'")[1]?.split('\n });')[0] ?? '';
  assert.match(historyPollBody, /page\.clock\.install\(\)/, 'history-poll test installs page.clock instead of waiting 5 s of real time');
  assert.match(historyPollBody, /nextPoll\(page\)/, 'history-poll test triggers the refresh deterministically with nextPoll');
  const connectionBody = dashboardSpec.split("test('connection loss labels stale data, recovers, and revoked sessions clear the dashboard'")[1]?.split('\n});')[0] ?? '';
  assert.match(connectionBody, /waitForPollSettled|initialPoll/, 'connection-loss test waits for the initial poll to settle before advancing the clock');
  // 3. work-list.spec.ts waits on the page's settled data/poll state instead of racing a 5 s default timeout against sign-in and background 5 s polls.
  assert.match(workListSpec, /page\.clock\.install\(/, 'work-list.spec.ts installs page.clock to control background 5 s polls');
  assert.match(workListSpec, /page\.clock\.pauseAt\(/, 'work-list.spec.ts pauses page.clock so background 5 s polls cannot fire mid-test');
  assert.match(workListSpec, /waitForPollSettled|initialPoll/, 'work-list.spec.ts waits for sign-in and the initial poll to settle before asserting');
  // 4. work-list.spec.ts must not install a running clock at `now` and then call pauseAt(now) — under CPU load the clock ticks past `now` and pauseAt throws "Cannot fast-forward to the past".
  assert.doesNotMatch(
    workListSpec,
    /page\.clock\.install\(\{\s*time:\s*(\w+)\s*\}\);\s*await\s+page\.clock\.pauseAt\(\1\)/,
    'work-list.spec.ts fixes or offsets the clock before pauseAt so a running clock cannot tick past the pauseAt target under load',
  );

  // Reuse the built dashboard bundle and serve it from memory before starting CPU load
  // so neither vite build, vite preview, nor nested Postgres/temp setup runs under contention.
  const distDir = join(process.cwd(), 'dist');
  await ensureDashboardBuilt(process.cwd());
  const playwrightCli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
  const server = await startStaticServer(distDir);

  // Bound the load and Playwright workers to at most 6 cores (and at most half the machine's cores
  // or the container's cgroup cap) so sibling trial shards are not starved while this test's own
  // workers still run under 100% load.
  const originalCpuList = currentCpuList();
  const allowedCpus = originalCpuList ? parseCpuList(originalCpuList) : [];
  const totalCpus = allowedCpus.length || availableParallelism();
  const cgroupCap = cgroupBrowserWorkers();
  const workerCount = Math.min(cgroupCap ?? 6, 6, Math.max(1, Math.floor(totalCpus / 2)));
  const pinnedCpuList = allowedCpus.length ? allowedCpus.slice(0, workerCount).join(',') : null;

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_WORKERS: String(workerCount),
    GRAPHYARD_BROWSER_DIST: distDir,
    GRAPHYARD_BROWSER_PORT: String(server.port),
    GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
  };
  delete environment.E2E_SCREENSHOTS_DIR;

  const restoreAffinity = pinToCpus(pinnedCpuList, originalCpuList);
  let stopLoops: (() => Promise<unknown>) | undefined;
  try {
    stopLoops = startBusyLoops(workerCount);
    const result = await runPlaywright(
      playwrightCli,
      ['test', 'browser-tests/work-list.spec.ts', 'browser-tests/dashboard.spec.ts'],
      environment,
    );
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const passed = Number(result.stdout.match(/\b(\d+) passed\b/)?.[1] ?? 0);
    assert.ok(passed >= 40, `expected at least 40 passed tests across both specs, got ${passed}:\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /\b\d+ failed\b/, 'no browser test failed under load');
  } finally {
    await stopLoops?.();
    restoreAffinity();
    await server.close();
  }
});
