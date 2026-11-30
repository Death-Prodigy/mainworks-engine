import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bootstrapGate } from '../src/batch-gate.js';
import { parsePlannerDrafts, plannerPrompt, recentlyClosedDrafts, recentlyDeliveredTitles } from '../src/daemon/planner.js';
import type { FlowNumbers } from '../src/flow-numbers.js';
import type { Work } from '../src/model/work.js';

// GY-4322: planner.ts shrank with no behaviour change; the rendered prompt for the same inputs stays byte-identical.
const now = Date.parse('2026-11-29T18:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const brief = ['## Problem', 'Idle line.', '', '## Current bets', '- Bet A', '- Bet B', '', '## Open questions', '- Q1'].join('\n');
const flow = (hours: number): FlowNumbers => ({
  hours, attempts: 12, attemptsPerHour: 2, merges: 6, mergesPerHour: 1, firstPassYield: 0.5,
  rework: { review: 2, 'merge trial': 1 } as FlowNumbers['rework'], reviewReasons: [], stations: {} as FlowNumbers['stations'],
  flakyChecks: [{ check: 'tests/flaky.test.ts', count: 2, assertion: 'expected 1' } as FlowNumbers['flakyChecks'][number], { check: 'tests/f2.test.ts', count: 1 } as FlowNumbers['flakyChecks'][number]],
  trialFailures: [
    { check: 'tests/red.test.ts', count: 3, lastFailedAt: ago(90), assertion: 'boom', newest: { key: 'GY-1', head: 'h1', base: 'b1' } } as unknown as FlowNumbers['trialFailures'][number],
    { check: 'tests/only.test.ts', count: 1, lastFailedAt: ago(5) } as unknown as FlowNumbers['trialFailures'][number],
  ],
  trials: 8, flaky: 2, flakyRate: 0.25, reverts: 1, revertRate: 0.125,
});
const main = bootstrapGate('owner/repo', 'a'.repeat(40));
main.diagnosticsAt = ago(180);
main.diagnosticsRun = { at: ago(180), outcome: 'passed' } as typeof main.diagnosticsRun;
main.diagnosticFailures = { 'test:tests/red.test.ts': { commit: 'c'.repeat(40), detail: 'expected 200', at: ago(200) }, 'e2e:x': { commit: 'd'.repeat(40), at: ago(30) } } as unknown as typeof main.diagnosticFailures;
main.sweeps = [{ at: ago(60), items: [], failed: ['tests/red.test.ts'] }] as typeof main.sweeps;
const threw = bootstrapGate('owner/repo', 'a'.repeat(40));
threw.diagnosticsRun = { at: ago(10), outcome: 'threw', reason: 'oom' } as typeof threw.diagnosticsRun;

const cases: Record<string, Parameters<typeof plannerPrompt>[0]> = {
  bare: { brief: null, flow6h: null, openTitles: [], now },
  full: {
    brief, flow6h: flow(6), flow24h: flow(24), now, main,
    trialCriticalPath: { trials: 9, files: Array.from({ length: 6 }, (_, i) => ({ file: `tests/c${i}.test.ts`, trials: 9 - i, medianSeconds: 30 - i })), recentTrials: [] } as never,
    growingSourceFiles: Array.from({ length: 6 }, (_, i) => ({ file: `src/g${i}.ts`, netLines: 100 - i })),
    testSelection: { trials: 7, medianShareSelected: '40%', medianShareOfAllSelected: null, medianShareOfAll: { before: null, after: null } },
    openTitles: Array.from({ length: 22 }, (_, i) => `GY-${i}: open ${i}`), deliveredTitles: ['GY-90: shipped'], closedDrafts: ['GY-91: closed — dup'],
  },
  slowest: { brief: '  ', flow6h: flow(6), flow24h: null, now, main: threw, slowestTrialFiles: Array.from({ length: 6 }, (_, i) => ({ file: `tests/s${i}.test.ts`, seconds: 60 - i })), openTitles: ['GY-1: one'], testSelection: { trials: 3, medianShareSelected: '10%', medianShareOfAllSelected: '5%', medianShareOfAll: { before: null, after: null } } },
};
const golden = JSON.parse(readFileSync(new URL('./fixtures/planner-prompt-golden.json', import.meta.url), 'utf8')) as Record<string, string>;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('GY-4322 — the rendered planner prompt is byte-identical for the same inputs', () => {
  for (const [name, input] of Object.entries(cases)) assert.equal(sha(plannerPrompt(input)), golden[name], `${name}:\n${plannerPrompt(input)}`);
});

test('GY-4322 — draft parsing and recent-window lists are unchanged', () => {
  const output = '```json\n[{"title":" A ","why":"w","simplest":"s","type":"bug","priority":2,"goal":"g"},{"title":"close this draft","why":"w","simplest":"s"},{"title":"B","why":"w","simplest":"s","priority":9},{"title":"C","why":"w","simplest":"s"},{"title":"D","why":"w","simplest":"s"}]\n```';
  assert.deepEqual(parsePlannerDrafts(output), [
    { title: 'A', why: 'w', simplest: 's', goal: 'g', type: 'bug', priority: 2 }, { title: 'B', why: 'w', simplest: 's' }, { title: 'C', why: 'w', simplest: 's' },
  ]);
  assert.deepEqual(parsePlannerDrafts('{"drafts":[{"title":"E","why":"w","simplest":"s"}]}'), [{ title: 'E', why: 'w', simplest: 's' }]);
  assert.deepEqual(parsePlannerDrafts('noise [] tail'), []);
  const item = (key: string, extra: Partial<Work>) => ({ key, title: key, stage: 'done', updatedAt: ago(1), ...extra }) as Work;
  const work = [
    item('GY-1', { delivery: { mergedAt: ago(60) } as Work['delivery'] }), item('GY-2', { stageEnteredAt: ago(30) }), item('GY-3', { stageEnteredAt: ago(8 * 24 * 60) }),
    item('GY-4', { origin: 'planner', closure: { at: ago(20), reason: ' dup ' } as Work['closure'] }), item('GY-5', { origin: 'planner', closure: { at: ago(40), reason: '' } as Work['closure'] }),
  ];
  assert.deepEqual(recentlyDeliveredTitles(work, now), ['GY-2: GY-2 (merged 30m ago)', 'GY-1: GY-1 (merged 1h ago)']);
  assert.deepEqual(recentlyClosedDrafts(work, now), ['GY-4: GY-4 — dup', 'GY-5: GY-5']);
});

test('GY-4322 — src/daemon/planner.ts is at most 288 lines (100 under its 388-line base)', () => {
  const lines = readFileSync(new URL('../src/daemon/planner.ts', import.meta.url), 'utf8').split('\n').length - 1;
  assert.ok(lines <= 288, `src/daemon/planner.ts has ${lines} lines`);
});
