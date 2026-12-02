import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeCommand } from '../src/cli/complete.js';
import { parseCase } from '../src/e2e/case.js';
import { trialFailureReason } from '../src/merge-writer/executor.js';
import { commitFiles, preflightRepo, stubContext } from './helpers/complete-preflight.js';
import { workFixture } from './helpers/work-fixture.js';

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
  const work = workFixture({ id: 'id-4524', key: 'GY-4524', type: 'bug', criteria: [{ id: 'AC-1', text: 'Valid e2e cases', proofs: [] }] });

  // 1. Growing smoke.json from 50 steps to 51 steps is refused naming e2e/cases/smoke.json and the schema's message.
  {
    const fifty = Array.from({ length: 50 }, (_, index) => stepLine(index + 1));
    const fiftyOne = smokeJson([stepLine(0), ...fifty]);
    const { root, head: badHead } = await preflightRepo({
      label: 'complete-invalid-case-51',
      baseFiles: { 'e2e/cases/smoke.json': smokeJson(fifty) },
      branch: 'graphyard/gy-4524-1',
      headFiles: { 'e2e/cases/smoke.json': fiftyOne },
      headMessage: 'grow smoke to 51 steps\n\nAC-1 — met: updated smoke',
    });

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
    const goodHead = await commitFiles(root, {
      'e2e/cases/smoke.json': smokeJson(fifty),
      'e2e/cases/smoke.d/GY-4524.json': JSON.stringify({ kind: 'command', name: 'extra step', run: 'true', timeoutSeconds: 60 }) + '\n',
    }, 'move extra step into smoke.d\n\nAC-1 — met: smoke back to 50 steps');

    const ok = stubContext(root, goodHead);
    await completeCommand.run(ok.context, work as never);
    assert.deepEqual(ok.calls, [{ path: 'work/id-4524/submit', body: { epoch: 1, head: goodHead } }]);
  }

  // 2. Merged-tree check: head alone has 50 steps and origin/main alone has 50 steps,
  //    but their clean merge produces 51 steps in e2e/cases/smoke.json -> refused.
  {
    const fortyNine = Array.from({ length: 49 }, (_, index) => stepLine(index + 2));
    // Branch adds step 51 at the end (50 steps on head — valid on head alone);
    // main independently adds step 1 at the start (50 steps on main — merges cleanly to 51 steps).
    const { root, baseSha, head } = await preflightRepo({
      label: 'complete-invalid-case-merged',
      baseFiles: { 'e2e/cases/smoke.json': smokeJson(fortyNine) },
      branch: 'graphyard/gy-4524-merged',
      headFiles: { 'e2e/cases/smoke.json': smokeJson([...fortyNine, stepLine(51)]) },
      headMessage: 'add step at end\n\ne2e/cases/smoke.json:55 — kept meaning: added trailing comma for new step\nAC-1 — met: added step',
      mainAdvance: { 'e2e/cases/smoke.json': smokeJson([stepLine(1), ...fortyNine]) },
      mainAdvanceMessage: 'main adds step at start',
    });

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
    const { root } = await preflightRepo({
      label: 'complete-invalid-case-added',
      baseFiles: { 'e2e/cases/preexisting-broken.json': '{"id":"preexisting-broken"}\n' },
      branch: 'graphyard/gy-4524-added',
    });

    // Unrelated change passes despite preexisting-broken.json on base.
    const cleanHead = await commitFiles(root, { 'src/ok.ts': 'export const ok = 1;\n' }, 'unrelated change\n\nAC-1 — met: untouched case ignored');
    const ok = stubContext(root, cleanHead);
    await completeCommand.run(ok.context, work as never);
    assert.equal(ok.calls.length, 1);

    // Added case with mismatched id is refused with the trial's exact message.
    const wrongId = JSON.stringify({ id: 'other', title: 'Wrong', target: 'any', steps: [{ kind: 'command', run: 'true' }] }) + '\n';
    const wrongIdHead = await commitFiles(root, { 'e2e/cases/new-case.json': wrongId }, 'add case with wrong id');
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
    const badStepHead = await commitFiles(root, {
      'e2e/cases/new-case.json': JSON.stringify({ id: 'new-case', title: 'Right', target: 'any', steps: [{ kind: 'command', run: 'true' }] }) + '\n',
      'e2e/cases/smoke.d/bad.json': '{"kind":"command"}\n',
    }, 'fix case, add bad step file');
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
