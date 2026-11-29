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
// The seam arms on runCycle, holds the error-idle main-gate.json rename with no timers, and
// releases it on setImmediate after mergeWriterIdle resolves so the microtask after mergeWriterIdle
// deterministically observes the pre-merge gate flight still settling.
const seam = `
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { registerHooks, syncBuiltinESMExports } from 'node:module';

const gateSeam = {
  armed: false,
  pending: [],
  arm() {
    this.armed = true;
  },
  releaseAfterIdle() {
    this.armed = false;
    if (this.pending.length === 0) return;
    const releases = this.pending.splice(0);
    setImmediate(() => { for (const release of releases) release(); });
  },
};
globalThis.__gy4231GateSeam = gateSeam;

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!result.source) return result;
    const text = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
    if (url.endsWith('/src/daemon/cycle.ts') || url.endsWith('/src/daemon/cycle.js')) {
      const patched = text.replace(
        /export async function runCycle\\(/,
        'async function __gy4231RunCycle(',
      );
      if (patched === text) throw new Error('GY-4231 seam could not hook runCycle');
      return {
        ...result,
        source: \`\${patched}\\nexport async function runCycle(...args) { globalThis.__gy4231GateSeam.arm(); return __gy4231RunCycle(...args); }\\n\`,
      };
    }
    if (url.endsWith('/src/daemon/cycle-merge-writer.ts') || url.endsWith('/src/daemon/cycle-merge-writer.js')) {
      const patched = text.replace(
        /export const mergeWriterIdle\\s*=/,
        'const __gy4231MergeWriterIdle =',
      );
      if (patched === text) throw new Error('GY-4231 seam could not hook mergeWriterIdle');
      return {
        ...result,
        source: \`\${patched}\\nexport const mergeWriterIdle = async (...args) => { try { return await __gy4231MergeWriterIdle(...args); } finally { globalThis.__gy4231GateSeam.releaseAfterIdle(); } };\\n\`,
      };
    }
    return result;
  },
});

const originalRename = fs.promises.rename.bind(fs.promises);
fs.promises.rename = async (oldPath, newPath) => {
  if (gateSeam.armed && typeof newPath === 'string' && basename(newPath) === 'main-gate.json' && typeof oldPath === 'string') {
    let isErrorIdle = false;
    try {
      const parsed = JSON.parse(await readFile(oldPath, 'utf8'));
      isErrorIdle = parsed.inFlight === null && parsed.lastOutcome?.outcome === 'error';
    } catch { /* ignore */ }
    if (isErrorIdle) {
      await new Promise(resolve => { gateSeam.pending.push(resolve); });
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
