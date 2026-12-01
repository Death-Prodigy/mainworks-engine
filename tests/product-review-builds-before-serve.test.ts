import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { launchReview } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3581: a head whose dashboard is built by the repository's build step (dist/ is untracked) runs
// that build in its review checkout before the serve command, so GET / answers 200, never 500.

let servePort: number;
const fx = useProductReviewFixture('product-review-builds-before-serve', {
  criterionText: 'The dashboard answers',
  file: 'build.mjs',
  worktreeRoot: () => temporaryDirectory('product-review-build-checkouts'),
  async setup({ root, commit }) {
    servePort = await freePort();
    // The build's output is untracked, as the repository's dist/ is.
    await writeFile(join(root, '.gitignore'), 'node_modules/\ndist/\n');
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', scripts: { build: 'node build.mjs' } }));
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'project', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'project', version: '1.0.0' } } }));
    // The served app answers its dashboard from dist/, and 500 when dist/ was never built.
    await writeFile(join(root, 'serve-it.mjs'), `import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
createServer((request, response) => {
  if (request.url?.startsWith('/healthz')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ok: true })); return; }
  try { const page = readFileSync('dist/index.html', 'utf8'); response.writeHead(200, { 'content-type': 'text/html' }); response.end(page); }
  catch { response.writeHead(500); response.end('dist/index.html is missing'); }
}).listen(${servePort}, '127.0.0.1');
`);
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: `http://127.0.0.1:${servePort}/healthz`, readySeconds: 30 } } }, null, 2));
    await writeFile(join(root, 'build.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.html', '<h1>dashboard-marker: built</h1>');
`);
    const base = commit('base');
    await writeFile(join(root, 'build.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.html', '<h1>dashboard-marker: built by the head</h1>');
`);
    const built = commit('a UI change');
    await writeFile(join(root, 'build.mjs'), `console.error('build-marker: the dashboard does not compile'); process.exit(1);\n`);
    const broken = commit('a broken build');
    // The repository's install is current (nothing to install); the managed checkouts live outside it.
    await mkdir(join(root, 'node_modules'), { recursive: true });
    return { base, built, broken };
  },
});

// The launch's commands run as themselves: git, and the repository's build.
const run = async (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git' || command === 'node') return runGitOrNode(command, args, options);
  if (command === 'npm' && args[0] === 'run') return await promisify(execFile)('npm', args, { cwd: options!.cwd, encoding: 'utf8' }).then(result => result.stdout);
  throw new Error(`no ${command} ${args.join(' ')} here`);
};

test('integration:product-review-builds-before-serve — a head whose dashboard the build step makes is built before it is served, and GET / answers 200', async () => {
  const work = await fx.insert('GY-9590', fx.commits.built);
  let status = 0, page = '', sessions = 0;
  const exec: HeadlessExec = async () => {
    sessions += 1;
    ({ status, page } = await fetch(`http://127.0.0.1:${servePort}/`).then(async response => ({ status: response.status, page: await response.text() }), () => ({ status: 0, page: '' })));
    return `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.built} against base ${fx.base}.", "findings": []}`;
  };
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, product: true });
  await fx.settled(launched.review);
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/healthz`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
  assert.equal(sessions, 1, 'the reviewer session started');
  assert.equal(status, 200, `GET / answered ${status}: ${page}`);
  assert.match(page, /dashboard-marker: built by the head/, 'the served dashboard is the head\'s own build');
});

test('a failing build ends the launch naming its output tail', async () => {
  const work = await fx.insert('GY-9591', fx.commits.broken);
  await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: async () => '', product: true }),
    /npm run build failed in the review checkout of [0-9a-f]{12}: [^]*build-marker: the dashboard does not compile/);
});
