// Concern: GY-3835, GY-3865, GY-4292, GY-4314, GY-4591 — launch one headless planner session to draft up to three
// unreleased items (why + simplest) when ready supply is below low-water with free builder slots (or the
// empty-board alarm holds 30m) and no draft was filed within the active cooldown (30m empty-board or below low-water with no drafts awaiting criteria, 2h otherwise).
import { readFileSync, rmSync } from 'node:fs';
import type { GateRecord } from '../batch-gate.js';
import type { Cycle } from './cycle.js';
import { plannerRunRequestPath } from './state.js';
import { emptyBoardAlarmSince } from './stall-alarm.js';
import type { Work } from '../model/work.js';
import { formatAge } from '../model/duration.js';
import { briefSection } from '../model/project-memory.js';
import { percent, reworkCauses, type FlowNumbers } from '../flow-numbers.js';
import { readTestSelections, testSelectionSummary } from '../merge-writer/test-selection.js';
import { readTrialTimings, trialCriticalPath, type TrialCriticalPath } from '../merge-writer/trial-timings.js';
import { isOpenUnheld, isReadyOrReleasedUnclaimed, starvedShare, supplyLowWater } from './supply-history.js';
import { headlessRunMs } from '../headless-session.js';
import { liveRun } from '../runner/registry.js';

const minuteMs = 60_000, hourMs = 60 * minuteMs;
const plannerHoldMs = 30 * minuteMs, plannerCooldownMs = 2 * hourMs, plannerMaxBackoffMs = 24 * hourMs, deliveredWindowMs = 7 * 24 * hourMs;
const plannerKey = 'planner', maxPlannerDrafts = 3, maxSlotPlannerDrafts = 8;
const plannerBackoffMs = (failures: number) =>
  failures <= 1 ? plannerHoldMs : Math.min(plannerMaxBackoffMs, plannerCooldownMs * 2 ** Math.min(failures - 1, 10));
/** GY-4601: asks for and keeps up to min(free builder slots + 2, 8) drafts when freeSlots is given, else 3. */
export const plannerDraftLimit = (freeSlots?: number): number =>
  freeSlots === undefined || !Number.isFinite(freeSlots) ? maxPlannerDrafts : Math.min(Math.max(0, Math.floor(freeSlots)) + 2, maxSlotPlannerDrafts);

export interface PlannerDraft { title: string; why: string; simplest: string; goal?: string; type?: 'feature' | 'bug' | 'chore'; priority?: number }
export interface PlannerInput { brief: string | null; openTitles: string[]; deliveredTitles?: string[]; closedDrafts?: string[]; starvedShare6h?: number | null; starvedShare24h?: number | null; freeSlots?: number }
export type PlannerOutcome = { skipped: string } | { interrupted: string } | { filed: string[]; result: string; failed?: boolean };
export type PlannerTestSelection = ReturnType<typeof testSelectionSummary>;
export interface GrowingSourceFile { file: string; netLines: number }

const isPlannerDraft = (item: Pick<Work, 'origin'>) => item.origin === 'planner';
const isPlannerDraftAwaitingCriteria = (item: Pick<Work, 'stage' | 'origin' | 'ready' | 'criteria'>) =>
  item.stage !== 'done' && isPlannerDraft(item) && !item.ready && !item.criteria.length;
const itemLabel = (item: Pick<Work, 'key' | 'title'>) => `${item.key}: ${item.title}`;
const ago = (at: string | number, now: number) => `${formatAge(at, now)} ago`;
const note = (text?: string | null) => text ? ` (${text})` : '';

/** GY-3835: open unreleased planner drafts awaiting criteria from the Lead. */
export const plannerDraftAttention = (open: readonly Work[]) =>
  open.filter(isPlannerDraftAwaitingCriteria).map(item => ({
    subject: item.key,
    text: `Planner draft awaiting Lead review (${item.key}): ${item.title}`,
    next: `Write criteria (mainworks master requirements ${item.key} FILE REASON) or close (mainworks master close ${item.key} REASON)`,
  }));

