// Concern: the control-plane merge executor (GY-1524) — the queue, one merge's steps against the ledger, the leased deploy-key push and the reconcile of intents a crash left open.
import { dirname, join } from 'node:path';
import type { Work } from '../model.js';
import { batchLimit } from '../master/merge-writer-settings.js';
import { evaluate } from '../model-boundary/gates.js';
import { riskOf } from '../model-boundary/risk-class.js';
import { mergeLedgerKinds, trialAssertionBound, type MergeLedgerState, type MergeRefusalCause } from '../model/merge-ledger.js';
import { proofPassesOnBasePrefix } from '../model/rework-ground.js';
import { parseFailedTests } from '../model/base-failure.js';
import { maskSecrets } from '../redaction.js';
import { leadingProof } from '../model/flake-ledger.js';
import type { TrialFlaked } from '../model/merge-ledger.js';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { runTrial, recordedTests, trialAttempts, TrialCleanupError, ansiEscape, type RunTrialInput, type TrialNoVerdict, type TrialNoVerdictOutcome, type TrialPhase, type TrialPhaseDurations, type TrialRun, type TrialStepReport } from './trial.js';
import { trialScreenshotCasesMax, type TrialE2eCase } from './e2e-trial.js';
import type { ItemPreview, PreviewSiteFile } from '../project-previews.js';

import { mergeServeRevertKind, type MergeServeRevert } from './serve-revert-ledger.js';
import { countByRunner, countProofCases, type RunnerCount } from '../proof-runner.js';

export { countProofCases };

// ---- The queue (model/merge-queue.ts) ------------------------------------------------------------
import { gate, keptTrialAheadOfReview, open, trialAheadOfReviewReason } from '../model/merge-queue.js';
import { setting } from '../setting.js';
export { baseFailureHoldMs, isBaseRepair, isGateRepair, isHotfix, mergeQueue, nextToMerge, trialRefusalHeld } from '../model/merge-queue.js';

/** Whether trial results still belong to this implementation and policy. */
export function mergeCandidateObsolete(current: Work | undefined, selected: Work = current!): string | null {
  if (!current) return `${selected.key} is no longer available`;
  const reason = current.stage === 'done' || current.observation?.merged ? 'already delivered'
    : current.reworkRequested ? 'returned for rework'
    : current.lease || current.epoch !== selected.epoch || current.submission?.epoch !== current.epoch ? 'implementation ownership changed'
    : !current.candidate || !current.submission || current.observation?.source !== 'control-plane' ? 'no submitted control-plane candidate'
    // GY-3151: only the head counts; main moving re-merges a passing head onto the new tip (`mergeOne`).
    : current.candidate.sha.toLowerCase() !== selected.candidate?.sha.toLowerCase() ? 'candidate changed'
    : current.policyRevision !== selected.policyRevision ? 'policy changed' : null;
  return reason ? `${current.key}: ${reason}; obsolete merge stays queued` : null;
}

/**
 * GY-3164: opening a flight requires the build gate alone — the trial starts once worker
 * verification is recorded, beside the review — plus the candidate/policy/ownership check.
 */
export function mergeOpeningHold(current: Work | undefined, selected: Work = current!): string | null {
  return mergeCandidateObsolete(current, selected)
    ?? (!gate(current!, 'build') ? `${current!.key}: build gate no longer passes; obsolete merge stays queued` : null);
}

export type MergeHold = string | { reason: string; cause: MergeRefusalCause };
const normalizeHold = (hold: MergeHold): { reason: string; cause: MergeRefusalCause } =>
  typeof hold === 'string' ? { reason: hold, cause: 'stale' } : hold;

/**
 * Landing (the push to main) still requires the current build and review gates (GY-3164): a review
 * gate that has not passed settles the flight with its marker (`trialAheadOfReviewReason`) and
 * cause `ahead-of-review` — the passing trial is kept for the head and reused once the same head
 * is approved — and any other failed gate keeps the merge queued as `stale`.
 */
export function mergeCandidateHoldCause(current: Work | undefined, selected: Work = current!, all: Work[] = current ? [current] : [], now = new Date()): { reason: string; cause: 'ahead-of-review' | 'stale' } | null {
  const opening = mergeOpeningHold(current, selected);
  if (opening) return { reason: opening, cause: 'stale' };
  const gates = evaluate(current!, all, now).gates;
  if (!gate(current!, 'review') || !gates.find(g => g.name === 'review')?.passed) return { reason: trialAheadOfReviewReason(current!.key), cause: 'ahead-of-review' };
  const acceptance = gates.find(g => g.name === 'acceptance');
  return acceptance?.passed ? null : { reason: trialAheadOfReviewReason(current!.key, acceptance?.reasons), cause: 'ahead-of-review' };
}
export function mergeCandidateHold(current: Work | undefined, selected: Work = current!, all: Work[] = current ? [current] : [], now = new Date()): string | null {
  return mergeCandidateHoldCause(current, selected, all, now)?.reason ?? null;
}


// ---- The ledger events the executor records --------------------------------------------------------

/** The per-proof outcome of a trial: how many of the proof's cases ran on the merge commit, and how many failed. */
type ProofCounts = Record<string, { executed: number; failed: number; /** GY-3170: why the repository's own runner counted none of its cases. */ reason?: string }>;
/** The trial's verdict with the files it ran and the counts of every proof the item's criteria name. */
export interface MergeTrialRun extends TrialRun {
  files: string[]; proofs: ProofCounts; /** The trial checkout left behind when its removal failed (trial.ts TrialCleanupError); the verdict stands. */ leftover?: string;
  /**
   * GY-1834: the failing test files that passed on their immediate rerun of the same merge commit,
   * and the failing test names the first run reported that the rerun did not, none of them one of
   * the item's proofs: the verdict's failures are the rerun's.
   */
  flaked?: { files: string[]; tests: string[] };
  /** GY-3849: the first failing assertion line of each file the first run failed, by file, when its output names one. */
  assertions?: Record<string, string>;
  /**
   * GY-1834: the files still failing after the rerun that fail on the base tip (the tip the merge was made on) too,
   * with the test names the base run reported and the cases that failed the rerun: the failure is the base's
   * only when every such case fails on the base too (`failureIsBase`), not merely its file.
   */
  base?: { tip: string; files: string[]; tests: string[]; cases: string[];
    /** GY-2954: the crashed process the base run's output names — the run's database died under it — bounded. */ crash?: string;
    /** GY-2954: the first failing case's assertion text in the base run's TAP, bounded. */ assertion?: string };
  /** GY-2984, GY-3167: a feature or bug item's proofs that every one passed on the base tip too, with that tip: the head's proofs show nothing it changed. */
  notReproduced?: { proofs: string[]; tip: string; files: string[] };
  /** GY-3625: the proofs that already pass on the base tip, so a batch's trial judges each head's reproduction on its own. */
  passingOnBase?: string[];
  /**
   * GY-3267: the browser cases' kept screenshots — `after` from the candidate's run, `before` from
   * the base tip's — posted with the trial record and shown side by side on the item page.
   */
  screenshots?: TrialCaseShot[];
}
/** GY-3267: one browser case's kept screenshots, base64 PNGs as the trial's e2e run captured them. */
export interface TrialCaseShot { case: string; before?: string; after?: string }
/**
 * GY-3267: the browser cases' kept screenshots of a trial, each case's last one: `after` from the
 * candidate run's e2e results, `before` added from the base tip's, bounded as the trial record
 * accepts. A case that kept no screenshot on either side is absent.
 */
export function mergeTrialShots(into: readonly TrialCaseShot[], from: readonly TrialE2eCase[], side: 'before' | 'after'): TrialCaseShot[] {
  const merged = new Map(into.map(shot => [shot.case, { ...shot }]));
  for (const entry of from) {
    if (!entry.screenshot) continue;
    const shot = merged.get(entry.case) ?? { case: entry.case };
    merged.set(entry.case, { ...shot, ...(side === 'before' ? { before: entry.screenshot } : { after: entry.screenshot }) });
  }
  return [...merged.values()].filter(shot => shot.before !== undefined || shot.after !== undefined).slice(0, trialScreenshotCasesMax);
}
/** GY-1834: the flake a trial record carries, bounded as the record's schema bounds it: every name `parseFailedTests` keeps (≤ 500 characters) fits. */
const trialFlaked = ({ flaked, assertions = {} }: Pick<MergeTrialRun, 'assertions'> & { flaked: NonNullable<MergeTrialRun['flaked']> }, at: string): TrialFlaked => {
  const files = flaked.files.slice(0, 100), named = files.filter(file => assertions[file]);
  return { files, tests: flaked.tests.slice(0, 100), ...(named.length ? { assertions: Object.fromEntries(named.map(file => [file, assertions[file]!.slice(0, trialAssertionBound)])) } : {}), at };
};
/** GY-3867, GY-4089: the failing assertion message (with newlines) of each file the trial's verdict still fails, for the flow's failing checks. */
const failedAssertions = ({ tests, assertions = {} }: Pick<MergeTrialRun, 'tests' | 'assertions'>) => {
  const named = recordedTests(tests).failed.filter(file => assertions[file]);
  return named.length ? { assertions: Object.fromEntries(named.map(file => [file, assertions[file]!.slice(0, trialAssertionBound)])) } : {};
};
/** What `POST /api/work/:id/merge-record` takes: one of the five steps, with its ledger payload. */
export type MergeRecordEvent =
  | ({ kind: 'serve-revert' } & MergeServeRevert)
  | { kind: 'intent'; head: string; baseTip: string; mergeSha: string; risk: string; at: string }
  | { kind: 'trial'; head: string; baseTip: string; mergeSha: string; outcome: 'verdict'; build: 'pass' | 'fail'; tests: TrialRun['tests']; files: string[]; proofs: ProofCounts; durationMs: number;
    /** Each phase's time (GY-1832), and the attempts before the verdict that reached none, oldest first. */ phases?: TrialPhaseDurations; attempts: TrialNoVerdict[];
    /** GY-2965: how each bound E2E case ran against the served head; the passing runs become trusted evidence (the trial is the trusted producer). */ e2e?: TrialE2eCase[];
    /** GY-3267: each browser case's kept screenshots (after the candidate, before the base tip), stored by the control plane and shown on the item page. */ screenshots?: TrialCaseShot[];
    /** GY-1834: the trial's flake, kept on the item's merge ledger so the flake ledger reads it after any restart. */ flaked?: TrialFlaked;
    /** GY-3625: the keys of the batch, in queue order, whose one trial this is. */ batch?: string[] }
  /**
   * A trial that reached no verdict on its retry either (GY-1832): its final outcome, the phase and
   * reason, the phases' times and every attempt. It carries no proofs, so the ledger fold keeps no
   * trial for it; the intent it leaves open is refused and the head queued again by the next cycle.
   */
  | { kind: 'trial'; head: string; baseTip: string; mergeSha: string; outcome: TrialNoVerdictOutcome; phase: TrialPhase; reason: string; phases: TrialPhaseDurations; attempts: TrialNoVerdict[]; durationMs: number }
  | { kind: 'pushed'; mergeSha: string; pushedAt: string }
  | { kind: 'reconciled'; mergeSha: string; observedTip: string }
  | { kind: 'refused'; head: string; reason: string; cause: MergeRefusalCause }
  /** GY-2963: the trial's newest step while it runs — where the merge is, before any verdict exists. */
  | { kind: 'trial-step'; head: string; step: string; at: string; /** GY-3599: sent again as each test shard ends, under the step's own start: what the trial printed so far, and its test counts so far. */ output?: string; tests?: TrialStepReport['tests'] };
/**
 * GY-1902: an item preview's record (project-previews.ts), written through the same coordinator
 * route and record port as the ledger's steps; it moves no merge state and is no ledger event, so
 * it stays outside `MergeRecordEvent` and rides the port as `previewRecordEvent` makes it.
 */
