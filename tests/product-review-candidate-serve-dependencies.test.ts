import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { Store } from '../src/store.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { Principal, Work } from '../src/model.js';
import { launchReview, readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { freePort } from '../src/serve-app.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { listen } from './helpers/http-server.js';
import { until } from './helpers/until.js';

// GY-3575: a product review serves the exact candidate with its declared e2e.serve command from a
// checkout outside the repository. That checkout must resolve the repository's declared
// dependencies — the compatible shared install — or the serve command fails before the reviewer starts.

const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const now = () => new Date().toISOString();
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
let servePort: number;
let store: Store, close: (() => Promise<void>) | undefined, url: string;
let root: string, credentials: string, base: string, head: string;

before(async () => {
  servePort = await freePort();
  store = await withDatabase('product-review-candidate-serve-dependencies'); await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  ({ url, close } = await listen(server(engine, [{ ...coordinator, token: coordinatorToken }])));
  root = await temporaryDirectory('product-review-serve-deps-root'); credentials = await temporaryDirectory('product-review-serve-deps-credentials');
  const browserBin = await temporaryDirectory('product-review-serve-deps-browser');
  await writeFile(join(browserBin, 'agent-browser'), '#!/bin/sh\necho browser\n', { mode: 0o755 });
  const { git } = await gitRepo({ root });
  const commit = (message: string) => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  // The repository declares one dependency; its install lives at the repository root, untracked.
  await writeFile(join(root, '.gitignore'), 'node_modules/\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', dependencies: { greeting: '1.0.0' } }));
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'project', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: { '': { name: 'project', version: '1.0.0', dependencies: { greeting: '1.0.0' } }, 'node_modules/greeting': { version: '1.0.0' } } }));
  base = commit('base');
  git('update-ref', 'refs/remotes/origin/main', base);
  await mkdir(join(root, 'node_modules', 'greeting'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'greeting', 'package.json'), JSON.stringify({ name: 'greeting', version: '1.0.0', type: 'module', exports: './index.js' }));
  await writeFile(join(root, 'node_modules', 'greeting', 'index.js'), 'export const greeting = "hello from the dependency";\n');
  // The candidate: its serve command imports the declared dependency and answers its own marker.
  await writeFile(join(root, 'serve-it.mjs'), `import { createServer } from 'node:http';
import { greeting } from 'greeting';
createServer((request, response) => {
  if (request.url?.startsWith('/healthz')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ok: true })); return; }
  response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>candidate-marker: ' + greeting + '</h1>');
}).listen(${servePort}, '127.0.0.1');
`);
  await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: `http://127.0.0.1:${servePort}/healthz`, readySeconds: 30 } } }, null, 2));
  head = commit('candidate');
  git('checkout', '-q', base);
  await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
  // The managed checkouts live outside the repository, so no upward lookup reaches its install.
  await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'w',
    run: { worktreeRoot: await temporaryDirectory('product-review-serve-deps-checkouts'), reviewerProfile: 'product-claude' } });
  const config = await loadMasterConfig(root);
  await new AgentRegistry(store).mutate(coordinator, 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'opus', id: 'opus' }],
    accounts: [{ name: 'product-claude-account', runtime: 'claude', model: 'opus', credential: { host: config.hostId, home: null } }],
    roles: [{ name: 'reviewer', accounts: ['product-claude-account'], concurrency: 8, policy: {} }], reason: 'fixture' }, randomUUID());
  await saveReviewerProfile(root, { name: 'product-claude', agentName: 'product-claude-1', kind: 'claude', agentArgs: [], accounts: ['product-claude-account'] });
  process.env.PATH = `${browserBin}:${process.env.PATH ?? ''}`;
});
after(async () => {
  await close?.();
  if (store) await store.close();
});

function productItem(key: string): Work {
  const candidate = { sha: head, baseSha: base, pr: 7, branch: 'graphyard/gy-7-1', author: 'graphyard-claude-1' };
  return workFixture({ id: randomUUID(), key, title: `Item ${key}`, priority: 1, stage: 'review', revision: 3, epoch: 1,
    criteria: [{ id: 'AC-1', text: 'The feature works for the person using it', proofs: ['integration:product-review-candidate-serve-dependencies'] }], createdAt: now(), updatedAt: now(), stageEnteredAt: now(),
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }], candidate, submission: { epoch: 1, pr: 7 },
    gates: [], implementers: ['graphyard-claude-1'], pipeline: { attempts: [], submittedAt: null, resubmittedAt: null, reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } },
    observation: { source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['serve-it.mjs'], scopeFiles: [{ path: 'serve-it.mjs', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true } as never });
}
const run = (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git' || command === 'node') return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd });
  throw new Error(`no ${command} here`);
};

test('integration:product-review-candidate-serve-dependencies — the candidate checkout resolves the declared dependencies, its serve command answers from the candidate, and the review runs', async () => {
  const work = productItem('GY-9575');
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  let page = '';
  const runs: string[][] = [];
  const exec: HeadlessExec = async (_command, args) => {
    runs.push(args);
    page = await fetch(`http://127.0.0.1:${servePort}/`).then(response => response.text(), () => '');
    return `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${head} against base ${base}.", "findings": []}`;
  };
  const launched = await launchReview(root, work, 'product-claude', [], now(), { run, headless: exec, product: true });
  await until(async () => (await readReviewLedger(root)).reviews.some(record => record.id === launched.review && !liveRun(record.agentName) && !!record.verdict), 'the review run to end', 10_000, 25);
  assert.equal(runs.length, 1, 'the reviewer session started');
  assert.match(runs[0]!.at(-1)!, /e2e\.serve command running this exact head/);
  assert.match(page, /candidate-marker: hello from the dependency/, 'the served candidate resolved its declared dependency');
  const record = (await readReviewLedger(root)).reviews.find(entry => entry.id === launched.review)!;
  assert.equal(record.verdict?.state, 'APPROVED');
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/healthz`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
});
