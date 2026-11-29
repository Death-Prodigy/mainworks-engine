import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { mergeWriterReads, mergeWriterSummary } from '../src/daemon/cycle-merge-writer.js';
import { emptyMergeWriterState } from '../src/daemon/merge-writer-state.js';
import { mergeOne, mergeRecordKinds, pushPassedTrial, type MergeRecordEvent, type MergeTrialInput } from '../src/merge-writer/executor.js';
import { foldMergeLedger } from '../src/model-boundary/merge-ledger.js';
import { riskOf } from '../src/model-boundary/risk-class.js';
import { trialAheadOfReviewReason } from '../src/model/merge-queue.js';
import { acquireVerificationSlot, slotsDirectoryVariable } from '../src/master/verification-slots.js';
import { defaultChildRun } from '../src/child-runner.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { until } from './helpers/until.js';

// GY-4170 AC-1, AC-2: a merge trial starts on main's tip observed at trial start, never on an older tip;
// a passing trial (including a sensitive head) whose base moved with an unrelated commit re-merges and
// lands with one trial in total.

async function fixture(label: string) {
  const directory = await temporaryDirectory(label), other = join(directory, 'other');
  const { root: checkout, origin, head: baseTip } = await gitRepo({
    root: join(directory, 'checkout'),
    files: { 'src/merge-writer/item.ts': 'export const item = 1;\n', 'unrelated.txt': 'base\n' },
    origin: true,
  });
  git(directory, 'clone', '-q', origin, other);
  git(checkout, 'checkout', '-qb', 'graphyard/gy-4170-fixture');
  await mkdir(dirname(join(checkout, 'src/merge-writer/item.ts')), { recursive: true });
  await writeFile(join(checkout, 'src/merge-writer/item.ts'), 'export const item = 2;\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'GY-1 sensitive change');
  const head = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '-q', '--detach', baseTip);

  const moveMain = async (path: string, content: string) => {
    await mkdir(dirname(join(other, path)), { recursive: true });
    await writeFile(join(other, path), content);
    git(other, 'add', '.'); git(other, 'commit', '-qm', `unrelated ${path}`); git(other, 'push', '-q', 'origin', 'main');
    return git(other, 'rev-parse', 'HEAD');
  };

  const candidate = { sha: head, baseSha: baseTip, pr: 1, branch: 'graphyard/gy-4170-fixture', author: 'worker' };
  const work = {
    id: 'w1', key: 'GY-1', title: 'Sensitive item', type: 'bug',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
    submission: { epoch: 1, pr: 1 }, candidate,
    observation: {
      source: 'control-plane', candidate,
      files: ['src/merge-writer/item.ts'],
      scopeFiles: [{ path: 'src/merge-writer/item.ts' }],
      checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      at: new Date().toISOString(),
    },
    gates: [], policy: { checks: ['test'], review: true }, epoch: 1, policyRevision: 1, mergeLedger: null,
  } as unknown as Work;
  assert.equal(riskOf(work).risk, 'sensitive', 'fixture exercises a sensitive change');

  const events: { kind: string; payload: unknown; work: string }[] = [];
  const trials: MergeTrialInput[] = [];
  const config = masterConfigSchema.parse({
    version: 1, repository: 'owner/project', baseBranch: 'main', url: 'https://graphyard.example',
    credentialFile: '/unused', cliPath: '/unused', githubAppId: 1, hostId: 'fixture', masterAgentName: 'fixture',
    workers: [], run: { mergeWriter: { deployKeyFile: join(directory, 'unused-key') } },
  });
  let duringTrial = async () => {};
  const reads = mergeWriterReads(config, checkout, defaultChildRun, {
    base: join(directory, 'managed'),
    trial: async input => {
      trials.push(input);
      await duringTrial();
      return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };
    },
    record: async (item, event: MergeRecordEvent) => {
      const { kind, ...payload } = event;
      events.push({ kind: mergeRecordKinds[kind], work: item.key, payload: kind === 'intent' ? { ...payload, key: item.key } : kind === 'refused' ? { ...payload, kind: 'merge' } : payload });
    },
  });
  return { directory, origin, head, baseTip, work, reads, events, trials, moveMain, setDuringTrial: (call: () => Promise<void>) => { duringTrial = call; } };
}

