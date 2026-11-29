import { launchLegacyReview as launchReview } from './helpers/pending-review.js';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { startedAtOnce } from './helpers/launch-shell.js';
import { readReviewLedger, reconcileReviews, saveReviewerProfile, type ReviewRecord } from '../src/reviewer.js';
import { readProducerLedger, reconcileProducers, saveProducerLedger, type ProducerRecord } from '../src/producer.js';
import { paneAlreadyGone } from '../src/request-settlement.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { hostname } from 'node:os';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';

/** A fresh registry per launch: the registry alone grants the reviewer its slot. */
const reviewProbe = () => registryFixture(hostname(), ['claude'], ['reviewer']).probe;

// Each test is named for the proof it produces (GY-137): integration:absent-pane-resolves-request
// and integration:expired-request-never-blocks. A session whose pane is already gone settles its
// request instead of failing the close; no request outlives its own token once Herdr no longer
// reports its session.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const H = sha40('c1'), B = sha40('b1');
const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
const registerLaunch = async () => ({ launch: 'fixture-launch' });

async function boundMaster() {
  const root = await temporaryDirectory('session-reconcile'), credentialDirectory = await temporaryDirectory('session-reconcile-credentials');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/project.git'], { cwd: root });
  await setupMaster(root, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: launcher, credentialDirectory, herdrWorkspace: 'wE' }, coordinatorStatus as typeof fetch);
  await saveReviewerProfile(root, { name: 'claude-reviewer', agentName: 'review-claude-1', kind: 'claude', agentArgs: ['--setting-sources', 'user'] });
  return { root };
}

function work(): Work {
  const candidate = { sha: H, baseSha: B, pr: 127, branch: 'graphyard/gy-127-1', author: 'implementer' };
  return workFixture({ id: 'work-127', key: 'GY-127', title: 'Queue tip approval', type: 'bug', priority: 0,
    criteria: [{ id: 'AC-1', text: 'Review', proofs: ['integration:absent-pane-resolves-request'] }], policy: { checks: ['test'], review: true, reviewProvider: 'github' },
    stage: 'review', revision: 7, epoch: 1, candidate, submission: { epoch: 1, pr: 127 }, observation: observationFixture(candidate), gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }] });
}

/**
 * A Herdr run stub: the tab create names pane-review; a pane close answers as Herdr does for a pane
 * that does not exist (`pane_not_found`), fails for another reason, or succeeds; the pane list is empty.
 */
type Close = 'absent' | 'broken' | 'ok';
const herdrRun = (calls: string[][], close: Close) => (_command: string, args: string[]) => {
  calls.push(args);
  if (args[0] === 'pane' && args[1] === 'close') {
    if (close === 'absent') return JSON.stringify({ error: { code: 'pane_not_found' } });
    if (close === 'broken') throw new Error('herdr: connection reset by the server socket');
  }
  return startedAtOnce(args) ?? JSON.stringify({ result: args[0] === 'tab' ? { type: 'tab_created', root_pane: { pane_id: 'pane-review', tab_id: 'tab-review' } } : args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {} });
};
/** One reconcile pass: a request past its expiry settles on the next one. */
const expiredRequestBoundMs = 30_000;
const afterExpiry = (record: { tokenExpiresAt: string }, ms = 1) => () => new Date(Date.parse(record.tokenExpiresAt) + ms);

test('integration:absent-pane-resolves-request — a pane close answered with pane_not_found settles the request with a resolution naming the absent pane, records no failure, and the next launch is accepted', async () => {
  const { root } = await boundMaster();
  const calls: string[][] = [];
  const item = work();
  await launchReview(root, item, 'claude-reviewer', [], new Date().toISOString(), { run: herdrRun(calls, 'ok'), registerLaunch, probe: reviewProbe(), requestId: 'review-request' });
  const record: ReviewRecord = (await readReviewLedger(root)).reviews[0];
  // The session is still listed by Herdr (so nothing is forced), its token has expired, and its
  // pane was closed by hand before the reconcile got to it: Herdr answers the close pane_not_found.
  const agents = [{ name: record.agentName, pane_id: 'pane-review', agent_status: 'working' }];
  const settled = await reconcileReviews(root, await loadMasterConfig(root), { run: herdrRun(calls, 'absent'), observe: () => null, agents, now: afterExpiry(record) });
  const after = settled.reviews[0];
  assert.equal(after.state, 'expired', 'the absent pane satisfies the close, so the request reaches its terminal state');
  assert.ok(after.closedAt, 'the record is closed');
  assert.equal(after.closeFailure, undefined, 'an absent pane is not a close failure');
  assert.match(after.resolution!, /the reviewer token expired at/);
  assert.match(after.resolution!, /pane pane-review was already gone when the session was closed/);
  assert.deepEqual(calls.filter(args => args[0] === 'pane' && args[1] === 'close').at(-1), ['pane', 'close', 'pane-review']);
  // The settled request no longer holds the key: a new review launch for the same item proceeds.
  const next = await launchReview(root, item, 'claude-reviewer', [], new Date().toISOString(), { run: herdrRun(calls, 'ok'), registerLaunch, probe: reviewProbe(), requestId: 'review-request' });
  assert.equal(next.work, 'GY-127');
  assert.deepEqual((await readReviewLedger(root)).reviews.map(entry => entry.state), ['expired', 'pending']);
});

