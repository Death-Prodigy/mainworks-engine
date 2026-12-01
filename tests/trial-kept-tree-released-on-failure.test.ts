import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { keptBaseBuild, keptBaseBuildMarker, runTrialAttempt } from '../src/merge-writer/trial.js';
import { git as gitIn, gitRepo } from './helpers/git-repo.js';
import { gitIdentity, trialPolicy } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4411 review: a pass whose kept-tree acquisition throws after taking <entry>.lock and
// <entry>.use-<id> (here the `git worktree add`) must drop both, as runTrialAttempt did before
// the acquisition moved into its own function; otherwise every later pass on that commit waits
// for the live daemon's stale lock until its deadline.
const proof = 'unit:trial-kept-tree-released-on-failure';

test(`${proof} — a failed kept-tree worktree add releases the lock and use, so the next pass on that commit builds it`, { timeout: 60_000 }, async () => {
  const { root } = await gitRepo({ label: 'kept-tree-released', files: {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
    'graphyard.json': JSON.stringify({ delivery: trialPolicy }),
    'test.js': `console.log('ok 1 - pass');\n`,
  } });
  const base = gitIn(root, 'rev-parse', 'HEAD');
  gitIn(root, 'checkout', '-q', '--detach');
  const baseRoot = await temporaryDirectory('gy-4411-kept', tmpdir());
  const kept = keptBaseBuild(baseRoot, base);
  let failAdd = true, builds = 0;
  const run: ChildRun = async (command, args, options) => {
    options = { ...options, wrapper: undefined };
    if (command === 'git') {
      if (failAdd && args.includes('worktree') && args.includes('add') && args.some(arg => arg.includes(basename(kept)) || arg.endsWith('/checkout'))) {
        failAdd = false;
        throw Object.assign(new Error('Command failed: git worktree add'), { status: 128, signal: null, stdout: '', stderr: 'fatal: injected' });
      }
      return defaultChildRun(command, args, { ...options, env: { ...process.env, ...gitIdentity, ...options?.env } });
    }
    if (command === 'npm' && args[0] === 'run' && args[1] === 'build') { builds++; return ''; }
    if (command === 'npm' && (args[0] === 'test' || (args[0] === 'run' && args[1] === 'test'))) return defaultChildRun('node', ['test.js'], options);
    return '';
  };
  const pass = (timeoutMs: number) => runTrialAttempt({ root, base: baseRoot, mergeSha: base, baseTip: base, changedFiles: ['test.js'], timeoutMs, caches: true, run, environment: { PATH: process.env.PATH! } });

  await pass(60_000).catch(() => null);
  assert.equal(failAdd, false, 'the kept-tree worktree add was attempted and failed');
  const left = (existsSync(baseRoot) ? readdirSync(baseRoot) : []).filter(name => name.startsWith(basename(kept)) && (name.includes('.lock') || name.includes('.use-')));
  assert.deepEqual(left, [], 'the failed pass dropped its kept-tree lock and use');

  const second = await pass(5_000);
  assert.equal(second.build, 'pass');
  assert.equal(builds, 1, 'the next pass built the commit in the kept tree');
  assert.ok(existsSync(keptBaseBuildMarker(kept)), 'the next pass marked the kept tree built');
});