export const plannerTrialCriticalPath = (root: string): TrialCriticalPath | null => trialCriticalPath(readTrialTimings(root));
export const plannerTestSelection = (root: string): PlannerTestSelection => testSelectionSummary(readTestSelections(root));

const recentDone = (work: readonly Work[], now: number, keep: (item: Work) => boolean, at: (item: Work) => string | null | undefined, suffix: (item: Work, parsed: number) => string) =>
  work.filter(item => item.stage === 'done' && keep(item))
    .map(item => ({ item, at: Date.parse(at(item) ?? item.stageEnteredAt ?? item.updatedAt) }))
    .filter(entry => Number.isFinite(entry.at) && now - entry.at <= deliveredWindowMs)
    .sort((a, b) => b.at - a.at)
    .map(({ item, at: parsed }) => `${itemLabel(item)}${suffix(item, parsed)}`);

/** GY-3845: keys and titles of items delivered in the last seven days with how long ago each merged (GY-4069), newest first. */
export const recentlyDeliveredTitles = (work: readonly Work[], now: number): string[] =>
  recentDone(work, now, item => !item.closure, item => item.delivery?.mergedAt ?? item.observation?.mergedAt, (_, at) => ` (merged ${ago(at, now)})`);

/** GY-3911: planner-origin drafts closed in the last seven days with their close reasons, newest first. */
export const recentlyClosedDrafts = (work: readonly Work[], now: number): string[] =>
  recentDone(work, now, item => isPlannerDraft(item) && !!item.closure, item => item.closure?.at, item => {
    const reason = item.closure!.reason.trim();
    return reason ? ` — ${reason}` : '';
  });

