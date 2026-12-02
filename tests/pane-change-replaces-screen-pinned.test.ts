import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';
import { serveXterm } from '../browser-tests/xterm.js';
import { saveMasterState } from '../browser-tests/master-state.js';
import { apiOk } from './helpers/api.js';

let engine: Engine;
useTestStore('pane_change_screen_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

test('integration:pane-change-replaces-screen-pinned — an old viewport scroll lands after the replacement write is queued', async () => {
  await ensureDashboardBuilt(process.cwd());
  let opened!: () => void, resume!: () => void;
  const opening = new Promise<void>(resolve => { opened = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  let held = 0;
  const shared = await startMasterUxServers(engine, { streamOptions: {
    skipScrollbackPanes: new Set(['w1:returned']),
    beforeOpening: async pane => {
      if (pane !== 'w1:replacement') return;
      held++; opened(); await release;
    },
  } });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    await serveXterm(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      const append = Element.prototype.append;
      Element.prototype.append = function (...nodes) {
        for (const node of nodes) if (node instanceof HTMLScriptElement && node.src.includes('@xterm/xterm')) {
          const loaded = node.onload;
          node.onload = function (event) {
            const prototype = (window as any).Terminal.prototype;
            const open = prototype.open;
            prototype.open = function (...args: any[]) {
              (window as any).paneTerminal = this;
              return open.apply(this, args);
            };
            loaded?.call(this, event);
          };
        }
        append.apply(this, nodes);
      };
    });
    const { site, url } = shared.slots[0]!;
    const { code } = await apiOk(url, 'test-human-operator', 'sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto(`${url}/#sign-in=${code}&master`);
    await expect(page.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => { location.hash = '#master/live'; });
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:master');
    const state = { master: { agentName: 'master', pane: 'w1:replacement', account: 'second-account', runtime: 'codex' }, status: 'working' };
    await saveMasterState(join(site, 'master.daemon.json'), state);
    await opening;
    await page.evaluate(() => {
      const terminal = (window as any).paneTerminal;
      const write = terminal.write.bind(terminal);
      (window as any).pinnedScrolls = 0;
      terminal.write = (data: any, callback: any) => {
        terminal.write = write;
        write(data, callback);
        // xterm parses writes asynchronously. Pin the old viewport's scroll after
        // the new frame is queued but before its CSI reset/history is parsed.
        terminal.scrollLines(-1);
        (window as any).pinnedScrolls++;
      };
    });
    resume();
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:replacement');
    await expect(page.locator('.xterm-rows')).not.toContainText('screen of w1:master');
    assert.equal(await page.evaluate(() => (window as any).pinnedScrolls), 1);
    // Inverse: a disappearing pane returns without a history snapshot.
    const returning = { ...state, master: { ...state.master, pane: null as string | null, agentName: '' } };
    await saveMasterState(join(site, 'master.daemon.json'), returning);
    await expect(page.getByRole('status')).toContainText('Lead is restarting…');
    returning.master.pane = 'w1:returned';
    returning.master.agentName = 'master';
    await saveMasterState(join(site, 'master.daemon.json'), returning);
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:returned');
    await expect(page.locator('.xterm-rows')).not.toContainText('screen of w1:replacement');
    await expect(page.locator('.xterm-rows')).not.toContainText('earlier line');
    assert.equal(held, 1, 'hold the replacement opening exactly once');
  } finally {
    resume(); await browser.close(); await shared.close();
  }
});
