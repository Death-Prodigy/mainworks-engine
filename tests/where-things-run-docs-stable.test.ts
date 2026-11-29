import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const runs = 30;

// GY-4269: the file's one recorded trial failure (GY-4245's merge trial, 2026-11-29T15:23Z, on a
// vish-msi-compute shard; its local rerun passed) was 'mainworks-local-fixture-shop.service' where
// 'graphyard-local-fixture-shop.service' was expected. The test passes its own config home, but the
// local unit name read the shared HOME of the shard (whose ~/.config/mainworks made the prefix
// 'mainworks') instead (fixed by GY-4258). Each run here sees such a HOME, under one busy loop per
// core, and all 30 must pass.
test('integration:where-things-run-docs-stable — tests/where-things-run-docs.test.ts passes 30 runs in a row under one busy loop per core', async () => {
  const home = await temporaryDirectory('where-things-run-docs-stable');
  mkdirSync(join(home, '.config', 'mainworks'), { recursive: true });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.endsWith('_CONFIG_HOME'))), HOME: home };
  const busy = Array.from({ length: availableParallelism() }, () => new Worker('while (true) {}', { eval: true }));
  await Promise.all(busy.map(worker => new Promise(online => worker.once('online', online))));
  try {
    for (let run = 1; run <= runs; run++) {
      const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', 'tests/where-things-run-docs.test.ts'], { cwd: root, env, maxBuffer: 16 * 1024 * 1024 })
        .then(({ stdout }) => ({ ok: true, stdout }), (error: any) => ({ ok: false, stdout: `${error.stdout ?? ''}\n${error.stderr ?? ''}` }));
      assert.ok(result.ok, `run ${run} of ${runs} failed:\n${result.stdout.slice(-4_000)}`);
      assert.match(result.stdout, /^# pass 5$/m, `run ${run} of ${runs} passed all five tests`);
    }
  } finally {
    await Promise.all(busy.map(worker => worker.terminate()));
  }
});
