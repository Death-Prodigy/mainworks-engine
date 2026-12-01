import { test, expect, type Page } from '@playwright/test';
import { boardStatus, boardWork, NOW } from './ui-board';
import { openSignedIn } from './signed-in';

// This spec proves motion, so it asks for it over the suite's reduced-motion default.
test.use({ reducedMotion: 'no-preference' });

// GY-3272 AC-4: the yard moves. A one-second boot sequence plays once per browser session and any
// key or click skips it; an
// item in trial carries a light streak along its row; the rain falls in two parallax sheets, the
// headings flicker in and the top line types itself out. Reduced motion stills all
// of it, and the boot never runs.
const ledger = (item: any, state: string) => ({ key: item.key, state, head: item.candidate.sha, baseTip: null, mergeSha: null, risk: null, intentAt: null, pushedAt: null, observedTip: null, refusal: null, events: 1 });
/** The board fixture with one merge trial out (GY-21 pushed, the streak) and one refused on its own head (GY-15, the glitch). */
const movingWork = () => boardWork().map(item => {
  if (item.key === 'GY-21') return { ...item, mergeLedger: ledger(item, 'pushed') };
  if (item.key === 'GY-15') return { ...item, mergeLedger: ledger(item, 'refused') };
  return item;
});

const live = { timeout: 15_000 };

async function serve(page: Page) {
  const state = { work: movingWork() };
  await openSignedIn(page, { work: () => state.work, now: NOW, status: boardStatus('admin') });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible(live);
  await expect(page.locator('.task-row').first()).toBeVisible(live);
  return state;
}

/** One element's (or pseudo-element's) running animation, so a test can say it moves — or that it does not. */
const animationOf = (page: Page, selector: string, pseudo = '') =>
  page.evaluate(([sel, ps]) => getComputedStyle(document.querySelector(sel)!, ps ? (ps as any) : undefined).animationName, [selector, pseudo]);

/**
 * The boot's own timers run on the page clock, held still until the test moves it: a loaded
 * trial machine can spend the veil's whole real second between the page's script and the first
 * look, and a held clock makes "inside its second" exact instead of a race against the load.
 */
async function bootHeld(page: Page) {
  // The signed-out page answers from a fixture, so no proxy to a control plane that is not there sits in the way.
  await page.route('**/api/**', route => route.fulfill({ status: 401, json: { error: 'unauthorized' } }));
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.goto('/');
  const boot = page.locator('[data-boot="run"]');
  await expect(boot).toBeVisible({ timeout: 10_000 });
  return boot;
}

test('e2e:night-yard-animation — the boot sequence plays once per browser session, and any key skips it', async ({ page }) => {
  test.setTimeout(60_000);
  const boot = await bootHeld(page);
  // The readout types out: a quarter second in, it holds some of its characters but not all.
  await page.clock.runFor(250);
  const typed = (await page.locator('.boot-readout').textContent())!.length;
  expect(typed).toBeGreaterThan(0);
  await page.clock.runFor(10);
  expect((await page.locator('.boot-readout').textContent())!.length).toBeGreaterThan(typed);
  // Any key skips it at once — no clock time passes before the page arrives.
  await page.keyboard.press('Escape');
  await expect(boot).toHaveCount(0, live);
  // Once per browser session: a reload goes straight to the page.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Open control plane' })).toBeVisible(live);
  await expect(page.locator('[data-boot]')).toHaveCount(0);
});

test('e2e:night-yard-animation — left alone, the boot hands the page over inside its second', async ({ page }) => {
  test.setTimeout(60_000);
  const boot = await bootHeld(page);
  // A loaded machine: more than the veil's real second passes before the next look. The veil
  // answers to the page clock alone, so it is still up until the clock moves.
  await page.waitForTimeout(1_500);
  await page.clock.runFor(900);
  await expect(boot).toBeVisible();
  await page.clock.runFor(200);
  await expect(boot).toHaveCount(0, live);
  await expect(page.getByRole('button', { name: 'Open control plane' })).toBeVisible(live);
});

test('e2e:night-yard-animation — a row in trial carries the streak, the rain falls in two sheets, headings flicker in and the line types itself out', async ({ page }) => {
  test.setTimeout(60_000);
  await serve(page);
  // The streak: exactly the row whose merge trial is out.
  const streak = page.locator('.task-row.trial');
  await expect(streak).toHaveCount(1);
  await expect(streak).toHaveAttribute('data-row', 'GY-21');
  expect(await streak.evaluate(el => getComputedStyle(el, '::after').animationName)).toBe('gy-streak');
  // Parallax rain: a near sheet and a far one, at their own speeds.
  expect(await animationOf(page, 'body', '::after')).toBe('gy-rain');
  expect(await animationOf(page, 'html', '::after')).toBe('gy-rain-far');
  // Atmosphere paints above the root background but below content, palettes and ship toasts.
  for (const [selector, pseudo] of [['body', '::after'], ['html', '::after'], ['body', '::before']]) {
    const layer = await page.locator(selector).evaluate((el, ps) => {
      const style = getComputedStyle(el, ps);
      return { z: Number(style.zIndex), background: style.backgroundImage, pointerEvents: style.pointerEvents };
    }, pseudo);
    expect(layer.z, `${selector}${pseudo} stays behind the page`).toBeLessThan(0);
    expect(layer.background).not.toBe('none');
    expect(layer.pointerEvents).toBe('none');
  }
  // Headings and rows flicker in like a neon sign switching on.
  expect(await animationOf(page, 'h1')).toBe('gy-flicker-in');
  expect(await animationOf(page, '.task-row')).toBe('gy-flicker-in');
  // The top line types itself out — a clip-path wipes it open a character step at a time — and finishes open.
  // GY-3369: read on the animation's own record, not the wall clock — a loaded trial host renders no
  // frame for seconds, and a CSS animation's time stands still until one comes, so a timed poll saw it closed.
  const wipe = await page.locator('.build-line .typed').evaluate(el => {
    const animation = el.getAnimations().find(a => (a as CSSAnimation).animationName === 'gy-type')!;
    animation.currentTime = 0;
    const closed = getComputedStyle(el).clipPath;
    animation.finish();
    return { name: getComputedStyle(el).animationName, closed, open: getComputedStyle(el).clipPath };
  });
  expect(wipe).toEqual({ name: 'gy-type', closed: 'inset(0px 100% 0px 0px)', open: 'none' });
});

test('e2e:night-yard-animation — with reduced motion every animation stills and the boot never runs', async ({ page }) => {
  test.setTimeout(60_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const state = await serve(page);
  // The boot never ran on this load.
  await expect(page.locator('[data-boot]')).toHaveCount(0);
  // Rain (both sheets), streak, glitch, beacons, the flicker-in and the typing line: all still.
  for (const [selector, pseudo] of [['body', '::after'], ['html', '::after'], ['.task-row.trial', '::after'], ['.task-row.glitch', ''], ['.activity-strip .beacon', ''], ['h1', ''], ['.build-line .typed', '']] as const)
    expect(await animationOf(page, selector, pseudo), `${selector}${pseudo}`).toBe('none');
  // A stage change still happens: the row lands in its new group at once.
  state.work = state.work.map(item => item.key === 'GY-20' ? { ...item, humanRequest: null, blocker: null } : item);
  await expect(page.locator('[data-row="GY-20"]')).not.toHaveClass(/group-needs-you/, live);
});

