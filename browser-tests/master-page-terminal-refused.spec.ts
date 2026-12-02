import { test, expect, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { rm, symlink } from 'node:fs/promises';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { join, resolve } from 'node:path';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { serveXterm } from './xterm';


/** The sign-in link opens the Lead page on its conversation; its live session is its own address. */
const openLiveSession = async (page: Page) => {
  await expect(page.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => { location.hash = '#master/live'; });
};

test('e2e:master-page-terminal-refused — when the terminal cannot start, the Lead page says the cause, not "Detached"', async ({ browser }) => {
  // Its own database and server start cold inside the spec, and the whole suite runs beside it in
  // parallel, so like its siblings (master-page-ux, master-page-paste) it carries a budget that
  // load cannot eat; the refusal it asserts is unchanged.
  test.setTimeout(60_000);
  const site = await temporaryDirectory('refused-terminal');
  await symlink(process.env.GRAPHYARD_BROWSER_DIST!, join(site, 'dist'));
  const database = await signInDatabase();
  // No herdr on the server's PATH or in its home, and no host supervisor connected.
  const child = fork(resolve('tests/helpers/terminal-server.ts'), [database.url, site], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PATH: join(site, 'empty'), HOME: site, GRAPHYARD_HERDR_CONFIG_HOME: '', GRAPHYARD_HERDR_SESSION: '' } });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  try {
    const { code } = await (await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } })).json() as { code: string };
    const page = await browser.newPage(); await serveXterm(page);
    let connections = 0;
    page.on('websocket', () => connections++);
    await page.goto(`${url}/#sign-in=${code}&master`);
    await openLiveSession(page);
    await expect(page.getByRole('status')).toContainText('herdr is not installed', { timeout: 25_000 });
    await expect(page.getByRole('status')).not.toContainText('Detached');
    // An unanswered initial upgrade may retry before refusal. Once refused, no new attempt
    // may start, even after the maximum reconnect delay (as for the expired token below).
    const afterMissingHerdr = connections;
    await page.waitForTimeout(2500);
    expect(connections).toBe(afterMissingHerdr);
    await expect(page.getByRole('status')).toContainText('herdr is not installed');

    // An expired token is refused before upgrade; browsers conceal its HTTP status.
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, String(url).includes('/api/terminal?') ? ['graphyard', 'expired-token'] : protocols);
        }
      };
    });
    await page.goto(`${url}/#master/live`);
    await page.reload();
    await expect(page.getByRole('status')).toContainText('Not available: sign in, and check the session still has a pane.', { timeout: 25_000 });
    const afterRefusal = connections;
    await page.waitForTimeout(2500);
    expect(connections).toBe(afterRefusal);
    await expect(page.locator('.live-terminal')).toHaveAttribute('data-terminal', 'refused');
  } finally {
    const ended = once(child, 'exit'); child.send('stop'); await ended;
    await database.close(); await rm(site, { recursive: true, force: true });
  }
});
