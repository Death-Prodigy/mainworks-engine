import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// 2026-11-04: the merge trial runs the suite with --test-reporter=tap --test-reporter-destination=stdout;
// the per-file runner (GY-3085) added its own spec reporter, so Node refused every file before it ran
// ("'--test-reporter' must match the number of specified '--test-reporter-destination'").
test('unit:bounded-runner-reporter — the per-file runner runs files when the caller passes its own reporter flags', async () => {
  const directory = await temporaryDirectory('bounded-runner-reporter');
  const file = join(directory, 'one.test.mjs');
  await writeFile(file, "import test from 'node:test';\ntest('passes', () => {});\n");
  const runner = new URL('./helpers/bounded-tests.mjs', import.meta.url).pathname;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', runner, '--test-reporter=tap', '--test-reporter-destination=stdout', '--test-concurrency=1', '--file-timeout=60000', file], { encoding: 'utf8', env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT')) });
  assert.doesNotMatch(stdout + stderr, /must match the number of specified/);
  assert.match(stdout, /^ok 1 - passes/m, 'the caller still receives TAP, from which the merge trial counts executed proofs');
});

test('unit:bounded-runner-reporter — compiled files keep their source identity, real writes, failures and deadline', async () => {
  const directory = await temporaryDirectory('bounded-compiled');
  const source = join(directory, 'source.test.ts'), built = join(directory, 'built.test.mjs');
  const marker = join(directory, 'written'), durations = join(directory, 'durations.jsonl');
  const runner = new URL('./helpers/bounded-tests.mjs', import.meta.url).pathname;
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT')), COMPILED_LAUNCH_TESTS: JSON.stringify({ [source]: built }) };
  const run = () => promisify(execFile)(process.execPath, [runner, '--durations', durations, '--file-timeout=1000', source], { env });
  await writeFile(built, `import test from 'node:test'; import assert from 'node:assert/strict'; import { writeFileSync } from 'node:fs';
    test('compiled workload', () => { assert.ok(!process.execArgv.includes('--import')); writeFileSync(${JSON.stringify(marker)}, 'done'); });`);
  await run();
  assert.equal(await readFile(marker, 'utf8'), 'done');
  assert.equal(JSON.parse(await readFile(durations, 'utf8')).file, source);
  assert.equal(JSON.parse(await readFile(durations, 'utf8')).passed, true);
  await writeFile(built, "import test from 'node:test'; test('fails', () => { throw new Error('real assertion failure'); });");
  await assert.rejects(run(), (error: any) => { assert.match(error.stdout, /real assertion failure/); return true; });
  assert.equal(JSON.parse(await readFile(durations, 'utf8')).passed, false);
  await writeFile(built, 'setInterval(() => {}, 100);');
  await assert.rejects(run(), (error: any) => { assert.match(error.stdout, /test file timed out after 1000ms/); return true; });
  assert.equal(JSON.parse(await readFile(durations, 'utf8')).passed, false);
});
