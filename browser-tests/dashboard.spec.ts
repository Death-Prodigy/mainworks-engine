import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import { boardFromStatus } from '../src/model/board';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { FIXTURE_TOKEN, installApiFixture, signIn } from './signed-in';

// GY-4066: a sign-in may take as long as the page itself allows it (VERIFY_TIMEOUT_MS), so each test's
// budget covers one sign-in and the test after it.
test.describe.configure({ timeout: 2 * VERIFY_TIMEOUT_MS });

// GET /api/board (GY-200): the Work page renders the groups the server serves. The fixture builds it
// with the server's own module over the snapshot the page was just served, observed from the page's
// own /api/work-snapshot responses (never via a nested page.evaluate(fetch), which adds extra CDP
// round-trips under host load), so a test that overrides the snapshot is served that snapshot's board.
// A read that fails (offline) or is still in flight when its test ends is aborted rather than left hanging.
async function serveBoard(route: Route, latestSnapshot: Promise<{ work?: unknown[]; now?: string } | null>) {
  try {
    const snapshot = await latestSnapshot;
    await route.fulfill({ json: boardFromStatus((snapshot?.work ?? []) as any, Date.parse(snapshot?.now ?? new Date().toISOString()), null) });
  } catch { await route.abort().catch(() => {}); /* the read failed (offline) or the page closed under it: settle the request so polling does not stall */ }
}

/** Waits until the initial post-sign-in poll has finished and scheduled its next timer (safe under page.clock). */
async function waitForPollSettled(page: Page, initialPoll: Promise<void>) {
  await initialPoll;
  await page.evaluate(() => new Promise<void>(resolve => { const channel = new MessageChannel(); channel.port1.onmessage = () => resolve(); channel.port2.postMessage(null); }));
}

// Browser-only API fixtures: no production requests, credentials, or writes.
const work = { dependencies: [], scenarioRequirements: [], id: 'fixture-work', key: 'GY-1', title: 'Browser fixture', description: 'Isolated UI audit', type: 'feature', priority: 1, stage: 'review', stageEnteredAt: '2026-01-01T00:00:00Z', ready: true, policy: { review: true, reviewProvider: 'github', checks: ['test'] }, policyRevision: 1, revision: 1, violations: [], workspaces: [], criteria: [{ id: 'AC-1', text: 'Observable behavior', proofs: ['manual:browser'] }], evidence: [], gates: [{ name: 'review', passed: false, reasons: ['Independent review required'] }], submission: { epoch: 1 }, candidate: { pr: 1, sha: 'abcdef1234567890abcdef1234567890abcdef12' } };
async function fixture(page: Page, role = 'admin', extra: Record<string, unknown> = {}) {
  let latestSnapshot: Promise<{ work?: unknown[]; now?: string } | null> = Promise.resolve({ work: [work], now: '2026-01-01T00:00:00Z' });
  const seen = { status: 0, snapshot: 0, board: 0 };
  let settleInitialPoll!: () => void;
  const initialPoll = new Promise<void>(resolve => { settleInitialPoll = resolve; });
  page.on('response', response => {
    try {
      const path = new URL(response.url()).pathname;
      if (path.endsWith('/work-snapshot') && response.ok()) { latestSnapshot = response.json().catch(() => null); seen.snapshot++; }
      else if (path.endsWith('/status') && response.ok()) seen.status++;
      else if (path.endsWith('/board') && response.ok()) seen.board++;
      else return;
      if (seen.status >= 2 && seen.snapshot >= 2 && seen.board >= 2) void response.finished().then(settleInitialPoll, settleInitialPoll);
    } catch { /* ignore non-URL responses */ }
  });
  const state = { offline: false, unauthorized: false, writes: 0, pause: false, initialPoll };
  await installApiFixture(page, {
    token: null,
    work: [work],
    status: { ...extra, actor: { id: 'fixture', role, sessionKind: role === 'admin' ? 'human' : 'ai' }, delegation: { limits: { maxLeads: 3, minReviewers: 1, maxReviewers: 2 }, slices: [{ id: 'product', name: 'Product', lead: { id: 'product-lead', displayName: 'Pine', role: 'slice-lead', sessionKind: 'ai' }, engineers: [{ id: 'engineer-a', displayName: 'Atlas', role: 'worker', sessionKind: 'ai' }, { id: 'human-pair', displayName: 'Rivera', role: 'worker', sessionKind: 'human' }], workers: [{ key: 'GY-1', id: 'engineer-a', displayName: 'Atlas', role: 'worker', sessionKind: 'ai' }, { key: 'GY-2', id: 'human-pair', displayName: 'Rivera', role: 'worker', sessionKind: 'human' }, { key: 'GY-3', id: 'engineer-a', displayName: 'Atlas', role: 'worker', sessionKind: 'ai' }], bottlenecks: [{ key: 'GY-1', reason: 'Independent review required' }] }, { id: 'infrastructure', name: 'Infrastructure', lead: null, workers: [], bottlenecks: [] }, { id: 'docs-experience', name: 'Docs/experience', lead: null, workers: [], bottlenecks: [] }], reviewers: [{ id: 'reviewer-a', displayName: 'Rowan', role: 'producer', sessionKind: 'ai' }, { id: 'legacy-proof', displayName: null, role: 'producer', sessionKind: 'undeclared' }] } },
    onRoute: async (route, path, _url, fallback) => {
      if (state.offline) return route.abort();
      if (state.pause) await new Promise(r => setTimeout(r, 500));
      if (route.request().headers().authorization !== `Bearer ${FIXTURE_TOKEN}` || state.unauthorized) return route.fulfill({ status: 401, json: { error: 'Rejected', code: 'session_expired' } });
      if (route.request().method() !== 'GET') state.writes++;
      if (path === 'board') return serveBoard(route, latestSnapshot);
      return fallback();
    },
  });
  await page.goto('/?sign-in#work'); return state;
}
// Opening a work item goes through the card's own selection control, a sibling of
// the candidate links rather than a button wrapped around them.
const cardSelect = (page: Page) => page.getByRole('link', { name: /Browser fixture.*GY-1/ });

/**
 * Signs in and waits for the dashboard, for as long as the page allows the sign-in itself: on a loaded trial
 * host the runner's own route handlers answer seconds late (GY-3442), and sign-in takes three of their answers.
 * GY-4066: this spec's four-state test failed its first wait that way in a merge trial, so the wait lives
 * here, where every sign-in passes. A sign-in its test watches itself (a refused token, a read it holds open)
 * is judged while the page still verifies and returns at once.
 */
