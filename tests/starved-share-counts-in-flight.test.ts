import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { gitRepo } from './helpers/git-repo.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { plannerCycleFixture } from './helpers/planner-fixture.js';
import { daemonStateSchema, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { isReadyOrReleasedUnclaimed, isReleasedInFlight, starvedShare } from '../src/daemon/supply-history.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
let engine: Engine, store: Store;
useTestStore('starved-share-counts-in-flight', { principals: [operator, worker] }, ctx => { ({ engine, store } = ctx); });

test('unit:starved-share-counts-in-flight — real released builds, reviews and trials feed the loop; hold and release remove and restore supply', async () => {
  const { root } = await gitRepo({ label: 'starved-share-root' });
  const items: Work[] = [];
  for (let i = 0; i < 6; i++) {
    let item = await lifecycle(engine, operator, {
      title: `Supply ${i}`, why: 'Keep the line fed.', simplest: 'One change.', type: 'chore',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:smoke'] }],
      policy: { checks: ['test'], review: true },
    }, { claim: worker, ...(i >= 2 ? { submit: {} } : {}) });
    if (i >= 2) {
      const sha = String(i).repeat(40);
      item = await engine.observe(item.id, item.revision, itemObservation(item, sha, 'b'.repeat(40), {
        checks: [], reviews: i >= 4 ? [{ reviewer: 'independent-reviewer', sha, state: 'APPROVED' }] : [],
      }));
    }
    items.push(item);
  }
  assert.deepEqual(items.map(item => item.stage), ['build', 'build', 'review', 'review', 'test', 'test']);
  const f = await plannerCycleFixture({ label: 'starved-share-counts-in-flight', withPlanner: false, allowLaunches: false });
  f.effects.snapshot = async () => ({ work: await store.list(), now: new Date(f.now()).toISOString() });
  f.effects.persist = state => writeDaemonState(f.config, state);
  async function reading(expected: number) {
    f.advance(1);
    await f.cycle();
    const saved = await readDaemonState(root, f.config);
    assert.equal(saved.supplyHistory.length, f.state.supplyHistory.length, 'cycle persists readings');
    if (!f.config.workers.length) assert.equal(saved.supplyHistory.at(-1)?.freeSlots, 0);
    for (const hours of [6, 24]) assert.equal(starvedShare(saved.supplyHistory.slice(-1), hours, f.now()), expected);
  }
  assert.equal((await store.list()).filter(item => isReadyOrReleasedUnclaimed(item, Date.now())).length, 0);
  assert.equal(isReleasedInFlight({ ...items[0], owner: 'person-1' }), false);
  await reading(0);
  for (const item of items.slice(2)) await engine.execute(operator, 'hold', item.id, { reason: 'Pause this supply' }, randomUUID());
  await reading(1);
  for (const item of items.slice(2)) await engine.execute(operator, 'ready', item.id, {}, randomUUID());
  await reading(0);
  f.config.workers = []; // Zero free slots must not hide a shortage.
  // A failed claim cannot manufacture more supply, and blocking a build removes it until unblocked.
  await assert.rejects(engine.execute({ id: 'other', role: 'worker' }, 'claim', items[0].id, {}, randomUUID()));
  await engine.execute(worker, 'blocked', items[0].id, { epoch: items[0].epoch, reason: 'Missing input' }, randomUUID());
  await engine.execute(operator, 'hold', items[2].id, { reason: 'Pause' }, randomUUID());
  await engine.execute(operator, 'hold', items[3].id, { reason: 'Pause' }, randomUUID());
  await reading(1);
  await engine.execute(operator, 'unblock', items[0].id, { reason: 'Input restored' }, randomUUID());
  await reading(0); // Exactly four is sufficient, even without free builder slots.
});

// Old deployed history has only dispatch counts; it cannot recover in-flight supply.
test('unit:starved-share-counts-in-flight — legacy dispatch-only readings are readable but never mixed into the new share', () => {
  const now = Date.now();
  const legacy = { at: new Date(now).toISOString(), ready: 0, freeSlots: 8 };
  const state = daemonStateSchema.parse({ version: 1, url: 'http://localhost', repository: 'owner/project', supplyHistory: [legacy] });
  for (const hours of [6, 24]) {
    assert.equal(starvedShare(state.supplyHistory, hours, now), null);
    assert.equal(starvedShare([...state.supplyHistory, { ...legacy, inFlight: 6 }], hours, now), 0);
    assert.equal(starvedShare([...state.supplyHistory, { ...legacy, inFlight: 2, freeSlots: 0 }], hours, now), 1);
  }
});
