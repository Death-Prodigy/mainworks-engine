import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { evaluate } from '../src/model-boundary/gates.js';
import { type Gate, type Observation, type Principal, type Work } from '../src/model.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { reviewNeed } from '../src/model/dispatch.js';
import { actionAccount, nextAction } from '../src/model-boundary/next-action.js';
import { refusalAction } from '../src/model/next-action.js';
import { actionJudgment } from '../src/model/action-kinds.js';
import type { ActionAccount } from '../src/model/action-account.js';
import { actionlessCards, stalledCards } from '../src/model/actionless.js';
import WorkPage from '../web/pages/work.js';
import { dashboard as baseDashboard } from './helpers/dashboard-fixture.js';
// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// The answers an open item's account may give: an action, a wait on someone named, a person's decision, settled, or `unaccounted` (the defect).
type AccountOutcome = 'action' | 'waiting-on' | 'human' | 'settled' | 'unaccounted';
function accountOutcome(account: Pick<ActionAccount, 'action' | 'wait' | 'defect'>): AccountOutcome {
  if (account.defect || (!account.action && !account.wait)) return 'unaccounted';
  if (account.action) return 'action';
  return account.wait!.kind === 'human' ? 'human' : account.wait!.kind === 'settled' ? 'settled' : 'waiting-on';
}

// Time-bomb allowance (GY-1694): the 2026-09-21 `now` is handed explicitly to nextAction and actionAccount over fixtures built from it; new Date() serves the engine tests and stamps observations.

/**
 * GY-106: an item may not hold a failing gate with no action computed and nobody told.
 *
 * Three proofs, one per criterion:
 *
 * - `integration:no-failing-gate-without-action` drives an item into the GY-103 state — a review
 *   gate refusing while no review request stands — under every review provider, and asserts the
 *   control plane names an action or an explicit wait for each of them, never silence.
 * - `integration:action-mapping-total-over-states` runs the real gate evaluator over a battery of
 *   states, collects every refusal it words, and proves no state yields an item with a failing
 *   gate and no answer.
 * - `unit:actionless-item-visible` asserts an item with no action and nothing moving it is named
 *   by the control plane and by the dashboard, with how long it
 *   has held its gate and what is missing — counted apart from items waiting on another item.
 */

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
const PROOF = 'integration:totality';
const head = 'a'.repeat(40), base = 'b'.repeat(40);
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);

let store: Store, engine: Engine;
useTestStore('action-totality', { principals: [operator, worker] }, ctx => { ({ store, engine } = ctx); });

let sequence = 0;
const submitted = () => lifecycle(engine, operator, { type: 'chore',  title: `Totality ${++sequence}`, criteria: [{ id: 'AC-1', text: 'Proven', proofs: [PROOF, 'e2e:fixture'] }] }, { claim: worker, submit: { pr: 100 + sequence } });

/** An item with an observed candidate, as the control plane holds it. */
async function candidate(overrides: Partial<Observation> = {}) {
  const item = await submitted();
  return engine.observe(item.id, item.revision, itemObservation(item, head, base, overrides));
}

// ---- AC-1: no open item holds a failing gate with nothing named -------------------------------