/** Recorded main outcomes only; an affected run's absent file is not a pass. */
function mainCheck(check: string, main: GateRecord | null | undefined) {
  const results = [
    ...(main?.sweeps ?? []).filter(s => s.failed.includes(check)).map(s => ({ result: 'fail' as const, at: s.at })),
    ...(main?.flakes ?? []).filter(f => f.file === check).flatMap(f => [{ result: 'fail' as const, at: f.at }, { result: 'pass' as const, at: f.at }]),
    ...(main?.diagnosticFailures?.[`test:${check}`] ? [{ result: 'fail' as const, at: main.diagnosticFailures[`test:${check}`]!.at }] : []),
    ...(main?.diagnosticsRun?.outcome === 'passed' && main.diagnosticsAt ? [{ result: 'pass' as const, at: main.diagnosticsAt }] : []),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const latest = results.at(-1);
  return { scope: results.some(r => r.result === 'fail') ? 'also failed on main' : 'candidate-only', latest: latest ? `${latest.result} at ${latest.at}` : 'result unavailable' };
}

const checkLine = <T>(label: string, items: readonly T[] | undefined, format: (item: T) => string) =>
  items?.length ? [`${label}: ${items.map(format).join('; ')}.`] : [];

const flowLines = (hours: number, flow: FlowNumbers | null, now: number, main?: GateRecord | null): string[] => flow
  ? [
      `${hours}-hour flow: ${flow.mergesPerHour.toFixed(1)} merges/h (${flow.merges} merges), ${flow.attemptsPerHour.toFixed(1)} attempts/h (${flow.attempts} attempts), first-pass yield ${percent(flow.firstPassYield)}, trials ${flow.trials}, flaky ${flow.flaky} (${percent(flow.flakyRate)}), reverts ${flow.reverts}, starved ${percent(flow.starvedShare ?? null)}.`,
      `Rework causes (${hours}h): ${reworkCauses.map(cause => `${cause}: ${flow.rework[cause] ?? 0}`).join(', ')}; top review reasons: ${flow.reviewReasons?.length ? flow.reviewReasons.map(r => `${r.label} (${r.count})`).join(', ') : 'none'}.`,
      ...checkLine(`Failing checks (${hours}h)`, flow.trialFailures, f => {
        const m = mainCheck(f.check, main);
        return `${f.check} ${f.count}, last failed ${ago(f.lastFailedAt, now)}, ${m.scope}; newest ${f.newest?.key ?? 'unavailable'} head ${f.newest?.head ?? 'unavailable'} base ${f.newest?.base ?? 'unavailable'}; latest main ${m.latest}${note(f.assertion)}`;
      }),
      ...checkLine(`Flaky checks (${hours}h)`, flow.flakyChecks, f => `${f.check} ${f.count}${note(f.assertion)}`),
    ]
  : [`${hours}-hour flow: unavailable.`, `Rework causes (${hours}h): unavailable.`];

/** GY-4288: top five source files by net line growth from `git log --no-renames --numstat --format= -- src`. */
export function parseGrowingSourceFiles(numstat: string): GrowingSourceFile[] {
  const totals = new Map<string, number>();
  for (const raw of numstat.split('\n')) {
    const [addedRaw, deletedRaw, ...rest] = raw.split('\t');
    const file = rest.join('\t').trim(), added = Number(addedRaw), deleted = Number(deletedRaw);
    if (!file || !addedRaw || !deletedRaw || !Number.isFinite(added) || !Number.isFinite(deleted)) continue;
    totals.set(file, (totals.get(file) ?? 0) + (added - deleted));
  }
  return [...totals.entries()].filter(([, netLines]) => netLines > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5).map(([file, netLines]) => ({ file, netLines }));
}

function diagnosticFailureLines(main: GateRecord | null | undefined, now: number): string[] {
  const entries = Object.entries(main?.diagnosticFailures ?? {}).sort((a, b) => a[0].localeCompare(b[0]));
  if (entries.length) return entries.map(([check, f]) => `${check} (${f.commit.slice(0, 12)}, ${ago(f.at, now)})${f.detail ? `: ${f.detail}` : ''}`);
  const run = main?.diagnosticsRun;
  return run?.outcome === 'threw' ? [`diagnostics run threw (${ago(run.at, now)})${run.reason ? `: ${run.reason}` : ''}`] : [];
}

const section = (heading: string, lines: readonly (string | null | undefined)[]): string[] => {
  const kept = lines.filter((line): line is string => !!line);
  return kept.length ? ['', heading, ...kept] : [];
};
const bullets = (heading: string, entries?: readonly string[]) => section(heading, (entries ?? []).map(entry => `- ${entry}`));

export interface PlannerPromptContext {
  brief: string | null;
  flow6h: FlowNumbers | null;
  flow24h?: FlowNumbers | null;
  trialCriticalPath?: TrialCriticalPath | null;
  slowestTrialFiles?: readonly { file: string; seconds: number }[];
  growingSourceFiles?: readonly GrowingSourceFile[];
  testSelection?: PlannerTestSelection;
  openTitles: readonly string[];
  deliveredTitles?: readonly string[];
  closedDrafts?: readonly string[];
  now?: number;
  main?: GateRecord | null;
  freeSlots?: number;
}

/** Builds the headless planner prompt from the product brief, flow numbers, rework causes, test selection, growing source files, diagnostics failures, critical-path files, open items, recent deliveries and closed drafts. */
export function plannerPrompt(context: PlannerPromptContext): string {
  const now = context.now ?? Date.now();
  const limit = plannerDraftLimit(context.freeSlots);
  const { brief, testSelection: selection, trialCriticalPath: path, slowestTrialFiles: slowest } = context;
  const fromBrief = (heading: string) => section(`${heading} from the product brief:`, [brief && briefSection(brief, heading)]);
  const top5 = <T>(entries: readonly T[] | undefined, line: (entry: T) => string) => (entries ?? []).slice(0, 5).map((entry, i) => `${i + 1}. ${line(entry)}`);
  const criticalPath = path?.files.length
    ? section(`Trial critical-path test files (most often on the last shard over the last ${path.trials} trials):`, top5(path.files, e => `${e.file} (${e.trials}/${path.trials} trials, median ${e.medianSeconds}s)`))
    : slowest?.length
      ? section('Five slowest trial test files:', top5(slowest, e => `${e.file} (${e.seconds}s)`))
      : section('Trial critical-path test files:', ['(no trial critical-path data available)']);
  return [
    'You are a headless planner session. Ready work is low or empty while builder slots are free.',
    `Draft at most ${limit} small, high-leverage work items from the product brief's current bets and open questions, growing source files, latest daily-diagnostics failures, 6-hour and 24-hour flow numbers, rework causes and trial critical-path test files for the Lead to sharpen and release.`,
    'Draft at most one test-speed or flake item per pass; tie every other draft by name to a current bet, an open question or a growing source file.',
    `Respond with ONLY a JSON array of 0 to ${limit} objects. When there is no buildable work to propose, answer [] (an empty array) instead of a placeholder draft. Each object must have:`,
    '- "title": short imperative title (max 200 chars)',
    '- "why": one sentence on how it helps users (max 300 chars)',
    '- "simplest": one sentence on why it is the simplest thing that works (max 300 chars)',
    '- optional "goal" (short string), "type" ("feature" | "bug" | "chore"), "priority" (0-4)',
    'Do NOT include criteria or release instructions; the Lead writes criteria and releases.',
    'For any deploy item, its criteria must prove the served SHA from the project\'s health or version route, not a merged config.',
    'For a shrink draft, name the duplicated blocks with their line counts (not file size); for a fixture-migration draft, state the number of multi-line literals and removable lines (not file counts); do not file drafts with under 30 removable lines.',
    ...section('Product brief:', [brief?.trim() || '(no product brief recorded)']),
    ...fromBrief('Current bets'),
    ...fromBrief('Open questions'),
    '',
    ...flowLines(6, context.flow6h, now, context.main),
    ...flowLines(24, context.flow24h ?? null, now, context.main),
    selection
      ? `Test selection (last ${selection.trials} trials): median ${selection.medianShareSelected} of reachable, ${selection.medianShareOfAllSelected ?? 'unavailable'} of all tests.`
      : 'Test selection: unavailable (median share of reachable and of all tests).',
    ...section('Five source files that grew most in 7 days:', top5(context.growingSourceFiles, e => `${e.file} (+${e.netLines} lines)`)),
    ...bullets('Latest daily-diagnostics failures:', diagnosticFailureLines(context.main, now)),
    ...criticalPath,
    ...bullets('Currently open items (do not duplicate):', context.openTitles.slice(0, 20)),
    ...bullets('Delivered in the last 7 days (do not redraft):', context.deliveredTitles),
    ...bullets('Planner drafts closed in the last 7 days (do not re-propose):', context.closedDrafts),
  ].join('\n');
}

const cleanText = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const placeholderDraftPattern = /\b(?:no buildable (?:work|items?)|nothing buildable|nothing to (?:build|propose|draft)|no (?:work|items?) to (?:build|propose|draft)|close this(?: draft| item)?|(?:please|just) close(?: this| it)?|(?:draft|item) (?:should|can) be closed|placeholder draft)\b/i;

function parsePlannerRows(output: string): unknown[] | undefined {
  const trimmed = output.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim();
  const start = trimmed.indexOf('['), end = trimmed.lastIndexOf(']');
  for (const text of [fenced, trimmed, start >= 0 && end > start ? trimmed.slice(start, end + 1) : '']) {
    if (!text) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      const rows = Array.isArray(parsed) ? parsed : (parsed as { drafts?: unknown } | null)?.drafts;
      return Array.isArray(rows) ? rows : undefined;
    } catch { /* try next candidate */ }
  }
  return undefined;
}

