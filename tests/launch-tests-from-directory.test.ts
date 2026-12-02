import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { guideText } from '../src/guide.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repository = process.cwd(), declaration = 'tests/helpers/compiled-launch-tests.ts', entries = 'tests/helpers/compiled-launch-tests.d';

/** The declaration as this checkout holds it: the module, its .d entries, and a stub for every test they name. */
function checkoutDeclaration() {
  const files: Record<string, string> = { [declaration]: readFileSync(join(repository, declaration), 'utf8') };
  const named = [...files[declaration]!.matchAll(/'(tests\/[^']+\.test\.ts)'/g)].map(([, file]) => file!);
  if (existsSync(join(repository, entries))) for (const name of readdirSync(join(repository, entries))) {
    files[`${entries}/${name}`] = readFileSync(join(repository, entries, name), 'utf8');
    named.push(JSON.parse(files[`${entries}/${name}`]!) as string);
  }
  for (const file of named) files[file] = 'export {};\n';
  return { files, named };
}

test('integration:launch-tests-from-directory — two branches adding a compiled-launch-tests.d entry from one base merge without conflict (git merge-tree), and the merged declaration builds both', async () => {
  const dir = await temporaryDirectory('launch-tests-from-directory'), repo = join(dir, 'repo');
  const base = checkoutDeclaration();
  await gitRepo({ root: repo, files: base.files });
  const add = (branch: string, name: string) => {
    git(repo, 'checkout', '-q', '-b', branch, 'main');
    mkdirSync(join(repo, entries), { recursive: true });
    writeFileSync(join(repo, entries, `${name}.json`), JSON.stringify(`tests/${name}.test.ts`));
    writeFileSync(join(repo, 'tests', `${name}.test.ts`), 'export {};\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', `declare tests/${name}.test.ts`);
  };
  add('branch-a', 'aaa-first');
  add('branch-b', 'zzz-second');

  // 1. The two independent additions merge without conflict.
  const merge = spawnSync('git', ['-C', repo, 'merge-tree', '--write-tree', 'branch-a', 'branch-b'], { encoding: 'utf8' });
  assert.equal(merge.status, 0, `two independent launch-test additions merge without conflict:\n${merge.stdout}${merge.stderr}`);

  // 2. The tree git merge-tree wrote is the merged declaration: check it out and build it through the real entrypoint.
  git(repo, 'checkout', '-q', '--detach', git(repo, 'commit-tree', merge.stdout.trim(), '-m', 'merged'));
  symlinkSync(join(repository, 'node_modules'), join(repo, 'node_modules'));
  const { buildLaunchTests } = await import(pathToFileURL(join(repo, declaration)).href);
  const built = Object.keys(await buildLaunchTests(await temporaryDirectory('launch-tests-build', dir))).map(file => relative(repo, file));
  for (const file of ['tests/aaa-first.test.ts', 'tests/zzz-second.test.ts']) assert.ok(built.includes(file), `the merged declaration builds ${file}; built: ${built.join(', ')}`);
  for (const file of base.named) assert.ok(built.includes(file), `the base's declaration is kept: ${file}`);

  // 3. A malformed entry fails loudly naming the file.
  writeFileSync(join(repo, entries, 'broken.json'), '{}');
  await assert.rejects(() => buildLaunchTests(join(dir, 'never-built')), /compiled-launch-tests\.d\/broken\.json/);
});

test('integration:launch-tests-from-directory — this checkout declares launch tests that exist, and the proof guide names compiled-launch-tests.d for a new one', async () => {
  const { launchTestFiles } = await import('./helpers/compiled-launch-tests.js');
  for (const file of await launchTestFiles()) assert.ok(existsSync(join(repository, file)), `${file} is declared and present`);
  assert.match(guideText('proof'), /tests\/helpers\/compiled-launch-tests\.d\//);
});
