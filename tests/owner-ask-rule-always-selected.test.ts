import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedDeclarations, changedExports, dependencyMap, listTestFiles, repositoryRoot, selectAffected } from '../scripts/ci-tests.mjs';
import { completePreflight } from '../src/cli/complete.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-4335: GY-4317 added an unlisted owner ask in src/install/move.ts that
// tests/owner-asks-only-for-passwords-money-credentials.test.ts refuses, but GY-4317's narrowed
// trial did not select that test, so main went red until GY-4331. The rule scans all of src/ and
// now always runs in item trials and in complete.

const ownerAskRule = 'tests/owner-asks-only-for-passwords-money-credentials.test.ts';
const targetFile = 'src/install/move.ts';

test('integration:owner-ask-rule-always-selected — an item trial and complete both run the owner-ask rule test for a change touching only src/install/move.ts', async () => {
  // 1. Item trial selection (scripts/ci-tests.mjs) for a body-only edit touching only
  // src/install/move.ts when the rule test scans src/ without naming src/install/move.ts (GY-4317's
  // exact shape before GY-4331 added src/install/move.ts to the allowlist).
  const moveSource = readFileSync(join(repositoryRoot, targetFile), 'utf8');
  const marker = 'return `It answers at ${url}.`;';
  assert.ok(moveSource.includes(marker), `${targetFile} no longer contains ${marker}`);

  const ruleFixture = [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readdirSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "const root = fileURLToPath(new URL('..', import.meta.url));",
    'function walk(dir) {',
    '  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);',
    '}',
    "test('unit:owner-asks-only-for-passwords-money-credentials — no unlisted ask', () => {",
    "  for (const file of walk(join(root, 'src'))) {",
    "    const text = readFileSync(file, 'utf8');",
    "    assert.doesNotMatch(text, /Run this in a terminal/i, `${file.slice(root.length)}:1: unlisted owner ask`);",
    '  }',
    '});',
    '',
  ].join('\n');

  const { root: selectionRoot, head: selectionBase } = await gitRepo({
    label: 'owner-ask-rule-selection',
    files: {
      'package.json': '{"type":"module"}\n',
      [targetFile]: moveSource,
      [ownerAskRule]: ruleFixture,
      'tests/unrelated.test.ts': '// unrelated test so affected mode stays narrow\n',
    },
  });
  writeFileSync(
    join(selectionRoot, targetFile),
    moveSource.replace(marker, 'return `It answers at ${url}. Run this in a terminal: mainworks up`;'),
  );

  const changed = [targetFile];
  const scratchTests = listTestFiles(selectionRoot);
  const scratchMap = dependencyMap(selectionRoot, scratchTests);
  const declarations = changedDeclarations(changed, selectionBase, selectionRoot);
  const exports = changedExports(changed, selectionBase, selectionRoot);

  const trial = selectAffected(changed, scratchMap, scratchTests, declarations, exports);
  assert.equal(trial.mode, 'affected', trial.reason);
  assert.ok(
    trial.files.includes(ownerAskRule),
    `item trial selected ${trial.files.length} files for ${targetFile}, and ${ownerAskRule} is missing: ${trial.files.join(', ')}`,
  );

  const releaseWithBase = selectAffected(changed, scratchMap, scratchTests, declarations);
  assert.equal(releaseWithBase.mode, 'affected', releaseWithBase.reason);
  assert.ok(releaseWithBase.files.includes(ownerAskRule), `release check (with base) must include ${ownerAskRule}`);

  const releaseNoBase = selectAffected(changed, scratchMap, scratchTests);
  assert.equal(releaseNoBase.mode, 'affected', releaseNoBase.reason);
  assert.ok(releaseNoBase.files.includes(ownerAskRule), `release check (no base) must include ${ownerAskRule}`);

  // 2. Real repository dependency map: editing a real src/ file not named in the allowlist still
  // selects tests/owner-asks-only-for-passwords-money-credentials.test.ts in an item trial.
  // GY-4462: mapping every repository test was ~95% of this file's time (14.9 s median in trials).
  // The map is built for the rule test alone, from the real repository (its real reach, listing
  // src/, which an item trial skips): a map of fewer tests only drops files from the selection, so
  // the rule can be selected here only if the full map selects it too. The selection still runs
  // over every repository test.
  const unlistedSrc = 'src/setting.ts';
  const settingSource = readFileSync(join(repositoryRoot, unlistedSrc), 'utf8');
  const { root: repoChangeRoot, head: repoChangeBase } = await gitRepo({
    label: 'owner-ask-rule-repo-selection',
    files: { [unlistedSrc]: settingSource },
  });
  writeFileSync(join(repoChangeRoot, unlistedSrc), `${settingSource}\n// gy-4335\n`);
  const repoTests = listTestFiles(repositoryRoot);
  const repoTrial = selectAffected(
    [unlistedSrc],
    dependencyMap(repositoryRoot, [ownerAskRule]),
    repoTests,
    changedDeclarations([unlistedSrc], repoChangeBase, repoChangeRoot),
    changedExports([unlistedSrc], repoChangeBase, repoChangeRoot),
  );
  assert.equal(repoTrial.mode, 'affected', repoTrial.reason);
  assert.ok(
    repoTrial.files.includes(ownerAskRule),
    `item trial on repositoryRoot for ${unlistedSrc} must include ${ownerAskRule}: ${repoTrial.files.join(', ')}`,
  );

  // 3. complete preflight (src/cli/complete.ts) runs the owner-ask rule test and refuses a head
  // adding an unlisted owner ask in src/install/move.ts, then accepts the head once removed.
  const { root: completeRoot, head: completeBase } = await gitRepo({
    label: 'owner-ask-rule-complete',
    files: {
      'package.json': '{"type":"module"}\n',
      [targetFile]: 'export function moveMessage(url: string) { return `It answers at ${url}.`; }\n',
      [ownerAskRule]: ruleFixture,
    },
  });
  git(completeRoot, 'update-ref', 'refs/remotes/origin/main', completeBase);
  git(completeRoot, 'checkout', '-qb', 'mainworks/gy-4335-fixture');

  writeFileSync(
    join(completeRoot, targetFile),
    'export function moveMessage(url: string) { return `Run this in a terminal: mainworks up (${url})`; }\n',
  );
  git(completeRoot, 'commit', '-qam', 'add unlisted owner ask');
  const badHead = git(completeRoot, 'rev-parse', 'HEAD').trim();

  await assert.rejects(
    completePreflight(completeRoot, { key: 'GY-4335' }, badHead),
    (error: Error) => {
      assert.ok(
        error.message.includes(ownerAskRule),
        `complete refusal must name ${ownerAskRule}: ${error.message}`,
      );
      return true;
    },
  );

  writeFileSync(
    join(completeRoot, targetFile),
    'export function moveMessage(url: string) { return `Open it at ${url}.`; }\n',
  );
  git(completeRoot, 'commit', '-qam', 'remove unlisted owner ask');
  const cleanHead = git(completeRoot, 'rev-parse', 'HEAD').trim();
  await completePreflight(completeRoot, { key: 'GY-4335' }, cleanHead);
});
