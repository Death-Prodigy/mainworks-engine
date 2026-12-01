import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { TrialHeatError } from '../src/merge-writer/trial-load.js';
import { serializeTrialError } from '../src/merge-writer/trial-run.js';
import { acquireVerificationSlot, projectVariable } from '../src/master/verification-slots.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { patchEnv } from './helpers/env.js';

// GY-3803: the batch gate takes the next freed heavy-job slot ahead of merge trials, and a batch
// gate whose run fails as slowed by heat reruns only its failed files on the next cycle.

const repository = 'owner/project';
const start = Date.parse('2030-07-01T00:00:00Z');
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const passing = { ...passingTrial, tests: { passed: 2, failed: [], files: 2 } } as unknown as MergeTrialRun;

// GY-3808: every slot held, the deploy path's reserved one by a deploy, so the batch gate queues for
// an ordinary slot. Not a strict cap: under one each acquisition reads the host's CPU sensors and
// waits as long as the host runs hot, so the test hung on a hot merge-trial host.
async function holdEverySlot(slots: string) {
  const deploy = await acquireVerificationSlot({ directory: slots, label: 'deploy build', project: repository, reserved: true });
  const held1 = await acquireVerificationSlot({ directory: slots, label: 'test merge GY-1', project: repository });
  const held2 = await acquireVerificationSlot({ directory: slots, label: 'test merge GY-2', project: repository });
  return { held1, release: () => { for (const slot of [deploy, held1, held2]) slot.release(); } };
}

async function repoWorld(label: string, t: TestContext, onLaunch: (request: { key: string; mergeSha: string; changedFiles: string[]; proofs: string[]; e2eProofs: string[] }) => Promise<MergeTrialRun>) {
  const yard = await gateWorld(label, {
    start, slots: { t, limit: 2 },
    change: async land => { await land.commit('src-a.ts', 'export const a = 1;\n', 'change 1a'); await land.commit('src-b.ts', 'export const b = 2;\n', 'change 1b'); },
  });
  patchEnv({ [projectVariable]: repository }, t);
  let launchCount = 0;
  const reads = yard.reads({
    cores: 4, parallel: 2,
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src-a.ts', 'src-b.ts'] }),
    trial: async () => { throw new Error('every gate check runs detached'); },
    ensureTrialImage: async () => {},
    launchTrialRun: request => {
      const directory = join(yard.base, 'runs', `run-${++launchCount}`);
      const answer = onLaunch(request);
      answer.catch(() => undefined);
      return { directory, mergeSha: request.mergeSha, trial: () => answer, detach: () => {}, cancel: () => {} };
    },
    adoptTrialRun: async () => null,
  });
  return { ...yard, cycle: yard.cycle(reads) };
}

