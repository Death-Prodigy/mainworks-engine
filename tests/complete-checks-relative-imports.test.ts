import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { completeCommand } from '../src/cli/complete.js';
import type { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Principal } from '../src/model.js';
import type { Store } from '../src/store.js';
import { useTestStore } from './helpers/test-store.js';
import { git } from './helpers/git-repo.js';
import { commitFiles, preflightRepo, runComplete as runCompleteCli, stubContext, writeFiles } from './helpers/complete-preflight.js';
import { workFixture } from './helpers/work-fixture.js';

const oldNameWord = `${'graph'}${'yard'}`;

test('integration:complete-checks-relative-imports — complete refuses a head adding a missing relative import with the failing file and first failing line under 10s, and submits a clean head', async () => {
  // Seed a head that adds a missing relative import.
  const badLine = "import { helper } from './helpers/missing.js';";
  const { root, head: badHead } = await preflightRepo({
    label: 'complete-checks-relative-imports',
    baseFiles: { 'package.json': '{"type":"module"}\n' },
    branch: 'mainworks/gy-1-1',
    headFiles: {
      'tests/added.test.ts': `// changed test\n${badLine}\n`,
      'tests/proof.test.ts': "import { test } from 'node:test';\ntest('integration:complete-checks-relative-imports — works', () => {});\n",
    },
    headMessage: 'add missing relative import',
  });
  // A local untracked helper must not satisfy an import in the submitted head.
  await writeFiles(root, { 'tests/helpers/missing.ts': 'export const helper = 1;\n' });

  const work = workFixture({ id: 'id-1', key: 'GY-1', type: 'chore', criteria: [{ id: 'AC-1', text: 'Resolves relative imports', proofs: ['integration:complete-checks-relative-imports'] }] });

  {
    const { context, calls } = stubContext(root, badHead);
    const started = performance.now();
    await assert.rejects(
      completeCommand.run(context, work as never),
      (error: Error) => {
        assert.ok(error.message.includes('./helpers/missing.js'), `refusal must name failing relative import file: ${error.message}`);
        assert.ok(error.message.includes('tests/added.test.ts:2:'), `refusal must include first failing line: ${error.message}`);
        return true;
      },
    );
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 10_000, `relative import refusal took ${Math.round(elapsedMs)}ms, expected < 10000ms`);
    assert.equal(calls.length, 0, 'no submission recorded when relative imports fail');
  }

  // Clean head adds the missing helper and submits.
  const cleanHead = await commitFiles(root, {
    'tests/helpers/missing.ts': 'export const helper = 1;\n',
  }, 'commit missing helper\n\nAC-1 — met: relative import resolves');

  {
    const { context, calls } = stubContext(root, cleanHead);
    const started = performance.now();
    await completeCommand.run(context, work as never);
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 10_000, `clean relative import run took ${Math.round(elapsedMs)}ms, expected < 10000ms`);
    assert.deepEqual(calls, [{ path: 'work/id-1/submit', body: { epoch: 1, head: cleanHead } }]);
  }
});

const e2eOperator: Principal = { id: 'operator', role: 'admin' };
const e2eWorker: Principal = { id: 'worker-1', role: 'worker' };
const e2eAdminToken = `e2e-admin-${'a'.repeat(32)}`;
const e2eWorkerToken = `e2e-worker-${'w'.repeat(32)}`;
let e2eStore: Store, e2eEngine: Engine, e2eUrl = '';
useTestStore('complete-checks-relative-imports-e2e', { repository: 'owner/mainworks-e2e', credentials: [{ ...e2eOperator, token: e2eAdminToken }, { ...e2eWorker, token: e2eWorkerToken }] }, ctx => { e2eStore = ctx.store; e2eEngine = ctx.engine; e2eUrl = ctx.url; });

test('e2e:complete-checks-relative-imports — on a running test install a worker completing a head with a missing relative import is refused at complete, before any trial', async () => {
  const { root } = await preflightRepo({ label: 'complete-checks-relative-imports-e2e', baseFiles: { 'package.json': '{"type":"module"}\n' } });
  const operator = e2eOperator, worker = e2eWorker, workerToken = e2eWorkerToken, store = e2eStore, engine = e2eEngine, url = e2eUrl;
  engine.gitRunner = gitRunnerFor(root);
  engine.baseBranch = 'main';

  {
    let item = await engine.execute(operator, 'create', null, {
      type: 'chore',
      title: 'Relative import check at complete',
      criteria: [{ id: 'AC-1', text: 'Passes', proofs: ['unit:imports-e2e', 'e2e:fixture'] }],
    }, randomUUID());
    item = await engine.execute(operator, 'ready', item.id, {}, randomUUID());
    item = await engine.execute(worker, 'claim', item.id, {}, randomUUID());

    const branch = `${oldNameWord}/${item.key.toLowerCase()}-1`;
    git(root, 'checkout', '--quiet', '-b', branch);
    const badHead = await commitFiles(root, {
      'src/added.ts': "// source file\nexport { helper } from './helpers/missing.js';\n",
      'tests/proof.test.ts': "import { test } from 'node:test';\ntest('unit:imports-e2e — works', () => {});\n",
    }, 'introduce missing import');
    await engine.execute(worker, 'workspace', item.id, { epoch: item.epoch, host: 'test-host', path: root, branch }, randomUUID());

    const runComplete = (head: string) => runCompleteCli({ url, token: workerToken, root, key: item.key, epoch: item.epoch, head, timeout: 10_000 });

    const refused = await runComplete(badHead);
    assert.equal(refused.ok, false, 'complete must refuse a head with a missing relative import');
    const combined = `${refused.stdout}\n${refused.stderr}`;
    assert.ok(combined.includes('./helpers/missing.js'), `refusal names failing file: ${combined}`);
    assert.ok(combined.includes('src/added.ts:2:'), `refusal names first failing line: ${combined}`);

    const afterRefusal = (await store.workDocument(item.id))!;
    assert.equal(afterRefusal.stage, 'build', 'item remains in build after refusal');
    assert.equal(afterRefusal.submission, null, 'no submission recorded');
    const { rows: trialRows } = await store.pool.query(
      "SELECT COUNT(*)::int AS count FROM events WHERE work_id = $1 AND kind = 'merge.trial'",
      [item.id],
    );
    assert.equal(trialRows[0]!.count, 0, 'refused before any merge trial');

    // Fix the missing relative import and confirm complete now submits.
    const cleanHead = await commitFiles(root, { 'src/helpers/missing.ts': 'export const helper = 1;\n' }, 'commit missing helper\n\nAC-1 — met: relative import resolves');

    const accepted = await runComplete(cleanHead);
    assert.equal(accepted.ok, true, `complete should accept clean head: ${accepted.ok ? '' : accepted.stderr}`);
    const afterAccept = (await store.workDocument(item.id))!;
    assert.notEqual(afterAccept.stage, 'build', 'clean head leaves build stage');
    assert.equal(afterAccept.submission?.epoch, item.epoch, 'clean head submission recorded for epoch');
  } });
