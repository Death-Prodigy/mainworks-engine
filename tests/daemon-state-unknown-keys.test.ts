import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { gitRepo } from './helpers/git-repo.js';
import { daemonStatePath, emptyDaemonState, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';

async function fixture() {
  const { root } = await gitRepo({ label: 'daemon-state-keys' });
  const { config: master } = await loopConfigWithToken('daemon-state-keys-credentials', { hostId: 'host-a', autoMerge: true, mergeMethod: 'merge' });
  return { root, master, file: daemonStatePath(master) };
}

test('unit:retired-fields-migrated — daemon cursors carrying retired keys load and preserve them across read and write, still rejecting malformed active fields', async () => {
  const { root, master, file } = await fixture();
  const base = { ...emptyDaemonState(master), cycle: 7, scope: { pending: true }, promotion: {}, orphans: [], deployment: {}, lane: 'old', metrics: [{ cycle: 6, at: '2026-11-01T00:00:00Z', open: 1, actions: 0, durationMs: 10, scope: {} }] };
  await writeFile(file, JSON.stringify({ ...base, undeclaredByAnyVersion: { at: 'x' } }));
  const loaded = await readDaemonState(root, master);
  assert.equal(loaded.cycle, 7);
  for (const field of ['scope', 'promotion', 'orphans', 'deployment', 'lane', 'undeclaredByAnyVersion']) assert.deepEqual((loaded as any)[field], ({ ...base, undeclaredByAnyVersion: { at: 'x' } } as any)[field], `${field} survives`);
  assert.deepEqual(loaded.metrics, base.metrics);

  await writeFile(file, JSON.stringify({ ...base, undeclaredByAnyVersion: {}, cycle: 'seven' }));
  await assert.rejects(readDaemonState(root, master));

  await writeFile(file, JSON.stringify({ ...base, constructor: 1, toString: 2 }));
  assert.equal((await readDaemonState(root, master)).cycle, 7);

  await writeFile(file, JSON.stringify({ ...base, undeclaredByAnyVersion: { at: 'x' } }));
  await writeDaemonState(master, await readDaemonState(root, master));
  const written = JSON.parse(await readFile(file, 'utf8'));
  for (const field of ['scope', 'promotion', 'orphans', 'deployment', 'lane', 'metrics']) assert.deepEqual(written[field], (base as any)[field], `${field} survives write`);
  assert.deepEqual(written.undeclaredByAnyVersion, { at: 'x' });
  const again = await readDaemonState(root, master);
  assert.equal(again.cycle, 7);
  assert.deepEqual((again as any).undeclaredByAnyVersion, { at: 'x' });
});
