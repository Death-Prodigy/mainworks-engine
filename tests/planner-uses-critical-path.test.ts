import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { recordTrialTimings } from '../src/merge-writer/trial-timings.js';
import { runPlanner } from '../src/master/planner.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { gitRepo } from './helpers/git-repo.js';

const proof = 'integration:planner-uses-critical-path';

const backdateHead = (root: string, date: string) =>
  execFileSync('git', ['-C', root, 'commit', '--amend', '--no-edit', '--date', date], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });

const makeConfig = (root: string): MasterConfig => masterConfigSchema.parse({
  version: 1,
  url: 'https://mainworks.example',
  repository: 'owner/planner-critical-path',
  credentialFile: join(root, 'coordinator.token'),
  cliPath: '/bin/mainworks',
  hostId: 'planner-host',
  baseBranch: 'main',
  masterAgentName: 'master',
  workers: [],
});

async function capturePrompt(root: string): Promise<string> {
  const prompts: string[] = [];
  await runPlanner(root, makeConfig(root), { brief: '## Current bets\n- Keep the line fed.', openTitles: [] }, {
    flow: async () => null,
    workSnapshot: async () => ({ work: [], now: new Date().toISOString() }),
    select: async () => ({
      account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
      health: null,
      skipped: [],
      release: async () => true,
    }),
    headless: async (_command, args, options) => {
      prompts.push(options.stdin ?? args.at(-1) ?? '');
      return '[]';
    },
    createWork: async () => ({ key: 'GY-9999' }),
  });
  assert.equal(prompts.length, 1, 'runPlanner launched one headless session');
  return prompts[0]!;
}

const lines = (count: number, prefix: string) =>
  Array.from({ length: count }, (_, i) => `export const ${prefix}${i} = ${i};`).join('\n') + '\n';

