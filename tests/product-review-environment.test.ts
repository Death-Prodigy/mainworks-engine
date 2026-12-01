import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loadMasterConfig } from '../src/master/config.js';
import type { Work } from '../src/model.js';
import { launchReview, readReviewLedger, reviewPrompt, headlessReviewAnswer, productTrialEvidence } from '../src/reviewer.js';
import { productReviewNeed, reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { productReviewRefusal } from '../src/model-boundary/product-review.js';
import { standingVerdict } from '../src/daemon/rework.js';
import { headlessInventory } from '../src/session-inventory.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { until } from './helpers/until.js';
import { apiOk } from './helpers/api.js';
import {
  now, productReviewCoordinatorToken, productReviewLauncher, runGitOrNode, useProductReviewFixture,
} from './helpers/product-review-fixture.js';

// GY-3331: a product reviewer that cannot reach the app records could not run — never changes
// requested. The launch hands the session the connection a worker's gets plus a browser tool; a
// preflight that finds one missing starts no reviewer and records the could-not-run review naming
// it; a COULD_NOT_RUN answer keeps the item in review on the same head with no rework while
// another eligible reviewer is tried and master status raises one attention line; an install that
// serves nothing hands the reviewer the head served by its own e2e.serve command, and one that can
// serve nothing at all owes no walkthrough.

const servePort = 4397;
const fx = useProductReviewFixture('product-review-environment', {
  files: { 'README.md': 'Named spec file.\n', 'feature-a.ts': 'export const flag = "no-app-marker";\n' },
  runtimes: ['claude', 'codex'],
  proof: 'e2e:product-review-environment',
  file: 'feature-a-head.ts',
  fileStatus: 'added',
  async worktreeRoot() {
    // A fresh checkout (the private trial's) has no .graphyard directory yet.
    await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
    return temporaryDirectory('product-review-environment-checkouts', join(process.cwd(), '.graphyard'));
  },
  async setup({ root, commit }) {
    // Head A: nothing served and nothing declared — no walkthrough is owed.
    await writeFile(join(root, 'feature-a-head.ts'), 'export const a = 1;\n');
    const headA = commit('head A');
    // Head B: the install's own e2e.serve command, serving this exact head on a fixed port.
    await writeFile(join(root, 'serve-it.mjs'), `import { createServer } from 'node:http';
createServer((request, response) => {
  if (request.url?.startsWith('/healthz')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ok: true })); return; }
  response.writeHead(200, { 'content-type': 'text/html' }); response.end('<html><body><h1>Feature B served</h1></body></html>');
}).listen(${servePort}, '127.0.0.1');
`);
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: `http://127.0.0.1:${servePort}/healthz`, readySeconds: 30 } } }, null, 2));
    await writeFile(join(root, 'feature-b.ts'), 'export const b = 2;\n');
    const headB = commit('head B');
    return { headA, headB };
  },
});

/** A stub runtime: it records what it was started with and answers the given JSON. */
function runtime(answer: string | ((run: { args: string[]; env: Record<string, string> }) => Promise<string>), gate?: Promise<void>) {
  const runs: { command: string; args: string[]; cwd: string; env: Record<string, string> }[] = [];
  const exec: HeadlessExec = async (command, args, options) => {
    runs.push({ command, args, cwd: options.cwd, env: options.env });
    await gate;
    return typeof answer === 'function' ? await answer(runs.at(-1)!) : answer;
  };
  return { exec, runs };
}
const approve = (head: string) => `Judged it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${head} against base ${fx.base}. AC-1 met.", "findings": []}`;
const couldNotRun = 'I could not walk a served app: the app at its recorded address did not answer, so no browser session could reach it.';
const settledRecord = async (id: string) => {
  await fx.settled(id);
  return (await readReviewLedger(fx.root)).reviews.find(record => record.id === id)!;
};

