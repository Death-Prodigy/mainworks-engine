import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refusedBodyDetail } from '../src/daemon/effects.js';
import { duplicateTitleCode, RefusedResponse } from '../src/model/refusal.js';
import type { Principal } from '../src/model.js';
import { api, apiOk } from './helpers/api.js';
import { makeWork, plannerCycleFixture, plannerMasterStatus } from './helpers/planner-fixture.js';
import { useTestStore } from './helpers/test-store.js';

const proof = 'unit:planner-empty-run-reason';
const start = Date.parse('2026-12-02T04:08:00Z');
const repository = 'owner/planner-empty-run-reason';

const admin: Principal = { id: 'operator', role: 'admin' };
const token = `planner-empty-run-${'p'.repeat(40)}`;
let url = '';
useTestStore('planner-empty-run', { repository, principals: [admin], credentials: [{ ...admin, token }] }, ctx => { url = ctx.url; });

const proposal = (title: string) => ({ title, why: 'Feeds idle builders.', simplest: 'A small change.' });
const item = (title: string, why: string, simplest: string) => ({ title, why, simplest, type: 'feature', priority: 2, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });

test(`${proof} — a run whose every proposal duplicates an open item records how many duplicate exclusion dropped, and a later run still files its one new draft`, async () => {
  const slow = await apiOk(url, token, 'work', { body: item('Speed up slow trial test A', 'Cuts merge trial wait for every PR.', 'Split the slow test fixture.') });
  const baseMoved = await apiOk(url, token, 'work', { body: item('Reduce base-moved rework', 'Improves first-pass yield for builders.', 'Auto-sync before the trial starts.') });
  const refused: { status: number; body: any }[] = [];
  const f = await plannerCycleFixture({
    label: 'planner-empty-run-reason',
    repository,
    start,
    workers: 4,
    work: [makeWork(slow.key, { title: slow.title, stage: 'build', ready: false })],
    workSnapshot: true,
    growingSourceFiles: async () => [],
    plannerOutput: pass => JSON.stringify(pass === 1 ? [proposal(slow.title), proposal(`  ${baseMoved.title.toUpperCase()}  `)] : [proposal(baseMoved.title), proposal('Fix flaky review timeout')]),
    createWork: async (payload, key) => {
      const response = await api(url, token, 'work', { body: payload, key });
      if (response.status >= 300) {
        refused.push(response);
        throw new RefusedResponse(`Mainworks refused work (${response.status}): ${refusedBodyDetail(response.body)}`, response.status, response.body);
      }
      return response.body;
    },
  });

  await f.cycle();
  assert.equal(f.prompts.length, 1, 'the planner ran once with one item open');
  assert.equal(f.createdPayloads.length, 2, 'the model proposed two drafts');
  assert.deepEqual(refused.map(entry => [entry.status, entry.body.code]), [[409, duplicateTitleCode], [409, duplicateTitleCode]], 'the control plane refused each proposal as a duplicate of an open item');
  assert.equal(f.state.planner?.failures, 0, 'a run whose proposals were all duplicates is not a failure');
  assert.equal(f.state.planner?.result, 'Filed 0 draft(s): 2 proposals dropped as duplicates of open items');
  assert.equal((await plannerMasterStatus(f.config, f.state, f.work())).planner.lastRun?.result, f.state.planner?.result, 'master status shows the cause');

  f.advance(31);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'the planner ran again after the 30-minute cooldown');
  assert.equal(refused.length, 3, 'the second run met one duplicate refusal');
  assert.equal(f.state.planner?.failures, 0, 'a duplicate among new drafts is not a failure');
  const result = f.state.planner?.result ?? '';
  assert.match(result, /^Filed 1 draft\(s\): (GY-\d+) \(1 more proposal dropped as duplicates of open items\)$/, `the result names the filed draft and the dropped duplicate, got: ${result}`);
  const draft = await apiOk(url, token, `work/${result.match(/GY-\d+/)![0]}`);
  assert.equal(draft.title, 'Fix flaky review timeout');
  assert.equal(draft.origin, 'planner');
  assert.deepEqual(draft.criteria, [], 'the Lead still writes the criteria');
});

test(`${proof} — a run with an empty reply and a run that fails without output each record their cause, shown in master status`, async () => {
  const failure = 'claude exited with code 1: Invalid API key';
  const f = await plannerCycleFixture({
    label: 'planner-empty-run-reason',
    repository,
    start,
    workers: 4,
    workSnapshot: true,
    growingSourceFiles: async () => [],
    plannerOutput: pass => {
      if (pass === 2) throw new Error(failure);
      return '';
    },
  });

  await f.cycle();
  assert.equal(f.prompts.length, 1, 'the planner ran once');
  assert.equal(f.createdPayloads.length, 0, 'an empty reply files nothing');
  assert.equal(f.state.planner?.result, 'Filed 0 draft(s): the reply was empty');
  assert.equal((await plannerMasterStatus(f.config, f.state, f.work())).planner.lastRun?.result, f.state.planner?.result, 'master status shows the cause');

  f.advance(31);
  await f.cycle();
  assert.equal(f.prompts.length, 2, 'the planner ran again after the 30-minute cooldown');
  assert.equal(f.state.planner?.result, `Filed 0 draft(s): the run failed: ${failure}`);
  assert.equal((await plannerMasterStatus(f.config, f.state, f.work())).planner.lastRun?.result, f.state.planner?.result, 'master status shows the cause');
});
