import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { parsePlannerDrafts, plannerPrompt } from '../src/daemon/planner.js';
import { runPlanner } from '../src/master/planner.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { gitRepo } from './helpers/git-repo.js';

const proof = 'integration:planner-drafts-a-mix';

const fixtureBrief = [
  '## Problem',
  'The assembly line sat idle between merges when the board ran dry.',
  '',
  '## Users',
  'Owners steering the Lead from a laptop or phone.',
  '',
  '## What success looks like',
  '4 to 6 merged changes an hour, sustained.',
  '',
  '## Current bets',
  '- Bet A: Keep the board fed with high-value product changes.',
  '- Bet B: Shrink first-pass rework from merge trial refusals.',
  '',
  '## Open questions',
  '- Question 1: Why do long-lived daemon modules keep accumulating responsibilities?',
  '- Question 2: Which daily diagnostics failures recur after a deploy?',
].join('\n');

test(`${proof} — renders brief bets and open questions, top 5 growing source files, latest daily-diagnostics failures and the one-test-speed-draft rule; parsing caps at 3`, () => {
  const now = Date.parse('2026-11-29T18:00:00Z');
  const diagAt = new Date(now - 3 * 60 * 60_000).toISOString();
  const main = bootstrapGate('owner/repo', 'a'.repeat(40));
  main.diagnosticsAt = diagAt;
  main.diagnosticsRun = { at: diagAt, outcome: 'failed', reason: '2 failing: test:tests/alpha.test.ts, e2e:create-work-item' };
  main.diagnosticFailures = {
    'test:tests/alpha.test.ts': { commit: 'a'.repeat(40), detail: 'expected 200, got 503', at: diagAt },
    'e2e:create-work-item': { commit: 'a'.repeat(40), detail: 'step release timed out', at: diagAt },
  };

  const growth = [
    { file: 'src/daemon/cycle.ts', netLines: 180 },
    { file: 'src/merge-writer/trial.ts', netLines: 145 },
    { file: 'src/server/routes/work.ts', netLines: 112 },
    { file: 'src/cli/master-status.ts', netLines: 84 },
    { file: 'src/batch-gate.ts', netLines: 61 },
    { file: 'src/sixth-file.ts', netLines: 40 },
  ];

  const input = {
    brief: fixtureBrief,
    flow6h: null,
    slowestTrialFiles: [{ file: 'tests/slow.test.ts', seconds: 42 }],
    growingSourceFiles: growth,
    openTitles: [],
    now,
    main,
  };

  const prompt = plannerPrompt(input);

  // Brief's current bets and open questions surfaced as dedicated sections.
  assert.match(prompt, /Current bets from the product brief:/i, `prompt includes Current bets section:\n${prompt}`);
  assert.ok(prompt.includes('Bet A: Keep the board fed with high-value product changes.'), 'prompt includes bet A');
  assert.ok(prompt.includes('Bet B: Shrink first-pass rework from merge trial refusals.'), 'prompt includes bet B');

  assert.match(prompt, /Open questions from the product brief:/i, `prompt includes Open questions section:\n${prompt}`);
  assert.ok(prompt.includes('Question 1: Why do long-lived daemon modules keep accumulating responsibilities?'), 'prompt includes open question 1');
  assert.ok(prompt.includes('Question 2: Which daily diagnostics failures recur after a deploy?'), 'prompt includes open question 2');

  // Top five growing source files (6th excluded).
  assert.match(prompt, /Five source files that grew most in 7 days:/i, `prompt includes growing source files section:\n${prompt}`);
  assert.ok(prompt.includes('1. src/daemon/cycle.ts (+180 lines)'), 'lists 1st growing file');
  assert.ok(prompt.includes('5. src/batch-gate.ts (+61 lines)'), 'lists 5th growing file');
  assert.ok(!prompt.includes('src/sixth-file.ts'), 'caps growing source files at 5');

  // Latest daily-diagnostics failures.
  assert.match(prompt, /Latest daily-diagnostics failures:/i, `prompt includes daily-diagnostics failures section:\n${prompt}`);
  assert.ok(prompt.includes('test:tests/alpha.test.ts'), 'includes failing test diagnostic');
  assert.ok(prompt.includes('expected 200, got 503'), 'includes diagnostic detail');
  assert.ok(prompt.includes('e2e:create-work-item'), 'includes failing e2e diagnostic');

  // One-test-speed-draft rule tying other drafts by name to a bet, open question or growing source file.
  assert.match(
    prompt,
    /at most one test-speed or flake .* per pass.*by name to a .*bet.*open question.*growing source file/i,
    `prompt states the one-test-speed-draft mix rule:\n${prompt}`,
  );

  // Pure function invariant: identical inputs render byte-identical; empty/absent growingSourceFiles match.
  assert.equal(plannerPrompt(input), prompt, 'same inputs render byte-identical');
  const withoutGrowth = { ...input, growingSourceFiles: undefined };
  assert.equal(
    plannerPrompt({ ...input, growingSourceFiles: [] }),
    plannerPrompt(withoutGrowth),
    'empty and absent growingSourceFiles render byte-identical',
  );

  // Thrown diagnostics run without per-check diagnosticFailures is still surfaced.
  const thrownMain = bootstrapGate('owner/repo', 'b'.repeat(40));
  thrownMain.diagnosticsRun = { at: diagAt, outcome: 'threw', reason: 'docker daemon unreachable' };
  const thrownPrompt = plannerPrompt({ brief: fixtureBrief, flow6h: null, slowestTrialFiles: [], openTitles: [], now, main: thrownMain });
  assert.match(thrownPrompt, /Latest daily-diagnostics failures:/i);
  assert.ok(thrownPrompt.includes('docker daemon unreachable'));

  // Parsing keeps at most three drafts as today.
  const parsed = parsePlannerDrafts(JSON.stringify([
    { title: 'Bet A: keep board fed', why: 'Moves merges/h.', simplest: 'Add bet mix.' },
    { title: 'Question 1: split cycle.ts', why: 'Reduces churn.', simplest: 'Extract helper.' },
    { title: 'Speed up slow.test.ts', why: 'Cuts trial wait.', simplest: 'Share fixture.' },
    { title: 'Fourth draft over cap', why: 'Must be dropped.', simplest: 'Dropped by cap.' },
  ]));
  assert.equal(parsed.length, 3, 'parsePlannerDrafts caps at 3 drafts');
});

