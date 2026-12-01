import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Work } from '../src/model.js';
// @ts-expect-error the checked-in dashboard fixture is plain JavaScript
import { visibleWords } from '../scripts/dashboard-fixture.mjs';
import { NOW, auditBoard, auditDashboard } from './helpers/dashboard-fixture.js';
import type { Dashboard } from '../web/pages/dashboard.js';
import WorkDetails from '../web/pages/work-details.js';
import { activityLabel, historyLabel, historyPage, overlapLine, plainLines, whatIsLeft } from '../web/item-page.js';
import { eventHistoryLimits } from '../src/events-history.js';
import type { Command } from '../src/engine.js';
import { nextActor, groupWithin } from '../web/groups.js';
import { prSteps } from '../src/model/pr-steps.js';
import { describeHumanRequest } from '../src/model/human-request.js';

// GY-171: the item page below its first screen. Each section answers one question, in plain words,
// in a fixed order, and everything technical is one click down in a single collapsed section.

const board = auditBoard;
const at = (ms: number) => new Date(NOW + ms).toISOString();
const minute = 60_000;
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const page = (item: Work, all: Work[], overrides: Partial<Dashboard> = {}) => renderToStaticMarkup(createElement(WorkDetails, { ...auditDashboard({ work: all, ...overrides }), item }));

/**
 * A real-shaped item in the middle of review, as `mainworks status` returns one: handed in, its
 * checks passed, waiting for an independent approval, two proofs owed and the merge not yet
 * observed — the control plane's own gate reasons, a running implementation session with its
 * attach command, an open decision request and a computed next action.
 */
function midReview(base: Work): Work {
  return {
    ...base, id: 'gy-171-probe', key: 'GY-171', stage: 'review',
    why: 'Owners taste a change from its page, not its pipeline.', simplest: 'Reorder what the page already keeps.',
    summary: 'The item page opens on why, the evidence and who acts next.',
    trialScreenshots: { mergeSha: 'a'.repeat(40), baseTip: 'b'.repeat(40), at: at(0), cases: [{ case: 'item-page-plate', before: true, after: true }] },
    criteria: [
      { id: 'AC-1', text: 'The item page below its plate folds its sections in a fixed order. A test renders a real-shaped item mid-review and asserts the section order.', proofs: ['unit:item-page-sections'] },
      { id: 'AC-2', text: 'Everything technical sits in one collapsed Technical details section, and planned-file overlaps render as a single line.', proofs: ['unit:item-page-technical-collapsed'] },
    ],
    gates: [
      { name: 'ready', passed: true, reasons: [] },
      { name: 'build', passed: true, reasons: [] },
      { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] },
      { name: 'test', passed: true, reasons: [] },
      { name: 'acceptance', passed: false, reasons: [
        'AC-1: unit:item-page-sections needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy',
        'AC-2: unit:item-page-technical-collapsed needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy',
      ] },
      { name: 'merge', passed: false, reasons: ['The merge writer has not observed the current candidate', 'Pull request is not mergeable against the current base'] },
    ],
    sessions: [{ id: 'graphyard-cursor-1:1', tab: null, head: null, host: 'vishrog', kind: 'implementation', pane: 'w1V:p32M', role: null, epoch: null, state: 'running', attach: 'herdr pane attach w1V:p32M --workspace w1V',
      endedAt: null, outcome: null, runtime: 'claude', subject: 'GY-171: item page hierarchy', agentName: null, principal: 'graphyard-cursor-1', startedAt: at(-20 * minute), updatedAt: at(-20 * minute), workspace: 'w1V', transcript: null }],
    agentRequests: [{ id: 'decision-1', type: 'decision', epoch: 1, requestedBy: 'graphyard-cursor-1', at: at(-10 * minute), reason: 'The browser suite pins the old section name', action: 'requirements',
      decider: { who: 'Master agent', command: 'mainworks master decisions GY-171' }, releasedLease: false, state: 'open' }],
    nextAction: { kind: 'request-review', gate: 'review', refusal: 'Independent approval of the current commit is required', reason: 'the candidate passed the build gate', llmRole: 'judgment' },
  } as unknown as Work;
}