test('e2e:product-review-environment — the product-review session receives GRAPHYARD_URL, the CLI path and a browser tool on PATH, on codex and on claude', async () => {
  for (const [profile, kind, command] of [['product-claude', 'claude', 'claude'], ['product-codex', 'codex', 'codex']] as const) {
    const work = await fx.insert(`GY-${kind === 'claude' ? 9501 : 9502}`, fx.commits.headA);
    const fake = runtime(approve(fx.commits.headA));
    const launched = await launchReview(fx.root, work, profile, [], now(), { run: runGitOrNode, headless: fake.exec, product: true, probe: { exclude: [kind === 'claude' ? 'product-codex-account' : 'product-claude-account'] } });
    await until(() => fake.runs.length === 1, 'the run to start', 10_000, 25);
    const [child] = fake.runs;
    assert.equal(child!.command, command, `${kind} launches its own runtime program`);
    assert.equal(child!.env.GRAPHYARD_URL, fx.url, `${kind} session reaches the control plane its prompt names`);
    assert.equal(child!.env.GRAPHYARD_CLI, productReviewLauncher, `${kind} session holds the CLI path, as a worker's session does`);
    assert.ok(child!.env.PATH!.split(':').includes(fx.browserBin), `${kind} session PATH carries the browser tool's directory`);
    const record = await settledRecord(launched.review);
    assert.equal(record.verdict?.state, 'APPROVED');
    assert.equal((await fx.stored(work.id)).productReview?.verdict, 'approved');
  }
});

test('e2e:product-review-environment — a preflight that finds the browser tool missing starts no reviewer and records could not run naming it', async () => {
  const work = await fx.insert('GY-9503', fx.commits.headA);
  const fake = runtime(approve(fx.commits.headA));
  await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: fake.exec, product: true, browserTool: () => null }),
    /could not run: no browser tool on the session's PATH \(agent-browser\)/);
  assert.equal(fake.runs.length, 0, 'no reviewer session started');
  assert.deepEqual((await readReviewLedger(fx.root)).reviews.filter(record => record.key === work.key), [], 'no ledger record is left behind');
  const item = await fx.stored(work.id);
  assert.equal(item.productReview?.verdict, 'could-not-run');
  assert.equal(item.productReview?.reviewer, 'product-claude-1');
  assert.match(item.productReview!.findings, /agent-browser/, 'the missing thing is named');
  assert.equal(item.stage, 'review', 'the item stays in review');
  assert.equal(item.reworkRequested, false, 'no rework');
  assert.equal(item.pipeline?.reworkRounds, 0, 'no rework-cap count');
  assert.equal(standingVerdict(item), null, 'nothing sends the head back to a worker');
  assert.match(productReviewRefusal(item)!, /^Product review could not run/, 'the gate names the could-not-run, never a change request');
  assert.equal(productReviewNeed(item).needed, true, 'the review is still owed: another eligible reviewer is tried');
});

test('e2e:product-review-environment — a reviewer that reports it could not reach the app records could not run, stays in review, and another eligible reviewer is tried', async () => {
  const work = await fx.insert('GY-9504', fx.commits.headA);
  const fake = runtime(`{"verdict": "COULD_NOT_RUN", "body": "${couldNotRun}", "findings": []}`);
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: fake.exec, product: true, requestId: 'product-request-1' });
  const record = await settledRecord(launched.review);
  assert.equal(record.verdict?.state, 'COULD_NOT_RUN', 'the ledger reads the could-not-run verdict');
  const item = await fx.stored(work.id);
  assert.equal(item.productReview?.verdict, 'could-not-run');
  assert.equal(item.productReview?.sha, fx.commits.headA, 'the same head');
  assert.match(item.productReview!.findings, /could not walk a served app/);
  assert.equal(item.stage, 'review', 'the item stays in review on the same head');
  assert.equal(item.reworkRequested, false, 'no rework');
  assert.equal(item.pipeline?.reworkRounds, 0, 'no rework-cap count');
  assert.equal(standingVerdict(item), null, 'nothing sends the head back to a worker');
  // The request still stands — the dispatch tick relaunches it on another eligible reviewer.
  reconcileAutoDispatch(item, [item], new Date());
  assert.equal(item.autoDispatch?.product?.state, 'requested', 'the product request stays open');
  const next = runtime(approve(fx.commits.headA));
  const effects = dispatchEffects(fx.root, await loadMasterConfig(fx.root), {
    snapshot: async () => ({ work: [await fx.stored(work.id)], now: now() }),
    mutate: (path: string, body: unknown) => apiOk(fx.url, productReviewCoordinatorToken, path, { body }),
    run: runGitOrNode, headless: next.exec,
  });
  effects.inventory = async () => headlessInventory();
  const tick = await runDispatchTick(await loadMasterConfig(fx.root), emptyDispatchCursor(await loadMasterConfig(fx.root)), effects);
  assert.equal(tick.launched.filter(entry => entry.reason === 'product review').length, 1, JSON.stringify(tick));
  assert.ok(next.runs.length >= 1, 'another eligible reviewer was launched for the same head');
});

