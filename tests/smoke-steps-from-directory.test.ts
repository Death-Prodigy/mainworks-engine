import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCases } from '../src/e2e/case.js';
import { runCases } from '../src/e2e/runner.js';
import { guideText } from '../src/guide.js';
import { runTrialE2eCases } from '../src/merge-writer/e2e-trial.js';
import { featureCaseFailure } from '../src/merge-writer/executor.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

const stubFetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });

test('integration:smoke-steps-from-directory — parallel branches adding smoke.d files merge without conflict and run in name order after smoke.json', async () => {
  const dir = await temporaryDirectory('smoke-steps-from-directory');
  const repo = join(dir, 'repo');
  const scratch = join(dir, 'scratch');
  const orderFile = join(dir, 'order.log');
  mkdirSync(join(repo, 'e2e', 'cases'), { recursive: true });
  mkdirSync(scratch, { recursive: true });

  const appendStep = (label: string) => ({
    kind: 'command',
    name: `record ${label}`,
    run: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').appendFileSync(${JSON.stringify(orderFile)}, ${JSON.stringify(`${label}\n`)})`)}`,
    timeoutSeconds: 30,
  });

  await gitRepo({ root: repo });
  writeFileSync(join(repo, 'e2e', 'cases', 'smoke.json'), JSON.stringify({
    id: 'smoke',
    title: 'Smoke',
    tags: ['api'],
    target: 'any',
    required: false,
    steps: [appendStep('base')],
  }, null, 2));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base smoke');

  // Branch B adds GY-4202.json (higher name, merged first)
  git(repo, 'checkout', '-b', 'branch-b', 'main');
  mkdirSync(join(repo, 'e2e', 'cases', 'smoke.d'), { recursive: true });
  writeFileSync(join(repo, 'e2e', 'cases', 'smoke.d', 'GY-4202.json'), JSON.stringify(appendStep('GY-4202'), null, 2));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'add GY-4202 smoke step');

  // Branch A adds GY-4201.json (lower name, merged second; array of two steps)
  git(repo, 'checkout', '-b', 'branch-a', 'main');
  mkdirSync(join(repo, 'e2e', 'cases', 'smoke.d'), { recursive: true });
  writeFileSync(join(repo, 'e2e', 'cases', 'smoke.d', 'GY-4201.json'), JSON.stringify([appendStep('GY-4201-a'), appendStep('GY-4201-b')], null, 2));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'add GY-4201 smoke steps');

  // Merge both branches into main: no conflict
  git(repo, 'checkout', 'main');
  git(repo, 'merge', '--no-edit', 'branch-b');
  git(repo, 'merge', '--no-edit', 'branch-a');

  // 1. loadCases + runCases runs smoke.json steps followed by smoke.d/ in name order
  const cases = await loadCases(repo);
  assert.equal(cases.length, 1);
  assert.deepEqual(
    cases[0]!.definition.steps.map(step => step.name),
    ['record base', 'record GY-4201-a', 'record GY-4201-b', 'record GY-4202'],
  );

  const report = await runCases(cases, {
    url: 'http://127.0.0.1:1',
    token: 'test',
    root: repo,
    artifactsDirectory: join(scratch, 'artifacts'),
    fetcher: stubFetch,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.cases[0]!.executed, 4);
  assert.deepEqual(readFileSync(orderFile, 'utf8').trim().split('\n'), ['base', 'GY-4201-a', 'GY-4201-b', 'GY-4202']);

  // 2. runTrialE2eCases (the merge-trial and shard runner path) runs the same merged steps in name order
  writeFileSync(orderFile, '');
  const trialResults = await runTrialE2eCases({
    worktree: repo,
    mergeSha: git(repo, 'rev-parse', 'HEAD'),
    proofs: ['e2e:smoke'],
    env: { ...process.env } as Record<string, string>,
    scratch,
    budgetMs: 60_000,
    holds: async path => path === 'e2e/cases/smoke.json',
    log: () => {},
    origins: { smoke: 'http://127.0.0.1:1' },
  });
  assert.equal(trialResults.length, 1);
  assert.equal(trialResults[0]!.failed, 0, trialResults[0]!.failingStep ?? undefined);
  assert.equal(trialResults[0]!.executed, 1);
  assert.deepEqual(readFileSync(orderFile, 'utf8').trim().split('\n'), ['base', 'GY-4201-a', 'GY-4201-b', 'GY-4202']);

  // 3. Malformed step file in smoke.d/ fails loudly naming the file
  writeFileSync(join(repo, 'e2e', 'cases', 'smoke.d', 'GY-9999.json'), '{ "kind": "command" }');
  await assert.rejects(() => loadCases(repo), /e2e\/cases\/smoke\.d\/GY-9999\.json/);
});

test('integration:smoke-steps-from-directory — existing smoke.json steps keep their order, Builder guide names smoke.d/GY-N.json, and featureCaseFailure accepts smoke.d files', async () => {
  const rawSmoke = JSON.parse(readFileSync(join(process.cwd(), 'e2e', 'cases', 'smoke.json'), 'utf8')) as { steps: { name?: string; kind: string }[] };
  const cases = await loadCases(process.cwd());
  const smoke = cases.find(entry => entry.definition.id === 'smoke');
  assert.ok(smoke, 'smoke case must load');
  for (const entry of cases) {
    for (const step of entry.definition.steps) {
      if (step.kind !== 'command') continue;
      assert.doesNotMatch(step.run, /--file-timeout(?:=|\s+)2500\b/, 'the 2.5 s trial-file target is measured by trial records, never a smoke deadline (GY-4508)');
    }
  }
  assert.deepEqual(
    smoke.definition.steps.slice(0, rawSmoke.steps.length).map(step => step.name),
    rawSmoke.steps.map(step => step.name),
    'existing smoke.json steps and their order must be unchanged',
  );

  assert.match(guideText('proof'), /e2e\/cases\/smoke\.d\/GY-N\.json/);
  assert.equal(
    featureCaseFailure({ type: 'feature', criteria: [{ id: 'AC-1', text: 'smoke', proofs: ['e2e:smoke'] }] }, ['e2e/cases/smoke.d/GY-4201.json']),
    null,
  );
});
