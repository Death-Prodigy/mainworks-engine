// Concern: GY-3599 — where an item's merge trial spent its time, folded from the merge ledger's own rows for the Task page. Pure.
import { mergeLedgerKinds, mergeTrialKind, mergeTrialStepKind } from './merge-ledger.js';

export interface TrialTimings {
  head: string; startedAt: string; /** Null while the trial runs. */ finishedAt: string | null; durationMs: number;
  steps: { step: string; durationMs: number; result: 'passed' | 'failed' | 'running' }[];
  /**
   * Counts per test group. A verdict's are final; while the trial runs, and when it ended without a
   * verdict, the tests' are those of the shards that have ended so far (`soFar`), so `passed` and `failed` need not add up to `total`.
   */
  groups: { name: string; passed: number; failed: number; total: number }[];
  slowest: { file: string; durationMs: number } | null;
  /** The tests' counts and the slowest file are those of the shards that have ended so far, not a verdict's. */
  soFar: boolean;
  /** What a running trial printed so far: the newest step report with output, sent as test shards end; null once it reaches a verdict. */
  output: string | null;
}
interface LedgerRow { kind: string; payload: any; created_at: string | Date }

/** The newest trial of an item, from its ledger rows oldest first: each step's time, each test group's counts and the slowest test file. */
export function trialTimings(rows: readonly LedgerRow[], now: number): TrialTimings | null {
  const from = rows.findLastIndex(row => row.kind === mergeLedgerKinds.intent);
  if (from < 0) return null;
  const intent = rows[from]!.payload, own = rows.slice(from + 1).filter(row => row.payload?.head === intent.head);
  // A step sent again under its own start carries what the trial has to say so far: it is one step.
  const reports = own.filter(row => row.kind === mergeTrialStepKind);
  const started = reports.filter((row, index) => index === 0 || row.payload.step !== reports[index - 1]!.payload.step || row.payload.at !== reports[index - 1]!.payload.at)
    .map(row => ({ step: String(row.payload.step), at: Date.parse(row.payload.at) }));
  const ended = own.findLast(row => row.kind === mergeTrialKind), trial = ended?.payload, finished = ended ? new Date(ended.created_at).getTime() : null;
  const failed = (step: string, last: boolean) => !trial ? false : trial.outcome !== 'verdict' ? last
    : step === 'build' ? trial.build === 'fail' : step === 'tests' ? trial.tests.failed.length > 0
      : step === 'tests: e2e' && (trial.e2e ?? []).some((entry: any) => entry.failed > 0 || entry.missing);
  const steps = started.map(({ step, at }, index) => {
    const last = index === started.length - 1;
    return { step, durationMs: Math.max(0, (last ? finished ?? now : started[index + 1]!.at) - at), result: last && !trial ? 'running' as const : failed(step, last) ? 'failed' as const : 'passed' as const };
  });
  const verdict = trial?.outcome === 'verdict';
  // The tests' counts: the verdict's once there is one, else the newest shard-end report's.
  const counts = verdict ? { passed: trial.tests.passed, failed: trial.tests.failed.length, files: trial.tests.files, slowest: trial.tests.slowest }
    : reports.findLast(row => row.payload.tests)?.payload.tests;
  const e2e: { executed: number; failed: number; missing?: boolean }[] = verdict ? trial.e2e ?? [] : [];
  const passedCase = (entry: { executed: number; failed: number; missing?: boolean }) => entry.executed > 0 && entry.failed === 0 && !entry.missing;
  return { head: intent.head, startedAt: intent.at, finishedAt: finished === null ? null : new Date(finished).toISOString(), durationMs: Math.max(0, (finished ?? now) - Date.parse(intent.at)), steps,
    groups: [...(counts?.files ? [{ name: 'tests', passed: counts.passed, failed: counts.failed, total: counts.files }] : []),
      ...(e2e.length ? [{ name: 'e2e', passed: e2e.filter(passedCase).length, failed: e2e.filter(entry => !passedCase(entry)).length, total: e2e.length }] : [])],
    slowest: counts?.slowest ?? null, soFar: !verdict && !!counts, output: ended ? null : reports.findLast(row => row.payload.output)?.payload.output ?? null };
}

export interface TrialOutputStep {
  step: string;
  durationMs: number;
  result: 'passed' | 'failed' | 'running';
  host: string | null;
}

export interface TrialOutputFailure {
  test: string;
  assertion: string | null;
  host?: string | null;
}

export interface TrialOutput {
  head: string;
  mergeSha: string | null;
  outcome: 'verdict' | 'timeout' | 'cancelled' | 'host-failure' | 'running';
  build: 'pass' | 'fail' | null;
  host: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number;
  steps: TrialOutputStep[];
  failures: TrialOutputFailure[];
  cpu: string[];
  reason: string | null;
}

