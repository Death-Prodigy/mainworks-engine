import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('master_ux_hello_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

// GY-4583: trial-4mvbzux4 failed at spec line 107: control was still reconnecting.
// The reconnect's hello is asynchronous even after its WebSocket upgrade succeeds.
// Hold that one response beyond the unchanged 5 s DOM assertion, without host load.
test('unit:master-page-ux-pane-change-under-load-pinned — waits for the reconnect hello before asserting control', async () => {
  await ensureDashboardBuilt(process.cwd());
  let held = 0;
  const shared = await startMasterUxServers(engine, {
    tempPrefix: 'master-ux-hello-pin',
    streamOptions: {
      skipScrollbackPanes: new Set(['w1:returned']),
      beforeHello: async pane => {
        if (pane !== null) return;
        held++;
        await new Promise(resolve => setTimeout(resolve, 6_000));
      },
    },
  });
  try {
    const finished = await runTests({
      browser: true,
      args: ['--config', 'tests/browser/playwright.config.ts', '--workers=1', 'master-page-ux-pane-change-under-load'],
      environment: {
        ...process.env,
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: '1',
      },
      stdio: 'pipe',
    });
    assert.equal(held, 1, 'hold exactly the null-pane reconnect hello');
    assert.equal(finished.code, 0, `late reconnect hello failed:\n${finished.stderr}\n${finished.stdout}`);
    assert.equal(shared.drops(), 2, 'the full offline, pane-change and return workload ran');
  } finally {
    await shared.close();
  }
});
