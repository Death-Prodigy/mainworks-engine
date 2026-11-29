import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { commitDependencies, dependencyImagesDirectory, warmDependencies } from '../src/merge-writer/trial-caches.js';

// GY-4203: tests/vite-private-cache-e2e.test.ts failed in a merge trial with "Cannot find package
// 'tsx'": the trial's node_modules linked to a reused dependency image that a concurrent trial's
// commit evicted as the oldest, because reuse never refreshed its age. The seam is the image's
// modification time: set it to an hour ago, as an image committed earlier and reused now.
test('unit:vite-private-cache-e2e-pinned — a dependency image a trial reuses is not evicted by later commits while that trial runs', async () => {
  const caches = await temporaryDirectory('reused-dependency-image');
  const install = (name: string) => {
    const modules = join(caches, 'installs', name, 'node_modules');
    mkdirSync(join(modules, 'tsx'), { recursive: true });
    writeFileSync(join(modules, 'tsx', 'package.json'), '{"name":"tsx"}');
    return modules;
  };
  await commitDependencies(caches, 'in-use', install('in-use'));
  const hourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(join(dependencyImagesDirectory(caches), 'in-use'), hourAgo, hourAgo);

  const linked = warmDependencies(caches, 'in-use');
  assert.ok(linked, 'the committed image is reused');
  for (const other of ['b', 'c', 'd']) await commitDependencies(caches, other, install(other));

  assert.ok(existsSync(join(linked, 'tsx', 'package.json')), 'the running trial still resolves tsx through its reused image');
});
