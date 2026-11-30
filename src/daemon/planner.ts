// Concern: GY-3835, GY-3865, GY-4292, GY-4314 — when fewer than four items are ready or released-and-unclaimed
// with free builder slots (or the empty-board alarm holds for 30 minutes) and no planner draft was
// filed within the cooldown (30 minutes while no item is ready or releasable and slots are free, 2 hours
// otherwise), launch one headless planner session to draft up to three unreleased
// items with why and simplest only for the Lead to sharpen or close.
import type { GateRecord } from '../batch-gate.js';
import type { Cycle } from './cycle.js';
import { emptyBoardAlarmSince } from './stall-alarm.js';
import type { Work } from '../model/work.js';
import { formatAge } from '../model/duration.js';
import { briefSection } from '../model/project-memory.js';
import { percent, reworkCauses, type FlowNumbers } from '../flow-numbers.js';
import { readTestSelections, testSelectionSummary } from '../merge-writer/test-selection.js';
import { readTrialTimings, trialCriticalPath, type TrialCriticalPath } from '../merge-writer/trial-timings.js';

const plannerHoldMs = 30 * 60_000;
const plannerCooldownMs = 2 * 60 * 60_000;
const plannerRetryMs = 30 * 60_000;
const plannerMaxBackoffMs = 24 * 60 * 60_000;
const deliveredWindowMs = 7 * 24 * 60 * 60 * 1000;
const plannerKey = 'planner';
const maxPlannerDrafts = 3;
const plannerLowWater = 4;

export interface PlannerDraft {
  title: string;
  why: string;
  simplest: string;
  goal?: string;
  type?: 'feature' | 'bug' | 'chore';
  priority?: number;
}

export interface PlannerInput {
  brief: string | null;
  openTitles: string[];
  deliveredTitles?: string[];
  closedDrafts?: string[];
}

export type PlannerOutcome = { skipped: string } | { filed: string[]; result: string };

const isPlannerDraft = (item: Pick<Work, 'origin'>) => item.origin === 'planner';

const isReadyOrReleasedUnclaimed = (item: Work, now: number) =>
  item.stage !== 'done'
  && (item.owner ?? null) === null
  && (item.stage === 'ready' || item.ready)
  && !item.blocker
  && !item.hold
  && !(item.submission && !item.reworkRequested)
  && !(item.lease && Date.parse(item.lease.expiresAt) > now)
  && !(item.sessions ?? []).some(session => session.kind === 'implementation' && session.state === 'running');

/** GY-3835: open unreleased planner drafts awaiting criteria from the Lead. */
export function plannerDraftAttention(open: readonly Work[]) {
  return open
    .filter(item => item.stage !== 'done' && isPlannerDraft(item) && !item.ready && !item.criteria.length)
    .map(item => ({
      subject: item.key,
      text: `Planner draft awaiting Lead review (${item.key}): ${item.title}`,
      next: `Write criteria (mainworks master requirements ${item.key} FILE REASON) or close (mainworks master close ${item.key} REASON)`,
    }));
}

/** GY-4297: test files most often on the trial's last shard over the last 20 stored trials. */
export const plannerTrialCriticalPath = (root: string): TrialCriticalPath | null =>
  trialCriticalPath(readTrialTimings(root));

export type PlannerTestSelection = ReturnType<typeof testSelectionSummary>;

/** GY-3845: median testSelection shares over the last 20 item trials. */
export const plannerTestSelection = (root: string): PlannerTestSelection =>
  testSelectionSummary(readTestSelections(root));

const deliveredAt = (item: Pick<Work, 'delivery' | 'observation' | 'stageEnteredAt' | 'updatedAt'>) =>
  Date.parse(item.delivery?.mergedAt ?? item.observation?.mergedAt ?? item.stageEnteredAt ?? item.updatedAt);

/** GY-3845: keys and titles of items delivered in the last seven days with how long ago each merged (GY-4069), newest first. */
export function recentlyDeliveredTitles(work: readonly Work[], now: number): string[] {
  return work
    .filter(item => {
      if (item.stage !== 'done' || item.closure) return false;
      const at = deliveredAt(item);
      return Number.isFinite(at) && now - at <= deliveredWindowMs;
    })
    .sort((a, b) => deliveredAt(b) - deliveredAt(a))
    .map(item => `${item.key}: ${item.title} (merged ${formatAge(deliveredAt(item), now)} ago)`);
}