test(`${proof} — planner prompt lists critical-path last-shard files (not an off-critical-path slowest file) and reads 7-day source growth from origin/main`, async () => {
  const { root, git } = await gitRepo({
    label: 'planner-uses-critical-path',
    origin: true,
    files: { 'src/seed.ts': 'export const seed = 0;\n' },
  });
  // Make the initial seed commit older than 7 days on both HEAD and origin/main.
  backdateHead(root, '2020-01-01T00:00:00Z');
  git('push', '-qf', 'origin', 'main');
  const seedSha = git('rev-parse', 'HEAD');

  // Advance origin/main with recent 7-day source growth.
  await writeFile(join(root, 'src/on-origin-main.ts'), lines(120, 'orig'));
  await writeFile(join(root, 'src/also-on-origin.ts'), lines(60, 'also'));
  git('add', '-A');
  git('commit', '-qm', 'origin main growth');
  git('push', '-q', 'origin', 'main');

  // Leave local HEAD lagging behind origin/main with its own unpushed local growth.
  git('reset', '--hard', '-q', seedSha);
  await writeFile(join(root, 'src/local-head-only.ts'), lines(500, 'local'));
  git('add', '-A');
  git('commit', '-qm', 'local divergent growth');

  // Record 3 trials where tests/off-critical-slowest.test.ts is the slowest file overall (120s)
  // but never lands on the last shard, while tail-a..tail-e sit on the last shard.
  await mkdir(join(root, '.graphyard'), { recursive: true });
  const now = Date.now();
  await recordTrialTimings(root, {
    at: new Date(now - 3 * 60_000).toISOString(),
    run: 'merge trial',
    commit: '1'.repeat(40),
    files: {
      'tests/off-critical-slowest.test.ts': 120_000,
      'tests/tail-a.test.ts': 18_000,
      'tests/tail-b.test.ts': 15_000,
      'tests/tail-c.test.ts': 12_000,
      'tests/tail-d.test.ts': 10_000,
    },
    lastShard: {
      shard: 2,
      machine: 'build-a',
      durationMs: 55_000,
      files: {
        'tests/tail-a.test.ts': 18_000,
        'tests/tail-b.test.ts': 15_000,
        'tests/tail-c.test.ts': 12_000,
        'tests/tail-d.test.ts': 10_000,
      },
    },
  });
  await recordTrialTimings(root, {
    at: new Date(now - 2 * 60_000).toISOString(),
    run: 'merge trial',
    commit: '2'.repeat(40),
    files: {
      'tests/off-critical-slowest.test.ts': 125_000,
      'tests/tail-a.test.ts': 20_000,
      'tests/tail-b.test.ts': 14_000,
      'tests/tail-e.test.ts': 9_000,
    },
    lastShard: {
      shard: 3,
      machine: 'build-b',
      durationMs: 43_000,
      files: {
        'tests/tail-a.test.ts': 20_000,
        'tests/tail-b.test.ts': 14_000,
        'tests/tail-e.test.ts': 9_000,
      },
    },
  });
  await recordTrialTimings(root, {
    at: new Date(now - 60_000).toISOString(),
    run: 'release check',
    commit: '3'.repeat(40),
    files: {
      'tests/off-critical-slowest.test.ts': 115_000,
      'tests/tail-a.test.ts': 16_000,
      'tests/tail-c.test.ts': 11_000,
    },
    lastShard: {
      shard: 1,
      machine: 'build-a',
      durationMs: 27_000,
      files: {
        'tests/tail-a.test.ts': 16_000,
        'tests/tail-c.test.ts': 11_000,
      },
    },
  });

  const prompt = await capturePrompt(root);

  // Critical-path files appear in order of last-shard frequency (then median seconds).
  const idxA = prompt.indexOf('tests/tail-a.test.ts');
  const idxB = prompt.indexOf('tests/tail-b.test.ts');
  const idxC = prompt.indexOf('tests/tail-c.test.ts');
  const idxD = prompt.indexOf('tests/tail-d.test.ts');
  const idxE = prompt.indexOf('tests/tail-e.test.ts');
  assert.ok(idxA >= 0, `prompt includes tail-a (3/3 last-shard trials):\n${prompt}`);
  assert.ok(idxB > idxA, `tail-b (2/3, 14.5s) follows tail-a (3/3):\n${prompt}`);
  assert.ok(idxC > idxB, `tail-c (2/3, 11.5s) follows tail-b (2/3, 14.5s):\n${prompt}`);
  assert.ok(idxD > idxC, `tail-d (1/3, 10s) follows tail-c (2/3):\n${prompt}`);
  assert.ok(idxE > idxD, `tail-e (1/3, 9s) follows tail-d (1/3, 10s):\n${prompt}`);
  assert.ok(!prompt.includes('tests/off-critical-slowest.test.ts'), `prompt excludes off-critical-path slowest file:\n${prompt}`);

  // 7-day source growth comes from origin/main, not local HEAD.
  assert.ok(prompt.includes('1. src/on-origin-main.ts (+120 lines)'), `prompt lists origin/main top growing file:\n${prompt}`);
  assert.ok(prompt.includes('2. src/also-on-origin.ts (+60 lines)'), `prompt lists origin/main second growing file:\n${prompt}`);
  assert.ok(!prompt.includes('src/local-head-only.ts'), `prompt excludes local HEAD growth not on origin/main:\n${prompt}`);
});

test(`${proof} — legacy timings without lastShard do not leak raw slowest files, and empty origin/main growth does not fall back to local HEAD`, async () => {
  const { root, git } = await gitRepo({
    label: 'planner-uses-critical-path-empty',
    origin: true,
    files: { 'src/seed.ts': 'export const seed = 0;\n' },
  });
  backdateHead(root, '2020-01-01T00:00:00Z');
  git('push', '-qf', 'origin', 'main');

  // Local HEAD has recent growth, while origin/main has none in the last 7 days.
  await writeFile(join(root, 'src/local-only.ts'), lines(300, 'loc'));
  git('add', '-A');
  git('commit', '-qm', 'local only');

  // Legacy timing record without lastShard.
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await recordTrialTimings(root, {
    at: new Date().toISOString(),
    run: 'merge trial',
    commit: '4'.repeat(40),
    files: { 'tests/raw-slow-legacy.test.ts': 90_000 },
  });

  const prompt = await capturePrompt(root);
  assert.ok(!prompt.includes('tests/raw-slow-legacy.test.ts'), `legacy raw slowest file is not shown:\n${prompt}`);
  assert.ok(!prompt.includes('src/local-only.ts'), `empty origin/main growth does not fall back to local HEAD:\n${prompt}`);
});
