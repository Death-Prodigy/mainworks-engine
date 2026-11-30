import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { launchReview, readReviewLedger, reconcileReviews, saveReviewerProfile } from '../src/reviewer.js';
import { registeredReview } from '../src/master/autonomy.js';
import { liveRun } from '../src/runner/registry.js';
import { adoptHeadlessSessions, headlessRunsDirectory, spawnHeadless, type HeadlessExec } from '../src/headless-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { until } from './helpers/until.js';

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const reviewer = 'review-claude-1';
const now = () => new Date().toISOString();
let store: Store, url: string;
let root: string, credentials: string, base: string, head: string;

useTestStore('review-transcript-kept', { credentials: [{ ...coordinator, token: coordinatorToken }] }, async ctx => {
  ({ store, url } = ctx);
  ctx.engine.gitRunner = null;
  const repo = await gitRepo({ label: 'review-transcript-kept-root', files: { 'README.md': 'Spec.\n' } }), git = repo.git;
  root = repo.root; base = repo.head; credentials = await temporaryDirectory('review-transcript-kept-credentials');
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  git('update-ref', 'refs/remotes/origin/main', base);
  await writeFile(join(root, 'feature.ts'), 'export const kept = true;\n');
  git('add', 'feature.ts'); git('commit', '-qm', 'head');
  head = git('rev-parse', 'HEAD');
  git('checkout', '-q', base);
  await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
  await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'w', run: { worktreeRoot: await temporaryDirectory('review-transcript-kept-checkouts', join(process.cwd(), '.graphyard')) } });
  const config = await loadMasterConfig(root);
  await new AgentRegistry(store).mutate(coordinator, 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
    models: [{ name: 'opus', id: 'opus' }],
    accounts: [{ name: 'reviewer-account', runtime: 'claude', model: 'opus', credential: { host: config.hostId, home: null } }],
    roles: [{ name: 'reviewer', accounts: ['reviewer-account'], concurrency: 4, policy: { args: ['--setting-sources', 'user'] } }],
    reason: 'review transcript test registry',
  }, randomUUID());
  await saveReviewerProfile(root, { name: 'reviewer-claude', agentName: reviewer, kind: 'claude', agentArgs: ['--setting-sources', 'user'] });
});

const insert = async (work: Work) => { await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]); return work; };
const run = (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git') return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd });
  throw new Error(`unexpected command ${command}`);
};

function reviewItem(key: string): Work {
  const candidate = { sha: head, baseSha: base, pr: 11, branch: 'graphyard/gy-11-1', author: 'graphyard-claude-1' };
  return workFixture({
    id: randomUUID(), key, title: `Item ${key}`, priority: 1, stage: 'review', revision: 3, epoch: 1,
    criteria: [{ id: 'AC-1', text: 'Keep the review transcript', proofs: ['integration:review-transcript-kept'] }],
    createdAt: now(), updatedAt: now(), stageEnteredAt: now(),
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }],
    candidate, submission: { epoch: 1, pr: 11 }, gates: [], implementers: ['graphyard-claude-1'],
    autoDispatch: {
      review: { id: `req-${key}`, kind: 'review', provider: 'github', sha: head, baseSha: base, policyRevision: 1, pr: 11, state: 'requested', requestedAt: now(), reason: 'review needed' },
      producers: [], history: [],
    },
    observation: {
      source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['feature.ts'], scopeFiles: [{ path: 'feature.ts', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }],
      baseTip: base, baseTipContained: true,
    } as never,
  });
}

async function mutate(path: string, body: unknown) {
  const response = await fetch(`${url}/api/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(data)}`);
  return data;
}

async function fetchStatus(key: string): Promise<Work> {
  const response = await fetch(`${url}/api/work/${key}`, { headers: { Authorization: `Bearer ${coordinatorToken}` } });
  assert.equal(response.status, 200);
  return await response.json() as Work;
}

test('integration:review-transcript-kept — settled headless review keeps a step-by-step timed transcript for the last 50 reviews and status names its path', async () => {
  const config = await loadMasterConfig(root);
  const work = await insert(reviewItem('GY-9406'));
  const scratch = await temporaryDirectory('review-transcript-standin');
  const script = join(scratch, 'standin-claude.mjs');
  const verdict = JSON.stringify({ verdict: 'APPROVE', body: `Reviewed head ${head} against base ${base}. AC-1 met.`, findings: [] });
  await writeFile(script, [
    'const emit = row => process.stdout.write(JSON.stringify(row) + "\\n");',
    'emit({ type: "system", subtype: "init", session_id: "sess-4406", model: "claude-opus-4-6" });',
    'emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "git diff" } }] } });',
    'await new Promise(resolve => setTimeout(resolve, 60));',
    'emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "+export const kept = true;" }] } });',
    `emit({ type: "result", subtype: "success", result: ${JSON.stringify(verdict)}, modelUsage: { "claude-opus-4-6": { inputTokens: 120, outputTokens: 30, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });`,
  ].join('\n') + '\n');

  // Seed 52 older settled review directories so settling this one exercises the 50-review retention cap.
  const runsDir = headlessRunsDirectory(root);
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
    () => launchReview(root, work, 'reviewer-claude', [], now(), { run, headless: exec, requestId: `req-${work.key}` }));

  // Claude is launched with step-by-step stream-json output so tool calls are recorded as they happen.
  const formatAt = capturedArgs.indexOf('--output-format');
  assert.ok(formatAt >= 0 && capturedArgs[formatAt + 1] === 'stream-json', `expected --output-format stream-json, got ${capturedArgs.join(' ')}`);
  assert.ok(capturedArgs.includes('--verbose'), `expected --verbose with stream-json, got ${capturedArgs.join(' ')}`);

  // Wait for the headless review to settle and post its verdict.
  assert.ok('review' in launched, 'review was launched directly');
  await until(async () => (await readReviewLedger(root)).reviews.some(record => record.id === launched.review && !liveRun(record.agentName) && !!record.verdict), 'the review run to settle', 10_000, 25);
  const status = await fetchStatus(work.key);
  await reconcileReviews(root, config, { run, work: [status], agents: [] });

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
  assert.deepEqual(adoptHeadlessSessions(root, { review: () => { throw new Error('settled review must not be re-adopted'); } }), []);
  // Verify the kept transcript is still readable by path after retention pruning.
  assert.ok(readFileSync(reviewSession.transcript, 'utf8').includes('"tool_use"'));
});
