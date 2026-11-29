import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle, type Cycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { mergeWriterIdle, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { releaseAdoptionBoundMs, runDaemon } from '../src/daemon/run.js';
import type { MergeRecordEvent } from '../src/merge-writer/executor.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import type { MergeLedgerState } from '../src/model/merge-ledger.js';
import type { Work } from '../src/model.js';
import { gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { until } from './helpers/until.js';

// GY-3148: the deploy unit serves a new release while the merge writer's concurrent per-head
// trials keep it never idle. The loop still restarts onto the served release within a bound — its
// trials run detached from the loop's process (GY-3159), so the restart leaves them running and no
// head is refused — and the next loop adopts those trials when its reads can watch them; with these
// fake ports it cannot (no detached runs exist), so the open intents are refused unpushed and the
// heads trialled afresh. In-flight entries a restart left for items that got a new head or no
// longer await a merge are dropped instead of aging into a stall nothing clears.

const start = Date.parse('2030-07-01T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const githubDouble = new Proxy({}, { get: (_, name) => { throw new Error(`the merge writer step called GitHub (${String(name)})`); } });
const config = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
  repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });

/** main's first-parent chain, what the writer recorded, every trial, and per-item snapshot overrides. */
class World {
  main = [sha('base')];
  pushes: string[] = [];
  heads = new Map<string, number>();
  recorded = new Map<number, MergeRecordEvent[]>();
  trials: { n: number; head: string }[] = [];
  /** While true (the loop has not restarted) a trial never settles on its own. */
  held = true;
  overrides: Record<number, Record<string, unknown>> = {};
  constructor(readonly count: number, readonly parallel = 2) {}
  head(n: number) { return sha(`head${n}`); }
  ledger(n: number) {
    let ledger = null as MergeLedgerState | null;
    for (const event of this.recorded.get(n) ?? []) {
      if (event.kind === 'intent') ledger = { key: `GY-${n}`, state: 'intent', head: event.head, baseTip: event.baseTip, mergeSha: event.mergeSha, risk: event.risk, intentAt: event.at, pushedAt: null, observedTip: null, refusal: null, events: (ledger?.events ?? 0) + 1 };
      else if (event.kind === 'pushed' && ledger) ledger = { ...ledger, state: 'pushed', pushedAt: event.pushedAt, events: ledger.events + 1 };
      else if (event.kind === 'reconciled' && ledger) ledger = { ...ledger, state: 'reconciled', observedTip: event.observedTip, events: ledger.events + 1 };
      else if (event.kind === 'refused') ledger = { key: `GY-${n}`, head: event.head, baseTip: null, mergeSha: null, risk: null, intentAt: null, pushedAt: null, observedTip: null, events: 1, ...ledger, state: 'refused', refusal: { kind: 'merge', reason: event.reason, ...(event.cause ? { cause: event.cause } : {}) } };
    }
    return ledger;
  }
  snapshot(): Work[] {
    return Array.from({ length: this.count }, (_, index) => index + 1).map(n => {
      const ledger = this.ledger(n), delivered = ledger?.state === 'reconciled';
      const candidate = { sha: this.head(n), baseSha: sha('base'), pr: n, branch: `graphyard/gy-${n}-1`, author: 'worker' };
      return workFixture({ id: `w${n}`, key: `GY-${n}`, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }], systemDriven: undefined,
        createdAt: iso(start + n * 1000), updatedAt: iso(start), stageEnteredAt: iso(start + n * 1000), epoch: 1, submission: { epoch: 1, pr: n }, candidate, mergeLedger: ledger,
        observation: { source: 'control-plane', candidate, files: ['src/app.ts'], checks: [], reviews: [], merged: delivered, mergeSha: delivered ? ledger!.mergeSha : null, mergeable: true, protected: false, baseTip: this.main[0], baseTipContained: true, at: iso(start) },
        gates: ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: name !== 'test' && name !== 'merge', reasons: [] })),
        ...(delivered ? { stage: 'done', delivery: { mergedAt: ledger!.pushedAt!, mergeSha: ledger!.mergeSha!, authorizationRevision: 1 } } : { stage: 'build' }), ...this.overrides[n],
      } as never);
    });
  }
  ports(extra: Partial<MergeWriterReads> = {}): MergeWriterReads {
    const world = this;
    return {
      baseBranch: 'main', now: () => start, parallel: this.parallel, cores: 8,
      fetch: async () => world.main[0]!,
      merge: async (head, baseTip) => {
        const n = Array.from({ length: world.count }, (_, index) => index + 1).find(entry => world.head(entry) === head)!;
        const mergeSha = sha(`merge:${head}:${baseTip}`);
        world.heads.set(mergeSha, n);
        return { mergeSha, files: [`src/item-${n}.ts`] };
      },
      // While the world holds its trials, each stays in flight forever: only a cancel settles one.
      trial: async (mergeSha, _files, _item, _baseTip, _onStep, _onTiming, _heads, _share, _signal) => {
        const n = world.heads.get(mergeSha)!;
        world.trials.push({ n, head: world.head(n) });
        if (world.held) await new Promise(() => {});
        return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };
      },
      push: async (mergeSha, baseTip) => {
        if (baseTip !== world.main[0]) return 'rejected';
        world.main.unshift(mergeSha);
        world.pushes.push(mergeSha);
        return 'pushed';
      },
      holds: async commit => world.main.includes(commit),
      record: async (item, event) => { const n = Number(item.key.slice(3)); world.recorded.set(n, [...(world.recorded.get(n) ?? []), event]); },
      ...extra,
    };
  }
}