test('e2e:product-review-environment — an unconfigured install with e2e.serve declared hands the reviewer the served head, and it reaches it', async () => {
  const work = await fx.insert('GY-9505', fx.commits.headB);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = runtime(async run => {
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(run.args.at(-1)!)![0];
    const reached = await fetch(url).then(response => response.ok, () => false);
    assert.ok(reached, `the handed URL ${url} answers while the reviewer runs`);
    await gate;
    return approve(fx.commits.headB);
  });
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: fake.exec, product: true });
  await until(() => fake.runs.length === 1, 'the run to start', 10_000, 25);
  const prompt = fake.runs[0]!.args.at(-1)!;
  const served = /http:\/\/127\.0\.0\.1:\d+/.exec(prompt)![0];
  assert.equal(served, `http://127.0.0.1:${servePort}`, 'the prompt hands the URL of the head the serve command runs');
  assert.match(prompt, /e2e\.serve command running this exact head/);
  assert.doesNotMatch(prompt, /no walkthrough is required/);
  release();
  const record = await settledRecord(launched.review);
  assert.equal(record.verdict?.state, 'APPROVED');
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/healthz`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
});

test('e2e:product-review-environment — an install with neither serving nor a serve command owes no walkthrough, and the review completes', async () => {
  const work = await fx.insert('GY-9506', fx.commits.headA);
  const fake = runtime(approve(fx.commits.headA));
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: fake.exec, product: true });
  await until(() => fake.runs.length === 1, 'the run to start', 10_000, 25);
  const prompt = fake.runs[0]!.args.at(-1)!;
  assert.match(prompt, /no walkthrough is required and none is owed/);
  assert.match(prompt, /no app was there to walk/);
  assert.doesNotMatch(prompt, /e2e\.serve command running this exact head/);
  const record = await settledRecord(launched.review);
  assert.equal(record.verdict?.state, 'APPROVED');
  assert.equal((await fx.stored(work.id)).productReview?.verdict, 'approved', 'the absence of an app is not a change request');
});

test('e2e:product-review-environment — a reviewer that walked the served head and reports a fault still requests changes', async () => {
  const work = await fx.insert('GY-9507', fx.commits.headB);
  const fake = runtime(`Walked it.\n{"verdict": "BLOCKING", "body": "Product reviewed head ${fx.commits.headB} against base ${fx.base}.", "findings": ["Feature B flow — the served page never shows the feature's own title"]}`);
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: fake.exec, product: true });
  const record = await settledRecord(launched.review);
  assert.equal(record.verdict?.state, 'CHANGES_REQUESTED');
  const item = await fx.stored(work.id);
  assert.equal(item.productReview?.verdict, 'changes-requested', 'a fault found while walking the app still requests changes');
  assert.match(standingVerdict(item)!.reason, /product review requested changes/, 'and the head returns to its worker for it');
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/healthz`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
});

test('e2e:product-review-environment — master status shows one attention line for a product review that could not run', async () => {
  const item = await fx.stored((await fx.insert('GY-9508', fx.commits.headA)).id);
  item.productReview = { sha: fx.commits.headA, baseSha: fx.base, verdict: 'could-not-run', reviewer: 'product-claude-1', findings: 'I could not walk a served app: the app did not answer.', screenshots: [], at: now() };
  await fx.store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [item.id, JSON.stringify(item)]);
  const config = await loadMasterConfig(fx.root);
  const report = await masterStatusReport(fx.root, config, async () => ({ work: [item], now: now() }), async () => `${fx.base}\n`);
  const lines = report.attention.filter((entry: { subject: string }) => entry.subject === item.key);
  assert.equal(lines.length, 1, JSON.stringify(report.attention));
  assert.match(lines[0]!.text, /product review could not run/);
  assert.match(lines[0]!.text, /never returns to its worker/);
});