export interface PreviewRecordEvent { kind: 'preview'; preview: ItemPreview; site?: PreviewSiteFile[] }
export const previewRecordEvent = (preview: ItemPreview, site?: PreviewSiteFile[]) => ({ kind: 'preview', preview, ...(site ? { site } : {}) } satisfies PreviewRecordEvent) as unknown as MergeRecordEvent;
const previewEvent = (event: MergeRecordEvent): PreviewRecordEvent | null => (event as { kind: string }).kind === 'preview' ? event as unknown as PreviewRecordEvent : null;
/** The ledger kind each recorded step writes; `trial` is the executor's own record beside the ledger, which the fold ignores. */
export const mergeRecordKinds = { ...mergeLedgerKinds, 'serve-revert': mergeServeRevertKind, trial: 'merge.trial', 'trial-step': 'merge.trial-step' } as const;
/**
 * GY-1852: the attempt a record belongs to: an id the loop persists before the attempt's first
 * write, and the write's place in it. A retry of that write replays its exact first input under the
 * same key; any new attempt has a new id, so no key is ever sent again with other input.
 */
export interface MergeAttempt { id: string; write: number }
/**
 * The idempotency key one step keeps across retries. Under an attempt (GY-1852) it is the item, the
 * attempt id, the write's place in it and the step. Without one (a caller that names none) it is the
 * item, the step and the commits it names; an intent, trial or refusal also names the ledger it
 * started from (its event count, GY-1718).
 */
export const mergeRecordKey = (work: Pick<Work, 'id'> & { mergeLedger?: Pick<MergeLedgerState, 'events'> | null; mergeAttempt?: MergeAttempt | null }, event: MergeRecordEvent) => {
  // A preview's record is keyed by the preview and its state: a retry replays it, a later state is a new write.
  const preview = previewEvent(event);
  if (preview) return `preview-record:${work.id}:${preview.preview.id}:${preview.preview.state}`;
  if (event.kind === 'serve-revert') return `merge-record:${work.id}:revert:${event.mergeSha}:${event.serve}:${event.outcome}:${event.reland ?? 'pending'}`;
  if (work.mergeAttempt) return `merge-record:${work.id}:${work.mergeAttempt.id}:${work.mergeAttempt.write}:${event.kind}`;
  if (event.kind === 'pushed' || event.kind === 'reconciled') return `merge-record:${work.id}:${event.kind}:${event.mergeSha}`;
  const attempt = work.mergeLedger?.events ? `#${work.mergeLedger.events}` : '';
  return `merge-record:${work.id}:${event.kind}:${event.head}:${'baseTip' in event ? event.baseTip : 'refused'}${attempt}`;
};
/** Whether a record write failed because the server already holds its key with other input: replaying it can never succeed. */
export const keyReusedRefusal = (error: unknown) => /Idempotency key reused with different input/.test(error instanceof Error ? error.message : String(error));

/** A failed write's HTTP status: the error's own, or the `Mainworks refused PATH (NNN)` its message names; null for a transport failure or a kill. */
export const mergeRecordStatus = (error: unknown) => {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status;
  // GY-3039: the loop's mutation path throws a bare Error carrying only `confirmedRefusal` for a 4xx
  // the control plane judged (cli/master/session.ts), so the numeric status never arrives here. A
  // merge-record refusal is a 409 — the server's answer, adopted at once, never replayed.
  if ((error as { confirmedRefusal?: unknown } | null)?.confirmedRefusal === true) return 409;
  return Number(/\brefused \S+ \((\d{3})\)/.exec(error instanceof Error ? error.message : String(error))?.[1]) || null;
};

/**
 * GY-3150: the failing test names a trial step's output reports: node:test's spec and TAP entries
 * (`parseFailedTests`, file-level entries left out) and Playwright's `✘ … › FILE:L:C › title` and
 * `1) [project] › FILE:L:C › title` lines, as `FILE › title`.
 */
function failingTestNames(log: string): string[] {
  const names = new Set(parseFailedTests(log).filter(name => !/^[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)));
  for (const raw of log.split('\n')) {
    const line = raw.replace(ansiEscape, '').trim();
    const spec = /^(?:[✘×]\s+\d+\s+|\d+\)\s+)(?:\[[^\]]+\]\s+›\s+)?([\w./-]+\.(?:spec|test)\.[cm]?[jt]sx?):\d+:\d+\s+›\s+(.+?)(?:\s+\(retry #\d+\))?(?:\s+\(\d+(?:\.\d+)?m?s\))?(?:\s+─+)?$/.exec(line);
    if (spec && spec[2]!.length <= 500) names.add(`${spec[1]} › ${spec[2]}`);
  }
  return [...names];
}
const reasonBound = 2000;
/**
 * GY-3150: a failed step's refusal carries what its output names — the failing test names not
 * already in the reason, then a credential-masked tail of the step's log — within the ledger's
 * 2,000 characters. The first line stays the reason itself, which `trialFailureTests` reads.
 */
function withStepDetail(reason: string, logTail: string | undefined): string {
  const log = logTail?.trim() ?? '';
  const names = failingTestNames(log).filter(name => !reason.includes(name));
  const head = `${reason}${names.length ? `\nfailing tests: ${boundedList(names, '; ', 600)}` : ''}`.slice(0, reasonBound);
  const room = reasonBound - head.length - '\nlog tail:\n'.length;
  const masked = maskSecrets(log);
  const tail = room > 1 ? (masked.length > room ? `…${masked.slice(-(room - 1)).trim()}` : masked.trim()) : '';
  return tail ? `${head}\nlog tail:\n${tail}` : head;
}
/** The refusal a failed trial records: the conflicting paths, the secret scan's leaks, the failing build step, the failing test files, or a bound E2E case that is missing or failed a step (AC-3), with the step's failing test names and log tail (GY-3150). */
export function trialFailureReason(trial: { conflict?: readonly string[]; run?: Pick<TrialRun, 'build' | 'tests' | 'failingCase' | 'timedOut' | 'e2e'> & Partial<Pick<TrialRun, 'logTail'>> & Pick<MergeTrialRun, 'notReproduced'> | null }): string | null {
  if (trial.conflict?.length) return `trial failed: the merge conflicts in ${trial.conflict.slice(0, 20).join(', ')}`;
  const run = trial.run;
  if (!run) return 'trial failed: the trial reached no verdict';
  // GY-2965: a head whose bound case is absent, or whose case failed a step, is refused naming the proof's case and the path or step.
  const missing = run.e2e?.find(entry => entry.missing);
  if (missing) return `trial failed: ${missing.proof} has no case at e2e/cases/${missing.case}.json`;
  const failedCase = run.e2e?.find(entry => entry.failingStep);
  if (failedCase) return withStepDetail(`trial failed: e2e case ${failedCase.case}: ${failedCase.failingStep}`, run.logTail);
  // GY-3171: the trial's secret scan fails as the test `secret-scan` before any build runs.
  if (run.tests.failed[0] === 'secret-scan') return withStepDetail('trial failed: secret scan (gitleaks) found leaks', run.logTail);
  if (run.build === 'fail') return withStepDetail('trial failed: build step npm run build', run.logTail);
  if (run.tests.failed.length) {
    // GY-2960: a repository check names its failing files; timed-out-only failures say so, else the first case rides after the files.
    const files = run.tests.failed.slice(0, 20).join(', ');
    if (run.timedOut) return withStepDetail(`trial failed: tests ${files} timed out`, run.logTail);
    if (run.failingCase) return withStepDetail(`trial failed: tests ${files}: ${run.failingCase}`, run.logTail);
    return withStepDetail(`trial failed: tests ${files}`, run.logTail);
  }
  // GY-2984, GY-3167: a feature or bug fix whose proofs already pass on the base proves nothing it changed.
  // GY-3423: said plainly, so nobody reads it as a flaky failure: the proof shows nothing the change does.
  if (run.notReproduced) {
    const { proofs, tip, files } = run.notReproduced;
    return `${proofPassesOnBasePrefix}: ${proofs.join(', ')} already ${proofs.length > 1 ? 'pass' : 'passes'} on the base tip ${tip} without this change, so ${proofs.length > 1 ? 'they show' : 'it shows'} nothing the change does. `
      + `Change ${files.length ? files.join(', ') : 'the proof\'s test'} so a case fails on the base tip and passes with the change.`;
  }
  return null;
}
/** The declared executable proofs must satisfy the acceptance rule before main can change. */
export function requiredProofFailure(work: Pick<Work, 'criteria'>, run: Pick<MergeTrialRun, 'proofs'>): string | null {
  for (const criterion of work.criteria.filter(entry => !entry.bootstrap)) for (const proof of criterion.proofs) {
    if (!/^(unit|integration|e2e|check):/.test(proof)) continue;
    const counts = run.proofs[proof];
    if (counts && counts.executed > 0 && counts.failed === 0) continue;
    const seen = counts ? `the trial ran ${counts.executed} and ${counts.failed} failed${counts.reason ? `: ${counts.reason}` : ''}` : 'the trial counted none of its cases';
    return `trial failed: ${criterion.id}: ${proof} needs executed > 0 and failed = 0; ${seen}`;
  }
  return null;
}
/** Up to 20 of `entries` joined by `separator` within `budget` characters: whole entries only, the first cut to the budget when it alone exceeds it. */
function boundedList(entries: readonly string[], separator: string, budget: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const entry of entries.slice(0, 20)) {
    const next = length + (kept.length ? separator.length : 0) + entry.length;
    if (next > budget) break;
    kept.push(entry); length = next;
  }
  return kept.length || !entries.length ? kept.join(separator) : entries[0]!.slice(0, budget);
}
/**
 * How much of the crashed-process line and the assertion text the reason carries: enough to read
 * the cause, small enough that the files and tests keep their share of the 2,000 characters.
 */
const crashDetailBound = 240;
/**
 * The line in a base run's output that names the process whose crash took the run's database down
 * (GY-2954): systemd-coredump's `Process <pid> (postgres) of user 1000 dumped core` as the journal
 * words it, or the database's own PANIC — a journal or log timestamp ahead of it does not ride,
 * nor any line that merely starts `Process 123`. Null when the output names none: the base failed
 * its cases some other way.
 */
export function crashedProcessLine(output: string | null | undefined): string | null {
  for (const raw of (output ?? '').split('\n')) {
    const line = raw.replace(ansiEscape, '').replace(/^\S+\s+\d+\s+\d+:\d+:\d+\s+\S+\s+/, '').replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*/, '').trim();
    const at = line.search(/\bProcess \d+ \([^)]*\) of user \d+ dumped core\b|\bPANIC:/);
    if (at >= 0) return line.slice(at).slice(0, crashDetailBound);
  }
  return null;
}
/**
 * The first failing case's assertion text in a base run's TAP: the `error:` or `message:` field of
 * the first `not ok` entry that is no file-level failure, bounded (GY-2954). Null when the TAP
 * names none.
 */
