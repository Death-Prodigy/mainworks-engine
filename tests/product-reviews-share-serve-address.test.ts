import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchReview } from '../src/reviewer.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { listen } from './helpers/http-server.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3580: product reviews whose heads declare the same serve URL take turns on it; an address
// another application holds still fails the launch with the existing message.
// GY-3652: setupMaster refuses a managed worktree root on a tmpfs, and a remote shard's /tmp and HOME
// are both tmpfs (its /var/tmp is read-only), so this file names a local-only word and the trial keeps
// it on this machine, where the suite's tmpdir is on disk.

const servePort = 4411, serveUrl = `http://127.0.0.1:${servePort}/healthz`;
const fx = useProductReviewFixture('product-reviews-share-serve-address', {
  files: { 'README.md': 'project\n' },
  async setup({ root, commit }) {
    // Two heads, each served by its own command on the one address both declare.
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: serveUrl, readySeconds: 30 } } }, null, 2));
    const serveIt = (marker: string) => `import { createServer } from 'node:http';
createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>candidate-marker: ${marker}</h1>'); }).listen(${servePort}, '127.0.0.1');
`;
    await writeFile(join(root, 'serve-it.mjs'), serveIt('first'));
    const first = commit('first head');
    await writeFile(join(root, 'serve-it.mjs'), serveIt('second'));
    const second = commit('second head');
    return { first, second };
  },
});

const answers = () => fetch(serveUrl).then(() => true, () => false);

test('integration:product-reviews-share-serve-address — two product reviews on one serve URL serve and start their sessions one after the other', async () => {
  const events: string[] = [], pages: Record<string, string> = {};
  const exec = (name: string): HeadlessExec => async () => {
    events.push(`${name} started`);
    pages[name] = await fetch(serveUrl).then(response => response.text(), () => '');
    // The session walks its head a while; the other review waits for the address meanwhile.
    await new Promise(resolve => setTimeout(resolve, 500));
    events.push(`${name} ended`);
    return `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed.", "findings": []}`;
  };
  const [one, two] = [await fx.insert('GY-9590', fx.commits.first), await fx.insert('GY-9591', fx.commits.second)];
  const launched = await Promise.all([
    launchReview(fx.root, one, 'product-claude', [], now(), { run: runGitOrNode, headless: exec('first'), product: true }),
    launchReview(fx.root, two, 'product-claude', [], now(), { run: runGitOrNode, headless: exec('second'), product: true }),
  ]);
  await fx.settled(launched.map(entry => entry.review), 120_000);
  await until(async () => !(await answers()), 'the served head to stop', 120_000, 25);
  // Either review may reach the address first; the other starts only once that one has ended.
  const [earlier, later] = events[0] === 'first started' ? ['first', 'second'] : ['second', 'first'];
  assert.deepEqual(events, [`${earlier} started`, `${earlier} ended`, `${later} started`, `${later} ended`], 'the sessions ran one after the other');
  assert.match(pages.first, /candidate-marker: first/, 'the first session walked its own head');
  assert.match(pages.second, /candidate-marker: second/, 'the second session walked its own head');
});

test('a serve URL another application holds still fails the launch with the existing message', async () => {
  const { close: closeOther } = await listen((_request, response) => { response.end('someone else'); }, servePort);
  try {
    const work = await fx.insert('GY-9592', fx.commits.first);
    await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: async () => '', product: true }),
      /already answers before the serve command starts; another application holds it/);
  } finally { await closeOther(); }
});

test('unit:product-reviews-share-serve-address-pinned — this file never goes to a remote shard, whose tmpfs refuses the review checkouts', async () => {
  const { remoteableTestFile } = await import('../src/merge-writer/remote-shards.js');
  assert.equal(remoteableTestFile(await readFile(new URL(import.meta.url), 'utf8')), false);
});
