import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3918: GY-3903 refactored scratch Git repos in trial tests onto ./helpers/git-repo.js, which
// imports ./temp-dirs.js at top level and therefore isolates every test file that imports it. The
// static isolation guard in tests/heavy-slot-test-isolation.test.ts only matched a hardcoded pair
// of helper names (temp-dirs|pipeline-world) instead of following helper imports to temp-dirs.ts,
// turning main red on hard-math-process.test.ts, loop-adopts-release-under-trials.test.ts and
// trial-survives-loop-restart.test.ts.
// GY-4481: GY-4473 extracted tests/helpers/loop-fixture.ts with a dynamic import('./temp-dirs.js')
// inside loopConfigWithToken(), leaving loop-hand-offs-happen-in-the-same-cycle.test.ts without
// top-level slot isolation at import time.
const root = join(import.meta.dirname, '..');

test('unit:heavy-slot-test-isolation-pinned — the trial-isolation guard follows transitive helper imports to temp-dirs.ts and passes on git-repo.js callers', { timeout: 30_000 }, () => {
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const output = execFileSync(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-name-pattern=every test file that starts trials is isolated', 'tests/heavy-slot-test-isolation.test.ts'],
    { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  assert.match(output, /pass 1/, 'the isolation guard test executed and passed');
  assert.match(output, /fail 0/, 'no isolation guard failure');
});

test('unit:heavy-slot-test-isolation-pinned — importing loop-fixture.ts clears host slot env vars at module load in tests and stays quiet in non-test scripts', { timeout: 30_000 }, async () => {
  const dir = await temporaryDirectory('heavy-slot-pinned');
  const helper = join(root, 'tests/helpers/loop-fixture.ts');
  const { NODE_TEST_CONTEXT: _context, ...baseEnv } = process.env;

  const testScript = join(dir, 'probe.test.ts');
  writeFileSync(testScript, `
    import { test } from 'node:test';
    import assert from 'node:assert/strict';
    import { loopConfig } from ${JSON.stringify(helper)};
    test('isolated on import', () => {
      loopConfig();
      assert.equal(process.env.GRAPHYARD_VERIFICATION_SLOTS_DIR, undefined);
      assert.equal(process.env.MAINWORKS_VERIFICATION_SLOTS_DIR, undefined);
    });
  `);
  const testOut = execFileSync(process.execPath, ['--import', 'tsx', '--test', testScript], {
    cwd: root,
    env: { ...baseEnv, GRAPHYARD_VERIFICATION_SLOTS_DIR: join(dir, 'host-slots'), MAINWORKS_VERIFICATION_SLOTS_DIR: join(dir, 'host-slots') },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(testOut, /pass 1/, 'slot env vars were cleared at module load');

  const childScript = join(dir, 'child.mts');
  writeFileSync(childScript, `
    import { loopFixture } from ${JSON.stringify(helper)};
    loopFixture();
    console.log(JSON.stringify({ ok: true }));
  `);
  const childOut = execFileSync(process.execPath, ['--import', 'tsx', childScript], {
    cwd: root,
    env: baseEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.deepEqual(JSON.parse(childOut.trim()), { ok: true }, 'non-test child script stdout has no node:test summary');
});
