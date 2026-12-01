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
import { isOpenUnheld, isReadyOrReleasedUnclaimed, starvedShare, supplyLowWater } from './supply-history.js';

const plannerHoldMs = 30 * 60_000;
const plannerCooldownMs = 2 * 60 * 60_000;
const plannerRetryMs = 30 * 60_000;
const plannerMaxBackoffMs = 24 * 60 * 60_000;
const deliveredWindowMs = 7 * 24 * 60 * 60 * 1000;
const plannerKey = 'planner';
const maxPlannerDrafts = 3;
const plannerLowWater = supplyLowWater;

export interface PlannerDraft { title: string; why: string; simplest: string; goal?: string; type?: 'feature' | 'bug' | 'chore'; priority?: number }

export interface PlannerInput { brief: string | null; openTitles: string[]; deliveredTitles?: string[]; closedDrafts?: string[]; starvedShare6h?: number | null; starvedShare24h?: number | null }

export type PlannerOutcome = { skipped: string } | { filed: string[]; result: string };

const isPlannerDraft = (item: Pick<Work, 'origin'>) => item.origin === 'planner';

const isPlannerDraftAwaitingCriteria = (item: Pick<Work, 'stage' | 'origin' | 'ready' | 'criteria'>) =>
  item.stage !== 'done' && isPlannerDraft(item) && !item.ready && !item.criteria.length;

const isRunningBuild = (session: NonNullable<Work['sessions']>[number]) => session.kind === 'implementation' && session.state === 'running';

/** GY-3835: open unreleased planner drafts awaiting criteria from the Lead. */
export function plannerDraftAttention(open: readonly Work[]) {
  return open
    .filter(isPlannerDraftAwaitingCriteria)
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

/** Done items matching `keep` whose `at` falls in the last seven days, newest first, rendered by `line`. */
const recentDone = (work: readonly Work[], now: number, keep: (item: Work) => boolean, at: (item: Work) => number, line: (item: Work, at: number) => string) =>
  work.filter(item => item.stage === 'done' && keep(item)).map(item => ({ item, at: at(item) }))
    .filter(entry => Number.isFinite(entry.at) && now - entry.at <= deliveredWindowMs)
    .sort((a, b) => b.at - a.at).map(entry => line(entry.item, entry.at));

/** GY-3845: keys and titles of items delivered in the last seven days with how long ago each merged (GY-4069), newest first. */
export const recentlyDeliveredTitles = (work: readonly Work[], now: number): string[] => recentDone(work, now, item => !item.closure,
  item => Date.parse(item.delivery?.mergedAt ?? item.observation?.mergedAt ?? item.stageEnteredAt ?? item.updatedAt),
  (item, at) => `${item.key}: ${item.title} (merged ${formatAge(at, now)} ago)`);

/** GY-3911: planner-origin drafts closed in the last seven days with their close reasons, newest first. */
export const recentlyClosedDrafts = (work: readonly Work[], now: number): string[] => recentDone(work, now, item => isPlannerDraft(item) && !!item.closure,
  item => Date.parse(item.closure?.at ?? item.stageEnteredAt ?? item.updatedAt),
  item => [`${item.key}: ${item.title}`, item.closure!.reason.trim()].filter(Boolean).join(' — '));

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
      `${hours}-hour flow: ${flow.mergesPerHour.toFixed(1)} merges/h (${flow.merges} merges), ${flow.attemptsPerHour.toFixed(1)} attempts/h (${flow.attempts} attempts), first-pass yield ${percent(flow.firstPassYield)}, trials ${flow.trials}, flaky ${flow.flaky} (${percent(flow.flakyRate)}), reverts ${flow.reverts}, starved ${percent(flow.starvedShare ?? null)}.`,
      `Rework causes (${hours}h): ${reworkCauses.map(cause => `${cause}: ${flow.rework[cause] ?? 0}`).join(', ')}; top review reasons: ${flow.reviewReasons?.length ? flow.reviewReasons.map(reason => `${reason.label} (${reason.count})`).join(', ') : 'none'}.`,
      ...(flow.trialFailures?.length ? [`Failing checks (${hours}h): ${flow.trialFailures.map(failing => {
        const mainResult = mainCheck(failing.check, main);
        return `${failing.check} ${failing.count}, last failed ${formatAge(failing.lastFailedAt, now)} ago, ${mainResult.scope}; newest ${failing.newest?.key ?? 'unavailable'} head ${failing.newest?.head ?? 'unavailable'} base ${failing.newest?.base ?? 'unavailable'}; latest main ${mainResult.latest}${failing.assertion ? ` (${failing.assertion})` : ''}`;
      }).join('; ')}.`] : []),
      ...(flow.flakyChecks?.length ? [`Flaky checks (${hours}h): ${flow.flakyChecks.map(flaky => `${flaky.check} ${flaky.count}${flaky.assertion ? ` (${flaky.assertion})` : ''}`).join('; ')}.`] : []),
    ]
  : [`${hours}-hour flow: unavailable.`, `Rework causes (${hours}h): unavailable.`];

