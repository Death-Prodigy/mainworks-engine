import { test, expect } from '@playwright/test';
import { boardStatus, boardWork, NOW } from './ui-board';
import { openSignedIn } from './signed-in';
import { serveXterm } from './xterm';

// A loaded trial host renders the dashboard past the 5 s default wait (GY-3469).
const settled = { timeout: 15_000 };

// GY-3287 AC-1: the Lead is the left menu's second top-level entry, opening the Lead's conversation
// (GY-3602 names the master agent's page Lead) — no longer only a sub-page under Workers.
test('e2e:master-in-left-menu — Lead is the second left-menu entry, opens the Lead page, and reads Lead', async ({ page }) => {
  await serveXterm(page); // the Lead page's xterm.js, served locally (GY-3357)
  await openSignedIn(page, { work: boardWork(), now: NOW, status: boardStatus('admin') });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible(settled);

  const menu = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
  await expect(menu).toHaveText(['Home', 'Work', /^Lead/, 'Settings'], settled);
  await menu.nth(2).click();
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible(settled);
  await expect(page.getByRole('region', { name: 'Conversation with the Lead' })).toBeVisible(settled);
  await expect(menu.nth(2)).toHaveAttribute('aria-current', 'page', settled);

  // Workers sits under Settings; no sub-page row offering Master beside it.
  await menu.nth(3).click();
  await page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: 'Workers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Workers', exact: true, level: 1 })).toBeVisible(settled);
  await expect(page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: /^Lead$/ })).toHaveCount(0, settled);
});
