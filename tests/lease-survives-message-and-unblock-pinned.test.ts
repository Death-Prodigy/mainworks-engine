import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);

// GY-4526: tests/lease-survives-message-and-unblock.test.ts ran its rework case with a 2 s lease
// from fixture creation and startupMs = 50, so the detached `mainworks watch` child had to boot
// Node, load dist/watch.mjs, call resolveWork + status, and land its first heartbeat inside that
// same 2 s window. On a loaded merge-trial host (GY-4514 on edcef31ee509), watch startup exceeded
// 2 s, the lease lapsed before watch's first heartbeat, and line 74 failed:
//   assert.ok(Date.parse(live.lease!.expiresAt) > Date.now())
//
// This test injects a deterministic 2.5 s delay on watch's /api/status startup check for GY-9700
// (just before supervise() sends its first heartbeat) via a NODE_OPTIONS preload seam: on the base
// tip, every run lapses the 2 s lease and fails line 74; with the startup lease decoupled from the
// 2 s steady-state renewal lease and the test waiting for watch to start the rework worker before
// measuring the lease period, it passes every time.

test('unit:lease-survives-message-and-unblock-pinned — tests/lease-survives-message-and-unblock.test.ts passes under injected 2.5 s watch startup delay', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('lease-survives-pinned-');
  const seamFile = join(dir, 'watch-startup-delay-seam.mjs');
  const firedFile = join(dir, 'seam-fired.txt');

  await writeFile(seamFile, [
    "import { appendFileSync } from 'node:fs';",
    "if (process.argv.includes('watch') && process.argv.includes('GY-9700')) {",
    '  const realFetch = globalThis.fetch.bind(globalThis);',
    '  let delayed = false;',
    '  globalThis.fetch = async (input, init) => {',
    "    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;",
    "    if (!delayed && url.endsWith('/api/status')) {",
    '      delayed = true;',
    `      appendFileSync(${JSON.stringify(firedFile)}, '1\\n');`,
    '      await new Promise(resolve => setTimeout(resolve, 2500));',
    '    }',
    '    return realFetch(input, init);',
    '  };',
    '}',
    '',
  ].join('\n'));

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT'));
  const importFlag = `--import=${pathToFileURL(seamFile).href}`;
  env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${importFlag}` : importFlag;

  let code = 0;
  let output = '';
  try {
    const result = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', '--test', '--test-name-pattern=a headless rework holder syncs messages', 'tests/lease-survives-message-and-unblock.test.ts'],
      { env, timeout: 50_000 },
    );
    output = `${result.stdout}\n${result.stderr}`;
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    code = typeof failed.code === 'number' ? failed.code : 1;
    output = `${failed.stdout ?? ''}\n${failed.stderr ?? ''}\n${failed.message ?? ''}`;
  }

  const firedCount = (await readFile(firedFile, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length;
  assert.equal(firedCount, 1, `expected the watch startup delay seam to fire once, fired ${firedCount} times:\n${output}`);
  assert.equal(code, 0, `tests/lease-survives-message-and-unblock.test.ts failed under injected watch startup delay:\n${output}`);
});
