import { test, expect, type Page } from '@playwright/test';
import { boardStatus, boardWork, NOW } from './ui-board';
import { openSignedIn } from './signed-in';
import { serveXterm } from './xterm';

// GY-3272 AC-2: the dashboard is keyboard-first — Cmd/Ctrl+K opens the palette (an item key and
// Enter opens that item), j/k walk the Work rows and Enter opens the one under the cursor,
// g m opens Lead (g w Work, g s Setup), ? shows the shortcut sheet — and the top bar's strip
// counts what is happening now (GY-3483) with the same numbers the Workers page and the ledger read.
/** The board fixture with one merge from tonight (GY-18). */
const stripWork = () => boardWork().map(item => {
  if (item.key === 'GY-18' && item.delivery) {
    const tonight = new Date(NOW - 3_600_000).toISOString();
    return { ...item, delivery: { ...item.delivery, mergedAt: tonight, deployment: item.delivery.deployment ? { ...item.delivery.deployment, observedAt: tonight, at: tonight } : item.delivery.deployment } };
  }
  return item;
});

async function serve(page: Page) {
  const state = { work: stripWork() };
  await serveXterm(page); // the Lead page's xterm.js, served locally (GY-3357)
  await openSignedIn(page, { work: () => state.work, now: NOW, status: { ...boardStatus('admin'), checksRunning: 1 } });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();
  // The keys walk rows, so the test waits for the board the way its reader does.
  await expect(page.locator('[data-row]').first()).toBeVisible();
  return state;
}

const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette' });
const search = (page: Page) => page.getByLabel('Search commands');
const sheet = (page: Page) => page.getByRole('dialog', { name: 'Keyboard shortcuts' });

test('e2e:keyboard-palette — Cmd/Ctrl+K opens the palette; an item key and Enter opens that item; the palette jumps and switches theme', async ({ page }) => {
  test.setTimeout(60_000);
  await serve(page);
  await page.keyboard.press('Control+k');
  await expect(palette(page)).toBeVisible();
  await expect(search(page)).toBeFocused();
  // Type an item key, press Enter: that item's page opens.
  await search(page).fill('GY-15');
  await page.keyboard.press('Enter');
  await expect(page.locator('article.item-page')).toContainText('Add dark mode to settings');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();
  // A command by name: the Lead page — its title is Lead — then the theme, both without the mouse.
  await page.keyboard.press('Control+k');
  await search(page).fill('Lead');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible();
  await page.keyboard.press('Control+k');
  await search(page).fill('Daylight');
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'daylight');
  await page.keyboard.press('Control+k');
  await search(page).fill('Night Yard');
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');
  // The visible button opens it too — the affordance a phone has.
  await page.getByRole('button', { name: 'Command palette (Ctrl K)' }).click();
  await expect(palette(page)).toBeVisible();
  // ↑ chooses the next match; Enter runs it.
  const chosen = page.locator('.palette-choice[aria-selected="true"]');
  const first = await chosen.textContent();
  await page.keyboard.press('ArrowDown');
  await expect(chosen).not.toHaveText(first!);
  await page.keyboard.press('Escape');
  await expect(palette(page)).toHaveCount(0);
});

test('e2e:keyboard-palette — j/k move a cursor through the Work rows, Enter opens that row, and Esc clears the cursor', async ({ page }) => {
  test.setTimeout(60_000);
  await serve(page);
  const cursor = page.locator('[data-row].kb-cursor');
  // The list's first row is the stuck one (stuck sorts first, GY-3600), then the one that needs the operator.
  await page.keyboard.press('j');
  await expect(cursor).toHaveAttribute('data-row', 'GY-17');
  await page.keyboard.press('j');
  await expect(cursor).toHaveAttribute('data-row', 'GY-20');
  await page.keyboard.press('k');
  await expect(cursor).toHaveAttribute('data-row', 'GY-17');
  await page.keyboard.press('j');
  await expect(cursor).toHaveAttribute('data-row', 'GY-20');
  await page.keyboard.press('Enter');
  await expect(page.locator('article.item-page')).toContainText('Prove the one-command install on a real cloud host');
  // Back on the board the cursor is gone, and typing in the search box never moves it.
  await page.keyboard.press('Escape');
  await expect(cursor).toHaveCount(0);
  await page.getByLabel('Search work').fill('?');
  await expect(page.locator('article.item-page')).toHaveCount(0);
  await expect(sheet(page)).toHaveCount(0);
  await page.getByLabel('Search work').fill('');
});

test('e2e:keyboard-palette — g m opens Lead, g w Work, g s Setup, and ? shows the shortcut sheet', async ({ page }) => {
  test.setTimeout(60_000);
  await serve(page);
  await page.keyboard.press('g');
  await page.keyboard.press('m');
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible();
  await page.keyboard.press('g');
  await page.keyboard.press('w');
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();
  await page.keyboard.press('g');
  await page.keyboard.press('s');
  await expect(page.getByRole('heading', { name: 'Set up Mainworks' })).toBeVisible();
  // The sheet: every shortcut on one dialog, closed with Escape.
  await page.keyboard.press('g');
  await page.keyboard.press('w');
  await page.keyboard.press('?');
  await expect(sheet(page)).toBeVisible();
  await expect(sheet(page)).toContainText('Command palette');
  await expect(sheet(page)).toContainText('Move through the Work rows');
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
});

test('e2e:keyboard-palette — the top bar strip counts agents working, checks running and merged today, matching the Workers page', async ({ page }) => {
  test.setTimeout(60_000);
  await serve(page);
  // The fixture holds two fresh running sessions (a third not seen for forty minutes), one check
  // running as /api/status counts it, and one merge from tonight.
  const strip = page.locator('.activity-strip');
  await expect(strip).toHaveAttribute('data-on-shift', '2');
  await expect(strip).toHaveAttribute('data-in-trial', '1');
  await expect(strip).toHaveAttribute('data-shipped-tonight', '1');
  await expect(strip).toContainText('2 agents working');
  await expect(strip).toContainText('1 check running');
  // GY-3987: on Work today's merge is the Shipped today chip's count, shown once; the strip says it on every other page.
  await expect(strip).not.toContainText('merged today');
  await expect(page.locator('[data-filter="shipped-today"]')).toHaveText('Shipped today 1');
  // The same numbers the Workers page reads off the same board.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: 'Workers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Workers', exact: true, level: 1 })).toBeVisible();
  await expect(page.locator('.page-heading .page-fact')).toContainText('2 agent sessions open. 1 not seen recently.');
  await expect(strip).toContainText('1 merged today');
});
