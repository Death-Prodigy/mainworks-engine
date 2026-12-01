import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { launchReview } from '../src/reviewer.js';
import { npmCiEnvironment } from '../src/cli/test-isolation.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3579: a head whose package-lock.json differs from the repository checkout's cannot share that
// install, so the review installs the head's own dependencies in its checkout before serving it.

const servePort = 4396;
const fx = useProductReviewFixture('product-review-installs-differing-lock', {
  // The repository declares one dependency; its install lives at the repository root, untracked.
  files: {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'project', version: '1.0.0', dependencies: { greeting: '1.0.0' } }),
    'package-lock.json': JSON.stringify({ name: 'project', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: { '': { name: 'project', version: '1.0.0', dependencies: { greeting: '1.0.0' } }, 'node_modules/greeting': { version: '1.0.0' } } }),
  },
  fileStatus: 'added',
  // The managed checkouts live outside the repository, so no upward lookup reaches its install.
  worktreeRoot: () => temporaryDirectory('product-review-differing-lock-checkouts'),
  async setup({ root, commit }) {
    await mkdir(join(root, 'node_modules', 'greeting'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'greeting', 'package.json'), JSON.stringify({ name: 'greeting', version: '1.0.0', type: 'module', exports: './index.js' }));
    await writeFile(join(root, 'node_modules', 'greeting', 'index.js'), 'export const greeting = "hello from the dependency";\n');
    // Three candidates, each served by a command that imports one dependency.
    const serveIt = (name: string) => `import { createServer } from 'node:http';
import { ${name} } from '${name}';
createServer((request, response) => {
  if (request.url?.startsWith('/healthz')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ok: true })); return; }
  response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>candidate-marker: ' + ${name} + '</h1>');
}).listen(${servePort}, '127.0.0.1');
`;
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: `http://127.0.0.1:${servePort}/healthz`, readySeconds: 30 } } }, null, 2));
    // The lockfile the repository's install answers for: shared, never installed.
    await writeFile(join(root, 'serve-it.mjs'), serveIt('greeting'));
    const matching = commit('matching lockfile');
    // A changed lockfile: the dependency lives in the head and only `npm ci` links it.
    await mkdir(join(root, 'vendor', 'farewell'), { recursive: true });
    await writeFile(join(root, 'vendor', 'farewell', 'package.json'), JSON.stringify({ name: 'farewell', version: '1.0.0', type: 'module', exports: './index.js' }));
    await writeFile(join(root, 'vendor', 'farewell', 'index.js'), 'export const farewell = "goodbye from the installed dependency";\n');
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', dependencies: { farewell: 'file:vendor/farewell' } }));
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'project', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: { '': { name: 'project', version: '1.0.0', dependencies: { farewell: 'file:vendor/farewell' } }, 'node_modules/farewell': { resolved: 'vendor/farewell', link: true }, 'vendor/farewell': { version: '1.0.0' } } }));
    await writeFile(join(root, 'serve-it.mjs'), serveIt('farewell'));
    const differing = commit('differing lockfile');
    // A lockfile its own package.json has outgrown: the install refuses it.
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', dependencies: { farewell: 'file:vendor/farewell', absent: 'file:vendor/absent' } }));
    const broken = commit('broken lockfile');
    return { matching, differing, broken };
  },
});

// The install is the launch's real `npm ci`, run here without its bubblewrap containment (a test host may refuse namespaces).
const installs: string[] = [];
const run = async (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git' || command === 'node') return runGitOrNode(command, args, options);
  const npm = args.indexOf('npm');
  if (npm < 0 || args[npm + 1] !== 'ci') throw new Error(`no ${command} here`);
  installs.push(options!.cwd!);
  return await promisify(execFile)('npm', args.slice(npm + 1), { cwd: options!.cwd, env: npmCiEnvironment(), encoding: 'utf8' }).then(result => result.stdout);
};
/** One product review of `head`: the page its served command answered the reviewer session with, and how many installs ran. */
async function review(key: string, head: string) {
  const work = await fx.insert(key, head);
  let page = '', sessions = 0;
  const before = installs.length;
  const exec: HeadlessExec = async () => {
    sessions += 1;
    page = await fetch(`http://127.0.0.1:${servePort}/`).then(response => response.text(), () => '');
    return `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${head} against base ${fx.base}.", "findings": []}`;
  };
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, product: true });
  await fx.settled(launched.review);
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/healthz`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
  return { page, sessions, installed: installs.length - before };
}

test('integration:product-review-installs-differing-lock — a head whose lockfile differs installs its own dependencies, then serves and reaches the reviewer', async () => {
  const served = await review('GY-9579', fx.commits.differing);
  assert.equal(served.installed, 1, 'the head installed its own dependencies, once');
  assert.equal(served.sessions, 1, 'the reviewer session started');
  assert.match(served.page, /candidate-marker: goodbye from the installed dependency/, 'the served candidate resolved the dependency its own lockfile names');
});

test('a head whose lockfile matches the repository install shares it and installs nothing', async () => {
  const served = await review('GY-9580', fx.commits.matching);
  assert.equal(served.installed, 0);
  assert.match(served.page, /candidate-marker: hello from the dependency/);
});

test('a failing install names its output tail in the launch outcome', async () => {
  const work = await fx.insert('GY-9581', fx.commits.broken);
  await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: async () => '', product: true }),
    /npm ci .* failed in the review checkout of [0-9a-f]{12}: [^]*npm error/);
});