test('integration:no-failing-gate-without-action — an item whose review gate refuses while no review request stands is named an action or an explicit wait, and never left silent', async () => {
  const now = new Date();
  // A head needing rework or a sync cannot be answered by another review.
  const item = await candidate({ reviews: [] });
  const graded = (probe: Work, all: Work[] = []): Work => {
    const result = evaluate(probe, [...all, probe], now);
    return { ...probe, stage: result.stage, gates: result.gates, violations: result.violations };
  };
  const states: { name: string; work: Work; kind: string }[] = [
    { name: 'a reviewer requested changes on exactly this head', kind: 'request-rework',
      work: graded({ ...item, observation: { ...item.observation!, reviews: [{ reviewer: 'reviewer', sha: head, state: 'CHANGES_REQUESTED' }] } } as Work) },
    // GY-191: behind alone is reviewed as it stands; only a head that conflicts with the base is withheld.
    { name: 'the head does not contain the base tip and conflicts with it, so it needs a sync', kind: 'resync',
      work: graded({ ...item, observation: { ...item.observation!, baseTipContained: false, mergeable: false, conflicting: true } } as Work) },
  ];
  for (const state of states) {
    const review = state.work.gates.find(gate => gate.name === 'review')!;
    assert.equal(review.passed, false, `${state.name}: the review gate refuses`);
    // The dispatcher opens no request for this head, which is what makes the state silent.
    const dispatching = { ...state.work, autoDispatch: undefined } as Work;
    reconcileAutoDispatch(dispatching, [dispatching], now);
    assert.equal(dispatching.autoDispatch!.review, null, `${state.name}: no review request stands`);
    assert.equal(reviewNeed(state.work, undefined, new Date()).needed, false, `${state.name}: no launched reviewer can answer this head`);

    const account = actionAccount(state.work, [state.work], now);
    assert.equal(account.defect, null, `${state.name}: the control plane accounts for the state`);
    assert.equal(accountOutcome(account), 'action', `${state.name}: an action is named`);
    assert.equal(account.action!.kind, state.kind, state.name);
    assert.equal(account.gate, 'review');
    assert.ok(account.action!.reason.length > 0 && account.action!.refusal, `${state.name}: the action names the gate and the refusal it answers`);
  }

  // The general invariant, over every item the store holds plus the four states above: an open
  // item either names an action, or names what it waits on, or records a human need. Nothing is
  // an unexplained absence, and nothing is answered by a fabricated action either.
  const all = [...await store.list(), ...states.map(state => state.work)];
  for (const probe of all) {
    const account = actionAccount(probe, all, now);
    assert.equal(account.defect, null, `${probe.key}: ${account.defect}`);
    assert.ok(['action', 'waiting-on', 'human', 'settled'].includes(accountOutcome(account)), probe.key);
    const failing = probe.gates.find(gate => !gate.passed);
    if (failing && probe.ready && probe.stage !== 'done')
      assert.notEqual(accountOutcome(account), 'settled', `${probe.key} refuses at ${failing.name} and cannot be settled`);
    assert.deepEqual(nextAction(probe, all, now), account.action, `${probe.key}: one computation, read two ways`);
  }

  // And the state that has no answer is reported as a defect rather than as silence: a gate that
  // refuses without saying why produces nothing anybody can compute from, and says exactly that.
  const mute = { ...item, gates: item.gates.map(gate => gate.name === 'review' ? { name: 'review', passed: false, reasons: [] as string[] } : gate) } as Work;
  const muteAccount = actionAccount(mute, [mute], now);
  assert.equal(muteAccount.action, null, 'no action is invented for a state no rule answers');
  assert.equal(muteAccount.wait, null);
  assert.equal(accountOutcome(muteAccount), 'unaccounted');
  assert.match(muteAccount.defect!, /the review gate refuses with no reason recorded/);
  assert.equal(muteAccount.gate, 'review');
});

// ---- AC-2: totality over outcomes, not over rules ---------------------------------------------

/** Every refusal the evaluator worded for one probe, gate by gate. */
const refusalsOf = (work: Work) => work.gates.flatMap(gate => gate.reasons.map(refusal => ({ gate: gate.name, refusal })));

