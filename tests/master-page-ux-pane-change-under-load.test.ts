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
import { createInProcessHerdrStream, delayApiResponses } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('master_ux_pane_load', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });
const initialMaster = () => ({ master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' });
// w1:returned sends its opening live frame without a scrollback snapshot to prove the live terminal
// replaces the previous pane's history on the first frame after a pane change or dropped terminal.
const skipScrollbackPanes = new Set(['w1:returned']);
// GY-4420: inject fixed idle-timer delays into API and terminal responses instead of generating
// real CPU load across parallel browsers so pane-change assertions are independent of host load.
const apiResponseDelayMs = 40;
const terminalResponseDelayMs = 40;
const terminalFirstFrameDelayMs = 40;

async function startSharedServers(count: number) {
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

  interface Slot { site: string; url: string; close: () => Promise<void>; sockets: Set<Duplex>; stopBridge(): void; reset(logFile: string): Promise<void>; dropTerminals(): void }
  const slots: Slot[] = [];
  for (let index = 0; index < count; index++) {
    const site = await temporaryDirectory(`master-ux-load-s${index}`);
    const stateFile = join(site, 'master.daemon.json');
    await writeFile(stateFile, JSON.stringify(initialMaster()));
    let logFile = join(site, 'herdr-0.log');
    const http = server(engine, principals);
    delayApiResponses(http, apiResponseDelayMs);
    const sockets = new Set<Duplex>();
    http.on('upgrade', (req, socket) => { if (req.url?.startsWith('/api/terminal?')) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); } });
    const { url, close } = await listen(http);
    const readSession: SessionReader = async () => {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      const master = state.master ?? {};
      return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
    };
    const streams = createInProcessHerdrStream(stateFile, () => logFile, {
      skipScrollbackPanes,
      delayEmitMs: terminalResponseDelayMs,
      delayFirstFrameMs: () => terminalFirstFrameDelayMs,
    });
    let bridgeStopping: AbortController | undefined;
    const startBridge = async () => {
      bridgeStopping?.abort();
      bridgeStopping = new AbortController();
      await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping!.signal, done, readSession, undefined, 20, streams.open));
    };
    await startBridge();
    slots.push({
      site, url, close, sockets,
      stopBridge: () => { bridgeStopping?.abort(); },
      dropTerminals: () => { for (const socket of sockets) socket.destroy(); },
      reset: async (nextLogFile: string) => {
        await streams.endAll();
        for (const socket of sockets) socket.destroy();
        logFile = nextLogFile;
      },
    });
  }

  const { url: controlUrl, close: closeControl } = await listen(async (req, res) => {
    const match = req.url?.match(/^\/slot\/(\d+)\/(reset|drop-terminals)$/);
    const slot = match ? slots[Number(match[1])] : undefined;
    if (!match || !slot || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (match[2] === 'drop-terminals') slot.dropTerminals();
    else await slot.reset(String(JSON.parse(raw).logFile));
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });

  return {
    config: JSON.stringify({ controlUrl, slots: slots.map(({ site, url }) => ({ site, url })) }),
    close: async () => {
      await closeControl();
      for (const slot of slots) {
        slot.stopBridge();
        slot.dropTerminals();
        await slot.close();
      }
    },
  };
}

test('integration:master-page-ux-pane-change-under-load — pane changes and drop-terminals replace the terminal screen 20 of 20 times under injected slow responses', async () => {
  await ensureDashboardBuilt(process.cwd());
  const shared = await startSharedServers(1);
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
        MASTER_UX_REPEAT: process.env.MASTER_UX_REPEAT || '20',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `pane-change under load failed; 20 of 20 must pass:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
  } finally {
    await shared.close();
  }
});
