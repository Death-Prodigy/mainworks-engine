import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { completeCommand } from '../src/cli/complete.js';
import type { CliContext } from '../src/cli/context.js';
import { git, gitRepo } from './helpers/git-repo.js';

async function writeFiles(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

function stubContext(root: string, head: string) {
  const calls: { path: string; body: unknown }[] = [];
  const context = {
    args: ['1', '--head', head],
    repositoryRoot: () => root,
    print: () => {},
    api: async (path: string, body: unknown) => {
      if (path !== 'status') calls.push({ path, body });
      return { submitted: true };
    },
  } as unknown as CliContext;
  return { context, calls };
}

test('integration:complete-resolves-dotted-imports — complete accepts ../modules/user/user.route when user.route.ts exists and refuses an unresolved import', async () => {
  const { root, head: baseSha } = await gitRepo({
    label: 'complete-resolves-dotted-imports',
    files: { 'package.json': '{"type":"module"}\n' },
  });
  git(root, 'update-ref', 'refs/remotes/origin/main', baseSha);
  git(root, 'checkout', '--quiet', '-b', 'mainworks/gy-1-1');

  const work = {
    id: 'id-1',
    key: 'GY-1',
    type: 'bug',
    criteria: [{ id: 'AC-1', text: 'Resolves dotted extensionless imports', proofs: ['integration:complete-resolves-dotted-imports'] }],
  };

  // Head 1: changed file imports ../modules/user/user.route when user.route.ts exists -> accepted.
  await writeFiles(root, {
    'src/modules/user/user.route.ts': 'export const userRoute = {};\n',
    'src/routes/index.ts': "import { userRoute } from '../modules/user/user.route';\nexport { userRoute };\n",
    'tests/proof.test.ts': "import { test } from 'node:test';\ntest('integration:complete-resolves-dotted-imports — works', () => {});\n",
  });
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'add dotted extensionless import\n\nAC-1 — met: dotted import resolves');
  const validHead = git(root, 'rev-parse', 'HEAD');

  {
    const { context, calls } = stubContext(root, validHead);
    await completeCommand.run(context, work as never);
    assert.deepEqual(calls, [{ path: 'work/id-1/submit', body: { epoch: 1, head: validHead } }]);
  }

  // Head 2: changed file adds an unresolved dotted import -> refused before submission.
  await writeFiles(root, {
    'src/routes/index.ts': [
      "import { userRoute } from '../modules/user/user.route';",
      "import { missingRoute } from '../modules/user/missing.route';",
      'export { userRoute, missingRoute };',
      '',
    ].join('\n'),
  });
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'add missing dotted import');
  const invalidHead = git(root, 'rev-parse', 'HEAD');

  {
    const { context, calls } = stubContext(root, invalidHead);
    await assert.rejects(
      completeCommand.run(context, work as never),
      (error: Error) => {
        assert.ok(error.message.includes('../modules/user/missing.route'), `refusal must name missing import: ${error.message}`);
        assert.ok(error.message.includes('src/routes/index.ts:2:'), `refusal must name file and line: ${error.message}`);
        return true;
      },
    );
    assert.equal(calls.length, 0, 'no submission recorded when relative import is unresolved');
  }
});