const closedAt = (item: Pick<Work, 'closure' | 'stageEnteredAt' | 'updatedAt'>) =>
  Date.parse(item.closure?.at ?? item.stageEnteredAt ?? item.updatedAt);

/** GY-3911: planner-origin drafts closed in the last seven days with their close reasons, newest first. */
export function recentlyClosedDrafts(work: readonly Work[], now: number): string[] {
  return work
    .filter(item => {
      if (!isPlannerDraft(item) || item.stage !== 'done' || !item.closure) return false;
      const at = closedAt(item);
      return Number.isFinite(at) && now - at <= deliveredWindowMs;
    })
    .sort((a, b) => closedAt(b) - closedAt(a))
    .map(item => {
      const reason = item.closure!.reason.trim();
      return reason ? `${item.key}: ${item.title} — ${reason}` : `${item.key}: ${item.title}`;
    });
}

/** Recorded main outcomes only; an affected run's absent file is not a pass. */
function mainCheck(check: string, main: GateRecord | null | undefined) {
  const results: { result: 'pass' | 'fail'; at: string }[] = [];
  for (const sweep of main?.sweeps ?? []) if (sweep.failed.includes(check)) results.push({ result: 'fail', at: sweep.at });
  for (const flake of main?.flakes ?? []) if (flake.file === check) results.push({ result: 'fail', at: flake.at }, { result: 'pass', at: flake.at });
  const failure = main?.diagnosticFailures?.[`test:${check}`];
  if (failure) results.push({ result: 'fail', at: failure.at });
  // A completed passing full diagnostic run covers the suite; a failed or thrown run does not prove this file passed.
  if (main?.diagnosticsRun?.outcome === 'passed' && main.diagnosticsAt) results.push({ result: 'pass', at: main.diagnosticsAt });
  const latest = results.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  return { scope: results.some(result => result.result === 'fail') ? 'also failed on main' : 'candidate-only',
    latest: latest ? `${latest.result} at ${latest.at}` : 'result unavailable' };
}

/** GY-4069: one window's flow block: its numbers, rework causes, and failing and flaky checks, each failing check with how long ago it last failed. */
const flowLines = (hours: number, flow: FlowNumbers | null, now: number, main?: GateRecord | null): string[] => flow
  ? [
      `${hours}-hour flow: ${flow.mergesPerHour.toFixed(1)} merges/h (${flow.merges} merges), ${flow.attemptsPerHour.toFixed(1)} attempts/h (${flow.attempts} attempts), first-pass yield ${percent(flow.firstPassYield)}, trials ${flow.trials}, flaky ${flow.flaky} (${percent(flow.flakyRate)}), reverts ${flow.reverts}.`,
      `Rework causes (${hours}h): ${reworkCauses.map(cause => `${cause}: ${flow.rework[cause] ?? 0}`).join(', ')}.`,
      ...(flow.trialFailures?.length ? [`Failing checks (${hours}h): ${flow.trialFailures.map(failing => {
        const mainResult = mainCheck(failing.check, main);
        return `${failing.check} ${failing.count}, last failed ${formatAge(failing.lastFailedAt, now)} ago, ${mainResult.scope}; newest ${failing.newest?.key ?? 'unavailable'} head ${failing.newest?.head ?? 'unavailable'} base ${failing.newest?.base ?? 'unavailable'}; latest main ${mainResult.latest}${failing.assertion ? ` (${failing.assertion})` : ''}`;
      }).join('; ')}.`] : []),
      ...(flow.flakyChecks?.length ? [`Flaky checks (${hours}h): ${flow.flakyChecks.map(flaky => `${flaky.check} ${flaky.count}${flaky.assertion ? ` (${flaky.assertion})` : ''}`).join('; ')}.`] : []),
    ]
  : [`${hours}-hour flow: unavailable.`, `Rework causes (${hours}h): unavailable.`];

export interface GrowingSourceFile {
  file: string;
  netLines: number;
}

/** GY-4288: top five source files by net line growth from `git log --no-renames --numstat --format= -- src`. */
export function parseGrowingSourceFiles(numstat: string): GrowingSourceFile[] {
  const totals = new Map<string, number>();
  for (const raw of numstat.split('\n')) {
    if (!raw.trim()) continue;
    const parts = raw.split('\t');
    if (parts.length < 3) continue;
    const [addedRaw, deletedRaw, ...rest] = parts;
    if (addedRaw === '-' || deletedRaw === '-') continue;
    const file = rest.join('\t').trim();
    const added = Number(addedRaw), deleted = Number(deletedRaw);
    if (!file || !Number.isFinite(added) || !Number.isFinite(deleted)) continue;
    totals.set(file, (totals.get(file) ?? 0) + (added - deleted));
  }
  return [...totals.entries()]
    .filter(([, netLines]) => netLines > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([file, netLines]) => ({ file, netLines }));
}

