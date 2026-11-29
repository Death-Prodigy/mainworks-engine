import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4231: runOneCycle in tests/red-batch-gate-still-trials-hotfix.test.ts calls runCycle (which
// starts a background batchGateStep on the pre-merge tip), awaits mergeWriterIdle, and then calls
// batchGateStep again without first awaiting the gate flight runCycle started. When runCycle's
// idle gate write is still in flight when mergeWriterIdle resolves, the second batchGateStep
// returns that stale gate promise instead of gating the new post-merge tip, failing with
// "batch gate runs once on the new tip after Hotfix merges: 1 !== 2" (or 2 !== 3 on repair).
// The seam keeps an error-idle main-gate.json rename in flight across Hotfix's push (file-1.ts)
// until mergeWriterIdle has resolved, reproducing the race deterministically.
const seam = `
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const originalRename = fs.promises.rename.bind(fs.promises);
const originalWriteFile = fs.promises.writeFile.bind(fs.promises);

let pending = null;
let hotfixPushed = false;

fs.promises.writeFile = async (file, data, options) => {
  const result = await originalWriteFile(file, data, options);
  if (typeof file === 'string' && file.endsWith('/file-1.ts')) {
    hotfixPushed = true;
    if (pending) {
      clearTimeout(pending.timer);
      const release = pending.release;
      pending = null;
      setTimeout(release, 50);
    }
  }
  return result;
};

fs.promises.rename = async (oldPath, newPath) => {
  if (!hotfixPushed && typeof newPath === 'string' && newPath.endsWith('/main-gate.json') && typeof oldPath === 'string') {
    let isErrorIdle = false;
    try {
      const parsed = JSON.parse(await readFile(oldPath, 'utf8'));
      isErrorIdle = parsed.inFlight === null && parsed.lastOutcome?.outcome === 'error';
    } catch { /* ignore */ }
    if (isErrorIdle) {
      await new Promise(resolve => {
        const timer = setTimeout(() => { pending = null; resolve(); }, 100);
        pending = { release: resolve, timer };
      });
    }
  }
  return originalRename(oldPath, newPath);
};

syncBuiltinESMExports();
`;

test('unit:red-batch-gate-still-trials-hotfix-pinned — waits for runCycle gate flight before gating the post-merge tip', async () => {
  const preload = join(await temporaryDirectory('red-batch-gate-still-trials-hotfix-pinned'), 'preload.mjs');
  await writeFile(preload, seam);
  const finished = await runTests({
    args: ['tests/red-batch-gate-still-trials-hotfix.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim() },
  });
  assert.equal(finished.code, 0, `tests/red-batch-gate-still-trials-hotfix.test.ts failed when runCycle's gate flight was still settling:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
});
