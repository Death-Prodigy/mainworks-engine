import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dispatchSort, dispatchStarvationMs, stageWaitMs } from '../src/coordination.js';
import { hotspots } from '../src/daemon/hotspots.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import { loopConfig, loopConfigWithToken } from './helpers/loop-fixture.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import type { Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-882: hot-spot-aware scheduling. Dispatch stays optimistic — file overlap never holds an
// item — but within one operator priority an item that touches no file two or more live attempts
// are already changing is offered before one that does, and every ready item still dispatches in
// the same cycle. Heat comes from in-flight items only, over the files each candidate was observed
// to change (GY-1992).
const workerToken = 'worker-token-'.padEnd(40, 'x');
const clock = Date.parse('2030-01-01T00:00:00Z');
const iso = (offsetMs: number) => new Date(clock + offsetMs).toISOString();
const later = iso(600_000), earlier = iso(-600_000);
const hotFile = 'src/daemon/cycle-sessions.ts';

function work(key: string, overrides: Partial<Work> = {}): Work {
  return workFixture({ key, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:x'] }], createdAt: iso(-3_600_000), updatedAt: iso(0), stageEnteredAt: iso(0), ...overrides });
}
/** The files an item's candidate was observed to change: what heat reads. */
const observed = (files: string[]) => ({ observation: { files } as unknown as Work['observation'] });
const claimed = (key: string, files: string[], overrides: Partial<Work> = {}) => work(key, { stage: 'build', epoch: 1, lease: { owner: `${key}-worker`, epoch: 1, expiresAt: later }, ...observed(files), ...overrides });
const submitted = (key: string, files: string[], sha = 'a'.repeat(40), overrides: Partial<Work> = {}) => work(key, { stage: 'review', epoch: 1, submission: { epoch: 1, pr: 7 }, ...observed(files),
  candidate: { sha, baseSha: 'b'.repeat(40), pr: 7, branch: `graphyard/${key.toLowerCase()}-1`, author: 'worker' }, ...overrides });

test('unit:dispatch-prefers-non-overlapping — hotspots name the files two or more live attempts change; ready peers, expired leases, done work and rework peers heat nothing', () => {
  const one = claimed('GY-hotA', [hotFile]);
  const two = claimed('GY-hotB', ['src/daemon/']);
  const docWide = submitted('GY-docA', ['docs/']);
  const docNarrow = submitted('GY-docB', ['docs/protocol/leases.md']);
  const ready = work('GY-ready', observed([hotFile]));
  const readyPeer = work('GY-readyPeer', observed([hotFile]));
  const expired = claimed('GY-expired', [hotFile], { lease: { owner: 'gone', epoch: 1, expiresAt: earlier } });
  const delivered = work('GY-done', { stage: 'done', submission: { epoch: 1, pr: 1 } });
  const rework = submitted('GY-rework', [hotFile], 'c'.repeat(40), { reworkRequested: true });
  const all = [one, two, docWide, docNarrow, ready, readyPeer, expired, delivered, rework];
  assert.deepEqual(hotspots(all, clock), [
    { file: 'docs/protocol/leases.md', claimedBy: ['GY-docA', 'GY-docB'] },
    { file: hotFile, claimedBy: ['GY-hotA', 'GY-hotB'] },
  ], 'a live attempt plus an open candidate is heat; a directory claim meets a file claim and the narrower scope is named');
  assert.deepEqual(hotspots([one], clock), [], 'one claimant alone heats nothing');
  assert.deepEqual(hotspots([ready, readyPeer], clock), [], 'two ready peers are not in flight; they do not heat each other');
  assert.deepEqual(hotspots([one, rework], clock), [], 'a submission sent back for rework is a peer waiting for a worker, not a claimant');
  assert.deepEqual(hotspots([one, expired, delivered], clock), [], 'an expired lease and done work are not claimants');
});

test('unit:dispatch-prefers-non-overlapping — dispatchSort offers items touching no hot file first within one priority; priority dominates; an empty hot set reproduces the old order', () => {
  const heat = new Set(hotspots([claimed('GY-hotA', [hotFile]), claimed('GY-hotB', [hotFile])], clock).map(entry => entry.file));
  const coldOld = work('GY-coldOld', { createdAt: iso(-7_200_000), ...observed(['src/cold.ts']) });
  const coldNew = work('GY-coldNew', { createdAt: iso(-120_000) });
  const hotOld = work('GY-hotOld', { createdAt: iso(-3_600_000), ...observed([hotFile]) });
  const hotNew = work('GY-hotNew', { createdAt: iso(-60_000), ...observed([hotFile, 'src/other.ts']) });
  const withoutHeat = dispatchSort([coldNew, hotOld, hotNew, coldOld]).map(item => item.key);
  assert.deepEqual(withoutHeat, ['GY-coldOld', 'GY-hotOld', 'GY-coldNew', 'GY-hotNew'], 'the empty hot set is the age order');
  const withHeat = dispatchSort([coldNew, hotOld, hotNew, coldOld], heat).map(item => item.key);
  assert.deepEqual(withHeat, ['GY-coldOld', 'GY-coldNew', 'GY-hotOld', 'GY-hotNew'], 'cold before hot within one priority; age within each group');
  const directory = work('GY-dir', { createdAt: iso(-7_200_000), ...observed(['src/daemon/']) });
  assert.equal(dispatchSort([directory, coldOld], heat)[0], coldOld, 'a directory scope that contains the hot file touches it, by scope overlap and not exact equality');
  const urgentHot = work('GY-urgentHot', { priority: 0, createdAt: iso(-60_000), ...observed([hotFile]) });
  assert.equal(dispatchSort([coldOld, urgentHot], heat)[0], urgentHot, 'priority dominates: a hot P0 is still offered before a cold P2');
  // A returned rework is an attempted item: it goes first within its priority whatever the heat of its files (GY-1891),
  // and the order of two items never depends on the order they were handed in.
  const rework = submitted('GY-rework', [hotFile], 'd'.repeat(40), { reworkRequested: true });
  assert.equal(dispatchSort([coldOld, rework], heat)[0], rework, 'an attempted item is offered before a fresh one, hot or not');
  for (const [a, b] of [[coldOld, hotOld], [hotOld, directory], [rework, coldNew]] as [Work, Work][])
    assert.deepEqual(dispatchSort([a, b], heat).map(item => item.key), dispatchSort([b, a], heat).map(item => item.key), `the order of ${a.key} and ${b.key} does not depend on the input order`);
});

const launchProfile = (name: string, credentialFile: string): WorkerProfile => ({ name, principal: `${name}-principal`, agentName: `agent-${name}`, mode: 'launch', kind: 'codex', credentialFile, agentArgs: [], approvals: 'auto', environment: {} });
async function daemon(profiles: string[]) {
  const { directory, credentialFile } = await loopConfigWithToken('hotspot-scheduling');
  const credential = join(directory, 'worker.token'); await writeFile(credential, workerToken, { mode: 0o600 });
  const master = loopConfig({ credentialFile, autoMerge: true, mergeMethod: 'merge', workers: profiles.map(name => launchProfile(name, credential)) });
  const log: string[] = [];
  let snapshotWork: Work[] = [], offsetMs = 0;
  const effects: DaemonEffects = {
    agents: () => [], credentials: async items => Object.fromEntries(items.map(item => [item.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: snapshotWork, now: iso(offsetMs) }),
    closeSession: () => {}, dispatch: async (item, profile) => { log.push(`${item.key}→${profile.name}`); },
    persist: async () => {},
  };
  return { master, effects, log, state: emptyDaemonState(master), set: (items: Work[], atMs = 0) => { snapshotWork = items; offsetMs = atMs; }, cleanup: () => Promise.resolve() };
}

test('unit:dispatch-prefers-non-overlapping — the durable loop offers the cold item first and still dispatches every ready item in one cycle; when only hot items are ready they all dispatch too', async () => {
  const loop = await daemon(['one', 'two', 'three']);
  try {
    const heat = [claimed('GY-hotA', [hotFile]), claimed('GY-hotB', [hotFile])];
    const cold = work('GY-cold', { createdAt: iso(-60_000) });
    const warm = work('GY-warm', { createdAt: iso(-7_200_000), ...observed([hotFile]) });
    loop.set([...heat, cold, warm]);
    await runCycle(loop.master, loop.state, loop.effects, () => clock);
    assert.deepEqual(loop.log, ['GY-cold→one', 'GY-warm→two'], 'the cold item is offered first though the hot one has waited far longer; both dispatch in one cycle — nothing idled');

    const onlyHotA = work('GY-onlyA', { createdAt: iso(-60_000), ...observed([hotFile]) });
    const onlyHotB = work('GY-onlyB', { createdAt: iso(-7_200_000), ...observed([hotFile]) });
    loop.set([...heat, onlyHotA, onlyHotB]);
    await runCycle(loop.master, loop.state, loop.effects, () => clock);
    assert.deepEqual(loop.log.slice(2), ['GY-onlyB→one', 'GY-onlyA→two'], 'every ready item touches the hot file, so age decides — and they all still dispatch in one cycle');
  } finally { await loop.cleanup(); }
});

test('unit:dispatch-ages-starving-items — a same-priority item waiting past the starvation bound is offered first, whatever its heat', () => {
  const now = Date.parse('2026-10-01T04:00:00Z');
  const item = (key: string, files: string[], enteredMinutesAgo: number, priority = 0) => ({ key, priority, createdAt: new Date(now - enteredMinutesAgo * 60_000).toISOString(), stageEnteredAt: new Date(now - enteredMinutesAgo * 60_000).toISOString(), observation: { files } } as unknown as Work);
  const broadStarving = item('GY-1023', ['src/', 'tests/', 'docs/'], 200);
  const smallFresh = item('GY-2001', ['src/one.ts'], 5);
  const hot = new Set(['docs/master-agent.md']);
  // Without a clock the old order holds: the cold item first.
  assert.deepEqual(dispatchSort([broadStarving, smallFresh], hot).map(w => w.key), ['GY-2001', 'GY-1023']);
  // With the clock, the item past the bound goes first even though it is hot.
  assert.deepEqual(dispatchSort([smallFresh, broadStarving], hot, now).map(w => w.key), ['GY-1023', 'GY-2001']);
  // Among starving items the usual order decides (the older, cold GY-0900 first); priority still outranks starvation.
  const olderStarving = item('GY-0900', ['src/two.ts'], 300);
  const urgentFresh = item('GY-3000', ['src/three.ts'], 1, -1);
  assert.deepEqual(dispatchSort([broadStarving, olderStarving, urgentFresh, smallFresh], hot, now).map(w => w.key), ['GY-3000', 'GY-0900', 'GY-1023', 'GY-2001']);
  assert.equal(dispatchStarvationMs, 60 * 60_000);
  const all = [broadStarving, olderStarving, urgentFresh, smallFresh];
  dispatchSort(all, hot, now);
  assert.deepEqual(all.map(w => w.key), ['GY-1023', 'GY-0900', 'GY-3000', 'GY-2001'], 'dispatchSort leaves its input in place');
});

test('unit:dispatch-ages-malformed-rows — an item whose stage time is unreadable falls back to its creation time, and one with neither readable still ages instead of never starving (GY-1040)', () => {
  const now = Date.parse('2026-10-01T04:00:00Z'), longAgo = new Date(now - 3 * dispatchStarvationMs).toISOString();
  const row = (key: string, stageEnteredAt: string | undefined, createdAt: string) => ({ key, priority: 0, stageEnteredAt, createdAt } as unknown as Work);
  assert.equal(stageWaitMs(row('GY-a', 'not a time', longAgo), now), 3 * dispatchStarvationMs, 'an unreadable stage time falls back to createdAt');
  assert.equal(stageWaitMs(row('GY-b', undefined, longAgo), now), 3 * dispatchStarvationMs);
  assert.equal(stageWaitMs(row('GY-c', 'garbage', 'garbage'), now), Infinity, 'neither readable: the wait is unbounded, never NaN');
  const fresh = { ...row('GY-fresh', new Date(now).toISOString(), new Date(now).toISOString()) } as Work;
  const malformed = row('GY-bad', 'garbage', 'garbage');
  assert.deepEqual(dispatchSort([fresh, malformed], new Set(), now).map(w => w.key), ['GY-bad', 'GY-fresh'], 'the malformed row is aged ahead of a fresh item');
});
