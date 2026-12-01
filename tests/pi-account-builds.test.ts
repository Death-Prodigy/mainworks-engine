import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers, type HeadlessWorkers } from './helpers/headless-workers.js';
import { piHome, piRegistryApply, writePiStub } from './helpers/pi-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3721: a Pi account in the worker role builds. The real control plane, registry, dispatch,
// claim, worktree and watch; the only substitute is the `pi` program, which exits non-zero unless
// its auth file sits under PI_CODING_AGENT_DIR, the key its auth file's command names arrives as
// ZAI_API_KEY, and it was named provider and model as the registry id gives them, then commits and
// submits its head under its lease.
let workers: HeadlessWorkers;
before(async () => { workers = await headlessWorkers('pi-account-builds'); });
after(async () => { await workers.stop(); });

const coordinator = { id: 'graphyard-master', role: 'coordinator' } as const;

test('e2e:pi-account-builds — a Pi worker launched on its own login runs one item to submitted with a commit', async () => {
  const other = await temporaryDirectory('opencode-a');
  await mkdir(other, { recursive: true });
  // GY-3738: as on the live host, the key sits behind a command reading another account's home,
  // which the worker sandbox masks; the launch resolves it on the host into ZAI_API_KEY.
  await writeFile(join(other, 'key'), 'fixture-key\n', { mode: 0o600 });
  const home = await piHome({ label: 'pi-a', authKey: `!cat ${join(other, 'key')}` });
  const { binDir: bin } = await writePiStub({ expectedKey: 'fixture-key', providerModel: ['zai', 'glm-5.3'], model: 'glm-5.3', mode: 'submit' });
  await workers.registry.mutate(coordinator as never, 'apply', piRegistryApply({
    host: workers.hostId, binDir: bin, pathEnv: `${bin}:/usr/bin:/bin`, model: { name: 'glm', id: 'zai/glm-5.3' },
    accounts: [{ enabled: true, maxSessions: null, name: 'pi-a', home }], reason: 'GY-3721 fixture',
  }), randomUUID());
  await workers.registry.observe(coordinator as never, { host: workers.hostId, observations: [{ account: 'pi-a', quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } }] }, randomUUID());

  const work = await workers.readyItem('GY-9721');
  const launched = await workers.dispatch(work);
  assert.equal(launched.runtime, 'pi');
  assert.equal(launched.account?.environment, 'pi-a');
  const item = await workers.submitted(work.id, 1);
  assert.equal(item.submission?.epoch, 1, 'the item reached submitted');
  const path = item.workspaces[0]!.path, head = item.candidate?.sha ?? execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(execFileSync('git', ['-C', path, 'log', '-1', '--format=%s', head], { encoding: 'utf8' }).trim(), 'pi work', 'the Pi session produced the submitted commit');
  assert.equal(execFileSync('git', ['-C', path, 'show', `${head}:change.txt`], { encoding: 'utf8' }), 'built by pi\n');
});
