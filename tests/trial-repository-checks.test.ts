import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultChildRun } from '../src/child-runner.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { attributeFailures, baseFailureReason, baseTipCheckCacheLimit, clearBaseTipCheckCache, failureIsBase, mergeOne, runMergeTrial, trialFailureReason, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import { trialFailedGround } from '../src/model/rework-ground.js';
import type { Work } from '../src/model.js';
import {
  noTestCheckConfigured,
  repositoryCheckFailure,
  repositoryTrialChecks,
  runTrial,
  trialMerge,
  trialTestGateStatus,
} from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git as gitIn, gitRepo } from './helpers/git-repo.js';

// Repository declarations choose the trial strategy, regardless of similarly named files.
// GY-2960: a failing check names its files and first case; a failure the base tip shares is held, not reworked.

const identity = {
  GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com',
  GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

const gateCheck = (check: string, command: string) =>
  ({ check, command, source: 'script' as const, reason: 'fixture' });

async function managedRepo(files: Record<string, string>) {
  const { root, head: base } = await gitRepo({ label: 'trial-repo-checks', files });
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  return { root, base, write };
}

test('unit:trial-runs-repository-test-check — a fixture with an unrelated scripts/ci-tests.mjs whose graphyard.json preMerge names npm run test fails the trial when that script fails, and passes with checks recorded when it passes', async () => {
  assert.deepEqual(
    repositoryTrialChecks({
      preMerge: [gateCheck('build', 'npm run build'), gateCheck('test', 'npm run test')],
      scripts: { build: 'true', test: 'node test.js' },
    }),
    [{ check: 'test', argv: ['npm', 'run', 'test'] }],
    'preMerge supplies the test check; build is already run',
  );

  const policy = {
    mode: 'local',
    mergeGate: { preMerge: [gateCheck('test', 'npm run test')], perCandidate: [] },
    candidateSchedule: null,
    deploy: { adapter: 'command', project: null, uat: null, production: null },
  };
  const repo = await managedRepo({
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
    'graphyard.json': JSON.stringify({ delivery: policy }),
    'test.js': 'process.exit(1);\n',
    'scripts/ci-tests.mjs': 'throw new Error("unrelated script must never select the trial strategy");\n',
  });
  const head = (() => {
    gitIn(repo.root, 'checkout', '-q', '--detach', repo.base);
    repo.write('src/a.ts', 'export {};\n');
    gitIn(repo.root, 'add', '-A');
    gitIn(repo.root, 'commit', '-q', '-m', 'change');
    const sha = gitIn(repo.root, 'rev-parse', 'HEAD');
    gitIn(repo.root, 'checkout', '-q', 'main');
    return sha;
  })();
  const merged = await trialMerge(
    async args => String(await defaultChildRun('git', ['-C', repo.root, ...args], { env: { ...process.env, ...identity } })),
    { head, baseTip: repo.base },
  );
  assert.ok('mergeSha' in merged);

  const npm: string[] = [];
  const run = (async (command: string, args: string[], options: never) => {
    if (command !== 'npm') return defaultChildRun(command, args, options);
    npm.push(`npm ${args.join(' ')}`);
    if (args[0] === 'run' && args[1] === 'test') {
      throw Object.assign(new Error('Command failed: npm run test'), {
        status: 1, signal: null, stdout: 'not ok 1 fixture case\n', stderr: '',
      });
    }
    return '';
  }) as never;
  const failing = await runTrial({
    root: repo.root,
    base: await temporaryDirectory('trial-repo-checks-root', tmpdir()),
    mergeSha: merged.mergeSha,
    changedFiles: ['src/a.ts'],
    timeoutMs: 120_000,
    key: 'GY-2958',
    environment: { PATH: process.env.PATH! },
    run,
    retries: 0,
  });
  assert.deepEqual(npm, ['npm run build', 'npm run test'], 'build then the preMerge test check');
  assert.equal(failing.build, 'pass');
  assert.deepEqual(failing.tests, { passed: 0, failed: ['test'], files: 1 }, failing.logTail);
  assert.match(failing.logTail, /not ok 1 fixture case/);
  assert.match(trialFailureReason({ run: failing })!, /tests test/, 'the refusal names the test check');

  const passingRun = (async (command: string, args: string[], options: never) => {
    if (command !== 'npm') return defaultChildRun(command, args, options);
    return 'ok\n';
  }) as never;
  const passing = await runTrial({
    root: repo.root,
    base: await temporaryDirectory('trial-repo-checks-root', tmpdir()),
    mergeSha: merged.mergeSha,
    changedFiles: ['src/a.ts'],
    timeoutMs: 120_000,
    key: 'GY-2958',
    environment: { PATH: process.env.PATH! },
    run: passingRun,
    retries: 0,
  });
  assert.equal(passing.build, 'pass');
  assert.deepEqual(passing.tests, { passed: 1, failed: [], files: 1 }, 'a passing check is recorded as run, never zero tests');
  assert.equal(trialFailureReason({ run: passing }), null);
});

test('unit:trial-reports-missing-test-check — a fixture with no selection script and no test or typecheck script yields a trial verdict and a master status line that say no test check is configured', async () => {
  assert.deepEqual(repositoryTrialChecks({ preMerge: [], scripts: { build: 'true' } }), []);
  assert.equal(noTestCheckConfigured, 'no test check configured');

  const repo = await managedRepo({
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true' } }),
  });
  const head = (() => {
    gitIn(repo.root, 'checkout', '-q', '--detach', repo.base);
    repo.write('README.md', 'x\n');
    gitIn(repo.root, 'add', '-A');
    gitIn(repo.root, 'commit', '-q', '-m', 'change');
    const sha = gitIn(repo.root, 'rev-parse', 'HEAD');
    gitIn(repo.root, 'checkout', '-q', 'main');
    return sha;
  })();
  const merged = await trialMerge(
    async args => String(await defaultChildRun('git', ['-C', repo.root, ...args], { env: { ...process.env, ...identity } })),
    { head, baseTip: repo.base },
  );
  assert.ok('mergeSha' in merged);

  const run = (async (command: string, args: string[], options: never) => {
    if (command !== 'npm') return defaultChildRun(command, args, options);
    return '';
  }) as never;
  const verdict = await runTrial({
    root: repo.root,
    base: await temporaryDirectory('trial-repo-checks-root', tmpdir()),
    mergeSha: merged.mergeSha,
    changedFiles: ['README.md'],
    timeoutMs: 120_000,
    key: 'GY-2958',
    environment: { PATH: process.env.PATH! },
    run,
    retries: 0,
  });
  assert.equal(verdict.build, 'pass');
  assert.deepEqual(verdict.tests, { passed: 0, failed: [noTestCheckConfigured], files: 0 });
  assert.match(verdict.logTail, /no test check configured/);
  assert.match(trialFailureReason({ run: verdict })!, /no test check configured/);

  const gate = trialTestGateStatus(repo.root);
  assert.deepEqual(gate, { configured: false, detail: noTestCheckConfigured });

  const config = {
    url: 'http://127.0.0.1:9',
    credentialFile: join(repo.root, 'credential'),
    repository: 'owner/fixture',
    baseBranch: 'main',
    hostId: 'test',
    workers: [],
    run: { intervalSeconds: 30 },
  } as unknown as MasterConfig;
  writeFileSync(config.credentialFile, 'token\n');
  const status = await masterStatusReport(
    repo.root,
    config,
    async () => ({ work: [], now: new Date().toISOString() }),
    async () => `${repo.base}\n`,
  );
  assert.deepEqual(status.trialTests, { configured: false, detail: noTestCheckConfigured }, 'master status surfaces the missing test check');
});

const twoFileFailure = [
  '✖ first case in a (1.2ms)',
  '  AssertionError: expected true',
  'test at tests/a.test.ts:10:3',
  '✖ second case in b (0.8ms)',
  '  AssertionError: expected false',
  'test at tests/b.test.ts:5:1',
].join('\n');

test('unit:repository-check-refusal-names-failing-tests — a repository test check whose npm test fails two named cases in two files refuses naming both files and the first case, and the verdict carries the log tail', async () => {
  const custom = repositoryCheckFailure('not ok 1 - spec/a.spec.js\ntest at spec/a.spec.js:1:1');
  assert.deepEqual(custom.files, ['spec/a.spec.js']);
  const parsed = repositoryCheckFailure(twoFileFailure);
  assert.deepEqual(parsed.files, ['tests/a.test.ts', 'tests/b.test.ts']);
  assert.equal(parsed.firstCase, 'first case in a');
  assert.equal(parsed.timedOut, false);

  const policy = {
    mode: 'local',
    mergeGate: { preMerge: [gateCheck('test', 'npm run test')], perCandidate: [] },
    candidateSchedule: null,
    deploy: { adapter: 'command', project: null, uat: null, production: null },
  };
  const repo = await managedRepo({
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
    'graphyard.json': JSON.stringify({ delivery: policy }),
    'test.js': 'process.exit(1);\n',
  });
  const head = (() => {
    gitIn(repo.root, 'checkout', '-q', '--detach', repo.base);
    repo.write('src/a.ts', 'export {};\n');
    gitIn(repo.root, 'add', '-A');
    gitIn(repo.root, 'commit', '-q', '-m', 'change');
    const sha = gitIn(repo.root, 'rev-parse', 'HEAD');
    gitIn(repo.root, 'checkout', '-q', 'main');
    return sha;
  })();
  const merged = await trialMerge(
    async args => String(await defaultChildRun('git', ['-C', repo.root, ...args], { env: { ...process.env, ...identity } })),
    { head, baseTip: repo.base },
  );
  assert.ok('mergeSha' in merged);

  const run = (async (command: string, args: string[], options: never) => {
    if (command !== 'npm') return defaultChildRun(command, args, options);
    if (args[0] === 'run' && args[1] === 'test') {
      throw Object.assign(new Error('Command failed: npm run test'), {
        status: 1, signal: null, stdout: twoFileFailure, stderr: '',
      });
    }
    return '';
  }) as never;
  const failing = await runTrial({
    root: repo.root,
    base: await temporaryDirectory('trial-repo-checks-root', tmpdir()),
    mergeSha: merged.mergeSha,
    changedFiles: ['src/a.ts'],
    timeoutMs: 120_000,
    key: 'GY-2960',
    environment: { PATH: process.env.PATH! },
    run,
    retries: 0,
  });
  assert.equal(failing.build, 'pass');
  assert.deepEqual(failing.tests.failed, ['tests/a.test.ts', 'tests/b.test.ts'], failing.logTail);
  assert.equal(failing.failingCase, 'first case in a');
  assert.match(failing.logTail, /first case in a/);
  assert.match(failing.logTail, /tests\/a\.test\.ts/);
  const reason = trialFailureReason({ run: failing })!;
  assert.match(reason, /^trial failed: tests tests\/a\.test\.ts, tests\/b\.test\.ts: first case in a\nfailing tests: second case in b\nlog tail:\n/);
  assert.equal(repositoryCheckFailure('✖ frame budget timed out (180000ms)\ntest at tests/frame-budget.test.ts:1:1').timedOut, true);
  assert.match(trialFailureReason({ run: { ...failing, tests: { passed: 0, failed: ['tests/frame-budget.test.ts'], files: 1 }, failingCase: 'frame budget', timedOut: true } })!, /timed out/);
});

test('unit:repository-check-base-failure-holds-head — the same failing repository check on the base tip holds the head as a base failure (no rework); a failure only the head has is the ordinary trial-failed refusal and grounds a rework', async () => {
  const caseTitle = 'unit:shared-failure — the base tip fails this too';
  const file = 'tests/shared.test.ts';
  const failingOut = [`✖ ${caseTitle} (3ms)`, '  AssertionError: boom', `test at ${file}:2:1`].join('\n');
  const policy = {
    mode: 'local',
    mergeGate: { preMerge: [gateCheck('test', 'npm run test')], perCandidate: [] },
    candidateSchedule: null,
    deploy: { adapter: 'command', project: null, uat: null, production: null },
  };
  const repo = await managedRepo({
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
    'graphyard.json': JSON.stringify({ delivery: policy }),
    'test.js': 'process.exit(1);\n',
  });
  const head = (() => {
    gitIn(repo.root, 'checkout', '-q', '--detach', repo.base);
    repo.write('src/change.ts', 'export {};\n');
    gitIn(repo.root, 'add', '-A');
    gitIn(repo.root, 'commit', '-q', '-m', 'change');
    const sha = gitIn(repo.root, 'rev-parse', 'HEAD');
    gitIn(repo.root, 'checkout', '-q', 'main');
    return sha;
  })();
  const merged = await trialMerge(
    async args => String(await defaultChildRun('git', ['-C', repo.root, ...args], { env: { ...process.env, ...identity } })),
    { head, baseTip: repo.base },
  );
  assert.ok('mergeSha' in merged);

  const runFor = (failOn: ReadonlySet<string>) => {
    let checkedOut = '';
    return (async (command: string, args: string[], options: never) => {
      if (command === 'git' && args.includes('worktree') && args.includes('add')) {
        checkedOut = args.at(-1)!.toLowerCase();
        return defaultChildRun(command, args, options);
      }
      if (command !== 'npm') return defaultChildRun(command, args, options);
      if (args[0] === 'run' && args[1] === 'test') {
        if (failOn.has(checkedOut)) {
          throw Object.assign(new Error('Command failed: npm run test'), {
            status: 1, signal: null, stdout: failingOut, stderr: '',
          });
        }
        return 'ok\n';
      }
      return '';
    }) as never;
  };

  const both = await runMergeTrial({
    root: repo.root,
    base: await temporaryDirectory('trial-repo-checks-root', tmpdir()),
    mergeSha: merged.mergeSha,
    changedFiles: ['src/change.ts'],
    proofs: [],
    proofFiles: [],
    baseTip: repo.base,
    timeoutMs: 120_000,
    key: 'GY-2960',
    environment: { PATH: process.env.PATH! },
    run: runFor(new Set([merged.mergeSha.toLowerCase(), repo.base.toLowerCase()])),
    retries: 0,
    remove: async () => {},
  });
  assert.ok(failureIsBase(both), `base failure expected: ${JSON.stringify(both.base)}`);
  assert.ok(both.base!.files.includes(file), `base files: ${both.base!.files.join(',')}`);
  const heldReason = baseFailureReason(both.base!);
  assert.match(heldReason, new RegExp(`^base failure: tests ${file.replaceAll('.', '\\.')} fail on the base tip ${repo.base}`));
  assert.match(heldReason, /shared-failure/);

  const heldEvents: MergeRecordEvent[] = [];
  const heldWork = {
    id: 'w-2960', key: 'GY-2960',
    candidate: { sha: head, baseSha: repo.base, pr: 1, branch: 'graphyard/gy-2960-1', author: 'worker' },
    submission: { epoch: 1, pr: 1 },
    criteria: [],
  } as unknown as Work;
  const heldPorts: MergePorts = {
    baseBranch: 'main', now: () => Date.parse('2030-01-01T00:00:00Z'),
    fetch: async () => repo.base,
    merge: async () => ({ mergeSha: merged.mergeSha, files: ['src/change.ts'] }),
    trial: async () => both,
    push: async () => 'pushed',
    holds: async () => false,
    record: async (_work, event) => { heldEvents.push(event); },
  };
  const held = await mergeOne(heldPorts, heldWork);
  assert.equal(held.outcome, 'requeued', 'a base failure holds the head, never reworks it');
  assert.equal(held.reason, heldReason);
  const heldRefusal = heldEvents.find(event => event.kind === 'refused');
  assert.ok(heldRefusal && heldRefusal.kind === 'refused');
  assert.equal(trialFailedGround({
    candidate: heldWork.candidate,
    mergeLedger: { key: 'GY-2960', state: 'refused', head, baseTip: null, mergeSha: null, risk: null, intentAt: null, pushedAt: null, observedTip: null, refusal: { kind: 'merge', reason: heldRefusal.reason, cause: 'host-fault' }, events: 1 },
  }), null, 'a base-failure refusal grounds no rework');

  clearBaseTipCheckCache();
  const headOnly = await runMergeTrial({
    root: repo.root,
    base: await temporaryDirectory('trial-repo-checks-root', tmpdir()),
    mergeSha: merged.mergeSha,
    changedFiles: ['src/change.ts'],
    proofs: [],
    proofFiles: [],
    baseTip: repo.base,
    timeoutMs: 120_000,
    key: 'GY-2960-head',
    environment: { PATH: process.env.PATH! },
    run: runFor(new Set([merged.mergeSha.toLowerCase()])),
    retries: 0,
    remove: async () => {},
  });
  assert.equal(headOnly.base, undefined, 'a failure only the head has is not the base\'s');
  assert.deepEqual(headOnly.tests.failed, [file], headOnly.logTail);
  const headReason = trialFailureReason({ run: headOnly })!;
  assert.match(headReason, new RegExp(`^trial failed: tests ${file.replaceAll('.', '\\.')}`));
  const reworkEvents: MergeRecordEvent[] = [];
  const reworkWork = {
    id: 'w-2960b', key: 'GY-2960b',
    candidate: { sha: head, baseSha: repo.base, pr: 2, branch: 'graphyard/gy-2960-2', author: 'worker' },
    submission: { epoch: 1, pr: 2 },
    criteria: [],
  } as unknown as Work;
  const reworkPorts: MergePorts = {
    baseBranch: 'main', now: () => Date.parse('2030-01-01T00:00:00Z'),
    fetch: async () => repo.base,
    merge: async () => ({ mergeSha: merged.mergeSha, files: ['src/change.ts'] }),
    trial: async () => headOnly,
    push: async () => 'pushed',
    holds: async () => false,
    record: async (_work, event) => { reworkEvents.push(event); },
  };
  const reworked = await mergeOne(reworkPorts, reworkWork);
  assert.equal(reworked.outcome, 'refused');
  assert.equal(reworked.reason, headReason);
  const refusal = reworkEvents.find(event => event.kind === 'refused');
  assert.ok(refusal && refusal.kind === 'refused');
  assert.ok(trialFailedGround({
    candidate: reworkWork.candidate,
    mergeLedger: { key: 'GY-2960b', state: 'refused', head, baseTip: null, mergeSha: null, risk: null, intentAt: null, pushedAt: null, observedTip: null, refusal: { kind: 'merge', reason: refusal.reason, cause: 'trial-failed' }, events: 1 },
  }), 'an ordinary trial-failed refusal grounds a rework');
});

test('unit:repository-check-rerun-keeps-new-failures — a whole-check rerun that drops the first failing file but fails another keeps the new file on the verdict so trialFailureReason still refuses', async () => {
  const head = 'a'.repeat(40), tip = 'b'.repeat(40);
  const firstFile = 'tests/a.test.ts', nextFile = 'tests/b.test.ts';
  const firstTap = `TAP version 13\n# Subtest: ${firstFile}\n    not ok 1 - case a\n    1..1\nnot ok 1 - ${firstFile}\n1..1\n`;
  const rerunTap = `TAP version 13\n# Subtest: ${nextFile}\n    not ok 1 - case b\n    1..1\nnot ok 1 - ${nextFile}\n1..1\n`;
  const first: MergeTrialRun = { build: 'pass', tests: { passed: 0, failed: [firstFile], files: 1 }, durationMs: 1, logTail: 'log for case a', files: [firstFile], proofs: {}, runnerExit: 1, failingCase: 'case a' };
  const attributed = await attributeFailures(first, firstTap,
    { root: '/coordinator', base: '/coordinator', mergeSha: head, changedFiles: ['src/a.ts'], proofs: [], proofFiles: [], baseTip: tip, timeoutMs: 60_000 },
    async () => '',
    async (commit) => commit === head
      ? { run: { build: 'pass', tests: { passed: 0, failed: [nextFile], files: 1 }, durationMs: 1, logTail: 'log for case b', runnerExit: 1, failingCase: 'case b' }, tap: rerunTap }
      : { run: { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '' }, tap: 'ok\n' });
  assert.deepEqual(attributed.tests.failed, [nextFile], 'the newly observed rerun failure stays on the verdict');
  assert.equal(attributed.failingCase, 'case b', 'the refusal case is the rerun\'s, not the flaked first-run case');
  assert.match(attributed.logTail, /case b/, 'the diagnostic log is the rerun\'s');
  assert.equal(attributed.base, undefined, 'a failure only the head\'s rerun has is not the base\'s');
  assert.match(trialFailureReason({ run: attributed })!, /tests\/b\.test\.ts: case b/, 'the refusal names the still-failing file and its case');
});

test('unit:base-tip-check-cache-skips-unavailable — a base retest that reaches no verdict is not cached, so the next candidate retries and can hold as a base failure', async () => {
  clearBaseTipCheckCache();
  const head = 'c'.repeat(40), tip = 'd'.repeat(40);
  const file = 'tests/shared.test.ts', caseTitle = 'unit:shared — both tips fail';
  const tap = `TAP version 13\n# Subtest: ${file}\n    not ok 1 - ${caseTitle}\n    1..1\nnot ok 1 - ${file}\n1..1\n`;
  const first: MergeTrialRun = { build: 'pass', tests: { passed: 0, failed: [file], files: 1 }, durationMs: 1, logTail: '', files: [file], proofs: {}, runnerExit: 1 };
  const input = { root: '/coordinator', base: '/coordinator', mergeSha: head, changedFiles: ['src/a.ts'], proofs: [], proofFiles: [], baseTip: tip, timeoutMs: 60_000 };
  let baseAttempts = 0;
  const verdict = (files: string[]) => ({ build: 'pass' as const, tests: { passed: 0, failed: files, files: files.length }, durationMs: 1, logTail: '', runnerExit: 1 });
  const retest = async (commit: string, files: string[]) => {
    if (commit === head) return { run: verdict(files), tap };
    baseAttempts++;
    if (baseAttempts === 1) return null;
    return { run: verdict(files), tap };
  };
  const missed = await attributeFailures(first, tap, input, async () => '', retest);
  assert.equal(missed.base, undefined, 'a miss attributes nothing');
  assert.equal(baseAttempts, 1);
  const retried = await attributeFailures(first, tap, input, async () => '', retest);
  assert.equal(baseAttempts, 2, 'the unavailable base result was not cached');
  assert.ok(failureIsBase(retried), 'the retry can hold as a base failure once the base answers');
  assert.deepEqual(retried.base!.files, [file]);
  clearBaseTipCheckCache();
});

test('unit:base-tip-check-cache-bounds — a new tip drops the previous tip\'s entries and the cache never holds more than its bound', async () => {
  clearBaseTipCheckCache();
  const head = 'e'.repeat(40);
  const tip1 = '1'.repeat(40), tip2 = '2'.repeat(40);
  const verdict = (files: string[]) => ({ build: 'pass' as const, tests: { passed: 0, failed: files, files: files.length }, durationMs: 1, logTail: '', runnerExit: 1 });
  let baseRuns = 0;
  // Attribute FILE's failure on TIP; a base retest that runs (a cache miss) counts in baseRuns.
  const attribute = (tip: string, file = 'tests/bound.test.ts') => {
    const tap = `TAP version 13\n# Subtest: ${file}\n    not ok 1 - unit:bound — base fails\n    1..1\nnot ok 1 - ${file}\n1..1\n`;
    const first: MergeTrialRun = { build: 'pass', tests: { passed: 0, failed: [file], files: 1 }, durationMs: 1, logTail: '', files: [file], proofs: {}, runnerExit: 1 };
    return attributeFailures(first, tap,
      { root: '/coordinator', base: '/coordinator', mergeSha: head, changedFiles: ['src/a.ts'], proofs: [], proofFiles: [], baseTip: tip, timeoutMs: 60_000 },
      async () => '', async (commit, files) => { if (commit !== head) baseRuns++; return { run: verdict(files), tap }; });
  };
  await attribute(tip1); await attribute(tip1);
  assert.equal(baseRuns, 1, 'one usable base tip is remembered');
  await attribute(tip2); await attribute(tip1);
  assert.equal(baseRuns, 3, 'a new tip drops the previous tip\'s entry rather than retaining both');
  // One more than the bound of distinct failing-file keys on the live tip: the oldest is evicted, the newest kept.
  for (let i = 0; i <= baseTipCheckCacheLimit; i++) await attribute(tip2, `tests/f${i}.test.ts`);
  const filled = baseRuns;
  await attribute(tip2, `tests/f${baseTipCheckCacheLimit}.test.ts`);
  assert.equal(baseRuns, filled, 'the newest entry is kept');
  await attribute(tip2, 'tests/f0.test.ts');
  assert.equal(baseRuns, filled + 1, `the cache holds no more than its bound of ${baseTipCheckCacheLimit}`);
  clearBaseTipCheckCache();
});


test('unit:trial-declared-selection — a non-Node repository selects and shards its own layout and counts declared conditional checks', async () => {
  const preMerge = [
    { ...gateCheck('ui', 'check-ui'), paths: ['frontend/'] },
    { ...gateCheck('specs', 'check-specs'), selection: { command: 'select-specs', pattern: '^spec/.*[.]spec[.]js$' } },
  ];
  const repo = await managedRepo({ 'graphyard.json': JSON.stringify({ delivery: { mergeGate: { preMerge } } }) });
  assert.deepEqual(trialTestGateStatus(repo.root), { configured: true, via: 'checks', checks: ['ui', 'specs'] });
  const commands: string[] = [], selected: string[] = [];
  const run: typeof defaultChildRun = async (command, args, options) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    commands.push(command);
    if (command === 'select-specs') {
      assert.deepEqual(args, ['frontend/app.js']);
      return 'selected specs:\nspec/a.spec.js\nspec/b.spec.js\n';
    }
    if (command === 'check-specs') {
      const files = readFileSync(args[args.indexOf('--files-from') + 1]!, 'utf8').trim().split('\n');
      assert.equal(files.length, 1, 'each allocated core runs one shard');
      selected.push(...files);
      writeFileSync(args[args.indexOf('--durations') + 1]!, files.map(file => JSON.stringify({ file, passed: true, durationMs: 1 })).join('\n'));
    }
    return '';
  };
  const verdict = await runTrial({ root: repo.root, base: await temporaryDirectory('declared-trial'), mergeSha: repo.base,
    changedFiles: ['frontend/app.js'], timeoutMs: 60_000, run, retries: 0, cores: 2, checkoutRoots: [] });
  assert.deepEqual(commands, ['check-ui', 'select-specs', 'check-specs', 'check-specs']);
  assert.deepEqual(selected.sort(), ['spec/a.spec.js', 'spec/b.spec.js']);
  assert.deepEqual(verdict.tests, { passed: 3, failed: [], files: 3 });
});
