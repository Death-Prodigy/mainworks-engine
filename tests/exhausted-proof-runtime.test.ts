import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Work } from '../src/model.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { exhaustedProofRework, type ExhaustedProof } from '../src/daemon/rework.js';
import { describeAttempts, instantExitReason, isUnactedProducerAttempt, unactedProducerAttempts } from '../src/dispatch/attempts.js';
import { dispatchFailureLimit, emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { type DispatchEffects } from '../src/dispatch/effects.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';

// GY-1153: Producer attempts that never started (runtime quota, trust prompt, busy profiles)
// do not spend a request on a healthy account.
// AC-1: unit:never-started-producers-request-no-rework

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const H = sha40('a1'), B = sha40('b1');
const at = '2026-10-03T11:27:00.000Z';
const clock = Date.parse(at);
const iso = (offsetMs: number) => new Date(clock + offsetMs).toISOString();

function work(overrides: Partial<Work> = {}): Work {
  const candidate = { sha: H, baseSha: B, pr: 1127, branch: 'graphyard/gy-1127-1', author: 'implementer' };
  return workFixture({ id: 'work-1127', key: 'GY-1127', title: 'Producer runtime exhaustion', type: 'bug', priority: 0, criteria: [{ id: 'AC-1', text: 'Producer runtime notice', proofs: ['unit:never-started-producers-request-no-rework'] }],
    stage: 'review', revision: 7, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1, candidate, submission: { epoch: 1, pr: 1127 },
    observation: observationFixture(candidate), gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }], ...overrides });
}

/**
 * An item holding a unit producer request for `proof`. Since GY-1235 the reconciler opens none
 * (proofs gate nothing), so the request is the one a record raised before then still holds; the
 * reconciler keeps it while its proof is unproven, and the dispatch tick and the loop still settle it.
 */
const requested = (proof: string) => {
  const item = work({ criteria: [{ id: 'AC-1', text: 'Criteria', proofs: [proof] }] });
  item.autoDispatch = { review: null, history: [], producers: [{ id: `producer-unit-${proof}`, kind: 'producer', group: 'unit', proofs: [proof], sha: H, baseSha: B, policyRevision: 1, pr: 1127,
    requestedAt: iso(-7_300_000), reason: `${proof} has no trusted evidence on ${H.slice(0, 12)}`, state: 'requested' }] };
  reconcileAutoDispatch(item, [item], new Date(clock));
  assert.equal(item.autoDispatch.producers.length, 1, 'the reconciler keeps the retained request');
  return item;
};

function masterConfig(credentialFile: string, producers: MasterConfig['producers'] = []): MasterConfig {
  return masterConfigSchema.parse({
    version: 1, url: 'https://graphyard.example', credentialFile, cliPath: launcher, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project',
    autoMerge: true, workers: [],
    producers: producers.length ? producers : [{ name: 'agy', principal: 'proof-runner', agentName: 'produce-agy', kind: 'agy', credentialFile: join(credentialFile, '..', 'agy.token') }],
  });
}

function dispatchEffects(items: () => Work[], log: string[], producers: any[]): DispatchEffects {
  return {
    snapshot: async () => ({ work: items(), now: new Date(clock).toISOString() }),
    agents: () => [],
    credentials: async profiles => Object.fromEntries(profiles.map(profile => [profile.name, { available: true, reason: null }])),
    reconcileReviews: async () => ({ reviews: [] }),
    reconcileProducers: async () => ({ producers }),
    launchReview: async () => {},
    launchProducer: async (item, request, profile) => { log.push(`producer:${item.key}:${request.group}:${profile.name}`); producers.push({ requestId: request.id, state: 'pending', requestedAt: iso(0), profile: profile.name, agentName: profile.agentName }); },
    persist: async () => {},
  };
}