/** Parses at most plannerDraftLimit(freeSlots) valid drafts (title, why, simplest; no criteria) from the planner session's output, dropping placeholder drafts. */
export function parsePlannerDrafts(output: string, options?: { freeSlots?: number }): PlannerDraft[] {
  const limit = plannerDraftLimit(options?.freeSlots);
  const drafts: PlannerDraft[] = [];
  for (const row of parsePlannerRows(output) ?? []) {
    if (drafts.length >= limit) break;
    const entry = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    const [title, why, simplest, goal] = [cleanText(entry.title, 200), cleanText(entry.why, 300), cleanText(entry.simplest, 300), cleanText(entry.goal, 120)];
    if (!title || !why || !simplest || placeholderDraftPattern.test(title) || placeholderDraftPattern.test(why)) continue;
    const type = (['feature', 'bug', 'chore'] as const).find(kind => kind === entry.type);
    const priority = typeof entry.priority === 'number' && Number.isInteger(entry.priority) && entry.priority >= 0 && entry.priority <= 4 ? entry.priority : undefined;
    drafts.push({ title, why, simplest, ...(goal ? { goal } : {}), ...(type ? { type } : {}), ...(priority !== undefined ? { priority } : {}) });
  }
  return drafts;
}

const oneLine = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean).join(' ');
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function plannerStatedReason(output: string): string | null {
  const rows = parsePlannerRows(output);
  if (!rows) return oneLine(output).slice(0, 200) || null;
  const first = rows[0] as Record<string, unknown> | null;
  return (first && typeof first === 'object' ? cleanText(first.why, 200) || cleanText(first.title, 200) : '') || null;
}

