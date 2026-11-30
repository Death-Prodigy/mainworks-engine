import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4418: tests/turbo-writable-cache.test.ts must make no network request, even with a cold npm
// cache and an unreachable registry. Pre-creating empty _npx and pnpm-store directories also
// prevents the pre-GY-4418 code from masking a network fetch by copying /opt/graphyard-pnpm-cache.
test('unit:turbo-writable-cache-offline — tests/turbo-writable-cache.test.ts passes with the npm registry unreachable and a cold cache', async () => {
  const cache = await temporaryDirectory('turbo-writable-cache-offline-cache');
  await mkdir(join(cache, '_npx'), { recursive: true });
  await mkdir(join(cache, 'pnpm-store'), { recursive: true });

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    npm_config_cache: cache,
    npm_config_registry: 'http://127.0.0.1:9/',
    npm_config_proxy: 'http://127.0.0.1:9/',
    npm_config_https_proxy: 'http://127.0.0.1:9/',
    npm_config_fetch_retries: '0',
  };
  delete childEnv.NODE_TEST_CONTEXT;

  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', resolve('tests/turbo-writable-cache.test.ts')], {
    encoding: 'utf8',
    timeout: 120_000,
    env: childEnv,
  });

  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  assert.equal(run.status, 0, `tests/turbo-writable-cache.test.ts failed offline:\n${output}`);
  assert.match(output, /integration:turbo-writable-cache/, output);
  assert.match(output, /unit:turbo-writable-cache-pinned/, output);
  assert.match(output, /fail 0/, output);
  assert.doesNotMatch(output, /ECONNREFUSED|ENOTFOUND/i, output);
});