function diagnosticFailureLines(main: GateRecord | null | undefined, now: number): string[] {
  const entries = Object.entries(main?.diagnosticFailures ?? {}).sort((a, b) => a[0].localeCompare(b[0]));
  if (entries.length) {
    return entries.map(([check, failure]) =>
      `- ${check} (${failure.commit.slice(0, 12)}, ${formatAge(failure.at, now)} ago)${failure.detail ? `: ${failure.detail}` : ''}`);
  }
  if (main?.diagnosticsRun?.outcome === 'threw') {
    return [`- diagnostics run threw (${formatAge(main.diagnosticsRun.at, now)} ago)${main.diagnosticsRun.reason ? `: ${main.diagnosticsRun.reason}` : ''}`];
  }
  return [];
}

/** Builds the headless planner prompt from the product brief (including its current bets and open questions), 6-hour and 24-hour flow numbers, rework causes, testSelection shares, top growing source files, latest daily-diagnostics failures, trial critical-path test files, open items, recently delivered items and recently closed planner drafts. */
export function plannerPrompt(context: {
  brief: string | null;
  flow6h: FlowNumbers | null;
  /** GY-4069: the day's numbers, printed beside the 6-hour ones. */
  flow24h?: FlowNumbers | null;
  /** GY-4297: test files most often on the trial's last shard (from the critical-path view). */
  trialCriticalPath?: TrialCriticalPath | null;
  slowestTrialFiles?: readonly { file: string; seconds: number }[];
  /** GY-4288: the five source files that grew most in the last 7 days. */
  growingSourceFiles?: readonly GrowingSourceFile[];
  testSelection?: PlannerTestSelection;
  openTitles: readonly string[];
  deliveredTitles?: readonly string[];
  closedDrafts?: readonly string[];
  /** GY-4069: the instant the failing checks' ages are read from; now by default. */
  now?: number;
  main?: GateRecord | null;
}): string {
  const now = context.now ?? Date.now();
  const flow = [...flowLines(6, context.flow6h, now, context.main), ...flowLines(24, context.flow24h ?? null, now, context.main)];

  const bets = context.brief ? briefSection(context.brief, 'Current bets') : null;
  const openQuestions = context.brief ? briefSection(context.brief, 'Open questions') : null;
  const betsSection = bets ? ['', 'Current bets from the product brief:', bets] : [];
  const openQuestionsSection = openQuestions ? ['', 'Open questions from the product brief:', openQuestions] : [];

  const selectionLine = context.testSelection
    ? `Test selection (last ${context.testSelection.trials} trials): median ${context.testSelection.medianShareSelected} of reachable, ${context.testSelection.medianShareOfAllSelected ?? 'unavailable'} of all tests.`
    : 'Test selection: unavailable (median share of reachable and of all tests).';

  const growingSection = context.growingSourceFiles?.length
    ? [
        '',
        'Five source files that grew most in 7 days:',
        ...context.growingSourceFiles.slice(0, 5).map((entry, index) => `${index + 1}. ${entry.file} (+${entry.netLines} lines)`),
      ]
    : [];

  const diagLines = diagnosticFailureLines(context.main, now);
  const diagnosticsSection = diagLines.length
    ? ['', 'Latest daily-diagnostics failures:', ...diagLines]
    : [];

  const criticalPathSection = context.trialCriticalPath?.files.length
    ? [
        '',
        `Trial critical-path test files (most often on the last shard over the last ${context.trialCriticalPath.trials} trials):`,
        ...context.trialCriticalPath.files.slice(0, 5).map(
          (entry, index) => `${index + 1}. ${entry.file} (${entry.trials}/${context.trialCriticalPath!.trials} trials, median ${entry.medianSeconds}s)`,
        ),
      ]
    : context.slowestTrialFiles?.length
      ? [
          '',
          'Five slowest trial test files:',
          ...context.slowestTrialFiles.slice(0, 5).map((entry, index) => `${index + 1}. ${entry.file} (${entry.seconds}s)`),
        ]
      : [
          '',
          'Trial critical-path test files:',
          '(no trial critical-path data available)',
        ];

  const openSection = context.openTitles.length
    ? ['', 'Currently open items (do not duplicate):', ...context.openTitles.slice(0, 20).map(title => `- ${title}`)]
    : [];

  const deliveredSection = context.deliveredTitles?.length
    ? ['', 'Delivered in the last 7 days (do not redraft):', ...context.deliveredTitles.map(title => `- ${title}`)]
    : [];

  const closedSection = context.closedDrafts?.length
    ? ['', 'Planner drafts closed in the last 7 days (do not re-propose):', ...context.closedDrafts.map(entry => `- ${entry}`)]
    : [];

  return [
    'You are a headless planner session. Ready work is low or empty while builder slots are free.',
    'Draft at most 3 small, high-leverage work items from the product brief\'s current bets and open questions, growing source files, latest daily-diagnostics failures, 6-hour and 24-hour flow numbers, rework causes and trial critical-path test files for the Lead to sharpen and release.',
    'Draft at most one test-speed or flake item per pass; tie every other draft by name to a current bet, an open question or a growing source file.',
    'Respond with ONLY a JSON array of 0 to 3 objects. When there is no buildable work to propose, answer [] (an empty array) instead of a placeholder draft. Each object must have:',
    '- "title": short imperative title (max 200 chars)',
    '- "why": one sentence on how it helps users (max 300 chars)',
    '- "simplest": one sentence on why it is the simplest thing that works (max 300 chars)',
    '- optional "goal" (short string), "type" ("feature" | "bug" | "chore"), "priority" (0-4)',
    'Do NOT include criteria or release instructions; the Lead writes criteria and releases.',
    'For any deploy item, its criteria must prove the served SHA from the project\'s health or version route, not a merged config.',
    '',
    'Product brief:',
    context.brief?.trim() || '(no product brief recorded)',
    ...betsSection,
    ...openQuestionsSection,
    '',
    ...flow,
    selectionLine,
    ...growingSection,
    ...diagnosticsSection,
    ...criticalPathSection,
    ...openSection,
    ...deliveredSection,
    ...closedSection,
  ].join('\n');
}

