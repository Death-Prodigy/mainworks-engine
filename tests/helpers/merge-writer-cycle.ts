import { createHash } from 'node:crypto';
import { masterConfigSchema } from '../../src/master/profiles.js';
import { mergeRecordKinds, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../../src/merge-writer/executor.js';
import type { TrialRunRequest } from '../../src/merge-writer/trial-run.js';
import { foldMergeLedger } from '../../src/model-boundary/merge-ledger.js';
import type { Observation, Work } from '../../src/model/work.js';
import { workFixture } from './work-fixture.js';

// GY-4467: the config, test-stage items and ledger the merge-writer cycle tests drive the writer's
// own step over, so a merge-writer change edits this fixture once.

export const iso = (at: number) => new Date(at).toISOString();
export const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
export const base = sha('base');

/** The loop config of the fixture install; `overrides` replace its top-level fields (a test's `run` block, workers or credential). */
export const cycleConfig = (overrides: Record<string, unknown> = {}) => masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token',
  cliPath: '/bin/graphyard', repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [], ...overrides });

export type LedgerRow = { kind: string; payload: unknown; work: string };

/** The record route (server/merge-record.ts): the payload it stores drops `kind`, an intent gains the item's key, and a refusal records kind 'merge'. */
export function ledgerRow(key: string, event: MergeRecordEvent): LedgerRow {
  const { kind, ...fields } = event;
  return { kind: mergeRecordKinds[kind], payload: kind === 'intent' ? { key, ...fields } : kind === 'refused' ? { ...fields, kind: 'merge' } : fields, work: key };
}

/** The ledger `key` folds to once `events` went through the record route. */
export const ledgerOf = (key: string, events: MergeRecordEvent[]) => foldMergeLedger(events.map(event => ledgerRow(key, event)) as never)[key] ?? null;

/** The ledger of `key` whose intent on `baseTip`, recorded long ago, was refused for `reason`. */
export const refusedLedger = (key: string, head: string, baseTip: string, reason: string, cause: string) => ledgerOf(key, [
  { kind: 'intent', head, baseTip, mergeSha: sha(`refused:${head}`), risk: 'normal', at: iso(0) }, { kind: 'refused', head, reason, cause }] as MergeRecordEvent[])!;

/** The candidate `key` submits: `head` on `baseSha`. */
export const candidateOf = (key: string, head = sha(`head:${key}`), baseSha = base) => ({ sha: head, baseSha, pr: 7, branch: `graphyard/${key.toLowerCase()}-1`, author: 'worker' });

/** A head (`head`, on `baseTip`, changing `files`) submitted `ageMinutes` ago at `start` whose build and review gates pass: the writer's test stage. */
export function testStageItem(key: string, ageMinutes: number, start: number, { createdAt = start, head = sha(`head:${key}`), baseTip = base, files = ['src/app.ts'] } = {}): Work {
  return workFixture({ id: `w-${key}`, key, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }], stage: 'build', epoch: 1, submission: { epoch: 1, pr: 7 },
    candidate: candidateOf(key, head, baseTip),
    observation: { source: 'control-plane', candidate: candidateOf(key, head, baseTip), checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true, files, at: iso(start), baseTip } as unknown as Observation,
    gates: ['build', 'review'].map(name => ({ name, passed: true, reasons: [] })), createdAt: iso(createdAt), updatedAt: iso(start), stageEnteredAt: iso(start - ageMinutes * 60_000) });
}

/**
 * The ledger over a fixed set of `work` items: each record goes through the record route, folds onto
 * the items as the control plane's ledger would, and a reconciliation delivers its item.
 */
export function workLedger(work: Work[]) {
  const rows: LedgerRow[] = [];
  const fold = () => { const folded = foldMergeLedger(rows as never); for (const entry of work) entry.mergeLedger = folded[entry.key] ?? null; };
  const record = async (target: Pick<Work, 'key'>, event: MergeRecordEvent) => {
    rows.push(ledgerRow(target.key, event));
    if (event.kind === 'reconciled') { const landed = work.find(entry => entry.key === target.key)!; landed.stage = 'done'; if (landed.observation) landed.observation = { ...landed.observation, merged: true, mergeSha: event.mergeSha }; }
    fold();
    return {};
  };
  return { rows, fold, record };
}