test('unit:item-page-sections — the plate leads with the why sentence, the evidence and what changed, then one who-acts-next line; What is left (no count, no pull request wording) and the change sit inside the collapsed Technical details', () => {
  const all = board();
  const item = midReview(all.find(entry => entry.key === 'GY-15')!);
  const work = [...all, item];
  const html = page(item, work);
  const technical = html.indexOf('<details class="more-details" aria-label="Technical details">');
  assert.ok(technical > 0, 'the page has a Technical details section');
  const above = html.slice(0, technical);

  // The Task page (GY-3599): the why sentence, who acts next and the state sentence, the pipeline row,
  // the screenshots, then under the Details tab what changed for the user, simplest, the requirements,
  // Activity and the technical fold with the gate detail. No count, no pull request wording outside the control plane's own reasons.
  const order = ['data-why="true"', 'class="status-sentence', 'Next:', 'aria-label="Pipeline"', 'aria-label="Screenshots"',
    'aria-label="Details"', 'data-what-changed', 'data-simplest', 'aria-label="Requirements"', 'aria-label="Activity"', 'aria-label="Technical details"', 'aria-label="What is left"', 'aria-label="Change"'].map(needle => html.indexOf(needle));
  assert.ok(order.every(index => index >= 0), `every section is rendered: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'why, the state sentence, who acts next, the pipeline row, the screenshots, then under Details: what changed, simplest, requirements, Activity and the folded gate detail');
  assert.match(html, /<p class="item-title-full" data-lead-sentence="true" data-why="true"[^>]*>Owners taste a change from its page, not its pipeline\.<\/p>/);
  assert.match(html, /data-what-changed="true"><strong>What changed:<\/strong> The item page opens on why, the evidence and who acts next\./);
  assert.equal((html.match(/class="next-line"/g) ?? []).length, 1, 'one who-acts-next line');
  assert.doesNotMatch(above, /\d+ things?/, 'no What is left count');
  // GY-3599: the header links the pull request, once.
  assert.equal((above.match(/aria-label="PR #\d+, open pull request/g) ?? []).length, 1, 'the header links the pull request once');

  // What is left keeps one plain line per unmet requirement, grouped by state and naming who clears it
  // (GY-171), now inside the collapsed Technical details and without its count. Checking folds review,
  // proof and merge (GY-1979), so one group carries all five lines.
  const groups = whatIsLeft(item, NOW);
  assert.deepEqual(groups.map(group => [group.label, group.who, group.current]), [['Testing, review, merge', 'Reviewer agent', true]]);
  for (const name of ['review', 'acceptance', 'merge']) {
    const gate = item.gates.find(entry => entry.name === name)!;
    for (const line of plainLines(gate, item, NOW)) assert.ok(groups[0].lines.includes(line), `${name}: ${line}`);
  }
  assert.deepEqual(groups.flatMap(group => group.lines), ['Waiting for someone else to approve the latest code', 'The proof unit:item-page-sections has not passed yet', 'The proof unit:item-page-technical-collapsed has not passed yet', 'Mainworks is re-reading the latest code', 'The pull request conflicts with the main branch']);
  const left = html.slice(html.indexOf('aria-label="What is left"'), html.indexOf('aria-label="Change"'));
  assert.ok(html.indexOf('aria-label="What is left"') > technical, 'what is left is gate detail, inside Technical details');
  assert.match(left, /<section class="left-step" aria-label="Testing, review, merge state"><h3>Testing, review, merge <small>\u00b7 cleared by Reviewer agent<\/small><\/h3>/);
  assert.equal(left.match(/<li>/g)?.length, 5, 'one line per unmet requirement');

  // Requirements: one line per criterion with a met or pending mark; the full text on expand.
  const requirements = html.slice(html.indexOf('aria-label="Requirements"'), html.indexOf('aria-label="Activity"'));
  assert.equal(requirements.match(/<details class="criterion-full"><summary><span class="criterion-mark" title="Pending">○<\/span> <span class="criterion-line"><span class="mono">AC-\d<\/span> ·/g)?.length, 2, 'each criterion once, marked pending');
  for (const ac of item.criteria) assert.ok(requirements.includes(`<p>${escape(ac.text)}</p></details>`), `${ac.id}: full text behind its line`);
  // The criteria fold with the description under one closed Details (GY-2011 AC-3); inside it each criterion's full text folds again.
  assert.match(requirements, /^aria-label="Requirements"><h2>Requirements <small>/);
  assert.match(html, /<details class="panel item-details-fold" aria-label="Description and criteria"><summary>Description and criteria<\/summary>[\s\S]*<section class="requirements" aria-label="Requirements">/);
  // What a reader sees once Details is opened: each criterion's line, its full text still folded.
  const shown = visibleWords(html.replaceAll(' hidden=""', '').replace('<details class="panel item-details-fold"', '<details open class="panel item-details-fold"')).join(' ');
  assert.match(shown, /AC-1 The item page below its plate folds its sections in a fixed order\. unit:item-page-sections pending/, 'one line: the id, the first sentence, capped');
  assert.doesNotMatch(shown, /A test renders a real-shaped item mid-review/, 'the rest waits for the expand');
  // A criterion whose every proof passed is marked met (GY-16 in the fixture: two of its three proofs passed).
  const proven = all.find(entry => entry.key === 'GY-16')!;
  const marks = [...page(proven, all).matchAll(/<span class="criterion-mark" title="(Met|Pending)">[✓○]<\/span> <span class="criterion-line"><span class="mono">(AC-\d)<\/span>/g)].map(match => `${match[2]} ${match[1]}`);
  assert.deepEqual(marks, ['AC-1 Met', 'AC-2 Met', 'AC-3 Pending']);

  // The change: linked and described without pull request wording, inside the collapsed details.
  const change = html.slice(html.indexOf('aria-label="Change"'), html.indexOf('aria-label="Tests"'));
  assert.ok(html.indexOf('aria-label="Change"') > technical, 'the change is technical detail');
  // GY-3599: the pull request is linked once, in the header, not again here.
  assert.match(above, /<a class="candidate-link" href="https:\/\/github\.com\/[^"]+\/pull\/42" aria-label="PR #42, open pull request for GY-171 in GitHub"/);
  assert.doesNotMatch(change, /\/pull\/42/);
  assert.match(change, /<code class="sha" title="d{40}">d{8}<\/code>/);
  assert.match(change, /<dt>Changes<\/dt><dd>1 file<\/dd>/);
  assert.match(change, /<dt>Checks<\/dt><dd>test passed · typecheck passed<\/dd>/);
  assert.match(change, /<dt>Review<\/dt><dd>Waiting for approval<\/dd>/);

  // Activity: the full history on expand; the Lead tab lists its decisions, so no recent list repeats them (GY-3599).
  const activity = html.slice(html.indexOf('aria-label="Activity"'), technical);
  assert.doesNotMatch(activity, /activity-list/);
  assert.match(activity, /<details class="full-history"><summary>History \(3 events; routine GitHub checks and heartbeats left out\)<\/summary><section aria-label="Work history">/);

  // No raw gate reason appears outside the collapsed technical section; inside it every one is kept.
  for (const gate of item.gates) for (const reason of gate.reasons) {
    assert.ok(!above.includes(escape(reason)) && !above.includes(reason), `raw reason outside Technical details: ${reason}`);
    assert.ok(html.slice(technical).includes(escape(reason)), `raw reason kept under Technical details: ${reason}`);
  }
  for (const fragment of ['needs trusted passing evidence', 'executed &gt; 0', 'not been observed at the current candidate', 'not mergeable against the current base', 'Independent approval of the current commit']) assert.ok(!above.includes(fragment), fragment);
});

test('unit:item-page-technical-collapsed — gate internals, sessions with attach commands, review provider, next action and executors and agent requests sit in one collapsed Technical details section; four overlapping items make exactly one overlap line', () => {
  const all = board();
  const item = midReview(all.find(entry => entry.key === 'GY-15')!);
  const html = page(item, [...all, item]);
  // One Technical details section, closed.
  assert.equal(html.match(/<details[^>]*aria-label="Technical details"/g)?.length, 1);
  assert.match(html, /<details class="more-details" aria-label="Technical details"><summary>Technical details<\/summary>/);
  const technical = html.indexOf('<details class="more-details" aria-label="Technical details">');
  // GY-3599: the footer's two terminal commands close it (GY-3962: inside the fold, off the primary view).
  const above = html.slice(0, technical), inside = html.slice(technical, html.indexOf('<div class="task-commands'));
  assert.doesNotMatch(inside.slice(0, inside.indexOf('>') + 1), /\sopen/, 'collapsed');
  // Everything technical is inside it, and none of it is above it.
  const technicalParts = ['<h3>Gate decisions</h3>', '<h3>Sessions (1)</h3>', 'herdr pane attach w1V:p32M --workspace w1V', '<h3>Code review</h3>', 'Independent reviewer session',
    '<h3>Next action</h3>', '<code>request-review</code>', '<h3>Agent requests (1)</h3>', 'mainworks master decisions GY-171', 'graphyard-cursor-1'];
  for (const part of technicalParts) {
    assert.ok(inside.includes(part), `inside Technical details: ${part}`);
    assert.ok(!above.includes(part), `not above Technical details: ${part}`);
  }
  // Nothing past the summary is visible: the section shows only its summary until opened.
  const visible = visibleWords(inside).join(' ');
  assert.equal(visible, 'Technical details');
  // It is the last thing on the page: nothing technical follows it outside a collapsed section.
  assert.ok(html.slice(technical).endsWith('</div></details></div></article>'));

  // Overlaps on observed files: four overlapping items make one line naming each of them and the shared paths.
  const peers = ['GY-166', 'GY-167', 'GY-168', 'GY-169'].map((key, i) => ({ ...item, id: `peer-${i}`, key, observation: { ...item.observation!, files: i < 2 ? ['tests/b.test.ts'] : ['web/a.tsx'] }, sessions: [], agentRequests: [] }) as unknown as Work);
  const overlapping = { ...item, observation: { ...item.observation!, files: ['web/a.tsx', 'tests/b.test.ts'] } } as Work;
  const work = [...all, overlapping, ...peers];
  const line = overlapLine(overlapping, work);
  assert.equal(line, 'Shares files with GY-166, GY-167, GY-168, GY-169 (tests/b.test.ts, web/a.tsx)');
  const rendered = page(overlapping, work);
  assert.equal(rendered.match(/class="overlap-line"/g)?.length, 1, 'exactly one overlap line');
  assert.equal(rendered.match(/Shares files with/g)?.length, 1);
  assert.doesNotMatch(rendered, /Possible overlap with/, 'no box per overlapping item');
  assert.ok(rendered.indexOf('class="overlap-line"') > rendered.indexOf('aria-label="Technical details"'), 'the overlap line is technical detail');
  // Two overlapping items name only themselves; none makes no line at all.
  assert.equal(overlapLine(overlapping, [...all, overlapping, ...peers.slice(0, 2)]), 'Shares files with GY-166, GY-167 (tests/b.test.ts)');
  const alone = { ...overlapping, observation: { ...item.observation!, files: ['docs/x.md'] } } as Work;
  assert.equal(overlapLine(alone, [...all, alone]), null);
  assert.doesNotMatch(page(alone, [...all, alone]), /overlap-line/);
});

test('the Activity section reads the kinds the ledger records — command names and the control plane\'s own facts — and never calls a page of history the full history', () => {
  // Every command is recorded under its own name (src/engine.ts save(db, work, actor, command, …)); each reads as what happened.
  // Typed over every command: a command added to the engine without a plain label fails typecheck here.
  const commands: Record<Command, true> = { create: true, ready: true, priority: true, requirements: true, unblock: true, rework: true, claim: true,
    heartbeat: true, release: true, workspace: true, submit: true, blocked: true, defer: true, window: true, evidence: true,
    reading: true, revoke: true, session: true, request: true, hold: true, message: true, resubmit: true, taste: true };
  for (const command of Object.keys(commands)) assert.notEqual(activityLabel(command), 'Updated', `command ${command} has a plain label`);
  assert.deepEqual(['create', 'ready', 'claim', 'submit', 'rework', 'review.requested', 'merge.execution.committed', 'delivery.verified', 'human.requested', 'github.observed'].map(activityLabel),
    ['Created', 'Released for work', 'Picked up by a builder', 'Handed in', 'Sent back for changes', 'Review requested', 'Merged', 'Live in production', 'Asked you for a decision', 'Mainworks checked GitHub']);
  // The merge and the release serving it are two facts: the feed never shows two merges.
  assert.notEqual(activityLabel('delivery.verified'), activityLabel('merge.execution.committed'));
  assert.equal(activityLabel('something.unheard.of'), 'Updated');
  // The page reads one page of /api/events and does not follow the cursor.
  assert.equal(historyPage, eventHistoryLimits.page);
  // The page reads without routine=include, so no label ever calls the loaded rows the full history.
  assert.equal(historyLabel(3), 'History (3 events; routine GitHub checks and heartbeats left out)');
  assert.equal(historyLabel(historyPage), `Latest ${historyPage} events — older history and routine GitHub checks and heartbeats are not loaded here`);
  const all = board();
  const item = midReview(all.find(entry => entry.key === 'GY-15')!);
  const full = Array.from({ length: historyPage }, (_, i) => ({ seq: historyPage - i, kind: 'claim', actor: 'worker-3', created_at: at(-i * minute) }));
  const html = page(item, [...all, item], { events: full });
  assert.match(html, /<summary>Latest 300 events — older history and routine GitHub checks and heartbeats are not loaded here<\/summary>/);
  assert.doesNotMatch(html, /Full history/);
});

test('What is left names who clears each state from the refusal itself: exhausted reviewers and unverified branch protection are the master agent\'s, not the reviewer\'s or the builder\'s', () => {
  const all = board();
  const base = midReview(all.find(entry => entry.key === 'GY-15')!);
  const gate = (name: string, reasons: string[]) => ({ name, passed: reasons.length === 0, reasons });
  // Every reviewer profile exhausted, current step Review: the panel and "Who acts next" agree on the master agent.
  const exhausted = { ...base, gates: [gate('ready', []), gate('build', []), gate('test', []), gate('acceptance', []), gate('merge', ['The merge writer has not observed the current candidate']),
    gate('review', ['Every configured reviewer profile is exhausted for this candidate (reviewer-a); add reviewer capacity or select another review provider'])] } as unknown as Work;
  const work = [...all, exhausted];
  const [current] = whatIsLeft(exhausted, NOW);
  assert.deepEqual([current.label, current.who], ['Testing, review, merge', 'Master agent']);
  assert.equal(prSteps(exhausted, NOW).who, 'Master agent');
  assert.equal(nextActor(exhausted, groupWithin(exhausted, work, NOW), NOW).who, 'Master agent');
  assert.match(page(exhausted, work), /<h3>Testing, review, merge <small>· cleared by Master agent<\/small><\/h3>/);
  // Branch protection not verified, as a later step: the master agent, not the builder.
  const protection = { ...base, gates: [gate('ready', []), gate('build', []), gate('test', []), gate('acceptance', []), gate('review', ['Independent approval of the current commit is required']),
    gate('merge', ['Required Mainworks check and merge-queue branch protection have not been verified'])] } as unknown as Work;
  // The folded gates list their lines under one state; the state's clearer is the bar's own reading,
  // and every line still says what is wrong. Checking names the reviewer first in line.
  assert.deepEqual(whatIsLeft(protection, NOW).map(group => [group.label, group.who]), [['Testing, review, merge', 'Reviewer agent']]);
  // A conflict with the base and unresolved review threads are the builder's to clear on a new head.
  const threads = { ...protection, gates: [...protection.gates.filter(entry => entry.name !== 'merge'), gate('merge', ['Branch protection requires conversation resolution and 2 review threads are unresolved on 594f711015d0: a on b:1; c on d:2. GitHub blocks the merge until each is resolved'])] } as unknown as Work;
  assert.deepEqual(whatIsLeft(threads, NOW).map(group => [group.label, group.who]), [['Testing, review, merge', 'Reviewer agent']]);
  // A review refusal no launched reviewer can answer (src/model/next-action.ts reviewStandstill): the action the control
  // plane computed from it names who moves the item — proofs first, a fresh reading, or an escalation — never the reviewer.
  const standstill = (kind: string) => ({ ...protection, gates: [...protection.gates.filter(entry => entry.name !== 'merge'), gate('merge', [])],
    nextAction: { kind, gate: 'review', refusal: 'Independent approval of the current commit is required', reason: 'standstill', llmRole: null } }) as unknown as Work;
  assert.deepEqual(['dispatch', 'resync', 'attention', 'request-review'].map(kind => prSteps(standstill(kind), NOW).who), ['Prover agent', 'Mainworks (automatic)', 'Master agent', 'Reviewer agent']);
  assert.deepEqual(whatIsLeft(standstill('dispatch'), NOW).map(group => [group.label, group.who]), [['Testing, review, merge', 'Prover agent']]);
  // A blocker recorded before the hand-in fails the ready gate: the item is Blocked, and only the
  // master agent clears it — the What is left group and Who acts next both say so.
  const blocker = 'Needs the staging database credentials';
  const blocked = { ...base, submission: null, candidate: null, observation: null, reworkRequested: false, blocker, lease: { owner: 'graphyard-codex-1', epoch: 1, expiresAt: at(30 * minute) },
    gates: [gate('ready', [blocker]), gate('build', ['Worker has not submitted implementation for this attempt', 'Pull request has not been independently observed']),
      gate('review', ['Independent approval of the current commit is required']), gate('test', []), gate('acceptance', []), gate('merge', ['The merge writer has not observed the current candidate'])] } as unknown as Work;
  const blockedAll = [...all, blocked];
  const [held] = whatIsLeft(blocked, NOW);
  assert.deepEqual([held.label, held.who], ['Not started', 'Master agent']);
  // Its one plain sentence, never its recorded text, which only Technical details carries (GY-1739).
  assert.ok(held.lines.includes('A fault blocks it; the master agent clears it.') && !held.lines.some(line => line.includes(blocker)), 'the blocker reads as its summary');
  assert.equal(nextActor(blocked, groupWithin(blocked, blockedAll, NOW), NOW).who, 'Master agent');
  assert.match(page(blocked, blockedAll), /<h3>Not started <small>· cleared by Master agent<\/small><\/h3>/);
  // A parked human-only decision is also a ready-gate blocker, but it is yours: the panel agrees
  // with "Who acts next" and the request card.
  const request = { id: 'hr-1', kind: 'money-or-accounts' as const, needed: 'A Railway workspace for the staging proof', reason: 'The proof needs a paid workspace', requestedBy: 'graphyard-codex-1', at: at(-minute), epoch: 1, answer: null };
  const parkedBlocker = describeHumanRequest(request);
  const parked = { ...blocked, blocker: parkedBlocker, humanRequest: request, lease: null,
    gates: [gate('ready', [parkedBlocker]), ...blocked.gates.filter(entry => entry.name !== 'ready')] } as unknown as Work;
  const parkedAll = [...all, parked];
  assert.deepEqual(whatIsLeft(parked, NOW).map(group => [group.label, group.who])[0], ['Not started', 'You']);
  assert.equal(nextActor(parked, groupWithin(parked, parkedAll, NOW), NOW).who, 'You');
  assert.match(page(parked, parkedAll), /<h3>Not started <small>· cleared by You<\/small><\/h3>/);
  // An item not yet released from the backlog: only the master agent releases it, not the builder
  // assignment the Build step would otherwise name.
  const unreleased = { ...blocked, blocker: null, ready: false, lease: null,
    gates: [gate('ready', ['Not released from backlog']), ...blocked.gates.filter(entry => entry.name !== 'ready')] } as unknown as Work;
  const unreleasedAll = [...all, unreleased];
  assert.deepEqual(whatIsLeft(unreleased, NOW).map(group => [group.label, group.who])[0], ['Not started', 'Master agent']);
  assert.equal(nextActor(unreleased, groupWithin(unreleased, unreleasedAll, NOW), NOW).who, 'Master agent');
  // A split parent with an undelivered child (GY-1739 review): its ready reason is no recorded
  // blocker, so it reads as the wait for that child, never as a fault the master agent clears.
  const split = { ...blocked, blocker: null, children: ['GY-99'], lease: null,
    gates: [gate('ready', ['Split into child items: GY-99 is not delivered']), ...blocked.gates.filter(entry => entry.name !== 'ready')] } as unknown as Work;
  const [splitHeld] = whatIsLeft(split, NOW);
  assert.deepEqual([splitHeld.label, splitHeld.who, splitHeld.lines[0]], ['Not started', 'Nobody yet', 'Split into smaller items; waiting for GY-99 to ship first']);
  assert.ok(!splitHeld.lines.some(line => /fault|master agent/i.test(line)), 'a split-child wait is not summarised as a recorded blocker');
});
