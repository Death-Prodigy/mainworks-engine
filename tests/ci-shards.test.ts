import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { dependencyMap, listTestFiles, selectAffected, shardFiles } from '../scripts/ci-tests.mjs';
import { nestedFirst, nestedPortGap, nodeTestArgs, runTests, trialFileTimeoutMs } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-499: the required `test` check ran the whole suite on one runner in about fifteen minutes, on
// every rework round and base refresh. It is now an aggregate over shards balanced by file count,
// and the merge writer's trial executes only the test files its change affects — every file for
// the install, the runner or configuration, nothing for documentation. One case per proof:
// unit:ci-sharded, unit:affected-tests-selected, unit:ci-shards.

test('unit:ci-sharded — shards balanced by file count, every file on exactly one (GY-2009: Actions ci.yml gate removed; merge writer trial shards tests)', async () => {
  const tests = listTestFiles();
  const shards = shardFiles(tests, 7);
  assert.equal(shards.length, 7);
  assert.deepEqual(shards.flat().sort(), tests, 'every test file runs on exactly one shard');
  const sizes = shards.map(shard => shard.length);
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `shards hold as near as possible the same number of files: ${sizes.join(', ')}`);
  // Deterministic: the files sorted and dealt round-robin, a repeated file once.
  assert.deepEqual(shardFiles(['b', 'a', 'c', 'd', 'e', 'a'], 2), [['a', 'c', 'e'], ['b', 'd']]);

  // The runner runs one shard of the selection, and nothing at all for an empty one.
  const cwd = await temporaryDirectory('ci-shards');
  await writeFile(join(cwd, 'list.txt'), 'tests/one.test.ts\ntests/two.test.ts\n'); await writeFile(join(cwd, 'none.txt'), '');
  const first = nodeTestArgs(cwd, ['--shard', '1/2', '--files-from', 'list.txt']), second = nodeTestArgs(cwd, ['--shard=2/2', '--files-from', 'list.txt']);
  assert.deepEqual([...first.args, ...second.args].filter(arg => !arg.startsWith('-')).sort(), ['tests/one.test.ts', 'tests/two.test.ts']);
  assert.deepEqual([first.ordered, second.ordered, nodeTestArgs(cwd, ['--shard', '1/2', '--test-only', 'tests/one.test.ts']).ordered], [true, true, false]);
  assert.deepEqual(nodeTestArgs(cwd, ['--shard', '1/1', '--durations', 'd.jsonl', '--files-from', 'list.txt']).args.slice(0, 2), ['--durations', join(cwd, 'd.jsonl')]);
  assert.equal(nodeTestArgs(cwd, ['--shard', '3/3', '--files-from', 'list.txt']).empty, true);
  assert.equal(nodeTestArgs(cwd, ['--files-from', 'none.txt']).empty, true);
  // A targeted re-run of named files carries the merge trial's per-file bound; a selection from a list stays unbounded and records durations through the file-durations reporter.
  const targeted = nodeTestArgs(cwd, ['--durations', 'd.jsonl', 'tests/one.test.ts']);
  assert.ok(targeted.bounded && targeted.args.includes(`--file-timeout=${trialFileTimeoutMs}`), 'a named-files run is bounded at the merge trial\'s per-file bound');
  assert.ok(nodeTestArgs(cwd, ['--durations', 'd.jsonl', '--files-from', 'list.txt']).args.some(arg => arg.endsWith('file-durations.mjs')));
});

let cachedRepoGraph: { tests: string[]; map: ReturnType<typeof dependencyMap> } | null = null;
function repoGraph() {
  if (!cachedRepoGraph) {
    const tests = listTestFiles();
    cachedRepoGraph = { tests, map: dependencyMap(undefined, tests) };
  }
  return cachedRepoGraph;
}

async function fixture(files: Record<string, string>) {
  const root = await temporaryDirectory('affected');
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
  return root;
}

