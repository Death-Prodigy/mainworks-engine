import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { applyInstall, buildPlan, prepareInstall } from '../src/install/index.js';
import { liveServersUnder } from '../src/postgres-stop.js';
import { harness, REPOSITORY } from './install-harness.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4517: harness({ provider: 'local' }) mocked transport, fetch, deploy key, runtimes and
// profiles, but omitted localSupervisor. tests/install-puts-launcher-on-path.test.ts therefore
// fell back to systemdSupervisor(), which detached a real local-runtime.ts + fsync=on embedded
// Postgres cluster in the background while fake fetch answered /healthz immediately. Under trial
// load, that unrequested Postgres failed to finish stopping before h.cleanup() timed out.

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}

test('unit:install-puts-launcher-on-path-pinned — local install harness apply uses a stub supervisor and never detaches a live local-runtime or Postgres', async () => {
  const home = await temporaryDirectory('launcher-pinned-home');
  const configHome = join(home, '.config', 'mainworks');
  const h = await harness({ provider: 'local', configHome });
  const deps = { ...h.deps, home };
  try {
    const session = await prepareInstall(h.root, { provider: 'local', repository: REPOSITORY }, deps, 'apply');
    await applyInstall(session, await buildPlan(session));

    const pidFile = join(configHome, 'owner-project', 'local-server.pid');
    const recordedPid = existsSync(pidFile) ? Number((await readFile(pidFile, 'utf8')).trim()) : 0;
    assert.equal(
      pidAlive(recordedPid),
      false,
      `harness local apply must not detach a live local-runtime process (found live pid ${recordedPid})`,
    );
    assert.deepEqual(
      liveServersUnder(resolve(configHome)),
      [],
      'harness local apply must not start a live Postgres under configHome',
    );
    assert.ok(h.deps.localSupervisor, 'harness must supply a stub localSupervisor');
  } finally {
    await h.cleanup();
  }
  assert.equal(existsSync(configHome), false, 'configHome removed by cleanup');
});
