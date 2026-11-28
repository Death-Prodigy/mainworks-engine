import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { upSteps } from '../src/up.js';
import { dependencyMap, repositoryRoot, selectAffected } from '../scripts/ci-tests.mjs';

// GY-4142: GY-4123 added 'dependencies' to upSteps before 'accounts', breaking
// tests/clean-host-npx-up.test.ts which hardcoded the pre-GY-4123 6-step list and did not
// import upSteps from src/up.ts (so affected-test selection skipped it when upSteps changed).
test('unit:clean-host-npx-up-pinned — clean-host-npx-up derives its expected completed steps from upSteps and is selected when upSteps changes', () => {
  const source = readFileSync(new URL('./clean-host-npx-up.test.ts', import.meta.url), 'utf8');
  assert.ok(upSteps.includes('dependencies'), 'upSteps includes dependencies before accounts');
  assert.ok(upSteps.indexOf('dependencies') < upSteps.indexOf('accounts'));
  assert.match(source, /import\s*\{[^}]*\bupSteps\b[^}]*\}\s*from\s*['"]\.\.\/src\/up\.js['"]/, 'clean-host-npx-up imports upSteps from src/up.js');
  assert.match(source, /assert\.deepEqual\(result\.completed,\s*upSteps\.slice\(0,\s*upSteps\.indexOf\('accounts'\)\)/, 'clean-host-npx-up asserts all upSteps before accounts');

  const files = ['tests/clean-host-npx-up.test.ts'];
  const selection = selectAffected(['src/up.ts'], dependencyMap(repositoryRoot, files), files, new Map([['src/up.ts', new Set(['upSteps'])]]));
  assert.ok(selection.files.includes('tests/clean-host-npx-up.test.ts'), `changing upSteps selects clean-host-npx-up.test.ts: ${selection.files.join(', ')}`);
});
