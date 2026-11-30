import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
useTestStore('pane_change_under_load_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

const initialMaster = () => ({
  master: { agentName: 'master', pane: 'w1:master' as string | null, account: 'test-account', runtime: 'codex' },
  status: 'idle',
  gap: '',
});

// GY-4357: recorded flakes of tests/master-page-ux-pane-change-under-load.test.ts (trial-th27y6si
// [1/20] at line 94 on w1:replacement, trial-q9b51pls [2/20] at line 112 on w1:returned) failed
// with `Locator: locator('.xterm-rows') ... Received string: ""`. LiveTerminal prefixed pane-change
// writes with RIS (\x1bc), whose fullReset() fires xterm's onBufferActivate -> DomRenderer.clear(),
// synchronously wiping every row in .xterm-rows to "" before the next animation frame paints the
// new pane's screen. This seam pauses requestAnimationFrame across the pane-change write (zero host
// load, no lengthened timeout) and records every .xterm-rows mutation to prove .xterm-rows never
// goes empty and still replaces the old pane history once the frame paints.
test('unit:pane-change-under-load-pinned — pane changes never wipe .xterm-rows empty before the new frame paints', async () => {
  await ensureDashboardBuilt(process.cwd());
  setRepositoryPolicy({
    ...repositoryPolicy(),
    e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } },
  });
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
  const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const coordinator: Principal = { id: 'executor-a', role: 'coordinator' };
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const item = await lifecycle(
    engine,
    operator,
    { type: 'chore', title: 'Watch a worker', criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] },
    { claim: worker },
  );
  await engine.execute(coordinator, 'session', item.id, {
    id: 'worker-1', kind: 'implementation', runtime: 'claude', host: 'host-1', workspace: 'w1', agentName: 'work-claude',
    pane: 'w1:worker', attach: 'herdr pane attach w1:worker --workspace w1', subject: `${item.key}: Watch a worker`,
    state: 'running', observed: 'working', observedAt: new Date().toISOString(),
  }, randomUUID());

  const principals = [
    { ...operator, token: 'test-human-operator' } as any,
    { ...worker, token: 'test-worker' } as any,
    { ...coordinator, token: 'test-coordinator' } as any,
  ];

  const site = await temporaryDirectory('pane-change-empty-rows');
  const stateFile = join(site, 'master.daemon.json');
  const current = initialMaster();
  await saveMasterState(stateFile, current);
  const logFile = join(site, 'herdr.log');
  const http = server(engine, principals);
  const sockets = new Set<Duplex>();
  http.on('upgrade', (req, socket) => {
    if (req.url?.startsWith('/api/terminal?')) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    }
  });
  const { url, close } = await listen(http);
  const readSession: SessionReader = async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const master = state.master ?? {};
    return {
      account: master.account ?? null,
      runtime: master.runtime ?? null,
      pane: master.pane ?? null,
      state: master.pane ? (state.status ?? 'idle') : 'absent',
      since: master.startedAt ?? null,
    };
  };
  const streams = createInProcessHerdrStream(stateFile, () => logFile, { skipScrollbackPanes: new Set(['w1:returned']) });
  const bridgeStopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, streams.open));

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1050, height: 720 } });
    await serveXterm(context);
    const page = await context.newPage();
    // Seam: allow pausing requestAnimationFrame during a pane change so any synchronous DOM clear
    // (such as RIS -> onBufferActivate -> DomRenderer.clear()) is observed deterministically.
    await page.addInitScript(`(() => {
      const nativeRaf = window.requestAnimationFrame.bind(window);
      const nativeCancel = window.cancelAnimationFrame.bind(window);
      const queued = [];
      let nextId = 1;
      let paused = false;
      window.__rafSeam = {
        pause: () => { paused = true; },
        flush: () => {
          paused = false;
          const batch = queued.splice(0);
          for (const item of batch) if (!item.cancelled) nativeRaf(item.cb);
        },
        pendingCount: () => queued.filter(item => !item.cancelled).length,
      };
      window.requestAnimationFrame = cb => {
        if (!paused) return nativeRaf(cb);
        const entry = { id: nextId++, cb, cancelled: false };
        queued.push(entry);
        return entry.id;
      };
      window.cancelAnimationFrame = id => {
        const entry = queued.find(item => item.id === id);
        if (entry) entry.cancelled = true;
        else nativeCancel(id);
      };
    })();`);

    const { code } = await apiOk(url, 'test-human-operator', 'sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto(`${url}/#sign-in=${code}&master`);
    await page.getByRole('heading', { name: 'Lead', exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
    await page.evaluate(() => { location.hash = '#master/live'; });
    await page.locator('.xterm-rows').filter({ hasText: 'screen of w1:master' }).waitFor({ timeout: 15_000 });

    // Record every time .xterm-rows becomes empty after the initial pane is on screen.
    await page.evaluate(() => {
      const rows = document.querySelector('.xterm-rows')!;
      (window as any).__emptySnapshots = 0;
      new MutationObserver(() => {
        if ((rows.textContent ?? '').trim() === '') (window as any).__emptySnapshots++;
      }).observe(rows, { childList: true, subtree: true, characterData: true });
    });

    // Seam check 1: pane change with scrollback (w1:master -> w1:replacement) while rAF is held.
    await page.evaluate(() => (window as any).__rafSeam.pause());
    current.master.pane = 'w1:replacement';
    current.master.account = 'second-account';
    current.status = 'working';
    await saveMasterState(stateFile, current);

    // Wait for the pane-change session message + write to queue a render frame while rAF is paused.
    await page.waitForFunction(() => {
      const title = document.querySelector('.terminal-session')?.getAttribute('title') ?? '';
      return title.includes('w1:replacement') && (window as any).__rafSeam.pendingCount() > 0;
    }, undefined, { polling: 20, timeout: 5_000 });
    // Let xterm's write buffer execute its parse pass (which parses the reset + scrollback + frame).
    await page.waitForTimeout(50);

    const textBeforePaintReplacement = await page.evaluate(() => (document.querySelector('.xterm-rows')?.textContent ?? '').trim());
    assert.notEqual(
      textBeforePaintReplacement,
      '',
      'pane change to w1:replacement must not wipe .xterm-rows empty before the next animation frame paints',
    );

    await page.evaluate(() => (window as any).__rafSeam.flush());
    await page.locator('.xterm-rows').filter({ hasText: 'screen of w1:replacement' }).waitFor({ timeout: 5_000 });
    const replacementText = await page.locator('.xterm-rows').textContent();
    assert.ok(replacementText && !replacementText.includes('screen of w1:master'), 'old w1:master screen must be replaced');

    // Seam check 2: pane disappears, drops and reconnects, then returns as w1:returned without scrollback.
    current.master.pane = null;
    current.master.agentName = '';
    await saveMasterState(stateFile, current);
    await page.getByRole('status').filter({ hasText: 'Lead is restarting…' }).waitFor({ timeout: 5_000 });
    for (const socket of sockets) socket.destroy();
    await page.locator('.live-terminal[data-terminal="reconnecting"]').waitFor({ timeout: 5_000 });
    await page.locator('.live-terminal[data-terminal="control"]').waitFor({ timeout: 5_000 });

    await page.evaluate(() => (window as any).__rafSeam.pause());
    current.master.pane = 'w1:returned';
    current.master.agentName = 'master';
    await saveMasterState(stateFile, current);

    await page.waitForFunction(() => {
      const title = document.querySelector('.terminal-session')?.getAttribute('title') ?? '';
      return title.includes('w1:returned') && (window as any).__rafSeam.pendingCount() > 0;
    }, undefined, { polling: 20, timeout: 5_000 });
    await page.waitForTimeout(50);

    const textBeforePaintReturned = await page.evaluate(() => (document.querySelector('.xterm-rows')?.textContent ?? '').trim());
    assert.notEqual(
      textBeforePaintReturned,
      '',
      'pane change to w1:returned must not wipe .xterm-rows empty before the next animation frame paints',
    );

    await page.evaluate(() => (window as any).__rafSeam.flush());
    await page.locator('.xterm-rows').filter({ hasText: 'screen of w1:returned' }).waitFor({ timeout: 5_000 });
    const returnedText = await page.locator('.xterm-rows').textContent();
    assert.ok(returnedText && !returnedText.includes('screen of w1:replacement'), 'old w1:replacement screen must be replaced');
    assert.ok(returnedText && !returnedText.includes('earlier line 0979'), 'old scrollback must be cleared on w1:returned');

    const emptySnapshots = await page.evaluate(() => (window as any).__emptySnapshots as number);
    assert.equal(emptySnapshots, 0, '.xterm-rows must never observe an empty DOM state across pane changes');

    await context.close();
  } finally {
    await browser.close();
    bridgeStopping.abort();
    await streams.endAll();
    for (const socket of sockets) socket.destroy();
    await close();
  }
});
