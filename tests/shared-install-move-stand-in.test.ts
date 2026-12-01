import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// GY-4455: every install-move test that drives a stand-in target over a stand-in ssh builds that
// target, its ssh and its install fixture through tests/helpers/install-move.ts; none keeps a copy.
test('install-move tests build their stand-in target and fixture through the shared helper', () => {
  const dir = resolve(import.meta.dirname);
  const files = readdirSync(dir).filter(name => /^install-move-.*\.test\.ts$/.test(name))
    .map(name => [name, readFileSync(join(dir, name), 'utf8')] as const)
    .filter(([, text]) => text.includes('FAKE_TARGET_BIN'));
  assert.ok(files.length >= 19, `expected the 19 stand-in install-move tests, found ${files.length}`);
  const copies = /\b(function which|const which|createStandInSsh|createTargetBin|createStandInTargetBin|createSourceBin|createStandInSourceBin|masterConfigSchema)\b/;
  const offenders = files.filter(([, text]) => !text.includes("from './helpers/install-move.js'") || copies.test(text)).map(([name]) => name);
  assert.deepEqual(offenders, []);
});
