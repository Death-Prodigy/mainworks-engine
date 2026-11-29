import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { Principal, Work } from '../src/model.js';
import { readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { headlessAttempts, spawnHeadless } from '../src/headless-session.js';
import { headlessInventory } from '../src/session-inventory.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import type { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';
import { apiOk } from './helpers/api.js';

// GY-4256: a reviewer session that is gone — its headless run stopped without a verdict, or nothing
// is alive two minutes after launch — is failed at once with that reason, and the next dispatch
// cycle relaunches the review on another reviewer profile instead of waiting out a retry delay or
// the request's token. A live reviewer that is working is left alone.

const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const now = () => new Date().toISOString();
let store: Store, registry: AgentRegistry;
let root: string, scratch: string, bin: string, home: string, base: string, head: string, url: string, hostId: string;
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));

useTestStore('lost-review-session-relaunched', { credentials: [{ ...coordinator, token: coordinatorToken }] }, async ctx => {
  ({ store, url } = ctx); ctx.engine.gitRunner = null;
  await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
  scratch = await temporaryDirectory('lost-review-session', join(process.cwd(), '.graphyard'));
  root = await temporaryDirectory('coordinator', scratch);
  bin = await temporaryDirectory('bin', scratch);
  home = await temporaryDirectory('stand-in', scratch);
  const { git, head: tip } = await gitRepo({ root, files: { 'README.md': 'Named spec file.' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  base = tip; git('update-ref', 'refs/remotes/origin/main', base);
  await writeFile(join(root, 'Dockerfile'), 'export const flag = "held";');
  git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'head');
  head = git('rev-parse', 'HEAD'); git('checkout', '-q', base);
  await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: await temporaryDirectory('credentials', scratch), herdrWorkspace: 'w', run: { worktreeRoot: await temporaryDirectory('checkouts', scratch) } });
  hostId = (await loadMasterConfig(root)).hostId;
  registry = new AgentRegistry(store);
  await saveReviewerProfile(root, { name: 'first-reviewer', agentName: 'first-reviewer', kind: 'claude', agentArgs: [] });
  await saveReviewerProfile(root, { name: 'second-reviewer', agentName: 'second-reviewer', kind: 'claude', agentArgs: [] });
  await writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } }));
  // The stand-in reviewer: the first session's runs exit at once with no verdict; a later session
  // keeps working (printing to its log) until the test releases it, then approves.
  await writeFile(join(bin, 'claude'), `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('Reply with the single word OK.')) { console.log('OK'); process.exit(0); }
fs.appendFileSync(process.env.RUNTIME_HOME + '/starts', '1');
if (fs.readFileSync(process.env.RUNTIME_HOME + '/starts', 'utf8').length <= ${headlessAttempts}) process.exit(0);
(async () => {
while (!fs.existsSync(process.env.RUNTIME_HOME + '/release')) { process.stderr.write('reading the diff\\n'); await new Promise(resolve => setTimeout(resolve, 20)); }
console.log(JSON.stringify({ verdict: 'APPROVE', body: 'Reviewed head ${head} against base ${base}. AC-1 met.', findings: [] }));
})();
`, { mode: 0o755 });
  await registry.mutate(coordinator, 'apply', {
    runtimes: [{ name: 'stand-in', launch: { kind: 'claude', args: [], headlessArgs: ['one-task', '--prompt', '{request}'], environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model', toolsFlag: '--tools' } }],
    accounts: [{ enabled: true, maxSessions: null, name: 'stand-in', runtime: 'stand-in', model: 'fixture', credential: { host: hostId, home } }],
    models: [{ name: 'fixture', id: 'fixture-model' }],
    roles: [{ name: 'reviewer', accounts: ['stand-in'], concurrency: 4, policy: { args: [], tools: ['read'] } }], reason: 'fixture reviewer' }, randomUUID());
  await registry.observe(coordinator, { host: hostId, observations: [{ account: 'stand-in', quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } }] }, randomUUID());
});