export interface GrowingSourceFile { file: string; netLines: number }

/** GY-4288: top five source files by net line growth from `git log --no-renames --numstat --format= -- src`. */
export function parseGrowingSourceFiles(numstat: string): GrowingSourceFile[] {
  const totals = new Map<string, number>();
  for (const raw of numstat.split('\n')) {
    const [addedRaw, deletedRaw, ...rest] = raw.split('\t');
    const file = rest.join('\t').trim(), added = Number(addedRaw), deleted = Number(deletedRaw);
    if (!raw.trim() || !rest.length || addedRaw === '-' || deletedRaw === '-' || !file || !Number.isFinite(added) || !Number.isFinite(deleted)) continue;
    totals.set(file, (totals.get(file) ?? 0) + (added - deleted));
  }
  return [...totals.entries()].filter(([, netLines]) => netLines > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5).map(([file, netLines]) => ({ file, netLines }));
}

function diagnosticFailureLines(main: GateRecord | null | undefined, now: number): string[] {
  const entries = Object.entries(main?.diagnosticFailures ?? {}).sort((a, b) => a[0].localeCompare(b[0]));
  if (entries.length) return entries.map(([check, failure]) => `- ${check} (${failure.commit.slice(0, 12)}, ${formatAge(failure.at, now)} ago)${failure.detail ? `: ${failure.detail}` : ''}`);
  const run = main?.diagnosticsRun;
  return run?.outcome === 'threw' ? [`- diagnostics run threw (${formatAge(run.at, now)} ago)${run.reason ? `: ${run.reason}` : ''}`] : [];
}

/** A prompt section: a blank line, its heading and its non-empty lines; nothing when no line remains. */
const section = (heading: string, lines: readonly (string | null | undefined)[]): string[] => {
  const kept = lines.filter((line): line is string => !!line);
  return kept.length ? ['', heading, ...kept] : [];
};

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
  const { brief, testSelection: selection, trialCriticalPath: path, slowestTrialFiles: slowest } = context;
  const fromBrief = (heading: string) => section(`${heading} from the product brief:`, [brief && briefSection(brief, heading)]);
  const top5 = <T>(entries: readonly T[] | undefined, line: (entry: T) => string) => (entries ?? []).slice(0, 5).map((entry, index) => `${index + 1}. ${line(entry)}`);
  const bulleted = (entries: readonly string[] | undefined) => (entries ?? []).map(entry => `- ${entry}`);
  const criticalPath = path?.files.length
    ? section(`Trial critical-path test files (most often on the last shard over the last ${path.trials} trials):`, top5(path.files, entry => `${entry.file} (${entry.trials}/${path.trials} trials, median ${entry.medianSeconds}s)`))
    : section('Five slowest trial test files:', top5(slowest, entry => `${entry.file} (${entry.seconds}s)`));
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
    brief?.trim() || '(no product brief recorded)',
    ...fromBrief('Current bets'),
    ...fromBrief('Open questions'),
    '',
    ...flowLines(6, context.flow6h, now, context.main),
    ...flowLines(24, context.flow24h ?? null, now, context.main),
    selection
      ? `Test selection (last ${selection.trials} trials): median ${selection.medianShareSelected} of reachable, ${selection.medianShareOfAllSelected ?? 'unavailable'} of all tests.`
      : 'Test selection: unavailable (median share of reachable and of all tests).',
    ...section('Five source files that grew most in 7 days:', top5(context.growingSourceFiles, entry => `${entry.file} (+${entry.netLines} lines)`)),
    ...section('Latest daily-diagnostics failures:', diagnosticFailureLines(context.main, now)),
    ...(criticalPath.length ? criticalPath : ['', 'Trial critical-path test files:', '(no trial critical-path data available)']),
    ...section('Currently open items (do not duplicate):', bulleted(context.openTitles.slice(0, 20))),
    ...section('Delivered in the last 7 days (do not redraft):', bulleted(context.deliveredTitles)),
    ...section('Planner drafts closed in the last 7 days (do not re-propose):', bulleted(context.closedDrafts)),
  ].join('\n');
}

const cleanText = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';

const placeholderDraftPattern =
  /\b(?:no buildable (?:work|items?)|nothing buildable|nothing to (?:build|propose|draft)|no (?:work|items?) to (?:build|propose|draft)|close this(?: draft| item)?|(?:please|just) close(?: this| it)?|(?:draft|item) (?:should|can) be closed|placeholder draft)\b/i;