export function plannerResult(filed: readonly string[], dropped: number, ended: { ok: boolean; output: string; failure?: string | null }, reply: string): string {
  if (filed.length) return `Filed ${filed.length} draft(s): ${filed.join(', ')}${dropped ? ` (${count(dropped, 'more proposal')} dropped as duplicates of open items)` : ''}`;
  const detail = ended.failure?.slice(0, 300) || oneLine(ended.output).slice(-300);
  const said = plannerStatedReason(reply);
  const cause = !ended.ok
    ? `the run failed${detail ? `: ${detail}` : ' without output'}`
    : dropped
      ? `${count(dropped, 'proposal')} dropped as duplicates of open items`
      : !reply.trim()
        ? 'the reply was empty'
        : said ? `no buildable work (the model said: ${said})` : 'no buildable work (the model answered [])';
  return `Filed 0 draft(s): ${cause}`;
}

function consumePlannerRunRequest(config: { credentialFile?: string }): { requestedAt: string; requestedBy: string } | null {
  if (!config.credentialFile) return null;
  const file = plannerRunRequestPath({ credentialFile: config.credentialFile });
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }
  try { rmSync(file, { force: true }); } catch { /* best-effort remove */ }
  try {
    const parsed = JSON.parse(raw) as { requestedAt?: unknown; requestedBy?: unknown };
    const requestedBy = typeof parsed.requestedBy === 'string' && parsed.requestedBy.trim() ? parsed.requestedBy.trim().slice(0, 100) : null;
    const requestedAt = typeof parsed.requestedAt === 'string' && parsed.requestedAt.trim() ? parsed.requestedAt.trim() : null;
    return requestedBy && requestedAt ? { requestedAt, requestedBy } : null;
  } catch { return null; }
}

