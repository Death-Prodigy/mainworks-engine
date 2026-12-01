import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { loopPanesRegistry } from '../src/model/loop-presence.js';
import { bridgeTerminals } from '../src/master/terminal-bridge.js';
import type { SessionReader, terminalStream } from '../src/master/terminal-session.js';
import { serveXterm } from '../browser-tests/xterm.js';
import { saveMasterState } from '../browser-tests/master-state.js';
import { apiOk } from './helpers/api.js';
import { listen } from './helpers/http-server.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { createInProcessHerdrStream } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('live_terminal_reconnect_race_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

// GY-4495: GY-4404's deadline closed any attempt without a hello 2 s after the socket was made, even
// one whose upgrade the server had already answered. When the hello landed after that deadline (a
// slow server, or a stall that runs the deadline task before the queued hello), the page closed a
// working socket: a 'reconnecting' no drop caused (master-page-ux "reconnects 4, expected 3"), the
// held scrollback thrown away ("output while offline" missed), and a retry facing the same 2 s
// deadline ("stayed reconnecting"). The seam forces that order once: the server answers the first
// upgrade at once and holds that stream's lines until just past the page's deadline.
const pastDeadlineMs = 2_200;

test('integration:live-terminal-reconnect-race-pinned — a terminal whose upgrade was answered keeps its socket when the hello lands after the 2 s deadline', async () => {
  await ensureDashboardBuilt(process.cwd());
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const site = await temporaryDirectory('live-terminal-reconnect-race');
  const stateFile = join(site, 'master.daemon.json');
  await saveMasterState(stateFile, { master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: 'output held behind the late hello' });
  const http = server(engine, [{ id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' } as any, { id: 'executor-a', role: 'coordinator', token: 'test-coordinator' } as any]);
  const { url, close } = await listen(http);
  const readSession: SessionReader = async () => {
    const master = JSON.parse(await readFile(stateFile, 'utf8')).master ?? {};
    return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? 'idle' : 'absent', since: null };
  };
  const streams = createInProcessHerdrStream(stateFile, () => join(site, 'herdr.log'));
  // Seam: the first terminal stream's lines (hello, scrollback, screen) reach the server only once the page's deadline has passed.
  let opened = 0;
  const open: typeof terminalStream = (request, handlers, ...rest) => {
    if (++opened > 1) return streams.open(request, handlers, ...rest);
    const held: string[] = [];
    let release = false;
    setTimeout(() => { release = true; for (const line of held.splice(0)) handlers.line(line); }, pastDeadlineMs);
    return streams.open(request, { ...handlers, line: line => { if (release) handlers.line(line); else held.push(line); } }, ...rest);
  };
  const bridgeStopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, open));

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1050, height: 720 } });
    await serveXterm(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      const states: string[] = (window as any).terminalStates = [];
      new MutationObserver(changes => { for (const change of changes) states.push((change.target as Element).getAttribute('data-terminal')!); })
        .observe(document, { subtree: true, attributes: true, attributeFilter: ['data-terminal'] });
    });
    const { code } = await apiOk(url, 'test-human-operator', 'sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto(`${url}/#sign-in=${code}&master`);
    await page.locator('.live-terminal').waitFor({ state: 'attached', timeout: 15_000 });
    // The specs' default expect bound (5 s), not lengthened.
    const back = await page.locator('.live-terminal[data-terminal="control"]').waitFor({ state: 'attached', timeout: 5_000 }).then(() => true, () => false);
    const states = await page.evaluate(() => (window as any).terminalStates as string[]);
    assert.equal(opened, 1, `the page closed its answered socket and opened ${opened - 1} more; states ${states.join(' → ')}`);
    assert.deepEqual(states, ['control'], 'no drop happened, so the terminal never reconnects');
    assert.equal(back, true, `the terminal stayed ${await page.locator(".live-terminal").getAttribute("data-terminal").catch(() => "absent")}`);
    await page.locator('.xterm-rows').filter({ hasText: 'output held behind the late hello' }).waitFor({ state: 'attached', timeout: 1_000 });
    await context.close();
  } finally {
    await browser.close();
    bridgeStopping.abort();
    await streams.endAll();
    await close();
  }
});