export function firstFailingAssertion(tap: string): string | null {
  const lines = tap.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const entry = /^not ok \d+ - (.+?)(?:\s+#\s+(?:TODO|SKIP)\b.*)?$/i.exec(lines[index]!.replace(ansiEscape, '').trim());
    if (!entry || /^tests\/[\w./-]+\.test\.ts$/.test(entry[1]!)) continue;
    for (let next = index + 1; next < lines.length && lines[next]!.trim() !== '...'; next++) {
      const raw = lines[next]!.replace(ansiEscape, '');
      const field = /^\s*(?:error|message): (.*?)\s*$/.exec(raw);
      if (!field) continue;
      const inline = field[1]!.replace(/^'(.*)'$/, '$1');
      if (inline && inline !== '|-' && inline !== '|') return inline.replace(/\\'/g, "'").slice(0, crashDetailBound);
      // A block scalar (`error: |-` or `|`): node's TAP reporter writes multi-line assertion messages
      // that way, the text on the lines indented past the field's own — the first non-empty is it.
      const indent = raw.length - raw.trimStart().length;
      for (let block = next + 1; block < lines.length; block++) {
        const line = lines[block]!.replace(ansiEscape, '');
        if (!line.trim()) continue;
        if (line.length - line.trimStart().length <= indent) break;
        return line.trim().slice(0, crashDetailBound);
      }
    }
  }
  return null;
}
/**
 * GY-4089: the first failing case's full assertion message in TAP — preserving newlines from YAML
 * block scalars (`error: |-` / `|`) up to `bound` so Playwright's locator, Expected, Received and
 * spec line survive into trial records, flaky-check items and master status.
 */
function failingAssertionMessage(tap: string, bound = trialAssertionBound): string | null {
  const lines = tap.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const entry = /^not ok \d+ - (.+?)(?:\s+#\s+(?:TODO|SKIP)\b.*)?$/i.exec(lines[index]!.replace(ansiEscape, '').trim());
    if (!entry || /^tests\/[\w./-]+\.test\.ts$/.test(entry[1]!)) continue;
    for (let next = index + 1; next < lines.length && lines[next]!.trim() !== '...'; next++) {
      const raw = lines[next]!.replace(ansiEscape, '');
      const field = /^\s*(?:error|message): (.*?)\s*$/.exec(raw);
      if (!field) continue;
      const inline = field[1]!.replace(/^'(.*)'$/, '$1');
      if (inline && !/^[|>][-+]?$/.test(inline)) return inline.replace(/\\'/g, "'").slice(0, bound);
      const indent = raw.length - raw.trimStart().length;
      const collected: string[] = [];
      for (let block = next + 1; block < lines.length; block++) {
        const line = lines[block]!.replace(ansiEscape, '');
        if (!line.trim()) { collected.push(''); continue; }
        if (line.length - line.trimStart().length <= indent) break;
        collected.push(line.trimEnd());
      }
      const first = collected.findIndex(line => line.trim().length > 0);
      if (first < 0) continue;
      let last = collected.length - 1;
      while (last > first && !collected[last]!.trim()) last--;
      const slice = collected.slice(first, last + 1);
      const baseIndent = Math.min(...slice.filter(line => line.trim()).map(line => line.length - line.trimStart().length));
      const text = slice.map(line => (line ? line.slice(baseIndent) : '')).join('\n');
      return text.slice(0, bound).trimEnd();
    }
  }
  return null;
}
/** GY-3849, GY-4089: the failing assertion message (with newlines) of each of `files` a run's TAP names, by file: each failing entry's file is its `location`. */
export function assertionsByFile(tap: string, files: readonly string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [entry] of tap.matchAll(/^[ \t]*not ok \d+ - [^\n]*\n[ \t]*---\n[\s\S]*?^[ \t]*\.\.\.$/gm)) {
    const location = /^\s*location: ["']?(.+?):\d+:\d+["']?\s*$/m.exec(entry)?.[1];
    const file = location && files.find(path => location === path || location.endsWith(`/${path}`));
    const text = file && failingAssertionMessage(entry);
    if (text) found[file] ??= text;
  }
  return found;
}
/** The reason's segment introducing the base run's own report (GY-2954), which `parseBaseFailureReason` cuts the tests at. */
const baseFailureDetailLead = ' — base run: ';
const crashDetailLead = 'crashed process: ';
const assertionDetailLead = 'first failing case: ';
/**
 * The reason stays within 2,000 characters by bounding its file and test lists, never by cutting
 * the whole string: the base tip and the `too` that `parseBaseFailureReason` reads always survive.
 * The base run's own report rides after the tests, each part labeled for what it is — the crashed
 * process line only when the run's output names a crash, the first failing case's assertion only
 * when the TAP names one (GY-2954) — and the lists make room for them.
 */
export const baseFailureReason = (base: { tip: string; files: readonly string[]; tests: readonly string[]; crash?: string | null; assertion?: string | null }) => {
  const detail = [base.crash ? `${crashDetailLead}${base.crash}` : null, base.assertion ? `${assertionDetailLead}${base.assertion}` : null].filter(Boolean).join('; ');
  const budget = detail ? 550 : 900;
  const files = boundedList(base.files, ', ', budget), tests = boundedList(base.tests, '; ', budget);
  return `base failure: tests ${files} fail on the base tip ${base.tip} too${tests ? `: ${tests}` : ''}${detail ? `${baseFailureDetailLead}${detail}` : ''}`;
};
/** The base tip, failing files and test names a `baseFailureReason` names, with the labeled crash and assertion detail when it rides, or null for any other reason. */
export function parseBaseFailureReason(reason: string): { tip: string; files: string[]; tests: string[]; crash?: string; assertion?: string } | null {
  const match = /^base failure: tests (.+?) fail on the base tip ([0-9a-f]{40}) too(?:: (.*))?$/s.exec(reason);
  if (!match) return null;
  const all = match[3] ?? '', at = all.indexOf(baseFailureDetailLead);
  const tests = at < 0 ? all : all.slice(0, at);
  const detail = at < 0 ? '' : all.slice(at + baseFailureDetailLead.length);
  const atAssertion = detail.indexOf(`; ${assertionDetailLead}`);
  const crash = detail.startsWith(crashDetailLead)
    ? atAssertion < 0 ? detail.slice(crashDetailLead.length) : detail.slice(crashDetailLead.length, atAssertion)
    : undefined;
  const assertion = atAssertion < 0
    ? detail.startsWith(assertionDetailLead) ? detail.slice(assertionDetailLead.length) : undefined
    : detail.slice(atAssertion + `; ${assertionDetailLead}`.length);
  return { tip: match[2]!, files: match[1]!.split(', '), tests: tests ? tests.split('; ') : [], ...(crash ? { crash } : {}), ...(assertion ? { assertion } : {}) };
}
/**
 * GY-1834: whether a trial's failure is the base's: build and merge passed, every failing test file
 * failed again on its rerun and on the base tip, and every case that failed the rerun failed on the
 * base tip too: a file whose rerun fails case A while the base fails only case B of it is the head's.
 * A failing proof file never is: it is always the head's.
 */
export const failureIsBase = (run: Pick<MergeTrialRun, 'build' | 'tests' | 'base'>) =>
  run.build === 'pass' && run.tests.failed.length > 0 && !!run.base && run.tests.failed.every(file => run.base!.files.includes(file))
  && run.base.cases.length > 0 && run.base.cases.every(test => run.base!.tests.includes(test));

/** GY-3545, GY-3693: the open flaky-check item a batch gate check's failure belongs to, matched by faultKey or title. */
export const openFlakyItem = (work: readonly Work[], check: string) =>
  work.find(item => item.stage !== 'done' && (item.faultKey === `flake:${check}` || item.title === `Flaky check on main: ${check}`)) ?? null;

/**
 * GY-3545, GY-3881: a trial's failures that are not the candidate's: the build passed, no E2E case failed,
 * and every failing test file fails on the base tip too, case for case (`failureIsBase`), where a `note`
 * can record it as a known red. An open flaky-check item never excuses a file the base tip passes.
 * Null when any failure is the candidate's.
 */
function knownRed(ports: Pick<MergePorts, 'note'>, run: MergeTrialRun): string[] | null {
  if (run.build !== 'pass' || !run.tests.failed.length || run.tests.failed[0] === 'secret-scan' || run.e2e?.some(entry => entry.missing || entry.failingStep)) return null;
  return ports.note && failureIsBase(run) ? [...run.tests.failed] : null;
}

/**
 * GY-3735: each test file that failed a trial and passed its rerun on the same tree is flaky: the open
 * "Flaky check on main: test:FILE" item gains a note, else the batch gate's item is filed. A filing that
 * fails never touches the trial's verdict. GY-3759: a file the merge adds (`added`) is absent at the base
 * tip, so it is the item's own test and nothing is filed for it.
 */
async function fileFlakes(ports: Pick<MergePorts, 'flaky' | 'note' | 'fileFlaky'>, run: MergeTrialRun, key: string, mergeSha: string, added: readonly string[]) {
  for (const file of run.flaked?.files ?? []) {
    if (added.includes(file)) continue;
    const check = `test:${file}`, text = `${file} failed in ${key}'s merge trial on ${mergeSha.slice(0, 12)} and passed on its rerun of the same tree. Make it deterministic.`;
    const open = await ports.flaky?.(check).catch(() => null);
    await (open ? ports.note?.(open, text, `trial-flaky:${open.key}:${mergeSha}:${file}`) : ports.fileFlaky?.(check, text))?.catch(() => null);
  }
}

/** The refusal of a push the remote rejected while the base tip stood still: not a moved tip, so no re-merge; the head stays queued for a later cycle. */
export const unmovedTipReason = (base: string, baseTip: string) => `push rejected though ${base} still stood at ${baseTip.slice(0, 12)}`;
/** The refusal of an intent a crash left open whose merge commit the base does not hold: the head is queued again (AC-5). */
export const unpushedIntentReason = (mergeSha: string, base: string) => `intent ${mergeSha.slice(0, 12)} was never pushed: ${base} does not hold it, so the head is queued again`;
/** The refusal of an intent on a head the item has since resubmitted (GY-3039): the old head's merge settles nothing, whatever the base holds, and the current head is queued again without being delivered. */
export const supersededIntentReason = (key: string, head: string, candidate: string | null) => `${key}'s intent for ${head.slice(0, 12)} is superseded by submitted head ${candidate ? candidate.slice(0, 12) : 'none'}: the old head is refused and the current head queued again`;

// ---- The push --------------------------------------------------------------------------------------

/** The SSH command the push child runs: the deploy key alone, no agent identities, new hosts accepted on first contact. */
export const deployKeySshCommand = (deployKeyFile: string) => `ssh -i ${deployKeyFile} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
/**
 * The variables the push child inherits, and nothing else (AC-2): what `git` and `ssh` need to find
 * their binaries, the known-hosts file and a locale. An allowlist, not a denylist: a credential
 * under any other name (GIT_ASKPASS, AWS_SECRET_ACCESS_KEY, GH_ENTERPRISE_TOKEN, …) never reaches it.
 */
export const pushInheritedVariables = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR'] as const;
/**
 * GY-3269 (`--push-auth gh`): git's one credential helper when the merge writer pushes with the
 * operator's gh login. `gh auth token` answers git's password prompt at the moment of the push, so
 * the token is never on disk, in an argument, a URL or a variable — it crosses from gh to git
 * alone, inside the push child.
 */
const ghTokenCredentialHelper = `!f() { test "$1" = get && printf 'username=x-access-token\npassword=%s\n' "$(gh auth token)"; }; f`;
/**
 * The push child's environment (AC-2): the allowlisted variables above, git's global and system
 * configuration off, no terminal prompt, and the one credential: the deploy key as GIT_SSH_COMMAND,
 * or, with a token, the askpass helper beside it, or, with the gh login, the credential helper
 * above as git's only configuration.
 */
export function pushEnvironment(credential: string | { deployKeyFile?: string; tokenFile?: string; pushAuth?: 'gh' }, environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept = Object.fromEntries(pushInheritedVariables.flatMap(name => typeof environment[name] === 'string' ? [[name, environment[name]!] as const] : []));
  const { deployKeyFile, tokenFile, pushAuth } = typeof credential === 'string' ? { deployKeyFile: credential, tokenFile: undefined, pushAuth: undefined } : credential;
  const base = { ...kept, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  if (pushAuth) return { ...base,
    // gh reads its login from its config directory: the home by default, or wherever the loop's own
    // environment moved it. These are paths, never credentials.
    ...(environment.GH_CONFIG_DIR ? { GH_CONFIG_DIR: environment.GH_CONFIG_DIR } : {}),
    ...(environment.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME } : {}),
    // Since gh 2.24 the login lives in the system keyring whenever a Secret Service exists, and
    // `gh auth token` reaches it over the session bus: without these two it prints nothing, git
    // sends an empty password, and every fetch and push fails while `gh auth status` in a fuller
    // shell still passes. Socket paths, never credentials.
    ...(environment.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: environment.DBUS_SESSION_BUS_ADDRESS } : {}),
    ...(environment.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: environment.XDG_RUNTIME_DIR } : {}),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: ghTokenCredentialHelper };
  // GY-3220: a token reaches git only through the askpass helper beside it, which reads the file; the token is never in an argument or URL.
  return tokenFile ? { ...base, GIT_ASKPASS: join(dirname(tokenFile), mergeAskpassName), GRAPHYARD_MERGE_TOKEN_FILE: tokenFile } : { ...base, GIT_SSH_COMMAND: deployKeySshCommand(deployKeyFile!) };
}
/** The GIT_ASKPASS helper's file name, written beside the token (`writeMergeToken`). */
export const mergeAskpassName = 'merge-writer-askpass';
/**
 * Where the merge writer fetches and pushes: `origin` (SSH, the deploy key) or, with a token or the
 * operator's gh login, the explicit https URL of the repository. GRAPHYARD_MERGE_WRITER_GIT_URL replaces that URL for tests.
 */
export const mergeWriterRemote = (repository: string, credential: { tokenFile?: string; pushAuth?: string } | undefined, environment: NodeJS.ProcessEnv = process.env) =>
  credential?.tokenFile || credential?.pushAuth ? setting('MERGE_WRITER_GIT_URL', environment) || `https://github.com/${repository}.git` : 'origin';
/** `git push origin --force-with-lease=refs/heads/BASE:<baseTip> <mergeSha>:refs/heads/BASE`: the merge commit lands only on the tip it was tested on. */
export const pushArgs = (base: string, baseTip: string, mergeSha: string, remote = 'origin') => ['push', remote, `--force-with-lease=refs/heads/${base}:${baseTip}`, `${mergeSha}:refs/heads/${base}`];
/**
 * Whether a failed push was rejected because the tip moved under its lease: git words exactly that
 * `! [rejected] … (stale info)`. A remote's own refusal (`! [remote rejected] … (protected branch
 * hook declined)`), a non-fast-forward without a lease or a transport failure is no stale lease,
 * and never enters the re-trial path (AC-3).
 */
export const staleLeaseRejection = (output: string) => /\bstale info\b/i.test(output);

/**
 * GY-2940: a failed push whose message stops at `Command failed: git … push …` gains git's stderr
 * (first 300 chars), so the 'failed before it was recorded' line the loop records and logs names
 * the cause. The error is thrown as it came — same object, its stdout, stderr and status intact —
 * with only the message extended; one that already carries the stderr, or a push with none, is
 * left alone.
 */
export function pushFailureWithStderr(error: unknown): Error {
  const failed = error as { message?: unknown; stderr?: unknown };
  const stderr = typeof failed.stderr === 'string' ? failed.stderr.trim().slice(0, 300) : '';
  if (error instanceof Error && stderr && typeof failed.message === 'string' && !failed.message.includes(stderr)) error.message = `${failed.message}: ${stderr}`;
  return error instanceof Error ? error : new Error(String(error));
}

/** Whether the base branch's first-parent history holds `sha`, exactly and unbounded (AC-5): trial.ts's walk, which the trial merge shares. */
export { firstParentHolds } from './trial.js';

// ---- The trial on the merged tree ------------------------------------------------------------------

/** The unit and integration proofs the item's criteria name: the ones whose cases a test file can carry. */
export const criterionProofs = (work: Pick<Work, 'criteria'>) => [...new Set(work.criteria.flatMap(criterion => criterion.proofs.filter(proof => /^(unit|integration):/.test(proof))))];
/** The e2e: proofs the item's criteria name (GY-2965): each binds e2e/cases/NAME.json, which the trial runs against the served head. */
export const e2eProofsOf = (work: Pick<Work, 'criteria'>) => [...new Set(work.criteria.flatMap(criterion => criterion.proofs.filter(proof => /^e2e:/.test(proof))))];
/** GY-3837: the check: proofs the item's criteria name: each binds a declared preMerge check that the trial runs. */
export const checkProofsOf = (work: Pick<Work, 'criteria'>) => [...new Set(work.criteria.flatMap(criterion => criterion.proofs.filter(proof => /^check:/.test(proof))))];
/** GY-3168: every feature grows the catalog — its head adds or changes a case its criteria name. Bugs, chores and legacy features naming no e2e proof pass. */
export function featureCaseFailure(work: Pick<Work, 'type' | 'criteria'>, addedOrModified: readonly string[]): string | null {
  const proofs = e2eProofsOf(work);
  if (work.type !== 'feature' || !proofs.length || proofs.some(proof => addedOrModified.includes(`e2e/cases/${proof.slice(4)}.json`) || addedOrModified.some(path => path.startsWith(`e2e/cases/${proof.slice(4)}.d/`) && path.endsWith('.json')))) return null;
  return `trial failed: ${proofs.join(', ')}: a feature's head must add or change one of their cases under e2e/cases/`;
}

/**
 * Every test file in the merge commit whose source names one of `proofs`, read from the object store
 * (`git grep` at the commit), so the trial runs the criterion→test bindings whatever the affected
 * selection says. No match is no file, never an error.
 */
export async function proofTestFiles(run: ChildRun, root: string, mergeSha: string, proofs: readonly string[], options?: { timeoutMs?: number }): Promise<string[]> {
  if (!proofs.length) return [];
  let out: string;
  try { out = String(await run('git', ['-C', root, 'grep', '-l', '-F', ...proofs.flatMap(proof => ['-e', proof]), mergeSha, '--', 'tests/*.test.ts'], options?.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs })); }
  catch (error) {
    // Exit 1 is no match; anything else is a read the trial cannot do without.
    if ((error as { status?: number | null }).status === 1) return [];
    throw error;
  }
  return [...new Set(out.split('\n').map(line => line.trim()).filter(Boolean).map(line => line.slice(line.indexOf(':') + 1)).filter(path => /^tests\/[\w./-]+\.test\.ts$/.test(path)))].sort();
}

export interface MergeTrialInput extends RunTrialInput {
  /** The item's `unit:`/`integration:` proof ids, counted per proof from the TAP stream, else the repository's runner (GY-3170). */
  proofs: readonly string[];
  /** GY-2965: the item's `e2e:` proofs, each bound to e2e/cases/NAME.json on the head, which the trial serves and runs. */
  e2eProofs?: readonly string[];
  /** GY-3837: the item's `check:` proofs, each naming a declared preMerge check that the trial runs. */
  checkProofs?: readonly string[];
  /** The test files those proofs' cases live in (`proofTestFiles`), run beside the affected selection. */
  proofFiles: readonly string[];
  /** GY-1834: false skips the rerun of failing files and their run on the base tip; on by default. */
  attribute?: boolean;
  /** GY-2984, GY-3167: the item is a feature or bug: a passing trial runs its proofs on the base tip, and at least one must fail there. */
  reproduce?: boolean;
  /**
   * How to discover more of them, run in each attempt's selection phase until one answers (GY-1832),
   * so a read that fails or times out is that attempt's no-verdict, timed and retried like any host failure.
   */
  discoverProofFiles?: (options: { timeoutMs?: number }) => Promise<readonly string[]>;
}
const listed = (out: string) => out.split('\n').map(line => line.trim()).filter(line => /^tests\/[\w./-]+\.test\.ts$/.test(line));
const childOutput = (error: unknown) => { const failed = error as { stdout?: unknown; stderr?: unknown }; return `${typeof failed.stdout === 'string' ? failed.stdout : ''}${typeof failed.stderr === 'string' ? failed.stderr : ''}`; };

/**
 * The trial (trial.ts `runTrial`) on the merge commit, with the test selection
 * widened to the files carrying the item's proofs and the run reported as TAP, so the verdict counts
 * each proof's executed and failed cases (AC-2): the declared selection gains the proof files it lacks, and every
 * shard's test run, here or on a compute host, gets the TAP reporter on stdout (`reporter`); the proofs are counted over all the shards.
 */
export async function runMergeTrial(input: MergeTrialInput): Promise<MergeTrialRun> {
  const inner = input.run ?? defaultChildRun;
  let tap = '', files: string[] = [];
  // The trial's shards run beside each other (GY-1832), so their TAP streams are joined: each proof's
  // cases are counted over every shard, as one runner process would count them. A retried trial runs
  // in a fresh checkout, and only the attempt that answered is counted: each attempt starts its TAP
  // and files afresh, even one that stops before its tests run, and a runner child of an earlier attempt adds nothing.
  let epoch = 0, discovered: readonly string[] | null = input.discoverProofFiles ? null : input.proofFiles;
  // GY-3170: a proof the TAP counted nothing for is counted by the repository's own runner, in the same checkout, once per attempt.
  let byRunner: Record<string, RunnerCount> = {};
  const countProofs: RunTrialInput['countProofs'] = async checkout => {
    const uncounted = input.proofs.filter(proof => countProofCases(tap, proof).executed === 0);
    if (uncounted.length) byRunner = await countByRunner({ ...checkout, proofs: uncounted });
  };
  // A discovery that fails is a host failure of the selection (its `cause` set), never a failing selection: the attempt ends with no verdict and is retried.
  const proofFiles = async (options: { timeoutMs?: number } | undefined) => {
    if (discovered || !input.discoverProofFiles) return discovered ?? input.proofFiles;
    try { const found = await input.discoverProofFiles({ timeoutMs: options?.timeoutMs }); return discovered = [...new Set([...input.proofFiles, ...found])]; }
    catch (error) {
      const failed = error as { message?: string; timedOut?: boolean; stdout?: unknown; stderr?: unknown };
      throw Object.assign(new Error(`could not discover the proof test files: ${String(failed.message ?? error)}`), { status: null, signal: null, timedOut: failed.timedOut, stdout: failed.stdout, stderr: failed.stderr, cause: `could not discover the proof test files: ${String(failed.message ?? error).slice(0, 300)}` });
    }
  };
  const capture = async (invoke: () => ReturnType<ChildRun>) => {
    const own = epoch;
    try { const out = String(await invoke()); if (own === epoch) tap += `${out}\n`; return out; }
    catch (error) { if (own === epoch) tap += `${childOutput(error)}\n`; throw error; }
  };
  // GY-3577: every test shard, on this machine or a compute host, reports TAP on stdout, which `runTrial` still reads its failing files from.
  const reporter = { args: ['--test-reporter=tap', '--test-reporter-destination=stdout'], output: (out: string) => { tap += `${out}\n`; } };
  const run: ChildRun = async (command, args, options) => {
    // GY-2960: a repository check's npm test/typecheck output is the TAP the base-failure attribution reads for cases.
    if (command === 'npm' && (args[0] === 'test' || (args[0] === 'run' && (args[1] === 'test' || args[1] === 'typecheck')))) {
      return capture(() => inner(command, args, options));
    }
    return inner(command, args, options);
  };
  const selectFiles = async (selected: string[], timeoutMs: number) => {
    files = [...new Set([...selected, ...await proofFiles({ timeoutMs })])];
    return files;
  };
  const counted = (): ProofCounts => Object.fromEntries(input.proofs.map(proof => {
    const runner = byRunner[proof], { executed, failed } = runner ?? countProofCases(tap, proof);
    return [proof, { executed, failed, ...(runner?.reason ? { reason: runner.reason } : {}) }];
  }));
  let verdict: TrialRun, leftover: string | undefined;
  const onAttempt = (index: number) => { epoch++; tap = ''; byRunner = {}; files = []; input.onAttempt?.(index); };
  try { verdict = await runTrial({ ...input, run, reporter, selectFiles, onAttempt, countProofs }); }
  catch (error) {
    // A checkout that would not go is reported beside the verdict it reached, not in place of it.
    if (error instanceof TrialCleanupError && error.verdict) { verdict = error.verdict; leftover = error.message; }
    else throw error;
  }
  // The bound E2E cases' counts ride the same proofs map the acceptance gate reads (GY-2965).
  const e2eCounts = Object.fromEntries((verdict.e2e ?? []).map(entry => [entry.proof, { executed: entry.executed, failed: entry.failed }]));
  // GY-3837: declared preMerge check proofs ride the same proofs map.
  const checkCounts = Object.fromEntries((input.checkProofs ?? []).map(proof => {
    const name = proof.slice('check:'.length), status = verdict.checks?.[name];
    return [proof, status === 'pass' ? { executed: 1, failed: 0 } : status === 'fail' ? { executed: 1, failed: 1 } : { executed: 0, failed: 0, reason: `the trial did not run preMerge check ${name}` }];
  }));
  // GY-3267: the candidate run's kept screenshots are the after side; the base run adds the before.
  const shots = mergeTrialShots([], verdict.e2e ?? [], 'after');
  const assertions = verdict.tests.failed.length ? assertionsByFile(tap, verdict.tests.failed) : {};
  const first: MergeTrialRun = { ...verdict, files, proofs: { ...counted(), ...e2eCounts, ...checkCounts }, ...(Object.keys(assertions).length ? { assertions } : {}), ...(leftover ? { leftover } : {}), ...(shots.length ? { screenshots: shots } : {}) };
  // A rerun's attempts start their TAP afresh like the trial's, so each run reads only its own answering attempt.
  const rerunAttempt = () => { epoch++; tap = ''; byRunner = {}; };
  // A rerun of failing test files (or a run on the base tip) re-runs no E2E case: the head's bound cases were judged by the first attempt, whose counts stand.
  const rerunInput = { ...input, e2eProofs: [] as const };
  // Only the run on the base tip reads counts: attribution reads failing files, so it spends no runner's time.
  const retest = async (sha: string, failing: string[], e2eProofs: readonly string[] = [], counting?: 'count', e2eFrom?: string, candidateProofFiles?: readonly string[]) => {
    try { const rerun = await runTrial({ ...rerunInput, rerun: true, ...(counting ? { boundOnly: input.proofs.length ? 'tests' as const : true } : {}), files: failing, selectFiles, e2eProofs, ...(e2eFrom ? { e2eFrom, candidateProofFiles } : {}), mergeSha: sha, changedFiles: failing, run, reporter, onAttempt: rerunAttempt, ...(counting ? { countProofs } : {}) }); return { run: rerun, tap, proofs: counted() }; }
    catch (error) { return error instanceof TrialCleanupError && error.verdict ? { run: error.verdict, tap, proofs: counted() } : null; }
  };
  const ownProofFiles = discovered ?? input.proofFiles;
  // The proof files the selection discovered are held like those the input named.
  const attributed = input.attribute === false ? first : await attributeFailures(first, tap, { ...rerunInput, selectFiles, proofFiles: ownProofFiles }, inner, retest);
  if (!input.reproduce || !(input.proofs.length || input.e2eProofs?.length || input.checkProofs?.length) || attributed.build !== 'pass' || attributed.tests.failed.length || trialFailureReason({ run: attributed })) return attributed;
  // GY-3423: the refusal names the proof's files; a repository check selects no files, so they are discovered here.
  const named = ownProofFiles.length ? ownProofFiles : await proofFiles(undefined).catch(() => ownProofFiles);
  return reproduceOnBase(attributed, input, ownProofFiles, named, inner, retest);
}

/**
 * GY-2984, GY-3167: a feature or bug item's passing trial runs its proofs' files, as the candidate wrote them (GY-3982), on the base tip (`input.baseTip`, else
 * the merge commit's first parent), its E2E proofs' bound cases served from that tip. When every proof
 * ran there and none of its cases failed, the head is `notReproduced`. A proof file or case new on the
 * head, a proof with no case on the base or a base run that reached no verdict counts as failing there: nothing is refused.
 */
async function reproduceOnBase(run: MergeTrialRun, input: MergeTrialInput, proofFiles: readonly string[], named: readonly string[], git: ChildRun,
  retest: (sha: string, files: string[], e2eProofs: readonly string[], counting: 'count', e2eFrom: string, candidateProofFiles: readonly string[]) => Promise<{ run: TrialRun; proofs: ProofCounts } | null>): Promise<MergeTrialRun> {
  const e2eProofs = input.e2eProofs ?? [];
  let tip: string, files: string[], baseCases: string[];
  try {
    tip = input.baseTip ?? String(await git('git', ['-C', input.root, 'rev-parse', `${input.mergeSha}^1`])).trim().toLowerCase();
    files = proofFiles.length ? listed(String(await git('git', ['-C', input.root, 'ls-tree', '--name-only', tip, '--', ...proofFiles]))) : [];
    baseCases = e2eProofs.length ? String(await git('git', ['-C', input.root, 'ls-tree', '--name-only', tip, '--', ...e2eProofs.map(proof => `e2e/cases/${proof.slice(4)}.json`)])).split('\n').map(line => line.trim()) : [];
  } catch { return run; }
  if (proofFiles.length && !files.length) return run;
  // GY-3267: the head's cases run on the tip (a case new on the head too, for its before screenshot); one new on the head still counts as failing there.
  const onBase = await retest(tip, files, e2eProofs, 'count', input.mergeSha, files.length ? files : named).catch(() => null);
  if (!onBase || onBase.run.build !== 'pass') return run;
  const passes = ({ executed, failed }: { executed: number; failed: number }) => executed > 0 && failed === 0;
  const checkProofs = input.checkProofs ?? [];
  const proofs = [...input.proofs, ...e2eProofs, ...checkProofs];
  const passingOnBase = proofs.filter(proof => proof.startsWith('e2e:')
    ? (() => { const ran = onBase.run.e2e?.find(entry => entry.proof === proof); return baseCases.includes(`e2e/cases/${proof.slice(4)}.json`) && !!ran && passes(ran); })()
    : proof.startsWith('check:')
      ? onBase.run.checks?.[proof.slice('check:'.length)] === 'pass'
      : passes(onBase.proofs[proof]!));
  const passing = passingOnBase.length === proofs.length;
  // GY-3267: the base run's kept screenshots are the before side of whatever the trial already kept.
  const shots = mergeTrialShots(run.screenshots ?? [], onBase.run.e2e ?? [], 'before');
  const withBefore = shots.length ? { ...run, screenshots: shots } : run;
  const caseFiles = [...(files.length ? files : named), ...e2eProofs.map(proof => `e2e/cases/${proof.slice(4)}.json`)];
  return passing ? { ...withBefore, notReproduced: { proofs, tip, files: caseFiles } } : { ...withBefore, passingOnBase };
}

/**
 * GY-2960: base-tip check results reused for every head that fails the same tip (and files) during
 * this process — the repository-check path has no per-file selection, so the same tip's run answers
 * every head that hits it. Only a usable verdict is stored; a null or build-failure miss is retried
 * on the next candidate so a transient checkout/install/runner failure cannot pin a false head blame.
 * Entries keep the derived failing files, cases, crash and assertion — not the child's captured TAP —
 * and only the live tip's keys stay, capped so historical tips cannot grow the coordinator's memory.
 */
type BaseTipCheckEntry = { failed: string[]; cases: string[]; crash?: string; assertion?: string };
export const baseTipCheckCacheLimit = 8;
const baseTipCheckCache = new Map<string, BaseTipCheckEntry>();
/** Clears the base-tip check cache (tests that mock the same tip with different outcomes). */
export const clearBaseTipCheckCache = () => baseTipCheckCache.clear();
/** Remember a usable base-tip check: drop every other tip's entries, refresh LRU order, evict past the bound. */
function rememberBaseTipCheck(tip: string, key: string, entry: BaseTipCheckEntry) {
  for (const existing of [...baseTipCheckCache.keys()]) if (!existing.startsWith(`${tip}:`)) baseTipCheckCache.delete(existing);
  baseTipCheckCache.delete(key);
  baseTipCheckCache.set(key, entry);
  while (baseTipCheckCache.size > baseTipCheckCacheLimit) baseTipCheckCache.delete(baseTipCheckCache.keys().next().value!);
}
/** GY-3735: a test file a trial reruns on its own: TypeScript or JavaScript under tests/. */
const testFile = /^tests\/[\w./-]+\.test\.[cm]?[jt]s$/;

/**
 * GY-1834: who a trial's failing test files are charged to. A proof file in which one of the item's
 * proof cases failed is never set aside: it stays failing, and so does every proof file of a run
 * that named no failing case. Every failing file is run once more on the same merge commit; a file
 * that passes there is a flake, the verdict is the rerun's, and the cases that failed only once,
 * none of them the item's proofs, are the flake the trial record carries to the flake ledger. Unless
 * a file is held or the rerun failed a proof case, files that fail again are run on the base tip (`input.baseTip`, else the merge commit's first parent);
 * those that fail there too, with every case the rerun failed failing there too, are the base's (`failureIsBase`). Nothing is skipped: a file that fails
 * on the head and passes on the base stays the head's failure, and a rerun or base run that could
 * not reach a verdict attributes nothing.
 *
 * GY-2960: whole-repository checks re-run the entire check (no per-file selection). A rerun may fail
 * files the first run never named; those stay on the verdict so an empty intersection cannot clear a
 * still-failing head (trialFailureReason ignores runnerExit). When that replacement is adopted, the
 * refusal's case, timeout and log come from the rerun — not a flaked first-run failure.
 */
export async function attributeFailures(first: MergeTrialRun, firstTap: string, input: MergeTrialInput, git: ChildRun,
  retest: (sha: string, files: string[]) => Promise<{ run: TrialRun; tap: string } | null>): Promise<MergeTrialRun> {
  const failed = first.tests.failed.filter(file => testFile.test(file));
  if (first.build !== 'pass' || !failed.length || failed.length !== first.tests.failed.length) return first;
  const own = (test: string) => { const proof = leadingProof(test); return !!proof && input.proofs.includes(proof); };
  // A runner's file-level line (`not ok N - tests/x.test.ts`) names the file, not a case: only cases are named.
  // GY-2960: a repository check may leave its cases only on the verdict's logTail when TAP was not injected.
  const casesOf = (tap: string, fallback = '') => parseFailedTests(tap || fallback).filter(name => !testFile.test(name));
  const named = casesOf(firstTap, first.logTail);
  // A proof file is held only for a failing proof case of the item in it (or when the run named no case at all):
  // an unrelated case failing beside the proofs, in that file or another proof file, is attributed like any other file's.
  // A failing proof case whose file the TAP does not name holds every failing proof file.
  const fileOf = caseFiles(firstTap, failed), ownFiles = named.filter(own).map(test => fileOf.get(test));
  const held = !named.length || ownFiles.includes(undefined) ? failed.filter(file => input.proofFiles.includes(file))
    : failed.filter(file => ownFiles.includes(file));
  // Every file held, or every case named one of the item's proofs: the failure is the head's as it stands. The rerun is
  // still owed when a case that is none of the item's proofs failed beside them, so its flake is filed while the head stays held.
  if ((held.length === failed.length || named.some(own)) && !named.some(test => !own(test))) return first;
  // Every failing file reruns, held ones too, so the rerun names each case that failed only once.
  const rerun = await retest(input.mergeSha, failed).catch(() => null);
  if (!rerun || rerun.run.build !== 'pass') return first;
  const again = new Set(casesOf(rerun.tap, rerun.run.logTail));
  // A file whose rerun fails one of the item's proofs is the head's too: it is never the base's.
  const ownAgain = [...again].some(own);
  // Original files that still fail, plus any new failure the whole-check rerun observed (selection
  // reruns cannot introduce files outside `failed`; repository checks can).
  const still = [
    ...failed.filter(file => !held.includes(file) && rerun.run.tests.failed.includes(file)),
    ...rerun.run.tests.failed.filter(file => !failed.includes(file) && !held.includes(file)),
  ];
  const flakedFiles = failed.filter(file => !held.includes(file) && !still.includes(file));
  const flakedTests = named.filter(test => !again.has(test) && !own(test));
  let result: MergeTrialRun = { ...first, tests: { ...first.tests, failed: [...held, ...still], passed: first.tests.passed + flakedFiles.length } };
  // Adopting the rerun's replacement failures (or its remaining ones after flakes): its case, timeout
  // and log name what still stands. Held proof failures keep the first run's diagnostics.
  if (!held.length && still.length && (still.some(file => !failed.includes(file)) || flakedFiles.length)) {
    const caseName = rerun.run.failingCase ?? [...again][0];
    const { failingCase: _case, timedOut: _timed, ...rest } = result;
    result = {
      ...rest,
      logTail: rerun.run.logTail,
      ...(caseName ? { failingCase: caseName } : {}),
      ...(rerun.run.timedOut ? { timedOut: true } : {}),
    };
  }
  if (flakedFiles.length || flakedTests.length) {
    result.flaked = { files: flakedFiles, tests: flakedTests };
    if (!still.length && !held.length) result = { ...result, runnerExit: rerun.run.runnerExit ?? 0 };
  }
  if (!still.length || held.length || ownAgain) return result;
  let tip: string;
  try { tip = input.baseTip ?? String(await git('git', ['-C', input.root, 'rev-parse', `${input.mergeSha}^1`])).trim().toLowerCase(); }
  catch { return result; }
  if (!/^[0-9a-f]{40}$/.test(tip)) return result;
  // GY-2960: the same base tip's check is reused for every head that fails it during this process.
  const cacheKey = `${tip}:${still.slice().sort().join(',')}`;
  let onBase = baseTipCheckCache.get(cacheKey);
  if (onBase === undefined) {
    const attempted = await retest(tip, still).catch(() => null);
    // A miss or non-verdict is not cached: the next candidate retries after the host recovers.
    if (!attempted || attempted.run.build !== 'pass') return result;
    const crash = crashedProcessLine(attempted.run.logTail) ?? crashedProcessLine(attempted.tap);
    const assertion = firstFailingAssertion(attempted.tap);
    onBase = {
      failed: attempted.run.tests.failed,
      cases: casesOf(attempted.tap, attempted.run.logTail),
      ...(crash ? { crash } : {}),
      ...(assertion ? { assertion } : {}),
    };
    rememberBaseTipCheck(tip, cacheKey, onBase);
  }
  const files = still.filter(file => onBase.failed.includes(file));
  // Attributed by case, not by file: every case the rerun failed must fail on the base tip too, and a rerun that named no case attributes nothing.
  const cases = [...again], onBaseTests = onBase.cases.filter(test => !own(test));
  if (!files.length || !cases.length || !cases.every(test => onBaseTests.includes(test))) return result;
  // GY-2954: the refusal carries the base run's own report, so the next operator reads the reason instead of the journal.
  return { ...result, base: { tip, files, tests: onBaseTests, cases, ...(onBase.crash ? { crash: onBase.crash } : {}), ...(onBase.assertion ? { assertion: onBase.assertion } : {}) } };
}

/**
 * The test file each failing case of `tap` ran in, of `files`: the case follows its file's
 * `# Subtest:` opener, at any indent, until the next file's. A case named in two files maps to neither.
 */
function caseFiles(tap: string, files: readonly string[]): Map<string, string | undefined> {
  const map = new Map<string, string | undefined>();
  let file: string | undefined;
  for (const line of tap.split('\n')) {
    const opener = /^\s*# Subtest: (.+?)\s*$/.exec(line)?.[1];
    if (opener !== undefined) { const match = files.find(path => opener === path || opener.endsWith(`/${path}`)); if (match) file = match; continue; }
    const name = /^\s*not ok \d+ - (.+?)(\s+#\s+(?:TODO|SKIP)\b.*)?$/i.exec(line);
    if (!name || name[2] || !file) continue;
    const test = name[1].trim();
    map.set(test, map.has(test) && map.get(test) !== file ? undefined : file);
  }
  return map;
}

// ---- One merge, step by step against the ledger ------------------------------------------------------

/** The trial merge of one head onto one tip: the commit to land (the head itself when it fast-forwards the tip, else its merge commit), the files it changes against the tip and which of them it adds or modifies, or the conflicting paths. */
type MergeOutcomeOfTrial = { mergeSha: string; files: string[]; addedOrModified?: string[]; /** GY-3759: the files absent at the tip that the merge adds. */ added?: string[] } | { conflict: string[] };
/** Everything `mergeOne` and `reconcileIntents` touch outside the process: git in the coordinator checkout, the deploy-key push, and the coordinator's ledger. */
export interface MergePorts {
  baseBranch: string;
  /** An adopted run finishes on its original intent before the normal moved-tip landing. */
  adoptedTrial?(key: string): boolean;
  now(): number;
  /** Fetches the base branch into the checkout (the head is already in its object store, GY-1523); answers the base tip. */
  fetch(): Promise<string>;
  /** The trial merge of `head` onto `baseTip` in the object store (trial.ts `trialMerge`): a commit, or the conflict; `item` names the merge commit's subject. */
  merge(head: string, baseTip: string, item?: { key: string; title?: string | null }): Promise<MergeOutcomeOfTrial>;
  /**
   * The build and tests on `mergeSha` (`runMergeTrial`), `files` being what the merge changes against `baseTip`, with the item's proofs counted; a feature or bug item's proofs also run on `baseTip` (GY-2984, GY-3167).
   * `share` is how many trials run at once (`mergeHeads`): each takes that share of the host's cores.
   * Aborting `signal` stops the trial's children (GY-3099). `timeoutMs` bounds the whole trial; absent, the merge-trial deadline (`trialTimeoutMinutes`).
   */
  trial(mergeSha: string, files: readonly string[], item: Pick<Work, 'key' | 'criteria'> & { type?: Work['type']; /** GY-3296: case id → URL of the named app environment the batch gate provisioned for it. */ environments?: Record<string, string> }, baseTip?: string, onStep?: (step: string, report?: TrialStepReport) => void, onTiming?: (step: string, durationMs: number) => void, heads?: { key: string; head: string }[], share?: number, signal?: AbortSignal, timeoutMs?: number): Promise<MergeTrialRun>;
  /** The leased push of `mergeSha` onto `baseTip`; `rejected` when the remote reported a stale lease (`staleLeaseRejection`), any other failure thrown. */
  push(mergeSha: string, baseTip: string): Promise<'pushed' | 'rejected'>;
  /** Whether the base branch's first-parent history holds `sha`, as last fetched. */
  holds(sha: string): Promise<boolean>;
  /** Fresh authoritative candidate/policy/rework/ownership check at landing: the build and review gates as the control plane serves them now. */
  hold?(item: Work): Promise<MergeHold | null>;
  /**
   * GY-3164: the same fresh check at opening, with the build gate alone — the trial starts beside
   * review. Absent, the landing `hold` is asked at opening too (the stricter, older rule).
   */
  holdOpening?(item: Work): Promise<string | null>;
  /** Records one step on the coordinator (`POST /api/work/:id/merge-record`), idempotent under `mergeRecordKey`, under the attempt `item` names (GY-1852). */
  record(item: Pick<Work, 'id' | 'key'> & { mergeAttempt?: MergeAttempt | null }, event: MergeRecordEvent): Promise<unknown>;
  /** GY-2963: where the flight's trial is while it runs, recorded on the in-flight entry and the item's ledger; absent, the trial is not reported step by step. */
  onStep?: (step: string, report?: TrialStepReport) => void;
  /** GY-3545: the open "Flaky check on main" item for `check` (`test:FILE`), or null; absent, no failure is excused as flaky. */
  flaky?(check: string): Promise<Pick<Work, 'id' | 'key'> | null>;
  /** GY-4170: acquires the host's trial slot before observing main's tip and starting a fresh trial, so a trial always starts on main's tip observed at trial start. */
  withTrialSlot?<T>(key: string, run: () => Promise<T>, onStep?: (step: string) => void, heads?: { key: string; head: string }[], signal?: AbortSignal): Promise<T>;
  /** GY-3735: files the batch gate's "Flaky check on main: CHECK" item, or notes the one the fault key already has; absent, a trial's flake is only recorded on its trial. */
  fileFlaky?(check: string, text: string): Promise<unknown>;
  /** GY-3545: records `text` as a note on `item` under `idempotencyKey`; absent, nothing is noted and a base-tip failure holds the head as before (GY-1834). */
  note?(item: Pick<Work, 'id' | 'key'>, text: string, idempotencyKey: string): Promise<unknown>;
}
export type MergeOutcome =
  /** `untrialled`: landed on a tip that moved after its passing trial, with no second trial. */
  | { outcome: 'merged'; mergeSha: string; baseTip: string; observedTip: string; pushes: number; untrialled?: true }
  | { outcome: 'refused'; reason: string; cause: MergeRefusalCause; trial: MergeTrialRun | null; conflict: string[] }
  | { outcome: 'requeued'; reason: string; cause: MergeRefusalCause; pushes: number }
  | { outcome: 'reconciled'; mergeSha: string; observedTip: string };

/**
 * One merge (AC-2): intent → trial → push → pushed → fetch → reconciled, each step recorded on
 * the ledger and so idempotent against it. The item's ledger state is read first: a head already
 * pushed, or an open intent whose merge commit the base holds, is only fetched and reconciled,
 * never pushed again. Otherwise the head is trial-merged onto the fetched tip, the intent is
 * recorded before anything runs, the trial runs on the exact merge commit with the proof files
 * included (the affected selection plus the proofs, GY-3120) and its bound E2E cases run against
 * the head it serves (GY-3032: the one serve of the merge), and the merge commit is pushed with a
 * lease on the tip it was tested on.
 *
 * GY-3120: a head whose trial passed lands without another trial. A push rejected because the tip
 * moved re-merges the same reviewed head onto the new tip (`trialMerge`: a `Merge GY-N` commit or a
 * fast-forward, the head unchanged), records that intent and pushes it; a conflict there is refused
 * and returned for rework. Main is verified afterwards by the batch gate (GY-3119). A push rejected
 * while the tip stood still was rejected for another cause and is refused `unmovedTipReason`, queued
 * for a later cycle. A failed trial or a conflict is refused naming what failed, and the rework that
 * refusal grounds is the loop's to request.
 *
 * GY-3164 / GY-4170: the trial runs beside review — the opening hold checks the build gate alone,
 * and a head whose trial passed while its review gate had not settles with `trialAheadOfReviewReason`:
 * the passing trial is kept on the ledger for exactly that head, the flight ends without pushing, and
 * the head leaves the queue until the review gate passes. A later flight of the same head (the
 * queue owes its landing exactly then) reuses the kept result — even if main has since moved without
 * a conflict, the head is re-merged onto the moved tip, recorded, and pushed with no second trial.
 * A new head never carries the marker, so its flight trials afresh.
 */
export async function mergeOne(ports: MergePorts, item: Work): Promise<MergeOutcome> {
  const candidate = item.candidate;
  if (!candidate || !item.submission) throw new Error(`${item.key} has no submitted candidate to merge`);
  const head = candidate.sha.toLowerCase(), state = item.mergeLedger;
  // GY-3164: this head already passed its trial ahead of review; this flight lands it on that kept result.
  const kept = keptTrialAheadOfReview(candidate, state);
  const at = () => new Date(ports.now()).toISOString();
  const settle = async (mergeSha: string): Promise<MergeOutcome> => {
    const observedTip = await ports.fetch();
    await ports.record(item, { kind: 'reconciled', mergeSha, observedTip });
    return { outcome: 'reconciled', mergeSha, observedTip };
  };
  // Idempotency against the ledger: what an earlier process recorded is finished, not repeated.
  if (state && state.head === head && state.mergeSha && (state.state === 'pushed' || state.state === 'intent')) {
    await ports.fetch();
    if (await ports.holds(state.mergeSha)) {
      if (state.state === 'intent') await ports.record(item, { kind: 'pushed', mergeSha: state.mergeSha, pushedAt: at() });
      return settle(state.mergeSha);
    }
    if (state.state === 'pushed') throw new Error(`${item.key}: ${state.mergeSha.slice(0, 12)} is recorded pushed but ${ports.baseBranch} does not hold it`);
  }
  // Already-pushed reconciliation above retains its original intent and proof bindings.
  const held = async () => ports.hold ? ports.hold(item) : null;
  // GY-3164: opening requires the build gate alone, so the trial runs beside review; a reads set without its own opening check keeps the landing one (the older, stricter rule).
  const openingHold = async () => ports.holdOpening ? ports.holdOpening(item) : held();
  const conflicted = async (conflict: string[]): Promise<MergeOutcome> => {
    const reason = trialFailureReason({ conflict })!;
    await ports.record(item, { kind: 'refused', head, reason, cause: 'conflict' });
    return { outcome: 'refused', reason, cause: 'conflict', trial: null, conflict };
  };
  const adopted = ports.adoptedTrial?.(item.key) && state?.state === 'intent' && state.head === head ? state : null;
  // GY-4170: acquire the trial slot before fetching main so a fresh trial always starts on main's tip observed at trial start.
  const runInSlot = <T>(fn: () => Promise<T>) => !adopted && !kept && ports.withTrialSlot
    ? ports.withTrialSlot(item.key, fn, ports.onStep, [{ key: item.key, head }]) : fn();
  const prepared = await runInSlot(async () => {
    const baseTip = adopted?.baseTip ?? await ports.fetch();
    const opening = await openingHold();
    if (opening) {
      const hold = normalizeHold(opening);
      return { outcome: { outcome: 'requeued' as const, reason: hold.reason, cause: hold.cause, pushes: 0 } };
    }
    const merged = await ports.merge(head, baseTip, item);
    if ('conflict' in merged) return { outcome: await conflicted(merged.conflict) };
    // The head itself when it fast-forwards the tip (trial.ts `trialMerge`): the ledger then names the head as the merge commit.
    const { mergeSha } = merged;
    // The intent first (AC-2): a crash from here on is reconciled against the base, never repeated blindly.
    if (!adopted) await ports.record(item, { kind: 'intent', head, baseTip, mergeSha, risk: riskOf(item).risk, at: at() });
    let run: MergeTrialRun | null = null;
    let baseHeld: string | null = null;
    let failure: string | null = null;
    if (!kept) {
      try { run = await ports.trial(mergeSha, merged.files, item, baseTip, ports.onStep, undefined, [{ key: item.key, head }]); }
      catch (error) {
        // No verdict after the retry (GY-1832): the trial's record is its final outcome, never left pending.
        const attempts = trialAttempts(error), last = attempts.at(-1)!;
        await ports.record(item, { kind: 'trial', head, baseTip, mergeSha, outcome: last.outcome, phase: last.phase, reason: last.reason, phases: last.phases, attempts, durationMs: Math.round(Object.values(last.phases).reduce((sum, value) => sum + value, 0)) });
        throw error;
      }
      // GY-3545, GY-3881: failures red on the base tip too are not the candidate's: they are noted and the candidate goes on to its remaining gates.
      const known = knownRed(ports, run);
      // GY-1834: with nowhere to record a known red, a failure every file of which fails on the base tip too is held, never reworked.
      baseHeld = !known && failureIsBase(run) ? baseFailureReason(run.base!) : null;
      failure = baseHeld ?? trialFailureReason({ run: known ? { ...run, tests: { ...run.tests, failed: [] } } : run }) ?? requiredProofFailure(item, run) ?? featureCaseFailure(item, merged.addedOrModified ?? []);
      if (known && !failure) await ports.note?.(item, `Known red: ${known.slice(0, 10).join(', ')}${known.length > 10 ? ` and ${known.length - 10} more` : ''} also fail on main (${baseTip.slice(0, 12)}), so they were not counted against this change.`, `trial-known-red:${mergeSha}`);
      await fileFlakes(ports, run, item.key, mergeSha, merged.added ?? []);
      // GY-1834: a flake rides on the trial record, refused or not, so it is durable before anything else happens.
      const flaked = run.flaked ? trialFlaked({ flaked: run.flaked, assertions: run.assertions }, at()) : null;
      await ports.record(item, { kind: 'trial', head, baseTip, mergeSha, outcome: 'verdict', build: run.build, tests: { ...recordedTests(run.tests), ...(run.slowest ? { slowest: run.slowest } : {}), ...failedAssertions(run) }, files: run.files, proofs: run.proofs, durationMs: run.durationMs,
        ...(run.phases ? { phases: run.phases } : {}), attempts: run.retried ?? [], ...(flaked ? { flaked } : {}),
        // GY-3267: the screenshots travel once, in their own field — never inside the e2e results.
        ...(run.e2e?.length ? { e2e: run.e2e.map(({ output: _output, screenshot: _screenshot, ...entry }) => entry) } : {}),
        ...(run.screenshots?.length ? { screenshots: run.screenshots } : {}) });
    }
    return { baseTip, mergeSha, failure, baseHeld, run };
  });
  if ('outcome' in prepared && prepared.outcome) return prepared.outcome;
  const { baseTip, mergeSha, failure, baseHeld, run } = prepared as { baseTip: string; mergeSha: string; failure: string | null; baseHeld: string | null; run: MergeTrialRun | null };
  const trialBase = kept ? state!.trial?.passedBaseTip ?? state!.baseTip ?? baseTip : baseTip;
  return land(ports, item, { head, baseTip, mergeSha, failure, baseHeld, run, trialBase });
}

/**
 * The landing of one trialled head (mergeOne, mergeBatch): a failure is refused, a hold requeues, else the
 * leased push of `mergeSha` onto `baseTip`; a push rejected because the tip moved re-merges the same head onto
 * the new tip with no second trial (GY-3120, GY-4170), and a conflict there is refused for rework.
 */
async function land(ports: MergePorts, item: Work, landing: { head: string; baseTip: string; mergeSha: string; failure: string | null; baseHeld: string | null; run: MergeTrialRun | null; trialBase: string }): Promise<MergeOutcome> {
  let { baseTip, mergeSha } = landing;
  const { head, failure, baseHeld, run, trialBase } = landing, at = () => new Date(ports.now()).toISOString();
  const held = async () => ports.hold ? ports.hold(item) : null;
  const conflicted = async (conflict: string[]): Promise<MergeOutcome> => {
    const reason = trialFailureReason({ conflict })!;
    await ports.record(item, { kind: 'refused', head, reason, cause: 'conflict' });
    return { outcome: 'refused', reason, cause: 'conflict', trial: null, conflict };
  };
  let pushes = 0;
  for (;;) {
    // A failed trial refuses before any landing hold (GY-3164): the ground it owes is the rework, never
    // displaced by a review that has not passed — only a passing trial settles as kept below.
    if (failure) {
      const cause: MergeRefusalCause = baseHeld ? 'host-fault' : 'trial-failed';
      await ports.record(item, { kind: 'refused', head, reason: failure, cause });
      if (baseHeld) return { outcome: 'requeued', reason: failure, cause, pushes };
      return { outcome: 'refused', reason: failure, cause, trial: run, conflict: [] };
    }
    // The landing boundary (GY-1927): a hold recorded while the trial ran refuses the push, so nothing
    // lands under it. GY-3164: a review gate that has not passed is that hold — its marker keeps this
    // flight's passing trial for the head, which lands on it once the same head is approved.
    const rawHold = await held();
    if (rawHold) {
      const hold = normalizeHold(rawHold);
      await ports.record(item, { kind: 'refused', head, reason: hold.reason, cause: hold.cause });
      return { outcome: 'requeued', reason: hold.reason, cause: hold.cause, pushes };
    }
    pushes += 1;
    if (await ports.push(mergeSha, baseTip) === 'pushed') {
      await ports.record(item, { kind: 'pushed', mergeSha, pushedAt: at() });
      const observedTip = await ports.fetch();
      await ports.record(item, { kind: 'reconciled', mergeSha, observedTip });
      return { outcome: 'merged', mergeSha, baseTip, observedTip, pushes, ...(baseTip !== trialBase ? { untrialled: true as const } : {}) };
    }
    // Rejected: only a tip that moved (confirmed by re-reading it) re-merges, never a remote's refusal of the same tip.
    const movedTo = await ports.fetch();
    if (movedTo === baseTip) {
      const reason = unmovedTipReason(ports.baseBranch, baseTip);
      await ports.record(item, { kind: 'refused', head, reason, cause: 'stale' });
      return { outcome: 'requeued', reason, cause: 'stale', pushes };
    }
    // GY-3120, GY-4170: the passing head re-merges onto the moved tip and lands without another trial; only a conflict returns it for rework.
    const remerged = await ports.merge(head, movedTo, item);
    if ('conflict' in remerged) return conflicted(remerged.conflict);
    baseTip = movedTo; mergeSha = remerged.mergeSha;
    await ports.record(item, { kind: 'intent', head, baseTip, mergeSha, risk: riskOf(item).risk, at: at() });
  }
}

/**
 * Land a completed trial without occupying a trial slot: on its exact base, or (GY-3644, GY-4170) a passing
 * trial re-merged onto the moved tip without another trial, so a head whose gates clear while every slot
 * is busy never waits out other heads' trials.
 */
export async function pushPassedTrial(ports: MergePorts, item: Work): Promise<false | { untrialled: boolean }> {
  const state = item.mergeLedger, head = item.candidate?.sha.toLowerCase(), kept = keptTrialAheadOfReview(item.candidate, state);
  const exact = !!state && !!head && state.head === head && !!state.mergeSha && !!state.baseTip && (state.state === 'intent' || kept)
    && state.trial?.head === head && state.trial.mergeSha === state.mergeSha && state.trial.passedBaseTip === state.baseTip;
  if (!exact && !kept) return false;
  const moved = await ports.fetch() !== state!.baseTip;
  if ((moved && !kept) || await ports.hold?.(item)) return false;
  if (!exact || moved) {
    const outcome = await mergeOne(ports, item);
    return outcome.outcome === 'merged' ? { untrialled: !!outcome.untrialled } : outcome.outcome === 'reconciled' && { untrialled: false };
  }
  // A kept review verdict has a refused intent; reopen it before recording its push.
  if (state!.state === 'refused') await ports.record(item, { kind: 'intent', head: head!, baseTip: state!.baseTip!, mergeSha: state!.mergeSha!, risk: riskOf(item).risk, at: new Date(ports.now()).toISOString() });
  if (await ports.push(state!.mergeSha!, state!.baseTip!) !== 'pushed') return false;
  await ports.record(item, { kind: 'pushed', mergeSha: state!.mergeSha!, pushedAt: new Date(ports.now()).toISOString() });
  await ports.record(item, { kind: 'reconciled', mergeSha: state!.mergeSha!, observedTip: await ports.fetch() });
  return { untrialled: false };
}

/** What one queued head came to: its merge outcome, or the error that left it queued. */
export type HeadResult = { work: Work; outcome: MergeOutcome } | { work: Work; error: unknown };

const batchable = (item: Work) => riskOf(item).risk === 'normal' && !keptTrialAheadOfReview(item.candidate, item.mergeLedger) && !!item.observation?.files.length;
/**
 * GY-3625: the queued heads cut into merge batches, in queue order: a normal-risk head joins the batch before it
 * when that batch is normal risk, holds fewer than `batchLimit` heads and changes none of its files; a sensitive
 * head, or one sharing a changed file, is a batch of its own. Each batch takes one trial slot.
 */
export function mergeBatches(items: readonly Work[]): Work[][] {
  const batches: Work[][] = [];
  for (const item of items) {
    const last = batches.at(-1);
    const files = new Set(item.observation?.files ?? []);
    if (last && last.length < batchLimit && batchable(item) && last.every(batchable) && !last.some(other => other.observation!.files.some(file => files.has(file)))) last.push(item);
    else batches.push([item]);
  }
  return batches;
}

/**
 * GY-3625: one batch, merged onto the tip in queue order and validated by one trial over the union of its
 * changed files and its heads' proofs. On pass each head records its own intent and its own trial result
 * naming the batch, then lands in order (`land`). On a failed trial or a conflict nothing is recorded and the
 * batch is split in half, each half settled the same way; a batch of one is `mergeOne`, so only a head whose
 * own trial fails is sent back, with that trial's reason. A second half whose first half landed whole holds
 * the same tree that just failed, so it is split without a trial of its own.
 */
async function mergeBatch(ports: MergePorts, items: readonly Work[], onStep?: (index: number, step: string, report?: TrialStepReport) => void, knownFailing = false): Promise<HeadResult[]> {
  const stepOf = (index: number) => onStep ? { onStep: (step: string, report?: TrialStepReport) => onStep(index, step, report) } : {};
  if (items.length === 1) {
    try { return [{ work: items[0]!, outcome: await mergeOne({ ...ports, ...stepOf(0) }, items[0]!) }]; }
    catch (error) { return [{ work: items[0]!, error }]; }
  }
  if (!knownFailing) {
    const tried = await trialBatch(ports, items, onStep).catch(error => items.map(work => ({ work, error })));
    if (tried) return tried;
  }
  const middle = Math.ceil(items.length / 2);
  const first = await mergeBatch(ports, items.slice(0, middle), onStep);
  const landed = first.every(result => 'outcome' in result && result.outcome.outcome === 'merged');
  const second = await mergeBatch(ports, items.slice(middle), onStep && ((index, step, report) => onStep(index + middle, step, report)), landed);
  return [...first, ...second];
}

/** One trial of a batch of two or more heads (`mergeBatch`): every head's results when it passed, null when it failed or conflicted. */
async function trialBatch(ports: MergePorts, items: readonly Work[], onStep?: (index: number, step: string, report?: TrialStepReport) => void): Promise<HeadResult[] | null> {
  const at = () => new Date(ports.now()).toISOString(), keys = items.map(item => item.key);
  const step = onStep ? (name: string, report?: TrialStepReport) => items.forEach((_, index) => onStep(index, name, report)) : undefined;
  const runInSlot = <T>(fn: () => Promise<T>) => ports.withTrialSlot
    ? ports.withTrialSlot(items[0]!.key, fn, step, items.map(item => ({ key: item.key, head: item.candidate!.sha.toLowerCase() }))) : fn();
  const trialled = await runInSlot(async () => {
    const baseTip = await ports.fetch();
    for (const item of items) {
      const opening = ports.holdOpening ? await ports.holdOpening(item) : ports.hold ? await ports.hold(item) : null;
      if (opening) return null;
    }
    const merges: { head: string; baseTip: string; mergeSha: string; files: string[]; addedOrModified: string[]; added: string[] }[] = [];
    let tip = baseTip;
    for (const item of items) {
      const head = item.candidate!.sha.toLowerCase(), merged = await ports.merge(head, tip, item);
      if ('conflict' in merged) return null;
      merges.push({ head, baseTip: tip, mergeSha: merged.mergeSha, files: merged.files, addedOrModified: merged.addedOrModified ?? [], added: merged.added ?? [] });
      tip = merged.mergeSha;
    }
    const files = [...new Set(merges.flatMap(merge => merge.files))];
    const together = { key: items[0]!.key, criteria: items.flatMap(item => item.criteria), type: items.some(item => item.type !== 'chore') ? items.find(item => item.type !== 'chore')!.type : items[0]!.type };
    const run = await ports.trial(tip, files, together, baseTip, step, undefined, items.map((item, index) => ({ key: item.key, head: merges[index]!.head })));
    return { merges, tip, together, run };
  });
  if (!trialled) return null;
  const { merges, tip, together, run } = trialled;
  // A feature or bug head whose every proof already passes on the base proves nothing: the batch splits, so its own trial refuses it.
  const notReproduced = items.some(item => { const own = [...criterionProofs(item), ...e2eProofsOf(item), ...checkProofsOf(item)]; return item.type !== 'chore' && own.length && own.every(proof => run.passingOnBase?.includes(proof)); });
  if (notReproduced || trialFailureReason({ run }) || requiredProofFailure(together, run) || items.some((item, index) => featureCaseFailure(item, merges[index]!.addedOrModified))) return null;
  await fileFlakes(ports, run, keys.join(', '), tip, merges.flatMap(merge => merge.added));
  const results: HeadResult[] = [];
  for (const [index, item] of items.entries()) {
    const { head, baseTip: base, mergeSha } = merges[index]!, own = new Set([...criterionProofs(item), ...e2eProofsOf(item), ...checkProofsOf(item)]);
    try {
      await ports.record(item, { kind: 'intent', head, baseTip: base, mergeSha, risk: riskOf(item).risk, at: at() });
      await ports.record(item, { kind: 'trial', head, baseTip: base, mergeSha, outcome: 'verdict', batch: keys, build: run.build, tests: recordedTests(run.tests), files: run.files,
        proofs: Object.fromEntries(Object.entries(run.proofs).filter(([proof]) => own.has(proof))), durationMs: run.durationMs, ...(run.phases ? { phases: run.phases } : {}), attempts: run.retried ?? [],
        // GY-3849: the batch's one trial flaked once, so its flake rides on the first item's record.
        ...(run.flaked && index === 0 ? { flaked: trialFlaked({ flaked: run.flaked, assertions: run.assertions }, at()) } : {}),
        ...(run.e2e?.length ? { e2e: run.e2e.filter(entry => own.has(entry.proof)).map(({ output: _output, screenshot: _screenshot, ...entry }) => entry) } : {}) });
      results.push({ work: item, outcome: await land(ports, item, { head, baseTip: base, mergeSha, failure: null, baseHeld: null, run, trialBase: base }) });
    } catch (error) { results.push({ work: item, error }); }
  }
  return results;
}

/**
 * GY-3120, GY-3625: the queued heads cut into batches (`mergeBatches`), every batch at once with the
 * host's cores shared among them; each batch is one trial (`mergeBatch`), a batch of one the head
 * trialled alone (`mergeOne`). A batch never waits on or cancels another's trial: one whose trial passes
 * lands as soon as it passes, re-merged onto whatever tip the others left. The base reads and writes
 * (fetch, merge, push) take turns, so two batches never write the checkout's refs at once. `onStep`
 * names each head's trial step by its index in `items`; `share` is how many trials divide the cores (GY-3182).
 */
export async function mergeHeads(ports: MergePorts, items: readonly Work[], onStep?: (index: number, step: string, report?: TrialStepReport) => void, share?: number): Promise<HeadResult[]> {
  const batches = mergeBatches(items), shares = share ?? batches.length;
  let turn: Promise<unknown> = Promise.resolve();
  const serial = <A extends unknown[], T>(call: (...args: A) => Promise<T>) => (...args: A): Promise<T> => {
    const next = turn.then(() => call(...args));
    turn = next.catch(() => {});
    return next;
  };
  const shared: MergePorts = { ...ports, fetch: serial(ports.fetch), merge: serial(ports.merge), push: serial(ports.push),
    trial: (mergeSha, files, item, baseTip, step, onTiming, heads, _share, signal) => ports.trial(mergeSha, files, item, baseTip, step, onTiming, heads, shares, signal) };
  const settled = await Promise.all(batches.map(batch => {
    const offset = items.indexOf(batch[0]!);
    return mergeBatch(shared, batch, onStep && ((index, step, report) => onStep(index + offset, step, report)));
  }));
  return settled.flat();
}

/** Only the orphan-intent refusal can be reconsidered after a concurrent trial actually pushed. */
export const orphanRefusal = (state: MergeLedgerState, base: string) => !!state.mergeSha && state.refusal?.kind === 'merge'
  && state.refusal.reason === unpushedIntentReason(state.mergeSha, base);

export type ReconcileOutcome = { key: string; mergeSha: string } & ({ outcome: 'reconciled' | 'requeued' } | { outcome: 'held'; reason: string });
/**
 * Before any new merge (AC-5): every intent with no `pushed` record, and every push no
 * reconciliation followed, is settled against the base branch as fetched now. An intent on a
 * superseded head is refused first, even if the base holds its merge commit, without delivering
 * the newer candidate. Otherwise a merge commit the base's first-parent history holds was pushed:
 * it is recorded pushed (when it was not) and
 * reconciled, delivering the item without a second push. One the base does not hold was never
 * pushed: it is refused `unpushedIntentReason`, which leaves the head queued for a fresh merge.
 * An orphan refusal later observed on main follows the same protocol; the record route checks
 * the original passing trial and bindings before accepting its push or reconciliation.
 */
export async function reconcileIntents(ports: MergePorts, work: readonly Work[], ledger: Readonly<Record<string, MergeLedgerState>>): Promise<ReconcileOutcome[]> {
  const pending = Object.values(ledger).filter(state => (open(state) || (state.state === 'refused' && orphanRefusal(state, ports.baseBranch))) && state.mergeSha && state.head);
  if (!pending.length) return [];
  const observedTip = await ports.fetch();
  const outcomes: ReconcileOutcome[] = [];
  for (const state of pending) {
    const item = work.find(entry => entry.key === state.key);
    if (!item) continue;
    const mergeSha = state.mergeSha!;
    // Ledger heads are lowercased at fold; normalize here too so a mixed-case row never skips the supersede branch and deadlocks the queue again.
    const head = state.head!.toLowerCase();
    const current = item.candidate?.sha.toLowerCase() ?? null;
    // GY-3039: the item has a new head while this intent is still open. The old merge settles as
    // refused whatever the base holds — reconciling it would deliver the newer head — so the queue
    // unblocks and the current head is trialled fresh.
    if (state.state === 'refused' && current !== head) continue;
    if (current !== head) {
      await ports.record(item, { kind: 'refused', head, reason: supersededIntentReason(state.key, head, current), cause: 'stale' });
      outcomes.push({ key: state.key, mergeSha, outcome: 'requeued' });
      continue;
    }
    if (await ports.holds(mergeSha)) {
      try {
        if (state.state !== 'pushed') await ports.record(item, { kind: 'pushed', mergeSha, pushedAt: new Date(ports.now()).toISOString() });
        await ports.record(item, { kind: 'reconciled', mergeSha, observedTip });
      } catch (error) {
        // A confirmed recovery refusal holds only this head; never remerge its source against itself.
        // Unknown replies still escape so the writer retains and replays the original write.
        if (state.state !== 'refused' || mergeRecordStatus(error) !== 409) throw error;
        outcomes.push({ key: state.key, mergeSha, outcome: 'held', reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      outcomes.push({ key: state.key, mergeSha, outcome: 'reconciled' });
    } else if (state.state !== 'refused') {
      await ports.record(item, { kind: 'refused', head: state.head!, reason: unpushedIntentReason(mergeSha, ports.baseBranch), cause: 'stale' });
      outcomes.push({ key: state.key, mergeSha, outcome: 'requeued' });
    }
  }
  return outcomes;
}
