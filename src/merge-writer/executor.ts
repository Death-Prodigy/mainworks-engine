// Concern: the control-plane merge executor (GY-1524) — the queue, one merge's steps against the ledger, the leased deploy-key push and the reconcile of intents a crash left open.
import { dirname, join } from 'node:path';
import type { Work } from '../model.js';
import { flakeBurstThreshold, type FlakeBurstMachine } from '../model/flake-burst.js';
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

/** Opening a flight requires the build gate alone so the trial runs beside review (GY-3164). */
export function mergeOpeningHold(current: Work | undefined, selected: Work = current!): string | null {
  return mergeCandidateObsolete(current, selected)
    ?? (!gate(current!, 'build') ? `${current!.key}: build gate no longer passes; obsolete merge stays queued` : null);
}

export type MergeHold = string | { reason: string; cause: MergeRefusalCause };
const normalizeHold = (hold: MergeHold): { reason: string; cause: MergeRefusalCause } =>
  typeof hold === 'string' ? { reason: hold, cause: 'stale' } : hold;

/** Landing requires the current build, review and acceptance gates; unapproved heads settle as `ahead-of-review` (GY-3164). */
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

type ProofCounts = Record<string, { executed: number; failed: number; reason?: string }>;
/** The trial's verdict with the files it ran and the counts of every proof the item's criteria name. */
export interface MergeTrialRun extends TrialRun {
  files: string[]; proofs: ProofCounts; leftover?: string;
  flaked?: { files: string[]; tests: string[] };
  assertions?: Record<string, string>;
  base?: { tip: string; files: string[]; tests: string[]; cases: string[]; crash?: string; assertion?: string };
  notReproduced?: { proofs: string[]; tip: string; files: string[] };
  passingOnBase?: string[];
  screenshots?: TrialCaseShot[];
}
export interface TrialCaseShot { case: string; before?: string; after?: string }
/** Merge kept browser screenshots (`after` from candidate, `before` from base tip), bounded by `trialScreenshotCasesMax` (GY-3267). */
export function mergeTrialShots(into: readonly TrialCaseShot[], from: readonly TrialE2eCase[], side: 'before' | 'after'): TrialCaseShot[] {
  const merged = new Map(into.map(shot => [shot.case, { ...shot }]));
  for (const entry of from) {
    if (!entry.screenshot) continue;
    const shot = merged.get(entry.case) ?? { case: entry.case };
    merged.set(entry.case, { ...shot, ...(side === 'before' ? { before: entry.screenshot } : { after: entry.screenshot }) });
  }
  return [...merged.values()].filter(shot => shot.before !== undefined || shot.after !== undefined).slice(0, trialScreenshotCasesMax);
}
const trialFlaked = ({ flaked, assertions = {} }: Pick<MergeTrialRun, 'assertions'> & { flaked: NonNullable<MergeTrialRun['flaked']> }, at: string): TrialFlaked => {
  const files = flaked.files.slice(0, 100), named = files.filter(file => assertions[file]);
  return { files, tests: flaked.tests.slice(0, 100), ...(named.length ? { assertions: Object.fromEntries(named.map(file => [file, assertions[file]!.slice(0, trialAssertionBound)])) } : {}), at };
};
const failedAssertions = ({ tests, assertions = {} }: Pick<MergeTrialRun, 'tests' | 'assertions'>) => {
  const named = recordedTests(tests).failed.filter(file => assertions[file]);
  return named.length ? { assertions: Object.fromEntries(named.map(file => [file, assertions[file]!.slice(0, trialAssertionBound)])) } : {};
};
/** What `POST /api/work/:id/merge-record` takes: one of the ledger steps, with its payload. */
export type MergeRecordEvent =
  | ({ kind: 'serve-revert' } & MergeServeRevert)
  | { kind: 'intent'; head: string; baseTip: string; mergeSha: string; risk: string; at: string }
  | { kind: 'trial'; head: string; baseTip: string; mergeSha: string; outcome: 'verdict'; build: 'pass' | 'fail'; tests: TrialRun['tests']; files: string[]; proofs: ProofCounts; durationMs: number;
    phases?: TrialPhaseDurations; attempts: TrialNoVerdict[]; e2e?: TrialE2eCase[]; screenshots?: TrialCaseShot[]; flaked?: TrialFlaked; batch?: string[] }
  | { kind: 'trial'; head: string; baseTip: string; mergeSha: string; outcome: TrialNoVerdictOutcome; phase: TrialPhase; reason: string; phases: TrialPhaseDurations; attempts: TrialNoVerdict[]; durationMs: number }
  | { kind: 'pushed'; mergeSha: string; pushedAt: string }
  | { kind: 'reconciled'; mergeSha: string; observedTip: string }
  | { kind: 'refused'; head: string; reason: string; cause: MergeRefusalCause }
  | { kind: 'trial-step'; head: string; step: string; at: string; output?: string; tests?: TrialStepReport['tests'] };
