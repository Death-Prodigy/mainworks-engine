import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Work } from '../src/model.js';
import { loadMasterConfig } from '../src/master/config.js';
import { launchReview, readReviewLedger, reconcileReviews } from '../src/reviewer.js';
import { registeredReview } from '../src/master/autonomy.js';
import { liveRun } from '../src/runner/registry.js';
import { adoptHeadlessSessions, headlessRunsDirectory, spawnHeadless, type HeadlessExec } from '../src/headless-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { apiOk } from './helpers/api.js';
import { now, productReviewCoordinatorToken, runGit, useProductReviewFixture } from './helpers/product-review-fixture.js';

const fx = useProductReviewFixture('review-transcript-kept', {
  files: { 'README.md': 'Spec.\n' },
  headFiles: { 'feature.ts': 'export const kept = true;\n' },
  browserTool: false,
  worktreeRoot: 'graphyard',
  criterionText: 'Keep the review transcript',
  file: 'feature.ts',
  fileStatus: 'added',
  profile: { name: 'reviewer-claude', agentName: 'review-claude-1', kind: 'claude', agentArgs: ['--setting-sources', 'user'] },
});

const reviewItem = (key: string) => fx.item(key, fx.head, {
  autoDispatch: {
    review: { id: `req-${key}`, kind: 'review', provider: 'github', sha: fx.head, baseSha: fx.base, policyRevision: 1, pr: 7, state: 'requested', requestedAt: now(), reason: 'review needed' },
    producers: [], history: [],
  },
});
const mutate = (path: string, body: unknown) => apiOk(fx.url, productReviewCoordinatorToken, path, { method: 'POST', body });
async function fetchStatus(key: string): Promise<Work> {
  const response = await fetch(`${fx.url}/api/work/${key}`, { headers: { Authorization: `Bearer ${productReviewCoordinatorToken}` } });
  assert.equal(response.status, 200);
  return await response.json() as Work;
}

