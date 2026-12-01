import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import type { Principal } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { api } from './helpers/api.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const human: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const credentials = [{ ...human, token: `${human.id}-token-${'x'.repeat(32)}` }];
const token = credentials[0].token;

let url: string;
useTestStore('unbounded-criteria-refusal', { credentials }, ctx => { ({ url } = ctx); });

const post = (path: string, body: unknown) => api(url, token, path, { method: 'POST', body });
const get = (path: string) => api(url, token, path);

const workBody = (title: string, text: string) => ({
  why: 'Keep test fixtures shared without unbounded review scope.',
  simplest: 'Bound the file set in the criterion.',
  title,
  type: 'chore' as const,
  criteria: [{ id: 'AC-1', text, proofs: ['e2e:create-work-item'] }],
  policy: { checks: ['test'], review: true },
});

const requirementsBody = (text: string, expectedPolicyRevision: number) => ({
  expectedPolicyRevision,
  reason: 'Revise criteria for unbounded-scope check',
  criteria: [{ id: 'AC-1', text, proofs: ['e2e:create-work-item'] }],
  dependencies: [],
  exclusiveResources: [],
  producerProofs: [],
});

const unboundedCases = [
  ['GY-4455 wording', 'The install-move test files build their stand-in targets through one shared helper under tests/helpers; the tests tree shrinks net by at least 300 lines; every install-move test keeps every assertion and passes.'],
  ['GY-4467 original wording', 'The merge-writer cycle test files build config, test-stage items and ledgers only through one shared helper under tests/helpers; the tests tree shrinks net by at least 200 lines.'],
  ['GY-4474 wording', 'The Pi test files build their registry, home and stub binary only through one shared helper under tests/helpers; the tests tree shrinks net by at least 100 lines.'],
  ['every-file wording', 'Every dispatch test file builds work items and effects only through tests/helpers/dispatch.ts.'],
  ['issue key number is not a file count', 'The merge-writer cycle test files (GY-4467) build config only through one shared helper under tests/helpers.'],
] as const;

const boundedCases = [
  ['count-bounded (GY-4467 revised)', 'At least 10 merge-writer cycle test files, named in the commit message, build their config, test-stage items and ledgers through one shared helper under tests/helpers instead of local copies; other test files may keep their own setup.'],
  ['both-bounded (GY-4460)', 'Both deploy-watch test files bundle the CLI and drive the watch process only through one shared helper under tests/helpers.'],
  ['explicit-count-bounded', 'The 6 Pi test files build their registry, home and stub binary only through one shared helper under tests/helpers.'],
  ['glob-bounded', 'tests/pi-*.test.ts build their registry, home and stub binary only through one shared helper under tests/helpers.'],
  ['single-file path (GY-4343)', 'src/remote-session.ts spawns, sets environment for and cleans up SSH sessions only through the helpers in src/hosts.ts.'],
  ['non-file-set security rule (GY-33)', 'Security: private artifacts resolve only through authenticated Mainworks download routes.'],
] as const;

test('GY-4478 — create refuses unbounded criteria wording with one line saying how to bound it, and persists nothing', async () => {
  const before = (await get('work')).body as unknown[];
  for (const [label, text] of unboundedCases) {
    const res = await post('work', workBody(`Unbounded ${label}`, text));
    assert.equal(res.status, 400, `${label}: expected 400, got ${res.status} ${JSON.stringify(res.body)}`);
    const message = String(res.body.issues?.[0]?.message ?? res.body.error ?? JSON.stringify(res.body));
    assert.ok(!message.includes('\n'), `${label}: refusal must be one line: ${JSON.stringify(message)}`);
    assert.match(message, /AC-1.*unbounded scope/i, `${label}: ${message}`);
    assert.match(message, /explicit file|glob|count/i, `${label}: refusal must say how to bound it: ${message}`);
  }
  const after = (await get('work')).body as unknown[];
  assert.equal(after.length, before.length, 'refused creates must not persist work items');
});

test('GY-4478 — create accepts bounded criteria wording', async () => {
  for (const [label, text] of boundedCases) {
    const res = await post('work', workBody(`Bounded ${label}`, text));
    assert.equal(res.status, 200, `${label}: expected 200, got ${res.status} ${JSON.stringify(res.body)}`);
  }
});

test('GY-4478 — requirements refuses unbounded criteria wording without mutating the item, and accepts bounded wording', async () => {
  // Simulate a planner draft (no criteria yet) that the Lead sharpens via POST /api/work/:id/requirements.
  const draft = await post('work', {
    why: 'Extract shared fixture helper.',
    simplest: 'One helper under tests/helpers.',
    title: 'Planner draft for requirements check',
    type: 'chore',
    origin: 'planner',
    criteria: [],
    policy: { checks: ['test'], review: true },
  });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  const id = draft.body.id as string;

  for (const [label, text] of unboundedCases) {
    const refused = await post(`work/${id}/requirements`, requirementsBody(text, 1));
    assert.equal(refused.status, 409, `${label}: expected 409, got ${refused.status} ${JSON.stringify(refused.body)}`);
    const message = String(refused.body.error ?? JSON.stringify(refused.body));
    assert.ok(!message.includes('\n'), `${label}: refusal must be one line: ${JSON.stringify(message)}`);
    assert.match(message, /AC-1.*unbounded scope/i, `${label}: ${message}`);
    assert.match(message, /explicit file|glob|count/i, `${label}: refusal must say how to bound it: ${message}`);
  }

  // Nothing was mutated on refusal: policyRevision is still 1 and criteria is still empty.
  const unchanged = await get(`work/${id}`);
  assert.equal(unchanged.body.policyRevision, 1);
  assert.deepEqual(unchanged.body.criteria, []);

  // Revising with bounded wording succeeds and advances policyRevision to 2.
  const accepted = await post(`work/${id}/requirements`, requirementsBody(boundedCases[0][1], 1));
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.policyRevision, 2);
  assert.equal(accepted.body.criteria[0].text, boundedCases[0][1]);
});