/** Items GY-1..GY-`count` submitted one second apart from `start`, each carrying its ledger from `rows`: done once reconciled, at the test stage before. */
export function submittedWork(count: number, rows: readonly LedgerRow[], start: number, baseTip: string, files = (_n: number) => ['src/app.ts']): Work[] {
  const folded = foldMergeLedger(rows as never);
  return Array.from({ length: count }, (_, index) => index + 1).map(n => {
    const ledger = folded[`GY-${n}`] ?? null, delivered = ledger?.state === 'reconciled';
    const candidate = { sha: sha(`head${n}`), baseSha: base, pr: n, branch: `graphyard/gy-${n}-1`, author: 'worker' };
    return workFixture({ id: `w${n}`, key: `GY-${n}`, title: `Item ${n}`, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
      createdAt: iso(start + n * 1000), updatedAt: iso(start), stageEnteredAt: iso(start + n * 1000), epoch: 1, submission: { epoch: 1, pr: n }, candidate, mergeLedger: ledger,
      observation: { source: 'control-plane', candidate, files: files(n), checks: [], reviews: [], merged: delivered, mergeSha: delivered ? ledger!.mergeSha : null, mergeable: true, protected: false, baseTip, baseTipContained: true, at: iso(start) } as never,
      gates: ['ready', 'build', 'review'].map(name => ({ name, passed: true, reasons: [] })),
      ...(delivered ? { stage: 'done', delivery: { mergedAt: ledger!.pushedAt!, mergeSha: ledger!.mergeSha!, authorizationRevision: 1 } } : { stage: 'build' }),
    } as never);
  });
}

/** Main's chain and the ledger of items GY-1..GY-`submitted`, with the ports a merge writer that launches detached trial runs needs. */
export class CycleWorld {
  main = [base];
  recorded = new Map<number, MergeRecordEvent[]>();
  ledgerEvents: LedgerRow[] = [];
  constructor(public submitted: number, readonly start: number) {}
  snapshot(): Work[] { return submittedWork(this.submitted, this.ledgerEvents, this.start, this.main[0]!); }
  ports(): MergePorts {
    return {
      baseBranch: 'main', now: () => this.start,
      fetch: async () => this.main[0]!,
      merge: async (head, tip) => ({ mergeSha: sha(`merge:${head}:${tip}`), files: ['src/item.ts'] }),
      trial: async () => { throw new Error('these reads launch detached trial runs only'); },
      push: async mergeSha => { this.main.unshift(mergeSha); return 'pushed'; },
      holds: async commit => this.main.includes(commit),
      record: async (item, event) => {
        const n = Number(item.key.slice(3));
        this.recorded.set(n, [...(this.recorded.get(n) ?? []), event]);
        this.ledgerEvents.push(ledgerRow(item.key, event));
      },
    };
  }
}

/** One detached trial run: alive until it reaches its verdict, watched only by the loop processes still alive. */
export class TrialRun {
  private verdict: MergeTrialRun | null = null;
  private watchers = new Set<(verdict: MergeTrialRun) => void>();
  finished = false;
  stopped = false;
  constructor(readonly spec: TrialRunRequest, readonly directory: string) {}
  watch(): Promise<MergeTrialRun> { return this.verdict ? Promise.resolve(this.verdict) : new Promise(resolve => this.watchers.add(resolve)); }
  /** The run's own process ends: its verdict reaches every watcher alive. */
  finish(verdict: MergeTrialRun) { this.verdict = verdict; for (const watcher of this.watchers) watcher(verdict); this.watchers.clear(); }
  /** The loop process watching it died (a restart): its watcher never reports. */
  die() { this.watchers.clear(); }
}
