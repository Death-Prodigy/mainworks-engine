import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { loopPanesRegistry } from '../src/model/loop-presence.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { bridgeTerminals } from '../src/master/terminal-bridge.js';
import type { SessionReader, TerminalStream, terminalStream } from '../src/master/terminal-session.js';
import type { Principal } from '../src/model.js';
import { listen } from './helpers/http-server.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { lifecycle } from './helpers/work-lifecycle.js';

let engine: Engine;
useTestStore('master_ux_pane_load_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });
const thousandLines = Array.from({ length: 1000 }, (_, i) => `earlier line ${String(i).padStart(4, '0')}\n`).join('');
const initialMaster = () => ({ master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' });

function inProcessHerdrStream(stateFile: string, getLogFile: () => string): typeof terminalStream {
  return (request, handlers, session, _instance, refreshMs = 1_000): TerminalStream => {
    let stopped = false, previous = '', pane: string | null | undefined, activePane: string | null = null;
    let cols = Number(request.cols) || 80, rows = Number(request.rows) || 24;
    const mode = request.control ? 'control' : 'observe';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const log = (entry: unknown) => { const file = getLogFile(); if (file) appendFileSync(file, `${JSON.stringify(entry)}\n`); };
    const emit = (value: unknown) => { if (!stopped) handlers.line(JSON.stringify(value)); };
    const frame = (text: string) => emit({ type: 'terminal.frame', seq: 0, encoding: 'ansi', width: cols, height: rows, full: false, bytes: Buffer.from(text).toString('base64') });
    const readState = async () => { try { return JSON.parse(await readFile(stateFile, 'utf8')); } catch { return {}; } };
    const refresh = async () => {
      try {
        const current = request.master && session ? await session() : { pane: request.pane, account: null, runtime: null, state: request.pane ? 'unknown' : 'absent' };
        if (stopped) return;
        const serialized = JSON.stringify(current);
        if (serialized !== previous) { emit({ type: previous ? 'session' : 'hello', session: current, pane: current.pane, mode }); previous = serialized; }
        if (pane !== current.pane) {
          if (activePane) { log({ mode, pane: activePane, detached: true }); activePane = null; }
          pane = current.pane;
          if (pane) {
            const state = await readState();
            if (stopped) return;
            if (pane !== 'w1:returned') {
              emit({ type: 'scrollback', data: state.gap ? `${thousandLines}${state.gap}\r\n` : thousandLines });
            }
            activePane = pane;
            const master = state.master ?? { account: 'master-agent', runtime: 'claude', agentName: 'master' };
            emit({ type: 'session', session: { pane, account: master.account ?? null, runtime: master.runtime ?? null, state: state.status ?? 'working', since: state.since ?? null } });
            frame(`\x1b[?2004hscreen of ${pane}\r\n`);
          }
        }
      } catch (error) { if (!stopped) handlers.exit(error instanceof Error ? error.message : String(error)); }
      if (!stopped && request.master) timer = setTimeout(refresh, refreshMs);
    };
    void refresh();
    return {
      send: (command: any) => {
        if (command.type === 'terminal.resize') { cols = Number(command.cols); rows = Number(command.rows); }
        if (command.type === 'terminal.release') { stopped = true; clearTimeout(timer); }
      },
      end: () => {
        stopped = true;
        clearTimeout(timer);
        activePane = null;
        return Promise.resolve();
      },
    };
  };
}

// GY-4265: master-page-ux-pane-change-under-load fired dropTerminals() without awaiting it and
// immediately asserted data-terminal="control" (which was already true before the drop). When the
// second drop-terminals request landed slightly later, the spec advanced to w1:returned before the
// terminal had even dropped and reconnected, so the drop tore down the socket during the w1:returned
// assertion. This seam delays the second drop-terminals by 150 ms (idle timer, no host load) and
// asserts the spec waits for both the drop and the reconnect while pane is still null.
test('unit:master-page-ux-pane-change-under-load-pinned — spec waits for the second drop-terminals and reconnect before advancing to w1:returned', async () => {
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
  ];

  const site = await temporaryDirectory('master-ux-load-pin');
  const stateFile = join(site, 'master.daemon.json');
  await writeFile(stateFile, JSON.stringify(initialMaster()));
  let logFile = join(site, 'herdr-0.log');
  const http = server(engine, principals);
  const sockets = new Set<Duplex>();
  let drops = 0;
  let paneAtSecondDrop: string | null | undefined = 'not-observed';
  let paneAtReconnectAfterSecondDrop: string | null | undefined = 'not-observed';
  const readPane = async (): Promise<string | null> => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    return state.master?.pane ?? null;
  };
  http.on('upgrade', (req, socket) => {
    if (!req.url?.startsWith('/api/terminal?')) return;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (drops === 2 && paneAtReconnectAfterSecondDrop === 'not-observed') {
      void readPane().then(pane => { if (paneAtReconnectAfterSecondDrop === 'not-observed') paneAtReconnectAfterSecondDrop = pane; });
    }
  });
  const { url, close } = await listen(http);
  const readSession: SessionReader = async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const master = state.master ?? {};
    return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
  };
  const openStream = inProcessHerdrStream(stateFile, () => logFile);
  const bridgeStopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, openStream));

  const { url: controlUrl, close: closeControl } = await listen(async (req, res) => {
    const match = req.url?.match(/^\/slot\/0\/(reset|drop-terminals)$/);
    if (!match || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (match[1] === 'drop-terminals') {
      drops++;
      if (drops === 2) {
        // Seam: delay the second drop-terminals by 150 ms so an unawaited drop or a premature
        // data-terminal="control" check advances to w1:returned before the drop happens.
        await new Promise(resolve => setTimeout(resolve, 150));
        paneAtSecondDrop = await readPane();
      }
      for (const socket of sockets) socket.destroy();
    } else {
      for (const socket of sockets) socket.destroy();
      logFile = String(JSON.parse(raw).logFile);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });

  try {
    const finished = await runTests({
      browser: true,
      args: ['--config', 'tests/browser/playwright.config.ts', '--workers=1', 'master-page-ux-pane-change-under-load'],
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
    assert.equal(drops, 2, 'both drop-terminals calls must reach the control server');
    assert.equal(paneAtSecondDrop, null, 'second drop-terminals must execute before the spec saves w1:returned');
    assert.equal(paneAtReconnectAfterSecondDrop, null, 'terminal must reconnect after the second drop before the spec saves w1:returned');
  } finally {
    await closeControl();
    bridgeStopping.abort();
    for (const socket of sockets) socket.destroy();
    await close();
  }
});
