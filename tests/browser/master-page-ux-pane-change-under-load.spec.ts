import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { serveXterm } from '../../browser-tests/xterm.js';
import { saveMasterState } from '../../browser-tests/master-state.js';
import { api, apiOk } from '../helpers/api.js';

const settled = { timeout: 15_000 };
const initialMaster = () => ({ master: { agentName: 'master', pane: 'w1:master' as string | null, account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' });

interface SharedServer {
  site: string;
  url: string;
  context: BrowserContext;
  page: Page;
  reset(logFile: string): Promise<void>;
  dropTerminals(): Promise<void>;
}

const test = base.extend<{}, { server: SharedServer }>({
  server: [async ({ browser }, use, workerInfo) => {
    const parsed = JSON.parse(process.env.MASTER_UX_SHARED_SERVERS!) as { controlUrl: string; slots: { site: string; url: string }[] };
    const slotIndex = workerInfo.parallelIndex % parsed.slots.length;
    const { site, url } = parsed.slots[slotIndex]!;
    const reset = async (logFile: string) => {
      const res = await fetch(`${parsed.controlUrl}/slot/${slotIndex}/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logFile }),
      });
      if (!res.ok) throw new Error(`slot ${slotIndex} reset failed: ${res.status}`);
    };
    const dropTerminals = async () => {
      const res = await fetch(`${parsed.controlUrl}/slot/${slotIndex}/drop-terminals`, { method: 'POST' });
      if (!res.ok) throw new Error(`slot ${slotIndex} drop-terminals failed: ${res.status}`);
    };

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
    await expect(page.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible(settled);
    const sessionToken = await page.evaluate(() => localStorage.getItem('graphyard-token'));
    try {
      await use({ site, url, context, page, reset, dropTerminals });
    } finally {
      await context.close();
      if (sessionToken) await api(url, sessionToken, 'sign-out', { method: 'POST' }).catch(() => {});
    }
  }, { scope: 'worker' }],
});

const repeatCount = Math.max(1, Number(process.env.MASTER_UX_REPEAT) || 20);

for (let run = 0; run < repeatCount; run++) {
  test(`pane-change and drop-terminals replace screen under load [${run + 1}/${repeatCount}]`, async ({ server }) => {
    test.setTimeout(60_000);
    const { site, url, context, page } = server;
    await context.setOffline(false);
    await page.goto('about:blank');
    const current = initialMaster();
    const save = () => saveMasterState(join(site, 'master.daemon.json'), current);
    await save();
    await server.reset(join(site, `herdr-${randomUUID()}.log`));
    await page.goto(`${url}/#master`);
    await expect(page.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible(settled);
    await page.evaluate(() => { location.hash = '#master/live'; });
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:master', settled);

    const reconnects = () => page.evaluate(() => (window as any).terminalStates.filter((state: string) => state === 'reconnecting').length);

    // Offline drop and reconnect, then switch to w1:replacement with scrollback.
    await context.setOffline(true);
    current.gap = 'output while offline';
    await save();
    const beforeOfflineDrop = await reconnects();
    await server.dropTerminals();
    await expect.poll(reconnects, settled).toBe(beforeOfflineDrop + 1);
    await expect(page.locator('.live-terminal')).toHaveAttribute('data-terminal', 'reconnecting', settled);
    await page.waitForTimeout(300);
    await context.setOffline(false);
    await expect(page.locator('.xterm-rows')).toContainText(current.gap, settled);

    current.master.pane = 'w1:replacement';
    current.master.account = 'second-account';
    current.status = 'working';
    await save();
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:replacement');
    await expect(page.locator('.xterm-rows')).not.toContainText('screen of w1:master');

    // Pane disappears, terminal drops and reconnects to control, then returns as w1:returned
    // whose first frame arrives directly without a scrollback message: the old pane history
    // must be replaced once the first frame arrives.
    current.master.pane = null;
    current.master.agentName = '';
    await save();
    await expect(page.getByRole('status')).toContainText('Lead is restarting…');
    const beforeReturnDrop = await reconnects();
    // The reconnect count records the close, not the new stream's readiness. Wait for its
    // hello before testing the rendered mode; a closed upgrade can retry without a hello.
    const returned = page.waitForEvent('websocket', {
      predicate: async socket => {
        if (new URL(socket.url()).pathname !== '/api/terminal') return false;
        return socket.waitForEvent('framereceived', {
          predicate: ({ payload }) => typeof payload === 'string' && JSON.parse(payload).type === 'hello',
        }).then(() => true, () => false);
      },
    });
    await server.dropTerminals();
    await expect.poll(reconnects, settled).toBe(beforeReturnDrop + 1);
    await returned;
    await expect(page.locator('.live-terminal')).toHaveAttribute('data-terminal', 'control');

    current.master.pane = 'w1:returned';
    current.master.agentName = 'master';
    await save();
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:returned');
    await expect(page.locator('.xterm-rows')).not.toContainText('screen of w1:replacement');
    await expect(page.locator('.xterm-rows')).not.toContainText('earlier line 0979');
  });
}
