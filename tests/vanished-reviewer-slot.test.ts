import { launchLegacyReview as launchReview } from './helpers/pending-review.js';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Work } from '../src/model.js';
import { loadMasterConfig } from '../src/master/config.js';
import { readReviewLedger, reconcileReviews, reviewIdleGraceMs } from '../src/reviewer.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { type DispatchEffects } from '../src/dispatch/effects.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { fleet, requested, starts } from './helpers/review-fleet.js';
import { registryFixture } from './helpers/registry-fixture.js';

// GY-1716: in the snake-v2 pilot GY-9 stayed in review for hours. Its reviewer session left Herdr
// without a verdict; the review ledger settled its record as failed, but the item's own session
// handle stayed `running` — a handle a dispatch request names is ended only by that request's answer
// (GY-1532), and the vanished session was the one meant to answer it — so the dispatcher counted the
// handle's agent name against the profile's only slot and the replacement review waited forever.

/** The item as the control plane serves it once the first launch registered its review session. */
function withReviewHandle(item: Work, host: string, pane: string, agentName: string, startedAt: string): Work {
  const review = item.autoDispatch!.review!;
  return { ...item, sessions: [{ id: review.id, kind: 'review', principal: 'graphyard-reviewer[bot]', epoch: null, runtime: 'claude', host, workspace: 'wC', tab: null, pane,
    agentName, role: 'review', head: review.sha, attach: null, transcript: null, subject: `${item.key} review`,
    startedAt, updatedAt: startedAt, endedAt: null, state: 'running', outcome: null, observed: 'working', observedAt: startedAt, missedReports: 0 }] } as Work;
}

async function launchedOnce() {
  const host = await fleet({ name: 'claude-reviewer', agentName: 'claude-reviewer', kind: 'claude', concurrency: 1 }, 'claude-reviewer');
  // The fleet's spare profile is removed: the automatic profile's one session is the role's only slot.
  const file = join(host.root, '.graphyard/master.json'), stored = JSON.parse(await readFile(file, 'utf8'));
  stored.reviewers = stored.reviewers.filter((profile: { name: string }) => profile.name === 'claude-reviewer');
  await writeFile(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
  const config = await loadMasterConfig(host.root);
  // GY-3030: the control-plane registry is the slot authority: one reviewer slot, and the dispatcher
  // reconciles this host's registry sessions against Herdr, ending one whose pane is gone.
  const registry = registryFixture(config.hostId!, ['claude'], ['reviewer'], 1);
  const effects = (items: () => Work[], current: () => MasterConfig, clock: () => number = Date.now): DispatchEffects => ({ ...host.effects(items, current),
    snapshot: async () => ({ work: items(), now: new Date(clock()).toISOString() }),
    launchReview: (work, request, profile, herdr, observedAt) => launchReview(host.root, work, profile.name, herdr, observedAt, { run: host.run, registerLaunch: host.registerLaunch, requestId: request.id, probe: registry.probe }),
    registry: () => registry.client.document(), endRegistrySession: (session, reason) => registry.client.end(session.id, reason) });
  const base = requested(1);
  const first = await runDispatchTick(config, emptyDispatchCursor(config), effects(() => [base], () => config), Date.now);
  assert.deepEqual(first.launched.map(entry => entry.work), ['GY-501']);
  const pane = host.agents[0].pane_id!, name = host.agents[0].name!;
  const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  return { host, config, registry, effects, item: withReviewHandle(base, config.hostId!, pane, name, startedAt), pane, name };
}

test('unit:vanished-reviewer-slot — a reviewer whose session vanished and whose record settled no longer holds the profile\'s slot, and the loop launches a replacement review', async () => {
  const { host, config, registry, effects, item, pane, name } = await launchedOnce();
  // The session leaves Herdr without posting a verdict.
  host.agents.splice(0, host.agents.length);
  // The review ledger marks it idle, then fails it once its idle grace has passed.
  await reconcileReviews(host.root, config, { run: host.run, work: [item], agents: [], observe: () => null, now: () => new Date() });
  await reconcileReviews(host.root, config, { run: host.run, work: [item], agents: [], observe: () => null, now: () => new Date(Date.now() + reviewIdleGraceMs + 1_000) });
  const settled = (await readReviewLedger(host.root)).reviews.find(record => record.key === 'GY-501')!;
  assert.equal(settled.state, 'failed', 'the vanished session is settled on the ledger');

  // The item still records the handle as running: its request is unanswered, so no fact ends it.
  assert.equal(item.sessions![0].state, 'running');
  // Past the attempt's retry wait, so only a slot could still hold the replacement back.
  const later = () => Date.now() + reviewIdleGraceMs + 15 * 60_000;
  // The vanished session's registry slot is still live: the first tick records its pane missing and
  // the request waits for the slot; the next tick ends that registry session and the replacement launches.
  const cursor = emptyDispatchCursor(config);
  const missed = await runDispatchTick(config, cursor, effects(() => [item], () => config, later), later);
  assert.deepEqual(missed.registryClosed, [], 'one missing listing ends nothing');
  assert.match(missed.waiting.find(entry => entry.kind === 'review')?.reason ?? '', /waits for a reviewer slot.*concurrency limit/);
  const tick = await runDispatchTick(config, cursor, effects(() => [item], () => config, later), later);
  assert.deepEqual(tick.registryClosed?.map(entry => [entry.work, entry.role, entry.pane]), [['GY-501', 'reviewer', pane]], 'the vanished session\'s registry slot is ended');
  assert.deepEqual(tick.waiting.filter(entry => entry.kind === 'review'), [], 'the request does not wait on the vanished session\'s slot');
  assert.deepEqual(tick.launched.map(entry => [entry.work, entry.profile]), [['GY-501', 'claude-reviewer']], 'a replacement review launches');
  assert.deepEqual(starts(host.calls), [name, `${name}-2`], 'on the name the vanished session held, as the request\'s second attempt');
  assert.notEqual(host.agents[0].pane_id, pane);
  const ledger = (await readReviewLedger(host.root)).reviews.filter(record => record.key === 'GY-501');
  assert.deepEqual(ledger.map(record => record.state), ['failed', 'pending'], 'the replacement is the request\'s next attempt');
  assert.deepEqual(registry.sessions().map(session => [session.work, session.endedAt ? 'ended' : 'live']), [['GY-501', 'ended'], ['GY-501', 'live']]);
});

test('unit:vanished-reviewer-slot — a live one is kept: a reviewer session Herdr still lists keeps the profile\'s slot, and no second review launches beside it', async () => {
  const { host, config, effects, item, name } = await launchedOnce();
  // Another request for a second item waits for the one slot the live session holds.
  const other = requested(2);
  const tick = await runDispatchTick(config, emptyDispatchCursor(config), effects(() => [item, other], () => config), Date.now);
  assert.deepEqual(tick.launched, [], 'nothing launches beside the live reviewer');
  assert.deepEqual(starts(host.calls), [name], 'the live session keeps its name');
  assert.deepEqual(tick.waiting.filter(entry => entry.kind === 'review').map(entry => entry.work), ['GY-502']);
  assert.equal((await readReviewLedger(host.root)).reviews.find(record => record.key === 'GY-501')!.state, 'pending');

  // A pending record whose session the runtime has not listed yet (a launch still starting) holds its slot too.
  host.agents.splice(0, host.agents.length);
  const unlisted = await runDispatchTick(config, emptyDispatchCursor(config), effects(() => [item, other], () => config), Date.now);
  assert.deepEqual(unlisted.launched, [], 'a pending record still holds the slot before its idle grace');
  assert.deepEqual(starts(host.calls), [name]);
});