test('integration:review-transcript-kept — settled headless review keeps a step-by-step timed transcript for the last 50 reviews and status names its path', async () => {
  const config = await loadMasterConfig(fx.root);
  const work = await fx.insert(reviewItem('GY-9406'));
  const scratch = await temporaryDirectory('review-transcript-standin');
  const script = join(scratch, 'standin-claude.mjs');
  const verdict = JSON.stringify({ verdict: 'APPROVE', body: `Reviewed head ${fx.head} against base ${fx.base}. AC-1 met.`, findings: [] });
  await writeFile(script, [
    'const emit = row => process.stdout.write(JSON.stringify(row) + "\\n");',
    'emit({ type: "system", subtype: "init", session_id: "sess-4406", model: "claude-opus-4-6" });',
    'emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "git diff" } }] } });',
    'await new Promise(resolve => setTimeout(resolve, 60));',
    'emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "+export const kept = true;" }] } });',
    `emit({ type: "result", subtype: "success", result: ${JSON.stringify(verdict)}, modelUsage: { "claude-opus-4-6": { inputTokens: 120, outputTokens: 30, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });`,
  ].join('\n') + '\n');

  // Seed 52 older settled review directories so settling this one exercises the 50-review retention cap.
  const runsDir = headlessRunsDirectory(fx.root);
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const seededIds: string[] = [];
  for (let i = 0; i < 52; i++) {
    const id = randomUUID();
    seededIds.push(id);
    const dir = join(runsDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const at = new Date(Date.now() - (100 - i) * 60_000).toISOString();
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
      id, name: `review-seeded-${i}`, work: `GY-8${String(i).padStart(3, '0')}`, subject: id,
      kind: 'claude', account: 'reviewer-account', route: 'review', context: {}, startedAt: at, settledAt: at,
    }), { mode: 0o600 });
    writeFileSync(join(dir, 'transcript.jsonl'), `${JSON.stringify({ at, type: 'result' })}\n`, { mode: 0o600 });
  }

  let capturedArgs: string[] = [];
  const exec: HeadlessExec = (_command, args, options) => {
    capturedArgs = args;
    return spawnHeadless(process.execPath, [script], options);
  };

  const launched = await registeredReview(config, [work.key, 'reviewer-claude'], { work: [work] }, mutate,
    () => launchReview(fx.root, work, 'reviewer-claude', [], now(), { run: runGit, headless: exec, requestId: `req-${work.key}` }));

  // Claude is launched with step-by-step stream-json output so tool calls are recorded as they happen.
  const formatAt = capturedArgs.indexOf('--output-format');
  assert.ok(formatAt >= 0 && capturedArgs[formatAt + 1] === 'stream-json', `expected --output-format stream-json, got ${capturedArgs.join(' ')}`);
  assert.ok(capturedArgs.includes('--verbose'), `expected --verbose with stream-json, got ${capturedArgs.join(' ')}`);

  // Wait for the headless review to settle and post its verdict.
  assert.ok('review' in launched, 'review was launched directly');
  await until(async () => (await readReviewLedger(fx.root)).reviews.some(record => record.id === launched.review && !liveRun(record.agentName) && !!record.verdict), 'the review run to settle', 10_000, 25);
  const status = await fetchStatus(work.key);
  await reconcileReviews(fx.root, config, { run: runGit, work: [status], agents: [] });

  // Status shows the transcript path on the review session (no longer null).
  const reviewSession = status.sessions?.find(session => session.kind === 'review');
  assert.ok(reviewSession, 'review session is recorded in status');
  assert.ok(reviewSession.transcript && typeof reviewSession.transcript === 'string', `expected review session transcript path in status, got ${String(reviewSession.transcript)}`);
  assert.ok(existsSync(reviewSession.transcript), `expected transcript file to be kept at ${reviewSession.transcript}`);

  // Transcript holds step-by-step tool calls with ISO timestamps in chronological order.
  const lines = (await readFile(reviewSession.transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, any>);
  assert.ok(lines.length >= 4, `expected at least 4 timed steps, got ${lines.length}`);
  for (const step of lines) assert.ok(typeof step.at === 'string' && Number.isFinite(Date.parse(step.at)), `every step carries an ISO timestamp: ${JSON.stringify(step)}`);
  const toolUse = lines.find(step => step.type === 'assistant' && step.message?.content?.some((part: any) => part.type === 'tool_use' && part.name === 'Bash'));
  const toolResult = lines.find(step => step.type === 'user' && step.message?.content?.some((part: any) => part.type === 'tool_result' && part.tool_use_id === 'tool-1'));
  const finalResult = lines.find(step => step.type === 'result');
  assert.ok(toolUse, 'transcript records the tool_use step');
  assert.ok(toolResult, 'transcript records the tool_result step');
  assert.ok(finalResult, 'transcript records the final result step');
  assert.ok(Date.parse(toolResult.at) > Date.parse(toolUse.at), `tool_result timestamp (${toolResult.at}) should follow tool_use timestamp (${toolUse.at})`);

  // At least the last 50 settled reviews are retained, oldest beyond 50 are pruned, and settled runs are not re-adopted.
  const remaining = readdirSync(runsDir);
  assert.equal(remaining.length, 50, `expected 50 retained review run directories, got ${remaining.length}`);
  assert.equal(existsSync(join(runsDir, seededIds[0]!)), false, 'oldest seeded review beyond 50 was pruned');
  assert.equal(existsSync(join(runsDir, seededIds[51]!)), true, 'recent seeded review within 50 was kept');
  assert.deepEqual(adoptHeadlessSessions(fx.root, { review: () => { throw new Error('settled review must not be re-adopted'); } }), []);
  // Verify the kept transcript is still readable by path after retention pruning.
  assert.ok(readFileSync(reviewSession.transcript, 'utf8').includes('"tool_use"'));
});