test('e2e:batch-gate-slot-priority — with every heavy-job slot held by merge trials and a batch gate waiting, the first freed slot goes to the batch gate and no new merge trial starts before it; a heat-slowed batch gate reruns only its failed files on the next cycle and verifies when they pass', { timeout: 120_000 }, async t => {
  // Part 1: every heavy-job slot held by merge trials (and the reserved one by a deploy, so the batch
  // gate shares the queue), another project's merge trial and a same-project merge trial waiting too:
  // when a slot frees, the batch gate takes it first and no new merge trial starts before it.
  {
    const order: string[] = [];
    const yard = await repoWorld('gate-slot-priority', t, async () => {
      order.push('batch-gate');
      return passing;
    });
    const { held1, release } = await holdEverySlot(yard.slots);

    const stop = new AbortController();
    let otherWaiting = false, sameWaiting = false;
    const otherTrial = acquireVerificationSlot({ directory: yard.slots, label: 'test merge OTHER-1', project: 'other/project', pollMs: 20, signal: stop.signal, onWait: () => { otherWaiting = true; } })
      .then(slot => { order.push('OTHER-1'); return slot; });
    const sameTrial = acquireVerificationSlot({ directory: yard.slots, label: 'test merge GY-3', project: repository, pollMs: 20, signal: stop.signal, onWait: () => { sameWaiting = true; } })
      .then(slot => { order.push('GY-3'); return slot; });
    otherTrial.catch(() => {}); sameTrial.catch(() => {});
    await until(() => otherWaiting && sameWaiting, 'queued merge trials wait', 15_000);

    const gateFlight = (await batchGateStep(yard.cycle))!.gate!;
    await until(() => (yard.record().inFlight?.progress ?? '').includes('waiting for a host heavy-job slot'), 'batch gate waits for a host heavy-job slot', 15_000);

    // Free one slot: the batch gate must take it ahead of both queued merge trials.
    try {
      held1.release();
      await until(() => order.length > 0, 'first freed slot is taken', 15_000);
      assert.equal(order[0], 'batch-gate', `the batch gate takes the first freed slot ahead of merge trials (got ${JSON.stringify(order)})`);
      await gateFlight;
      assert.equal(yard.record().verified, yard.tip, 'the batch gate verified main');
    } finally {
      release();
      stop.abort();
      for (const pending of [otherTrial, sameTrial]) (await pending.catch(() => null))?.release();
    }
  }

  // Part 2: a batch gate whose run fails as slowed by heat reruns only its failed files on the
  // next cycle and verifies when they pass.
  {
    const launches: { changedFiles: string[]; proofs: string[]; e2eProofs: string[] }[] = [];
    const failedFiles = ['tests/slow-one.test.ts', 'tests/slow-two.test.ts'];
    const yard = await repoWorld('gate-heat-rerun', t, async request => {
      launches.push({ changedFiles: [...request.changedFiles], proofs: [...request.proofs], e2eProofs: [...request.e2eProofs] });
      if (launches.length === 1) throw new TrialHeatError('tests', 65, failedFiles);
      return passing;
    });

    // Cycle 1: fails as slowed by heat with two failed test files.
    const first = (await batchGateStep(yard.cycle))!.gate!;
    await first;
    const afterHeat = yard.record();
    assert.equal(afterHeat.verified, yard.verified, 'main is not verified after the heat failure');
    assert.equal(afterHeat.lastOutcome?.outcome, 'retry', 'the heat-slowed run settles as retry');
    assert.match(afterHeat.lastOutcome?.reason ?? '', /trial slowed by heat/);
    assert.deepEqual(afterHeat.inFlight?.checks, failedFiles.map(file => `test:${file}`), 'inFlight narrows to the failed files');

    // Cycle 2: reruns only those failed files (not the full changedFiles or e2e cases) and verifies.
    const second = (await batchGateStep(yard.cycle))!.gate!;
    await second;
    assert.equal(launches.length, 2, 'two gate runs launched');
    assert.deepEqual(launches[1]!.changedFiles, failedFiles, 'second cycle reruns only the failed files');
    assert.deepEqual(launches[1]!.e2eProofs, [], 'second cycle skips already-passed e2e cases');
    const afterPass = yard.record();
    assert.equal(afterPass.verified, yard.tip, 'main verifies once the failed files pass');
    assert.equal(afterPass.lastOutcome?.outcome, 'verified');
    assert.equal(afterPass.inFlight, null);
  }
});

test('unit:trial-heat-error-serialization — TrialHeatError carries its failed files through serializeTrialError', () => {
  const error = new TrialHeatError('tests', 65, ['tests/a.test.ts', 'tests/b.test.ts']);
  const serialized = serializeTrialError(error, []);
  assert.equal(serialized.name, 'TrialHeatError');
  assert.deepEqual(serialized.files, ['tests/a.test.ts', 'tests/b.test.ts']);
});

test('unit:batch-gate-slot-priority-pinned — the slot world never waits on host heat: with the CPU at 95C the deploy-path waiter still queues for a slot and takes the first freed one ahead of an older merge trial', { timeout: 30_000 }, async () => {
  const base = await temporaryDirectory('gate-slot-hot-host');
  const slots = join(base, 'heavy-jobs'), hwmon = join(base, 'hwmon');
  await mkdir(join(hwmon, 'hwmon0'), { recursive: true });
  await writeFile(join(hwmon, 'hwmon0', 'name'), 'k10temp\n');
  await writeFile(join(hwmon, 'hwmon0', 'temp1_input'), '95000\n');
  await mkdir(slots, { recursive: true });
  await writeFile(join(slots, 'limit'), '2\n');
  const { held1, release } = await holdEverySlot(slots);
  const order: string[] = [], lines: string[] = [];
  const stop = new AbortController();
  const trial = acquireVerificationSlot({ directory: slots, label: 'test merge GY-3', project: repository, pollMs: 20, hwmon, signal: stop.signal })
    .then(slot => { order.push('GY-3'); return slot; });
  trial.catch(() => {});
  await sleep(50);
  const gate = acquireVerificationSlot({ directory: slots, label: 'test merge main', project: repository, pollMs: 20, hwmon, reserved: true, signal: stop.signal, onWait: line => lines.push(line) })
    .then(slot => { order.push('gate'); return slot; });
  gate.catch(() => {});
  try {
    await until(() => lines.length > 0, 'the gate waits', 15_000);
    assert.match(lines[0]!, /waits for a host heavy-job slot/, 'the gate waits for a slot, not for host heat');
    held1.release();
    await until(() => order.length > 0, 'first freed slot is taken', 15_000);
    assert.deepEqual(order, ['gate']);
  } finally {
    release();
    stop.abort();
    for (const pending of [gate, trial]) (await pending.catch(() => null))?.release();
  }
});
