import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('master_ux_pane_load_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

// GY-4265: master-page-ux-pane-change-under-load fired dropTerminals() without awaiting it and
// immediately asserted data-terminal="control" (which was already true before the drop). When the
// second drop-terminals request landed slightly later, the spec advanced to w1:returned before the
// terminal had even dropped and reconnected, so the drop tore down the socket during the w1:returned
// assertion. This seam delays the second drop-terminals by 150 ms (idle timer, no host load) and
// asserts the spec waits for both the drop and the reconnect while pane is still null.
test('unit:master-page-ux-pane-change-under-load-pinned — spec waits for the second drop-terminals and reconnect before advancing to w1:returned', async () => {
  await ensureDashboardBuilt(process.cwd());
  let held = 0;
  let paneAtSecondDrop: string | null | undefined = 'not-observed';
  let paneAtReconnectAfterSecondDrop: string | null | undefined = 'not-observed';

  const shared = await startMasterUxServers(engine, {
    tempPrefix: 'master-ux-load-pin',
    streamOptions: {
      skipScrollbackPanes: new Set(['w1:returned']),
      // GY-4583: hold only the reconnect hello beyond the unchanged 5 s DOM assertion.
      // The close event proves disconnection, not readiness of the new stream.
      beforeHello: async pane => {
        if (pane !== null) return;
        held++;
        await new Promise(resolve => setTimeout(resolve, 6_000));
      },
    },
    onTerminalUpgrade: ({ drops, readPane }) => {
      if (drops === 2 && paneAtReconnectAfterSecondDrop === 'not-observed') {
        void readPane().then(pane => { if (paneAtReconnectAfterSecondDrop === 'not-observed') paneAtReconnectAfterSecondDrop = pane; });
      }
    },
    beforeDropTerminals: async ({ drops, readPane }) => {
      if (drops === 2) {
        // Seam: delay the second drop-terminals by 150 ms so an unawaited drop or a premature
        // data-terminal="control" check advances to w1:returned before the drop happens.
        await new Promise(resolve => setTimeout(resolve, 150));
        paneAtSecondDrop = await readPane();
      }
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
    assert.equal(finished.code, 0, `spec failed:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    assert.equal(shared.drops(), 2, 'both drop-terminals calls must reach the control server');
    assert.equal(paneAtSecondDrop, null, 'second drop-terminals must execute before the spec saves w1:returned');
    assert.equal(paneAtReconnectAfterSecondDrop, null, 'terminal must reconnect after the second drop before the spec saves w1:returned');
  } finally {
    await shared.close();
  }
});
