import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadCases } from '../src/e2e/case.js';

test('smoke — workers-follow-registry removes setup/wait costs without asserting a test file wall-clock duration (GY-4547)', async () => {
  const cases = await loadCases(process.cwd());
  for (const entry of cases) {
    for (const step of entry.definition.steps) {
      if (step.kind !== 'command') continue;
      if (step.run.includes('workers-follow-registry')) {
        assert.doesNotMatch(step.run, /--file-timeout(?:=|\s+)/, 'no e2e or smoke step may assert a wall-clock duration for workers-follow-registry');
        assert.doesNotMatch(step.run, /--durations\b/, 'no e2e or smoke step may gate on wall-clock durations for workers-follow-registry');
      }
    }
  }
  const source = await readFile(new URL('./workers-follow-registry.test.ts', import.meta.url), 'utf8');
  assert.match(source, /storeOptions:\s*\{\s*migrated:\s*true\s*\}/,
    'clone the shared migrated template instead of replaying every migration');
  assert.match(source, /startupMs:\s*0\b/,
    'avoid fixed startup sleep in headless worker dispatch');
  assert.doesNotMatch(source, /spawnHeadless/,
    'avoid spawning detached watch+model subprocess chains per worker');
  const compiled = await readFile(new URL('./helpers/compiled-launch-tests.ts', import.meta.url), 'utf8');
  assert.ok(compiled.includes('tests/workers-follow-registry.test.ts'),
    'use the compiled tail-file path instead of cold tsx loading');
});
