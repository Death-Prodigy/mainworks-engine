import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import type { Store } from '../src/store.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { git } from './helpers/git-repo.js';
import { preflightRepo, runComplete as runCompleteCli, writeFiles } from './helpers/complete-preflight.js';
import { listen } from './helpers/http-server.js';
import { useTestStore } from './helpers/test-store.js';
import { workFixture } from './helpers/work-fixture.js';

const baseBranch = `${'graphyard-'}main`;
const operator: Principal = { id: 'admin-1', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-1', role: 'worker' };
const adminToken = `base-branch-admin-${'a'.repeat(32)}`;
const workerToken = `base-branch-worker-${'w'.repeat(32)}`;

let store: Store, engine: Engine, url = '';
useTestStore('complete-preflight-uses-base-branch', {
  repository: 'owner/huck-fixture',
  credentials: [{ ...operator, token: adminToken }, { ...worker, token: workerToken }],
}, ctx => { store = ctx.store; engine = ctx.engine; url = ctx.url; });

function commitAs(root: string, authorName: string, authorEmail: string, message: string) {
  execFileSync('git', ['-C', root, 'commit', '--quiet', '--allow-empty', '-m', message], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    },
  });
  return git(root, 'rev-parse', 'HEAD');
}

const runComplete = (serverUrl: string, token: string, root: string, key: string, epoch: number, head: string) =>
  runCompleteCli({ url: serverUrl, token, root, key, epoch, head, timeout: 15_000 });

