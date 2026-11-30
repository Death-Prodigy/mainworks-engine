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

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
const playwrightWorkers = 1;
const initialMaster = () => ({ master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' });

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

  const site = await temporaryDirectory('late-screen');
  const stateFile = join(site, 'master.daemon.json');
  await writeFile(stateFile, JSON.stringify(initialMaster()));
  let logFile = join(site, 'herdr-0.log');
  const http = server(engine, principals);
  const sockets = new Set<Duplex>();
  http.on('upgrade', (req, socket) => { if (req.url?.startsWith('/api/terminal?')) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); } });
  const { url, close } = await listen(http);
  const readSession: SessionReader = async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const master = state.master ?? {};
    return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
  };
  let drops = 0;
  // Delay only the reconnect after drop #1 (when drops === 1) for w1:master so scrollback lands
  // before the live frame without delaying unrelated pane changes (w1:replacement, w1:returned).
  const streams = createInProcessHerdrStream(stateFile, () => logFile, {
    delayFirstFrameMs: pane => (pane === 'w1:master' && drops === 1 ? 600 : 0),
  });
  const bridgeStopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, streams.open));

  const { url: controlUrl, close: closeControl } = await listen(async (req, res) => {
    const match = req.url?.match(/^\/slot\/0\/(reset|drop-terminals)$/);
    if (!match || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (match[1] === 'drop-terminals') {
      drops++;
      if (drops === 2) await new Promise(resolve => setTimeout(resolve, 1200));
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
      args: [`--workers=${playwrightWorkers}`, '-g', 'e2e:master-page-ux', 'browser-tests/master-page-ux.spec.ts'],
      stdio: 'pipe',
      environment: {
        ...process.env,
        PLAYWRIGHT_WORKERS: String(playwrightWorkers),
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: JSON.stringify({ controlUrl, slots: [{ site, url }] }),
        MASTER_UX_REPEAT: '1',
      },
    });
    assert.equal(finished.code, 0, `master-page-ux failed with a late live screen:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
  } finally {
    await closeControl();
    bridgeStopping.abort();
    await streams.endAll();
    for (const socket of sockets) socket.destroy();
    await close();
  }
});
