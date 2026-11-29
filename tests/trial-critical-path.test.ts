import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { readTrialTimings, recordTrialTimings, type TrialTimings } from '../src/merge-writer/trial-timings.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { machineName } from '../src/model/machine-load.js';

const allFiles = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map(name => `tests/${name}.test.ts`);

/** A repository whose test runner sleeps per-file from delays.json and reports durations from durations.json. */
async function fixtureRepo() {
  const base = await temporaryDirectory('trial-critical-path-base');
  const { root, git } = await gitRepo({ label: 'trial-critical-path-repo', files: {
    '.gitignore': 'node_modules\n.graphyard\n',
    'package.json': JSON.stringify({ name: 'critical-path-fixture', scripts: { build: 'node -e ""' } }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'graphyard.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{
      check: 'test', command: 'node scripts/run-tests.mjs', source: 'script', reason: 'fixture',
      selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' },
    }] } } }),
    'scripts/select.mjs': 'console.log("tests/alpha.test.ts");\n',
    'scripts/run-tests.mjs': `import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const files = readFileSync(process.argv[process.argv.indexOf('--files-from') + 1], 'utf8').split('\\n').filter(Boolean);
const durations = JSON.parse(readFileSync('durations.json', 'utf8'));
const delays = JSON.parse(readFileSync('delays.json', 'utf8'));
const waitMs = Math.max(0, ...files.map(file => delays[file] ?? 0));
if (waitMs > 0) await delay(waitMs);
const results = files.map(file => ({ file, durationMs: durations[file] ?? 50, passed: true }));
for (const r of results) console.log('ok - ' + r.file);
writeFileSync(process.argv[process.argv.indexOf('--durations') + 1], results.map(r => JSON.stringify(r)).join('\\n') + '\\n');
`,
    ...Object.fromEntries(allFiles.map(file => [file, '// fixture\n'])),
  } });
  mkdirSync(join(root, '.graphyard'));
  const commit = (durations: Record<string, number>, delays: Record<string, number>) => {
    writeFileSync(join(root, 'durations.json'), JSON.stringify(durations));
    writeFileSync(join(root, 'delays.json'), JSON.stringify(delays));
    git('add', '-A');
    git('commit', '-qm', 'timings');
    return git('rev-parse', 'HEAD');
  };
  return { root, base, commit };
}

const directRunner = (): ChildRun => async (command, args, { wrapper: _wrapper, ...options } = {}) => {
  if (command === 'npm' && args[0] === 'ci') { mkdirSync(join(options.cwd!, 'node_modules'), { recursive: true }); return 'added 0 packages'; }
  return defaultChildRun(command, args, options);
};

const runShardedTrial = (repo: { root: string; base: string }, mergeSha: string, key: string, selected: string[]) => runTrial({
  root: repo.root, base: repo.base, mergeSha, changedFiles: selected, timeoutMs: 120_000, key,
  caches: false, retries: 0, run: directRunner(), selectFiles: async () => selected,
  groupSize: 2, cores: 4, memory: async () => ({ availableBytes: 32 * 1024 ** 3, totalBytes: 32 * 1024 ** 3 }),
  remote: { hosts: [] },
});