test('unit:affected-tests-selected — a pull request runs only the tests that reach its changed module transitively, and the full suite for the install, the runner or configuration', async () => {
  const root = await fixture({
    'package.json': '{}', 'tsconfig.json': '{}', 'tests/helpers/shared.ts': 'export const x = 1;\n',
    'src/leaf.ts': 'export const leaf = 1;\n',
    'src/middle.ts': "import { leaf } from './leaf.js';\nexport const middle = leaf + 1;\n",
    'src/other.ts': 'export const other = 2;\n',
    'src/types.ts': 'export interface Shape { size: number }\n',
    'src/unused.ts': 'export const unused = 3;\n',
    'docs/guide.md': '# Guide\n', 'docs/orphan.md': '# Orphan\n',
    'tests/middle.test.ts': "import { middle } from '../src/middle.js';\nvoid middle;\n",
    'tests/other.test.ts': "import { other } from '../src/other.js';\nimport type { Shape } from '../src/types.js';\nvoid other;\n",
    'tests/guide.test.ts': "import { readFile } from 'node:fs/promises';\nawait readFile(new URL('../docs/guide.md', import.meta.url));\n",
  });
  const tests = listTestFiles(root), map = dependencyMap(root, tests);
  assert.deepEqual(tests, ['tests/guide.test.ts', 'tests/middle.test.ts', 'tests/other.test.ts']);
  // A change to one module selects exactly the tests that import it, transitively.
  assert.deepEqual(selectAffected(['src/leaf.ts'], map, tests), { mode: 'affected', reason: '1 of 3 test files are affected by 1 changed file(s)', files: ['tests/middle.test.ts'] });
  assert.deepEqual(selectAffected(['src/other.ts', 'tests/middle.test.ts'], map, tests).files, ['tests/middle.test.ts', 'tests/other.test.ts']);
  // Documentation selects nothing, even a file a test reads by path: no test executes prose.
  assert.deepEqual(selectAffected(['docs/guide.md'], map, tests), { mode: 'affected', reason: '1 changed file(s) are documentation only', files: [] });
  assert.deepEqual(selectAffected(['docs/guide.md', 'docs/orphan.md'], map, tests).files, []);
  // GY-3192: a file the map does not hold selects the tests that import or name it, not everything.
  assert.deepEqual(selectAffected(['src/unused.ts'], map, tests).files, []);
  assert.deepEqual(selectAffected(['src/types.ts'], map, tests).files, ['tests/other.test.ts'], 'a type-only import is no runtime dependency; the test still names the file');
  // The full suite, with the reason, for the install, the compiler configuration and the runner.
  const full = (changed: string[]) => { const selection = selectAffected(changed, map, tests); assert.equal(selection.mode, 'full', changed.join(', ')); assert.deepEqual(selection.files, tests); return selection.reason; };
  for (const changed of ['package.json', 'package-lock.json', 'tsconfig.json', 'tests/helpers/run-tests.ts', 'scripts/ci-tests.mjs'])
    assert.match(full(['src/leaf.ts', changed]), /changes the install, the test runner or configuration$/, changed);
  for (const changed of ['tests/helpers/shared.ts', 'vite.config.ts', '.github/workflows/ci.yml']) assert.equal(selectAffected([changed], map, tests).mode, 'affected', changed);
  assert.equal(selectAffected(null, map, tests).mode, 'full');

  // On this repository: a test that imports a module is selected by a change to it, a module
  // imported only through another is followed, and a change reaching no test runs everything.
  const { tests: repoTests, map: repoMap } = repoGraph();
  const direct = selectAffected(['src/tmp-reclaim.ts'], repoMap, repoTests);
  assert.equal(direct.mode, 'affected');
  assert.ok(direct.files.includes('tests/ci-shards.test.ts'), 'imported through tests/helpers/run-tests.ts');
  assert.ok(direct.files.length < repoTests.length, `${direct.files.length} of ${repoTests.length}`);
  const own = selectAffected(['tests/ci-shards.test.ts'], repoMap, repoTests);
  assert.equal(own.mode, 'affected'); assert.ok(own.files.includes('tests/ci-shards.test.ts'), 'a changed test file selects itself');
  assert.equal(selectAffected(['scripts/missing.mjs'], repoMap, repoTests).mode, 'affected', 'a file outside the map selects the tests naming it');
  assert.deepEqual(selectAffected(['README.missing.md'], repoMap, repoTests).files, [], 'documentation selects nothing, mapped or not');
});

test('unit:ci-shards — a changed src file maps to its affected tests and a docs-only change to none', () => {
  const { tests, map } = repoGraph();
  const direct = selectAffected(['src/tmp-reclaim.ts'], map, tests);
  assert.equal(direct.mode, 'affected');
  assert.ok(direct.files.includes('tests/ci-shards.test.ts'), 'imported through tests/helpers/run-tests.ts');
  assert.ok(direct.files.length < tests.length, `${direct.files.length} of ${tests.length}`);
  assert.deepEqual(selectAffected(['docs/guide.md'], map, tests).files, [], 'a docs-only change selects no test');
});

test('a test run started inside another test run reserves its ports above the parent\'s window, so the parent cluster keeps its port', async () => {
  assert.deepEqual(nestedFirst({}), {}, 'a top-level run starts at the default base');
  assert.deepEqual(nestedFirst({ GRAPHYARD_TEST_PORT: '15438' }), { first: 15438 + nestedPortGap });
  // This file runs inside the suite's window; a run it starts lands above that window.
  const parent = Number(process.env.GRAPHYARD_TEST_PORT);
  assert.ok(parent > 0, 'the suite runs under a reserved GRAPHYARD_TEST_PORT');
  const project = await temporaryDirectory('nested-run');
  await mkdir(join(project, 'tests'));
  await writeFile(join(project, 'tests/port.test.ts'), "import { test } from 'node:test';\ntest('reserved', () => {});\n");
  const run = await runTests({ cwd: project, args: ['tests/port.test.ts'], stdio: 'pipe', ports: { span: 20 } });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.ok(run.base >= parent + nestedPortGap, `nested window ${run.base} lies above the parent's ${parent} and its sentinel`);
});
