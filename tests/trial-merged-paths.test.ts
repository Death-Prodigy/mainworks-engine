// Concern: GY-4577 keeps runTrialAttempt's remote-step, local-fallback and check-execution paths merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrialAttempt } from '../src/merge-writer/trial.js';
import type { HostReading, ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4577: trial.ts had grown to 1,965 lines with repeated remote-step, local-fallback and check-execution
// paths inside runTrialAttempt; merged into shared local helpers, it stays at least 120 lines under that size.
test('unit:trial-merged-paths — trial.ts stays at least 120 lines under its 1,965-line size', async () => {
  const lines = (await readFile(new URL('../src/merge-writer/trial.ts', import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(lines <= 1845, `trial.ts has ${lines} lines`);
});

test('unit:trial-merged-paths — overloaded remote trial host falls back locally, preserves step names, and records check verdicts', async () => {
  const { root, head } = await gitRepo({
    label: 'trial-merged-paths',
    files: {
      'package.json': `${JSON.stringify({ name: 'fixture', scripts: { test: 'node -e "process.exit(0)"' } })}\n`,
      'src.js': 'export const ok = true;\n',
    },
  });
  const base = await temporaryDirectory('trial-merged-paths-base');
  const tempRoot = await temporaryDirectory('trial-merged-paths-tmp');
  const checkoutRoot = await temporaryDirectory('trial-merged-paths-co');
  const transport: ShardSshSession = {
    session: async (_host, fn) => fn(['-S', '/tmp/fake-sock', 'me@box']),
    close: async () => {},
  };
  let failTest = false;
  const run: ChildRun = async (command, args, options) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    if (command === 'npm' && args[0] === 'test') {
      if (failTest) {
        const err = Object.assign(new Error('npm test failed'), {
          status: 1,
          stdout: '✖ fails loudly (2ms)\n  test at tests/sample.test.ts:1:1\n',
          stderr: '',
        });
        throw err;
      }
      return 'ok\n';
    }
    return '';
  };
  const overloaded: HostReading = { name: 'me@box', cores: 8, busy: 10, steal: 0, celsius: 50, limit: 85, away: false, verbs: ['run-e2e:1'] };
  const local: HostReading = { name: 'local', cores: 8, busy: 1, steal: 0, celsius: 50, limit: 85, away: false };

  const steps: string[] = [], timings: string[] = [];
  const passed = await runTrialAttempt({
    root, base, mergeSha: head, changedFiles: ['src.js'], timeoutMs: 30_000,
    run, secretScan: false, temporaryRoots: [tempRoot], checkoutRoots: [checkoutRoot],
    trialHost: 'me@box',
    remote: { hosts: [], transport, read: async () => [local, overloaded] },
    onStep: step => steps.push(step),
    onTiming: step => timings.push(step),
  });
  assert.equal(passed.build, 'pass');
  assert.deepEqual(passed.checks, { test: 'pass' });
  assert.equal(passed.tests.passed, 1);
  assert.deepEqual(passed.tests.failed, []);
  assert.ok(steps.includes('checkout on box'), `expected checkout on box step, got ${steps.join(', ')}`);
  assert.ok(steps.includes('tests: test'), `expected local tests: test step, got ${steps.join(', ')}`);
  assert.ok(timings.some(label => label.includes('placement: skipped box (overloaded')), `expected overloaded placement timing, got ${timings.join(', ')}`);
  assert.match(passed.logTail, /trial host me@box is not ready \(overloaded \(load 10 on 8 cores\)\); falling back to this machine/);

  failTest = true;
  const failed = await runTrialAttempt({
    root, base, mergeSha: head, changedFiles: ['src.js'], timeoutMs: 30_000,
    run, secretScan: false, temporaryRoots: [tempRoot], checkoutRoots: [checkoutRoot],
    remote: { hosts: [] },
  });
  assert.equal(failed.build, 'pass');
  assert.deepEqual(failed.checks, { test: 'fail' });
  assert.deepEqual(failed.tests.failed, ['tests/sample.test.ts']);
  assert.equal(failed.failingCase, 'fails loudly');
});

test('unit:trial-merged-paths — remote trial host dropping checkout falls back locally and completes the check', async () => {
  const { root, head } = await gitRepo({
    label: 'trial-merged-paths-drop',
    files: {
      'package.json': `${JSON.stringify({ name: 'fixture', scripts: { test: 'node -e "process.exit(0)"' } })}\n`,
      'src.js': 'export const ok = true;\n',
    },
  });
  const base = await temporaryDirectory('trial-merged-paths-drop-base');
  const tempRoot = await temporaryDirectory('trial-merged-paths-drop-tmp');
  const checkoutRoot = await temporaryDirectory('trial-merged-paths-drop-co');
  const ready: HostReading = { name: 'me@box', cores: 8, busy: 1, steal: 0, celsius: 50, limit: 85, away: false, verbs: ['run-e2e:1'] };
  const local: HostReading = { name: 'local', cores: 8, busy: 1, steal: 0, celsius: 50, limit: 85, away: false };
  const transport: ShardSshSession = {
    session: async (_host, fn) => fn(['-S', '/tmp/fake-sock', 'me@box']),
    close: async () => {},
  };
  let localTestRuns = 0;
  const run: ChildRun = async (command, args, options) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    if (command === 'ssh') throw Object.assign(new Error('ssh exited 255'), { status: 255, stderr: 'Connection closed by remote host' });
    if (command === 'npm' && args[0] === 'test') { localTestRuns++; return 'ok\n'; }
    return '';
  };
  const steps: string[] = [];
  const verdict = await runTrialAttempt({
    root, base, mergeSha: head, changedFiles: ['src.js'], timeoutMs: 30_000,
    run, secretScan: false, temporaryRoots: [tempRoot], checkoutRoots: [checkoutRoot],
    trialHost: 'me@box',
    remote: { hosts: [], transport, read: async () => [local, ready] },
    onStep: step => steps.push(step),
  });
  assert.equal(verdict.build, 'pass');
  assert.deepEqual(verdict.checks, { test: 'pass' });
  assert.equal(localTestRuns, 1, 'host drop falls back locally and runs the check once');
  assert.ok(steps.includes('checkout on box'), `expected remote checkout step, got ${steps.join(', ')}`);
  assert.ok(steps.includes('tests: test'), `expected local check step after drop, got ${steps.join(', ')}`);
  assert.match(verdict.logTail, /trial host me@box dropped checkout \(.*\); falling back to this machine/);
});
