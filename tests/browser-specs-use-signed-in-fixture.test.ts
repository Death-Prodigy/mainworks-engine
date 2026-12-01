import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// GY-4496: one helper under browser-tests/ installs the signed-in Bearer fixture and default
// /status, /work-snapshot and /board replies; no spec inlines that setup.
test('browser-tests specs use the shared signed-in fixture helper instead of inlining Bearer/route setup', () => {
  const dir = resolve(import.meta.dirname, '../browser-tests');
  const helper = join(dir, 'signed-in.ts');
  assert.ok(existsSync(helper), 'browser-tests/signed-in.ts must exist');
  const helperSrc = readFileSync(helper, 'utf8');
  assert.match(helperSrc, /browser-fixture/);
  assert.match(helperSrc, /Bearer /);
  assert.match(helperSrc, /'status'/);
  assert.match(helperSrc, /'work-snapshot'/);
  assert.match(helperSrc, /'board'/);

  const specs = readdirSync(dir).filter(name => name.endsWith('.spec.ts')).sort();
  const inlineBearer = specs.filter(name => readFileSync(join(dir, name), 'utf8').includes('Bearer browser-fixture'));
  assert.deepEqual(inlineBearer, [], 'no spec should inline Bearer browser-fixture');

  const inlineSignIn = specs.filter(name => readFileSync(join(dir, name), 'utf8').includes("name: 'Open control plane' }).click()"));
  assert.deepEqual(inlineSignIn, [], 'no spec should inline Open control plane sign-in clicks');

  const inlineSnapshotRoute = specs.filter(name => {
    const src = readFileSync(join(dir, name), 'utf8');
    return /page\.route\([^)]*\/api\/\*\*/.test(src) && !/route\.fetch\(/.test(src) && /\/work-snapshot|work-snapshot['"`]/.test(src);
  });
  assert.deepEqual(inlineSnapshotRoute, [], 'no mock-API spec should inline page.route(**/api/**) with /work-snapshot');
});
