import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeCommand } from '../src/cli/complete.js';
import { commitFiles, preflightRepo, stubContext } from './helpers/complete-preflight.js';
import { workFixture } from './helpers/work-fixture.js';

test('integration:complete-resolves-dotted-imports — complete accepts ../modules/user/user.route when user.route.ts exists and refuses an unresolved import', async () => {
  const { root, head: validHead } = await preflightRepo({
    label: 'complete-resolves-dotted-imports',
    baseFiles: { 'package.json': '{"type":"module"}\n' },
    branch: 'mainworks/gy-1-1',
    // Head 1: changed file imports ../modules/user/user.route when user.route.ts exists -> accepted.
    headFiles: {
      'src/modules/user/user.route.ts': 'export const userRoute = {};\n',
      'src/routes/index.ts': "import { userRoute } from '../modules/user/user.route';\nexport { userRoute };\n",
      'tests/proof.test.ts': "import { test } from 'node:test';\ntest('integration:complete-resolves-dotted-imports — works', () => {});\n",
    },
    headMessage: 'add dotted extensionless import\n\nAC-1 — met: dotted import resolves',
  });

  const work = workFixture({ id: 'id-1', key: 'GY-1', type: 'bug', criteria: [{ id: 'AC-1', text: 'Resolves dotted extensionless imports', proofs: ['integration:complete-resolves-dotted-imports'] }] });

  {
    const { context, calls } = stubContext(root, validHead);
    await completeCommand.run(context, work as never);
    assert.deepEqual(calls, [{ path: 'work/id-1/submit', body: { epoch: 1, head: validHead } }]);
  }

  // Head 2: changed file adds an unresolved dotted import -> refused before submission.
  const invalidHead = await commitFiles(root, {
    'src/routes/index.ts': [
      "import { userRoute } from '../modules/user/user.route';",
      "import { missingRoute } from '../modules/user/missing.route';",
      'export { userRoute, missingRoute };',
      '',
    ].join('\n'),
  }, 'add missing dotted import');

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