/** Parses at most three valid drafts (title, why, simplest; no criteria) from the planner session's output, dropping placeholder drafts. */
export function parsePlannerDrafts(output: string): PlannerDraft[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim();
  const start = trimmed.indexOf('['), end = trimmed.lastIndexOf(']');
  let parsed: unknown = null;
  for (const text of [fenced, trimmed, start >= 0 && end > start ? trimmed.slice(start, end + 1) : '']) {
    if (!text) continue;
    try { parsed = JSON.parse(text); break; } catch { /* try next candidate */ }
  }
  const drafts: PlannerDraft[] = [];
  const listed = Array.isArray(parsed) ? parsed : (parsed as { drafts?: unknown } | null)?.drafts;
  for (const row of Array.isArray(listed) ? listed : []) {
    if (drafts.length >= maxPlannerDrafts) break;
    const entry = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    const [title, why, simplest, goal] = [cleanText(entry.title, 200), cleanText(entry.why, 300), cleanText(entry.simplest, 300), cleanText(entry.goal, 120)];
    if (!title || !why || !simplest || placeholderDraftPattern.test(title) || placeholderDraftPattern.test(why)) continue;
    const type = (['feature', 'bug', 'chore'] as const).find(kind => kind === entry.type);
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
  const work = snapshot.work, alarmSince = emptyBoardAlarmSince(state);
  // GY-4396: count open planner drafts awaiting criteria as supply; draft no more while three or more wait.
  if (work.filter(isPlannerDraftAwaitingCriteria).length >= maxPlannerDrafts) return;
  const freeSlots = options?.freeSlots ?? (config.workers.length - work.flatMap(item => item.sessions ?? []).filter(isRunningBuild).length);
  const readyCount = work.filter(item => isReadyOrReleasedUnclaimed(item, clock)).length;
  const releasableCount = options?.releasableCount ?? work.filter(item => item.criteria.length > 0 && isOpenUnheld(item) && !item.ready
    && item.dependencies.every(dep => work.find(entry => entry.id === dep)?.stage === 'done')).length;
  if (!(alarmSince !== null && clock - alarmSince >= plannerHoldMs) && !(freeSlots > 0 && readyCount < plannerLowWater)) return;

  // GY-4292: on an empty board (nothing ready or releasable) with idle builders, shorten the cooldown
  // to the 30-minute hold so drafts keep pace with the line; keep the 2-hour cooldown otherwise.
  const cooldownMs = freeSlots > 0 && readyCount === 0 && releasableCount === 0 ? plannerHoldMs : plannerCooldownMs;
  const prior = state.planner, since = (when: string | null | undefined) => when ? clock - Date.parse(when) : Infinity;
  if (work.some(item => isPlannerDraft(item) && since(item.createdAt) < cooldownMs)) return;
  if (since(prior?.filedAt) < cooldownMs || since(prior?.nextAt) < 0 || since(prior?.at) < plannerRetryMs) return;

  const at = new Date(clock).toISOString();
  const input: PlannerInput = {
    brief: state.projectMemory.brief?.markdown ?? null,
    openTitles: work.filter(item => item.stage !== 'done').map(item => `${item.key}: ${item.title}`),
    deliveredTitles: recentlyDeliveredTitles(work, clock),
    closedDrafts: recentlyClosedDrafts(work, clock),
    starvedShare6h: starvedShare(state.supplyHistory, 6, clock),
    starvedShare24h: starvedShare(state.supplyHistory, 24, clock),
  };
  const priorFiledAt = prior?.filedAt ?? null, priorFailures = prior?.failures ?? 0;
  state.planner = { at, filedAt: priorFiledAt, result: 'Running', failures: priorFailures, nextAt: prior?.nextAt ?? null };

  launcher.submit(plannerKey, [], async () => {
    let failed = false;
    const outcome = await start(input).catch((error: unknown): PlannerOutcome => {
      failed = true;
      return { filed: [], result: `Failed: ${error instanceof Error ? error.message : String(error)}` };
    });
    const result = ('skipped' in outcome ? `Skipped: ${outcome.skipped}` : outcome.result).slice(0, 500);
    const failures = failed ? priorFailures + 1 : 0;
    const nextAt = failed ? new Date(clock + Math.min(plannerMaxBackoffMs, plannerCooldownMs * 2 ** Math.min(failures - 1, 10))).toISOString() : null;
    state.planner = { at, filedAt: 'filed' in outcome && outcome.filed.length ? at : priorFiledAt, result, failures, nextAt };
    log(`[mainworks-master] cycle ${state.cycle}: planner ${result}`);
    await effects.persist(state).catch(() => {});
  });
}
