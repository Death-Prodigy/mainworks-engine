import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);

// GY-4501: tests/gate-probe-setup-bounded.test.ts drove runGate's clock from real wall-clock
// Date.now() * 200 and asserted `wallMs * speed < 2 * trialFileTimeoutMs + 60_000` (3.3 s wall).
// Any ~1.3 s wall-clock stall or late 1000 ms setInterval tick on a busy trial host amplified by
// 200x past 660,000 ms and failed the assertion (as in GY-4492's merge trial on dfdbd31f2d8a).
//
// This test injects a deterministic 2.5 s late-tick wall-clock skew through a preload seam on
// runGate's 1000 ms interval: on the base tip, every run hits `wallMs * speed >= 700_000` and
// fails the exact assertion; with a controlled virtual clock decoupled from Date.now(), every
// test in tests/gate-probe-setup-bounded.test.ts passes deterministically.

test('unit:gate-probe-setup-bounded-pinned — tests/gate-probe-setup-bounded.test.ts passes deterministically under injected 2.5 s late-tick wall-clock skew', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('gate-probe-setup-bounded-pinned-');
  const seamFile = join(dir, 'late-tick-seam.mjs');
  const firedFile = join(dir, 'seam-fired.txt');

  await writeFile(seamFile, [
    "import { appendFileSync } from 'node:fs';",
    'const realNow = Date.now.bind(Date);',
    'const realSetInterval = globalThis.setInterval;',
    'let skewMs = 0;',
    'Date.now = () => realNow() + skewMs;',
    'globalThis.setInterval = (fn, ms, ...args) => {',
    '  let ticked = false;',
    '  return realSetInterval(() => {',
    '    if (ms === 1000 && !ticked) {',
    '      ticked = true;',
    '      skewMs += 2500;',
    `      appendFileSync(${JSON.stringify(firedFile)}, '1\\n');`,
    '    }',
    '    fn(...args);',
    '  }, ms);',
    '};',
    '',
  ].join('\n'));

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT'));
  let code = 0;
  let output = '';
  try {
    const result = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(seamFile).href, '--test', '--test-isolation=none', 'tests/gate-probe-setup-bounded.test.ts'],
      { env, timeout: 50_000 },
    );
    output = `${result.stdout}\n${result.stderr}`;
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    code = typeof failed.code === 'number' ? failed.code : 1;
    output = `${failed.stdout ?? ''}\n${failed.stderr ?? ''}\n${failed.message ?? ''}`;
  }

  const firedCount = (await readFile(firedFile, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length;
  assert.ok(firedCount >= 3, `expected the late-tick seam to fire for all 3 gate runs, fired ${firedCount} times:\n${output}`);
  assert.equal(code, 0, `tests/gate-probe-setup-bounded.test.ts failed under injected late-tick wall-clock skew:\n${output}`);
});