test('integration:complete-preflight-uses-base-branch — complete runs merge-tree, author, assertion and criteria checks against refs/remotes/origin/<base branch> and falls back to origin/main only when no base branch is recorded', async () => {
  const { root } = await preflightRepo({
    label: 'complete-base-branch',
    baseFiles: {
      '.gitignore': '.graphyard/\n.mainworks/\n',
      'src/app.ts': 'export const value = 0;\n',
      'tests/existing.test.ts': "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
    },
    baseMessage: 'initial main',
  });

  // Advance the install's base branch ahead of stale origin/main with a commit that changes test
  // assertions, carries a foreign author, and includes an old AC-1 ruling.
  git(root, 'checkout', '--quiet', '-b', baseBranch);
  await writeFiles(root, {
    'tests/existing.test.ts': "import assert from 'node:assert/strict';\nassert.equal(2, 2);\n",
  });
  git(root, 'add', '-A');
  const baseBranchTip = commitAs(root, 'Foreign Contributor', 'foreign@example.com', 'merged item on base branch\n\nAC-1 — met: old merged item');
  git(root, 'update-ref', `refs/remotes/origin/${baseBranch}`, baseBranchTip);

  // Configure the control plane with the non-main base branch and a recorded install owner.
  engine.gitRunner = gitRunnerFor(root);
  engine.baseBranch = baseBranch;
  const ownerResponse = await fetch(`${url}/api/owner`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Owner', email: 'owner@example.com' }),
  });
  assert.equal(ownerResponse.status, 200, 'recording install owner succeeds');

  const claimWork = async (title: string) => {
    let item = await engine.execute(operator, 'create', null, {
      type: 'chore',
      title,
      criteria: [{ id: 'AC-1', text: 'Uses install base branch', proofs: ['unit:base-branch-proof', 'e2e:fixture'] }],
    }, randomUUID());
    item = await engine.execute(operator, 'ready', item.id, {}, randomUUID());
    return await engine.execute(worker, 'claim', item.id, {}, randomUUID());
  };

  // 1. AC-2: head on baseBranch changes no assertion and is authored by the owner -> accepted,
  // even though baseBranch is ahead of stale origin/main by a foreign-authored assertion change.
  {
    const item = await claimWork('Accept clean head on non-main base branch');
    const branch = `graphyard/${item.key.toLowerCase()}-1`;
    git(root, 'checkout', '--quiet', '-b', branch, baseBranchTip);
    await writeFiles(root, {
      'src/app.ts': 'export const value = 1;\n',
      'tests/proof.test.ts': "import { test } from 'node:test';\ntest('unit:base-branch-proof — works', () => {});\n",
    });
    git(root, 'add', '-A');
    const head = commitAs(root, 'Owner (Mainworks)', 'owner@example.com', 'clean worker change\n\nAC-1 — met: added proof without touching existing assertions');
    await engine.execute(worker, 'workspace', item.id, { epoch: item.epoch, host: `test-host-${item.key}`, path: root, branch }, randomUUID());

    const result = await runComplete(url, workerToken, root, item.key, item.epoch, head);
    assert.equal(result.ok, true, `complete must accept clean head on ${baseBranch}: ${result.stderr}`);
    const saved = (await store.workDocument(item.id))!;
    assert.equal(saved.submission?.epoch, item.epoch);
    assert.equal(saved.candidate?.sha, head);
    assert.equal(saved.lease, null);
  }

  // 2. Criteria rulings & commit authors are checked against refs/remotes/origin/<baseBranch>,
  // not stale origin/main (which would falsely pick up the old AC-1 ruling on baseBranchTip).
  {
    const item = await claimWork('Enforce criteria rulings and authors against base branch');
    const branch = `graphyard/${item.key.toLowerCase()}-1`;
    git(root, 'checkout', '--quiet', '-b', branch, baseBranchTip);
    await writeFiles(root, {
      'tests/proof.test.ts': "import { test } from 'node:test';\ntest('unit:base-branch-proof — works', () => {});\n",
    });
    git(root, 'add', '-A');
    const unruledHead = commitAs(root, 'Owner (Mainworks)', 'owner@example.com', 'missing criterion ruling');
    await engine.execute(worker, 'workspace', item.id, { epoch: item.epoch, host: `test-host-${item.key}`, path: root, branch }, randomUUID());

    const unruled = await runComplete(url, workerToken, root, item.key, item.epoch, unruledHead);
    assert.equal(unruled.ok, false, 'complete must refuse missing AC-1 ruling even when baseBranchTip had one');
    assert.match(`${unruled.stdout}\n${unruled.stderr}`, /AC-1/, 'refusal names missing AC-1 ruling');

    const foreignHead = commitAs(root, 'Stranger', 'stranger@example.com', 'foreign commit\n\nAC-1 — met: ruled by stranger');
    const foreign = await runComplete(url, workerToken, root, item.key, item.epoch, foreignHead);
    assert.equal(foreign.ok, false, 'complete must refuse foreign author added over base branch');
    assert.match(`${foreign.stdout}\n${foreign.stderr}`, new RegExp(`origin/${baseBranch}`), 'author refusal names origin/<baseBranch>');
  }

  // 3. Merge-tree conflict is checked against refs/remotes/origin/<baseBranch>, even when origin/main has no conflict.
  {
    const item = await claimWork('Enforce merge-tree conflict against base branch');
    const branch = `graphyard/${item.key.toLowerCase()}-1`;
    git(root, 'checkout', '--quiet', '-b', branch, baseBranchTip);
    await writeFiles(root, {
      'src/conflict.ts': 'export const side = "worker";\n',
      'tests/proof.test.ts': "import { test } from 'node:test';\ntest('unit:base-branch-proof — works', () => {});\n",
    });
    git(root, 'add', '-A');
    const head = commitAs(root, 'Owner (Mainworks)', 'owner@example.com', 'worker conflict change\n\nAC-1 — met: added proof');
    await engine.execute(worker, 'workspace', item.id, { epoch: item.epoch, host: `test-host-${item.key}`, path: root, branch }, randomUUID());

    // Advance origin/<baseBranch> with a conflicting file that origin/main does not have.
    git(root, 'checkout', '--quiet', baseBranch);
    await writeFiles(root, { 'src/conflict.ts': 'export const side = "base";\n' });
    git(root, 'add', '-A');
    const movedBase = commitAs(root, 'Owner (Mainworks)', 'owner@example.com', 'advance base branch with conflict');
    git(root, 'update-ref', `refs/remotes/origin/${baseBranch}`, movedBase);
    git(root, 'checkout', '--quiet', branch);

    const conflict = await runComplete(url, workerToken, root, item.key, item.epoch, head);
    assert.equal(conflict.ok, false, 'complete must refuse merge conflict against origin/<baseBranch>');
    assert.match(`${conflict.stdout}\n${conflict.stderr}`, /src\/conflict\.ts/, 'conflict refusal names src/conflict.ts');
    assert.match(`${conflict.stdout}\n${conflict.stderr}`, /\bsync\b/i, 'conflict refusal tells the worker to run sync');
  }

  // 4. Fallback to origin/main only when no base branch is recorded by the control plane.
  {
    const { root: fallbackRoot } = await preflightRepo({
      label: 'complete-base-branch-fallback',
      baseFiles: {
        '.gitignore': '.graphyard/\n.mainworks/\n',
        'tests/existing.test.ts': "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
      },
      branch: 'graphyard/gy-4-1',
    });
    await writeFiles(fallbackRoot, {
      'tests/existing.test.ts': "import assert from 'node:assert/strict';\nassert.equal(9, 9);\n",
    });
    git(fallbackRoot, 'add', '-A');
    const unruledHead = commitAs(fallbackRoot, 'Owner (Mainworks)', 'owner@example.com', 'change assertion without ruling\n\nAC-1 — met: changed');

    const item: any = workFixture({ id: 'id-4', key: 'GY-4', type: 'bug', stage: 'build', lease: { epoch: 1, owner: 'worker-1', expiresAt: '' }, criteria: [{ id: 'AC-1', text: 'Fallback works', proofs: [] }] });
    const stub = await listen(async (req, res) => {
      const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/healthz') return send(200, {});
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const parsed = raw ? JSON.parse(raw) : undefined;
      if (req.method === 'GET' && req.url === '/api/status') return send(200, {});
      if (req.method === 'GET' && req.url === '/api/work/GY-4') return send(200, item);
      if (req.method === 'POST' && req.url === '/api/work/id-4/submit') {
        item.submission = { epoch: parsed.epoch, head: parsed.head };
        return send(200, item);
      }
      return send(404, {});
    });
    try {
      const refused = await runComplete(stub.url, workerToken, fallbackRoot, 'GY-4', 1, unruledHead);
      assert.equal(refused.ok, false, 'with no baseBranch recorded, complete falls back to origin/main and refuses unruled assertion change');
      assert.match(`${refused.stdout}\n${refused.stderr}`, /assertion line/, 'refusal reports changed assertion against origin/main');

      const ruledHead = commitAs(fallbackRoot, 'Owner (Mainworks)', 'owner@example.com', 'tests/existing.test.ts:2 — kept meaning: intentional test update');
      const accepted = await runComplete(stub.url, workerToken, fallbackRoot, 'GY-4', 1, ruledHead);
      assert.equal(accepted.ok, true, `complete accepts once ruled against origin/main: ${accepted.stderr}`);
      assert.equal(item.submission?.head, ruledHead);
    } finally { await stub.close(); }
  }
});
