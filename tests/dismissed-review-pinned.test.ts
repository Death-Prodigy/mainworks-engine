import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./dismissed-review.test.ts', import.meta.url));
const loopStateUrl = pathToFileURL(join(repoRoot, 'src/loop-state.ts')).href;

/**
 * GY-4287: tests/dismissed-review.test.ts imported launchReview from src/reviewer.ts without
 * headless: pendingHeadless. Under the test runner defaultHeadlessExec() rejects immediately, so
 * launchReview returned with an unawaited settleHeadlessReview() racing in the background against
 * the test's reconcileReviews(). When settleHeadlessReview() committed first, it marked the review
 * failed without a verdict and reconcileReviews() skipped it.
 *
 * This seam injects that exact interleaving deterministically: whenever settleHeadlessReview()
 * enters a reviews ledger read/write cycle, reconcileReviews()'s ledger read waits for that
 * background settlement write to commit before reading. With a pending headless stub no background
 * settlement runs at all; on the base tip settleHeadlessReview() always wins and the test fails on
 * every run.
 */
const raceSeam = `
import { loopStateContext } from ${JSON.stringify(loopStateUrl)};

const originalRun = loopStateContext.run.bind(loopStateContext);
loopStateContext.run = function (factory, callback, ...rest) {
  let pendingSettlement = null;
  let finishSettlement = null;
  const wrapped = scope => {
    const client = factory(scope);
    return {
      async read(kind) {
        if (kind === 'reviews') {
          const stack = new Error().stack ?? '';
          if (stack.includes('settleHeadlessReview')) {
            if (!pendingSettlement) {
              pendingSettlement = new Promise(resolve => { finishSettlement = resolve; });
            }
            const rows = await client.read(kind);
            if (!rows.some(row => row.state === 'pending' && !row.verdict)) {
              const done = finishSettlement;
              pendingSettlement = null;
              finishSettlement = null;
              done?.();
            }
            return rows;
          }
          if (stack.includes('reconcileReviews') && pendingSettlement) {
            await pendingSettlement;
          }
        }
        return client.read(kind);
      },
      async write(kind, records, removed, migrate) {
        const stack = kind === 'reviews' ? (new Error().stack ?? '') : '';
        try {
          return await client.write(kind, records, removed, migrate);
        } finally {
          if (kind === 'reviews' && stack.includes('settleHeadlessReview') && finishSettlement) {
            const done = finishSettlement;
            pendingSettlement = null;
            finishSettlement = null;
            done();
          }
        }
      },
    };
  };
  return originalRun(wrapped, callback, ...rest);
};
`;

test('unit:dismissed-review-pinned — dismissed-review launches stay pending without a racing background headless settlement', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('dismissed-review-pinned');
  const seamPath = join(dir, 'inject-settlement-race.mjs');
  await writeFile(seamPath, raceSeam, 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  const run = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--import', pathToFileURL(seamPath).href, '--test', '--test-reporter=tap', target],
    { cwd: repoRoot, env: childEnv, maxBuffer: 10 * 1024 * 1024 },
  ).then(({ stdout, stderr }) => ({ ok: true as const, stdout, stderr }))
    .catch((error: { stdout?: string; stderr?: string; message?: string }) => ({
      ok: false as const,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
      message: String(error.message ?? ''),
    }));
  assert.equal(run.ok, true, `tests/dismissed-review.test.ts failed under the settlement-race seam:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /\bpass 2\b/, run.stdout);
  assert.match(run.stdout, /\bfail 0\b/, run.stdout);
});
