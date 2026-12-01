import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import type { race } from './helpers/live-terminal-race';

// No database, dashboard build, real-time deadline or polling: pin the order once at the
// component's transport/timer boundary, with real React state and xterm rendering.
test('integration:live-terminal-reconnect-race-pinned — answered upgrade, deadline, then hello keeps the socket and scrollback', { timeout: 5_000 }, async () => {
  const bundle = await build({ entryPoints: ['tests/helpers/live-terminal-race.tsx'], bundle: true,
    write: false, format: 'iife', globalName: 'proof', define: { 'process.env.NODE_ENV': '"production"' } });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const result = await page.evaluate(() => (window as any).proof.race()) as Awaited<ReturnType<typeof race>>;
    assert.equal(result.opened, 1, 'the page must keep its answered socket');
    assert.deepEqual(result.states, ['control'], 'no drop happened, so the terminal never reconnects');
    assert.equal(result.back, true, 'the terminal returns to control');
    assert.match(result.output, /output held behind the late hello/, 'held scrollback is rendered');
    assert.match(result.output, /live output/, 'live output is rendered with scrollback');
    assert.equal(result.unansweredClosed, true, 'an unanswered upgrade still closes for retry');
    assert.equal(result.closedOnUnmount, true, 'unmount closes the socket');
  } finally { await browser.close(); }
});