test('integration:action-mapping-total-over-states — every refusal the engine can word maps to an action an executor can complete, an explicit dependency, or a recorded human need', async () => {
  const now = new Date();
  const item = await candidate();
  const other = await candidate();
  const grade = (probe: Work, all: Work[]): Work => {
    const result = evaluate(probe, all, now);
    return { ...probe, stage: result.stage, gates: result.gates, violations: result.violations };
  };
  const unproven = { ...item, evidence: [] } as Work;
  const proven = {
    ...item, evidence: [{ id: randomUUID(), proof: PROOF, sha: head, baseSha: base, policyRevision: item.policyRevision, producer: 'ci-runner', trusted: true, result: 'pass' as const, executed: 3, skipped: 0, at: now.toISOString() }],
  } as Work;
  const scopeFile = { path: 'src/other.ts', status: 'modified' as const, sha: sha40('11'), baseSha: sha40('22'), additions: 0, deletions: 4, binary: false };
  const landingFile = { path: 'src/a.ts', status: 'removed' as const, sha: null, baseSha: sha40('33'), additions: 0, deletions: 0, binary: false };
  // The battery. Each entry is a real work document put through the real evaluator, so every
  // refusal below is the engine's own wording rather than a string this test invented.
  const probes: { name: string; work: Work; all?: Work[] }[] = [
    { name: 'backlog', work: { ...unproven, ready: false } as Work },
    { name: 'unfinished dependency', work: { ...unproven, dependencies: [other.id] } as Work, all: [other, unproven] },
    { name: 'recorded blocker', work: { ...unproven, blocker: 'The staging database is unreachable' } as Work },
    { name: 'nothing submitted', work: { ...unproven, submission: null, candidate: null, observation: null, workspaces: [] } as Work },
    { name: 'submitted but unobserved', work: { ...unproven, candidate: null, observation: null } as Work },
    { name: 'base refresh conflicted', work: { ...unproven, baseRefresh: { from: { sha: head, baseSha: base }, base, baseTree: sha40('7e'), policyRevision: unproven.policyRevision, at: now.toISOString(), head: null,
      conflict: `Candidate ${head.slice(0, 12)} cannot be brought onto base branch tip ${base.slice(0, 12)} without resolving a conflict, which is content nobody reviewed or proved: merge conflict. Run mainworks sync ${unproven.key}, resolve it and push; the approval and proofs bound to ${head.slice(0, 12)} do not survive the resolution.` } } as Work },
    { name: 'diff never compared', work: { ...unproven, observation: { ...unproven.observation!, scopeFiles: undefined } } as Work },
    { name: 'out of scope against the bound base', work: { ...unproven, observation: { ...unproven.observation!, scopeFiles: [scopeFile] } } as Work },
    { name: 'would revert work on the commit it lands on', work: { ...unproven, observation: { ...unproven.observation!, scopeFiles: [], landing: { base: sha40('cc'), files: [landingFile] } } } as Work },
    { name: 'files another candidate\'s commits carried', work: { ...unproven, observation: { ...unproven.observation!, scopeFiles: [], landing: { base: sha40('cc'), files: [landingFile], foreign: [{ key: 'GY-FOREIGN', pr: 9, head: sha40('0f') }] } } } as Work,
      all: [{ ...other, id: randomUUID(), key: 'GY-FOREIGN' } as Work, unproven] },
    // A unit or integration proof that failed on the head returns it to its worker before review (GY-115).
    { name: 'mechanical proof failed', work: { ...unproven, evidence: [{ ...proven.evidence[0], id: randomUUID(), result: 'fail' as const }] } as Work },
    { name: 'no approval', work: { ...unproven, observation: { ...unproven.observation!, reviews: [] } } as Work },
    { name: 'requirement-review baseline', work: { ...unproven, formalReviewResetRequired: true, observation: { ...unproven.observation!, reviews: [] } } as Work },
    { name: 'changes requested', work: { ...unproven, observation: { ...unproven.observation!, reviews: [{ reviewer: 'reviewer', sha: head, state: 'CHANGES_REQUESTED' }] } } as Work },
    // The merge writer gates test and merge (GY-2010): a head it has not trialled, one it trialled
    // and has not pushed, and one whose trial it refused; no GitHub check refuses either gate.
    { name: 'trialled, not pushed', work: { ...unproven, mergeLedger: { key: unproven.key, state: 'intent', head, baseTip: base, mergeSha: null, risk: null, intentAt: now.toISOString(), pushedAt: null, observedTip: null, refusal: null, events: 2 } } as Work },
    { name: 'trial refused', work: { ...unproven, mergeLedger: { key: unproven.key, state: 'refused', head, baseTip: base, mergeSha: null, risk: null, intentAt: now.toISOString(), pushedAt: null, observedTip: null, refusal: { kind: 'merge', reason: 'trial failed: tests/a.test.ts' }, events: 3 } } as Work },
    // The merge gate also reads the control plane's reading of the current candidate — no proof,
    // queue, observation age, mergeability or protection gates it.
    { name: 'observed at another head', work: { ...unproven, observation: { ...unproven.observation!, candidate: { ...unproven.observation!.candidate, sha: sha40('dd') } } } as Work },
    { name: 'a slice lead hold', work: { ...unproven, leadHold: { action: 'send-back', rulingId: 'R-1', leadId: 'lead-a', slice: 'product', ruleId: 'R-1', reason: 'the slice is frozen for the release', at: now.toISOString() } } as Work },
  ];

  const produced = new Map<string, { gate: string; refusal: string; probes: string[] }>();
  const outcomes = new Map<AccountOutcome, number>();
  for (const probe of probes) {
    const all = probe.all ?? [probe.work];
    const work = grade(probe.work, all);
    const graph = all.map(entry => entry.id === work.id ? work : entry);
    for (const { gate, refusal } of refusalsOf(work)) {
      const seen = produced.get(`${gate}\u0000${refusal}`) ?? { gate, refusal, probes: [] };
      seen.probes.push(probe.name);
      produced.set(`${gate}\u0000${refusal}`, seen);
      // Every refusal, not only the first of the first refusing gate: the mapping is a function
      // of (gate, refusal, record) and every one of them has to land somewhere nameable.
      const kind = refusalAction(work, gate, refusal, undefined, new Date());
      assert.equal(refusalAction(work, gate, refusal, undefined, new Date()), kind, 'the mapping is a function of its inputs');
    }
    // And the account for the whole item: an action an executor can complete, an action that is a
    // judgment somebody owes, an explicit dependency, or a recorded human need. Never nothing.
    const account = actionAccount(work, graph, now);
    const outcome = accountOutcome(account);
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    assert.equal(account.defect, null, `${probe.name}: ${account.defect}`);
    assert.notEqual(outcome, 'unaccounted', probe.name);
    assert.notEqual(outcome, 'settled', `${probe.name}: a refusing item is never settled`);
    if (outcome === 'waiting-on') assert.ok(account.wait!.on, `${probe.name}: a wait names what it waits on`);
    if (outcome === 'action') assert.ok(['none', 'in-session', 'in-step'].includes(actionJudgment[account.action!.kind]), probe.name);
  }

  assert.ok((outcomes.get('action') ?? 0) > 0 && (outcomes.get('waiting-on') ?? 0) > 0 && (outcomes.get('human') ?? 0) > 0,
    `the battery reached every kind of answer: ${[...outcomes].map(([outcome, count]) => `${outcome}=${count}`).join(' ')}`);
});

