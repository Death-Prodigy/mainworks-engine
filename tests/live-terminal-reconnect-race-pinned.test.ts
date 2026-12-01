import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from '@playwright/test';
import type { firstUpgradeUnanswered, race } from './helpers/live-terminal-race';

let browser: Browser;
let page: Page;
// Browser startup and bundling share the runner's file budget, not the race's five seconds.
before(async () => {
  const bundle = await build({ entryPoints: ['tests/helpers/live-terminal-race.tsx'], bundle: true,
    write: false, format: 'iife', globalName: 'proof', define: { 'process.env.NODE_ENV': '"production"' } });
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
});
after(async () => { await browser?.close(); });

// No database, dashboard build, real-time deadline or polling: pin the order once at the
// component's transport/timer boundary, with real React state and xterm rendering.
test('integration:live-terminal-reconnect-race-pinned — answered upgrade, deadline, then hello keeps the socket and scrollback', { timeout: 5_000 }, async () => {
  const result = await page.evaluate(() => (window as any).proof.race()) as Awaited<ReturnType<typeof race>>;
  assert.equal(result.opened, 1, 'the page must keep its answered socket');
  assert.deepEqual(result.states, ['control'], 'no drop happened, so the terminal never reconnects');
  assert.equal(result.back, true, 'the terminal returns to control');
  assert.match(result.output, /output held behind the late hello/, 'held scrollback is rendered');
  assert.match(result.output, /live output/, 'live output is rendered with scrollback');
  assert.equal(result.unansweredClosed, true, 'an unanswered upgrade still closes for retry');
  assert.equal(result.closedOnUnmount, true, 'unmount closes the socket');
});

// GY-4560: master-page-ux counted 4 reconnects after its third drop-terminals (line 234). A first
// upgrade left unanswered past its deadline on a loaded host was retried as 'reconnecting', a
// reconnect no drop caused; the spec's earlier polls then passed on the inflated count. This pins
// that order once and holds the page to one reconnect per drop, replacing 20 browser reruns.
test('integration:live-terminal-reconnect-race-pinned — a retried first upgrade is still connecting, so one drop counts one reconnect', { timeout: 5_000 }, async () => {
  const result = await page.evaluate(() => (window as any).proof.firstUpgradeUnanswered()) as Awaited<ReturnType<typeof firstUpgradeUnanswered>>;
  assert.equal(result.opened, 3, 'the unanswered first upgrade is retried, and the drop reconnects once');
  assert.deepEqual(result.beforeDrop, ['control'], 'a first connection that needed a retry is not a reconnect');
  assert.deepEqual(result.states, ['control', 'reconnecting', 'control'], 'one drop-terminals counts exactly one reconnect');
});
