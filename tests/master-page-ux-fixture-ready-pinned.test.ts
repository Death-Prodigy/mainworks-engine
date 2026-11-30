import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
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
let engine: Engine;
useTestStore('master_ux_fixture_ready', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });
const initialMaster = () => ({ master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' });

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

  const site = await temporaryDirectory('master-ux-ready-pin');
  const stateFile = join(site, 'master.daemon.json');
  await writeFile(stateFile, JSON.stringify(initialMaster()));
  let logFile = join(site, 'herdr-0.log');
  const http = server(engine, principals);
  const seam = delayFirstRequest(http, '/api/work-snapshot', 16_000);
  const sockets = new Set<Duplex>();
  http.on('upgrade', (req, socket) => {
    if (!req.url?.startsWith('/api/terminal?')) return;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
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
      args: ['--workers=1', '-g', 'e2e:master-page-phone', 'browser-tests/master-page-ux.spec.ts'],
      environment: {
        ...process.env,
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: JSON.stringify({ controlUrl, slots: [{ site, url }] }),
        MASTER_UX_REPEAT: '1',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `server fixture failed when initial ready signal was delayed by 16 s (seam count=${seam.count()}):\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    assert.equal(seam.count(), 1, 'the test seam must have delayed the initial /api/work-snapshot ready signal');
  } finally {
    await closeControl();
    bridgeStopping.abort();
    await streams.endAll();
    for (const socket of sockets) socket.destroy();
    await close();
  }
});
