import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Work } from '../src/model.js';
import type { SessionHandle } from '../src/model/sessions.js';
// @ts-expect-error Dependency-free fixture and screenshot script.
import { visibleWords } from '../scripts/dashboard-fixture.mjs';
import { NOW, auditBoard, auditDashboard } from './helpers/dashboard-fixture.js';
import { workersView } from '../web/workers-view.js';
import { classify, nextActor } from '../web/groups.js';
import WorkersPage from '../web/pages/workers.js';
import WorkPage from '../web/pages/work.js';
import WorkDetails from '../web/pages/work-details.js';

/**
 * GY-172 AC-3: the Workers page and its counts and the Work page read only the one
 * session state. A session is shown running only while its latest observation is working or idle
 * and fresh; 'seen' is that observation's time — never the last time anything wrote the record —
 * and the Up next group says what an item is really waiting on. Every render here is over the
 * checked-in dashboard fixture, with session records shaped exactly as the session report writes them.
 */

const minute = 60_000;
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const base = (): Work[] => auditBoard().map(item => ({ ...item, sessions: [] }));

function handle(fields: Partial<SessionHandle> & Pick<SessionHandle, 'id' | 'kind' | 'principal'>): SessionHandle {
  return { epoch: null, runtime: 'claude', host: 'vishrog', workspace: 'w1V', tab: null, pane: `w1V:${fields.id}`, agentName: `agent-${fields.id}`, role: null, head: null,
    attach: `herdr pane attach w1V:${fields.id} --workspace w1V`, transcript: null, subject: `${fields.id} on the item`, startedAt: at(-60 * minute), updatedAt: at(-minute),
    endedAt: null, state: 'running', outcome: null, ...fields };
}
/** Five sessions as the loop's report left them: working, idle, stale (written recently, observed long ago), ended at a shell, and lost. */
function board(): Work[] {
  const work = base();
  const item = (key: string) => work.find(w => w.key === key)!;
  item('GY-14').sessions = [
    // Observed working a minute ago; its record was last written forty minutes ago. Seen is the observation.
    handle({ id: 'working', kind: 'implementation', principal: 'worker-3', epoch: 1, observed: 'working', observedAt: at(-minute), updatedAt: at(-40 * minute) }),
    handle({ id: 'idle', kind: 'review', role: 'review', principal: 'reviewer-a', observed: 'idle', observedAt: at(-2 * minute) }),
  ];
  item('GY-12').sessions = [
    // Written a minute ago (its coordinates), but last observed twenty minutes ago: not running.
    handle({ id: 'stale', kind: 'implementation', principal: 'worker-7', epoch: 1, observed: 'working', observedAt: at(-20 * minute), updatedAt: at(-minute) }),
    handle({ id: 'shell', kind: 'implementation', principal: 'worker-9', epoch: 1, state: 'finished', observed: 'ended', observedAt: at(-5 * minute), endedAt: at(-5 * minute),
      outcome: 'the claude runtime on vishrog reports pane w1V:shell as exited to a shell (no agent in the pane), so the session is over' }),
    handle({ id: 'lost', kind: 'proof', role: 'proof:unit', principal: 'producer-1', state: 'finished', observed: 'lost', observedAt: at(-9 * minute), endedAt: at(-8 * minute),
      outcome: `vanished: the claude runtime on vishrog has not reported pane w1V:lost for 60s (absent from 2 consecutive session reports, so the session is lost), 61s after its last observed activity at ${at(-9 * minute)}` }),
  ];
  return work;
}
const dashboard = (work: Work[]) => auditDashboard({ work });
const rowOf = (html: string, id: string) => { const start = html.indexOf(`data-session="${id}"`); assert.ok(start >= 0, id); return html.slice(start, html.indexOf('</tr>', start)); };

