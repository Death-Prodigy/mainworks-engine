import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { keptBaseBuild, runTrialAttempt } from '../src/merge-writer/trial.js';
import { stateDirectory } from '../src/install/layout.js';

const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

/** Extract `[source, target]` writable bind mounts from a trial container wrapper (Docker or nested bwrap). */
function writableMounts(wrapper: readonly string[]): [string, string][] {
  if (wrapper[0] === 'bwrap') {
    const found: [string, string][] = [];
    for (let i = 1; i < wrapper.length; i++) {
      if (wrapper[i] === '--bind') { found.push([wrapper[i + 1]!, wrapper[i + 2]!]); i += 2; }
    }
    return found;
  }
  const spec = JSON.parse(wrapper[5]!) as { mounts: [string, string, boolean][] };
  return spec.mounts.filter(([, , readonly]) => !readonly).map(([source, target]) => [source, target]);
}

// GY-4227: concurrent local catalog lanes (or trials) on the same verified commit share its kept
// built tree. Each container runs scripts/e2e-serve.mjs on 127.0.0.1:4391 and writes
// .graphyard/e2e-serve-4391.json into the checkout. Without a per-trial private .graphyard mount
// over the shared kept tree, one lane overwrites the other's seed file and e2e:create-work-item
// fails with ".graphyard/e2e-serve-4391.json names another serve's credentials".
test('unit:e2e-create-work-item-pinned — concurrent trials sharing a kept built tree each mount a private .graphyard directory', { timeout: 120_000 }, async () => {
  const policy = {
    mode: 'local',
    mergeGate: { preMerge: [{ check: 'test', command: 'npm test', source: 'script', reason: 'fixture' }], perCandidate: [] },
  };
  const { root } = await gitRepo({ label: 'gy-4227-kept-state', files: {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'true' } }),
    'graphyard.json': JSON.stringify({ delivery: policy }),
  } });
  const sha = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', root, 'checkout', '-q', '--detach']);

  const baseRoot = await temporaryDirectory('gy-4227-trials', tmpdir());
  const observedWrappers: (readonly string[] | undefined)[] = [];
  let releaseSecond!: () => void;
  let firstInTest!: () => void;
  const bothInTest = new Promise<void>(resolve => { firstInTest = resolve; });
  let testCalls = 0;

  const run: ChildRun = async (command, args, options) => {
    if (command === 'git') return defaultChildRun(command, args, { ...options, wrapper: undefined, env: { ...process.env, ...identity, ...options?.env } });
    if (command === 'npm' && args.includes('build')) return '';
    if (command === 'npm' && args.includes('test')) {
      testCalls++;
      if (testCalls >= 2) observedWrappers.push(options?.wrapper);
      if (testCalls === 2) {
        firstInTest();
        await new Promise<void>(resolve => { releaseSecond = resolve; });
      } else if (testCalls === 3) {
        releaseSecond();
      }
      return 'ok 1 - pass\n';
    }
    return '';
  };

  const pass = () => runTrialAttempt({
    root, base: baseRoot, mergeSha: sha, baseTip: sha, changedFiles: ['package.json'],
    timeoutMs: 60_000, caches: true, run, environment: { PATH: process.env.PATH! },
  });

  // First pass populates the kept built tree for `sha`.
  const warm = await pass();
  assert.equal(warm.build, 'pass');
  const kept = realpathSync(keptBaseBuild(baseRoot, sha));
  const stateDir = stateDirectory(kept);

  // Two concurrent passes reuse the same kept built tree simultaneously.
  const first = pass();
  await bothInTest;
  const second = pass();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.build, 'pass');
  assert.equal(two.build, 'pass');
  assert.equal(observedWrappers.length, 2, 'both concurrent passes ran in trial containers');

  const mountOne = writableMounts(observedWrappers[0]!).find(([, target]) => target === stateDir);
  const mountTwo = writableMounts(observedWrappers[1]!).find(([, target]) => target === stateDir);
  assert.ok(mountOne, `first concurrent pass must mount a private directory over ${stateDir}`);
  assert.ok(mountTwo, `second concurrent pass must mount a private directory over ${stateDir}`);
  assert.notEqual(mountOne[0], stateDir, 'first pass must not bind the shared kept state directory itself');
  assert.notEqual(mountTwo[0], stateDir, 'second pass must not bind the shared kept state directory itself');
  assert.notEqual(mountOne[0], mountTwo[0], 'concurrent passes sharing a kept tree must have distinct state mounts');
  assert.equal(existsSync(join(stateDir, 'e2e-serve-4391.json')), false, 'shared kept state directory stays clean');
});