test('integration:passing-trial-lands-after-base-moves — a passing trial lands with one trial total after main moves with an unrelated commit', { timeout: 60_000 }, async () => {
  const f = await fixture('passing-trial-lands-after-base-moves');
  let moved = '';
  f.setDuringTrial(async () => {
    if (f.trials.length === 1) moved = await f.moveMain('unrelated.txt', 'moved while trial ran\n');
  });

  const outcome = await mergeOne(f.reads, f.work);
  assert.equal(outcome.outcome, 'merged', JSON.stringify(outcome));
  assert.equal(outcome.untrialled, true, 'moved-tip landing without a second trial is marked untrialled');
  assert.equal(f.trials.length, 1, 'passing head must land with one trial in total, not re-trial after main moved');
  assert.equal(f.trials[0]!.baseTip, f.baseTip, 'the one trial started on main at trial start');
  const landed = git(f.origin, 'rev-parse', 'main');
  assert.equal(outcome.outcome === 'merged' && outcome.mergeSha, landed);
  assert.equal(outcome.outcome === 'merged' && outcome.baseTip, moved, 'the landing is leased on the moved tip');
  assert.deepEqual(git(f.origin, 'log', '-1', '--format=%P', landed).split(' '), [moved, f.head], 're-merged onto the moved tip with the reviewed head unchanged');
  const state = foldMergeLedger(f.events)['GY-1']!;
  assert.equal(state.state, 'reconciled');
  assert.equal(state.trial?.head, f.head);
  assert.equal(mergeWriterSummary({ ...emptyMergeWriterState(), untrialledLandings: 1 }).untrialledLandings, 1);
});

test('integration:passing-trial-lands-after-base-moves — a kept passing trial on a sensitive head lands via pushPassedTrial without another trial after main moves', { timeout: 60_000 }, async () => {
  const f = await fixture('passing-trial-kept-push');
  const moved = await f.moveMain('unrelated.txt', 'moved before pushPassedTrial\n');
  const keptWork: Work = {
    ...f.work,
    mergeLedger: {
      key: 'GY-1', state: 'refused', head: f.head, baseTip: f.baseTip, mergeSha: f.head, risk: 'sensitive',
      intentAt: '2026-11-28T18:00:00.000Z', pushedAt: null, observedTip: null, events: 2,
      refusal: { kind: 'merge', reason: trialAheadOfReviewReason('GY-1'), cause: 'ahead-of-review' },
      trial: { head: f.head, mergeSha: f.head, passedBaseTip: f.baseTip, files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } },
    },
  };

  const pushed = await pushPassedTrial(f.reads, keptWork);
  assert.deepEqual(pushed, { untrialled: true });
  assert.equal(f.trials.length, 0, 'no second trial runs when re-merging a kept passing trial');
  const landed = git(f.origin, 'rev-parse', 'main');
  assert.deepEqual(git(f.origin, 'log', '-1', '--format=%P', landed).split(' '), [moved, f.head]);
});

test('integration:passing-trial-lands-after-base-moves — a trial waiting for a heavy slot observes main at trial start, not an older tip', { timeout: 60_000 }, async () => {
  const f = await fixture('passing-trial-start-tip');
  const slotsDir = join(f.directory, 'heavy-jobs');
  mkdirSync(slotsDir, { recursive: true });
  writeFileSync(join(slotsDir, 'limit'), '1\n');
  const blocker = await acquireVerificationSlot({ directory: slotsDir, label: 'other trial', project: 'owner/project' });
  const steps: string[] = [];
  await withEnv({ [slotsDirectoryVariable]: slotsDir }, async () => {
    const merging = mergeOne({ ...f.reads, onStep: step => steps.push(step) }, f.work);
    await until(() => steps.some(step => step.startsWith('waiting')), 'flight waits for the busy heavy slot', 15_000, 10);
    // Main advances while this flight waits for the heavy slot.
    const moved = await f.moveMain('unrelated.txt', 'moved while waiting for trial slot\n');
    blocker.release();
    const outcome = await merging;
    assert.equal(outcome.outcome, 'merged', JSON.stringify(outcome));
    assert.equal(f.trials.length, 1);
    assert.equal(f.trials[0]!.baseTip, moved, 'trial must start on main observed at trial start, never on the older tip');
    assert.deepEqual(git(f.origin, 'log', '-1', '--format=%P', git(f.origin, 'rev-parse', 'main')).split(' '), [moved, f.head]);
  });
});
