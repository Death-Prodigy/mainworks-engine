import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { caseSchema } from '../src/e2e/case.js';

test('smoke — overload cases reuse the migrated schema without a wall-clock assertion', async () => {
  caseSchema.parse(JSON.parse(await readFile(new URL('../e2e/cases/smoke.json', import.meta.url), 'utf8')));
  const source = await readFile(new URL('./trial-overload-timeout-retrial.test.ts', import.meta.url), 'utf8');
  assert.match(source, /withDatabase\('trial-overload', \{ migrated: true \}\)/,
    'clone the shared migrated template instead of replaying every migration for each timeout');
  const concurrentCase = source.slice(source.indexOf('test(`${proof} — ${mode} timeout'), source.indexOf('for (const steal of [0.7, 0]) test('));
  assert.match(concurrentCase, /const root = await temporaryDirectory\(/,
    'each concurrent timeout case must allocate its own fixture checkout instead of sharing the before() repository');
  assert.match(concurrentCase, /gitRunnerFor\(root\)/,
    'each concurrent timeout case must bind its own gitRunnerFor(root)');
  const compiled = await readFile(new URL('./helpers/compiled-launch-tests.ts', import.meta.url), 'utf8');
  assert.ok(compiled.includes('tests/trial-overload-timeout-retrial.test.ts'),
    'use the existing compiled tail-file path instead of cold tsx loading');
});
