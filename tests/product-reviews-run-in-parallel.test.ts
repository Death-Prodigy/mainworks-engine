import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Work } from '../src/model.js';
import { launchReview, readReviewLedger } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3608 AC-1: two product reviews of different heads of a repository whose serve command honours
// the port variable (GY-3751: PORT) run at the same time, each serving on its own free port, and each reviewer is
// given its own address.

const declaredPort = 4412, declaredUrl = `http://127.0.0.1:${declaredPort}/healthz`;
const fx = useProductReviewFixture('product-reviews-run-in-parallel', {
  files: { 'README.md': 'project\n' },
  async setup({ root, commit }) {
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({
      e2e: { serve: { command: 'node serve-it.mjs', url: declaredUrl, readySeconds: 30 } },
    }, null, 2));
    const serveIt = (marker: string) => `import { createServer } from 'node:http';
const port = Number(process.env.PORT) || ${declaredPort};
createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(\`<h1>candidate-marker: ${marker} on \${port}</h1>\`);
}).listen(port, '127.0.0.1');
`;
    await writeFile(join(root, 'serve-it.mjs'), serveIt('first'));
    const first = commit('first head');
    await writeFile(join(root, 'serve-it.mjs'), serveIt('second'));
    const second = commit('second head');
    return { first, second };
  },
});

// GY-3647: the settled budget until() polls on is also the wait for the other reviewer. A fixed
// five seconds decided this check on the loaded batch-gate host, where a reviewer's launch can lag
// the other's by more than that; and a reviewer whose timed-out run was retried then counted as
// the second reviewer, so the both-alive assertion could never be set again.
const settledMs = 60_000;
const answers = (address: string) => fetch(address).then(() => true, () => false);

test('integration:product-reviews-run-in-parallel — two product reviews of different heads serve at once on different free ports and record both verdicts', async () => {
  const addresses: Record<string, string> = {};
  const pages: Record<string, string> = {};
  const arrived = new Set<string>();
  let releaseBoth!: () => void;
  const bothAlive = new Promise<void>(resolve => { releaseBoth = resolve; });
  let bothAliveAtOnce = false;

  const exec = (name: string): HeadlessExec => async (_command, args) => {
    const prompt = args.join(' ');
    const match = prompt.match(/served for this review at (http:\/\/127\.0\.0\.1:\d+)/);
    assert.ok(match, `${name} reviewer prompt must name its own served address`);
    addresses[name] = match[1]!;
    arrived.add(name);
    if (arrived.size === 2) releaseBoth();
    // Both reviewers must be alive at the same time before either finishes: each waits for the
    // other by name, on the settled budget, so a launch lagging under load waits instead of failing.
    // GY-3876: clear the timer once both are alive; a pending 60 s timer held the test process open.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      bothAlive,
      new Promise<void>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('product reviews did not run in parallel')), settledMs); }),
    ]).finally(() => clearTimeout(timer));
    // While both serve processes are alive concurrently, fetch this review's own address.
    pages[name] = await fetch(addresses[name]!).then(response => response.text(), () => '');
    if (arrived.has('first') && arrived.has('second')) {
      const [a, b] = await Promise.all([answers(addresses.first), answers(addresses.second)]);
      if (a && b) bothAliveAtOnce = true;
    }
    return `Walked ${addresses[name]}.\n{"verdict": "APPROVE", "body": "Product reviewed ${name}.", "findings": []}`;
  };

  const [one, two] = [await fx.insert('GY-9601', fx.commits.first), await fx.insert('GY-9602', fx.commits.second)];
  const launched = await Promise.all([
    launchReview(fx.root, one, 'product-claude', [], now(), { run: runGitOrNode, headless: exec('first'), product: true }),
    launchReview(fx.root, two, 'product-claude', [], now(), { run: runGitOrNode, headless: exec('second'), product: true }),
  ]);

  await until(async () => {
    const ledger = await readReviewLedger(fx.root);
    return launched.every(entry => ledger.reviews.some(record => record.id === entry.review && !liveRun(record.agentName) && !!record.verdict));
  }, 'both review runs to end and record verdicts', settledMs, 25);
  await until(async () => !(await answers(addresses.first!)) && !(await answers(addresses.second!)), 'both served heads to stop', settledMs, 25);

  assert.ok(bothAliveAtOnce, 'both serve processes were alive at once');
  const firstPort = new URL(addresses.first!).port;
  const secondPort = new URL(addresses.second!).port;
  assert.notEqual(firstPort, secondPort, 'each product review served on its own free port');
  assert.match(pages.first!, new RegExp(`candidate-marker: first on ${firstPort}`), 'first reviewer reached its own head on its own port');
  assert.match(pages.second!, new RegExp(`candidate-marker: second on ${secondPort}`), 'second reviewer reached its own head on its own port');

  const storedOne = (await fx.store.pool.query('SELECT document FROM work_items WHERE id = $1', [one.id])).rows[0]?.document as Work | undefined;
  const storedTwo = (await fx.store.pool.query('SELECT document FROM work_items WHERE id = $1', [two.id])).rows[0]?.document as Work | undefined;
  assert.equal(storedOne?.productReview?.verdict, 'approved', 'first product verdict recorded');
  assert.equal(storedTwo?.productReview?.verdict, 'approved', 'second product verdict recorded');
});
