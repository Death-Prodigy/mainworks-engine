import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';

test('unit:test-browser-tests-human-decisions-spec-ts-pinned — answering survives a delayed pre-answer poll, and the install-name read is not taken for the sign-in', async () => {
  // Reuse the prebuilt dashboard bundle and the parent runner's shared Postgres cluster (GY-3818)
  // instead of running three sequential Vite builds and three fresh Postgres startups.
  await ensureDashboardBuilt(process.cwd());
  const environment = { ...process.env, GRAPHYARD_BROWSER_DIST: resolve('dist') };
  const [suite, regressions] = await Promise.all([
    runTests({ browser: true, args: ['browser-tests/human-decisions.spec.ts', '--workers=2'], environment, stdio: 'pipe' }),
    // GY-3364 (stale poll) and GY-4088 (install-name read vs sign-in redemption) share tests/browser/playwright.config.ts.
    runTests({ browser: true, args: ['--config', 'tests/browser/playwright.config.ts', '--workers=2', 'human-decisions-stale-poll', 'human-decisions-sign-in-order'], environment, stdio: 'pipe' }),
  ]);
  assert.equal(suite.code, 0, `${suite.stdout}\n${suite.stderr}`);
  assert.equal(regressions.code, 0, `${regressions.stdout}\n${regressions.stderr}`);
  assert.match(regressions.stdout, /2 passed/);
});