const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;

test('integration:lost-review-session-relaunched — a headless reviewer that exits at once without a verdict is failed with that reason and relaunched on another reviewer profile on the next cycle, long before its request expires; the working relaunch is left alone', async () => {
  const candidate = { sha: head, baseSha: base, pr: 7, branch: 'graphyard/gy-7-1', author: 'graphyard-claude-1' };
  const work = workFixture({ id: randomUUID(), key: 'GY-9900', title: 'Lost reviewer', priority: 1, criteria: [{ id: 'AC-1', text: 'The flag reads held', proofs: ['unit:works'] }],
    stage: 'review', revision: 3, createdAt: now(), updatedAt: now(), stageEnteredAt: now(), epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }], candidate, submission: { epoch: 1, pr: 7 }, gates: [], implementers: ['graphyard-claude-1'],
    observation: { source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['Dockerfile'], scopeFiles: [{ path: 'Dockerfile', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true } as never });
  const request = { id: randomUUID(), kind: 'review' as const, provider: 'github' as const, reason: 'fixture needs independent review', pr: 7, sha: head, baseSha: base, policyRevision: 1, state: 'requested' as const, requestedAt: now(), requestedBy: 'graphyard', attempts: 0 };
  work.autoDispatch = { review: request, producers: [], history: [] };
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  const config = { ...await loadMasterConfig(root) };
  config.run = { ...config.run, reviewerProfile: 'first-reviewer' };
  const mutate = (path: string, body: unknown) => apiOk(url, coordinatorToken, path, { body });
  const run = (command: string, args: string[], options?: { cwd?: string }) => execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd });
  const effects = dispatchEffects(root, config, { snapshot: async () => ({ work: [await stored(work.id)], now: now() }), mutate, run, headless: spawnHeadless });
  effects.inventory = async () => headlessInventory();
  const cursor = emptyDispatchCursor(config);
  const startedAt = Date.now();

  const first = await runDispatchTick(config, cursor, effects);
  assert.deepEqual(first.launched.map(entry => entry.profile), ['first-reviewer'], JSON.stringify(first));
  const lost = (await readReviewLedger(root)).reviews[0];
  for (let tries = 0; liveRun(lost.agentName) && tries < 400; tries++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(liveRun(lost.agentName), null, 'the stand-in reviewer exited at once');

  // One cycle: the lost session is failed with its reason and the review relaunched on the other profile.
  const second = await runDispatchTick(config, cursor, effects);
  assert.deepEqual(second.launched.map(entry => [entry.work, entry.profile]), [['GY-9900', 'second-reviewer']], JSON.stringify(second));
  const ledger = (await readReviewLedger(root)).reviews;
  assert.deepEqual(ledger.map(record => [record.profile, record.state]), [['first-reviewer', 'failed'], ['second-reviewer', 'pending']]);
  assert.match(ledger[0].resolution ?? '', /^lost: the reviewer headless run \(first-reviewer[^)]*\) stopped without a verdict/, ledger[0].resolution);
  assert.ok(Date.now() - startedAt < 60_000 && Date.parse(lost.tokenExpiresAt) - Date.now() > 50 * 60_000, 'relaunched well before the request expires');

  // A live headless reviewer that is producing output is never relaunched.
  const third = await runDispatchTick(config, cursor, effects);
  assert.deepEqual(third.launched, [], JSON.stringify(third));
  const working = (await readReviewLedger(root)).reviews[1];
  assert.equal(working.state, 'pending');
  assert.ok(liveRun(working.agentName), 'the working reviewer still runs');
  await writeFile(join(home, 'release'), '');
  for (let tries = 0; liveRun(working.agentName) && tries < 400; tries++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await readFile(join(home, 'starts'), 'utf8')).length, headlessAttempts + 1, 'the lost session ran its attempts, the relaunch once');
});
