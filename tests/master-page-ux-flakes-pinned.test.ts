import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('master_ux_flakes_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

// GY-4369 pin 1 (tests/master-page-ux-stable.test.ts):
// Recorded failures: trial-5a7onx25 (browser-tests/master-page-ux.spec.ts:216 timed out expecting
// "screen of w1:returned" while .xterm-rows still showed "screen of w1:replacement"), trial-r7hydirz
// and trial-hwyr4ms4 (line 212 timed out with data-terminal="reconnecting").
// In browser-tests/master-page-ux.spec.ts, the 3rd drop-terminals at line 211 (while pane is null)
// was fire-and-forget (`void fetch(...)` in shared-server mode) and line 212 immediately asserted
// data-terminal="control" (already true before the drop) without waiting for f.reconnects to reach 3.
// This seam delays the 3rd drop-terminals by 150 ms (idle timer, no host load) and asserts the spec
// waits for both the 3rd drop and its reconnect while pane is still null before saving w1:returned.
test('unit:master-page-ux-flakes-pinned — master-page-ux waits for the third drop-terminals and reconnect before advancing to w1:returned', async () => {
  await ensureDashboardBuilt(process.cwd());
  let paneAtThirdDrop: string | null | undefined = 'not-observed';
  let paneAtReconnectAfterThirdDrop: string | null | undefined = 'not-observed';

  const shared = await startMasterUxServers(engine, {
    tempPrefix: 'master-ux-stable-pin',
    onTerminalUpgrade: ({ drops, readPane }) => {
      if (drops === 3 && paneAtReconnectAfterThirdDrop === 'not-observed') {
        void readPane().then(pane => { if (paneAtReconnectAfterThirdDrop === 'not-observed') paneAtReconnectAfterThirdDrop = pane; });
      }
    },
    beforeDropTerminals: async ({ drops, readPane }) => {
      if (drops === 3) {
        // Seam: delay the 3rd drop-terminals by 150 ms so an unawaited drop or a stale
        // data-terminal="control" check advances to w1:returned before the drop happens.
        await new Promise(resolve => setTimeout(resolve, 150));
        paneAtThirdDrop = await readPane();
      }
    },
  });

  try {
    const finished = await runTests({
      browser: true,
      args: ['--workers=1', '-g', 'e2e:master-page-ux', 'browser-tests/master-page-ux.spec.ts'],
      environment: {
        ...process.env,
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: '1',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `spec failed:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    assert.equal(shared.drops(), 3, 'all three drop-terminals calls must reach the control server');
    assert.equal(paneAtThirdDrop, null, 'third drop-terminals must execute before the spec saves w1:returned');
    assert.equal(paneAtReconnectAfterThirdDrop, null, 'terminal must reconnect after the third drop before the spec saves w1:returned');
  } finally {
    await shared.close();
  }
});

// GY-4369 pin 2 (tests/master-page-ux-late-screen.test.ts):
// Recorded failure: trial-hj5mdpu7 (browser-tests/master-page-ux.spec.ts:205 timed out expecting
// "screen of w1:replacement" while .xterm-rows still showed "screen of w1:master").
// tests/master-page-ux-late-screen.test.ts spawned cold herdr.cjs subprocesses (plus an unused
// Vite webServer) and injected a 600 ms Atomics.wait into every `herdr.cjs terminal` spawn —
// including w1:replacement — instead of only delaying the reconnect's w1:master live frame in-process.
// This seam slows a `herdr.cjs pane read w1:replacement` subprocess (idle sleep, no host load) so
// the base tip's subprocess + global Atomics.wait path deterministically hits the exact line 205
// timeout, while the fixed in-process late-screen test never spawns herdr.cjs for w1:replacement.
test('unit:master-page-ux-flakes-pinned — master-page-ux-late-screen delays only the reconnect live frame in-process without spawning herdr.cjs for w1:replacement', async () => {
  const seam = join(await temporaryDirectory('late-screen-seam'), 'seam.cjs');
  await writeFile(seam, `
if (/herdr\\.cjs$/.test(process.argv[1] ?? '') && process.argv[2] === 'pane' && process.argv[3] === 'read' && process.argv[4] === 'w1:replacement') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4800);
}
`);
  const finished = await runTests({
    args: ['tests/master-page-ux-late-screen.test.ts'],
    environment: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${seam}`.trim(),
    },
    stdio: 'pipe',
  });
  assert.equal(finished.code, 0, `master-page-ux-late-screen failed under the w1:replacement herdr.cjs seam:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
});
