import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { delayApiResponses, startMasterUxServers } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('master_ux_pane_load', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });
// w1:returned sends its opening live frame without a scrollback snapshot to prove the live terminal
// replaces the previous pane's history on the first frame after a pane change or dropped terminal.
const skipScrollbackPanes = new Set(['w1:returned']);
// GY-4420: inject fixed idle-timer delays into API and terminal responses instead of generating
// real CPU load across parallel browsers so pane-change assertions are independent of host load.
const apiResponseDelayMs = 40;
const terminalResponseDelayMs = 40;
const terminalFirstFrameDelayMs = 40;

// GY-4602: pane-change-replaces-screen-pinned forces the viewport/write race once.
// Keep this full browser workload and every assertion, without twenty retries.
test('integration:master-page-ux-pane-change-under-load — pane changes and drop-terminals replace the terminal screen under injected slow responses', async () => {
  await ensureDashboardBuilt(process.cwd());
  const shared = await startMasterUxServers(engine, {
    count: 1,
    tempPrefix: 'master-ux-load',
    onServer: http => delayApiResponses(http, apiResponseDelayMs),
    streamOptions: {
      skipScrollbackPanes,
      delayEmitMs: terminalResponseDelayMs,
      delayFirstFrameMs: () => terminalFirstFrameDelayMs,
    },
  });
  try {
    const finished = await runTests({
      browser: true,
      args: ['--config', 'tests/browser/playwright.config.ts', '--workers=1', 'master-page-ux-pane-change-under-load'],
      environment: {
        ...process.env,
        PLAYWRIGHT_WORKERS: '1',
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: '1',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `pane-change under load failed:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
  } finally {
    await shared.close();
  }
});
