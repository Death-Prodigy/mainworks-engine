import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import type { HerdrAgent } from '../src/master/herdr.js';
import { cpuDispatchHarness, pressureText, statText } from './helpers/dispatch-fixture.js';

// GY-3348: dispatch waits while the host CPU is saturated. The loop reads /proc/pressure/cpu before
// launching anything new: while 'some avg60' is above the one ceiling no worker, reviewer or trial
// starts, one status line names the figure, and a session already running is untouched — the
// rexera episode (avg60 94 with heavy steal) had every trial time out into rework instead. Below
// the ceiling the next cycle launches on its own, and where the pressure file is missing (not
// Linux) the check is skipped entirely. Driven through the loop's own cycle against a temporary
// control plane, with the host reading injected exactly as the production effect reads /proc.

const proof = 'integration:dispatch-waits-on-cpu-pressure';
const harness = cpuDispatchHarness({
  label: 'dispatch-waits-on-cpu-pressure', proof, e2eProof: 'e2e:dispatch-waits-on-cpu-pressure', repository: 'owner/cpu-pressure',
});

test(`${proof} — at avg60 90 a ready item gets no launch, no trial and no reviewer or producer session, master status shows one waiting line with the figure, and a session already running is untouched; at avg60 60 the next cycle launches it`, async () => {
  const { config, state } = await harness.reset('cpu-pressure-credentials');
  const herdr = { agents: [{ name: 'agent-running', pane_id: 'pane-gy2', agent: 'claude', agent_status: 'working' }] as HerdrAgent[] };
  // One ready item waiting for its worker, one already running (claimed, its session recorded), one submitted head a trial owes.
  const { readyItem, runningItem } = await harness.seedWork(config);

  let reading: { pressure: string; stat: string | null } | null = { pressure: pressureText(90), stat: statText(0, 50) };
  const { daemon, seen } = harness.effects(herdr, () => Promise.resolve(reading));

  // One cycle at avg60 90: nothing new starts, and the saturation is one waiting line with the figure.
  await runCycle(config, state, daemon);
  await mergeWriterIdle(state);
  assert.deepEqual(seen.dispatched, [], 'a saturated CPU launches no worker');
  assert.equal(seen.trials, 0, 'a saturated CPU starts no trial');
  assert.deepEqual(seen.ticks, ['launches waiting: CPU pressure 90 percent'], 'the dispatcher holds its reviewer and producer launches on the same line');
  assert.equal(state.cpuPressure?.avg60, 90, 'the reading is kept on the cursor');
  assert.equal(state.cpuPressure?.steal, null, 'a first reading has no steal delta yet');
  let running = (await harness.reload(runningItem.id)).sessions ?? [];
  assert.equal(running.at(-1)?.state, 'running', 'the session already running is untouched');
  assert.ok(!seen.closed.includes('pane-gy2'), 'its pane is never closed');
  let report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.avg60, 90);
  assert.equal(report.cpuPressure?.steal, null);
  assert.match(report.cpuPressure?.waiting ?? '', /^launches waiting: CPU pressure 90 percent$/, 'master status shows one waiting line with the figure');

  // The next cycle at avg60 60: the worker launches, the trial flies, the hold is gone — and the running session is untouched still.
  reading = { pressure: pressureText(60), stat: statText(990, 60) };
  await runCycle(config, state, daemon);
  await mergeWriterIdle(state);
  assert.deepEqual(seen.dispatched, [readyItem.key], 'the ready item launches the first cycle below the ceiling');
  assert.ok(seen.trials >= 1, 'the submitted head is trialled the first cycle below the ceiling');
  assert.deepEqual(seen.ticks, ['launches waiting: CPU pressure 90 percent', undefined], 'the dispatcher launches again');
  assert.equal(state.cpuPressure?.avg60, 60);
  assert.equal(state.cpuPressure?.steal, 1, 'steal percent is measured between the cycles\' /proc/stat readings (10 of 1000 ticks)');
  running = (await harness.reload(runningItem.id)).sessions ?? [];
  assert.equal(running.at(-1)?.state, 'running', 'the session already running is untouched below the ceiling too');
  assert.ok(!seen.closed.includes('pane-gy2'));
  report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.waiting, null, 'below the ceiling no waiting line stands');
  assert.equal(report.cpuPressure?.avg60, 60);
});

test(`${proof} — a missing pressure file (not Linux) launches normally and holds nothing`, async () => {
  const { config, state } = await harness.reset('cpu-pressure-missing');
  const readyItem = await harness.fileReady('Missing');
  const { daemon, seen } = harness.effects({ agents: [] }, () => Promise.resolve(null));
  await runCycle(config, state, daemon);
  await mergeWriterIdle(state);
  assert.deepEqual(seen.dispatched, [readyItem.key], 'the check is skipped where the file is missing');
  assert.deepEqual(seen.ticks, [undefined]);
  assert.equal(state.cpuPressure, null);
  const report = await harness.status(config, state);
  assert.equal(report.cpuPressure, null, 'no figures and no waiting line');
});
