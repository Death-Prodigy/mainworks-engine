import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchSort, dispatchStarvationMs } from '../src/coordination.js';
import { recordRework, recordSubmission } from '../src/pipeline-speed.js';
import { coordinationWork } from '../src/server/work-view.js';
import type { Work } from '../src/model.js';
import { dispatchWorkItem } from './helpers/dispatch-fixture.js';

// GY-1891: dispatch finishes before it starts — an item returning for rework is offered before a
// never-attempted item of the same priority. A rework has already been built and reviewed once and
// is the nearest thing to a merge; holding it while fresh work starts raises work in progress and
// delays merges. `dispatchSort` — the order the loop's dispatch step offers — ranks an item that
// already carries a submitted attempt (a standing submission, or one its pipeline timeline still records) ahead of the starvation, hot-file and scope keys within
// one priority; an attempt that ended without submitting is not a rework and keeps the fresh
// order. Priority still decides first, and within each group the existing order stands unchanged.
const clock = Date.parse('2030-01-01T00:00:00Z');
const iso = (offsetMs: number) => new Date(clock + offsetMs).toISOString();
const hotFile = 'src/daemon/cycle-sessions.ts';

const work = (key: string, overrides: Partial<Work> = {}) =>
  dispatchWorkItem(key, { criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:x'] }], createdAt: iso(-3_600_000), updatedAt: iso(0), stageEnteredAt: iso(0), ...overrides });
/** A delivered item reopened for rework after its merge was reverted (the retired candidate revert did this). */
function reopenReverted(work: Work, now: Date) {
  recordRework(work, now);
  work.stage = 'ready'; work.stageEnteredAt = now.toISOString();
  delete work.delivery;
  work.submission = null; work.candidate = null; work.observation = null;
  work.mergeAuthorization = null; work.mergeExecution = null;
  work.reworkRequested = false;
}
/** A returned rework: the earlier attempt's submission stands, sent back for a new claim. */
const rework = (key: string, plannedFiles: string[], overrides: Partial<Work> = {}) =>
  work(key, { stage: 'build', submission: { epoch: 1, pr: 7 }, reworkRequested: true, ...overrides });
/** A retry: an earlier attempt ended without submitting, so the pipeline records only the ended attempt. */
const retried = (key: string, plannedFiles: string[], overrides: Partial<Work> = {}) =>
  work(key, { pipeline: { attempts: [{ epoch: 1, owner: `${key}-worker`, claimedAt: iso(-7_200_000), endedAt: iso(-3_600_000), end: 'expired' }], submittedAt: null, resubmittedAt: null, reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } }, ...overrides });
/** Submitted once: the pipeline still records the submission though no standing submission object remains. */
const submittedOnce = (key: string, plannedFiles: string[], overrides: Partial<Work> = {}) =>
  work(key, { pipeline: { attempts: [{ epoch: 1, owner: `${key}-worker`, claimedAt: iso(-7_200_000), endedAt: iso(-3_600_000), end: 'submitted' }], submittedAt: iso(-3_600_000), resubmittedAt: iso(-3_600_000), reworkRounds: 1, interventions: { blocked: 0, requirements: 0 } }, ...overrides });

test('unit:dispatch-reworks-before-fresh-items — dispatchSort offers every same-priority item with a submitted attempt before every item without one, whatever their scope, heat or wait; within each group the existing order stands', () => {
  const heat = new Set([hotFile]);
  // The submitted pair: a returned rework that is broad, hot and only just sent back, and an item
  // whose standing submission is gone but whose pipeline still records one — the old keys would
  // put either behind every fresh item regardless.
  const narrowSubmittedOnce = submittedOnce('GY-submittedOnce', ['docs/one.md'], { createdAt: iso(-30 * 60_000), stageEnteredAt: iso(-30 * 60_000) });
  const broadHotRework = rework('GY-reworkBroad', ['src/', 'tests/', hotFile], { createdAt: iso(-2 * 60_000), stageEnteredAt: iso(-60_000) });
  // The fresh four in the old keys' order: one starving and narrow, then a narrow retry whose
  // earlier attempt ended without submitting (a lapsed lease is a retry, not a rework), then a
  // cold item, then one just created — a never-submitted attempt keeps this existing-order place.
  const starvingFresh = work('GY-starvingFresh', { createdAt: iso(-2 * dispatchStarvationMs), stageEnteredAt: iso(-2 * dispatchStarvationMs) });
  const expiredRetry = retried('GY-retryExpired', ['docs/one.md'], { createdAt: iso(-30 * 60_000), stageEnteredAt: iso(-30 * 60_000) });
  const coldFresh = work('GY-coldFresh', { createdAt: iso(-25 * 60_000), stageEnteredAt: iso(-25 * 60_000) });
  const newFresh = work('GY-newFresh', { createdAt: iso(-60_000), stageEnteredAt: iso(-60_000) });
  const mixed = [newFresh, broadHotRework, starvingFresh, expiredRetry, coldFresh, narrowSubmittedOnce];
  assert.deepEqual(dispatchSort(mixed, heat, clock).map(item => item.key),
    ['GY-submittedOnce', 'GY-reworkBroad', 'GY-starvingFresh', 'GY-retryExpired', 'GY-coldFresh', 'GY-newFresh'],
    'both submitted items precede every never-submitted one — the rework is broad, hot and newest, the starving fresh item has waited two bounds — and each group keeps the old order');
  assert.ok(dispatchSort([broadHotRework, starvingFresh], heat, clock)[0] === broadHotRework, 'a broad, hot, just-returned rework is still offered before a starving fresh item: the submitted-attempt key outranks wait');
  assert.ok(dispatchSort([starvingFresh, expiredRetry], new Set(), clock)[0] === starvingFresh, 'an attempt that ended without submitting is not a rework: the expired retry keeps its existing-order place behind a starving fresh item');
  assert.ok(dispatchSort([newFresh, narrowSubmittedOnce], new Set())[0] === narrowSubmittedOnce, 'the key holds without a clock or heat, as the empty defaults give the cold order');
  // The loop sorts the coordination view, which strips `pipeline`: a delivery a candidate
  // revert reopened has no standing submission there, yet still ranks as submitted.
  const reverted = work('GY-reverted', { createdAt: iso(-60_000), stageEnteredAt: iso(-60_000), stage: 'done', submission: { epoch: 1, pr: 9 }, delivery: { mergeSha: 'abc123' } as Work['delivery'] });
  recordSubmission(reverted, 1, new Date(clock - 120_000));
  reopenReverted(reverted, new Date(clock - 60_000));
  const view = [reverted, starvingFresh, expiredRetry].map(item => coordinationWork(structuredClone(item), { evidence: 0, dispatchHistory: 0, queueHistory: 0, actionHistory: 0, sessions: 0 }));
  assert.ok(view.every(item => item.pipeline === undefined) && view[0].submission === null, 'the coordination view carries neither the timeline nor a standing submission');
  assert.deepEqual(dispatchSort(view, heat, clock).map(item => item.key), ['GY-reverted', 'GY-starvingFresh', 'GY-retryExpired'],
    'over the coordination view the loop reads, a reverted, reopened item still precedes never-submitted work, and those keep the existing order');
});

test('unit:dispatch-rework-first-keeps-priority — a higher-priority fresh item still ranks before a lower-priority rework, and a starving fresh item still ranks before a non-starving fresh one', () => {
  // The fresh item is the broader scope, so only priority can decide the pair.
  const broadFresh = work('GY-freshP0', { priority: 0, createdAt: iso(-60_000), stageEnteredAt: iso(-60_000) });
  const narrowRework = rework('GY-reworkP1', ['docs/one.md'], { priority: 1 });
  assert.deepEqual(dispatchSort([narrowRework, broadFresh], new Set(), clock).map(item => item.key), ['GY-freshP0', 'GY-reworkP1'],
    'priority still decides first: a P0 fresh item outranks a P1 rework even across a broader scope');
  const starvingFresh = work('GY-starvingFresh', { createdAt: iso(-2 * dispatchStarvationMs), stageEnteredAt: iso(-2 * dispatchStarvationMs) });
  const newFresh = work('GY-newFresh', { createdAt: iso(-60_000), stageEnteredAt: iso(-60_000) });
  assert.deepEqual(dispatchSort([newFresh, starvingFresh], new Set(), clock).map(item => item.key), ['GY-starvingFresh', 'GY-newFresh'],
    `among never-attempted items the starvation rule stands: past dispatchStarvationMs (${dispatchStarvationMs}ms) still offers first`);
});
