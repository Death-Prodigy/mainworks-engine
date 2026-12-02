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
useTestStore('pane_change_status_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

test('integration:pane-change-status-pinned — a late opening cannot restore Working after the pane disappears', async () => {
  await ensureDashboardBuilt(process.cwd());
  let opened!: () => void, resume!: () => void;
  const opening = new Promise<void>(resolve => { opened = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  let held = 0;
  const shared = await startMasterUxServers(engine, {
    streamOptions: {
      skipScrollbackPanes: new Set(['w1:returned']),
      beforeOpening: async pane => {
        if (pane !== 'w1:replacement') return;
        held++;
        opened();
        await release;
      },
    },
  });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    await serveXterm(context);
    const page = await context.newPage();
    const { site, url } = shared.slots[0]!;
    const { code } = await apiOk(url, 'test-human-operator', 'sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto(`${url}/#sign-in=${code}&master`);
    await expect(page.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => { location.hash = '#master/live'; });
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:master');
    const state = { master: { agentName: 'master', pane: 'w1:replacement' as string | null, account: 'second-account', runtime: 'codex' }, status: 'working' };
    const save = () => saveMasterState(join(site, 'master.daemon.json'), state);
    await save();
    await opening;
    await expect(page.getByRole('status')).toContainText('Working');
    state.master.pane = null;
    state.master.agentName = '';
    await save();
    await expect(page.getByRole('status')).toContainText('Lead is restarting…');
    resume();
    // The delayed callback reads the new null pane with its captured working state.
    // Seeing its frame proves the stale session immediately before it reached the real UI.
    await expect(page.locator('.xterm-rows')).toContainText('screen of null');
    await expect(page.getByRole('status')).toContainText('Lead is restarting…');
    await expect(page.getByRole('button', { name: 'Enter', exact: true, includeHidden: true })).toBeDisabled();
    state.master.pane = 'w1:returned';
    state.master.agentName = 'master';
    await save();
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:returned');
    await expect(page.locator('.xterm-rows')).not.toContainText('screen of null');
    await expect(page.getByRole('status')).toContainText('Working');
    await expect(page.getByRole('button', { name: 'Enter', exact: true, includeHidden: true })).toBeEnabled();
    assert.equal(held, 1, 'force the racing order exactly once');
  } finally {
    resume();
    await browser.close();
    await shared.close();
  }
});