async function login(page: Page, value = FIXTURE_TOKEN, { dashboard = true }: { dashboard?: boolean } = {}) {
  await signIn(page, null, value);
  if (dashboard) await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
}
// The one navigation (GY-161): the sidebar holds Work, Lead, Workers, Tests and
// Settings; the other pages are sub-page links under one of them. On a phone the sidebar folds into
// a Menu button. An open work item is a page of its own, left with "← Back".
const workHeading = (page: Page) => page.getByRole('heading', { name: 'Work', exact: true, level: 1 });
async function sidebarEntry(page: Page, entry: string) {
  const mainNav = page.getByRole('navigation', { name: 'Main' });
  const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
  if (['Home', 'Work', 'Lead', 'Settings'].includes(entry)) {
    await mainNav.getByRole('link', { name: new RegExp(`^${entry}(\\s+\\d+)?$`) }).click();
  } else if (entry === 'Master') {
    await mainNav.getByRole('link', { name: /^Lead/ }).click();
  } else if (entry === 'Tests') {
    await mainNav.getByRole('link', { name: 'Work', exact: true }).click();
    await tabs.getByRole('button', { name: 'Tests', exact: true }).click();
  } else if (entry === 'Workers') {
    await mainNav.getByRole('link', { name: 'Settings', exact: true }).click();
    await tabs.getByRole('button', { name: 'Workers', exact: true }).click();
  }
}
async function openPage(page: Page, section: 'Work' | 'Tests' | 'Settings', tab: string) {
  await sidebarEntry(page, section === 'Settings' ? 'Settings' : 'Work');
  const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
  await expect(tabs).toBeVisible();
  const advanced = tabs.locator('details.tabs-advanced');
  const btn = tabs.getByRole('button', { name: tab, exact: true });
  if (!(await btn.isVisible()) && (await advanced.count())) await advanced.locator('summary').click();
  await btn.click();
}
const itemPage = (page: Page, name?: string) => name ? page.getByRole('article', { name }) : page.locator('article.item-page');
const technicalDetails = async (page: Page) => { await itemPage(page).getByRole('tab', { name: 'Details' }).click(); await itemPage(page).getByText('Technical details', { exact: true }).click(); };
const detailsTab = (page: Page) => itemPage(page).getByRole('tab', { name: 'Details' }).click();
const fullHistory = async (page: Page) => { await detailsTab(page); await itemPage(page).locator('.full-history > summary').click(); };
const editMenu = async (page: Page) => { await detailsTab(page); await itemPage(page).getByText('Edit', { exact: true }).click(); };
const row = (page: Page, key: string) => page.locator(`[data-row="${key}"]`);

for (const viewport of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'mobile', width: 390, height: 844 }]) {
  test(`dashboard durations use adaptive units with accessible text and no clipping on ${viewport.name}`, async ({ page }) => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60000).toISOString();
    const item = (key: string, stage: string, minutesAgo: number) => ({ ...work, id: `fixture-${key.toLowerCase()}`, key, stage, stageEnteredAt: at(minutesAgo) });
    const items = [item('GY-2', 'ready', 45), item('GY-3', 'review', 894), item('GY-4', 'review', 890), item('GY-5', 'build', 3060), item('GY-6', 'build', 3055)];
    await page.setViewportSize(viewport);
    await installApiFixture(page, { work: items, now: () => new Date().toISOString() });
    await page.goto('/?sign-in#work'); await login(page);
    // Every fixture item is handed in and waiting for review, so each is a Moving row with its
    // clock; the per-stage percentile strip went with the stage row (GY-161).
    await expect(page.locator('.task-row.group-moving')).toHaveCount(5);
    await expect(page.locator('.node')).toHaveCount(0);
    // The adaptive units on the rows themselves, where the duration is read rather than hovered:
    // every one of these fixtures has held its status for a while, so each says so.
    const age = (key: string) => row(page, key).locator('.status-age');
    await expect(age('GY-2')).toContainText('45m overdue');
    await expect(age('GY-3')).toContainText('14h 54m overdue');
    await expect(age('GY-5')).toContainText('2d 3h overdue');
    await expect(age('GY-6')).toContainText('2d 2h overdue');
    await expect(age('GY-2')).toHaveAttribute('title', 'In this status for 45m — longer than the 30m an item may hold one status before it counts as stopped');
    const clipped = await page.locator('.status-age').evaluateAll(nodes => nodes.map(element => element.scrollWidth > element.clientWidth + 1));
    expect(clipped).not.toContain(true);
  });
}

// GY-1979: the four item states on every moving row, and the one release line in the top bar —
// at desktop and phone width, from the same board API the Work page renders.
for (const viewport of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'phone', width: 390, height: 844 }]) {
  test(`the four-state bar and the release line show on ${viewport.name}`, async ({ page }) => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60000).toISOString();
    const state = (key: string, stage: string, submission: boolean, minutesAgo: number, lease = false) => ({ ...work, id: `fixture-${key.toLowerCase()}`, key, stage, stageEnteredAt: at(minutesAgo), submission: submission ? { epoch: 1 } : null, candidate: null,
      ...(lease ? { lease: { owner: 'worker-1', epoch: 1, expiresAt: at(-30) } } : {}) });
    const items = [state('GY-2', 'ready', false, 45), state('GY-3', 'build', false, 30, true), state('GY-4', 'review', true, 890)];
    const status = { actor: { id: 'fixture', role: 'admin', sessionKind: 'human' }, github: true, reviewProviders: ['github'], repository: 'fixture/repository', jobs: [],
      production: { observedAt: at(1), serving: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345a6b', error: null, pending: ['GY-9'], incidents: [] } };
    await page.setViewportSize(viewport);
    await installApiFixture(page, { work: items, now: () => new Date().toISOString(), status, routes: { board: () => boardFromStatus(items as any, Date.now(), status) } });
    await page.goto('/?sign-in#work'); await login(page);
    // The release line: the live commit and the merged change it does not carry yet; health is named only when ill.
    const release = page.locator('[data-release-line="serving"]');
    await expect(release).toHaveAttribute('data-healthy', 'true');
    await expect(release).toHaveAttribute('data-pending', '1');
    await expect(release).toHaveText('Live: a1b2c3d4 · 1 change not live yet');
    // Each moving row names its state (GY-3600: the Work list's State column); the todo item waits in Up next.
    await expect(page.locator('.task-row.group-moving')).toHaveCount(2);
    await expect(row(page, 'GY-3').locator('[data-col="state"]')).toHaveText('Building');
    await expect(row(page, 'GY-4').locator('[data-col="state"]')).toHaveText('In review');
    await expect(row(page, 'GY-2')).toHaveClass(/group-up-next/);
    // Nothing clips at this width: the line wraps within the page.
    const clipped = await page.locator('.release-line').evaluateAll(nodes => nodes.map(element => element.scrollWidth > element.clientWidth + 1));
    expect(clipped).not.toContain(true);
  });
}