const cleanText = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';

const placeholderDraftPattern =
  /\b(?:no buildable (?:work|items?)|nothing buildable|nothing to (?:build|propose|draft)|no (?:work|items?) to (?:build|propose|draft)|close this(?: draft| item)?|(?:please|just) close(?: this| it)?|(?:draft|item) (?:should|can) be closed|placeholder draft)\b/i;

const isPlaceholderDraft = (title: string, why: string) =>
  placeholderDraftPattern.test(title) || placeholderDraftPattern.test(why);

/** Parses at most three valid drafts (title, why, simplest; no criteria) from the planner session's output, dropping placeholder drafts. */
export function parsePlannerDrafts(output: string): PlannerDraft[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const bracketStart = trimmed.indexOf('[');
  const bracketEnd = trimmed.lastIndexOf(']');
  if (bracketStart >= 0 && bracketEnd > bracketStart) candidates.push(trimmed.slice(bracketStart, bracketEnd + 1));

  let parsed: unknown = null;
  for (const text of candidates) {
    try { parsed = JSON.parse(text); break; } catch { /* try next candidate */ }
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { drafts?: unknown }).drafts)
      ? (parsed as { drafts: unknown[] }).drafts
      : [];

  const drafts: PlannerDraft[] = [];
  for (const row of rows) {
    if (drafts.length >= maxPlannerDrafts) break;
    if (!row || typeof row !== 'object') continue;
    const entry = row as Record<string, unknown>;
    const title = cleanText(entry.title, 200);
    const why = cleanText(entry.why, 300);
    const simplest = cleanText(entry.simplest, 300);
    if (!title || !why || !simplest || isPlaceholderDraft(title, why)) continue;
    const goal = cleanText(entry.goal, 120);
    const type = entry.type === 'feature' || entry.type === 'bug' || entry.type === 'chore' ? entry.type : undefined;
    const priority = typeof entry.priority === 'number' && Number.isInteger(entry.priority) && entry.priority >= 0 && entry.priority <= 4 ? entry.priority : undefined;
    drafts.push({ title, why, simplest, ...(goal ? { goal } : {}), ...(type ? { type } : {}), ...(priority !== undefined ? { priority } : {}) });
  }
  return drafts;
}