async function statusOf(root: string) {
  const credentials = await temporaryDirectory('trial-critical-path-creds');
  const config = masterConfigSchema.parse({
    version: 1, url: 'http://127.0.0.1:9', credentialFile: join(credentials, 'coordinator.token'), cliPath: '/bin/graphyard',
    repository: 'owner/timings', baseBranch: 'main', githubAppId: 1234, hostId: 'timings-host', masterAgentName: 'graphyard-master-timings', workers: [],
  });
  await writeFile(daemonStatePath(config), JSON.stringify(emptyDaemonState(config)));
  const run = async (command: string, args: string[]) =>
    isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`;
  return masterStatusReport(root, config, async path => {
    if (path === 'work-snapshot') return { work: [], now: new Date().toISOString() };
    throw Object.assign(new Error('absent'), { status: 404 });
  }, run);
}

test('integration:trial-critical-path-shown — lead status ranks the file most often on the last shard first even when another file is slower overall, and names each trial\'s last shard machine and duration', { timeout: 180_000 }, async () => {
  const repo = await fixtureRepo();
  const empty = await statusOf(repo.root);
  assert.equal(empty.trialCriticalPath, null, 'no trial yet, no critical path');

  // Trial 1: shard 1 [alpha(30s), beta(0.5s)] finishes fast; shard 2 [gamma(4s), delta(2s)] finishes last.
  const first = repo.commit(
    { 'tests/alpha.test.ts': 30_000, 'tests/beta.test.ts': 500, 'tests/gamma.test.ts': 4_000, 'tests/delta.test.ts': 2_000 },
    { 'tests/gamma.test.ts': 250 },
  );
  // Trial 2: shard 1 [alpha(32s), delta(1s)] finishes fast; shard 2 [gamma(6s), epsilon(3s)] finishes last.
  const second = repo.commit(
    { 'tests/alpha.test.ts': 32_000, 'tests/delta.test.ts': 1_000, 'tests/gamma.test.ts': 6_000, 'tests/epsilon.test.ts': 3_000 },
    { 'tests/gamma.test.ts': 250 },
  );
  // Trial 3 (release check): shard 1 [alpha(28s), beta(1.5s)] finishes last; shard 2 [gamma(5s), delta(2s)] finishes fast.
  const third = repo.commit(
    { 'tests/alpha.test.ts': 28_000, 'tests/beta.test.ts': 1_500, 'tests/gamma.test.ts': 5_000, 'tests/delta.test.ts': 2_000 },
    { 'tests/alpha.test.ts': 250 },
  );

  await runShardedTrial(repo, first, 'GY-1', ['tests/alpha.test.ts', 'tests/beta.test.ts', 'tests/gamma.test.ts', 'tests/delta.test.ts']);
  await runShardedTrial(repo, second, 'GY-2', ['tests/alpha.test.ts', 'tests/delta.test.ts', 'tests/gamma.test.ts', 'tests/epsilon.test.ts']);
  await runShardedTrial(repo, third, gateTrialKey, ['tests/alpha.test.ts', 'tests/beta.test.ts', 'tests/gamma.test.ts', 'tests/delta.test.ts']);

  const stored = readTrialTimings(repo.root);
  assert.equal(stored.length, 3);

  const report = await statusOf(repo.root);

  // alpha is slowest overall, but gamma sat on the last shard in 2 of 3 trials and must rank first.
  assert.equal(report.slowestTrialFiles?.files[0]?.file, 'tests/alpha.test.ts');
  assert.equal(report.slowestTrialFiles?.files[0]?.medianSeconds, 30);

  assert.ok(report.trialCriticalPath, 'lead status includes trialCriticalPath beside slowestTrialFiles');
  assert.equal(report.trialCriticalPath.trials, 3);
  assert.deepEqual(report.trialCriticalPath.files, [
    { file: 'tests/gamma.test.ts', trials: 2, medianSeconds: 5 },
    { file: 'tests/alpha.test.ts', trials: 1, medianSeconds: 28 },
    { file: 'tests/epsilon.test.ts', trials: 1, medianSeconds: 3 },
    { file: 'tests/delta.test.ts', trials: 1, medianSeconds: 2 },
    { file: 'tests/beta.test.ts', trials: 1, medianSeconds: 1.5 },
  ]);

  const localMachine = machineName(hostname());
  assert.equal(report.trialCriticalPath.recentTrials.length, 3);
  assert.deepEqual(
    report.trialCriticalPath.recentTrials.map(t => ({ run: t.run, commit: t.commit, shard: t.shard, machine: t.machine, slowestFiles: t.slowestFiles })),
    [
      { run: 'merge trial', commit: first, shard: 2, machine: localMachine, slowestFiles: [{ file: 'tests/gamma.test.ts', seconds: 4 }, { file: 'tests/delta.test.ts', seconds: 2 }] },
      { run: 'merge trial', commit: second, shard: 2, machine: localMachine, slowestFiles: [{ file: 'tests/gamma.test.ts', seconds: 6 }, { file: 'tests/epsilon.test.ts', seconds: 3 }] },
      { run: 'release check', commit: third, shard: 1, machine: localMachine, slowestFiles: [{ file: 'tests/alpha.test.ts', seconds: 28 }, { file: 'tests/beta.test.ts', seconds: 1.5 }] },
    ],
  );
  for (const trial of report.trialCriticalPath.recentTrials) {
    assert.ok(trial.durationSeconds >= 0.2, `expected last shard duration >= 0.2s, got ${trial.durationSeconds}`);
  }
});

test('unit:trial-critical-path-bounds — ignores legacy records without lastShard, bounds to the last 20 trials, and preserves remote machine names', async () => {
  const dir = await temporaryDirectory('trial-critical-path-bounds');
  mkdirSync(join(dir, '.graphyard'));

  // Legacy records without lastShard produce null trialCriticalPath while slowestTrialFiles still works.
  await recordTrialTimings(dir, { at: '2026-11-29T00:00:00.000Z', run: 'merge trial', commit: 'a'.repeat(40), files: { 'tests/old.test.ts': 9000 } });
  const legacy = await statusOf(dir);
  assert.ok(legacy.slowestTrialFiles);
  assert.equal(legacy.trialCriticalPath, null);

  // Record 25 trials: the first 5 (with tests/early.test.ts on the last shard) must roll off the 20-trial window.
  for (let i = 0; i < 25; i++) {
    const early = i < 5;
    const entry: TrialTimings = {
      at: new Date(Date.parse('2026-11-29T01:00:00.000Z') + i * 60_000).toISOString(),
      run: 'merge trial',
      commit: `${i.toString(16).padStart(40, '0')}`,
      files: { 'tests/heavy.test.ts': 40_000, [early ? 'tests/early.test.ts' : 'tests/tail.test.ts']: 3_000 + i * 100 },
      lastShard: {
        shard: (i % 4) + 1,
        machine: i % 2 === 0 ? 'build-a' : 'build-b',
        durationMs: 12_000 + i * 100,
        files: { [early ? 'tests/early.test.ts' : 'tests/tail.test.ts']: 3_000 + i * 100 },
      },
    };
    await recordTrialTimings(dir, entry);
  }

  const report = await statusOf(dir);
  assert.ok(report.trialCriticalPath);
  assert.equal(report.trialCriticalPath.trials, 20);
  assert.equal(report.trialCriticalPath.recentTrials.length, 20);
  assert.equal(report.trialCriticalPath.files[0]?.file, 'tests/tail.test.ts');
  assert.equal(report.trialCriticalPath.files[0]?.trials, 20);
  assert.ok(!report.trialCriticalPath.files.some(f => f.file === 'tests/early.test.ts'), 'trials older than the last 20 rolled off');
  assert.deepEqual(new Set(report.trialCriticalPath.recentTrials.map(t => t.machine)), new Set(['build-a', 'build-b']));
});
