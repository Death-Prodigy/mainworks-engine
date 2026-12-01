import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTests } from './helpers/run-tests.js';

// GY-4482: Five browser specs (agents-page-shows-login-home, agents-settings, app-test-environments,
// costs-page-priced, create-work-one-box) failed together in 3 burst trials on omarchypc-compute
// (GY-4454 seq 4571612, GY-4419 seq 4573098 and seq 4577828). They shared:
//   1. Default 5 s expect(...) waits racing against asynchronous API loads after navigation/submit
//      (/api/agent-registry/connect/host-key, /api/agent-registry, /api/tests, /api/costs,
//      and post-create /api/work-snapshot).
//   2. Wall-clock-relative text asserted against the real clock (app-test-environments: "5 min ago"
//      drifting to "6 min ago" after 30 s on a slow run; also account-availability-one-authority,
//      home-incidents, slack-settings-page-walks-setup).
//
// This test injects both causes deterministically through test seams:
//   - BROWSER_BURST_LATE_LOAD_MS=5500 delays each spec's async data load past expect's 5 s default.
//   - BROWSER_BURST_CLOCK_STEP_MS=60000 steps the real wall-clock offset by 60 s so any spec still
//     computing relative text against real Date.now() drifts past its asserted minute.

test('unit:browser-burst-cause-pinned — the five burst specs pass under injected late data loads (> 5 s) and a 60 s clock step', { timeout: 180_000 }, async () => {
  const late = 5500;
  const clockStep = 60_000;
  const result = await runTests({
    browser: true,
    args: [
      'browser-tests/agents-page-shows-login-home.spec.ts',
      'browser-tests/agents-settings.spec.ts',
      'browser-tests/app-test-environments.spec.ts',
      'browser-tests/costs-page-priced.spec.ts',
      'browser-tests/create-work-one-box.spec.ts',
      '--grep',
      '1280px shows login home|renders every runtime|Where tests run|totals in dollars.*at desktop width|one-box filing waits',
      '--reporter=line',
    ],
    environment: {
      ...process.env,
      BROWSER_BURST_LATE_LOAD_MS: String(late),
      BROWSER_BURST_CLOCK_STEP_MS: String(clockStep),
    },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  for (const marker of [
    `agents-page-shows-login-home: late load ${late} ms`,
    `agents-settings: late load ${late} ms`,
    `app-test-environments: late load ${late} ms`,
    `app-test-environments: clock step ${clockStep} ms`,
    `costs-page-priced: late load ${late} ms`,
    `create-work-one-box: late load ${late} ms`,
  ]) {
    assert.match(output, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `expected seam marker "${marker}":\n${output}`);
  }
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b5 passed\b/, output);
});

test('unit:browser-burst-cause-pinned — no browser spec asserts wall-clock-relative text against the real clock', () => {
  const dir = join(process.cwd(), 'browser-tests');
  const relativeTextAssertion = /expect\([^\n]*\)\.(?:toContainText|toHaveText|toHaveAttribute)\([^\n]*(?:\b\d+\s*(?:min|m|s|h|hr|d)\s+ago\b|checked live \d+m|not passed in \d+\s*h|last message \d+ min ago)/;
  const wallClockOffenders: string[] = [];

  for (const file of readdirSync(dir).filter(name => name.endsWith('.spec.ts')).sort()) {
    const text = readFileSync(join(dir, file), 'utf8');
    if (!relativeTextAssertion.test(text)) continue;
    // Flow's "as of 12 s ago" renders a literal ageSeconds field from the fixture, not a clock diff.
    if (file === 'flow-numbers-shown.spec.ts' && /ageSeconds:\s*12/.test(text)) continue;
    // Lead-conversation's "merged 2h ago" is a static incident reason string seeded by the helper, not a clock diff.
    if (file === 'lead-conversation.spec.ts' && !/\bDate\.now\s*\(/.test(text)) continue;
    const usesRealClock = /\bDate\.now\s*\(/.test(text) || /new Date\(\)\.toISOString\(\)/.test(text);
    const freezesClock = /page\.clock\.setFixedTime\s*\(/.test(text) || /page\.clock\.install\s*\(/.test(text);
    if (usesRealClock && !freezesClock) {
      wallClockOffenders.push(file);
    }
    // slack-settings-page-walks-setup uses a real server clock unless it pins the page/response clock.
    if (file === 'slack-settings-page-walks-setup.spec.ts' && /last message 0 min ago/.test(text) && !freezesClock) {
      wallClockOffenders.push(file);
    }
  }

  assert.deepEqual(wallClockOffenders, [], `browser specs asserting wall-clock-relative text against real clock: ${wallClockOffenders.join(', ')}`);
});
