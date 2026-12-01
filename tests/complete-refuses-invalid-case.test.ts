import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { completeCommand } from '../src/cli/complete.js';
import type { CliContext } from '../src/cli/context.js';
import { parseCase } from '../src/e2e/case.js';
import { trialFailureReason } from '../src/merge-writer/executor.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-4524: complete's preflight refuses an added or modified e2e case in the merged tree that the
// trial's case schema would reject (such as smoke.json grown to 51 steps), naming the file and the
// schema's message with the trial's own sentence, while leaving heads with valid cases unaffected.

const stepLine = (index: number) => `    { "kind": "command", "name": "step ${index}", "run": "true", "timeoutSeconds": 60 }`;

function smokeJson(stepLines: readonly string[]): string {
  return [
    '{',
    '  "id": "smoke",',
    '  "title": "Smoke",',
    '  "target": "any",',
    '  "required": false,',
    '  "steps": [',
    stepLines.join(',\n'),
    '  ]',
    '}',
    '',
  ].join('\n');
}

async function writeFiles(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

function stubContext(root: string, head: string) {
  const calls: { path: string; body: unknown }[] = [];
  const context = {
    args: ['1', '--head', head],
    repositoryRoot: () => root,
    print: () => {},
    api: async (path: string, body: unknown) => {
      if (path !== 'status') calls.push({ path, body });
      return { submitted: true };
    },
  } as unknown as CliContext;
  return { context, calls };
}

function expectedTrialMessage(caseName: string, file: string, source: string): string {
  let failingStep = '';
  try { parseCase(file, source); } catch (error) { failingStep = (error as Error).message; }
  assert.ok(failingStep, `expected parseCase to reject ${file}`);
  return trialFailureReason({
    run: {
      build: 'pass',
      tests: { passed: 0, failed: [], files: 0 },
      e2e: [{ proof: `e2e:${caseName}`, case: caseName, executed: 0, failed: 1, failingStep }],
    },
  })!;
}

test('integration:complete-refuses-invalid-case — complete refuses smoke.json grown to 51 steps, merged-tree overflow, and invalid added cases with the trial sentence; valid cases pass', async () => {
  const work = {
    id: 'id-4524',
    key: 'GY-4524',
    type: 'bug',
    criteria: [{ id: 'AC-1', text: 'Valid e2e cases', proofs: [] }],
  };

  // 1. Growing smoke.json from 50 steps to 51 steps is refused naming e2e/cases/smoke.json and the schema's message.
  {
    const fifty = Array.from({ length: 50 }, (_, index) => stepLine(index + 1));
    const fiftyOne = smokeJson([stepLine(0), ...fifty]);
    const { root, head: baseSha } = await gitRepo({
      label: 'complete-invalid-case-51',
      files: { '.gitignore': '.graphyard/\n', 'e2e/cases/smoke.json': smokeJson(fifty) },
    });
    git(root, 'update-ref', 'refs/remotes/origin/main', baseSha);
    git(root, 'checkout', '--quiet', '-b', 'graphyard/gy-4524-1');
    await writeFiles(root, { 'e2e/cases/smoke.json': fiftyOne });
    git(root, 'add', 'e2e/cases/smoke.json');
    git(root, 'commit', '--quiet', '-m', 'grow smoke to 51 steps\n\nAC-1 — met: updated smoke');
    const badHead = git(root, 'rev-parse', 'HEAD');

    const { context, calls } = stubContext(root, badHead);
    const expected = expectedTrialMessage('smoke', 'e2e/cases/smoke.json', fiftyOne);
    await assert.rejects(
      completeCommand.run(context, work as never),
      (error: Error) => {
        assert.equal(error.message, expected);
        assert.ok(error.message.includes('e2e/cases/smoke.json: steps: Too big: expected array to have <=50 items'));
        return true;
      },
    );
    assert.equal(calls.length, 0, 'no submission recorded when smoke.json has 51 steps');

    // Moving the extra step to smoke.d/ and keeping smoke.json at 50 steps succeeds.
    await writeFiles(root, {
      'e2e/cases/smoke.json': smokeJson(fifty),
      'e2e/cases/smoke.d/GY-4524.json': JSON.stringify({ kind: 'command', name: 'extra step', run: 'true', timeoutSeconds: 60 }) + '\n',
    });
    git(root, 'add', 'e2e/cases/smoke.json', 'e2e/cases/smoke.d/GY-4524.json');
    git(root, 'commit', '--quiet', '-m', 'move extra step into smoke.d\n\nAC-1 — met: smoke back to 50 steps');
    const goodHead = git(root, 'rev-parse', 'HEAD');

    const ok = stubContext(root, goodHead);
    await completeCommand.run(ok.context, work as never);
    assert.deepEqual(ok.calls, [{ path: 'work/id-4524/submit', body: { epoch: 1, head: goodHead } }]);
  }

  // 2. Merged-tree check: head alone has 50 steps and origin/main alone has 50 steps,
  //    but their clean merge produces 51 steps in e2e/cases/smoke.json -> refused.
  {
    const fortyNine = Array.from({ length: 49 }, (_, index) => stepLine(index + 2));
    const { root, head: baseSha } = await gitRepo({
      label: 'complete-invalid-case-merged',
      files: { '.gitignore': '.graphyard/\n', 'e2e/cases/smoke.json': smokeJson(fortyNine) },
    });

    // Branch adds step 51 at the end (50 steps on head — valid on head alone).
    git(root, 'checkout', '--quiet', '-b', 'graphyard/gy-4524-merged');
    await writeFiles(root, { 'e2e/cases/smoke.json': smokeJson([...fortyNine, stepLine(51)]) });
    git(root, 'add', 'e2e/cases/smoke.json');
    git(root, 'commit', '--quiet', '-m', 'add step at end\n\ne2e/cases/smoke.json:55 — kept meaning: added trailing comma for new step\nAC-1 — met: added step');
    const head = git(root, 'rev-parse', 'HEAD');

    // Main independently adds step 1 at the start (50 steps on main — merges cleanly to 51 steps).
    git(root, 'checkout', '--quiet', 'main');
    await writeFiles(root, { 'e2e/cases/smoke.json': smokeJson([stepLine(1), ...fortyNine]) });
    git(root, 'add', 'e2e/cases/smoke.json');
    git(root, 'commit', '--quiet', '-m', 'main adds step at start');
    git(root, 'update-ref', 'refs/remotes/origin/main', git(root, 'rev-parse', 'HEAD'));
    git(root, 'checkout', '--quiet', 'graphyard/gy-4524-merged');

    const mergedSource = smokeJson([stepLine(1), ...fortyNine, stepLine(51)]);
    const { context, calls } = stubContext(root, head);
    await assert.rejects(
      completeCommand.run(context, work as never),
      (error: Error) => {
        assert.equal(error.message, expectedTrialMessage('smoke', 'e2e/cases/smoke.json', mergedSource));
        return true;
      },
    );
    assert.equal(calls.length, 0, 'no submission recorded when merged tree overflows smoke.json');
    assert.ok(baseSha.length === 40);
  }

  // 3. Invalid added case file and invalid added step file under <case>.d/ are both refused,
  //    while an untouched invalid case already on base does not block unrelated changes.
  {
    const { root, head: baseSha } = await gitRepo({
      label: 'complete-invalid-case-added',
      files: {
        '.gitignore': '.graphyard/\n',
        'e2e/cases/preexisting-broken.json': '{"id":"preexisting-broken"}\n',
      },
    });
    git(root, 'update-ref', 'refs/remotes/origin/main', baseSha);
    git(root, 'checkout', '--quiet', '-b', 'graphyard/gy-4524-added');

    // Unrelated change passes despite preexisting-broken.json on base.
    await writeFiles(root, { 'src/ok.ts': 'export const ok = 1;\n' });
    git(root, 'add', 'src/ok.ts');
    git(root, 'commit', '--quiet', '-m', 'unrelated change\n\nAC-1 — met: untouched case ignored');
    const cleanHead = git(root, 'rev-parse', 'HEAD');
    const ok = stubContext(root, cleanHead);
    await completeCommand.run(ok.context, work as never);
    assert.equal(ok.calls.length, 1);

    // Added case with mismatched id is refused with the trial's exact message.
    const wrongId = JSON.stringify({ id: 'other', title: 'Wrong', target: 'any', steps: [{ kind: 'command', run: 'true' }] }) + '\n';
    await writeFiles(root, { 'e2e/cases/new-case.json': wrongId });
    git(root, 'add', 'e2e/cases/new-case.json');
    git(root, 'commit', '--quiet', '-m', 'add case with wrong id');
    const wrongIdHead = git(root, 'rev-parse', 'HEAD');
    const refusedWrongId = stubContext(root, wrongIdHead);
    await assert.rejects(
      completeCommand.run(refusedWrongId.context, work as never),
      (error: Error) => {
        assert.equal(error.message, expectedTrialMessage('new-case', 'e2e/cases/new-case.json', wrongId));
        return true;
      },
    );
    assert.equal(refusedWrongId.calls.length, 0);

    // Fixing the added case and adding a malformed step under smoke.d/ refuses naming the step file.
    await writeFiles(root, {
      'e2e/cases/new-case.json': JSON.stringify({ id: 'new-case', title: 'Right', target: 'any', steps: [{ kind: 'command', run: 'true' }] }) + '\n',
      'e2e/cases/smoke.d/bad.json': '{"kind":"command"}\n',
    });
    git(root, 'add', 'e2e/cases/new-case.json', 'e2e/cases/smoke.d/bad.json');
    git(root, 'commit', '--quiet', '-m', 'fix case, add bad step file');
    const badStepHead = git(root, 'rev-parse', 'HEAD');
    const refusedStep = stubContext(root, badStepHead);
    await assert.rejects(
      completeCommand.run(refusedStep.context, work as never),
      (error: Error) => {
        assert.ok(error.message.startsWith('trial failed: e2e case smoke: e2e/cases/smoke.d/bad.json: '));
        return true;
      },
    );
    assert.equal(refusedStep.calls.length, 0);
  }
});
