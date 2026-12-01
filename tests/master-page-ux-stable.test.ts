import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { boundedMasterUxWorkers, startMasterUxServers } from './helpers/master-ux-harness.js';

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
const bound = boundedMasterUxWorkers();
const playwrightWorkers = bound.workers;

let engine: Engine;
useTestStore('master_ux', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

// GY-3731: e2e:master-page-ux failed merge trials and batch gates on changes that never touched the
// Lead page: "Expected: ArrayContaining [...] Received: []" at the native-input step — no typed key
// reached the pane. The pane mounts hidden under the Conversation tab; when its hello lands before
// the spec switches to #master/live, its focus() finds a hidden element and the keys go to the page
// body. The spec now focuses the pane as a user does and waits for it. This proof runs the spec 20
// times across parallel workers; any failing run fails it.
test('unit:master-page-ux-stable — master-page-ux passes 20 of 20 runs on parallel workers', async () => {
  // Reuse the already-built dashboard bundle, skip the unused vite preview server (GY-3818), and
  // share one started Postgres/Engine server with in-process terminal streams across workers (GY-3856).
  await ensureDashboardBuilt(process.cwd());
  const shared = await startMasterUxServers(engine, { count: playwrightWorkers, tempPrefix: 'master-ux' });
  const restoreAffinity = bound.pin();
  try {
    const finished = await runTests({
      browser: true,
      args: [`--workers=${playwrightWorkers}`, 'browser-tests/master-page-ux.spec.ts'],
      environment: {
        ...process.env,
        PLAYWRIGHT_WORKERS: String(playwrightWorkers),
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: process.env.MASTER_UX_REPEAT || '20',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `a run of master-page-ux failed; 20 of 20 must pass:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    // GY-4450: 95.6 s in trials went to Chromium booting the dashboard for each of the 40 runs; a
    // worker signs in and loads it once, and each run only remounts the Lead page.
    assert.ok(shared.boots() <= playwrightWorkers, `the dashboard booted ${shared.boots()} times for ${playwrightWorkers} workers; each worker loads it once`);
  } finally {
    restoreAffinity();
    await shared.close();
  }
});
