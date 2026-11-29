import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4182: integration:dropped-record-reply-does-not-stall-other-items polled for 100 * 10 ms (1 s)
// waiting for w1's trial-step reply to be dropped after runCycle started the flight. Under load, the
// git + HTTP + Postgres work before the drop exceeded 1 s and failed with
// "w1 trial-step reply was dropped: false !== true". The seam delays w1's trial-step merge-record
// request by 1.5 s to reproduce that slow pre-drop window deterministically.
const seam = `
const originalFetch = globalThis.fetch;
let delayed = false;
globalThis.fetch = async (input, init) => {
  const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const body = typeof init?.body === 'string' ? init.body : '';
  if (!delayed && target.includes('/merge-record') && body.includes('"kind":"trial-step"')) {
    delayed = true;
    await new Promise(resolve => setTimeout(resolve, 1_500));
  }
  return originalFetch(input, init);
};
`;

test('unit:lost-reply-replay-while-trials-run-pinned — integration test waits for w1 trial-step drop even when pre-drop work takes over 1 s', async () => {
  const preload = join(await temporaryDirectory('lost-reply-replay-while-trials-run-pinned'), 'preload.mjs');
  await writeFile(preload, seam);
  const finished = await runTests({
    args: ['--test-name-pattern=dropped-record-reply-does-not-stall-other-items', 'tests/lost-reply-replay-while-trials-run.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim() },
  });
  assert.equal(finished.code, 0, `tests/lost-reply-replay-while-trials-run.test.ts failed when trial-step took over 1 s:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
});
