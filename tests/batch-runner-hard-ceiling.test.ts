import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { gateBoundMs, gateCeilingMs, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { mergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { launchTrialRun, readTrialRunSpec, trialRunFiles, trialRunsDirectory } from '../src/merge-writer/trial-run.js';
import { runFiles } from '../src/runner/pi.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { gateWorld, iso, passingTrial as passing } from './helpers/gate-world.js';
import { until } from './helpers/until.js';

// GY-3509: after GY-3507 bounded a gate run at 90 minutes, a new batch run's trial still received
// hours: the gate handed its runner the time left plus two more bounds, and a host with busy trial
// slots multiplied that again by the share. The runner now gets the gate's own remaining time.

const repository = 'owner/project', minute = 60_000, ceilingMs = 5_400_000;
const start = Date.parse('2026-11-18T08:00:00Z');
const config = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
  repository, baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });

/** A main with one merge past its verified commit, a gate record whose history says hundreds of minutes, and a loop with two merge trials in flight beside the gate. */
async function world(label: string, t: TestContext) {
  const yard = await gateWorld(label, { start, slots: { t, limit: 4 }, files: { 'graphyard.json': '{"featureMap":[]}' } });
  // Inflated history: every verified run, the catalog and the selected tests' gate runs took hours.
  const hours = [400, 420, 450, 480, 500].map(ms => ({ ms: ms * minute, at: iso(start - minute) }));
  await writeGateRecord(yard.file, { ...yard.record(), verifiedRuns: hours, gateRuns: hours, catalogMs: 1000 * minute });
  const reads = yard.reads({ cores: 24, parallel: 3 });
  const loop = () => {
    const cycle = yard.cycle(reads);
    // Two merge trials in flight: with the gate, a share of 3.
    cycle.state.mergeWriter.inFlights = [{ key: 'GY-1' }, { key: 'GY-2' }] as any;
    return cycle;
  };
  return { ...yard, reads, loop };
}

test('integration:batch-runner-hard-ceiling — a batch over hours of recorded history, beside two busy trial slots, hands its runner at most 90 minutes: the bounded deadline is never multiplied', { timeout: 60_000 }, async t => {
  const yard = await world('runner-ceiling-integration', t);
  assert.equal(gateBoundMs(yard.record()), gateCeilingMs, 'the inflated history meets the 90-minute ceiling');
  const limits: number[] = [];
  // The runner boundary the loop uses for an in-process trial: the merge writer's own trial, its runMergeTrial substituted.
  const runner = mergeWriterReads(config, yard.coordinator, async () => '', { base: '/managed', record: async () => ({}),
    trial: async input => { limits.push(input.timeoutMs); return passing; } });
  yard.reads.trial = runner.trial;
  await (await batchGateStep(yard.loop()))!.gate!;
  assert.deepEqual(yard.record().lastOutcome && yard.record().lastOutcome!.outcome, 'verified');
  assert.ok(limits.length >= 1);
  for (const limit of limits) assert.ok(limit <= ceilingMs, `the runner's timeout is ${limit} ms, at most 5400000`);
  assert.equal(limits[0], gateCeilingMs, 'the runner gets the gate\'s own remaining time, not three bounds times the share');
});

test('e2e:batch-runner-hard-ceiling — a new batch run through the loop\'s gate step and the detached runner launch writes a spec and outer deadline of at most 90 minutes, keeps every check, and settles on its verdict', { timeout: 60_000 }, async t => {
  const yard = await world('runner-ceiling-e2e', t);
  const directories: string[] = [];
  yard.reads.ensureTrialImage = async () => {};
  // The production launch, its spawn standing in for the detached node child (this process, alive).
  yard.reads.launchTrialRun = request => {
    const handle = launchTrialRun({ runsRoot: trialRunsDirectory(yard.coordinator), pollMs: 20, spawn: (() => ({ pid: process.pid, on: () => {}, unref: () => {} })) as any,
      spec: { version: 1, ...request, root: yard.coordinator, base: '/managed', hidden: [], startedAt: new Date().toISOString() } });
    directories.push(handle.directory);
    return handle;
  };
  yard.reads.adoptTrialRun = async () => null;
  const flight = (await batchGateStep(yard.loop()))!.gate!;
  await until(() => !!yard.record().inFlight?.run, 'the gate launched its run and saved it on the record', 15_000);
  const directory = directories[0]!;
  try {
    const spec = (await readTrialRunSpec(directory))!;
    const meta = JSON.parse(readFileSync(runFiles(directory).meta, 'utf8')) as { timeoutMs: number };
    assert.ok(spec.timeoutMs <= ceilingMs, `the batch spec's timeout is ${spec.timeoutMs} ms`);
    assert.ok(meta.timeoutMs <= ceilingMs, `the run's outer deadline is ${meta.timeoutMs} ms`);
    assert.equal(spec.timeoutMs, gateCeilingMs);
    assert.deepEqual(yard.record().inFlight!.checks, ['build', 'e2e:graphyard-feature-map', 'affected'], 'every required check is retained, the real-app feature check among them');
    assert.equal(yard.record().inFlight!.run!.directory, directory);
  } finally {
    // The run's verdict, written as the detached runner writes it, so the gate settles whatever the assertions found.
    await writeFile(trialRunFiles(directory).result, `${JSON.stringify({ ok: true, run: passing })}\n`);
  }
  await flight;
  assert.equal(yard.record().verified, yard.tip, 'the run\'s verdict settles the batch');
});