// ---- AC-3: an item with no action and no progress is visible ----------------------------------

const gatesFailingAt = (first: string, reasons: string[]): Gate[] => {
  const order = ['ready', 'build', 'review', 'test', 'acceptance', 'merge'];
  return order.map(name => ({ name, passed: order.indexOf(name) < order.indexOf(first), reasons: name === first ? reasons : order.indexOf(name) < order.indexOf(first) ? [] : ['later'] }));
};

test('unit:actionless-item-visible — an item with no action and nothing moving it is named by the control plane and on the dashboard, with how long it has held its gate and what is missing; items waiting on another item are counted apart', () => {
  const now = new Date('2026-09-21T12:00:00.000Z');
  const held = new Date(now.getTime() - 3 * 3_600_000).toISOString();
  const shell = (key: string, overrides: Partial<Work>): Work => workFixture({
    key, title: `Item ${key}`, priority: 1, epoch: 1, stage: 'review', createdAt: held, updatedAt: held, stageEnteredAt: held,
    criteria: [{ id: 'AC-1', text: 'Proven', proofs: [PROOF] }], gates: [], systemDriven: undefined, ...overrides,
  });

  // Four items with no computed action, and only one of them is a problem.
  const mute = shell('GY-MUTE', { submission: { epoch: 1, pr: 42 } as Work['submission'], gates: gatesFailingAt('review', []) });
  const blocked = shell('GY-DEP', { stage: 'build', gates: gatesFailingAt('ready', ['Dependency GY-9 is unfinished']) });
  const building = shell('GY-BUILD', { stage: 'build', gates: gatesFailingAt('build', ['Worker has not submitted implementation for this attempt']),
    lease: { owner: 'agent-a', epoch: 1, expiresAt: new Date(now.getTime() + 60_000).toISOString() } as Work['lease'] });
  const backlog = shell('GY-BACKLOG', { ready: false, stage: 'backlog', gates: gatesFailingAt('ready', ['Not released from backlog']) });
  const world = [mute, blocked, building, backlog];
  const computed = world.map(item => ({ ...item, nextAction: nextAction(item, world, now) }));

  // The control plane's own account, item by item.
  assert.equal(accountOutcome(actionAccount(mute, world, now)), 'unaccounted');
  assert.equal(accountOutcome(actionAccount(blocked, world, now)), 'waiting-on');
  assert.equal(actionAccount(blocked, world, now).wait!.on, 'GY-9');
  assert.equal(accountOutcome(actionAccount(building, world, now)), 'waiting-on');
  assert.equal(actionAccount(building, world, now).wait!.on, 'agent-a');
  assert.equal(accountOutcome(actionAccount(backlog, world, now)), 'human');

  // The dashboard names it too, and reads the same items as stalled as the control plane does.
  assert.deepEqual(stalledCards(computed, now.getTime()).map(card => card.item.key), ['GY-MUTE'], 'only the item nothing is moving is stalled');
  assert.deepEqual(actionlessCards(computed, now.getTime()).map(card => card.item.key).sort(), ['GY-BUILD', 'GY-DEP', 'GY-MUTE'], 'backlog is not open work');
  assert.deepEqual(actionlessCards(computed, now.getTime()).filter(card => card.movedBy).map(card => card.item.key).sort(), ['GY-BUILD', 'GY-DEP']);
  // An item the control plane has not evaluated at all is not a stalled item: absent is not null.
  assert.deepEqual(stalledCards(world, now.getTime()), [], 'an unevaluated snapshot reports nothing');

  const dashboard = baseDashboard({ token: 'test', work: computed, status: null, lastUpdated: null, observedAt: now.getTime(), api: async () => ({}) });
  const markup = renderToStaticMarkup(createElement(WorkPage, dashboard));
  // GY-3600: the Work list shows it as a stuck row saying what is missing, with how long it has held its state.
  const row = (key: string) => markup.slice(markup.indexOf(`data-row="${key}"`), markup.indexOf('</tr>', markup.indexOf(`data-row="${key}"`)));
  assert.match(row('GY-MUTE'), /data-stuck="true"/);
  assert.match(row('GY-MUTE'), /Blocked 3h: its .*reports a problem without saying what it is; the master picks the next step\./, 'the page says what is missing');
  assert.match(row('GY-MUTE'), /data-col="time">(<span[^>]*>)*(<span[^>]*>▲ <\/span>)?3h/, 'and how long it has held its gate');
  for (const key of ['GY-DEP', 'GY-BUILD', 'GY-BACKLOG']) assert.match(row(key), /data-stuck="false"/, `${key} is counted apart from the items nothing is moving`);
});
