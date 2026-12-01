import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { launchReview } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3999: a product review whose build fails records the last 40 lines of the build's output,
// stderr included, on the item — not npm's notice lines.

const fx = useProductReviewFixture('review-build-failure-shows-lines', {
  criterionText: 'The dashboard answers',
  file: 'build.mjs',
  worktreeRoot: () => temporaryDirectory('review-build-lines-checkouts'),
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
    // 50 compile errors on stderr, then the 20 notice lines npm prints after a failed script.
    await writeFile(join(root, 'build.mjs'), `for (let n = 1; n <= 50; n++) console.error('compile-error-' + n + ': src/app.ts does not compile');
for (let n = 1; n <= 20; n++) console.error('npm notice ' + n + ': a new version of npm is available');
process.exit(1);
`);
    const broken = commit('a broken build');
    // The repository's install is current (nothing to install); the managed checkouts live outside it.
    await mkdir(join(root, 'node_modules'), { recursive: true });
    return { base, broken };
  },
});

// The launch's commands run as themselves: git, and the repository's build.
const run = async (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git' || command === 'node') return runGitOrNode(command, args, options);
  if (command === 'npm' && args[0] === 'run') return await promisify(execFile)('npm', args, { cwd: options!.cwd, encoding: 'utf8' }).then(result => result.stdout);
  throw new Error(`no ${command} ${args.join(' ')} here`);
};

test('integration:review-build-failure-shows-lines — a failed review build records its last 40 lines, stderr included, on the item', async () => {
  const work = await fx.insert('GY-9991', fx.commits.broken);
  await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: async () => '', product: true }), /npm run build failed in the review checkout/);
  const review = (await fx.stored(work.id)).productReview;
  assert.equal(review?.verdict, 'could-not-run', 'the failed build is recorded on the item');
  assert.equal(review.sha, fx.commits.broken);
  const findings: string = review.findings;
  assert.match(findings, /npm run build failed in the review checkout of [0-9a-f]{12}/);
  for (let n = 11; n <= 50; n++) assert.ok(findings.includes(`compile-error-${n}: src/app.ts does not compile`), `line ${n} of the build's stderr is recorded: ${findings}`);
  assert.ok(!findings.includes('compile-error-10:'), 'only the last 40 lines are kept');
  assert.ok(!/npm notice/.test(findings), 'npm notice lines are not what is recorded');
});
