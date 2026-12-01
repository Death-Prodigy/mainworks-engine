import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchReview, readReviewLedger } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3652: setupMaster refuses a managed worktree root on a tmpfs, and a remote shard's /tmp and HOME
// are both tmpfs (its /var/tmp is read-only), so this file names a local-only word and the trial keeps
// it on this machine, where the suite's tmpdir is on disk.

const servePort = 4413, serveUrl = `http://127.0.0.1:${servePort}/healthz`;
const fx = useProductReviewFixture('parallel-product-reviews-own-ports', {
  files: { 'README.md': 'project\n' },
  proof: 'integration:parallel-product-reviews-serve-address',
  async setup({ root, commit }) {
    // Two heads declaring one serve address: the first binds it, the second serves on the port it is given.
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: serveUrl, readySeconds: 30 } } }, null, 2));
    const serveIt = (marker: string, port: string) => `import { createServer } from 'node:http';
createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>candidate-marker: ${marker}</h1>'); }).listen(${port}, '127.0.0.1');
`;
    await writeFile(join(root, 'serve-it.mjs'), serveIt('first', String(servePort)));
    const first = commit('first head');
    await writeFile(join(root, 'serve-it.mjs'), serveIt('second', `Number(process.env.PORT) || ${servePort}`));
    const second = commit('second head');
    return { first, second };
  },
});

// GY-3991: two product reviews on one machine run at once, each serving its head where it can. A
// head whose command binds the declared address holds it; another review's head that serves on the
// port it is given gets its own OS-assigned port and starts now, instead of failing with
// 'another product review is serving its head'.

test('integration:parallel-product-reviews-own-ports — two product reviews serve their heads together, each on its own port', async () => {
  const events: string[] = [], pages: Record<string, string> = {}, served: Record<string, string> = {};
  let releaseFirst = () => {};
  const firstHolds = new Promise<void>(resolve => { releaseFirst = resolve; });
  const exec = (name: string): HeadlessExec => async (_command, args, options) => {
    const address = /served for this review at (http:\/\/[^\s]+?) /.exec([...args, options.stdin ?? ''].join(' '))?.[1] ?? '';
    served[name] = address;
    events.push(`${name} started`);
    pages[name] = await fetch(address).then(response => response.text(), () => '');
    // The first session walks its head until the second has started beside it.
    if (name === 'first') await firstHolds;
    events.push(`${name} ended`);
    return `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed.", "findings": []}`;
  };
  const [one, two] = [await fx.insert('GY-9990', fx.commits.first), await fx.insert('GY-9991', fx.commits.second)];
  // The dispatcher's launches: a review that would wait its turn is refused instead.
  const firstLaunch = await launchReview(fx.root, one, 'product-claude', [], now(), { run: runGitOrNode, headless: exec('first'), product: true, refuseServeTurn: true });
  await until(async () => events.includes('first started'), 'the first session to start', 120_000, 25);
  const secondLaunch = await launchReview(fx.root, two, 'product-claude', [], now(), { run: runGitOrNode, headless: exec('second'), product: true, refuseServeTurn: true });
  await until(async () => events.includes('second ended'), 'the second session to walk its head', 120_000, 25);
  releaseFirst();
  await until(async () => { const ledger = await readReviewLedger(fx.root); return [firstLaunch, secondLaunch].every(entry => ledger.reviews.some(record => record.id === entry.review && !liveRun(record.agentName) && !!record.verdict)); }, 'both review runs to end', 120_000, 25);
  assert.deepEqual(events, ['first started', 'second started', 'second ended', 'first ended'], 'the second review ran while the first was serving');
  assert.equal(new URL(served.first).port, String(servePort), 'the first head binds the declared address');
  assert.notEqual(new URL(served.second).port, String(servePort), 'the second head serves on its own port');
  assert.match(pages.first, /candidate-marker: first/, 'the first session walked its own head');
  assert.match(pages.second, /candidate-marker: second/, 'the second session walked its own head');
});

test('unit:parallel-product-reviews-own-ports-pinned — this file never goes to a remote shard, whose tmpfs refuses the review checkouts', async () => {
  const { remoteableTestFile } = await import('../src/merge-writer/remote-shards.js');
  assert.equal(remoteableTestFile(await readFile(new URL(import.meta.url), 'utf8')), false);
});