function withTrialInputs(work: Work): Work {
  work.criteria.push({ id: 'AC-2', text: 'The export button is visible beside the report title', proofs: ['e2e:report-export'] });
  work.mergeLedger = {
    key: work.key, state: 'intent', head: fx.commits.headA, baseTip: fx.base, mergeSha: fx.commits.headB, risk: 'normal',
    intentAt: now(), pushedAt: null, observedTip: null, refusal: null, events: 2,
    trial: { head: fx.commits.headA, mergeSha: fx.commits.headB, build: 'pass', testFiles: 3,
      proofs: { 'e2e:report-export': { executed: 2, failed: 0 } },
      preview: { result: 'pass', mergeSha: fx.commits.headB, detail: 'Report export walkthrough passed', durationMs: 10,
        cases: [{ case: 'report-export', verdict: 'passed', required: true }], failed: [] } },
  };
  work.trialScreenshots = { mergeSha: fx.commits.headB, baseTip: fx.base, at: now(), cases: [{ case: 'report-export', before: true, after: true }] };
  return work;
}

function assertProductInputs(prompt: string, work: Work) {
  for (const criterion of work.criteria) assert.ok(prompt.includes(criterion.text), criterion.id);
  assert.ok(prompt.includes(`node ${productReviewLauncher} guide review`), 'the prompt names the executable CLI');
  assert.ok(prompt.includes(`Trial evidence for head ${fx.commits.headA}`));
  assert.ok(prompt.includes('"build":"pass"'));
  assert.ok(prompt.includes('"executed":2,"failed":0'));
  assert.ok(prompt.includes('"case":"report-export","verdict":"passed"'));
  for (const side of ['before', 'after']) assert.ok(prompt.includes(`/api/work/${work.key}/trial-screenshots/report-export/${side}`));
  assert.doesNotMatch(prompt, /(?:which|command -v) (?:mainworks|gy)\b|(?:mainworks|gy) on PATH/);
}

test('integration:product-review-prompt-inputs — posted and headless prompts carry criteria, exact-head trial results, screenshots and CLI reads', () => {
  const work = withTrialInputs(fx.item('GY-9510', fx.commits.headA));
  for (const answer of [undefined, headlessReviewAnswer(work.key, true)]) {
    const prompt = reviewPrompt({ repository: 'owner/project', cliPath: productReviewLauncher },
      { key: work.key, pr: 7, sha: fx.commits.headA, baseSha: fx.base, policyRevision: 1 },
      undefined, undefined, work.criteria, undefined, undefined, undefined, undefined, undefined,
      { product: true, head: fx.commits.headA, baseTip: fx.base, noApp: true, trialEvidence: productTrialEvidence(work, fx.commits.headA), answer });
    assertProductInputs(prompt, work);
    if (answer) assert.doesNotMatch(prompt, /review post --event/);
    else assert.ok(prompt.includes(`node ${productReviewLauncher} review post --event`));
  }
  const stale = productTrialEvidence(work, fx.base);
  assert.ok(stale.includes('"trial":null'));
  assert.ok(stale.includes('"screenshots":[]'));
  assert.ok(!stale.includes('report-export'));
});

test('e2e:product-review-headless-inputs — a feature reviewer receives its inputs and posts a verdict through the control plane', async () => {
  const work = await fx.insert(withTrialInputs(fx.item('GY-9511', fx.commits.headA)));
  // Deterministic runtime double: inspect the actual launched request before answering.
  // The real launcher, one-time review token, posting route and settlement all run.
  const fake = runtime(async child => {
    assertProductInputs(child.args.at(-1)!, work);
    return approve(fx.commits.headA);
  });
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGitOrNode, headless: fake.exec, product: true });
  const record = await settledRecord(launched.review);
  assert.equal(record.verdict?.state, 'APPROVED', record.resolution);
  assert.equal((await fx.stored(work.id)).productReview?.verdict, 'approved');
});
