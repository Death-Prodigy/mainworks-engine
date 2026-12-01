import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { launchReview, readReviewLedger } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3575: a product review serves the exact candidate with its declared e2e.serve command from a
// checkout outside the repository. That checkout must resolve the repository's declared
// dependencies — the compatible shared install — or the serve command fails before the reviewer starts.

let servePort: number;
const fx = useProductReviewFixture('product-review-candidate-serve-dependencies', {
  fileStatus: 'added',
  // The managed checkouts live outside the repository, so no upward lookup reaches its install.
  worktreeRoot: () => temporaryDirectory('product-review-serve-deps-checkouts'),
  async setup({ root, commit }) {
    servePort = await freePort();
    // The repository declares one dependency; its install lives at the repository root, untracked.
    await writeFile(join(root, '.gitignore'), 'node_modules/\n');
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', dependencies: { greeting: '1.0.0' } }));
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'project', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: { '': { name: 'project', version: '1.0.0', dependencies: { greeting: '1.0.0' } }, 'node_modules/greeting': { version: '1.0.0' } } }));
    const base = commit('base');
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
    const head = commit('candidate');
    return { base, head };
  },
});

test('integration:product-review-candidate-serve-dependencies — the candidate checkout resolves the declared dependencies, its serve command answers from the candidate, and the review runs', async () => {
  const work = await fx.insert('GY-9575', fx.commits.head);
  let page = '';
  const runs: string[][] = [];
  const exec: HeadlessExec = async (_command, args) => {
    runs.push(args);
    page = await fetch(`http://127.0.0.1:${servePort}/`).then(response => response.text(), () => '');
    return `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.head} against base ${fx.base}.", "findings": []}`;
  };
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: exec, product: true });
  await fx.settled(launched.review);
  assert.equal(runs.length, 1, 'the reviewer session started');
  assert.match(runs[0]!.at(-1)!, /e2e\.serve command running this exact head/);
  assert.match(page, /candidate-marker: hello from the dependency/, 'the served candidate resolved its declared dependency');
  const record = (await readReviewLedger(fx.root)).reviews.find(entry => entry.id === launched.review)!;
  assert.equal(record.verdict?.state, 'APPROVED');
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/healthz`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
});
