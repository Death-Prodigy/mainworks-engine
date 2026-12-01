import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directTrialRunner, timingsFixtureRepo, trialStatusOf } from './helpers/merge-writer-cycle.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { readTrialTimings } from '../src/merge-writer/trial-timings.js';
import { plannerTrialCriticalPath, plannerPrompt } from '../src/daemon/planner.js';

const testFiles = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'].map(name => `tests/${name}.test.ts`);

const trial = (repo: { root: string; base: string }, mergeSha: string, key: string) => runTrial({
  root: repo.root, base: repo.base, mergeSha, changedFiles: testFiles, timeoutMs: 120_000, key,
  caches: false, retries: 0, run: directTrialRunner(), selectFiles: async () => testFiles, remote: { hosts: [] },
});

test('integration:trial-file-timings — a merge trial and a release check store each file\'s duration; master status and the planner name the five slowest by median', { timeout: 180_000 }, async () => {
  const repo = await timingsFixtureRepo('trial-timings', testFiles);
  const first = repo.commit({ 'tests/alpha.test.ts': 1000, 'tests/beta.test.ts': 4000, 'tests/gamma.test.ts': 200, 'tests/delta.test.ts': 9000, 'tests/epsilon.test.ts': 3000, 'tests/zeta.test.ts': 6000 });
  const second = repo.commit({ 'tests/alpha.test.ts': 3000, 'tests/beta.test.ts': 2000, 'tests/gamma.test.ts': 400, 'tests/delta.test.ts': 7000, 'tests/epsilon.test.ts': 5000, 'tests/zeta.test.ts': 2000 });

  await trial(repo, first, 'GY-1');
  await trial(repo, second, gateTrialKey);

  const stored = readTrialTimings(repo.root);
  assert.equal(stored.length, 2, 'each trial stores one timing record');
  assert.deepEqual(stored.map(run => [run.run, run.commit]), [['merge trial', first], ['release check', second]]);
  assert.equal(stored[0]!.files['tests/delta.test.ts'], 9000);
  assert.equal(stored[1]!.files['tests/gamma.test.ts'], 400);
  assert.equal(Object.keys(stored[1]!.files).length, testFiles.length, 'every test file the trial ran has its duration');

  const expected = [
    { file: 'tests/delta.test.ts', medianSeconds: 8 },
    { file: 'tests/epsilon.test.ts', medianSeconds: 4 },
    { file: 'tests/zeta.test.ts', medianSeconds: 4 },
    { file: 'tests/beta.test.ts', medianSeconds: 3 },
    { file: 'tests/alpha.test.ts', medianSeconds: 2 },
  ];
  const report = await trialStatusOf(repo.root);
  assert.deepEqual(report.slowestTrialFiles, { trials: 2, files: expected });

  // The planner reads the stored trial critical-path timings, not the checked-in baseline.
  const criticalPath = plannerTrialCriticalPath(repo.root);
  assert.ok(criticalPath, 'critical path is populated from stored trials');
  assert.deepEqual(criticalPath, report.trialCriticalPath);
  const top = criticalPath.files[0]!;
  const prompt = plannerPrompt({ brief: null, flow6h: null, trialCriticalPath: criticalPath, openTitles: [] });
  assert.ok(prompt.includes(`1. ${top.file} (${top.trials}/${criticalPath.trials} trials, median ${top.medianSeconds}s)`));
});

test('e2e:trial-file-timings — on a test install master status shows the slowest trial files after one trial', { timeout: 120_000 }, async () => {
  const repo = await timingsFixtureRepo('trial-timings', testFiles);
  const sha = repo.commit({ 'tests/alpha.test.ts': 1200, 'tests/beta.test.ts': 4500, 'tests/gamma.test.ts': 900, 'tests/delta.test.ts': 8100, 'tests/epsilon.test.ts': 3000, 'tests/zeta.test.ts': 6200 });
  assert.equal((await trialStatusOf(repo.root)).slowestTrialFiles, null, 'no trial yet, no slowest files');

  await trial(repo, sha, 'GY-2');

  const report = await trialStatusOf(repo.root);
  assert.deepEqual(report.slowestTrialFiles, { trials: 1, files: [
    { file: 'tests/delta.test.ts', medianSeconds: 8.1 },
    { file: 'tests/zeta.test.ts', medianSeconds: 6.2 },
    { file: 'tests/beta.test.ts', medianSeconds: 4.5 },
    { file: 'tests/epsilon.test.ts', medianSeconds: 3 },
    { file: 'tests/alpha.test.ts', medianSeconds: 1.2 },
  ] });
});