test('integration:absent-pane-resolves-request — a close failing for any other reason is still recorded as a failure and keeps the request pending while its session is reported', async () => {
  const { root } = await boundMaster();
  const calls: string[][] = [];
  await launchReview(root, work(), 'claude-reviewer', [], new Date().toISOString(), { run: herdrRun(calls, 'ok'), registerLaunch, probe: reviewProbe(), requestId: 'review-request' });
  const record: ReviewRecord = (await readReviewLedger(root)).reviews[0];
  const agents = [{ name: record.agentName, pane_id: 'pane-review', agent_status: 'working' }];
  const held = await reconcileReviews(root, await loadMasterConfig(root), { run: herdrRun(calls, 'broken'), observe: () => null, agents, now: afterExpiry(record) });
  assert.equal(held.reviews[0].state, 'pending');
  assert.match(held.reviews[0].closeFailure!, /Herdr could not close pane pane-review: herdr: connection reset/);
  assert.equal(held.reviews[0].closedAt, undefined);
  await assert.rejects(launchReview(root, work(), 'claude-reviewer', [], new Date().toISOString(), { run: herdrRun(calls, 'ok'), registerLaunch, probe: reviewProbe() }), /already pending/);
  // The classification itself: Herdr's code, or the code in a message, and nothing else.
  assert.equal(paneAlreadyGone(Object.assign(new Error('Herdr refused the operation'), { herdrCode: 'pane_not_found' })), true);
  assert.equal(paneAlreadyGone(new Error('Herdr refused the operation: pane_not_found')), true);
  assert.equal(paneAlreadyGone(new Error('Herdr still reports pane pane-review after close')), false);
  assert.equal(paneAlreadyGone(Object.assign(new Error('Herdr refused the operation'), { herdrCode: 'permission_denied' })), false);
});

test('integration:absent-pane-resolves-request — a producer request whose pane is already gone settles the same way', async () => {
  const { root } = await boundMaster();
  const now = new Date(), requested = new Date(now.getTime() - 3 * 3_600_000);
  const base: ProducerRecord = { id: randomUUID(), requestId: 'producer-request', attempt: 1, key: 'GY-127', pr: 127, sha: H, baseSha: B, policyRevision: 1, group: 'integration', proofs: ['integration:absent-pane-resolves-request'],
    profile: 'producer', principal: 'producer-1', agentName: 'proof-claude-1', pane: 'pane-proof', requestedAt: requested.toISOString(), expiresAt: new Date(requested.getTime() + 7_200_000).toISOString(),
    state: 'pending', outcome: { 'integration:absent-pane-resolves-request': 'missing' } } as ProducerRecord;
  await saveProducerLedger(root, { version: 1, producers: [base] } as Parameters<typeof saveProducerLedger>[1]);
  const agents = [{ name: 'proof-claude-1', pane_id: 'pane-proof', agent_status: 'working' }];
  const settled = await reconcileProducers(root, await loadMasterConfig(root), [work()], agents, { run: herdrRun([], 'absent'), now: () => now, reprompt: () => {} });
  const after = settled.producers[0];
  assert.equal(after.state, 'expired');
  assert.equal(after.closeFailure, undefined);
  assert.match(after.resolution!, /pane pane-proof was already gone/);
  assert.equal((await readProducerLedger(root)).producers[0].state, 'expired');
});

test('integration:expired-request-never-blocks — a request past its token expiry whose session Herdr no longer reports settles as expired within the bound, whatever its pane state, and a new launch for the item is accepted', async () => {
  const { root } = await boundMaster();
  const calls: string[][] = [];
  const item = work();
  await launchReview(root, item, 'claude-reviewer', [], new Date().toISOString(), { run: herdrRun(calls, 'ok'), registerLaunch, probe: reviewProbe(), requestId: 'review-request' });
  const record: ReviewRecord = (await readReviewLedger(root)).reviews[0];
  const config = await loadMasterConfig(root);
  // Before the token expires, a pane that cannot be closed and a session Herdr no longer reports
  // leave the request to the ordinary idle grace — nothing settles it early.
  const early = await reconcileReviews(root, config, { run: herdrRun(calls, 'broken'), observe: () => null, agents: [], now: () => new Date(Date.parse(record.tokenExpiresAt) - 60_000), retry: () => {} });
  assert.equal(early.reviews[0].state, 'pending');
  // The token has expired and Herdr lists no session: the very next pass inside the bound settles
  // the request as expired even though the pane close still fails, keeping that failure as attention.
  const settled = await reconcileReviews(root, config, { run: herdrRun(calls, 'broken'), observe: () => null, agents: [], now: afterExpiry(record, expiredRequestBoundMs - 1) });
  const after = settled.reviews[0];
  assert.equal(after.state, 'expired');
  assert.ok(after.closedAt && Date.parse(after.closedAt) - Date.parse(record.tokenExpiresAt) <= expiredRequestBoundMs, 'resolved within the bound of its expiry');
  assert.match(after.resolution!, /the reviewer token expired at/);
  assert.match(after.closeFailure!, /Herdr could not close pane pane-review/);
  // Nothing blocks the next launch for the same item.
  const next = await launchReview(root, item, 'claude-reviewer', [], new Date().toISOString(), { run: herdrRun(calls, 'ok'), registerLaunch, probe: reviewProbe(), requestId: 'review-request' });
  assert.equal(next.work, 'GY-127');
  assert.deepEqual((await readReviewLedger(root)).reviews.map(entry => entry.state), ['expired', 'pending']);
});
