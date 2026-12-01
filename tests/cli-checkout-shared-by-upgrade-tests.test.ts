import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// GY-4505: the upgrade tests take their detached CLI checkout (borrowed objects, linked node_modules),
// older schema generation and checkout server from tests/helpers/cli-checkout.ts; none inlines them.
test('no upgrade-* test inlines the CLI checkout setup', () => {
  const inlined = readdirSync(import.meta.dirname).filter(name => /^upgrade-.*\.test\.ts$/.test(name)
    && /objects\/info\/alternates|join\(\w+, 'node_modules'\)|function olderGenerationRevision/.test(readFileSync(`${import.meta.dirname}/${name}`, 'utf8')));
  assert.deepEqual(inlined, []);
});
