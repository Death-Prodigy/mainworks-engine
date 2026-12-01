import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { emptyRegistry, fleetView } from '../src/model/registry';
import { boardStatus, boardWork, NOW } from './ui-board';
import { openSignedIn } from './signed-in';
import { serveXterm } from './xterm';

// GY-3320: the dashboard has one mode. There is no Fun control anywhere, a Fun preference stored
// before the change does nothing, and the menu and the Lead page read Lead and Workers.
test('e2e:one-mode-no-fun-toggle — no Fun control on any page, a stored Fun preference has no effect, Lead and Workers', async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem('graphyard.fun', 'off'));
  await serveXterm(page); // the Lead page's xterm.js, served locally (GY-3357)
  // Settings › Agents renders the registry view; an empty registry, not the catch-all [], keeps the page up.
  await openSignedIn(page, { work: boardWork(), now: NOW, status: boardStatus('admin'), routes: { 'agent-registry': fleetView(emptyRegistry(), NOW) } });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();

  // The stored 'off' from before changes nothing: the line, the names and the strip all show.
  await expect(page.locator('html')).not.toHaveAttribute('data-fun', /.*/);
  await expect(page.locator('[data-build-line]')).toBeVisible();
  await expect(page.locator('[data-row="GY-14"] [data-col="builder"] [data-agent]')).toBeVisible();
  await expect(page.locator('.activity-strip')).toContainText('agents working');

  const noFun = async () => {
    await expect(page.getByRole('button', { name: /^fun$/i, includeHidden: true })).toHaveCount(0);
    await expect(page.locator('[aria-pressed]').filter({ hasText: /^fun$/i })).toHaveCount(0);
  };
  await noFun();
  const menu = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
  await expect(menu).toHaveText(['Home', 'Work', /^Lead/, 'Settings']);

  // GY-3598: the master lives under Lead, and Workers is a tab under Settings.
  await menu.nth(2).click();
  await expect(page.getByRole('region', { name: 'Conversation with the Lead' })).toBeVisible();
  await noFun();
  await menu.nth(3).click();
  const tabs = page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button');
  await tabs.filter({ hasText: /^Workers$/ }).click();
  await expect(page.getByRole('heading', { name: 'Workers', exact: true, level: 1 })).toBeVisible();
  await noFun();
  await expect(tabs.first()).toBeVisible(); // allInnerTexts does not wait: read the tab names once the bar has rendered.
  for (const name of await tabs.allInnerTexts()) {
    await tabs.filter({ hasText: name }).first().click();
    await noFun();
    await expect(page.getByRole('main').getByText(/fun mode/i)).toHaveCount(0);
  }
});

test('e2e:one-mode-no-fun-toggle — no source under web/ or src/ references the Fun mode setting', () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : /\.(tsx?|css|html|mjs)$/.test(entry.name) ? [join(dir, entry.name)] : []);
  const setting = /graphyard\.fun\b|data-fun|dataset\.fun|\b(useFun|readFun|setFun|bootFun|applyFun)\b|Fun (toggle|mode|off|on)\b/;
  const offenders = ['web', 'src'].flatMap(files).filter(file => setting.test(readFileSync(file, 'utf8')));
  expect(offenders).toEqual([]);
});
