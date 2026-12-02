import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDashboardBuilt } from './helpers/run-tests.js';

// GY-4586: tests/browser-specs-stable-under-load.test.ts flaked 4 times in 6 h on
// browser-tests/dashboard.spec.ts (scenario retry and Publish timing out under CPU load).
// Root cause: after release(), clicking "Retry loading test cases", or clicking "Publish test case",
// the spec immediately ran default 5 s expect(...) assertions without waiting for the async
// /api/scenarios GET/POST responses (and post-publish re-read GET) to settle. Under load, when
// those responses take > 5 s, expect(...) times out.
//
// This test forces that racing order deterministically once through DASHBOARD_SCENARIO_DELAY_MS=5500
// (no CPU busy loops, no repeated runs) and verifies both scenario retry and Publish pass.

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

test('integration:dashboard-retry-publish-pinned — scenario retry and Publish wait on settled /api/scenarios responses past the 5 s expect timeout', { timeout: 120_000 }, async () => {
  const delayMs = 5500;
  const distDir = join(process.cwd(), 'dist');
  await ensureDashboardBuilt(process.cwd());
  const playwrightCli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
  const server = await startStaticServer(distDir);

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_WORKERS: '3',
    GRAPHYARD_BROWSER_DIST: distDir,
    GRAPHYARD_BROWSER_PORT: String(server.port),
    GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
    DASHBOARD_SCENARIO_DELAY_MS: String(delayMs),
  };
  delete environment.E2E_SCREENSHOTS_DIR;

  try {
    const result = await runPlaywright(
      playwrightCli,
      [
        'test',
        'browser-tests/dashboard.spec.ts',
        '--grep',
        'scenario loading, failure, retry and real empty library are distinct|a failed re-read keeps already-observed test cases visible and marks them stale|a failed re-read reports unknown contents instead of claiming an empty or shown library|a rejected publish never reports the library as unread or stale|a rejected publish leaves a confirmed empty library reported as empty|a publish error is not carried into the next form',
        '--reporter=line',
      ],
      environment,
    );
    const output = `${result.stdout}\n${result.stderr}`;
    for (const marker of [
      `dashboard-scenario-retry: delayed ${delayMs} ms`,
      `dashboard-scenario-publish: delayed ${delayMs} ms`,
    ]) {
      assert.match(output, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `expected seam marker "${marker}":\n${output}`);
    }
    assert.equal(result.code, 0, output);
    assert.match(result.stdout, /\b6 passed\b/, output);
  } finally {
    await server.close();
  }
});
