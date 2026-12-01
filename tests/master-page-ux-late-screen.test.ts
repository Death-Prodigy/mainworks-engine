import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
const playwrightWorkers = 1;

let engine: Engine;
useTestStore('master_ux_late_screen', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

// GY-3813 / GY-4369: the spec went offline between the reconnect's history and its live screen.
// Chromium holds a WebSocket frame that arrives while offline and the dropped socket's close behind
// it, so the page never reconnected ("Expected: 2 Received: 1"). This seam delays only the
// reconnect's w1:master opening live screen past scrollback (600 ms) and delays the offline drop
// past that screen (1200 ms) in-process — no unused Vite webServer, no cold herdr.cjs subprocesses,
// and no delay injected into unrelated pane changes like w1:replacement.
test('unit:master-page-ux-stable-pinned — master-page-ux passes when a reconnect live screen arrives after its history', async () => {
  await ensureDashboardBuilt(process.cwd());
  let drops = 0;
  // Delay only the reconnect after drop #1 (when drops === 1) for w1:master so scrollback lands
  // before the live frame without delaying unrelated pane changes (w1:replacement, w1:returned).
  const shared = await startMasterUxServers(engine, {
    tempPrefix: 'late-screen',
    streamOptions: {
      delayFirstFrameMs: pane => (pane === 'w1:master' && drops === 1 ? 600 : 0),
    },
    beforeDropTerminals: async ({ drops: count }) => {
      drops = count;
      if (count === 2) await new Promise(resolve => setTimeout(resolve, 1200));
    },
  });

  try {
    const finished = await runTests({
      browser: true,
      args: [`--workers=${playwrightWorkers}`, '-g', 'e2e:master-page-ux', 'browser-tests/master-page-ux.spec.ts'],
      stdio: 'pipe',
      environment: {
        ...process.env,
        PLAYWRIGHT_WORKERS: String(playwrightWorkers),
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: '1',
      },
    });
    assert.equal(finished.code, 0, `master-page-ux failed with a late live screen:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
  } finally {
    await shared.close();
  }
});
