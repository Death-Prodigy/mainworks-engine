import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerCycleFixture } from './helpers/planner-fixture.js';

const proof = 'unit:planner-first-failure-short-backoff';
const start = Date.parse('2026-12-02T09:50:00Z');
const minute = 60_000;
const hour = 60 * minute;

test(`${proof} — one planner failure backs off 30 minutes, repeated consecutive failures keep 4h/8h backoff, and a success resets back to 30m`, async () => {
  let pass = 0;
  let shouldFail = true;
  const filed: string[] = [];

  const f = await plannerCycleFixture({
    label: 'planner-first-failure-short-backoff',
    repository: 'owner/planner-first-failure-short-backoff',
    start,
    workers: 4,
    work: [],
    brief: 'Keep builders fed.',
    plannerOutput: () => {
      pass += 1;
      return JSON.stringify([
        { title: `Planner draft ${pass}`, why: 'Keeps builders fed.', simplest: 'Smallest change.' },
      ]);
    },
    createWork: async () => {
      if (shouldFail) throw new Error('Simulated planner create failure');
      const key = `GY-${4700 + pass}`;
      filed.push(key);
      return { key };
    },
  });

  // 1. First failure: sets failures=1 and nextAt 30 minutes from now (not 2 hours).
  await f.cycle();
  assert.equal(pass, 1, 'initial planner run launches on empty board');
  assert.equal(f.state.planner?.failures, 1);
  assert.equal(Date.parse(f.state.planner?.nextAt ?? '') - f.now(), 30 * minute, 'first failure backs off 30 minutes');

  // 29 minutes later: still within 30-minute backoff.
  f.advance(29);
  await f.cycle();
  assert.equal(pass, 1, 'does not relaunch at 29 minutes after first failure');

  // 30 minutes later: retries and fails a second consecutive time -> 4-hour backoff.
  f.advance(1);
  await f.cycle();
  assert.equal(pass, 2, 'retries at 30 minutes after first failure');
  assert.equal(f.state.planner?.failures, 2);
  assert.equal(Date.parse(f.state.planner?.nextAt ?? '') - f.now(), 4 * hour, 'second consecutive failure backs off 4 hours');

  // 30 minutes and 239 minutes after second failure: still within 4-hour backoff.
  f.advance(30);
  await f.cycle();
  f.advance(209);
  await f.cycle();
  assert.equal(pass, 2, 'does not relaunch during 4-hour backoff after second failure');

  // At 240 minutes (4 hours): retries and fails a third consecutive time -> 8-hour backoff.
  f.advance(1);
  await f.cycle();
  assert.equal(pass, 3, 'retries at 4 hours after second failure');
  assert.equal(f.state.planner?.failures, 3);
  assert.equal(Date.parse(f.state.planner?.nextAt ?? '') - f.now(), 8 * hour, 'third consecutive failure backs off 8 hours');

  // 479 minutes after third failure: still within 8-hour backoff.
  f.advance(479);
  await f.cycle();
  assert.equal(pass, 3, 'does not relaunch during 8-hour backoff after third failure');

  // At 480 minutes (8 hours): succeeds, resetting failures to 0 and clearing nextAt.
  shouldFail = false;
  f.advance(1);
  await f.cycle();
  assert.equal(pass, 4, 'retries at 8 hours after third failure');
  assert.equal(f.state.planner?.failures, 0, 'success resets consecutive failures');
  assert.equal(f.state.planner?.nextAt, null, 'success clears nextAt');
  assert.equal(filed.length, 1, 'successful retry files its draft');

  // After success resets failures, the next single failure uses the 30-minute backoff again.
  shouldFail = true;
  f.setWork([]);
  f.advance(35);
  await f.cycle();
  assert.equal(pass, 5, 'launches again after empty-board cooldown');
  assert.equal(f.state.planner?.failures, 1);
  assert.equal(Date.parse(f.state.planner?.nextAt ?? '') - f.now(), 30 * minute, 'first failure after a success backs off 30 minutes again');
});
