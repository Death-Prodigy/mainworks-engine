import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./worker-credential-mask.test.ts', import.meta.url));

// GY-4253: unit:credential-mask-covers-recorded-credential-locations asserted that the default
// configHome ends in /.config/graphyard without isolating HOME or MAINWORKS_CONFIG_HOME. On any
// host whose HOME contains ~/.config/mainworks (the fresh layout GY-3711 selects in
// defaultConfigHome()), or with MAINWORKS_CONFIG_HOME set, the test failed on that assertion.
test('unit:worker-credential-mask-pinned — worker-credential-mask isolates HOME and MAINWORKS_CONFIG_HOME when testing the default config home', async () => {
  const hostHome = await temporaryDirectory('worker-credential-mask-pinned-home');
  mkdirSync(join(hostHome, '.config', 'mainworks'), { recursive: true });

  const rest = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.endsWith('_CONFIG_HOME')));
  const runCase = (extraEnv: Record<string, string>) =>
    promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--test', '--test-reporter=tap', '--test-name-pattern=^unit:credential-mask-covers-recorded-credential-locations', target],
      { cwd: repoRoot, env: { ...rest, ...extraEnv } },
    )
      .then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }))
      .catch((error: any) => ({ ok: false, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

  // 1. Exact race from GY-4248: host HOME has ~/.config/mainworks, so unisolated defaultConfigHome() returns ~/.config/mainworks.
  const withMainworksHome = await runCase({ HOME: hostHome });
  assert.equal(withMainworksHome.ok, true, `worker-credential-mask.test.ts must isolate HOME:\n${withMainworksHome.stdout}\n${withMainworksHome.stderr}`);
  assert.match(withMainworksHome.stdout, /^ok 1 - unit:credential-mask-covers-recorded-credential-locations/m, withMainworksHome.stdout);

  // 2. Inherited MAINWORKS_CONFIG_HOME must also be cleared when testing GRAPHYARD_CONFIG_HOME and default fallback.
  const withMainworksEnv = await runCase({ HOME: hostHome, MAINWORKS_CONFIG_HOME: join(hostHome, 'inherited-mainworks-config') });
  assert.equal(withMainworksEnv.ok, true, `worker-credential-mask.test.ts must isolate MAINWORKS_CONFIG_HOME:\n${withMainworksEnv.stdout}\n${withMainworksEnv.stderr}`);
  assert.match(withMainworksEnv.stdout, /^ok 1 - unit:credential-mask-covers-recorded-credential-locations/m, withMainworksEnv.stdout);
});
