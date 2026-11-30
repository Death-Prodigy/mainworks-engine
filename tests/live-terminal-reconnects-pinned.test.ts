import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { chromium } from '@playwright/test';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { loopPanesRegistry } from '../src/model/loop-presence.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { bridgeTerminals } from '../src/master/terminal-bridge.js';
import type { SessionReader } from '../src/master/terminal-session.js';
import type { Principal } from '../src/model.js';
import { serveXterm } from '../browser-tests/xterm.js';
import { saveMasterState } from '../browser-tests/master-state.js';
import { apiOk } from './helpers/api.js';
import { listen } from './helpers/http-server.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { createInProcessHerdrStream } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('live_terminal_reconnects_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

const initialMaster = () => ({
  master: { agentName: 'master', pane: 'w1:master' as string | null, account: 'test-account', runtime: 'codex' },
  status: 'idle',
  gap: '',
});

// GY-4404: after drop-terminals the Lead page's live terminal stayed 'reconnecting' (master-page-ux
// line 216, pane-change-under-load line 107: Expected "control", Received "reconnecting"). The page
// waited without limit on a reconnect attempt whose upgrade was never answered: nothing ever closed
// that stale socket and nothing retried. The seam drops the terminals once and leaves the first
// reconnect's upgrade unanswered (no host load, no lengthened wait); the page must close it, retry,
// and be back at 'control' within the specs' default 5 s expect.
test('unit:live-terminal-reconnects-pinned — the live terminal returns to control after drop-terminals when its first reconnect is never answered', async () => {
  await ensureDashboardBuilt(process.cwd());
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
  const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const coordinator: Principal = { id: 'executor-a', role: 'coordinator' };
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const item = await lifecycle(engine, operator, { type: 'chore', title: 'Watch a worker', criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] }, { claim: worker });
  await engine.execute(coordinator, 'session', item.id, { id: 'worker-1', kind: 'implementation', runtime: 'claude', host: 'host-1', workspace: 'w1', agentName: 'work-claude',
    pane: 'w1:worker', attach: 'herdr pane attach w1:worker --workspace w1', subject: `${item.key}: Watch a worker`, state: 'running', observed: 'working', observedAt: new Date().toISOString() }, randomUUID());

  const site = await temporaryDirectory('live-terminal-reconnects');
  const stateFile = join(site, 'master.daemon.json');
  const current = initialMaster();
  await saveMasterState(stateFile, current);
  const logFile = join(site, 'herdr.log');
  const http = server(engine, [
    { ...operator, token: 'test-human-operator' } as any,
    { ...coordinator, token: 'test-coordinator' } as any,
  ]);
  // Seam: the server's own upgrade handler runs for every socket except the one reconnect held unanswered.
  const upgrade = http.listeners('upgrade') as ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)[];
  http.removeAllListeners('upgrade');
  const sockets = new Set<Duplex>();
  let holdNext = false, held: Duplex | null = null;
  http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (req.url?.startsWith('/api/terminal?')) {
      if (holdNext) { holdNext = false; held = socket; return; }
      sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    }
    for (const listener of upgrade) listener(req, socket, head);
  });
  const dropTerminalsOnce = () => { holdNext = true; for (const socket of sockets) socket.destroy(); };
  const { url, close } = await listen(http);
  const readSession: SessionReader = async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const master = state.master ?? {};
    return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
  };
  const streams = createInProcessHerdrStream(stateFile, () => logFile);
  const bridgeStopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, streams.open));

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1050, height: 720 } });
    await serveXterm(context);
    const page = await context.newPage();
    const { code } = await apiOk(url, 'test-human-operator', 'sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto(`${url}/#sign-in=${code}&master`);
    await page.getByRole('heading', { name: 'Lead', exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
    await page.evaluate(() => { location.hash = '#master/live'; });
    await page.locator('.xterm-rows').filter({ hasText: 'screen of w1:master' }).waitFor({ timeout: 15_000 });
    await page.locator('.live-terminal[data-terminal="control"]').waitFor({ timeout: 5_000 });

    // As in both specs: the Lead's pane goes away, then its terminals drop.
    current.master.pane = null; current.master.agentName = '';
    await saveMasterState(stateFile, current);
    await page.getByRole('status').filter({ hasText: 'Lead is restarting…' }).waitFor({ timeout: 5_000 });
    dropTerminalsOnce();
    await page.locator('.live-terminal[data-terminal="reconnecting"]').waitFor({ timeout: 5_000 });
    // The specs' default expect bound (5 s), not lengthened.
    const back = await page.locator('.live-terminal[data-terminal="control"]').waitFor({ timeout: 5_000 }).then(() => true, () => false);
    assert.ok(held, 'the seam must hold the first reconnect after the drop');
    assert.equal(back, true, `after drop-terminals the terminal must return to control; it stayed ${await page.locator('.live-terminal').getAttribute('data-terminal')}`);

    // The terminal works again: the pane returns and typed keys reach it.
    current.master.pane = 'w1:returned'; current.master.agentName = 'master';
    await saveMasterState(stateFile, current);
    await page.locator('.xterm-rows').filter({ hasText: 'screen of w1:returned' }).waitFor({ timeout: 5_000 });
    await page.locator('.terminal-host').click();
    await page.keyboard.type('after the drop');
    const typed = async () => (await readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(entry => entry.pane === 'w1:returned' && entry.command?.type === 'terminal.input').map(entry => entry.command.text).join('');
    for (let wait = 0; wait < 100 && !(await typed()).includes('after the drop'); wait++) await new Promise(done => setTimeout(done, 50));
    assert.equal(await typed(), 'after the drop');
    await context.close();
  } finally {
    await browser.close();
    bridgeStopping.abort();
    await streams.endAll();
    for (const socket of sockets) socket.destroy();
    (held as Duplex | null)?.destroy();
    await close();
  }
});
