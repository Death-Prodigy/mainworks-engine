import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { coreEnv, materializeInstall, prepareInstall } from '../src/install/index.js';
import { localUnit, type LocalSupervisor } from '../src/install/local.js';
import { harness } from './install-harness.js';
import { patchEnv } from './helpers/env.js';
import { freePort } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./install-local-provider.test.ts', import.meta.url));

function stubSystemd(unitDirectory: string): LocalSupervisor {
  return {
    systemd: { unitDirectory },
    reason: null,
    async systemctl(args) {
      if (args[0] === 'is-active') throw new Error('inactive');
      return '';
    },
    detach: async () => { throw new Error('systemd is present'); },
    kill: async () => {},
  };
}

// GY-4279: localSettings() called localUnit(installId) without the install's configHome, and
// tests/install-local-provider.test.ts called localUnit(INSTALL) without fixture.configHome.
// Both fell back to configUnitPrefix() on the host's live HOME/.config/mainworks. If ~/.config/mainworks
// appeared between prepareInstall() (which wrote graphyard-local-owner-project.service) and
// readFile(join(unitDirectory, localUnit(INSTALL))), the test failed with ENOENT on
// mainworks-local-owner-project.service (GY-4277's merge trial on f60499125ac7).
test('unit:install-local-provider-pinned — local provider unit name derives from the install configHome even when host HOME/.config/mainworks appears mid-run', async (t) => {
  const hostHome = await temporaryDirectory('install-local-provider-pinned-home');
  const unitDirectory = await temporaryDirectory('install-local-provider-pinned-units');
  patchEnv({ HOME: hostHome, MAINWORKS_CONFIG_HOME: undefined, GRAPHYARD_CONFIG_HOME: undefined }, t);

  const fixture = await harness({ provider: 'local' });
  try {
    const port = await freePort();
    const deps = { ...fixture.deps, localSupervisor: stubSystemd(unitDirectory) };
    const inputs = { repository: 'owner/project', provider: 'local' as const, port };

    // 1. Exact race from GY-4277's merge trial: prepareInstall + deploy run while host HOME has no
    // ~/.config/mainworks, then ~/.config/mainworks appears before the unit is read back or re-prepared.
    const first = await prepareInstall(fixture.root, inputs, deps, 'apply');
    await materializeInstall(first);
    await first.adapter.setEnv(first.context, coreEnv(first));
    await first.adapter.deploy(first.context);
    assert.equal(first.context.local!.unit, 'graphyard-local-owner-project.service');

    mkdirSync(join(hostHome, '.config', 'mainworks'), { recursive: true });

    const second = await prepareInstall(fixture.root, inputs, deps, 'apply');
    assert.equal(second.context.local!.unit, first.context.local!.unit, 'unit name must not flip when host HOME/.config/mainworks appears');
    const unitText = await readFile(join(unitDirectory, second.context.local!.unit), 'utf8');
    assert.match(unitText, /^Restart=always$/m);

    // 2. Direct check: an install under ~/.config/mainworks selects mainworks-local-* regardless of host HOME.
    const freshHome = await temporaryDirectory('install-local-provider-pinned-fresh');
    const freshConfigHome = join(freshHome, '.config', 'mainworks');
    const freshSession = await prepareInstall(fixture.root, inputs, { ...deps, configHome: freshConfigHome }, 'plan');
    assert.equal(freshSession.context.local!.unit, 'mainworks-local-owner-project.service');
    assert.equal(localUnit('owner-project', freshConfigHome), 'mainworks-local-owner-project.service');
    assert.equal(localUnit('owner-project', fixture.configHome), 'graphyard-local-owner-project.service');

    // 3. The target test file itself must pass when host HOME has ~/.config/mainworks and no *_CONFIG_HOME is set.
    const rest = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.endsWith('_CONFIG_HOME')));
    const runTarget = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--test', '--test-reporter=tap', '--test-name-pattern=unit:local-provider-plan', target],
      { cwd: repoRoot, env: { ...rest, HOME: hostHome } },
    ).then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }))
      .catch((error: any) => ({ ok: false, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));
    assert.equal(runTarget.ok, true, `install-local-provider.test.ts must pass when host HOME has ~/.config/mainworks:\n${runTarget.stdout}\n${runTarget.stderr}`);
    assert.match(runTarget.stdout, /^ok 1 - unit:local-provider-plan/m, runTarget.stdout);
  } finally {
    await fixture.cleanup();
  }
});