export interface PreviewRecordEvent { kind: 'preview'; preview: ItemPreview; site?: PreviewSiteFile[] }
export const previewRecordEvent = (preview: ItemPreview, site?: PreviewSiteFile[]) => ({ kind: 'preview', preview, ...(site ? { site } : {}) } satisfies PreviewRecordEvent) as unknown as MergeRecordEvent;
const previewEvent = (event: MergeRecordEvent): PreviewRecordEvent | null => (event as { kind: string }).kind === 'preview' ? event as unknown as PreviewRecordEvent : null;
export const mergeRecordKinds = { ...mergeLedgerKinds, 'serve-revert': mergeServeRevertKind, trial: 'merge.trial', 'trial-step': 'merge.trial-step' } as const;
export interface MergeAttempt { id: string; write: number }
/** Idempotency key for a merge-record step across retries (GY-1852, GY-1718). */
export const mergeRecordKey = (work: Pick<Work, 'id'> & { mergeLedger?: Pick<MergeLedgerState, 'events'> | null; mergeAttempt?: MergeAttempt | null }, event: MergeRecordEvent) => {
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
/** First failing case's assertion text from TAP (single-line when `multiline` is false, full block scalar otherwise; GY-2954, GY-4089). */
function failingAssertionMessage(tap: string, bound = trialAssertionBound, multiline = true): string | null {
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
        if (!line.trim()) { if (multiline) collected.push(''); continue; }
        if (line.length - line.trimStart().length <= indent) break;
        if (!multiline) return line.trim().slice(0, bound);
        collected.push(line.trimEnd());
      }
      const first = collected.findIndex(line => line.trim().length > 0);
      if (first < 0) continue;
      let last = collected.length - 1;
      while (last > first && !collected[last]!.trim()) last--;
      const slice = collected.slice(first, last + 1);
      const baseIndent = Math.min(...slice.filter(line => line.trim()).map(line => line.length - line.trimStart().length));
      return slice.map(line => (line ? line.slice(baseIndent) : '')).join('\n').slice(0, bound).trimEnd();
    }
  }
  return null;
}
export const firstFailingAssertion = (tap: string) => failingAssertionMessage(tap, crashDetailBound, false);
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
 * tip, so it is the item's own test and nothing is filed for it. GY-4436: three or more eligible files
 * cleared together on one trial's rerun file (or deduplicate into) one burst item for that trial.
 */
