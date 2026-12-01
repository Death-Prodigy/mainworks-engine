import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { launchReview } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import { runChild } from '../src/child-runner.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-4012: a product review build killed without printing anything — by a signal or by the review
// timeout — still says why on the item: the signal or exit code, whether the timeout fired, its
// elapsed seconds, and 'no output'.

const fx = useProductReviewFixture('review-build-killed-says-why', {
  criterionText: 'The dashboard answers',
  file: 'build.mjs',
  worktreeRoot: () => temporaryDirectory('review-build-killed-checkouts'),
  async setup({ root, commit }) {
    const servePort = await freePort();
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
    // A build the machine kills before it prints a line.
    await writeFile(join(root, 'build.mjs'), `process.kill(process.pid, 'SIGKILL');\n`);
    const killed = commit('a build killed by SIGKILL');
    // A build that hangs silently until the review timeout kills it.
    await writeFile(join(root, 'build.mjs'), `setInterval(() => {}, 1000);\n`);
    const hung = commit('a build that never finishes');
    // The repository's install is current (nothing to install); the managed checkouts live outside it.
    await mkdir(join(root, 'node_modules'), { recursive: true });
    return { base, killed, hung };
  },
});

// The launch's commands run as themselves: git, and the repository's build run directly (so the
// signal reaches the stand-in build, not npm) under a 2-second stand-in for the review timeout.
const run = async (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
  if (command === 'git' || command === 'node') return runGitOrNode(command, args, options);
  if (command === 'npm' && args[0] === 'run') return await runChild('node', ['build.mjs'], { cwd: options!.cwd, env: options?.env, timeoutMs: 2_000 });
  throw new Error(`no ${command} ${args.join(' ')} here`);
};

async function failedReview(key: string, head: string): Promise<string> {
  const work = await fx.insert(key, head);
  await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: async () => '', product: true }), /npm run build failed in the review checkout/);
  const review = (await fx.stored(work.id)).productReview;
  assert.equal(review?.verdict, 'could-not-run', 'the failed build is recorded on the item');
  assert.equal(review.sha, head);
  return review.findings;
}

test('integration:review-build-killed-says-why — a build killed by SIGKILL without output records the signal, no timeout, elapsed seconds and no output', async () => {
  const findings = await failedReview('GY-9981', fx.commits.killed);
  assert.match(findings, /npm run build failed in the review checkout of [0-9a-f]{12}/);
  assert.match(findings, /killed by SIGKILL/, findings);
  assert.match(findings, /review timeout fired: no/, findings);
  assert.match(findings, /elapsed \d+ s/, findings);
  assert.match(findings, /no output/, findings);
});

test('integration:review-build-killed-says-why — a build the review timeout kills records the signal, that the timeout fired, elapsed seconds and no output', async () => {
  const findings = await failedReview('GY-9982', fx.commits.hung);
  assert.match(findings, /killed by SIGTERM/, findings);
  assert.match(findings, /review timeout fired: yes/, findings);
  const elapsed = Number(/elapsed (\d+) s/.exec(findings)?.[1]);
  assert.ok(elapsed >= 2, `elapsed seconds cover the 2-second timeout: ${findings}`);
  assert.match(findings, /no output/, findings);
});
