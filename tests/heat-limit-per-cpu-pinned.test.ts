import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const runFile = promisify(execFile);

// GY-4338 AC-1: tests/heat-limit-per-cpu.test.ts probed fixture hosts through fixtureShim,
// which still read the physical CI host's /proc/loadavg. When 1-minute load >= nproc,
// realFreeCores(intel) dropped to 0, rereadHotHosts skipped rereading gy-compute@intel,
// and intelRefused.reason stayed undefined (Input: '').
const proof = 'unit:heat-limit-per-cpu-pinned';

test(`${proof} — heat-limit-per-cpu stays deterministic when the physical host /proc/loadavg is saturated`, async () => {
  const dir = await temporaryDirectory('gy-4338-pinned');
  const saturatedLoadavg = join(dir, 'saturated-loadavg');
  await writeFile(saturatedLoadavg, '999.00 999.00 999.00 1/100 1\n');

  // Test seam: redirect any /proc/loadavg reference written into a fixture shim to a saturated
  // loadavg file (999.00 >= nproc, so realFreeCores === 0), reproducing the exact CI condition
  // without loading the host or changing any wait/timeout/poll bound.
  const preload = join(dir, 'inject-saturated-loadavg.mjs');
  await writeFile(preload, `
import fsPromises from 'node:fs/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const fakeLoadavg = process.env.GY_4338_LOADAVG;
const origWriteFile = fsPromises.writeFile;
fsPromises.writeFile = function (path, data, ...rest) {
  if (typeof data === 'string' && data.includes('/proc/loadavg')) {
    data = data.replaceAll('/proc/loadavg', fakeLoadavg);
  }
  return origWriteFile.call(this, path, data, ...rest);
};
const origWriteFileSync = fs.writeFileSync;
fs.writeFileSync = function (path, data, ...rest) {
  if (typeof data === 'string' && data.includes('/proc/loadavg')) {
    data = data.replaceAll('/proc/loadavg', fakeLoadavg);
  }
  return origWriteFileSync.call(this, path, data, ...rest);
};
syncBuiltinESMExports();
`);

  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  const childEnv: NodeJS.ProcessEnv = { ...process.env, GY_4338_LOADAVG: saturatedLoadavg };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    const result = await runFile(
      process.execPath,
      [
        '--import', 'tsx',
        '--import', preload,
        '--test',
        '--test-isolation=none',
        '--test-reporter=spec',
        '--test-name-pattern=shim probe, placement',
        'tests/heat-limit-per-cpu.test.ts',
      ],
      {
        cwd: process.cwd(),
        env: childEnv,
        timeout: 60_000,
      },
    );
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    exitCode = typeof err.code === 'number' ? err.code : 1;
    stdout = err.stdout ?? '';
    stderr = err.stderr ?? '';
  }

  assert.equal(exitCode, 0, `tests/heat-limit-per-cpu.test.ts failed under saturated /proc/loadavg:\n${stdout}\n${stderr}`);
  assert.match(stdout, /pass 1/, `expected the shim probe subtest to run and pass:\n${stdout}\n${stderr}`);
});
