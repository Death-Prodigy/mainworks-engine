import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// GY-4454: every browser spec takes its temporary directories from tests/helpers/temp-dirs.ts, so
// they share its cleanup and quota handling; none calls mkdtemp itself.
test('no browser-tests spec calls mkdtemp directly', () => {
  const dir = resolve(import.meta.dirname, '../browser-tests');
  const offenders = readdirSync(dir).filter(name => name.endsWith('.ts') && /\bmkdtemp(Sync)?\b/.test(readFileSync(join(dir, name), 'utf8')));
  assert.deepEqual(offenders, []);
});