test(`${proof} — runPlanner gathers 7-day source growth from git and daily-diagnostics failures from main-gate.json`, async () => {
  const { root } = await gitRepo({ label: 'planner-drafts-a-mix' });
  const git = (...args: string[]) => {
    const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout;
  };

  // Seed initial files so we can test net growth, net shrink, and non-src exclusion.
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'tests'), { recursive: true });
  await writeFile(join(root, 'src/shrinking.ts'), Array.from({ length: 50 }, (_, i) => `export const s${i} = ${i};`).join('\n') + '\n');
  git('add', '-A');
  git('commit', '-m', 'seed', '--date', '2020-01-01T00:00:00Z');

  // Recent commit within 7 days: 6 growing src/ files, 1 shrinking src/ file, 1 growing tests/ file.
  const lines = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `export const ${prefix}${i} = ${i};`).join('\n') + '\n';
  await writeFile(join(root, 'src/grow-1.ts'), lines(90, 'a'));
  await writeFile(join(root, 'src/grow-2.ts'), lines(75, 'b'));
  await writeFile(join(root, 'src/grow-3.ts'), lines(60, 'c'));
  await writeFile(join(root, 'src/grow-4.ts'), lines(45, 'd'));
  await writeFile(join(root, 'src/grow-5.ts'), lines(30, 'e'));
  await writeFile(join(root, 'src/grow-6.ts'), lines(15, 'f'));
  await writeFile(join(root, 'src/shrinking.ts'), 'export const s0 = 0;\n');
  await writeFile(join(root, 'tests/not-source.test.ts'), lines(200, 't'));
  git('add', '-A');
  git('commit', '-m', 'recent source growth');

  // Write real main-gate.json with a diagnostic failure.
  const main = bootstrapGate('owner/planner-mix', 'c'.repeat(40));
  const diagAt = new Date().toISOString();
  main.diagnosticsAt = diagAt;
  main.diagnosticsRun = { at: diagAt, outcome: 'failed', reason: '1 failing: test:tests/broken.test.ts' };
  main.diagnosticFailures = {
    'test:tests/broken.test.ts': { commit: 'c'.repeat(40), detail: 'assertion mismatch on main', at: diagAt },
  };
  await writeGateRecord(gateRecordPath(root), main);

  const config: MasterConfig = masterConfigSchema.parse({
    version: 1,
    url: 'https://mainworks.example',
    repository: 'owner/planner-mix',
    credentialFile: join(root, 'coordinator.token'),
    cliPath: '/bin/mainworks',
    hostId: 'planner-host',
    baseBranch: 'main',
    masterAgentName: 'master',
    workers: [],
  });

  const prompts: string[] = [];
  const created: Record<string, unknown>[] = [];
  const outcome = await runPlanner(root, config, { brief: fixtureBrief, openTitles: [] }, {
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
      return JSON.stringify([
        { title: 'Bet A: draft mix', why: 'Keeps line fed.', simplest: 'Add brief bets.' },
        { title: 'Question 1: trim src/grow-1.ts', why: 'Keeps modules small.', simplest: 'Split helper.' },
        { title: 'Fix test:tests/broken.test.ts', why: 'Clears daily diagnostic failure.', simplest: 'Fix assertion.' },
        { title: 'Fourth draft over cap', why: 'Dropped.', simplest: 'Dropped.' },
      ]);
    },
    createWork: async payload => {
      created.push(payload);
      return { key: `GY-${5000 + created.length}` };
    },
  });

  assert.equal(prompts.length, 1, 'runPlanner launched one headless session');
  assert.ok('filed' in outcome && outcome.filed.length === 3, 'runPlanner filed at most 3 drafts');
  const prompt = prompts[0]!;
  assert.match(prompt, /Current bets from the product brief:/i);
  assert.match(prompt, /Open questions from the product brief:/i);
  assert.match(prompt, /Five source files that grew most in 7 days:/i);
  assert.ok(prompt.includes('1. src/grow-1.ts (+90 lines)'), `prompt lists top growing src file:\n${prompt}`);
  assert.ok(prompt.includes('5. src/grow-5.ts (+30 lines)'), `prompt lists 5th growing src file:\n${prompt}`);
  assert.ok(!prompt.includes('src/grow-6.ts'), 'excludes 6th growing src file');
  assert.ok(!prompt.includes('src/shrinking.ts'), 'excludes shrinking src file');
  assert.ok(!prompt.includes('tests/not-source.test.ts'), 'excludes non-src files');
  assert.match(prompt, /Latest daily-diagnostics failures:/i);
  assert.ok(prompt.includes('test:tests/broken.test.ts'));
  assert.ok(prompt.includes('assertion mismatch on main'));
  assert.match(prompt, /at most one test-speed or flake .* per pass/i);
});