test('unit:ui-reads-session-state — the Workers page and its counts show a session running only while its latest observation is working or idle and fresh, seen at that observation', () => {
  const work = board();
  const view = workersView(work, new Date(NOW));
  assert.deepEqual(view.running.filter(row => row.live).map(row => row.id).sort(), ['idle', 'working']);
  assert.deepEqual(view.running.filter(row => !row.live).map(row => row.id), ['stale'], 'an open record not observed inside the bound is not running, however recently it was written');
  assert.deepEqual(view.finished.map(row => [row.id, row.observed]).sort(), [['lost', 'lost'], ['shell', 'ended']]);
  const current = (principal: string) => view.principals.find(entry => entry.principal === principal)?.current?.key ?? null;
  assert.deepEqual([current('worker-3'), current('reviewer-a'), current('worker-7')], ['GY-14', 'GY-14', null], 'By account: a principal whose only open record is not seen lately is on nothing, the same reading as its row');

  const html = renderToStaticMarkup(createElement(WorkersPage, dashboard(work)));
  assert.match(html, /2 agent sessions open\. 1 not seen recently\. 2 ended\./, 'the counts are the same reading');
  assert.match(rowOf(html, 'working'), /data-health="live"[^>]*title="Seen 1m 00s ago"/, 'seen at the observation, not at the forty-minute-old write');
  assert.match(rowOf(html, 'idle'), /data-health="live"[^>]*title="Seen 2m 00s ago · at its prompt"/, 'idle is running, and says it waits at its prompt');
  assert.match(rowOf(html, 'idle'), /data-state="In review"/);
  assert.match(rowOf(html, 'stale'), /data-state="Not seen"/);
  assert.match(rowOf(html, 'stale'), /data-health="stale"[^>]*title="Not seen for 20m 00s"/, 'not seen since its last observation, whatever wrote the record since');
  assert.doesNotMatch(rowOf(html, 'stale'), /data-health="live"|>Seen \d|data-state="(Building|In review)"/);
  assert.match(rowOf(html, 'shell'), /data-state="Ended"/);
  assert.match(rowOf(html, 'shell'), /data-health="ended"[^>]*title="Ended · its agent exited[^"]*"/);
  assert.match(rowOf(html, 'lost'), /data-state="Ended"/);
  assert.match(rowOf(html, 'lost'), /data-health="ended"[^>]*title="Ended · stopped responding/);
  const open = html.slice(0, html.indexOf('<details class="panel finished-sessions">'));
  assert.ok(!open.includes('data-session="shell"') && !open.includes('data-session="lost"'), 'ended and lost sessions are never in the open table');
});

test('unit:ui-reads-session-state — the Work page lists as running only the sessions shown running, with when each was seen', () => {
  const work = board();
  const page = (key: string) => renderToStaticMarkup(createElement(WorkDetails as any, { ...dashboard(work), item: work.find(w => w.key === key)! }));
  const running = (html: string) => { const start = html.indexOf('<h3>Sessions running now</h3>'); return start < 0 ? '' : html.slice(start, html.indexOf('</ul>', start)); };
  const gy14 = running(page('GY-14'));
  assert.match(gy14, /working on working on the item · [^<]* · seen 1m ago/, 'seen at its observation a minute ago, not at the write forty minutes ago');
  assert.match(gy14, /idle on the item/);
  assert.equal(running(page('GY-12')), '', 'a stale, an ended and a lost session: none is running');
  assert.match(page('GY-12'), /\? implementation · worker-7/, 'the stale record is listed, marked, not as running');
  assert.match(page('GY-12'), /Not seen for 20m/);
});

test('unit:ui-reads-session-state — Up next says what an item waits on: the dependency that must ship first, or the exclusive resource that holds it, never "Waiting for a worker" for either', () => {
  const work = base();
  const item = (key: string) => work.find(w => w.key === key)!;
  // GY-13 waits on GY-17 to ship; GY-17 itself is ready but needs staging-db, which GY-14 holds under its claim.
  Object.assign(item('GY-13'), { dependencies: [item('GY-17').id], gates: item('GY-13').gates.map(gate => gate.name === 'ready' ? { ...gate, passed: false, reasons: ['Dependency GY-17 is unfinished'] } : gate) });
  Object.assign(item('GY-17'), { exclusiveResources: ['staging-db'], blocker: null, gates: item('GY-17').gates.map(gate => gate.name === 'ready' ? { ...gate, passed: true, reasons: [] } : gate) });
  // Claimed ten minutes ago with a live lease: its resource is held.
  Object.assign(item('GY-14'), { exclusiveResources: ['staging-db'], priority: item('GY-17').priority, lease: { ...item('GY-14').lease!, expiresAt: at(30 * minute) },
    lastAssignment: { ...item('GY-14').lastAssignment!, claimedAt: at(-10 * minute) }, pipeline: undefined });

  const { byGroup } = classify(work, NOW);
  const upNext = byGroup['up-next'].map(entry => entry.key).sort();
  assert.deepEqual(upNext, ['GY-12', 'GY-13', 'GY-17'], 'both are released and unclaimed, beside GY-12, whose worker\'s lease lapsed');
  assert.deepEqual(nextActor(item('GY-13'), 'up-next', NOW, undefined, work), { who: 'Nobody yet', does: 'Waiting for GY-17 to ship first' });
  assert.deepEqual(nextActor(item('GY-17'), 'up-next', NOW, undefined, work), { who: 'Nobody yet', does: 'Starts after GY-14 (shares staging-db)' });
  assert.equal(nextActor(item('GY-12'), 'up-next', NOW, undefined, work).does, 'Hands it to the next free builder agent', 'GY-12 really is waiting for a worker');

  const html = renderToStaticMarkup(createElement(WorkPage as any, dashboard(work)));
  // GY-3600: each Up next row of the Work list says what it waits on.
  const row = (key: string) => { const start = html.indexOf(`data-row="${key}"`); assert.ok(start >= 0, key); assert.match(html.slice(start, start + 100), /group-up-next/); return visibleWords(html.slice(start, html.indexOf('</tr>', start))).join(' '); };
  assert.match(row('GY-13'), /Waiting for GY-17 to ship first/);
  assert.match(row('GY-17'), /Starts after GY-14 \(shares staging-db\)/);
  for (const key of ['GY-13', 'GY-17']) assert.doesNotMatch(row(key), /Waiting for a worker|next free builder/);
  // Planned-file overlap alone holds nothing (dispatch is optimistic): GY-17 still shares web/groups.ts with GY-14, and without the resource it waits for a worker.
  Object.assign(item('GY-17'), { exclusiveResources: [] });
  assert.equal(nextActor(item('GY-17'), 'up-next', NOW, undefined, work).does, 'Hands it to the next free builder agent');
});