async function fileFlakes(ports: Pick<MergePorts, 'flaky' | 'note' | 'fileFlaky' | 'fileFlakeBurst' | 'machines'>, run: MergeTrialRun, key: string, mergeSha: string, added: readonly string[]) {
  const eligible = (run.flaked?.files ?? []).filter(file => !added.includes(file));
  if (!eligible.length) return;
  if (eligible.length >= flakeBurstThreshold && ports.fileFlakeBurst) {
    const trial = `${key}'s merge trial on ${mergeSha.slice(0, 12)}`;
    const checks = eligible.map(file => `test:${file}`);
    await ports.fileFlakeBurst(trial, checks, ports.machines?.()).catch(() => null);
    return;
  }
  for (const file of eligible) {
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
 * GY-4429: probe whether a host can list a Git remote with the merge writer's deploy key.
 * The key is piped over stdin into a mode-0600 temp file removed on EXIT, never passed in argv.
 */
export function probeRemoteWithDeployKey<T>(
  remote: string,
  deployKey: string,
  exec: (program: string, args: string[], options?: { input?: string; timeout?: number }) => Promise<T>,
): Promise<T> {
  const quoted = `'${remote.replaceAll("'", `'\\''`)}'`;
  const ssh = `${deployKeySshCommand("'$k'")} -o BatchMode=yes -o ConnectTimeout=10`;
  return exec(
    'sh',
    ['-c', `umask 077; k=$(mktemp); trap 'rm -f "$k"' EXIT; chmod 600 "$k" && cat > "$k" && GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="${ssh}" git ls-remote --heads ${quoted}`],
    { input: deployKey, timeout: 20_000 },
  );
}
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

const proofsOf = (work: Pick<Work, 'criteria'>, pattern: RegExp) =>
  [...new Set(work.criteria.flatMap(criterion => criterion.proofs.filter(proof => pattern.test(proof))))];
export const criterionProofs = (work: Pick<Work, 'criteria'>) => proofsOf(work, /^(unit|integration):/);
export const e2eProofsOf = (work: Pick<Work, 'criteria'>) => proofsOf(work, /^e2e:/);
export const checkProofsOf = (work: Pick<Work, 'criteria'>) => proofsOf(work, /^check:/);
const allProofsOf = (work: Pick<Work, 'criteria'>) => proofsOf(work, /^(unit|integration|e2e|check):/);
const resolveBaseTip = async (input: Pick<MergeTrialInput, 'baseTip' | 'root' | 'mergeSha'>, git: ChildRun) =>
  input.baseTip ?? String(await git('git', ['-C', input.root, 'rev-parse', `${input.mergeSha}^1`])).trim().toLowerCase();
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
  const checkCounts = checkProofCounts(input.checkProofs, verdict.checks);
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
    // GY-4417: a failing browser check stops the trial before the test check, so its rerun keeps the head's changed files and selects that check's tests.
    const changedFiles = failing.some(file => file.startsWith('browser-tests/')) ? [...new Set([...input.changedFiles, ...failing])] : failing;
    try { const rerun = await runTrial({ ...rerunInput, rerun: true, ...(counting ? { boundOnly: input.proofs.length ? 'tests' as const : true } : {}), files: failing, selectFiles, e2eProofs, ...(e2eFrom ? { e2eFrom, candidateProofFiles } : {}), mergeSha: sha, changedFiles, run, reporter, onAttempt: rerunAttempt, ...(counting ? { countProofs } : {}) }); return { run: rerun, tap, proofs: counted(), files: [...files] }; }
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

/** Run a feature/bug item's proofs on the base tip; if every proof passes there, mark `notReproduced` (GY-2984, GY-3167, GY-3982). */
async function reproduceOnBase(run: MergeTrialRun, input: MergeTrialInput, proofFiles: readonly string[], named: readonly string[], git: ChildRun,
  retest: (sha: string, files: string[], e2eProofs: readonly string[], counting: 'count', e2eFrom: string, candidateProofFiles: readonly string[]) => Promise<{ run: TrialRun; proofs: ProofCounts } | null>): Promise<MergeTrialRun> {
  const e2eProofs = input.e2eProofs ?? [];
  let tip: string, files: string[], baseCases: string[];
  try {
    tip = await resolveBaseTip(input, git);
    files = proofFiles.length ? listed(String(await git('git', ['-C', input.root, 'ls-tree', '--name-only', tip, '--', ...proofFiles]))) : [];
    baseCases = e2eProofs.length ? String(await git('git', ['-C', input.root, 'ls-tree', '--name-only', tip, '--', ...e2eProofs.map(proof => `e2e/cases/${proof.slice(4)}.json`)])).split('\n').map(line => line.trim()) : [];
  } catch { return run; }
  if (proofFiles.length && !files.length) return run;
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
  const shots = mergeTrialShots(run.screenshots ?? [], onBase.run.e2e ?? [], 'before');
  const withBefore = shots.length ? { ...run, screenshots: shots } : run;
  const caseFiles = [...(files.length ? files : named), ...e2eProofs.map(proof => `e2e/cases/${proof.slice(4)}.json`)];
  return passing ? { ...withBefore, notReproduced: { proofs, tip, files: caseFiles } } : { ...withBefore, passingOnBase };
}

/** Process-local LRU cache of usable base-tip check results for the live tip (GY-2960). */
type BaseTipCheckEntry = { failed: string[]; cases: string[]; crash?: string; assertion?: string };
export const baseTipCheckCacheLimit = 8;
const baseTipCheckCache = new Map<string, BaseTipCheckEntry>();
export const clearBaseTipCheckCache = () => baseTipCheckCache.clear();
function rememberBaseTipCheck(tip: string, key: string, entry: BaseTipCheckEntry) {
  for (const existing of [...baseTipCheckCache.keys()]) if (!existing.startsWith(`${tip}:`)) baseTipCheckCache.delete(existing);
  baseTipCheckCache.delete(key);
  baseTipCheckCache.set(key, entry);
  while (baseTipCheckCache.size > baseTipCheckCacheLimit) baseTipCheckCache.delete(baseTipCheckCache.keys().next().value!);
}
// GY-4417: browser specs are rerun too: a Chromium crash ("Target crashed" / "Page crashed") fails every spec
// of the suite at once, and without a rerun it sent unrelated heads back.
const checkProofCounts = (checkProofs: readonly string[] | undefined, checks: TrialRun['checks']): ProofCounts => Object.fromEntries((checkProofs ?? []).map(proof => {
  const name = proof.slice('check:'.length), status = checks?.[name];
  return [proof, status === 'pass' ? { executed: 1, failed: 0 } : status === 'fail' ? { executed: 1, failed: 1 } : { executed: 0, failed: 0, reason: `the trial did not run preMerge check ${name}` }];
}));
const testFile = /^(?:tests\/[\w./-]+\.test|browser-tests\/[\w./-]+\.spec)\.[cm]?[jt]s$/;

/** Attribute failing test files via rerun (flakes) and base-tip check (base failures), keeping item proof failures held (GY-1834, GY-2960). */
export async function attributeFailures(first: MergeTrialRun, firstTap: string, input: MergeTrialInput, git: ChildRun,
  retest: (sha: string, files: string[]) => Promise<{ run: TrialRun; tap: string; proofs?: ProofCounts; files?: string[] } | null>): Promise<MergeTrialRun> {
  const failed = first.tests.failed.filter(file => testFile.test(file));
  if (first.build !== 'pass' || !failed.length || failed.length !== first.tests.failed.length) return first;
  const own = (test: string) => { const proof = leadingProof(test); return !!proof && input.proofs.includes(proof); };
  const casesOf = (tap: string, fallback = '') => parseFailedTests(tap || fallback).filter(name => !testFile.test(name));
  const named = casesOf(firstTap, first.logTail);
  const fileOf = caseFiles(firstTap, failed), ownFiles = named.filter(own).map(test => fileOf.get(test));
  const held = !named.length || ownFiles.includes(undefined) ? failed.filter(file => input.proofFiles.includes(file))
    : failed.filter(file => ownFiles.includes(file));
  if ((held.length === failed.length || named.some(own)) && !named.some(test => !own(test))) return first;
  const rerun = await retest(input.mergeSha, failed).catch(() => null);
  if (!rerun || rerun.run.build !== 'pass') return first;
  const again = new Set(casesOf(rerun.tap, rerun.run.logTail));
  const ownAgain = [...again].some(own);
  const still = [
    ...failed.filter(file => !held.includes(file) && rerun.run.tests.failed.includes(file)),
    ...rerun.run.tests.failed.filter(file => !failed.includes(file) && !held.includes(file)),
  ];
  const flakedFiles = failed.filter(file => !held.includes(file) && !still.includes(file));
  const flakedTests = named.filter(test => !again.has(test) && !own(test));
  let result: MergeTrialRun = { ...first, tests: { ...first.tests, failed: [...held, ...still], passed: first.tests.passed + flakedFiles.length } };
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
    if (!still.length && !held.length) {
      // GY-4417: a failed browser check stopped the first run before later checks, so the passing rerun's checks,
      // files and the proofs it ran stand beside the first run's (its E2E counts, which no rerun repeats).
      const checks = { ...first.checks, ...rerun.run.checks };
      const ran = Object.fromEntries(Object.entries(rerun.proofs ?? {}).filter(([, count]) => count.executed > 0));
      result = { ...result, runnerExit: rerun.run.runnerExit ?? 0, files: [...new Set([...first.files, ...rerun.files ?? []])],
        proofs: { ...first.proofs, ...ran, ...checkProofCounts(input.checkProofs, checks) }, ...(Object.keys(checks).length ? { checks } : {}) };
    }
  }
  // A base failure is matched by failing case; a rerun naming none (a browser suite's) has nothing to match on the base.
  if (!still.length || held.length || ownAgain || !again.size) return result;
  let tip: string;
  try { tip = await resolveBaseTip(input, git); }
  catch { return result; }
  if (!/^[0-9a-f]{40}$/.test(tip)) return result;
  const cacheKey = `${tip}:${still.slice().sort().join(',')}`;
  let onBase = baseTipCheckCache.get(cacheKey);
  if (onBase === undefined) {
    const attempted = await retest(tip, still).catch(() => null);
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
  const cases = [...again], onBaseTests = onBase.cases.filter(test => !own(test));
  if (!files.length || !cases.length || !cases.every(test => onBaseTests.includes(test))) return result;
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
  /** GY-4436: files (or deduplicates into) one burst item when a trial's rerun clears three or more failed checks together. */
  fileFlakeBurst?(trial: string, checks: readonly string[], machines?: readonly FlakeBurstMachine[]): Promise<unknown>;
  /** GY-4436: current machine load and reachability readings for flake-burst reporting. */
  machines?(): readonly FlakeBurstMachine[];
  /** GY-3545: records `text` as a note on `item` under `idempotencyKey`; absent, nothing is noted and a base-tip failure holds the head as before (GY-1834). */
  note?(item: Pick<Work, 'id' | 'key'>, text: string, idempotencyKey: string): Promise<unknown>;
}
export type MergeOutcome =
  /** `untrialled`: landed on a tip that moved after its passing trial, with no second trial. */
  | { outcome: 'merged'; mergeSha: string; baseTip: string; observedTip: string; pushes: number; untrialled?: true }
  | { outcome: 'refused'; reason: string; cause: MergeRefusalCause; trial: MergeTrialRun | null; conflict: string[] }
  | { outcome: 'requeued'; reason: string; cause: MergeRefusalCause; pushes: number }
  | { outcome: 'reconciled'; mergeSha: string; observedTip: string };

const timestamp = (ports: Pick<MergePorts, 'now'>) => new Date(ports.now()).toISOString();
const openingHoldFor = (ports: MergePorts, item: Work) =>
  ports.holdOpening ? ports.holdOpening(item) : ports.hold ? ports.hold(item) : Promise.resolve(null);
const recordIntent = (ports: MergePorts, item: Work, head: string, baseTip: string, mergeSha: string) =>
  ports.record(item, { kind: 'intent', head, baseTip, mergeSha, risk: riskOf(item).risk, at: timestamp(ports) });

async function refuseConflict(ports: MergePorts, item: Work, head: string, conflict: string[]): Promise<MergeOutcome> {
  const reason = trialFailureReason({ conflict })!;
  await ports.record(item, { kind: 'refused', head, reason, cause: 'conflict' });
  return { outcome: 'refused', reason, cause: 'conflict', trial: null, conflict };
}

async function requeueRefusal(ports: MergePorts, item: Work, head: string, reason: string, cause: MergeRefusalCause, pushes: number): Promise<MergeOutcome> {
  await ports.record(item, { kind: 'refused', head, reason, cause });
  return { outcome: 'requeued', reason, cause, pushes };
}

function recordTrialVerdict(ports: MergePorts, item: Work, input: { head: string; baseTip: string; mergeSha: string; run: MergeTrialRun; batch?: string[]; own?: Set<string>; includeFlake: boolean; includeDetails: boolean }) {
  const { head, baseTip, mergeSha, run, batch, own, includeFlake, includeDetails } = input;
  const proofs = own ? Object.fromEntries(Object.entries(run.proofs).filter(([proof]) => own.has(proof))) : run.proofs;
  const e2e = run.e2e?.length
    ? (own ? run.e2e.filter(entry => own.has(entry.proof)) : run.e2e).map(({ output: _output, screenshot: _screenshot, ...entry }) => entry)
    : undefined;
  const tests = includeDetails ? { ...recordedTests(run.tests), ...(run.slowest ? { slowest: run.slowest } : {}), ...failedAssertions(run) } : recordedTests(run.tests);
  const flaked = includeFlake && run.flaked ? trialFlaked({ flaked: run.flaked, assertions: run.assertions }, timestamp(ports)) : null;
  return ports.record(item, {
    kind: 'trial', head, baseTip, mergeSha, outcome: 'verdict', ...(batch ? { batch } : {}), build: run.build, tests,
    files: run.files, proofs, durationMs: run.durationMs, ...(run.phases ? { phases: run.phases } : {}),
    attempts: run.retried ?? [], ...(flaked ? { flaked } : {}), ...(e2e ? { e2e } : {}),
    ...(includeDetails && run.screenshots?.length ? { screenshots: run.screenshots } : {}),
  });
}

async function pushAndReconcile(ports: MergePorts, item: Work, mergeSha: string, baseTip: string): Promise<string | null> {
  if (await ports.push(mergeSha, baseTip) !== 'pushed') return null;
  await ports.record(item, { kind: 'pushed', mergeSha, pushedAt: timestamp(ports) });
  const observedTip = await ports.fetch();
  await ports.record(item, { kind: 'reconciled', mergeSha, observedTip });
  return observedTip;
}

/** One merge: intent → trial → push → pushed → fetch → reconciled, idempotent against the ledger (AC-2, GY-3120, GY-3164, GY-4170). */
export async function mergeOne(ports: MergePorts, item: Work): Promise<MergeOutcome> {
  const candidate = item.candidate;
  if (!candidate || !item.submission) throw new Error(`${item.key} has no submitted candidate to merge`);
  const head = candidate.sha.toLowerCase(), state = item.mergeLedger;
  const kept = keptTrialAheadOfReview(candidate, state);
  if (state && state.head === head && state.mergeSha && (state.state === 'pushed' || state.state === 'intent')) {
    await ports.fetch();
    if (await ports.holds(state.mergeSha)) {
      if (state.state === 'intent') await ports.record(item, { kind: 'pushed', mergeSha: state.mergeSha, pushedAt: timestamp(ports) });
      const observedTip = await ports.fetch();
      await ports.record(item, { kind: 'reconciled', mergeSha: state.mergeSha, observedTip });
      return { outcome: 'reconciled', mergeSha: state.mergeSha, observedTip };
    }
    if (state.state === 'pushed') throw new Error(`${item.key}: ${state.mergeSha.slice(0, 12)} is recorded pushed but ${ports.baseBranch} does not hold it`);
  }
  const adopted = ports.adoptedTrial?.(item.key) && state?.state === 'intent' && state.head === head ? state : null;
  const runInSlot = <T>(fn: () => Promise<T>) => !adopted && !kept && ports.withTrialSlot
    ? ports.withTrialSlot(item.key, fn, ports.onStep, [{ key: item.key, head }]) : fn();
  const prepared = await runInSlot(async () => {
    const baseTip = adopted?.baseTip ?? await ports.fetch();
    const opening = await openingHoldFor(ports, item);
    if (opening) {
      const hold = normalizeHold(opening);
      return { outcome: { outcome: 'requeued' as const, reason: hold.reason, cause: hold.cause, pushes: 0 } };
    }
    const merged = await ports.merge(head, baseTip, item);
    if ('conflict' in merged) return { outcome: await refuseConflict(ports, item, head, merged.conflict) };
    const { mergeSha } = merged;
    if (!adopted) await recordIntent(ports, item, head, baseTip, mergeSha);
    let run: MergeTrialRun | null = null, baseHeld: string | null = null, failure: string | null = null;
    if (!kept) {
      try { run = await ports.trial(mergeSha, merged.files, item, baseTip, ports.onStep, undefined, [{ key: item.key, head }]); }
      catch (error) {
        const attempts = trialAttempts(error), last = attempts.at(-1)!;
        await ports.record(item, { kind: 'trial', head, baseTip, mergeSha, outcome: last.outcome, phase: last.phase, reason: last.reason, phases: last.phases, attempts, durationMs: Math.round(Object.values(last.phases).reduce((sum, value) => sum + value, 0)) });
        throw error;
      }
      const known = knownRed(ports, run);
      baseHeld = !known && failureIsBase(run) ? baseFailureReason(run.base!) : null;
      failure = baseHeld ?? trialFailureReason({ run: known ? { ...run, tests: { ...run.tests, failed: [] } } : run }) ?? requiredProofFailure(item, run) ?? featureCaseFailure(item, merged.addedOrModified ?? []);
      if (known && !failure) await ports.note?.(item, `Known red: ${known.slice(0, 10).join(', ')}${known.length > 10 ? ` and ${known.length - 10} more` : ''} also fail on main (${baseTip.slice(0, 12)}), so they were not counted against this change.`, `trial-known-red:${mergeSha}`);
      await fileFlakes(ports, run, item.key, mergeSha, merged.added ?? []);
      await recordTrialVerdict(ports, item, { head, baseTip, mergeSha, run, includeFlake: true, includeDetails: true });
    }
    return { baseTip, mergeSha, failure, baseHeld, run };
  });
  if ('outcome' in prepared && prepared.outcome) return prepared.outcome;
  const { baseTip, mergeSha, failure, baseHeld, run } = prepared as { baseTip: string; mergeSha: string; failure: string | null; baseHeld: string | null; run: MergeTrialRun | null };
  const trialBase = kept ? state!.trial?.passedBaseTip ?? state!.baseTip ?? baseTip : baseTip;
  return land(ports, item, { head, baseTip, mergeSha, failure, baseHeld, run, trialBase });
}

/** Land one trialled head; re-merge onto a moved tip with no second trial (GY-3120, GY-4170). */
async function land(ports: MergePorts, item: Work, landing: { head: string; baseTip: string; mergeSha: string; failure: string | null; baseHeld: string | null; run: MergeTrialRun | null; trialBase: string }): Promise<MergeOutcome> {
  let { baseTip, mergeSha } = landing;
  const { head, failure, baseHeld, run, trialBase } = landing;
  let pushes = 0;
  for (;;) {
    if (failure) {
      if (baseHeld) return requeueRefusal(ports, item, head, failure, 'host-fault', pushes);
      await ports.record(item, { kind: 'refused', head, reason: failure, cause: 'trial-failed' });
      return { outcome: 'refused', reason: failure, cause: 'trial-failed', trial: run, conflict: [] };
    }
    const rawHold = ports.hold ? await ports.hold(item) : null;
    if (rawHold) {
      const hold = normalizeHold(rawHold);
      return requeueRefusal(ports, item, head, hold.reason, hold.cause, pushes);
    }
    pushes += 1;
    const observedTip = await pushAndReconcile(ports, item, mergeSha, baseTip);
    if (observedTip !== null) return { outcome: 'merged', mergeSha, baseTip, observedTip, pushes, ...(baseTip !== trialBase ? { untrialled: true as const } : {}) };
    const movedTo = await ports.fetch();
    if (movedTo === baseTip) return requeueRefusal(ports, item, head, unmovedTipReason(ports.baseBranch, baseTip), 'stale', pushes);
    const remerged = await ports.merge(head, movedTo, item);
    if ('conflict' in remerged) return refuseConflict(ports, item, head, remerged.conflict);
    baseTip = movedTo; mergeSha = remerged.mergeSha;
    await recordIntent(ports, item, head, baseTip, mergeSha);
  }
}

/** Land a completed trial without occupying a trial slot (GY-3644, GY-4170). */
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
  if (state!.state === 'refused') await recordIntent(ports, item, head!, state!.baseTip!, state!.mergeSha!);
  return (await pushAndReconcile(ports, item, state!.mergeSha!, state!.baseTip!)) !== null && { untrialled: false };
}

export type HeadResult = { work: Work; outcome: MergeOutcome } | { work: Work; error: unknown };

const batchable = (item: Work) => riskOf(item).risk === 'normal' && !keptTrialAheadOfReview(item.candidate, item.mergeLedger) && !!item.observation?.files.length;
/** Cut queued heads into non-overlapping normal-risk batches up to `batchLimit` (GY-3625). */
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

/** Validate a batch with one trial and land in order; split in half on failure or conflict (GY-3625). */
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

/** One trial of a batch of two or more heads; returns results on pass, null on failure or conflict. */
async function trialBatch(ports: MergePorts, items: readonly Work[], onStep?: (index: number, step: string, report?: TrialStepReport) => void): Promise<HeadResult[] | null> {
  const keys = items.map(item => item.key);
  const step = onStep ? (name: string, report?: TrialStepReport) => items.forEach((_, index) => onStep(index, name, report)) : undefined;
  const runInSlot = <T>(fn: () => Promise<T>) => ports.withTrialSlot
    ? ports.withTrialSlot(items[0]!.key, fn, step, items.map(item => ({ key: item.key, head: item.candidate!.sha.toLowerCase() }))) : fn();
  const trialled = await runInSlot(async () => {
    const baseTip = await ports.fetch();
    for (const item of items) if (await openingHoldFor(ports, item)) return null;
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
  const notReproduced = items.some(item => { const own = allProofsOf(item); return item.type !== 'chore' && own.length && own.every(proof => run.passingOnBase?.includes(proof)); });
  if (notReproduced || trialFailureReason({ run }) || requiredProofFailure(together, run) || items.some((item, index) => featureCaseFailure(item, merges[index]!.addedOrModified))) return null;
  await fileFlakes(ports, run, keys.join(', '), tip, merges.flatMap(merge => merge.added));
  const results: HeadResult[] = [];
  for (const [index, item] of items.entries()) {
    const { head, baseTip: base, mergeSha } = merges[index]!, own = new Set(allProofsOf(item));
    try {
      await recordIntent(ports, item, head, base, mergeSha);
      await recordTrialVerdict(ports, item, { head, baseTip: base, mergeSha, run, batch: keys, own, includeFlake: index === 0, includeDetails: false });
      results.push({ work: item, outcome: await land(ports, item, { head, baseTip: base, mergeSha, failure: null, baseHeld: null, run, trialBase: base }) });
    } catch (error) { results.push({ work: item, error }); }
  }
  return results;
}

/** Run queued batches concurrently with serialized git base operations (GY-3120, GY-3625, GY-3182). */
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

export const orphanRefusal = (state: MergeLedgerState, base: string) => !!state.mergeSha && state.refusal?.kind === 'merge'
  && state.refusal.reason === unpushedIntentReason(state.mergeSha, base);

export type ReconcileOutcome = { key: string; mergeSha: string } & ({ outcome: 'reconciled' | 'requeued' } | { outcome: 'held'; reason: string });
/** Settle open intents, un-reconciled pushes and orphan refusals against the fetched base tip (AC-5, GY-3039). */
export async function reconcileIntents(ports: MergePorts, work: readonly Work[], ledger: Readonly<Record<string, MergeLedgerState>>): Promise<ReconcileOutcome[]> {
  const pending = Object.values(ledger).filter(state => (open(state) || (state.state === 'refused' && orphanRefusal(state, ports.baseBranch))) && state.mergeSha && state.head);
  if (!pending.length) return [];
  const observedTip = await ports.fetch();
  const outcomes: ReconcileOutcome[] = [];
  for (const state of pending) {
    const item = work.find(entry => entry.key === state.key);
    if (!item) continue;
    const mergeSha = state.mergeSha!;
    const head = state.head!.toLowerCase();
    const current = item.candidate?.sha.toLowerCase() ?? null;
    if (state.state === 'refused' && current !== head) continue;
    if (current !== head) {
      await ports.record(item, { kind: 'refused', head, reason: supersededIntentReason(state.key, head, current), cause: 'stale' });
      outcomes.push({ key: state.key, mergeSha, outcome: 'requeued' });
      continue;
    }
    if (await ports.holds(mergeSha)) {
      try {
        if (state.state !== 'pushed') await ports.record(item, { kind: 'pushed', mergeSha, pushedAt: timestamp(ports) });
        await ports.record(item, { kind: 'reconciled', mergeSha, observedTip });
      } catch (error) {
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