/** Starts one headless planner session beside the cycle when supply is low or empty and cooldown allows. */
export function plannerStep(
  { config, state, effects, snapshot, clock, launcher, log }: Pick<Cycle, 'config' | 'state' | 'effects' | 'snapshot' | 'clock' | 'launcher' | 'log'>,
  options?: { freeSlots?: number; releasableCount?: number },
) {
  if (config.forPerson) return;
  const prior = state.planner;
  const finish = (at: string, filedAt: string | null, priorFailures: number, outcome: PlannerOutcome, requestedBy?: string | null) => {
    const interrupted = 'interrupted' in outcome, failed = 'failed' in outcome && !!outcome.failed, failures = interrupted ? priorFailures : failed ? priorFailures + 1 : 0;
    const result = ('skipped' in outcome ? `Skipped: ${outcome.skipped}` : interrupted ? `Interrupted: ${outcome.interrupted}` : outcome.result).slice(0, 500);
    const nextAt = failed ? new Date(clock + plannerBackoffMs(failures)).toISOString() : null;
    state.planner = { at, filedAt: 'filed' in outcome && outcome.filed.length ? at : filedAt, result, failures, nextAt, ...(requestedBy ? { requestedBy } : {}) };
    log(`[mainworks-master] cycle ${state.cycle}: planner ${result}`);
    return effects.persist(state).catch(() => {});
  };
  if (prior?.result === 'Running') {
    const expired = clock - Date.parse(prior.at) >= headlessRunMs;
    if ((!launcher.busy(plannerKey) && !liveRun(plannerKey)) || expired) {
      const mins = Math.round(headlessRunMs / minuteMs);
      if (expired) liveRun(plannerKey)?.run.cancel(`planner ran past its ${mins}-minute bound`);
      const restarted = !expired && !!prior.loopId && !!state.lock?.id && prior.loopId !== state.lock.id;
      void finish(prior.at, prior.filedAt ?? null, prior.failures ?? 0, restarted ? { interrupted: 'planner run interrupted by loop restart' } : { filed: [], failed: true, result: expired ? `Failed: planner run exceeded its ${mins}-minute time bound` : 'Failed: planner session ended without recording an outcome' }, prior.requestedBy);
      return;
    }
  }
  if (launcher.busy(plannerKey) || liveRun(plannerKey)) return;
  const runRequest = consumePlannerRunRequest(config);
  if (runRequest) {
    log(`[mainworks-master] cycle ${state.cycle}: planner run requested by ${runRequest.requestedBy}`);
    if (state.planner) state.planner = { ...state.planner, nextAt: null, requestedBy: runRequest.requestedBy };
  }
  const start = effects.planner;
  if (!start || config.run.planner?.enabled === false) return;
  const work = snapshot.work, open = work.filter(item => item.stage !== 'done'), alarmSince = emptyBoardAlarmSince(state);
  const draftsAwaiting = open.filter(isPlannerDraftAwaitingCriteria).length;
  if (draftsAwaiting >= maxPlannerDrafts) return;
  const freeSlots = options?.freeSlots ?? (config.workers.length - work.flatMap(item => item.sessions ?? []).filter(s => s.kind === 'implementation' && s.state === 'running').length);
  const readyCount = open.filter(item => isReadyOrReleasedUnclaimed(item, clock)).length;
  const doneIds = new Set(work.filter(item => item.stage === 'done').map(item => item.id));
  const releasableCount = options?.releasableCount ?? open.filter(item => item.criteria.length > 0 && isOpenUnheld(item) && !item.ready && item.dependencies.every(dep => doneIds.has(dep))).length;
  if (!(alarmSince !== null && clock - alarmSince >= plannerHoldMs) && !(freeSlots > 0 && readyCount < supplyLowWater)) return;
  const cooldownMs = freeSlots > 0 && ((readyCount === 0 && releasableCount === 0) || (readyCount + releasableCount < supplyLowWater && draftsAwaiting === 0)) ? plannerHoldMs : plannerCooldownMs;
  const since = (when: string | null | undefined) => when ? clock - Date.parse(when) : Infinity;
  if (!runRequest && (work.some(item => isPlannerDraft(item) && since(item.createdAt) < cooldownMs) || since(prior?.filedAt) < cooldownMs || since(prior?.nextAt) < 0 || (!prior?.result.startsWith('Interrupted:') && since(prior?.at) < plannerHoldMs))) return;

  const at = new Date(clock).toISOString(), priorFiledAt = state.planner?.filedAt ?? null, priorFailures = state.planner?.failures ?? 0;
  const input: PlannerInput = {
    brief: state.projectMemory.brief?.markdown ?? null, openTitles: open.map(itemLabel),
    deliveredTitles: recentlyDeliveredTitles(work, clock), closedDrafts: recentlyClosedDrafts(work, clock),
    starvedShare6h: starvedShare(state.supplyHistory, 6, clock), starvedShare24h: starvedShare(state.supplyHistory, 24, clock),
    freeSlots: Math.max(0, freeSlots),
  };
  state.planner = { at, filedAt: priorFiledAt, result: 'Running', failures: priorFailures, nextAt: state.planner?.nextAt ?? null, loopId: state.lock?.id ?? null, ...(runRequest ? { requestedBy: runRequest.requestedBy } : {}) };

  launcher.submit(plannerKey, [], async () => {
    const outcome = await start(input).catch((error: unknown): PlannerOutcome => ({ filed: [], failed: true, result: `Failed: ${error instanceof Error ? error.message : String(error)}` }));
    if (state.planner?.at === at && state.planner.result === 'Running') await finish(at, priorFiledAt, priorFailures, outcome, runRequest?.requestedBy);
  });
}
