import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { dashboardScenarioCases } from '../browser-tests/dashboard-scenarios.js';

// GY-4586: tests/browser-specs-stable-under-load.test.ts flaked 4 times in 6 h on
// browser-tests/dashboard.spec.ts (scenario retry and Publish timing out under CPU load).
// Root cause: after release(), clicking "Retry loading test cases", or clicking "Publish test case",
// the spec immediately ran default 5 s expect(...) assertions without waiting for the async
// /api/scenarios GET/POST responses (and post-publish re-read GET) to settle.
//
// GY-4625: previously this file spawned @playwright/test/cli with 3 workers and
// DASHBOARD_SCENARIO_DELAY_MS=5500 across 14 /api/scenarios requests (27.5-33 s of idle setTimeout
// sleeps plus 3.7-9 s of Playwright CLI + 3-6 Chromium launches and eager signed-in.ts backend
// imports -> 36.7 s median in merge trials). Running the exact same 6 shared dashboardScenarioCases
// in-process on one Chromium browser with 6 isolated browser contexts, expect.configure({ timeout: 150 }),
// and delayMs=220 (> expect timeout) pins the exact same race under 4 s with every assertion kept.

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

test('integration:dashboard-retry-publish-pinned — scenario retry and Publish wait on settled /api/scenarios responses past the expect timeout', { timeout: 120_000 }, async () => {
  const expectTimeoutMs = 150;
  const delayMs = 220;
  const distDir = join(process.cwd(), 'dist');
  if (!existsSync(join(distDir, 'index.html'))) {
    const { ensureDashboardBuilt } = await import('./helpers/run-tests.js');
    await ensureDashboardBuilt(process.cwd());
  }
  const server = await startStaticServer(distDir);
  const browser = await chromium.launch({ headless: true });
  const pinnedExpect = expect.configure({ timeout: expectTimeoutMs });
  const markers = new Set<string>();

  try {
    let passed = 0;
    const outcomes = await Promise.allSettled(dashboardScenarioCases.map(async scenarioCase => {
      const context = await browser.newContext({ baseURL: `http://127.0.0.1:${server.port}`, reducedMotion: 'reduce' });
      try {
        const page = await context.newPage();
        await scenarioCase.run(page, {
          delayMs,
          expect: pinnedExpect,
          onDelay: message => { markers.add(message); },
        });
        passed++;
      } finally {
        await context.close();
      }
    }));
    const failed = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (failed.length) throw failed[0]!.reason;

    for (const marker of [
      `dashboard-scenario-retry: delayed ${delayMs} ms`,
      `dashboard-scenario-publish: delayed ${delayMs} ms`,
    ]) {
      assert.ok(markers.has(marker), `expected seam marker "${marker}", got: ${[...markers].join(', ')}`);
    }
    assert.equal(passed, 6, 'all 6 scenario retry and Publish cases must pass');
  } finally {
    await browser.close();
    await server.close();
  }
});