test('unit:never-started-producers-request-no-rework — replays GY-1127\'s three never-started attempts and asserts no rework is requested and the request is relaunched on a healthy account', async () => {
  const root = await temporaryDirectory('exhausted-proof-runtime-unstarted');
  const token = join(root, 'coordinator.token');
  await writeFile(token, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const agyToken = join(root, 'agy.token');
  await writeFile(agyToken, 'agy-token-'.padEnd(40, 'x'), { mode: 0o600 });

  const config = masterConfig(token);
  const item = requested('unit:never-started-producers-request-no-rework');
  const unit = item.autoDispatch!.producers.find(request => request.group === 'unit')!;
  assert.ok(unit, 'unit proof group is requested');

  // Replay GY-1127's three never-started producer attempts
  const failed = [1, 2, 3].map(attempt => ({
    requestId: unit.id,
    state: 'failed',
    attempt,
    profile: 'agy',
    requestedAt: iso(-7_200_000 + attempt * 60_000),
    closedAt: iso(-3_600_000 + attempt * 60_000),
    resolution: 'never started: the session took up neither its request nor the re-prompt',
  }));

  const log: string[] = [], cursor = emptyDispatchCursor(config);
  await runDispatchTick(config, cursor, dispatchEffects(() => [item], log, failed), () => clock);
  assert.ok(!log.some(entry => entry.includes(':unit:')), 'no fourth run launched on exhausted agy');

  const abandoned = cursor.abandoned[unit.id];
  assert.ok(abandoned, 'unit request is abandoned in cursor');
  assert.equal(abandoned?.group, 'unit');

  // Relaunch the request once an eligible producer account exists
  const healthyToken = join(root, 'claude-healthy.token');
  await writeFile(healthyToken, 'token-claude-'.padEnd(40, 'x'), { mode: 0o600 });
  const configWithHealthy = masterConfigSchema.parse({
    ...config,
    producers: [
      ...config.producers,
      { name: 'claude-healthy', principal: 'proof-runner', agentName: 'produce-claude', kind: 'claude', credentialFile: healthyToken },
    ],
  });

  const relaunchLog: string[] = [];
  await runDispatchTick(configWithHealthy, cursor, dispatchEffects(() => [item], relaunchLog, failed), () => clock + 3_000);
  assert.deepEqual(relaunchLog.filter(entry => entry.includes(':unit:')), ['producer:GY-1127:unit:claude-healthy'], 'request is relaunched on a healthy account');
  assert.equal(cursor.abandoned[unit.id], undefined, 'cursor abandoned entry cleared on relaunch');
});

test('GY-1153 review follow-ups — a sole profile keeps its unstarted retries, mid-run limits still count as acted', async () => {
  const root = await temporaryDirectory('exhausted-proof-runtime-followups');
  const token = join(root, 'coordinator.token');
  await writeFile(token, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
  await writeFile(join(root, 'agy.token'), 'agy-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const config = masterConfig(token);
  const item = requested('unit:never-started-producers-request-no-rework');
  const unit = item.autoDispatch!.producers.find(request => request.group === 'unit')!;

  // One never-started attempt on the only producer profile: the request is not spent, so the next
  // attempt launches on that same profile rather than waiting on it as busy.
  const once = [{ requestId: unit.id, state: 'failed', attempt: 1, profile: 'agy', requestedAt: iso(-3_600_000), closedAt: iso(-3_000_000),
    resolution: 'never started: the session took up neither its request nor the re-prompt' }];
  const log: string[] = [], cursor = emptyDispatchCursor(config);
  await runDispatchTick(config, cursor, dispatchEffects(() => [item], log, once), () => clock);
  assert.deepEqual(log.filter(entry => entry.includes(':unit:')), ['producer:GY-1127:unit:agy'], 'the sole profile retries an unstarted attempt');
  assert.equal(cursor.abandoned[unit.id], undefined);

  // A session that acted and quoted a quota or rate limit in its last words acted.
  assert.equal(isUnactedProducerAttempt('the headless run ended (exit: rate limit reached, quota exceeded) without trusted evidence for unit:a (missing)'), false);
  assert.equal(isUnactedProducerAttempt('attempt 2 on agy: failed — the headless run ended (exit: provider limit notice) without trusted evidence for unit:a (missing)'), false);
  assert.equal(isUnactedProducerAttempt('attempt 1 on agy: failed — never started: the session left Herdr without acting on its request'), true);
  assert.equal(isUnactedProducerAttempt('the headless run could not start: spawn agy ENOENT'), true);
});

test('GY-1227 review follow-ups — shared unacted wording, unacknowledged sessions, empty attempts, settled-path profiles and a recovered sole profile', async () => {
  // An expired session that recorded no resolution and was never acknowledged acted on nothing; one acknowledged acted.
  const unacknowledged = describeAttempts([{ requestId: 'r', state: 'expired', requestedAt: at, profile: 'agy' }], 'r');
  assert.match(unacknowledged[0], /never acknowledged/);
  assert.equal(unactedProducerAttempts(unacknowledged), true);
  assert.equal(unactedProducerAttempts(describeAttempts([{ requestId: 'r', state: 'expired', requestedAt: at, profile: 'agy', acknowledgedAt: at }], 'r')), false);
  // The instant-exit refusal is read through the constant its error is built from.
  assert.equal(isUnactedProducerAttempt(`${instantExitReason} on its provider's limit notice: usage limit`), true);

  // A spent entry with no recorded attempt is acted in both the escalation and the rework.
  const empty: ExhaustedProof = { requestId: 'r', work: 'GY-1127', sha: H, group: 'unit', proofs: ['unit:a'], attempts: [], reason: 'spent' };
  assert.equal(unactedProducerAttempts([]), false);
  assert.ok(exhaustedProofRework(work(), [empty]), 'the rework the escalation announced is delivered');

  const root = await temporaryDirectory('exhausted-proof-runtime-gy1227');
  const token = join(root, 'coordinator.token');
  await writeFile(token, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const profile = (name: string) => ({ name, principal: `proof-${name}`, agentName: `produce-${name}`, kind: 'agy' as const, credentialFile: join(root, `${name}.token`) }) as MasterConfig['producers'][number];
  for (const name of ['agy', 'claude-b', 'claude-c']) await writeFile(join(root, `${name}.token`), `${name}-token-`.padEnd(40, 'x'), { mode: 0o600 });

  // Settled at the limit: the relaunch is held to the untried profile, and a refusal there does not fail over onto a tried one.
  const three = masterConfig(token, [profile('agy'), profile('claude-b'), profile('claude-c')]);
  const item = requested('unit:never-started-producers-request-no-rework');
  const unit = item.autoDispatch!.producers.find(request => request.group === 'unit')!;
  const settled = Array.from({ length: dispatchFailureLimit }, (_, index) => ({ requestId: unit.id, attempt: index + 1, profile: index === dispatchFailureLimit - 1 ? 'claude-b' : 'agy',
    state: index === dispatchFailureLimit - 1 ? 'cancelled' : 'failed', requestedAt: iso(-7_200_000 + index * 60_000), closedAt: iso(-3_600_000 + index * 60_000), resolution: 'launch refused: the pane could not be created' }));
  const tried: string[] = [], effects = dispatchEffects(() => [item], [], settled);
  effects.launchProducer = async (_item, _request, candidate) => { tried.push(candidate.name); throw Object.assign(new Error(`${candidate.name} has no account`), { accountsExhausted: true }); };
  await runDispatchTick(three, emptyDispatchCursor(three), effects, () => clock);
  assert.deepEqual(tried, ['claude-c'], 'the settled-path relaunch only tries the profile no attempt ran on');

  // A sole profile whose attempts exited at launch on its account's limit notice is relaunched on once its credential is available again.
  const sole = masterConfig(token, [profile('agy')]);
  const limited = [1, 2, 3, 4].map(attempt => ({ requestId: unit.id, attempt, profile: 'agy', state: 'failed', requestedAt: iso(-7_200_000 + attempt * 60_000), closedAt: iso(-3_600_000 + attempt * 60_000),
    resolution: `${instantExitReason} on its provider's limit notice: usage limit reached` }));
  const log: string[] = [], cursor = emptyDispatchCursor(sole);
  await runDispatchTick(sole, cursor, dispatchEffects(() => [item], log, limited), () => clock);
  assert.deepEqual(log.filter(entry => entry.includes(':unit:')), ['producer:GY-1127:unit:agy'], 'the recovered sole profile is relaunched on');
  // Once: a further attempt on it after the request was spent leaves the request to the master.
  const again = [...limited, { ...limited[3], attempt: 5, requestedAt: iso(-60_000), closedAt: iso(-30_000) }];
  const later: string[] = [], next = emptyDispatchCursor(sole);
  await runDispatchTick(sole, next, dispatchEffects(() => [item], later, again), () => clock);
  assert.deepEqual(later.filter(entry => entry.includes(':unit:')), [], 'the recovered profile is relaunched on once');
  assert.ok(next.abandoned[unit.id], 'the request is raised to the master after its one recovered relaunch');
});
