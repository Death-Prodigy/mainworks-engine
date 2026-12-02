import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyDaemonState } from '../src/daemon/state.js';
import { mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import type { TrialRunRequest } from '../src/merge-writer/trial-run.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { until } from './helpers/until.js';
import { CycleWorld, cycleConfig, iso, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-3921: a trial's time limit follows the configured trials at once, never what else happens to be
// running when it starts: at parallelism 2, a trial launched alone and one launched beside it get the same limit.

const start = Date.parse('2030-09-01T00:00:00Z');
const config = cycleConfig();

test('unit:trial-limit-does-not-depend-on-what-else-runs — at parallelism 2 a trial launched alone and one launched beside it get equal limits', { timeout: 30_000 }, async () => {
  const launched: TrialRunRequest[] = [];
  const world = new CycleWorld(1, start);
  const reads = mergeWriterReadsFixture({ ...world.ports(), record: async () => {}, parallel: 2, cores: 24,
    launchTrialRun: spec => {
      launched.push(spec);
      // The run never reaches a verdict here: the first stays in flight while the second starts.
      return { directory: `/runs/${spec.key}`, mergeSha: spec.mergeSha, trial: () => new Promise<MergeTrialRun>(() => {}), detach: () => {}, cancel: () => {} };
    },
  });
  const state = emptyDaemonState(config);
  let clock = start;
  const cycle = async (submitted: number) => { world.submitted = submitted; clock += 60_000; await mergeWriterStep({ state, effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} }, now: () => clock, snapshot: { work: world.snapshot(), now: iso(clock) }, performed: [] } as unknown as Cycle); };

  await cycle(1);
  await until(() => launched.length >= 1, 'first trial launches', 5_000, 5);
  await cycle(2);
  await until(() => launched.length >= 2, 'second trial launches beside the first', 5_000, 5);
  assert.deepEqual(launched.map(spec => spec.key), ['GY-1', 'GY-2'], 'GY-1 starts alone, GY-2 beside it');
  assert.equal(launched[1]!.timeoutMs, launched[0]!.timeoutMs, 'the limit is the same alone and beside another trial');
});
