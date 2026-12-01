import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('smoke — helper update and registry tests retain their compiled launch paths after sync', async () => {
  const runner = await readFile(new URL('./helpers/run-tests.ts', import.meta.url), 'utf8');
  const selector = runner.split('\n').find(line => line.includes('selection.args.some(arg => /'))!;
  const compiled = await readFile(new URL('./helpers/compiled-launch-tests.ts', import.meta.url), 'utf8');
  for (const name of ['helper-update-without-env', 'workers-follow-registry']) {
    assert.ok(selector.includes(name), `${name} must trigger the compiled launch path`);
    assert.ok(compiled.includes(`tests/${name}.test.ts`));
  }
  const source = await readFile(new URL('./helper-update-without-env.test.ts', import.meta.url), 'utf8');
  assert.match(source, /storeOptions: \{ migrated: true \}/);
  assert.match(source, /GRAPHYARD_PROBE_SAMPLE_SECONDS: '0'/);
  assert.match(source, /GRAPHYARD_PROBE_SAMPLE_SECONDS=0/);
  assert.match(source, /if \(command === 'tailscale'\) throw/);
});