const stepHostOf = (step: string, fallback: string | null) =>
  /^(?:checkout|scan|install|build|selection|tests(?:: .+)?)\s+on\s+([^\s(]+)$/.exec(step)?.[1] ?? fallback;

/** GY-4621: the newest merge trial's full diagnostic output for `mainworks trial GY-N`: steps with timings and host, failing tests with full assertions, and `[cpu]` lines. */
export function latestTrialOutput(rows: readonly LedgerRow[], now: number): TrialOutput | null {
  const from = rows.findLastIndex(row => row.kind === mergeLedgerKinds.intent);
  const intent = from >= 0 ? rows[from]!.payload : null;
  const fallbackEnded = from < 0 ? rows.findLast(row => row.kind === mergeTrialKind) : undefined;
  const head = intent?.head ?? fallbackEnded?.payload?.head;
  if (!head) return null;
  const own = (from >= 0 ? rows.slice(from + 1) : rows).filter(row => row.payload?.head === head);
  const reports = own.filter(row => row.kind === mergeTrialStepKind);
  const started = reports
    .filter((row, index) => index === 0 || row.payload.step !== reports[index - 1]!.payload.step || row.payload.at !== reports[index - 1]!.payload.at)
    .map(row => ({ step: String(row.payload.step), at: Date.parse(row.payload.at) }));
  const ended = own.findLast(row => row.kind === mergeTrialKind) ?? fallbackEnded;
  const refused = own.findLast(row => row.kind === mergeLedgerKinds.refused);
  const trial = ended?.payload;
  const finished = ended ? new Date(ended.created_at).getTime() : null;
  const trialHost: string | null = typeof trial?.host === 'string' && trial.host ? trial.host : null;
  const stepFailed = (step: string, last: boolean) => !trial ? false : trial.outcome !== 'verdict' ? last
    : (step === 'build' || step.startsWith('build on ')) ? trial.build === 'fail'
    : (step === 'tests' || step.startsWith('tests on ')) ? (trial.tests?.failed?.length ?? 0) > 0
    : (step === 'tests: e2e' || step.startsWith('tests: e2e on ')) && (trial.e2e ?? []).some((entry: any) => entry.failed > 0 || entry.missing);

  const steps: TrialOutputStep[] = started.length
    ? started.map(({ step, at }, index) => {
        const last = index === started.length - 1;
        return {
          step,
          durationMs: Math.max(0, (last ? finished ?? now : started[index + 1]!.at) - at),
          result: last && !trial ? 'running' : stepFailed(step, last) ? 'failed' : 'passed',
          host: stepHostOf(step, trialHost),
        };
      })
    : trial?.phases && typeof trial.phases === 'object'
      ? Object.entries(trial.phases as Record<string, unknown>)
          .filter(([, ms]) => typeof ms === 'number' && ms > 0)
          .map(([phase, ms]) => ({
            step: phase,
            durationMs: Math.max(0, ms as number),
            result: (trial.outcome !== 'verdict' ? trial.phase === phase : phase === 'build' ? trial.build === 'fail' : phase === 'tests' ? (trial.tests?.failed?.length ?? 0) > 0 : false) ? 'failed' : 'passed',
            host: trialHost,
          }))
      : [];

  const failures: TrialOutputFailure[] = [];
  if (trial?.outcome === 'verdict') {
    for (const file of (trial.tests?.failed ?? []) as string[]) {
      failures.push({ test: file, assertion: trial.tests?.assertions?.[file] ?? null });
    }
    for (const entry of (trial.e2e ?? []) as any[]) {
      if (entry.failed > 0 || entry.missing) {
        failures.push({ test: String(entry.proof), assertion: entry.failingStep ?? (entry.missing ? 'missing' : null), ...(entry.host ? { host: String(entry.host) } : {}) });
      }
    }
  }
  const cpu: string[] = Array.isArray(trial?.cpu) ? trial.cpu.filter((line: unknown): line is string => typeof line === 'string') : [];
  const startedAt: string | null = typeof intent?.at === 'string' ? intent.at : null;
  const durationMs = typeof trial?.durationMs === 'number'
    ? trial.durationMs
    : startedAt ? Math.max(0, (finished ?? now) - Date.parse(startedAt)) : 0;
  const reason: string | null = trial?.outcome && trial.outcome !== 'verdict'
    ? (typeof trial.reason === 'string' && trial.reason ? trial.reason : null)
    : (typeof refused?.payload?.reason === 'string' && refused.payload.reason ? refused.payload.reason : null);

  return {
    head: String(head),
    mergeSha: typeof (trial?.mergeSha ?? intent?.mergeSha) === 'string' ? String(trial?.mergeSha ?? intent?.mergeSha) : null,
    outcome: trial?.outcome ?? 'running',
    build: trial?.outcome === 'verdict' ? trial.build : null,
    host: trialHost ?? steps.find(step => step.host)?.host ?? null,
    startedAt,
    finishedAt: finished === null ? null : new Date(finished).toISOString(),
    durationMs,
    steps,
    failures,
    cpu,
    reason,
  };
}
