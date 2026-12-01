import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { batchGateStep, gateStallKey, gateStartStallMs } from '../src/daemon/cycle-batch-gate.js';
import { runCycle } from '../src/daemon/cycle.js';
import { heavyTrial, mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { acquireVerificationSlot, declarationSlot, gateSlot, heldSlots, readHeavyDrain, requestHeavyDrain, resumeHeavyDrain } from '../src/master/verification-slots.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { until } from './helpers/until.js';
import { gateWorld, iso, passingTrial as passing } from './helpers/gate-world.js';

// GY-3450: the gate on e27e5826 ran four times with zero check results: its checks queued for the
// host's two heavy-job slots behind item merge trials and worker verifications, and a drain stopped
// new gate runs. The gate now has a reserved slot item work never takes, a drain never stops it, and
// a gate whose checks have not started in five minutes raises the stall alarm naming the holders.

const repository = 'owner/project';
const start = Date.parse('2030-05-01T00:00:00Z');
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const holders = (directory: string) => heldSlots(directory).filter(entry => entry.slot < declarationSlot).map(entry => entry.owner?.label).sort();

/** A main with a verified base and one merge past it, a host budget of two in the test's own directory, and a loop whose gate launches its checks detached. */
async function world(t: TestContext, label: string, verdict: () => Promise<MergeTrialRun> = async () => passing) {
  const yard = await gateWorld(label, { start, slots: { t, limit: 2 } }), { slots } = yard;
  let checks = 0;
  const reads = yard.reads({
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async () => { throw new Error('every trial runs detached'); },
    ensureTrialImage: async () => {},
    launchTrialRun: request => ({ directory: join(yard.base, 'runs', request.key), mergeSha: request.mergeSha, trial: () => { checks++; return verdict(); }, detach: () => {}, cancel: () => {} }),
    adoptTrialRun: async () => null,
    drain: () => readHeavyDrain(slots),
    gate: { root: yard.coordinator, repository, slots: join(yard.base, 'trial-slots') },
  });
  const cycle = yard.cycle(reads);
  return { ...yard, reads, state: cycle.state, cycle, checks: () => checks, verified: () => yard.record()?.verified };
}

/** An item heavy job (a merge trial) that runs until `finish`. */
function itemJob(key: string) {
  let started = false, finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  const done = heavyTrial(key, undefined, undefined, async () => { started = true; await running; });
  return { started: () => started, finish: () => { finish(); return done; } };
}

test('integration:gate-reserved-slot — with both ordinary slots held by item work, the gate check starts at once in the reserved slot under a drain; item work never takes the reserved slot; a gate whose checks have not started in 5 minutes raises the stall alarm naming the holders', { timeout: 120_000 }, async t => {
  // Both ordinary slots held by a merge trial and a worker verification, and a drain set: the gate runs and verifies.
  {
    let during: (string | undefined)[] = [];
    const yard = await world(t, 'reserved-gate', async () => { during = holders(yard.slots); return passing; });
    const trial = await acquireVerificationSlot({ directory: yard.slots, label: 'test merge GY-1' });
    const verification = await acquireVerificationSlot({ directory: yard.slots, label: 'worker verification GY-2' });
    requestHeavyDrain(yard.slots, 'quiet window', 'graphyard-master');
    const started = Date.now();
    const step = await batchGateStep(yard.cycle);
    assert.ok(step?.gate, 'a drain does not stop the gate run');
    await step.gate;
    assert.ok(Date.now() - started < 5_000, 'the gate check did not wait for a slot');
    assert.deepEqual(during, ['test merge GY-1', 'test merge batch-gate', 'worker verification GY-2'], 'the gate check runs beside both ordinary holders');
    assert.ok(heldSlots(yard.slots).some(entry => entry.slot === gateSlot) === false, 'the reserved slot is free again');
    assert.equal(yard.verified(), yard.tip, 'the gate verified main');
    assert.equal(yard.checks(), 1);

    // Item work never takes the reserved slot: with the drain lifted and the reserved slot free, a third item trial waits.
    resumeHeavyDrain(yard.slots);
    const third = itemJob('GY-3');
    await sleep(1_500);
    assert.equal(third.started(), false, 'an item merge trial does not take the reserved slot');
    assert.ok(!heldSlots(yard.slots).some(entry => entry.slot === gateSlot));
    trial.release();
    await until(third.started, 'the item trial takes the freed ordinary slot');
    await third.finish();
    verification.release();
  }

  // Every slot held, the reserved one by another project's gate: after five minutes with no check started the alarm names the holders, and clears once a check starts.
  {
    const yard = await world(t, 'reserved-gate-stall');
    const other = await acquireVerificationSlot({ directory: yard.slots, label: 'test merge batch-gate', project: 'other-project', firstSlot: gateSlot, slots: 1 });
    const trial = await acquireVerificationSlot({ directory: yard.slots, label: 'test merge GY-1' });
    const verification = await acquireVerificationSlot({ directory: yard.slots, label: 'worker verification GY-2' });
    const flight = (await batchGateStep(yard.cycle))!.gate!;
    await sleep(300);
    assert.equal(yard.checks(), 0, 'the gate check waits for a slot');
    yard.advance(gateStartStallMs - 1_000);
    await batchGateStep(yard.cycle);
    const stall = () => yard.state.actions[gateStallKey];
    assert.equal(stall(), undefined, 'no alarm before five minutes');
    yard.advance(1_000);
    await batchGateStep(yard.cycle);
    const alarm = stall();
    assert.equal(alarm?.state, 'failed', 'the stall alarm stands');
    for (const holder of ['test merge GY-1', 'worker verification GY-2', 'test merge batch-gate (other-project)']) assert.match(alarm!.detail, new RegExp(holder.replace(/[()]/g, '\\$&')), `the alarm names ${holder}`);
    other.release();
    await flight;
    assert.equal(yard.verified(), yard.tip);
    await batchGateStep(yard.cycle);
    assert.equal(yard.state.actions[gateStallKey], undefined, 'the alarm clears once the gate check started');
    trial.release(); verification.release();
  }
});

test('e2e:gate-reserved-slot — while item trials fill the host budget and a drain is set, a loop cycle starts the batch gate, its check runs and it verifies', { timeout: 120_000 }, async t => {
  const yard = await world(t, 'reserved-gate-e2e');
  const first = itemJob('GY-1'), second = itemJob('GY-2');
  await until(() => first.started() && second.started(), 'two item trials fill the host budget');
  requestHeavyDrain(yard.slots, 'quiet window for the gate', 'graphyard-master');
  const config = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
    repository, baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
  const state = emptyDaemonState(config);
  const effects = { agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}), snapshot: async () => ({ work: [], now: iso(yard.now()) }),
    closeSession: () => {}, dispatch: async () => {}, dispatchTick: async () => {}, persist: async () => {}, mergeWriter: yard.reads } as unknown as DaemonEffects;
  await runCycle(config, state, effects, yard.now);
  await until(() => yard.verified() === yard.tip, 'the batch gate verifies main under item load and a drain', 15_000);
  assert.equal(yard.checks(), 1, 'the gate check ran');
  assert.equal(state.actions[gateStallKey], undefined, 'no stall alarm');
  await mergeWriterIdle(state);
  await first.finish(); await second.finish();
});
