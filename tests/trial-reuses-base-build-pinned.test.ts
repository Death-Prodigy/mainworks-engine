import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { keptBaseBuild, keptBaseBuildMarker, runTrialAttempt } from '../src/merge-writer/trial.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4374 AC-1: in GY-4370's merge trial on 37ad1d0e39b4, tests/trial-reuses-base-build.test.ts
// failed with "the tip was built once for both passes: 2 !== 1". When pass 1 finished building
// and released <entry>.lock (while still holding <entry>.use-<id> to run tests) right between
// pass 2's pre-lock check and takeKeptLock(), pass 2 acquired <entry>.lock, saw pass 1's live
// use before checking keptTreeReady(), fell back to a fresh unkept checkout, and built a second time.
const proof = 'unit:trial-reuses-base-build-pinned';

const identity = {
  GIT_AUTHOR_NAME: 'Someone',
  GIT_AUTHOR_EMAIL: 'someone@example.com',
  GIT_COMMITTER_NAME: 'Someone',
  GIT_COMMITTER_EMAIL: 'someone@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } }).trim();
const policy = {
  mode: 'local',
  mergeGate: { preMerge: [{ check: 'test', command: 'npm run test', source: 'script', reason: 'fixture' }], perCandidate: [] },
  candidateSchedule: null,
  deploy: { adapter: 'command', project: null, uat: null, production: null },
};

test(`${proof} — a waiting pass that acquires the kept-tree lock right after the builder releases it reuses the built tree instead of rebuilding`, { timeout: 60_000 }, async () => {
  const { root } = await gitRepo({
    label: 'base-build-race-pinned',
    files: {
      'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
      'graphyard.json': JSON.stringify({ delivery: policy }),
      'test.js': `console.log('ok 1 - pass');\n`,
    },
  });
  const base = gitIn(root, 'rev-parse', 'HEAD');
  gitIn(root, 'checkout', '-q', '--detach');

  const baseRoot = await temporaryDirectory('gy-4374-pinned', tmpdir());
  const kept = keptBaseBuild(baseRoot, base);
  const lockPath = `${kept}.lock`;

  let builds = 0;
  let tests = 0;
  let enteredBuild!: () => void;
  const firstEnteredBuild = new Promise<void>(resolve => { enteredBuild = resolve; });
  let releaseBuild!: () => void;
  const buildGate = new Promise<void>(resolve => { releaseBuild = resolve; });
  let enteredFirstTest!: () => void;
  const firstEnteredTest = new Promise<void>(resolve => { enteredFirstTest = resolve; });
  let releaseFirstTest!: () => void;
  const firstTestGate = new Promise<void>(resolve => { releaseFirstTest = resolve; });

  const run: ChildRun = async (command, args, options) => {
    options = { ...options, wrapper: undefined };
    if (command === 'git') return defaultChildRun(command, args, { ...options, env: { ...process.env, ...identity, ...options?.env } });
    if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
      const count = ++builds;
      if (count === 1) {
        enteredBuild();
        await buildGate;
      } else {
        // Unblock pass 1's test if pass 2 erroneously fell back to rebuilding (base tip).
        releaseFirstTest();
      }
      return '';
    }
    if (command === 'npm' && (args[0] === 'test' || (args[0] === 'run' && args[1] === 'test'))) {
      const count = ++tests;
      if (count === 1) {
        enteredFirstTest();
        await firstTestGate;
      } else {
        releaseFirstTest();
      }
      return defaultChildRun('node', ['test.js'], options);
    }
    return '';
  };

  // Test seam: intercept the waiting pass's mkdir(lock) inside takeKeptLock() right after its
  // pre-lock check saw no .built marker. Release pass 1's build and wait until pass 1 enters its
  // test step (so .built is written, .lock is removed, and pass 1's .use-<id> is still live),
  // then let pass 2's mkdir(lock) proceed so it deterministically wins the lock with a live use.
  const originalMkdir = fsPromises.mkdir;
  let lockAttempts = 0;
  fsPromises.mkdir = (async (...args: Parameters<typeof originalMkdir>) => {
    if (args[0] === lockPath && ++lockAttempts === 2) {
      releaseBuild();
      await firstEnteredTest;
    }
    return originalMkdir(...args);
  }) as typeof originalMkdir;
  syncBuiltinESMExports();

  try {
    const pass = () => runTrialAttempt({
      root, base: baseRoot, mergeSha: base, baseTip: base, changedFiles: ['test.js'],
      timeoutMs: 60_000, caches: true, run, environment: { PATH: process.env.PATH! },
    });

    const firstPromise = pass();
    await firstEnteredBuild;
    const secondPromise = pass().finally(() => releaseFirstTest());

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(first.build, 'pass');
    assert.equal(second.build, 'pass');
    assert.equal(builds, 1, 'the tip was built once for both passes');
    assert.match(second.logTail, /reused: an earlier pass already built this commit/);
    assert.ok(existsSync(keptBaseBuildMarker(kept)), 'the building pass marked the kept tree built');
  } finally {
    releaseBuild();
    releaseFirstTest();
    fsPromises.mkdir = originalMkdir;
    syncBuiltinESMExports();
  }
});
