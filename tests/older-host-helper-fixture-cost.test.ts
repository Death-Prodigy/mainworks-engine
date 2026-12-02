import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Smoke also runs the complete refresh workload once; elapsed time belongs in trial file timings.
test('older helper fixtures avoid real sensor sampling and keep their shared store sequential', async () => {
  const source = await readFile(new URL('./older-host-helper-refreshed.test.ts', import.meta.url), 'utf8');
  assert.equal(source.match(/name: 'vish-msi-compute', hwmon: false/g)?.length, 3);
  assert.match(source, /writeFile\(join\(hosts\.host\('vish-msi-compute'\), 'no-hwmon'\)/, 'owner-door replacement also uses fixture sensors');
  assert.match(source, /GRAPHYARD_PROBE_SAMPLE_SECONDS: '0'/, 'signed replacements take one sample');
  assert.match(source, /env -i[^\n]*GRAPHYARD_PROBE_SAMPLE_SECONDS=0/, 'the clean-environment launcher keeps the fixture sampling setting');
  assert.doesNotMatch(source, /\bconcurrency\s*:/, 'cases share process environment and the status database');
});