/**
 * Starts one headless planner session beside the cycle when fewer than four items are ready or
 * released-and-unclaimed while builder slots are free (or the empty-board alarm has held for
 * 30 minutes) and no planner draft has been filed within the active cooldown (30 minutes while
 * no item is ready or releasable and builder slots are free, 2 hours otherwise).
 */
export function plannerStep(
  cycle: Pick<Cycle, 'config' | 'state' | 'effects' | 'snapshot' | 'clock' | 'launcher' | 'log'>,
  options?: { freeSlots?: number; releasableCount?: number },
) {
  const { config, state, effects, snapshot, clock, launcher, log } = cycle;
  const start = effects.planner;
  if (!start || config.forPerson || config.run.planner?.enabled === false || launcher.busy(plannerKey)) return;
  const alarmSince = emptyBoardAlarmSince(state);
  const emptyBoardDue = alarmSince !== null && clock - alarmSince >= plannerHoldMs;
  const running = snapshot.work.flatMap(item => item.sessions ?? []).filter(session => session.kind === 'implementation' && session.state === 'running').length;
  const freeSlots = options?.freeSlots ?? (config.workers.length - running);
  const readyCount = snapshot.work.filter(item => isReadyOrReleasedUnclaimed(item, clock)).length;
  const releasableCount = options?.releasableCount ?? snapshot.work.filter(item =>
    item.criteria.length > 0 && item.stage !== 'done' && !item.ready && !item.hold && !item.blocker && (item.owner ?? null) === null
    && item.dependencies.every(dep => snapshot.work.find(entry => entry.id === dep)?.stage === 'done')).length;
  const lowWaterDue = freeSlots > 0 && readyCount < plannerLowWater;
  if (!emptyBoardDue && !lowWaterDue) return;

  // GY-4292: on an empty board (nothing ready or releasable) with idle builders, shorten the cooldown
  // to the 30-minute hold so drafts keep pace with the line; keep the 2-hour cooldown otherwise.
  const cooldownMs = freeSlots > 0 && readyCount === 0 && releasableCount === 0 ? plannerHoldMs : plannerCooldownMs;
  const recentDraft = snapshot.work.some(item => {
    if (!isPlannerDraft(item)) return false;
    const created = Date.parse(item.createdAt);
    return Number.isFinite(created) && clock - created < cooldownMs;
  });
  if (recentDraft) return;
  if (state.planner?.filedAt && clock - Date.parse(state.planner.filedAt) < cooldownMs) return;
  if (state.planner?.nextAt && clock < Date.parse(state.planner.nextAt)) return;
  if (state.planner?.at && clock - Date.parse(state.planner.at) < plannerRetryMs) return;

  const at = new Date(clock).toISOString();
  const brief = state.projectMemory.brief?.markdown ?? null;
  const openTitles = snapshot.work.filter(item => item.stage !== 'done').map(item => `${item.key}: ${item.title}`);
  const deliveredTitles = recentlyDeliveredTitles(snapshot.work, clock);
  const closedDrafts = recentlyClosedDrafts(snapshot.work, clock);
  const priorFiledAt = state.planner?.filedAt ?? null;
  const priorFailures = state.planner?.failures ?? 0;
  state.planner = { at, filedAt: priorFiledAt, result: 'Running', failures: priorFailures, nextAt: state.planner?.nextAt ?? null };

  launcher.submit(plannerKey, [], async () => {
    let failed = false;
    const outcome = await start({ brief, openTitles, deliveredTitles, closedDrafts }).catch((error: unknown): PlannerOutcome => {
      failed = true;
      return {
        filed: [],
        result: `Failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    });
    const filed = 'filed' in outcome ? outcome.filed : [];
    const result = ('skipped' in outcome ? `Skipped: ${outcome.skipped}` : outcome.result).slice(0, 500);
    const failures = failed ? priorFailures + 1 : 0;
    const backoffMs = failed ? Math.min(plannerMaxBackoffMs, plannerCooldownMs * 2 ** Math.min(failures - 1, 10)) : 0;
    const nextAt = failed ? new Date(clock + backoffMs).toISOString() : null;
    state.planner = { at, filedAt: filed.length ? at : priorFiledAt, result, failures, nextAt };
    log(`[mainworks-master] cycle ${state.cycle}: planner ${result}`);
    await effects.persist(state).catch(() => {});
  });
}
