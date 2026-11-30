import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { loopPanesRegistry } from '../src/model/loop-presence.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { bridgeTerminals } from '../src/master/terminal-bridge.js';
import type { SessionReader } from '../src/master/terminal-session.js';
import type { Principal } from '../src/model.js';
import { listen } from './helpers/http-server.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { createInProcessHerdrStream } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('master_ux_flakes_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });
const initialMaster = () => ({ master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' });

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
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
  const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const coordinator: Principal = { id: 'executor-a', role: 'coordinator' };
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const item = await lifecycle(engine, operator, { type: 'chore', title: 'Watch a worker', criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] }, { claim: worker });
  await engine.execute(coordinator, 'session', item.id, { id: 'worker-1', kind: 'implementation', runtime: 'claude', host: 'host-1', workspace: 'w1', agentName: 'work-claude',
    pane: 'w1:worker', attach: 'herdr pane attach w1:worker --workspace w1', subject: `${item.key}: Watch a worker`, state: 'running', observed: 'working', observedAt: new Date().toISOString() }, randomUUID());

  const principals = [
    { ...operator, token: 'test-human-operator' } as any,
    { id: 'watcher', role: 'reader', team: 'viewer', token: 'test-reader' } as any,
    { ...worker, token: 'test-worker' } as any,
    { ...coordinator, token: 'test-coordinator' } as any,
    { id: 'install-a', role: 'reporter', token: 'test-install-a' },
  ];

  const site = await temporaryDirectory('master-ux-stable-pin');
  const stateFile = join(site, 'master.daemon.json');
  await writeFile(stateFile, JSON.stringify(initialMaster()));
  let logFile = join(site, 'herdr-0.log');
  const http = server(engine, principals);
  const sockets = new Set<Duplex>();
  let drops = 0;
  let paneAtThirdDrop: string | null | undefined = 'not-observed';
  let paneAtReconnectAfterThirdDrop: string | null | undefined = 'not-observed';
  const readPane = async (): Promise<string | null> => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    return state.master?.pane ?? null;
  };
  http.on('upgrade', (req, socket) => {
    if (!req.url?.startsWith('/api/terminal?')) return;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (drops === 3 && paneAtReconnectAfterThirdDrop === 'not-observed') {
      void readPane().then(pane => { if (paneAtReconnectAfterThirdDrop === 'not-observed') paneAtReconnectAfterThirdDrop = pane; });
    }
  });
  const { url, close } = await listen(http);
  const readSession: SessionReader = async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const master = state.master ?? {};
    return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
  };
  const streams = createInProcessHerdrStream(stateFile, () => logFile);
  const bridgeStopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, streams.open));

  const { url: controlUrl, close: closeControl } = await listen(async (req, res) => {
    const match = req.url?.match(/^\/slot\/0\/(reset|drop-terminals)$/);
    if (!match || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (match[1] === 'drop-terminals') {
      drops++;
      if (drops === 3) {
        // Seam: delay the 3rd drop-terminals by 150 ms so an unawaited drop or a stale
        // data-terminal="control" check advances to w1:returned before the drop happens.
        await new Promise(resolve => setTimeout(resolve, 150));
        paneAtThirdDrop = await readPane();
      }
      for (const socket of sockets) socket.destroy();
    } else {
      await streams.endAll();
      for (const socket of sockets) socket.destroy();
      logFile = String(JSON.parse(raw).logFile);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });

  try {
    const finished = await runTests({
      browser: true,
      args: ['--workers=1', '-g', 'e2e:master-page-ux', 'browser-tests/master-page-ux.spec.ts'],
      environment: {
        ...process.env,
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: JSON.stringify({ controlUrl, slots: [{ site, url }] }),
        MASTER_UX_REPEAT: '1',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `spec failed:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    assert.equal(drops, 3, 'all three drop-terminals calls must reach the control server');
    assert.equal(paneAtThirdDrop, null, 'third drop-terminals must execute before the spec saves w1:returned');
    assert.equal(paneAtReconnectAfterThirdDrop, null, 'terminal must reconnect after the third drop before the spec saves w1:returned');
  } finally {
    await closeControl();
    bridgeStopping.abort();
    await streams.endAll();
    for (const socket of sockets) socket.destroy();
    await close();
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
