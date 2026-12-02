import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { emptyDaemonState } from '../src/daemon/state.js';
import { mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { trialRunFiles, type TrialRunHandle } from '../src/merge-writer/trial-run.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { DaemonState } from '../src/daemon/state.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { CycleWorld, cycleConfig, iso, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { slotsDirectoryVariable, withHeavyJob } from '../src/master/verification-slots.js';
import { trialAffordableFiles } from '../src/merge-writer/trial.js';

// GY-3616: each merge trial first waits for a slot of the host's heavy-job budget when the process
// carries the host's slot directory, and a host busy with other projects' jobs held GY-1's and GY-2's
// launches past every wait. The scenario names its own host: no shared slot directory, no memory reading.
delete process.env[slotsDirectoryVariable];

// GY-3564: a merge trial whose run has finished — its result file written — but whose completion
// never reached the loop (the watcher's promise stays pending) is collected from its files within
// one cycle: the head settles on the recorded verdict and its lane takes the next candidate, with
// no loop restart. A trial still running beside it is left alone.

const start = Date.parse('2030-09-01T00:00:00Z');
const config = cycleConfig();
const pass: MergeTrialRun = { build: 'pass', tests: { passed: 3, failed: [], files: 3 }, durationMs: 1000, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };

/** Items workers hand in one by one (`submitted`, from 1). */
class World extends CycleWorld {
  launched: string[] = [];
  directories = new Map<string, string>();
  stopped: string[] = [];
  constructor(readonly count: number, readonly root: string) { super(1, start); }
  reads(): MergeWriterReads {
    const world = this;
    return mergeWriterReadsFixture({
      ...this.ports(),
      parallel: 2, cores: 8, memory: async () => null,
      // Each run's directory is real, but its completion is lost: the watcher's promise never settles.
      launchTrialRun: (spec): TrialRunHandle => {
        const directory = join(world.root, spec.key);
        mkdirSync(directory, { recursive: true });
        world.launched.push(spec.key); world.directories.set(spec.key, directory);
        return { directory, mergeSha: spec.mergeSha, trial: () => new Promise<MergeTrialRun>(() => {}), detach: () => {}, cancel: () => { world.stopped.push(spec.key); } };
      },
      stopTrialRun: ref => { world.stopped.push(ref.directory); },
    });
  }
}

function loop(world: World, state: DaemonState) {
  const reads = world.reads();
  let clock = start;
  const effects = { mergeWriter: reads, persist: async () => {}, rework: async (work: Work) => { work.reworkRequested = true; } };
  return async () => { clock += 30_000; await mergeWriterStep({ state, effects, now: () => clock, snapshot: { work: world.snapshot(), now: iso(clock) }, performed: [] } as unknown as Cycle); };
}

const kinds = (world: World, n: number) => (world.recorded.get(n) ?? []).map(event => event.kind).filter(kind => kind !== 'trial-step');

test('unit:collect-finished-trial-pinned — the scenario takes no slot of the host\'s heavy-job budget and no memory reading, so a busy host never holds its trials\' launches', async () => {
  assert.equal(process.env[slotsDirectoryVariable], undefined, 'the test process carries no host slot directory');
  assert.equal(await withHeavyJob('merge trial GY-1', async () => 'ran', { onWait: () => assert.fail('a trial waited for a host slot') }), 'ran');
  assert.equal(await trialAffordableFiles(new World(1, tmpdir()).reads().memory), null, 'the reads take no memory reading of the host running the test');
});

test('integration:collect-finished-trial — a trial whose completion is lost but whose result file exists is settled from its files without a loop restart, its lane takes the next candidate, and a trial still running is untouched', { timeout: 60_000 }, async () => {
  const world = new World(3, await temporaryDirectory('collect-finished-trial', tmpdir()));
  const state = emptyDaemonState(config);
  const step = loop(world, state);
  // GY-1 is handed in and its trial starts; GY-2 follows in a flight of its own, then GY-3 waits for a lane.
  await step();
  await until(() => world.launched.length === 1, 'GY-1 trial launches', 5_000, 5);
  world.submitted = 2;
  await step();
  await until(() => world.launched.length === 2, 'GY-2 trial launches', 5_000, 5);
  assert.deepEqual(world.launched, ['GY-1', 'GY-2'], 'both lanes launched a trial');
  world.submitted = 3;

  // Cycles pass with neither run finished: both stay in flight, nothing is collected, and GY-3 waits.
  await step();
  await step();
  assert.deepEqual(world.launched, ['GY-1', 'GY-2'], 'GY-3 waits for a free lane');
  assert.deepEqual(state.mergeWriter.inFlights?.map(entry => entry.key), ['GY-1', 'GY-2'], 'running trials stay in flight');
  assert.deepEqual(kinds(world, 1), ['intent']);

  // GY-1's run finishes and writes its exit and result files; the completion never reaches the loop.
  const one = world.directories.get('GY-1')!;
  writeFileSync(trialRunFiles(one).result, `${JSON.stringify({ ok: true, run: pass })}\n`);
  writeFileSync(join(one, 'exit'), '0\n');

  // One cycle collects it from its files and the flight lands; the next records it, drops it from flight and fills its lane.
  await step();
  await until(() => kinds(world, 1).includes('reconciled'), 'GY-1 reconciles from its result file', 2_000, 5);
  await step();
  assert.deepEqual(kinds(world, 1), ['intent', 'trial', 'pushed', 'reconciled'], 'GY-1 merged on the verdict its result file recorded');
  assert.equal(world.snapshot()[0]!.stage, 'done', 'GY-1 is delivered');
  await until(() => world.launched.length === 3, 'GY-3 trial launches in the freed lane', 2_000, 5);
  assert.deepEqual(world.launched, ['GY-1', 'GY-2', 'GY-3'], 'the freed lane took the next candidate');
  assert.deepEqual(state.mergeWriter.inFlights?.map(entry => entry.key), ['GY-2', 'GY-3'], 'master status no longer shows the finished trial in flight: only the trials still running');
  assert.deepEqual(kinds(world, 2), ['intent'], 'the still-running trial of GY-2 is untouched');
  assert.deepEqual(world.stopped, [], 'no running trial was stopped');
});
