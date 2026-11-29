import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopWhereReport } from '../src/master/where.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./where-things-run-docs.test.ts', import.meta.url));

// GY-4258: loopWhereReport(root, master, configHome) passed configHome to installDirectory(), but
// called localUnit(installId) without configHome. localUnit() fell back to configUnitPrefix() on
// the host's HOME, so on any host with ~/.config/mainworks, tests/where-things-run-docs.test.ts
// failed with 'mainworks-local-fixture-shop.service' instead of 'graphyard-local-fixture-shop.service'.
test('unit:where-things-run-docs-pinned — loopWhereReport honors explicit configHome regardless of host HOME/.config/mainworks', async () => {
  const hostHome = await temporaryDirectory('where-things-run-docs-pinned-home');
  mkdirSync(join(hostHome, '.config', 'mainworks'), { recursive: true });

  const rest = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.endsWith('_CONFIG_HOME')));
  const runTarget = (extraEnv: Record<string, string>) =>
    promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--test', '--test-reporter=tap', '--test-name-pattern=the loop reports its install', target],
      { cwd: repoRoot, env: { ...rest, ...extraEnv } },
    )
      .then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }))
      .catch((error: any) => ({ ok: false, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

  // 1. Exact condition from GY-4245's merge trial: host HOME has ~/.config/mainworks and no *_CONFIG_HOME is set.
  const withMainworksHome = await runTarget({ HOME: hostHome });
  assert.equal(withMainworksHome.ok, true, `where-things-run-docs.test.ts must pass when host HOME has ~/.config/mainworks:\n${withMainworksHome.stdout}\n${withMainworksHome.stderr}`);
  assert.match(withMainworksHome.stdout, /^ok 1 - unit:tests\/where-things-run-docs\.test\.ts/m, withMainworksHome.stdout);

  // 2. Direct check: explicit configHome under ~/.config/mainworks selects mainworks-local-*, while a custom configHome selects graphyard-local-*.
  const base = await temporaryDirectory('where-things-run-docs-pinned-direct');
  const checkout = join(base, 'checkout');
  mkdirSync(join(checkout, '.graphyard'), { recursive: true });
  writeFileSync(join(checkout, '.graphyard', 'units.json'), JSON.stringify({ version: 1, slug: 'fixture-shop', master: 'graphyard-master-fixture-shop.service', alias: false }));
  const at = '2030-04-01T00:00:00.000Z';
  const master = { repository: 'fixture/shop', url: 'http://127.0.0.1:4310' };
  const record = JSON.stringify({ version: 1, installId: 'fixture-shop', repository: 'fixture/shop', provider: 'local', baseBranch: 'main', createdAt: at, updatedAt: at });

  const freshConfigHome = join(base, 'fresh-home', '.config', 'mainworks');
  mkdirSync(join(freshConfigHome, 'fixture-shop'), { recursive: true });
  writeFileSync(join(freshConfigHome, 'fixture-shop', 'install.json'), record);
  const fresh = await loopWhereReport(checkout, master, freshConfigHome);
  assert.equal(fresh?.server, 'mainworks-local-fixture-shop.service');

  const customConfigHome = join(base, 'custom-config');
  mkdirSync(join(customConfigHome, 'fixture-shop'), { recursive: true });
  writeFileSync(join(customConfigHome, 'fixture-shop', 'install.json'), record);
  const custom = await loopWhereReport(checkout, master, customConfigHome);
  assert.equal(custom?.server, 'graphyard-local-fixture-shop.service');
});
