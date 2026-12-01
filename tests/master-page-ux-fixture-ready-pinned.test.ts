import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
let engine: Engine;
useTestStore('master_ux_fixture_ready', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

/** Delays the first request matching `pathname` by `delayMs` via an idle timer (no CPU load). */
function delayFirstRequest(http: Server, pathname: string, delayMs: number): { count: () => number } {
  const listeners = http.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => void>;
  http.removeAllListeners('request');
  let delayed = 0;
  http.on('request', (req, res) => {
    const reqPath = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (reqPath !== pathname || delayed > 0) {
      for (const listener of listeners) listener(req, res);
      return;
    }
    delayed++;
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      for (const listener of listeners) listener(req, res);
    }, delayMs);
    res.on('close', () => clearTimeout(timer));
  });
  return { count: () => delayed };
}

// GY-4423: tests/master-page-ux-stable.test.ts flaked 10 times in 24 h on its server fixture
// timing out at 15 s waiting for the Lead heading (browser-tests/master-page-ux.spec.ts:96).
// After page.goto('/#sign-in=...&master'), the SPA must complete POST /api/sign-in, GET /api/status,
// and GET /api/work-snapshot + /api/board before calling setStatus() and rendering <h1>Lead</h1>.
// Under 4 parallel Chromium workers sharing one Postgres/Node server, those startup responses can
// exceed 15 s (even though LoginPage's VERIFY_TIMEOUT_MS is 30 s). This seam delays the first
// /api/work-snapshot response by 16 s via an idle timer (no host load, no lengthened timeouts) so
// base tip fails deterministically on every run while the fixed fixture waits for the server's
// ready responses before asserting the Lead heading.
test('unit:master-page-ux-fixture-ready-pinned — server fixture waits on the server ready signal before looking for the Lead heading and keeps all assertions', async () => {
  const specSource = await readFile(resolve('browser-tests/master-page-ux.spec.ts'), 'utf8');
  assert.match(specSource, /const settled = \{ timeout: 15_000 \};/, 'settled timeout must not be lengthened');
  assert.match(specSource, /const fastPoll = \{ intervals: \[50\] \};/, 'fastPoll interval must not be lengthened');
  assert.match(specSource, /test\.setTimeout\(60_000\);/, 'test timeout must not be lengthened');
  assert.match(specSource, /await gotoDashboardReady\(page, `\$\{url\}\/#sign-in=\$\{code\}&master`\);\n\s*await expect\(page\.getByRole\('heading', \{ name: 'Lead', exact: true \}\)\)\.toBeVisible\(\{ timeout: 15_000 \}\);/, 'server fixture Lead heading assertion and timeout must be kept');

  await ensureDashboardBuilt(process.cwd());
  let seam!: { count: () => number };
  const shared = await startMasterUxServers(engine, {
    tempPrefix: 'master-ux-ready-pin',
    onServer: http => { seam = delayFirstRequest(http, '/api/work-snapshot', 16_000); },
  });

  try {
    const finished = await runTests({
      browser: true,
      args: ['--workers=1', '-g', 'e2e:master-page-phone', 'browser-tests/master-page-ux.spec.ts'],
      environment: {
        ...process.env,
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: '1',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `server fixture failed when initial ready signal was delayed by 16 s (seam count=${seam.count()}):\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    assert.equal(seam.count(), 1, 'the test seam must have delayed the initial /api/work-snapshot ready signal');
  } finally {
    await shared.close();
  }
});
