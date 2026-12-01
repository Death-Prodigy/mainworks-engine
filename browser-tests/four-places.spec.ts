import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { encodeLoopCheckoutTrust, loopPresenceHeader, loopStallAlarmHeader, loopSupervisionHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';
import { serveXterm } from './xterm';
import { proposedRuntimes } from '../src/model/registry';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane } from './signed-in';

const plane = (context: BrowserContext, label: string) => openLivePlane(context, label, {
  principals: [{ id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }, { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' }],
});

async function loopRead(url: string, alarm: string | null) {
  const read = await fetch(`${url}/api/work-snapshot`, {
    headers: {
      Authorization: 'Bearer test-loop',
      [coordinationViewHeader]: 'coordination',
      [loopPresenceHeader]: '15',
      [loopSupervisionHeader]: 'autonomous',
      [loopStallAlarmHeader]: alarm ? encodeLoopCheckoutTrust(alarm) : 'off',
    },
  });
  expect(read.status).toBe(200);
}

async function assertTopBar(page: Page, expectedActive: 'Home' | 'Work' | 'Lead' | 'Settings', width: number) {
  const header = page.locator('header.main-top-bar');
  await expect(header).toHaveCount(1);
  await expect(header).toBeVisible();
  // Product mark and name.
  await expect(header.locator('.brand-mark')).toBeVisible();
  await expect(header.locator('.brand-name')).toContainText(/mainworks/i);
  // Pause team button.
  await expect(header.getByRole('button', { name: /Pause team|Resume team/i })).toBeVisible();
  // Exactly four navigation links with the current one marked.
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toHaveCount(1);
  const links = nav.getByRole('link');
  await expect(links).toHaveCount(4);
  const labels = (await links.allTextContents()).map(t => t.replace(/\s+\d+$/, '').trim());
  expect(labels).toEqual(['Home', 'Work', 'Lead', 'Settings']);
  await expect(nav.getByRole('link', { name: new RegExp(`^${expectedActive}(\\s+\\d+)?$`) })).toHaveAttribute('aria-current', 'page');

  // No horizontal scroll.
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(sideways, `${expectedActive} at ${width}px must not scroll horizontally`).toBeLessThanOrEqual(0);

  // At 390 px, the four links are a bottom tab bar.
  if (width <= 390) {
    const box = await nav.boundingBox();
    const viewport = page.viewportSize()!;
    expect(box, 'bottom nav has bounding box').not.toBeNull();
    expect(box!.y + box!.height, 'bottom nav sits at bottom of viewport').toBeGreaterThanOrEqual(viewport.height - 4);
    expect(box!.y, 'bottom nav is in the lower portion of the viewport').toBeGreaterThan(viewport.height - 100);
  }
}

for (const width of [1280, 390]) {
  test(`e2e:four-places — four places, old route redirects, and Caretaker pill at ${width}px`, async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    const { url, close } = await plane(context, `four_places_${width}_${Date.now()}`);
    await serveXterm(context);
    try {
      await loopRead(url, null);
      const signIn = await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } });
      const { code } = await signIn.json() as { code: string };
      await page.goto(`/#sign-in=${code}&work`);
      // GY-3796: sign-in may take as long as the page itself allows it; a loaded gate host spent past 15 s still verifying.
      await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });

      // Clean state: Caretaker pill shows quiet grey "Caretaker ✓ N min ago".
      const pill = page.locator('header.main-top-bar .caretaker-pill');
      await expect(pill).toBeVisible();
      await expect(pill).toContainText(/Caretaker ✓ \d+ min ago/);
      await expect(pill).toHaveAttribute('data-caretaker-faults', '0');

      // Open each of the four places via the navigation links.
      const nav = page.getByRole('navigation', { name: 'Main' });
      for (const place of ['Home', 'Work', 'Lead', 'Settings'] as const) {
        await nav.getByRole('link', { name: new RegExp(`^${place}(\\s+\\d+)?$`) }).click();
        await assertTopBar(page, place, width);
      }

      // The Lead place is headed Lead, not by another name.
      await nav.getByRole('link', { name: /^Lead(\s+\d+)?$/ }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lead');

      // A page two clicks below a place fits too: Work → Advanced → Test cases, with a long case on it.
      const scenario = await fetch(`${url}/api/scenarios`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': `four-places-case-${width}` },
        body: JSON.stringify({
          id: 'dashboard-plain-human-request-choices-and-stall-alarm-recovery', title: 'Owner answers a parked request from a phone', purpose: 'The owner reads a parked request and answers it with the worker\'s own choice labels.',
          setup: ['GRAPHYARD_REVIEWER_RUNTIME_SESSION_PATH=/home/operator/.local/share/graphyard/worktrees/review-session-recording.json'],
          steps: ['npm run test:browser -- browser-tests/dashboard-plain-human-request-choices-and-stall-alarm-recovery.spec.ts'],
          expected: ['The request closes with the chosen label recorded on the item.'],
          environment: 'staging', runner: 'Playwright', testPath: 'browser-tests/dashboard-plain-human-request-choices-and-stall-alarm-recovery.spec.ts',
        }),
      });
      expect(scenario.status, await scenario.clone().text()).toBe(200);
      await nav.getByRole('link', { name: /^Work(\s+\d+)?$/ }).click();
      const sectionTabs = page.getByRole('navigation', { name: 'Pages in this section' });
      await sectionTabs.getByText('Advanced', { exact: true }).click();
      await sectionTabs.getByRole('button', { name: 'Test cases', exact: true }).click();
      await expect(page.locator('.scenario-card')).toHaveCount(1, { timeout: 15_000 });
      // Its text wraps inside the card rather than running past the right edge.
      expect(await page.locator('.scenario-card').evaluate(card => card.scrollWidth - card.clientWidth), 'the test case fits its card').toBeLessThanOrEqual(0);
      await assertTopBar(page, 'Work', width);

      // Follow three old hash routes and assert they land on the right place.
      const oldRoutes: [string, 'Work' | 'Lead' | 'Settings'][] = [
        ['#master', 'Lead'],
        ['#shipped', 'Work'],
        ['#workers', 'Settings'],
      ];
      for (const [hash, expectedPlace] of oldRoutes) {
        await page.evaluate(h => { location.hash = h; }, hash);
        await assertTopBar(page, expectedPlace, width);
      }

      // Seed one fault (stall alarm) and assert the Caretaker pill shows 1 and opens it.
      const alarm = 'Stalled: 1 ready item, 1 free worker slot, no launch since 2026-11-16T08:00:00.000Z. Cause: launches waiting: CPU pressure 96 percent.';
      await loopRead(url, alarm);
      await expect(pill).toHaveAttribute('data-caretaker-faults', '1', { timeout: 20_000 });
      await expect(pill).toContainText(/1 fault/);
      await pill.click();
      await assertTopBar(page, 'Lead', width);
      await expect(page.locator('.stall-alarm')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.stall-alarm')).toContainText('CPU pressure 96 percent');

      // Pause team does nothing it cannot do: with no workers to pause it is disabled and says why.
      const pause = page.locator('header.main-top-bar .pause-team-btn');
      await expect(pause).toBeDisabled();
      await expect(pause).toHaveAttribute('title', 'No workers or reviewers to pause yet');

      // With a worker role, Pause team really sets its concurrency to 0, and Resume team brings back its 2.
      const apply = await fetch(`${url}/api/agent-registry/apply`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': `four-places-${width}-${Date.now()}` },
        body: JSON.stringify({
          runtimes: [proposedRuntimes.find(entry => entry.name === 'claude')!], models: [{ name: 'opus', id: 'claude-opus-5' }],
          accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/operator/.coding_agents/claude-a' } }],
          roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }], reason: 'four-places pause',
        }),
      });
      expect(apply.status, await apply.clone().text()).toBe(200);
      const workerConcurrency = async () => {
        const status = await (await fetch(`${url}/api/status`, { headers: { Authorization: 'Bearer test-human-operator' } })).json() as { fleet: { roles: { role: string; concurrency: number }[] } };
        return status.fleet.roles.find(role => role.role === 'worker')?.concurrency;
      };
      // The apply above is another client's write: this page learns it only on the next 5 s status
      // poll, so every assertion in this block waits out that poll the way a loaded host runs it.
      await expect(pause).toHaveText('Pause team', { timeout: 20_000 });
      await expect(pause).toBeEnabled({ timeout: 20_000 });
      await pause.click();
      await expect.poll(workerConcurrency, { timeout: 20_000 }).toBe(0);
      await expect(pause).toHaveText('Resume team', { timeout: 20_000 });
      await pause.click();
      await expect.poll(workerConcurrency, { timeout: 20_000 }).toBe(2);
      await expect(pause).toHaveText('Pause team', { timeout: 20_000 });
    } finally {
      await page.close();
      await close();
    }
  });
}
