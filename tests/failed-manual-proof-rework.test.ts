import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { neededRework, proofRework } from '../src/daemon/rework.js';
import { piProducerPrompt, producerPrompt } from '../src/producer.js';
import { guideText } from '../src/guide.js';
import type { Evidence, Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-868. On 2026-09-27 seventeen follow-up items sat in acceptance for 6–10 hours: their trusted
// producer ran the producer-runnable proof manual:review-followups-triaged and recorded it FAILED
// on the head, but proofRework reads only mechanicalVerdicts, which excludes manual proofs, so no
// rework was requested; the shepherd then escalated "needs operator-witnessed proof", parking the
// items for a human. A failed proof on the head is the worker's to fix, like a failed unit proof.
// Only a record with executed = 0 judged nothing: no rework is asked for it (GY-523),
// and only a manual proof no producer may run waits for an operator witness.

const head = 'a'.repeat(40), base = 'b'.repeat(40), at = '2026-09-27T00:00:00.000Z';
const PROOF = 'manual:review-followups-triaged';
const WITNESS = 'manual:witness-only';

function item(evidence: Partial<Evidence>[] = [{}], extra: Partial<Work> = {}): Work {
  const candidate = { sha: head, baseSha: base, pr: 901, branch: 'graphyard/gy-901-1', author: 'worker' };
  return workFixture({ id: 'gy-901', key: 'GY-901', title: 'Follow-up triage', type: 'bug', priority: 0, criteria: [{ id: 'AC-1', text: 'Review follow-ups are triaged', proofs: [PROOF] }],
    stage: 'acceptance', revision: 4, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1, candidate, submission: { epoch: 1, pr: 901 }, gates: [], producerProofs: [PROOF],
    evidence: evidence.map(entry => ({ id: 'e1', proof: PROOF, sha: head, baseSha: base, policyRevision: 1, result: 'fail' as const, executed: 0, skipped: 0, producer: 'trusted-producer', trusted: true, at, ...entry })),
    observation: { candidate, checks: [{ appId: 15368, name: 'test', result: 'success' }], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true,
      files: ['src/a.ts'], scopeFiles: [], at, prState: 'open', draft: false, baseTip: base, baseTree: base, baseTipContained: true, conversations: { required: true, unresolved: [] } }, ...extra } as never);
}

test('unit:producer-prompt-manual-proof-judged — both producer prompts judge a manual proof and scope the title rule to unit/integration', () => {
  const binding = { key: 'GY-901', pr: 901, sha: head, baseSha: base, policyRevision: 1, group: 'manual', proofs: [PROOF], checkout: '/tmp/producer-session' };
  const prompts = [
    producerPrompt({ repository: 'owner/project', cliPath: '/bin/graphyard.mjs' }, binding, { principal: 'graphyard-producer-x' }),
    piProducerPrompt({ repository: 'owner/project' }, binding, [{ id: 'AC-1', text: 'Review follow-ups are triaged', proofs: [PROOF] }],
      { directory: '/tmp/producer-session', worktree: '/tmp/producer-session/checkout' }),
  ];
  // GY-2972: the runner, title and manual-judging rules print from guide proof; both briefs name it.
  const guide = guideText('proof');
  for (const phrase of ['manual: proof is judged', 'number of test cases and checks', 'judge the criterion', 'exercise record'])
    assert.ok(guide.includes(phrase), `guide proof tells the producer the manual-proof rule: ${phrase}`);
  assert.ok(guide.includes('applies to unit: and integration: proofs only'), 'guide proof scopes the title rule to unit/integration');
  assert.ok(guide.includes('never narrowed with --test-name-pattern'), 'the unit/integration rule keeps its anti-narrowing clause');
  for (const prompt of prompts) assert.ok(prompt.includes('guide proof names the runner, the title rule and the manual: judging'), 'the brief names guide proof for the runner, title and manual rules');
});

test('unit:zero-executed-manual-proof-attested — a manual fail with executed 0 is unexercised: no rework is asked for it', () => {
  const work = item();
  // It is not the worker's: no rework is asked for a proof nothing ran on.
  assert.equal(proofRework(work), null);
  assert.equal(neededRework(work), null);
  // A trusted pass recorded since answers the finding: nothing more is asked for.
  assert.equal(neededRework(item([{ id: 'e2', result: 'pass', executed: 2, trusted: true }])), null);
  // An untrusted record judges nothing either way: no finding rides on it.
  assert.equal(neededRework(item([{ trusted: false }])), null);
});

test('unit:producer-manual-proof-never-escalated — a judged manual failure reworks; an unrunnable one never reworks, and neither is parked for an operator', async () => {
  // A producer-runnable manual proof the producer judged and failed with cases executed:
  // the item returns to a worker through proofRework.
  const judged = item([{ executed: 3 }]);
  const rework = proofRework(judged);
  assert.ok(rework, 'a judged manual failure owes a rework round');
  assert.match(rework!.reason, new RegExp(PROOF));
  assert.match(rework!.reason, /returns to its worker/);
  assert.equal(rework!.binding, `${head}:proof:${PROOF}`);
  assert.equal(neededRework(judged)?.binding, `${head}:proof:${PROOF}`);
  // A manual proof no producer may run is never the worker's: the escalation stays, the rework does not come.
  const unrunnable = item([{ executed: 3 }], { producerProofs: [] });
  assert.equal(proofRework(unrunnable), null);

  // The shepherd never parks the producer-runnable proof as operator-witnessed. Since GY-1235 proofs
  // gate nothing and the shepherd raises no proof escalation at all (only exhausted producers), so
  // the proof no producer may run is no longer escalated either.
  const config = loopConfig({ credentialFile: '/tmp/coordinator.token', cliPath: '/bin/graphyard.mjs', autoMerge: true, mergeMethod: 'merge',
    run: { intervalSeconds: 20, proofWorkflow: 'acceptance.yml', deploymentShaField: 'commit' } });
  const candidate = { sha: head, baseSha: base, pr: 901, branch: 'graphyard/gy-901-1', author: 'worker' };
  const outstanding = item([{ trusted: false }], {
    id: 'acc-1', stage: 'merge', submission: { epoch: 1, pr: 901 }, candidate,
    criteria: [{ id: 'AC-1', text: 'Triaged', proofs: [PROOF] }, { id: 'AC-2', text: 'Witnessed', proofs: [WITNESS] }],
  });
  const log: string[] = [];
  const deps = {
    agents: () => [],
    credentials: async (profiles: { name: string }[]) => Object.fromEntries(profiles.map(profile => [profile.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: [outstanding], now: at }),
    closeSession: (pane: string) => { log.push(`close:${pane}`); },
    dispatch: async (work: Work) => { log.push(`dispatch:${work.key}`); },
    persist: async () => {},
  } as unknown as DaemonEffects;
  const result = await runCycle(config, emptyDaemonState(config), deps, () => Date.parse(at));
  assert.ok(!result.actions.some(action => action.kind === 'attention' && /operator-witnessed/.test(action.detail ?? '')), 'no proof is parked for an operator witness');
  for (const action of result.actions)
    assert.doesNotMatch(action.detail ?? '', new RegExp(PROOF), 'a producer-runnable manual proof is never parked as operator-witnessed');
});