const harness = (world: World, loadedRelease?: { commit: string; dirty: boolean | null }) => {
  const effects = { agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}),
    snapshot: async () => ({ work: world.snapshot(), now: iso(start) }), closeSession: () => {}, dispatch: async () => {},
    decisions: async () => ({ decisions: [] }), persist: async () => {}, github: githubDouble, merge: githubDouble, mergeWriter: world.ports(),
    ...(loadedRelease ? { loadedRelease } : {}) } as unknown as DaemonEffects;
  return { state: emptyDaemonState(config), effects };
};
const kinds = (world: World, n: number) => (world.recorded.get(n) ?? []).map(event => event.kind);

test('unit:loop-adopts-release-under-trials — the deploy unit serves a release the loop did not load, and the loop restarts onto it within the bound while its concurrent trials run, leaving them running detached and refusing no head; the next loop settles the intents these fake ports cannot adopt and drops the entries whose items moved on', { timeout: 60_000 }, async () => {
  assert.ok(releaseAdoptionBoundMs + 60_000 <= 5 * 60_000, 'the bound plus a slow cycle stays inside the five minutes the criterion names');

  // The loop's checkout: a git repository whose HEAD is the commit the deploy unit serves.
  const { root, head: served } = await gitRepo({ label: 'loop-adopts-release', files: { file: 'served\n' }, message: 'served' });
  const loaded = sha('the-release-this-loop-loaded');
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await writeFile(join(root, '.graphyard', 'deploy.json'), JSON.stringify({ tip: served, failed: null, reason: null, at: new Date().toISOString() }));
  // The loop has already run its handover window (GY-3165), so the served release is due at once and only the trial wait applies.
  const loopConfig = { ...config, cliPath: join(root, 'bin/graphyard.mjs'), run: { ...config.run, handoverMinutes: 0 } };

  // Two queued heads trial at once and never settle: the merge writer is never idle.
  const world = new World(2);
  const { state, effects } = harness(world, { commit: loaded, dirty: false });
  let clock = start;
  const restarts: number[] = [], logs: string[] = [], host = new EventEmitter() as unknown as NodeJS.Process;
  await runDaemon(loopConfig, state, effects, { intervalMs: 20_000, identity: { pid: process.pid, host: 'machine-a' }, signals: ['SIGUSR2'], process: host,
    now: () => clock, log: line => logs.push(line), root, deployUnit: () => null,
    delay: async () => { clock += 60_000; },
    restartLoop: async () => { restarts.push(clock); host.emit('SIGUSR2'); } });
  assert.deepEqual(restarts, [start + releaseAdoptionBoundMs], 'the loop restarts at the bound, not before, and once');
  assert.ok(logs.some(line => line.includes('restarting through the supervisor unit') && line.includes('the merge trial(s) of GY-1, GY-2 run on, detached, and the next loop adopts them')), 'the restart names the trials it left running');
  assert.deepEqual(world.trials.map(entry => entry.n), [1, 2], 'each head ran one trial, left running rather than cancelled or refused');
  for (const n of [1, 2]) {
    assert.deepEqual(kinds(world, n), ['intent'], `GY-${n}'s trial in progress recorded no verdict and refused nothing when the loop restarted`);
    assert.equal(world.ledger(n)!.state, 'intent', `GY-${n}'s head is not refused: its open intent is what the next loop adopts or settles`);
  }

  // The next loop: a fresh process reading the persisted state, its trials now free to settle. Its
  // reads carry no detached trial runs to adopt (these were fake, in-process), so the first cycle
  // settles the open intents the restart left; the next one reads the settled ledger and restarts
  // both heads' trials afresh.
  world.held = false;
  const next = structuredClone(state);
  await runCycle(loopConfig, next, effects, () => start + 360_000);
  await runCycle(loopConfig, next, effects, () => start + 380_000);
  await mergeWriterIdle(next);
  assert.deepEqual(world.trials.slice(2).map(entry => entry.n).sort(), [1, 2], 'the next loop restarts both trials on the same heads');
  for (const n of [1, 2]) {
    const sequence = kinds(world, n);
    assert.deepEqual(sequence.slice(0, 3), ['intent', 'refused', 'intent'], `GY-${n}'s open intent is refused unpushed before anything new starts`);
    const refusal = world.recorded.get(n)!.find(event => event.kind === 'refused')!;
    assert.ok(refusal.kind === 'refused' && /was never pushed/.test(refusal.reason), 'the adoption refuses the unpushed intent');
    assert.equal(sequence.filter(kind => kind === 'trial').length, 1, `GY-${n} is trialled once afresh by the next loop, the restart's own trial having recorded nothing`);
    assert.deepEqual(sequence.slice(-2), ['pushed', 'reconciled'], `GY-${n}'s fresh trial passes and the head lands`);
  }
  assert.equal(world.pushes.length, 2, 'both heads land once their fresh trials pass');

  // In-flight entries a restart left whose items got a new head or no longer await a merge are dropped.
  const stale = new World(4);
  stale.overrides[2] = { reworkRequested: true };
  stale.overrides[3] = { candidate: { sha: sha('head3-new'), baseSha: sha('base'), pr: 3, branch: 'graphyard/gy-3-1', author: 'worker' } };
  stale.overrides[4] = { stage: 'done' };
  const { state: adopted, effects: adoptEffects } = harness(stale);
  adopted.mergeWriter.inFlight = { key: 'GY-1', id: 'w1', head: stale.head(1), startedAt: iso(start - 24 * 60_000), step: 'build', stepStartedAt: iso(start - 24 * 60_000) };
  adopted.mergeWriter.inFlights = [1, 2, 3, 4].map(n => ({ key: `GY-${n}`, id: `w${n}`, head: stale.head(n), startedAt: iso(start - 24 * 60_000), step: 'build', stepStartedAt: iso(start - 24 * 60_000) }));
  const performed: never[] = [];
  await mergeWriterStep({ state: adopted, effects: { ...adoptEffects, mergeWriter: stale.ports({ admit: () => false }) }, now: () => start, snapshot: { work: stale.snapshot(), now: iso(start) }, performed } as unknown as Cycle);
  assert.deepEqual(adopted.mergeWriter.inFlights?.map(entry => entry.key), ['GY-1'], 'only the head that still awaits its merge keeps its entry');
  assert.equal(adopted.mergeWriter.inFlight?.key, 'GY-1');
  const dropped = adopted.actions['merge-writer-inflight-adopted'];
  assert.equal(dropped?.state, 'done');
  assert.match(dropped?.detail ?? '', /GY-2 head [0-9a-f]+: .* returned for rework/, 'the drop names the reworked item and why');
  assert.match(dropped?.detail ?? '', /GY-3 head [0-9a-f]+: .* was replaced by/, 'the drop names the replaced head');
  assert.match(dropped?.detail ?? '', /GY-4 head [0-9a-f]+: GY-4 no longer awaits a merge/, 'the drop names the delivered item');

  // The same inside a live flight: the head returned to a worker loses its entry at once, while the
  // flight's other head runs on and keeps reporting its steps under its own entry.
  const live = new World(2);
  const ports = live.ports({ trial: async (mergeSha, _files, _item, _baseTip, onStep) => { const n = live.heads.get(mergeSha)!; steps.set(n, onStep!); return new Promise(() => {}); } });
  const steps = new Map<number, (step: string) => void>();
  const { state: flying, effects: flyingEffects } = harness(live);
  const step = (work: Work[]) => mergeWriterStep({ state: flying, effects: { ...flyingEffects, mergeWriter: ports }, now: () => start, snapshot: { work, now: iso(start) }, performed: [] } as unknown as Cycle);
  await step(live.snapshot());
  await until(() => steps.size >= 2, 'both live trials register their step callbacks', 5_000, 5);
  live.overrides[1] = { reworkRequested: true };
  await step(live.snapshot());
  assert.deepEqual(flying.mergeWriter.inFlights?.map(entry => entry.key), ['GY-2'], 'the reworked head loses its entry while the flight still runs');
  assert.equal(flying.mergeWriter.inFlight?.key, 'GY-2', 'the flight is named by the head still running');
  steps.get(2)!('tests');
  assert.equal(flying.mergeWriter.inFlights?.[0]?.step, 'tests', 'the surviving head reports under its own entry');
  assert.equal(flying.mergeWriter.inFlight?.step, 'tests');
});