// GY-1979: on a sectioned page (Settings, Shipped) the top bar holds the release line and the
// section's tabs together — the bar grows with its content instead of holding a fixed height, so
// neither spills onto the page heading, at desktop or phone width.
for (const viewport of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'phone', width: 390, height: 844 }]) {
  test(`the release line and the section tabs share the top bar on ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await fixture(page, 'admin', { production: { observedAt: '2026-01-01T00:00:00Z', serving: 'a'.repeat(40), error: null, pending: ['GY-9'], incidents: [] } }); await login(page);
    await openPage(page, 'Tests', 'Test cases');
    const line = page.locator('.release-line');
    const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
    await expect(line).toBeVisible();
    await expect(tabs).toBeVisible();
    expect(await tabs.getByRole('button').count()).toBeGreaterThanOrEqual(2);
    const boxes = await page.evaluate(() => {
      const bounds = (element: Element | null) => { if (!element) return null; const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right }; };
      return { bar: bounds(document.querySelector('.top-bar')), line: bounds(document.querySelector('.release-line')), tabs: bounds(document.querySelector('nav.tabs')), heading: bounds(document.querySelector('.main h1')) };
    });
    const overlap = (a: { top: number; bottom: number; left: number; right: number }, b: { top: number; bottom: number; left: number; right: number }) =>
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1 && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1;
    // The bar contains both rows, they do not cover each other, and the page heading starts below the bar.
    expect(boxes.bar!.top).toBeLessThanOrEqual(boxes.line!.top + 1);
    expect(boxes.bar!.bottom).toBeGreaterThanOrEqual(boxes.tabs!.bottom - 1);
    expect(overlap(boxes.line!, boxes.tabs!)).toBe(false);
    expect(boxes.heading!.top).toBeGreaterThanOrEqual(boxes.bar!.bottom - 1);
  });
}

// GY-108: the board never said for how long, so an item waiting forty seconds looked exactly
// like one waiting fifty minutes. Every card now carries the time it has held its current status
// and says, in red and in words, when that is past the operator's thirty-minute threshold.
test('every moving row carries how long it has held its status, in red past thirty minutes, in the list and the item page', async ({ page }) => {
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const item = (key: string, title: string, minutesAgo: number) => ({ ...work, id: `fixture-${key.toLowerCase()}`, key, title,
    createdAt: at(30 * 24 * 60), stageEnteredAt: at(minutesAgo) });
  const items = [item('GY-20', 'Just moved', 29), item('GY-21', 'Stopped moving', 31)];
  await installApiFixture(page, { work: items, now: () => new Date().toISOString() });
  await page.goto('/?sign-in#work'); await login(page);
  const age = (key: string) => row(page, key).locator('.status-age');
  const colour = (key: string) => age(key).evaluate(element => getComputedStyle(element).color);
  const red = (value: string) => { const [r, g, b] = value.match(/\d+/g)!.map(Number); return r > g + 40 && r > b + 40; };
  // No control is pressed: the durations are on the untouched page, measured from when each item
  // entered its status rather than from the month-old creation date they share.
  await expect(age('GY-20')).toHaveText('29m');
  await expect(age('GY-21')).toContainText('31m overdue');
  expect(red(await colour('GY-21'))).toBe(true);
  expect(red(await colour('GY-20'))).toBe(false);
  // Red is never the only cue: the word survives greyscale and a screen reader, the triangle
  // beside it is decoration and is hidden from assistive technology, and the row is marked.
  await expect(age('GY-21').locator('.overdue-mark')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('[data-row]:has(.status-age.overdue)')).toHaveCount(1);
  await expect(page.locator('[data-row]:has(.status-age.overdue)')).toContainText('Stopped moving');
  // And so does the item page, from the same threshold. (The board view was removed by GY-161.)
  await row(page, 'GY-21').locator('.card-open').click();
  const drawer = itemPage(page, 'Stopped moving');
  await expect(drawer.locator('.status-age')).toContainText('31m overdue');
  expect(red(await drawer.locator('.status-age').evaluate(element => getComputedStyle(element).color))).toBe(true);
});

test('the work page shows one count row, the filters, each filtering to exactly its rows and nothing counted twice', async ({ page }) => {
  await fixture(page); await login(page);
  // The heading carries no count; the sidebar's Work entry carries no badge.
  await expect(workHeading(page)).toHaveText('Work');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Work', exact: true })).toHaveText(/Work$/);
  await expect(page.getByRole('navigation', { name: 'Main' }).locator('a small')).toHaveCount(0);
  await expect(page.locator('.stage-strip')).toHaveCount(0);
  // GY-3600: one row of filters, each with its count; pressing one shows exactly its rows, pressing it again shows every task.
  const filters = page.getByRole('group', { name: 'Filter work' }).getByRole('button');
  await expect(filters).toHaveText(['In flight 1', 'Stuck 0', 'Up next 0', 'Shipped today 0']);
  await expect(page.locator('[data-row]')).toHaveCount(1);
  await filters.nth(0).click();
  await expect(filters.nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-row]')).toHaveCount(1);
  await expect(page.getByRole('link', { name: /Browser fixture/ })).toBeVisible();
  await filters.nth(1).click();
  await expect(page.locator('[data-row]')).toHaveCount(0);
  await expect(filters).toHaveText(['In flight 1', 'Stuck 0', 'Up next 0', 'Shipped today 0']);
  await filters.nth(1).click();
  await expect(page.locator('[data-row]')).toHaveCount(1);
});

test('invalid login remains on login; whitespace is trimmed and loading never claims empty work', async ({ page }) => {
  const state = await fixture(page);
  await login(page, 'invalid', { dashboard: false });
  await expect(page.getByRole('alert')).toHaveText('That token was not accepted');
  await expect(page.getByLabel('Access token')).toBeVisible();
  await expect(workHeading(page)).toHaveCount(0);
  await expect(page.getByText('GitHub is not connected', { exact: false })).toHaveCount(0);
  state.pause = true; await login(page, '  browser-fixture  ', { dashboard: false });
  await expect(page.getByRole('status')).toContainText('Verifying');
  // Each paused request takes 500 ms, so a loaded run needs longer than the default wait.
  await expect(workHeading(page)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('main').locator('.top-bar .project-name').getByText('fixture/repository', { exact: true })).toBeVisible();
});

// GY-3468: each change of connection is seen on the dashboard's next 5 s poll. Waiting those polls out
// in real time took 20-27 s of the 30 s budget under gate load and failed 6 of 48; the page clock
// jumps past the poll interval instead, so the next read starts at once. A loaded host still takes
// seconds to answer that read and render it, so each wait allows the settled 15 s.
const nextPoll = (page: Page) => page.clock.runFor(5000), settled = { timeout: 15_000 };
test('connection loss labels stale data, recovers, and revoked sessions clear the dashboard', async ({ page }) => {
  await page.clock.install();
  const state = await fixture(page); await login(page);
  await waitForPollSettled(page, state.initialPoll);
  await expect(workHeading(page)).toBeVisible(settled);
  const connection = page.locator('.top-bar .connection');
  await expect(connection).toHaveCount(0, settled);
  state.offline = true; await nextPoll(page);
  await expect(connection).toHaveText('Offline · retrying', settled);
  await expect(page.getByRole('alert')).toHaveText('Reconnecting…');
  await expect(page.getByRole('link', { name: /Browser fixture/ })).toBeVisible();
  state.offline = false; await nextPoll(page);
  await expect(connection).toHaveCount(0, settled);
  await expect(page.getByRole('alert')).toHaveCount(0);
  state.unauthorized = true; await nextPoll(page);
  await expect(page.getByLabel('Access token')).toBeVisible(settled);
  await expect(page.getByRole('link', { name: /Browser fixture/ })).toHaveCount(0);
});

test('mobile sign out is reachable and removes the session', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await fixture(page); await login(page);
  const signOut = page.getByRole('button', { name: 'Sign out' });
  await expect(signOut).toBeVisible(); await signOut.click();
  await expect(page.getByLabel('Access token')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('graphyard-token'))).toBeNull();
});

async function checkDialog(page: Page, trigger: ReturnType<Page['getByRole']>) {
  await trigger.click(); const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Close/ })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  expect(await dialog.evaluate(e => e.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: /Close/ })).toBeFocused();
  await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0); await expect(trigger).toBeFocused();
}
test('both dialogs move, trap, and restore focus and close with Escape; an item page is left with Back or Escape', async ({ page }) => {
  const state = await fixture(page); await login(page);
  // The item is a page (GY-161), not a dialog: it takes focus on its Back control and Escape returns to the list.
  await cardSelect(page).click();
  await expect(itemPage(page, 'Browser fixture')).toBeVisible();
  await expect(page.getByRole('button', { name: '← Back' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(workHeading(page)).toBeVisible();
  await cardSelect(page).click(); await page.getByRole('button', { name: '← Back' }).click();
  await expect(workHeading(page)).toBeVisible();
  await checkDialog(page, page.getByRole('button', { name: '＋ New work item' }));
  await openPage(page, 'Tests', 'Test cases');
  await checkDialog(page, page.getByRole('button', { name: '＋ New test case' }));
  expect(state.writes).toBe(0);
});

test('reader has no creation controls; graph filters and search still work', async ({ page }) => {
  await fixture(page, 'reader'); await login(page);
  await expect(page.getByRole('link', { name: /Browser fixture/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '＋ New work item' })).toHaveCount(0);
  await page.getByLabel('Search work').fill('no matches');
  await expect(page.getByRole('link', { name: /Browser fixture/ })).toHaveCount(0);
  await page.getByLabel('Search work').fill('GY-1');
  await expect(page.getByRole('link', { name: /Browser fixture/ })).toBeVisible();
  // GY-3485: an empty test-case library is no tab for a reader, so there is nothing to create from.
  await sidebarEntry(page, 'Work');
  await expect(page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: 'Test cases', exact: true, includeHidden: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '＋ New test case' })).toHaveCount(0);
});

test('slice view names leads, workers, reviewers and bottlenecks and labels each session kind from data', async ({ page }) => {
  await fixture(page); await login(page);
  // Who works on what lives on the Workers page (GY-161).
  await sidebarEntry(page, 'Workers');
  const slices = page.getByRole('region', { name: 'Delivery slices' });
  await expect(slices.getByText('Product', { exact: true })).toBeVisible();
  await expect(slices.getByText('Pine')).toBeVisible();
  // Only the slice that actually has a lead is labelled with a lead's session kind.
  await expect(slices.getByText('AI lead', { exact: true })).toHaveCount(1);
  await expect(slices.getByText('No lead assigned', { exact: true })).toHaveCount(2);
  await expect(slices.getByText('Unassigned', { exact: true })).toHaveCount(2);
  const product = slices.locator('.slice-card').first();
  // Capacity is engineers, not leases: Atlas holds GY-1 and GY-3 but occupies one seat.
  await expect(product).toContainText('2 active engineers · 3 claimed items · 1 bottleneck');
  // Workers, reviewers and bottlenecks are named, and each identity carries its declared kind.
  await expect(product).toContainText('GY-1 · Atlas');
  await expect(product).toContainText('GY-2 · Rivera');
  await expect(product).toContainText('GY-3 · Atlas');
  await expect(product.locator('.session .identity.ai')).toHaveCount(2);
  await expect(product.locator('.session .identity.human')).toHaveCount(1);
  await expect(product).toContainText('GY-1 — Independent review required');
  await expect(slices.locator('.slice-card').nth(1)).toContainText('Bottlenecks: none');
  await expect(slices).toContainText('Independent review/proof sessions (2):');
  await expect(slices).toContainText('Rowan');
  await expect(slices).toContainText('legacy-proof');
  await expect(slices.getByText('Session kind undeclared', { exact: true })).toHaveCount(1);
  // The signed-in summary names the role as the owner reads it, never the principal id (GY-3483), and carries no session-kind badge (GY-161, AC-10).
  const session = page.locator('.top-bar');
  await expect(session.locator('.signed-in')).toHaveText('Owner');
  await expect(session.locator('.identity')).toHaveCount(0);
});

test('an AI session is named in the signed-in summary without a session-kind badge', async ({ page }) => {
  await fixture(page, 'worker'); await login(page);
  const session = page.locator('.top-bar');
  await expect(session.locator('.signed-in')).toHaveText('Maintainer', { timeout: 15_000 });
  await expect(session.locator('.identity')).toHaveCount(0);
});

test('a delayed post-create refresh cannot restore the signed-out session or leak into a new login', async ({ page }) => {
  await fixture(page); await login(page);
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let requested!: () => void;
  const pending = new Promise<void>(resolve => { requested = resolve; });
  let created = false;
  await page.route('**/api/work*', async route => {
    if (route.request().method() === 'POST') { expect(route.request().postDataJSON().policy).toEqual({ review: true, checks: ['test', 'typecheck'] }); created = true; return route.fulfill({ json: work }); }
    if (!created) return route.fallback();
    requested(); await held; return route.fulfill({ json: {work:[work],now:'2026-01-01T00:00:00Z'} });
  });
  await page.getByRole('button', { name: '＋ New work item' }).click();
  await page.getByLabel('Title', { exact: true }).fill('Delayed creation');
  await page.getByLabel('Why it helps users').fill('Sessions never leak data.');
  await page.getByLabel('Why it is the simplest thing that works').fill('One guard on the session epoch.');
  await page.getByRole('dialog', { name: 'New work item' }).getByText('Advanced', { exact: true }).click();
  await page.getByLabel('Acceptance criterion').fill('No data crosses sessions');
  await page.getByLabel('Required proof').fill('manual:session');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await pending;
  await page.getByRole('button', { name: 'Sign out' }).click();
  const oldResponse = page.waitForResponse(response => response.url().endsWith('/api/work-snapshot') && response.status() === 200);
  resume(); await oldResponse;
  // Let the old response's React updates settle before attempting another login.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  let rejectLogin!: () => void;
  const rejected = new Promise<void>(resolve => { rejectLogin = resolve; });
  await page.route('**/api/status', async route => { await rejected; return route.fulfill({ status: 401, json: { error: 'Rejected', code: 'session_expired' } }); });
  await login(page, 'invalid', { dashboard: false });
  await expect(page.getByRole('status')).toContainText('Verifying');
  await expect(workHeading(page)).toHaveCount(0);
  rejectLogin();
  await expect(page.getByRole('alert')).toHaveText('That token was not accepted');
  await expect(page.getByLabel('Access token')).toBeVisible();
  await expect(page.getByRole('link', { name: /Browser fixture/ })).toHaveCount(0);
  await expect(workHeading(page)).toHaveCount(0);
});

 test('polling retains loaded history when an event refresh fails', async ({ page }) => {
  await page.clock.install();
  const state = await fixture(page); let eventReads = 0;
  await page.route('**/api/events**', route => {
    eventReads++;
    return eventReads === 1 ? route.fulfill({ json: [{ seq: 1, kind: 'fixture-created', actor: 'fixture', created_at: '2026-01-01T00:00:00Z' }] }) : route.fulfill({ status: 503, json: { error: 'History temporarily unavailable' } });
  });
  await login(page); await waitForPollSettled(page, state.initialPoll); await cardSelect(page).click(); await fullHistory(page);
  await expect(itemPage(page).getByText('fixture-created', { exact: true })).toBeVisible();
  await nextPoll(page);
  await expect.poll(() => eventReads, { timeout: 10000 }).toBeGreaterThan(1);
  await expect(itemPage(page).getByText('fixture-created', { exact: true })).toBeVisible();
 });

test('history groups observation noise and bounds expanded rows without losing other events', async ({ page }) => {
  await fixture(page);
  const events = Array.from({ length: 60 }, (_, i) => ({ seq: 60 - i, kind: i < 40 ? 'github.observed' : `work.event-${i}`, actor: 'github', created_at: new Date(Date.UTC(2026, 0, 1, 0, 60 - i)).toISOString() }));
  await page.route('**/api/events**', route => route.fulfill({ json: events }));
  await login(page); await cardSelect(page).click(); await fullHistory(page);
  const history = page.getByRole('region', { name: 'Work history', exact: true });
  await expect(history.getByText('github.observed × 40', { exact: true })).toBeVisible();
  await expect(history.locator('.timeline > div')).toHaveCount(20);
  await history.getByRole('button', { name: 'Show more history' }).click();
  await expect(history.locator('.timeline > div')).toHaveCount(21);
  await expect(history.getByText('work.event-59', { exact: true })).toBeAttached();
  await history.getByLabel('Group consecutive GitHub observations').uncheck();
  await expect(history.locator('.timeline > div')).toHaveCount(20);
  await history.getByRole('button', { name: 'Show more history' }).click();
  await expect(history.locator('.timeline > div')).toHaveCount(40);
  const bounds = await history.getByRole('region', { name: 'History entries' }).evaluate(e => ({ height: e.clientHeight, content: e.scrollHeight }));
  expect(bounds.height).toBeLessThanOrEqual(320); expect(bounds.content).toBeGreaterThan(bounds.height);
  await history.getByRole('button', { name: 'Show less history' }).click();
  await expect(history.locator('.timeline > div')).toHaveCount(20);
});

 test('retired review providers are absent from item editing and creation', async ({page}) => {
  await fixture(page);
  await page.route('**/api/status',route=>route.fulfill({json:{actor:{id:'fixture',role:'admin'},github:true,reviewProviders:['github'],repository:'fixture/repository',jobs:[]}}));
  await login(page);await cardSelect(page).click();await editMenu(page);
  await expect(page.getByRole('button',{name:/Use .* review/})).toHaveCount(0);
  await expect(page.getByText(/Codex review is unavailable/)).toHaveCount(0);
  await page.getByRole('button',{name:'← Back'}).click();await page.getByRole('button',{name:'New work item'}).click();
  await expect(page.getByLabel('Code review provider')).toHaveCount(0);
  await expect(page.locator('option[value="codex"], option[value="agent"]')).toHaveCount(0);
 });

 test('lease activity uses the work snapshot time despite a later status response', async ({page}) => {
  await fixture(page);
  const assigned={...work,lease:{owner:'worker-a',epoch:1,expiresAt:'2026-01-01T00:01:00Z'},lastAssignment:{owner:'worker-a',epoch:1,displayName:'Atlas',runtime:'Codex'}};
  await page.route('**/api/work-snapshot',route=>route.fulfill({json:{work:[assigned],now:'2026-01-01T00:00:00Z'}}));
  await page.route('**/api/status',route=>route.fulfill({json:{actor:{id:'fixture',role:'reader'},github:true,jobs:[],now:'2026-01-01T00:02:00Z'}}));
  // The item view names the active worker; a lapsed lease would read "Last worked by".
  await login(page);await cardSelect(page).click();await technicalDetails(page);const owner=itemPage(page).locator('.assignment-details');
  await expect(owner).toHaveText('Atlas · Codex');await expect(owner).not.toContainText('Last worked by');
 });

 test('maximum-length agent labels fit the work rows and remain available in details', async ({page}) => {
  await fixture(page);
  const displayName='A'.repeat(100),runtime='R'.repeat(80),identity=`${displayName} · ${runtime}`;
  const assigned={...work,lease:{owner:'worker-a',epoch:1,expiresAt:'2026-01-01T00:01:00Z'},lastAssignment:{owner:'worker-a',epoch:1,displayName,runtime}};
  await page.route('**/api/work-snapshot',route=>route.fulfill({json:{work:[assigned],now:'2026-01-01T00:00:00Z'}}));
  await login(page);
  // The row names its Builder (GY-3600); a long label wraps inside its cell rather than overflowing the row.
  const card=page.locator('[data-row]').first();
  const bounds=await card.evaluate(e=>({card:e.clientWidth,content:e.scrollWidth}));
  expect(bounds.content).toBeLessThanOrEqual(bounds.card);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await card.locator('.card-open').click();await technicalDetails(page);const details=itemPage(page).locator('.assignment-details');
  await expect(details).toHaveText(identity);
  await expect(itemPage(page)).toContainText('Worker ID: worker-a');
  expect(await details.evaluate(e=>e.scrollWidth<=e.clientWidth)).toBe(true);
 });

const scenarioDelayMs = Number(process.env.DASHBOARD_SCENARIO_DELAY_MS ?? 0);
const scenarioDelayLogged = new Set<string>();
async function delayScenarioRoute(tag: string) {
  if (!scenarioDelayMs) return;
  if (!scenarioDelayLogged.has(tag)) { scenarioDelayLogged.add(tag); console.log(`${tag}: delayed ${scenarioDelayMs} ms`); }
  await new Promise(resolve => setTimeout(resolve, scenarioDelayMs));
}
const isScenarioApi = (url: string) => new URL(url).pathname === '/api/scenarios';
/** Opens Test cases and waits for ScenarioLibrary's own initial GET /api/scenarios response to settle. */
async function openTestCases(page: Page) {
  await sidebarEntry(page, 'Work');
  const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
  await expect(tabs).toBeVisible();
  const advanced = tabs.locator('details.tabs-advanced');
  const btn = tabs.getByRole('button', { name: 'Test cases', exact: true });
  if (!(await btn.isVisible()) && (await advanced.count())) await advanced.locator('summary').click();
  const read = page.waitForRequest(req => isScenarioApi(req.url()) && req.method() === 'GET');
  await btn.click();
  await (await read).response();
}

test('scenario loading, failure, retry and real empty library are distinct', async ({ page }) => {
  await fixture(page); let release: () => void = () => {}; let failing = true;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/scenarios', async route => {
    await pending;
    await delayScenarioRoute('dashboard-scenario-retry');
    return route.fulfill(failing ? { status: 503, json: { error: 'Runner catalog unavailable' } } : { json: [] });
  });
  await login(page);
  const initialRead = page.waitForRequest(req => isScenarioApi(req.url()) && req.method() === 'GET');
  await openPage(page, 'Tests', 'Test cases');
  const initialRequest = await initialRead;
  await expect(page.getByRole('status')).toHaveText('Loading test cases…');
  await expect(page.getByText('No test cases yet.')).toHaveCount(0);
  release(); await initialRequest.response();
  await expect(page.getByRole('alert')).toContainText('unavailable');
  await expect(page.getByText('No test cases yet.')).toHaveCount(0);
  failing = false;
  const retryRead = page.waitForResponse(response => isScenarioApi(response.url()) && response.request().method() === 'GET' && response.status() === 200);
  await page.getByRole('button', { name: 'Retry loading test cases' }).click();
  await retryRead;
  await expect(page.getByText('No test cases yet.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

const savedScenario = { id: 'saved-case', title: 'Saved case', purpose: 'Proves the library survives a failed re-read', setup: ['a condition'], steps: ['an action'], expected: ['an assertion'], environment: 'staging', runner: 'Playwright', testPath: 'tests/e2e/saved.spec.ts', revision: 1, hash: 'abc123', createdAt: '2026-01-01T00:00:00Z', createdBy: 'fixture' };
async function publishCase(page: Page, id: string) {
  await page.getByRole('button', { name: '＋ New test case' }).click();
  await page.getByLabel('Stable ID').fill(id);
  await page.getByLabel('Title', { exact: true }).fill('Published case');
  await page.getByLabel('Purpose').fill('Publishes while the catalog read fails');
  await page.getByLabel('Steps — one action per line').fill('an action');
  await page.getByLabel('Expected results — one assertion per line').fill('an assertion');
  await page.getByLabel('Test file in Git').fill('tests/e2e/published.spec.ts');
  const published = page.waitForResponse(response => isScenarioApi(response.url()) && response.request().method() === 'POST');
  const reread = page.waitForResponse(response => isScenarioApi(response.url()) && response.request().method() === 'GET');
  reread.catch(() => {});
  await page.getByRole('button', { name: 'Publish test case' }).click();
  if ((await published).ok()) await reread;
}

test('a failed re-read keeps already-observed test cases visible and marks them stale', async ({ page }) => {
  await fixture(page); let reads = false;
  await page.route('**/api/scenarios', async route => {
    await delayScenarioRoute('dashboard-scenario-publish');
    return route.request().method() === 'POST' ? (reads = true, route.fulfill({ json: savedScenario }))
      : reads ? route.fulfill({ status: 503, json: { error: 'Runner catalog unavailable' } }) : route.fulfill({ json: [savedScenario] });
  });
  await login(page); await openTestCases(page);
  await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
  await publishCase(page, 'published-case');
  await expect(page.getByRole('alert')).toContainText('unavailable');
  await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
  await expect(page.getByText('Previously loaded definitions are shown; they may be stale.')).toBeVisible();
  await expect(page.getByText('No test cases yet.')).toHaveCount(0);
});

test('a failed re-read reports unknown contents instead of claiming an empty or shown library', async ({ page }) => {
  await fixture(page); let reads = false;
  await page.route('**/api/scenarios', async route => {
    await delayScenarioRoute('dashboard-scenario-publish');
    return route.request().method() === 'POST' ? (reads = true, route.fulfill({ json: savedScenario }))
      : reads ? route.fulfill({ status: 503, json: { error: 'Runner catalog unavailable' } }) : route.fulfill({ json: [] });
  });
  await login(page); await openTestCases(page);
  await expect(page.getByText('No test cases yet.')).toBeVisible();
  await publishCase(page, 'published-case');
  await expect(page.getByRole('alert')).toContainText('unavailable');
  await expect(page.getByText('No test cases yet.')).toHaveCount(0);
  await expect(page.getByText('Previously loaded definitions are shown; they may be stale.')).toHaveCount(0);
  await expect(page.getByText('The library could not be re-read; its current contents are unknown.')).toBeVisible();
  await expect(page.getByText('Test cases could not be re-read. Retry to observe the library.')).toBeVisible();
});

test('a rejected publish never reports the library as unread or stale', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/scenarios', async route => {
    await delayScenarioRoute('dashboard-scenario-publish');
    return route.request().method() === 'POST'
      ? route.fulfill({ status: 400, json: { error: 'Stable ID exceeds 100 characters' } }) : route.fulfill({ json: [savedScenario] });
  });
  await login(page); await openTestCases(page);
  await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
  await publishCase(page, 'rejected-case');
  await expect(page.getByRole('alert')).toContainText('Stable ID exceeds 100 characters');
  await page.getByRole('button', { name: 'Close form' }).click();
  await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('Previously loaded definitions are shown; they may be stale.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry loading test cases' })).toHaveCount(0);
});

test('a rejected publish leaves a confirmed empty library reported as empty', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/scenarios', async route => {
    await delayScenarioRoute('dashboard-scenario-publish');
    return route.request().method() === 'POST'
      ? route.fulfill({ status: 400, json: { error: 'Stable ID exceeds 100 characters' } }) : route.fulfill({ json: [] });
  });
  await login(page); await openTestCases(page);
  await expect(page.getByText('No test cases yet.')).toBeVisible();
  await publishCase(page, 'rejected-case');
  await expect(page.getByRole('alert')).toContainText('Stable ID exceeds 100 characters');
  await page.getByRole('button', { name: 'Close form' }).click();
  await expect(page.getByText('No test cases yet.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('The library could not be re-read; its current contents are unknown.')).toHaveCount(0);
  await expect(page.getByText('Test cases could not be re-read. Retry to observe the library.')).toHaveCount(0);
});

test('a publish error is not carried into the next form', async ({ page }) => {
  await fixture(page); let reject = true;
  await page.route('**/api/scenarios', async route => {
    await delayScenarioRoute('dashboard-scenario-publish');
    return route.request().method() === 'POST'
      ? (reject ? route.fulfill({ status: 400, json: { error: 'Stable ID exceeds 100 characters' } }) : route.fulfill({ json: savedScenario }))
      : route.fulfill({ json: [] });
  });
  await login(page); await openTestCases(page);
  await expect(page.getByText('No test cases yet.')).toBeVisible();
  await publishCase(page, 'rejected-case');
  await expect(page.getByRole('alert')).toContainText('Stable ID exceeds 100 characters');
  await page.getByRole('button', { name: 'Close form' }).click();
  reject = false; await page.getByRole('button', { name: '＋ New test case' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('work details explain missing proof and operator can revise explicit criteria', async ({ page }) => {
  const state = await fixture(page); await login(page);
  await cardSelect(page).click();
  await expect(itemPage(page).locator('.marker-pending')).toContainText('manual:browser pending');
  await technicalDetails(page);
  await expect(page.getByText('AC-1 · manual:browser · unmeasured')).toBeVisible();
  await editMenu(page);
  await page.getByRole('button', { name: 'Revise requirements', exact: true }).click();
  const form = page.getByRole('form', { name: 'Revise requirements' });
  await form.getByRole('button', { name: 'Add criterion' }).click();
  await form.getByLabel('Observable outcome').nth(1).fill('An explicit second outcome');
  await form.getByLabel('Required proofs (comma separated)').nth(1).fill('integration:second');
  await form.getByLabel('Reason for revision').fill('New behavior discovered during planning');
  let body: any;
  await page.route('**/api/work/fixture-work/requirements', async route => { body = route.request().postDataJSON(); await route.fulfill({ json: work }); });
  await form.getByRole('button', { name: 'Save requirement revision' }).click();
  await expect(form).toHaveCount(0);
  expect(body.expectedPolicyRevision).toBe(1); expect(body.criteria[1]).toEqual({ id: 'AC-2', text: 'An explicit second outcome', proofs: ['integration:second'] });
  expect(body.reason).toBe('New behavior discovered during planning'); expect(state.writes).toBe(0);
});

test('releases view labels verification precisely, shows membership and reports failures honestly', async ({ page }) => {
  await fixture(page); let fail = true;
  const release = { id: 'release-1', revision: 1, environment: { id: 'production', revision: 1 }, sourceSha: 'a'.repeat(40), buildId: 'build', manifest: [{ service: 'api', digest: `sha256:${'1'.repeat(64)}` }], manifestHash: 'h', createdAt: '2026-01-01T00:00:00Z', createdBy: 'operator',
    members: [{ workId: work.id, key: 'GY-1', mergeSha: 'e'.repeat(40), included: true }, { workId: 'other', key: 'GY-2', mergeSha: 'f'.repeat(40), included: false, note: 'Reverted' }] };
  const environment = { environmentId: 'production', generation: 2, expected: { releaseId: 'release-1', releaseRevision: 1, manifestHash: 'h', buildId: 'build', policyRevision: 1, approvalId: null, selectedAt: '2026-01-01T00:00:00Z', selectedBy: 'operator' },
    history: [{ generation: 1, releaseId: 'release-0', releaseRevision: 1, policyRevision: 1, selectedAt: '2025-12-31T00:00:00Z', selectedBy: 'operator', outcome: 'verified', verifiedAt: '2025-12-31T00:10:00Z', supersededAt: '2026-01-01T00:00:00Z' }, { generation: 2, releaseId: 'release-1', releaseRevision: 1, policyRevision: 1, selectedAt: '2026-01-01T00:00:00Z', selectedBy: 'operator', outcome: 'selected' }],
    coverage: {}, verification: { generation: 2, status: 'mismatched', reasons: ['Instance api-1 of api runs sha256:ffff instead of sha256:1111'], interval: null, evaluatedAt: '2026-01-01T00:01:00Z', verifiedAt: null },
    incidents: [{ id: 'incident', generation: 1, releaseId: 'release-0', releaseRevision: 1, at: '2025-12-31T01:00:00Z', observationId: 'obs', reasons: ['Instance api-1 of api is unhealthy'] }], cursor: 9, lastNotification: { at: '2026-01-01T00:00:30Z', provider: 'railway', payloadHash: 'x' } };
  const rollback = { id: 'rollback-1', environmentId: 'production', environmentRevision: 1, generation: 2, failed: { releaseId: 'release-0', releaseRevision: 1, generation: 1, manifestHash: 'g', incidentIds: ['incident'] }, target: { releaseId: 'release-1', releaseRevision: 1, manifestHash: 'h', approvalId: null, verifiedAt: '2025-12-30T00:00:00Z' },
    reason: 'Incident', automatic: true, requestedBy: 'graphyard', requestedAt: '2026-01-01T00:00:00Z', repairWorkId: null, state: 'applied', verifiedAt: null, interval: null, history: [],
    operation: { id: 'op-12345678', registration: { id: 'rollback', revision: 1 }, principal: 'railway-rollback', epoch: 1, fencing: 'provider', claimedAt: '2026-01-01T00:00:10Z', precondition: { environment: 'production', generation: 2, expectedRunning: 'g', token: 't' }, outcome: 'applied', settledAt: '2026-01-01T00:00:40Z', providerOperationId: 'dep-9', detail: null, resolvedBy: null, evidence: null, reports: [] } };
  await page.route('**/api/delivery', route => route.fulfill(fail ? { status: 503, json: { error: 'Delivery state unavailable' } } : { json: { environments: [environment], releases: [release], rollbacks: [rollback], now: '2026-01-01T00:02:00Z' } }));
  await login(page); await openPage(page, 'Work', 'Releases');
  await expect(page.getByRole('heading', { name: 'Releases', level: 1 })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Delivery state unavailable');
  await expect(page.getByText('No release selected yet.')).toHaveCount(0);
  fail = false; await page.getByRole('button', { name: 'Retry loading releases' }).click();
  const card = page.locator('.scenario-card'); await expect(card).toHaveCount(1);
  await expect(card).toContainText('production · generation 2');
  await expect(card).toContainText('Running artifacts differ from the expected release');
  await expect(card).toContainText('Instance api-1 of api runs sha256:ffff instead of sha256:1111');
  await expect(card).toContainText('✓ GY-1 · merge eeeeeeee');
  await expect(card).toContainText('× GY-2 · merge ffffffff · excluded (reverted) · Reverted');
  await expect(card).toContainText('Incidents (1)');
  await expect(card).toContainText('Rollbacks (1)');
  await expect(card).toContainText('release-0 r1 → release-1 r1 · applied · automatic · operation op-12345 by railway-rollback (provider fencing, applied) · provider applied it; not complete until the target is observed and verified');
  await expect(card).toContainText('a hint to observe again, not proof');
  await card.getByText('Selection history (2)').click();
  await expect(card).toContainText('Generation 1 · release-0 r1 · verified');
  await expect(card).toContainText('Generation 2 · release-1 r1 · selected');
  await expect(page.getByText('Verified in production')).toHaveCount(0);
});

const prHref = 'https://github.com/fixture/repository/pull/1', commitHref = `https://github.com/fixture/repository/commit/${work.candidate!.sha}`;
const cardPrLink = (page: Page) => page.getByRole('link', { name: 'PR #1, open pull request for GY-1 in GitHub' });
// GY-3599: the item page links its pull request once, in the header.
const changeLink = (page: Page) => itemPage(page).getByRole('link', { name: 'PR #1, open pull request for GY-1 in GitHub' });
// A commit reads as its first eight characters (GY-168); the whole SHA is its title and link.
const shortSha = work.candidate!.sha.slice(0, 8);
const detailShaLink = (page: Page) => itemPage(page).getByRole('link', { name: `${shortSha}, open commit for GY-1 in GitHub` });
// The accent token (web/style.css --accent, the approved #c5e69b).
const focusRing = { outlineStyle: 'solid', outlineWidth: '2px', outlineColor: 'rgb(197, 230, 155)' };
const outline = (target: Locator) => target.evaluate(e => { const s = getComputedStyle(e); return { outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, outlineColor: s.outlineColor }; });
// An interactive element nested inside a button (or ARIA button) may be exposed as
// presentational content, so the dashboard must never nest one.
const nestedInteractives = (page: Page) => page.evaluate(() => [...document.querySelectorAll('button, [role="button"]')].flatMap(host =>
  [...host.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [tabindex]')].map(child => `${host.tagName}.${host.className} > ${child.tagName}.${child.className}`)));

test('card and ownership candidate references link to the exact PR and commit in the configured repository', async ({ page }) => {
  const state = await fixture(page); await login(page);
  // On the context, so the popups the links open are stubbed too: a page route never reaches them (GY-3261).
  await page.context().route('https://github.com/**', route => route.fulfill({ body: 'GitHub destination stub' }));
  const cardLink = cardPrLink(page);
  await expect(cardLink).toHaveAttribute('href', prHref);
  await expect(cardLink).toContainText('PR #1');
  await expect(cardLink).toHaveAttribute('target', '_blank');
  await expect(cardLink).toHaveAttribute('rel', 'noopener noreferrer');
  const [popup] = await Promise.all([page.waitForEvent('popup'), cardLink.click()]);
  expect(popup.url()).toBe(prHref); await popup.close();
  await expect(itemPage(page)).toHaveCount(0);
  await cardSelect(page).click();
  // GY-3599: the header links the pull request; the commit is linked under Technical details.
  const prLink = changeLink(page);
  await expect(prLink).toHaveCount(1);
  await technicalDetails(page);
  await expect(prLink).toHaveAttribute('href', prHref);
  const shaLink = detailShaLink(page);
  await expect(shaLink).toHaveAttribute('href', commitHref);
  for (const link of [prLink, shaLink]) {
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  await expect(shaLink.locator('code')).toHaveText(shortSha);
  await expect(shaLink.locator('code')).toHaveAttribute('title', work.candidate!.sha);
  const [prPopup] = await Promise.all([page.waitForEvent('popup'), prLink.click()]);
  expect(prPopup.url()).toBe(prHref); await prPopup.close();
  const [commitPopup] = await Promise.all([page.waitForEvent('popup'), shaLink.click()]);
  expect(commitPopup.url()).toBe(commitHref); await commitPopup.close();
  expect(state.writes).toBe(0);
});

test('the card selection control and the candidate PR link are sibling interactive elements', async ({ page }) => {
  await fixture(page); await login(page);
  const cardLink = cardPrLink(page);
  await expect(cardLink).toBeVisible();
  await expect(cardSelect(page)).toBeVisible();
  // The link must not sit inside the selection control, and no card may claim the
  // button role around it: nested interactives can be hidden from assistive tech.
  expect(await cardLink.evaluate(e => e.closest('button, [role="button"]') !== null)).toBe(false);
  expect(await page.locator('[data-row]').first().evaluate(e => e.getAttribute('role'))).toBe(null);
  expect(await nestedInteractives(page)).toEqual([]);
  await cardSelect(page).click();
  // The pull request link in the header and the commit link under Technical details nest in no button.
  await technicalDetails(page);
  await expect(changeLink(page)).toBeVisible();
  expect(await changeLink(page).evaluate(e => e.closest('button, [role="button"]') !== null)).toBe(false);
  expect(await detailShaLink(page).evaluate(e => e.closest('button, [role="button"]') !== null)).toBe(false);
  expect(await nestedInteractives(page)).toEqual([]);
});

for (const viewport of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'mobile', width: 390, height: 844 }]) {
  test(`candidate references keep keyboard access, focus treatment, and selection on ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await fixture(page); await login(page);
    const cardLink = cardPrLink(page);
    await expect(cardLink).toBeVisible();
    const select = cardSelect(page);
    // Reach the control the way a keyboard user does, so :focus-visible applies.
    await select.focus(); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
    await expect(select).toBeFocused();
    expect(await outline(select)).toEqual(focusRing);
    // The PR link is the row's next keyboard stop.
    await page.keyboard.press('Tab');
    await expect(cardLink).toBeFocused();
    expect(await outline(cardLink)).toEqual(focusRing);
    await select.focus(); await page.keyboard.press('Enter');
    const dialog = itemPage(page); await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: '← Back' })).toBeFocused();
    // GY-3599: the header's pull request link is the next keyboard stop; the commit is reached under
    // Technical details, with the same focus treatment.
    await page.keyboard.press('Tab');
    const prLink = changeLink(page);
    await expect(prLink).toBeFocused();
    expect(await outline(prLink)).toEqual(focusRing);
    await technicalDetails(page);
    for (let stop = 0; stop < 8 && !await detailShaLink(page).evaluate(e => e === document.activeElement); stop++) await page.keyboard.press('Tab');
    await expect(detailShaLink(page)).toBeFocused();
    expect(await outline(detailShaLink(page))).toEqual(focusRing);
    // Linking the SHA must not turn it into an unreadable widget: the text stays
    // selectable with the ordinary gestures, and the whole SHA is its title.
    await page.context().route('https://github.com/**', route => route.fulfill({ body: 'GitHub destination stub' }));
    const shaText = detailShaLink(page).locator('code');
    expect(await shaText.evaluate(e => getComputedStyle(e).userSelect)).toBe('text');
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await expect(shaText).toHaveText(shortSha);
    await expect(shaText).toHaveAttribute('title', work.candidate!.sha);
    // A wrapped SHA would break the drag gesture below and hide characters on mobile.
    expect(await shaText.evaluate(e => e.getClientRects().length)).toBe(1);
    await shaText.dblclick();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(shortSha);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    const shaBox = (await shaText.boundingBox())!;
    await page.mouse.move(shaBox.x - 3, shaBox.y + shaBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(shaBox.x + shaBox.width + 3, shaBox.y + shaBox.height / 2, { steps: 10 });
    expect(await page.evaluate(() => window.getSelection()?.toString())).toContain(shortSha);
    await page.mouse.up();
    await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
    await expect(page.locator('[data-row]').first()).toBeVisible();
    await select.focus(); await page.keyboard.press('Enter');
    await expect(itemPage(page)).toBeVisible();
    await expect(itemPage(page).getByText('Next:', { exact: true })).toBeVisible();
  });
}

test('an unconfigured GitHub repository renders candidate references as non-link text', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/status', route => route.fulfill({ json: { actor: { id: 'fixture', role: 'admin' }, github: false, reviewProviders: ['github'], repository: null, jobs: [] } }));
  await login(page);
  await expect(cardPrLink(page)).toHaveCount(0);
  await expect(page.locator('[data-col="pr"]').getByText('PR #1', { exact: true })).toBeVisible();
  await cardSelect(page).click();
  const dialog = itemPage(page);
  // With no repository there is nothing to link: the header names the pull request as text.
  await expect(dialog.getByText('PR #1', { exact: true })).toBeVisible();
  await technicalDetails(page);
  await expect(dialog.getByText(shortSha, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('link', { name: /open pull request|open commit/ })).toHaveCount(0);
});

test('legacy abbreviated SHAs and invalid candidate references never become links', async ({ page }) => {
  await fixture(page);
  const cases = [
    { candidate: { pr: 1, sha: 'abcdef123456' }, shaText: 'abcdef12', prHref, commitHref: null },
    { candidate: { pr: 0, sha: work.candidate!.sha }, shaText: shortSha, prHref: null, commitHref },
    { candidate: { pr: 1, sha: 'not-a-sha' }, shaText: 'not-a-sha', prHref, commitHref: null }];
  for (const { candidate, shaText, prHref: expectedPr, commitHref: expectedCommit } of cases) {
    await page.route('**/api/work-snapshot', route => route.fulfill({ json: { work: [{ ...work, candidate }], now: '2026-01-01T00:00:00Z' } }));
    await login(page);
    await expect(page.locator('[data-row]').getByRole('link', { name: /open pull request/ })).toHaveCount(expectedPr ? 1 : 0);
    if (expectedPr) await expect(page.locator('[data-row]').getByRole('link', { name: /open pull request/ })).toHaveAttribute('href', expectedPr);
    await cardSelect(page).click();
    const dialog = itemPage(page);
    // The change's commit sits under Technical details; the header links the pull request when it can.
    await technicalDetails(page);
    await expect(dialog.getByText(shaText, { exact: true })).toBeVisible();
    const change = changeLink(page);
    await expect(change).toHaveCount(expectedPr ? 1 : 0);
    if (expectedPr) await expect(change).toHaveAttribute('href', expectedPr);
    await expect(dialog.getByRole('link', { name: /open commit/ })).toHaveCount(expectedCommit ? 1 : 0);
    if (expectedCommit) await expect(dialog.getByRole('link', { name: /open commit/ })).toHaveAttribute('href', expectedCommit);
    await page.getByRole('button', { name: '← Back' }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
  }
  await page.route('**/api/work-snapshot', route => route.fulfill({ json: { work: [{ ...work, candidate: null }], now: '2026-01-01T00:00:00Z' } }));
  await login(page);
  await expect(page.locator('[data-row] [data-col="pr"]').getByRole('link')).toHaveCount(0);
  await expect(page.locator('[data-row] [data-col="pr"]')).toBeVisible();
});

test('the Tests panel lists each criterion proof with its result from the merge trial, or not run yet without one (GY-2091)', async ({ page }) => {
  const sha40 = 'e'.repeat(40);
  const trial = { key: 'GY-1', state: 'intent', head: work.candidate!.sha, baseTip: 'd'.repeat(40), mergeSha: sha40, risk: null, intentAt: '2026-01-01T00:00:00Z', pushedAt: null, observedTip: null, refusal: null, events: 2,
    trial: { head: work.candidate!.sha, mergeSha: sha40, proofs: { 'unit:a': { executed: 2, failed: 0 }, 'integration:b': { executed: 1, failed: 1 } }, build: 'pass', testFiles: 12 } };
  const item = (ledger: object | null) => ({ ...work, criteria: [{ id: 'AC-1', text: 'The tests pass', proofs: ['unit:a', 'integration:b'] }], mergeLedger: ledger });
  await fixture(page);
  await page.route('**/api/work-snapshot', route => route.fulfill({ json: { work: [item(trial)], now: '2026-01-01T00:00:00Z' } }));
  await login(page);
  await cardSelect(page).click();
  // GY-3392: the trials fold with the gate detail, under Technical details.
  await technicalDetails(page);
  const panel = itemPage(page).locator('section[aria-label="Tests"]');
  await expect(panel.getByText(/Merge trial of eeeeeeee: build passed · 12 test files ran/)).toBeVisible();
  await expect(panel.getByText('1 of 2 passed on the current head')).toBeVisible();
  await expect(panel.locator('[data-case="a"]')).toContainText('✓ passed unit:a · AC-1');
  await expect(panel.locator('[data-case="a"]')).toContainText('2 executed in the merge trial');
  await expect(panel.locator('[data-case="b"]')).toContainText('× failed integration:b · AC-1');
  await expect(panel.locator('[data-case="b"]')).toContainText('1 executed in the merge trial · 1 failed');
  // Without a trial of the head nothing has judged the proofs yet.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.route('**/api/work-snapshot', route => route.fulfill({ json: { work: [item(null)], now: '2026-01-01T00:00:00Z' } }));
  await login(page);
  await cardSelect(page).click();
  await technicalDetails(page);
  const waiting = itemPage(page).locator('section[aria-label="Tests"]');
  await expect(waiting.locator('[data-case="a"]')).toContainText('○ not run yet unit:a');
  await expect(waiting.locator('[data-case="b"]')).toContainText('○ not run yet integration:b');
  await expect(waiting.getByText(/Merge trial of/)).toHaveCount(0);
});
