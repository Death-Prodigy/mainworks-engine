// Concern: the batch gate on main (GY-3119). Merged work is verified together, one batch at a time,
// in the private trial container before anything serves it. Passing commits are recorded in
// .graphyard/main-gate.json; failing checks are re-run once (passes file flakes; open flaky items
// exempt without rerun), known-red checks are probed on the verified commit, and confirmed failures
// bisect by halving prefixes and revert the culprit (preferring a forward fix on newest main, GY-4337).
// A loop restart adopts the in-flight batch as cut (GY-3135). Daily diagnostics run on the verified
// commit and file items without blocking.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { cpus, hostname, loadavg } from 'node:os';
import { flakeBurstFiling, flakeBurstThreshold, type FlakeBurstMachine } from './model/flake-burst.js';
import { trialAssertionBound } from './model/merge-ledger.js';
import { basename, dirname, join } from 'node:path';
import { EnvironmentFault } from './app-environments.js';
import { formatAge } from './model/duration.js';
import type { Work } from './model.js';
import { baseStillFails, type ServeLanding } from './merge-writer/serve-revert.js';
import type { ReleaseSweep } from './merge-writer/test-selection.js';
import type { PreviewCaseRun } from './merge-writer/served-previews.js';
import { onboardingFailure, type OnboardingRun } from './onboarding-time.js';
import { TrialHeatError, trialFileTimeoutMs } from './merge-writer/trial-load.js';
import { hostCause, type HostCause } from './dispatch/host-cause.js';
import { TrialTimeoutError } from './merge-writer/trial.js';
import { stateDirectory } from './install/layout.js';

export const gateLimitMs = 45 * 60_000;
export const gateNoTestRetryMs = 15 * 60_000;
export const gateCeilingMs = 90 * 60_000;
export const diagnosticsIntervalMs = 24 * 60 * 60_000;
export const catalogBudgetMs = gateLimitMs / 2;
export const gateRunsMaxAgeMs = 7 * 24 * 60 * 60_000;

const gateRunsWindow = 5;
const revertRateWindow = 20;
const revertRateLimit = 1 / 5;
const codeSizeWindow = 30;
const dayMs = 24 * 60 * 60_000;
const filingNotesWindow = 5;
const onboardingCheck = 'onboarding:first-merge';

const short = (sha: string) => sha.slice(0, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const minutes = (ms: number) => Math.round(ms / 60_000);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const pushBounded = <T>(list: readonly T[] | undefined, items: readonly T[], limit: number) => [...(list ?? []), ...items].slice(-limit);
const stepKey = (commit: string, checks: readonly string[]) => `${commit} ${[...checks].sort().join(' ')}`;
const revertedShas = (record: Pick<GateRecord, 'merges'>) => new Set(record.merges.filter(merge => merge.reverted).map(merge => merge.sha));

/** Whether the gate's last settled outcome on `tip` was an error naming no failing test (GY-4159). */
export const gateFailedNamingNoTest = (record: Pick<GateRecord, 'lastOutcome'> | null | undefined, tip: string): boolean =>
  record?.lastOutcome?.outcome === 'error'
  && record.lastOutcome.tip?.toLowerCase() === tip.toLowerCase()
  && /naming no failing test/i.test(record.lastOutcome.reason ?? '');

/** One gate run's bound: 2x recent verified median, floored at max(45m, 1.5x catalogMs) and capped at 90m (GY-3507, GY-3523). */
export function gateBoundMs(record: Pick<GateRecord, 'verifiedRuns'> & Partial<Pick<GateRecord, 'catalogMs'>>): number {
  const runs = (record.verifiedRuns ?? []).map(run => run.ms).sort((a, b) => a - b), middle = runs.length >> 1;
  const catalog = record.catalogMs ?? 0, floor = catalog <= gateCeilingMs ? Math.max(gateLimitMs, Math.ceil(1.5 * catalog)) : gateLimitMs;
  const median = !runs.length ? 0 : runs.length % 2 ? runs[middle]! : (runs[middle - 1]! + runs[middle]!) / 2;
  return Math.min(gateCeilingMs, Math.max(floor, Math.ceil(2 * median)));
}

interface GateMerge { sha: string; item: string; reverted: boolean }
interface CodeSizeReading { day: string; commit: string; source: number; tests: number }
interface CodeSizeSummary {
  day: string;
  commit: string;
  source: number;
  tests: number;
  sourceChange: number | null;
  testsChange: number | null;
  baselineDay: string | null;
}
interface GateLastOutcome {
  tip: string | null;
  outcome: 'verified' | 'reverted' | 'timeout' | 'retry' | 'held' | 'error';
  reason: string | null;
  finishedAt: string;
  cases?: Record<string, 'pass' | 'fail'>;
}
interface ReleaseFlake { file: string; tip: string; at: string; assertion: string | null }
interface DiagnosticsRun { at: string; outcome: 'passed' | 'failed' | 'threw'; reason: string | null; shards?: CatalogShard[] }
export interface CatalogShard { host: string; cases: number; ms?: number }
interface DiagnosticFailure { commit: string; detail: string | null; at: string }
type OwnedLanding = ServeLanding & { item: Work };

function recordCodeSize(readings: readonly CodeSizeReading[] | undefined, reading: CodeSizeReading): CodeSizeReading[] {
  return [...(readings ?? []).filter(entry => entry.day !== reading.day), reading]
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-codeSizeWindow);
}

/** Latest code-base size reading and its change against seven days earlier (or the oldest reading kept). */
export function codeSizeSummary(record: Pick<GateRecord, 'codeSize'> | null): CodeSizeSummary | null {
  if (!record?.codeSize?.length) return null;
  const sorted = [...record.codeSize].sort((a, b) => a.day.localeCompare(b.day));
  const latest = sorted.at(-1)!, prior = sorted.slice(0, -1);
  const targetMs = Date.parse(`${latest.day}T00:00:00Z`) - 7 * dayMs;
  const baseline = prior.findLast(entry => Date.parse(`${entry.day}T00:00:00Z`) <= targetMs) ?? prior[0] ?? null;
  return {
    day: latest.day,
    commit: short(latest.commit),
    source: latest.source,
    tests: latest.tests,
    sourceChange: baseline ? latest.source - baseline.source : null,
    testsChange: baseline ? latest.tests - baseline.tests : null,
    baselineDay: baseline?.day ?? null,
  };
}

/** The gate's persisted state in `.graphyard/main-gate.json`. */
export interface GateRecord {
  repository: string | null;
  verified: string | null;
  verifiedAt: string | null;
  inFlight: {
    tip: string; startedAt: string; files?: string[]; checks?: string[]; results?: Record<string, string[]>;
    whole?: boolean; step?: string; progress?: string; waitedMs?: number; seenAt?: string;
    run?: { commit: string; input: string; directory: string };
  } | null;
  lastOutcome: GateLastOutcome | null;
  attempt: { recuts: number; timeouts: number };
  published?: string | null;
  releaseTagged?: string | null;
  held: { tip: string; reason: string; at: string } | null;
  results: Record<string, Record<string, boolean>>;
  merges: GateMerge[];
  reverts?: { item: string; at: string }[];
  catalogMs: number | null;
  gateRuns?: { ms: number; at: string }[];
  verifiedRuns?: { ms: number; at: string }[];
  diagnosticsAt: string | null;
  diagnosticsRun?: DiagnosticsRun;
  diagnosticsTrials?: { commit: string; input: string; directory: string }[];
  diagnosticFailures?: Record<string, DiagnosticFailure>;
  previewCases?: Record<string, PreviewCaseRun>;
  onboarding?: OnboardingRun;
  filed?: Record<string, { item: string | null; at: string }>;
  notes?: string[];
  flaky?: Record<string, { check: string; tip: string; at: string }[]>;
  flakes?: ReleaseFlake[];
  sweeps?: ReleaseSweep[];
  codeSize?: CodeSizeReading[];
  deploy?: import('./deploy-commands.js').DeployAttempt;
  at: string;
}

export const gateRecordPath = (root: string) => join(stateDirectory(root), 'main-gate.json');
export function readGateRecord(file: string): GateRecord | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as GateRecord; } catch { return null; }
}
export async function writeGateRecord(file: string, record: GateRecord) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify({ ...record, at: new Date().toISOString() }, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
}

/** At rollout, the currently served commit is the first verified commit. */
export const bootstrapGate = (repository: string | null, served: string): GateRecord => ({
  repository, verified: served, verifiedAt: new Date().toISOString(), inFlight: null, attempt: { recuts: 0, timeouts: 0 }, held: null, lastOutcome: null,
  results: {}, merges: [], catalogMs: null, diagnosticsAt: null, filed: {}, notes: [], at: new Date().toISOString(),
});

/** The reads and runs one gate goes through. */
export interface GatePorts {
  now(): number;
  fetch(): Promise<string>;
  landings(from: string, to: string): Promise<ServeLanding[]>;
  files(from: string, to: string): Promise<string[]>;
  catalog(commit: string): Promise<string[]>;
  core(commit: string): Promise<string[]>;
  run(commit: string, checks: readonly string[], files: readonly string[], timeoutMs: number, signal?: AbortSignal, onStep?: (step: string) => void): Promise<string[]>;
  waiting?(): boolean;
  without?(commit: string, reverted: readonly ServeLanding[]): Promise<string | null>;
  revert(landing: OwnedLanding, tip: string, check: string, prior?: readonly OwnedLanding[], onStep?: (step: string) => void): Promise<{ revertSha: string } | { held: string } | { retry: string; revertSha?: string }>;
  seen?: { assertions: Record<string, string>; flaked: Set<string> };
  file(input: { title: string; description: string; key: string; refile?: string }): Promise<{ item: string | null } | void>;
  faultDedup?(key: string): boolean;
  open?(item: string): boolean;
  flaky?(check: string): string | null;
  /** GY-4436: current machine load and reachability readings for flake-burst reporting. */
  machines?(): readonly FlakeBurstMachine[];
  publish?(commit: string): Promise<void>;
  codeSize?(commit: string): Promise<{ source: number; tests: number } | null>;
  checkpoint?(): Promise<void>;
  log?(line: string): void;
}

const withoutNote = (notes: readonly string[] | undefined, source: string) => (notes ?? []).filter(note => !note.startsWith(`${source}: `));
const isDiagnosticNote = (note: string) => note.startsWith('diagnostic:');
const isSkippedCaseNote = (note: string) => /: .+ bound this case; it is gone from the catalog/.test(note);

function setGateNote(record: Pick<GateRecord, 'notes'>, source: string, text: string) {
  record.notes = pushBounded(withoutNote(record.notes, source), [`${source}: ${text}`.slice(0, 200)], filingNotesWindow);
}

export function clearGateNote(record: Pick<GateRecord, 'notes'>, source: string) {
  if (record.notes?.length) record.notes = withoutNote(record.notes, source);
}

const reusedFilingKey = (error: unknown) => /Idempotency key reused with different input/.test(errorText(error));

/** Files the item owning one gate failure once per key, refiling when the recorded item is closed (GY-3147, GY-3973). */
async function fileFailure(ports: Pick<GatePorts, 'file' | 'faultDedup' | 'open'>, record: Pick<GateRecord, 'filed' | 'notes'>, at: string, input: { title: string; description: string; key: string }) {
  const recorded = record.filed?.[input.key]?.item;
  const refile = recorded && ports.open && !ports.open(recorded) ? recorded : null;
  if (!refile && !ports.faultDedup?.(input.key) && input.key in (record.filed ?? {})) { clearGateNote(record, input.key); return; }
  try {
    const filed = await ports.file(refile ? { ...input, refile } : input);
    (record.filed ??= {})[input.key] = { item: typeof filed === 'object' && filed !== null ? filed.item : null, at };
    clearGateNote(record, input.key);
  } catch (error) {
    if (reusedFilingKey(error)) { (record.filed ??= {})[input.key] = { item: null, at }; clearGateNote(record, input.key); }
    else setGateNote(record, input.key, errorText(error));
  }
}

function partitionChecks<T>(checks: readonly string[], match: (check: string) => { key: string; value: T } | null, minGroup = 1) {
  const byKey = new Map<string, { value: T; checks: string[] }>();
  for (const check of checks) {
    const hit = match(check);
    if (!hit) continue;
    const entry = byKey.get(hit.key);
    if (entry) entry.checks.push(check); else byKey.set(hit.key, { value: hit.value, checks: [check] });
  }
  const groups = [...byKey.values()].filter(group => group.checks.length >= minGroup);
  const taken = new Set(groups.flatMap(group => group.checks));
  return { groups, rest: checks.filter(check => !taken.has(check)) };
}

const hostCauseFiling = (cause: HostCause, checks: readonly string[], context: string, tail = '') => ({
  key: `host-cause:${cause.key}`,
  title: `Host cause: ${cause.key}`,
  description: `next: operator — ${cause.fix}\n\n${context} hit one host cause (${cause.key}) across ${checks.length} case${checks.length === 1 ? '' : 's'}: ${checks.join(', ')}. This is a host fault, not a code bug; do not dispatch to a worker.${tail}`,
});

/** Partitions failing checks into host-cause groups and ordinary failures, filing non-host failures first then host causes once per cause (GY-4121). */
async function fileWithHostCauses(
  ports: Pick<GatePorts, 'file' | 'faultDedup' | 'open'>,
  record: Pick<GateRecord, 'filed' | 'notes'>,
  at: () => string,
  checks: readonly string[],
  textFor: (check: string) => string,
  context: string,
  fileRest: (rest: readonly string[]) => Promise<void>,
  hostTail: (hit: readonly string[]) => string = () => '',
) {
  const { groups, rest } = partitionChecks(checks, check => { const cause = hostCause(textFor(check)); return cause ? { key: cause.key, value: cause } : null; });
  await fileRest(rest);
  for (const { value: cause, checks: hit } of groups) await fileFailure(ports, record, at(), hostCauseFiling(cause, hit, context, hostTail(hit)));
}

const sharedBuildStep = (detail: string | null | undefined): string | null => {
  if (!detail) return null;
  const match = /^(the (?:build|install) step .+?) failed(?:\s*\([^)]*\))?:/i.exec(detail.trim())
    ?? /^(the node application's `[^`]+`) failed(?:\s*\([^)]*\))?:/i.exec(detail.trim());
  return match ? match[1]!.trim() : null;
};
const sharedBuildKey = (step: string) => `diagnostic:build:${createHash('sha256').update(step).digest('hex').slice(0, 12)}`;

/** Merges filings of concurrent gate and diagnostics writers so neither resurrects the other's cleared notes. */
export function mergeFilings(latest: Pick<GateRecord, 'filed' | 'notes'> | null, mine: Pick<GateRecord, 'filed' | 'notes'>, writer: 'gate' | 'diagnostics' = 'gate'): Pick<GateRecord, 'filed' | 'notes'> {
  const own = (note: string) => (writer === 'diagnostics') === isDiagnosticNote(note);
  const kept = [...(latest?.notes ?? []).filter(note => !own(note)), ...(mine.notes ?? []).filter(own)];
  return { filed: { ...latest?.filed, ...mine.filed }, notes: [...new Set(kept)].slice(-filingNotesWindow) };
}

export type GateOutcome =
  | { outcome: 'idle' }
  | { outcome: 'verified'; tip: string; checks: string[]; flakes: string[]; knownRed: string[]; knownFlaky?: { check: string; item: string }[] }
  | { outcome: 'reverted'; tip: string; check: string; culprit: string; revertSha: string; fallback?: string }
  | { outcome: 'timeout'; tip: string; boundMs: number }
  | { outcome: 'retry'; tip: string; reason: string }
  | { outcome: 'held'; tip: string; reason: string };

class GateTimeout extends Error {}
class SwitchTip extends Error { constructor(readonly tip: string) { super(tip); } }

/** Slowest recent whole-catalog gate run within the age window, else diagnostics' catalogMs, else null. */
export function measuredCatalogMs(record: Pick<GateRecord, 'catalogMs' | 'gateRuns'>, now: number): number | null {
  const recent = (record.gateRuns ?? []).filter(run => now - Date.parse(run.at) < gateRunsMaxAgeMs).map(run => run.ms);
  return recent.length ? Math.max(...recent) : record.catalogMs;
}

/** Whether the gate runs the whole catalog: fits half the gate limit and the batch has not timed out. */
export function catalogFits(record: Pick<GateRecord, 'catalogMs' | 'gateRuns'> & Partial<Pick<GateRecord, 'attempt' | 'lastOutcome'>>, now: number) {
  if ((record.attempt?.timeouts ?? 0) > 0 || record.lastOutcome?.outcome === 'timeout') return false;
  const measured = measuredCatalogMs(record, now);
  return measured !== null && measured <= catalogBudgetMs;
}

function boundCases(record: Pick<GateRecord, 'merges'>, landings: readonly ServeLanding[]): { id: string; item: string }[] {
  const reverted = revertedShas(record);
  return landings.filter(landing => !reverted.has(landing.sha)).flatMap(landing =>
    landing.item?.criteria.flatMap(criterion => criterion.proofs.filter(proof => proof.startsWith('e2e:')).map(proof => ({ id: proof.slice(4), item: landing.item!.key }))) ?? []);
}

/** Checks one batch runs: build, E2E cases (whole catalog when it fits, else bound + core; skipping deleted bound cases with one note) and affected. */
export async function gateChecks(ports: Pick<GatePorts, 'catalog' | 'core'>, record: Pick<GateRecord, 'merges' | 'notes'>, tip: string, landings: readonly ServeLanding[], whole: boolean): Promise<string[]> {
  const catalog = await ports.catalog(tip), bound: string[] = [];
  if (record.notes?.length) record.notes = record.notes.filter(note => !isSkippedCaseNote(note));
  for (const { id, item } of boundCases(record, landings)) {
    if (catalog.includes(id)) bound.push(id);
    else setGateNote(record, id, `${item} bound this case; it is gone from the catalog, so the gate skips it`);
  }
  const cases = [...new Set([...(whole ? catalog : bound), ...await ports.core(tip)])];
  return ['build', ...cases.map(id => `e2e:${id}`), 'affected'];
}

export function gateOutcomeReason(outcome: GateOutcome): string | null {
  if (outcome.outcome === 'reverted') return `reverted ${outcome.culprit} for failing ${outcome.check}${outcome.fallback ? ` (${outcome.fallback})` : ''}`;
  if (outcome.outcome === 'timeout') return `past ${minutes(outcome.boundMs)} minutes`;
  if (outcome.outcome === 'verified' && outcome.knownFlaky?.length) return `kept the batch: ${outcome.knownFlaky.map(flaky => `${flaky.check} failed and has the open flaky item ${flaky.item}`).join('; ')}`;
  return 'reason' in outcome ? outcome.reason : null;
}

function gatedCases(flight: GateRecord['inFlight']): Record<string, 'pass' | 'fail'> | null {
  const first = flight?.checks && flight.results?.[stepKey(flight.tip, flight.checks)];
  if (!first) return null;
  const failed = first.length ? flight!.results![stepKey(flight!.tip, first)] ?? first : [];
  return Object.fromEntries(flight!.checks!.filter(check => check.startsWith('e2e:')).map(check => [check.slice(4), failed.includes(check) ? 'fail' : 'pass']));
}

/** Runs one gate from the last verified commit to main's tip (or adopts an in-flight batch), updating `record` in place. */
export function runGate(ports: GatePorts, record: GateRecord): Promise<GateOutcome> {
  const finishedAt = () => iso(ports.now());
  let keepInFlight = false;
  return gateFlight(ports, record, () => { keepInFlight = true; }).then(
    outcome => {
      const cases = gatedCases(record.inFlight);
      if (!keepInFlight) record.inFlight = null;
      if (outcome.outcome !== 'idle') record.lastOutcome = { tip: outcome.tip, outcome: outcome.outcome, reason: gateOutcomeReason(outcome), finishedAt: finishedAt(), ...(cases ? { cases } : {}) };
      return outcome;
    },
    error => {
      record.lastOutcome = { tip: record.inFlight?.tip ?? null, outcome: 'error', reason: errorText(error), finishedAt: finishedAt() };
      record.inFlight = null;
      throw error;
    });
}

async function gateFlight(ports: GatePorts, record: GateRecord, keepInFlight: () => void, overrideTip?: string, visitedTips = new Set<string>()): Promise<GateOutcome> {
  const verified = record.verified;
  if (!verified) return { outcome: 'idle' };
  const adopted = !overrideTip && record.inFlight && record.inFlight.tip !== verified ? record.inFlight : null;
  const tip = overrideTip ?? adopted?.tip ?? (await ports.fetch()).toLowerCase();
  visitedTips.add(tip);
  if (tip === verified) return { outcome: 'idle' };
  const held = record.held;
  if (held && held.tip === tip && !timeoutHold(held)) return { outcome: 'idle' };
  if (held) { record.held = null; record.attempt = { recuts: 0, timeouts: 0 }; }
  if (!adopted && gateFailedNamingNoTest(record, tip) && ports.now() - Date.parse(record.lastOutcome!.finishedAt) < gateNoTestRetryMs) return { outcome: 'idle' };
  const at = () => iso(ports.now());
  const landings = await ports.landings(verified, tip);
  const files = adopted?.files?.length ? adopted.files : await ports.files(verified, tip);
  const whole = adopted?.checks?.length ? adopted.whole ?? false : catalogFits(record, ports.now());
  const checks = adopted?.checks?.length ? adopted.checks : await gateChecks(ports, record, tip, landings, whole);
  const finished: Record<string, string[]> = adopted?.results ?? {};
  const patchFlight = (patch: Partial<NonNullable<GateRecord['inFlight']>>) => { record.inFlight = { ...record.inFlight!, ...patch }; };
  record.inFlight = adopted ? { ...adopted, files, checks, results: finished, whole } : { tip, startedAt: at(), files, checks, results: finished, whole };
  if (adopted?.seenAt) patchFlight({ seenAt: at(), waitedMs: (adopted.waitedMs ?? 0) + Math.max(0, ports.now() - Date.parse(adopted.seenAt)) });
  await ports.checkpoint?.();
  const step = async (label: string) => { patchFlight({ step: label.slice(0, 200) }); await ports.checkpoint?.(); };
  const bound = gateBoundMs(record), deadline = () => Date.parse(record.inFlight!.startedAt) + bound + (record.inFlight!.waitedMs ?? 0);
  const mainKey = stepKey(tip, checks), mainCached = mainKey in finished, mainStarted = ports.now();
  const measure = (ms: number) => { if (whole) record.gateRuns = pushBounded(record.gateRuns, [{ ms, at: at() }], gateRunsWindow); };
  const noteFlake = (file: string) => {
    if (!record.flakes?.some(flake => flake.file === file && flake.tip === tip))
      record.flakes = pushBounded(record.flakes, [{ file, tip, at: at(), assertion: ports.seen?.assertions[file] ?? null }], 200);
  };
  const run = (commit: string, runChecks: readonly string[], runFiles: readonly string[], perFile = false) => {
    const key = stepKey(commit, runChecks);
    if (key in finished) return Promise.resolve(finished[key]!);
    const left = deadline() - ports.now();
    if (left <= 0) return Promise.reject(new GateTimeout());
    let last = ports.now(), saved = last, timer: NodeJS.Timeout | undefined, testsAt: number | null = null;
    let setupMs = 0, reachedRunner = false, waitingSlot = false;
    const probe = perFile && commit === verified;
    const testFiles = runChecks.filter(check => check.startsWith('test:')).length, fileBound = trialFileTimeoutMs * testFiles;
    const onStep = probe || (perFile && testFiles) ? (line: string) => {
      waitingSlot = line.startsWith('waiting ');
      if (line === 'tests' || line.startsWith('tests:')) reachedRunner = true;
      if (testsAt === null && testFiles && line === 'tests') testsAt = ports.now();
    } : undefined;
    const tick = () => {
      const now = ports.now(), delta = Math.max(0, now - last), waiting = !!ports.waiting?.();
      patchFlight({ seenAt: iso(now), ...(waiting ? { waitedMs: (record.inFlight!.waitedMs ?? 0) + delta } : {}) });
      if (probe && !reachedRunner && !waiting && !waitingSlot) setupMs += delta;
      last = now;
      if (now - saved >= 30_000) { saved = now; void ports.checkpoint?.(); }
    };
    const stop = new AbortController();
    return Promise.race([ports.run(commit, runChecks, runFiles, left, stop.signal, onStep), new Promise<string[]>((resolve, reject) => { timer = setInterval(() => {
      tick();
      if (ports.now() > deadline()) { reject(new GateTimeout()); stop.abort(new GateTimeout()); }
      else if (probe && !reachedRunner && setupMs > trialFileTimeoutMs) { resolve([...runChecks]); stop.abort(new Error(`the verified-commit probe setup ran past the ${minutes(trialFileTimeoutMs)}-minute per-step timeout`)); }
      else if (testsAt !== null && ports.now() - testsAt > fileBound) { resolve([...runChecks]); stop.abort(new Error(`a test file ran past the ${minutes(trialFileTimeoutMs)}-minute per-file timeout`)); }
    }, 1000); })])
      .then(async failed => {
        tick();
        for (const file of ports.seen?.flaked ?? []) noteFlake(file);
        ports.seen?.flaked.clear();
        if (ports.now() > deadline()) throw new GateTimeout();
        finished[key] = failed;
        await ports.checkpoint?.();
        return failed;
      })
      .finally(() => clearInterval(timer));
  };
  const hold = (reason: string): GateOutcome => { record.held = { tip, reason, at: at() }; return { outcome: 'held', tip, reason }; };
  try {
    await step(`running ${checks.length} check(s) on ${short(tip)}`);
    const failed = await run(tip, checks, files);
    if (!mainCached) measure(ports.now() - mainStarted);
    const confirmed: string[] = [], knownRed: string[] = [], knownFlaky: { check: string; item: string }[] = [];
    let flakes: string[] = [];
    const noteFlaky = (check: string, flakyItem: string) => {
      knownFlaky.push({ check, item: flakyItem });
      const { [flakyItem]: earlier = [], ...others } = record.flaky ?? {};
      record.flaky = Object.fromEntries([...Object.entries(others), [flakyItem, pushBounded(earlier, [{ check, tip, at: at() }], filingNotesWindow)]].slice(-10));
    };
    const probe = async (probed: readonly string[]) => {
      const needed = probed.filter(check => record.results[verified]?.[check] === undefined);
      if (!needed.length) return;
      await step(`probing ${needed.join(', ')} on the verified commit`);
      const failsThere = await run(verified, needed, files, true);
      for (const check of needed) (record.results[verified] ??= {})[check] = failsThere.includes(check);
      await ports.checkpoint?.();
    };
    if (failed.length) {
      const rerun: string[] = [];
      for (const check of failed) {
        const flakyItem = ports.flaky?.(check);
        if (flakyItem) noteFlaky(check, flakyItem); else rerun.push(check);
      }
      if (rerun.length) await step(`re-running ${rerun.join(', ')}`);
      // GY-3620: test files rerun in a step of their own, so a hanging one never takes other checks' results with it.
      const testChecks = rerun.filter(check => check.startsWith('test:')), others = rerun.filter(check => !check.startsWith('test:'));
      const again = [...others.length ? await run(tip, others, files) : [], ...testChecks.length ? await run(tip, testChecks, files, true) : []];
      const seenAssertion = (check: string) => ports.seen?.assertions[check] ?? (check.startsWith('test:') ? ports.seen?.assertions[check.slice(5)] : undefined) ?? '';
      flakes = rerun.filter(check => !again.includes(check));
      for (const check of flakes) if (check.startsWith('test:')) noteFlake(check.slice(5));
      await fileWithHostCauses(ports, record, at, flakes, seenAssertion, `The batch gate on ${short(tip)}`, async rest => {
        if (rest.length >= flakeBurstThreshold) {
          const machines = ports.machines?.();
          await fileFailure(ports, record, at(), flakeBurstFiling({
            trial: `batch gate on ${short(tip)}`,
            checks: rest,
            machines: machines?.length ? machines : [{ host: hostname(), local: true, away: false, cores: cpus().length, busy: loadavg()[0] ?? null, celsius: null }],
          }));
          return;
        }
        for (const check of rest) await fileFailure(ports, record, at(), { key: `flake:${check}`, title: `Flaky check on main: ${check}`, description: `The batch gate's check ${check} failed on ${short(tip)} and passed on its re-run. Make it deterministic.` });
      });
      let outright: Set<string> | null = null;
      const mustPass = async () => outright ??= new Set(['e2e:smoke', ...(await ports.core(tip)).map(id => `e2e:${id}`), ...boundCases(record, landings).map(bound => `e2e:${bound.id}`)]);
      const probed: string[] = [];
      for (const check of again)
        if (check === 'e2e:graphyard-feature-map' || check.startsWith('test:') || (check.startsWith('e2e:') && !(await mustPass()).has(check))) probed.push(check);
      await probe(probed);
      for (const check of again) {
        if (probed.includes(check) && record.results[verified]![check]) {
          if (check === 'e2e:graphyard-feature-map') return hold(`Master fault: ${record.repository}'s real application feature check already fails on the verified commit; repair its serve and feature map before verifying this batch.`);
          knownRed.push(check);
          continue;
        }
        confirmed.push(check);
      }
      await fileWithHostCauses(ports, record, at, knownRed, seenAssertion, `The batch gate on ${short(tip)} and verified commit ${short(verified)}`, async rest => {
        for (const check of rest) await fileFailure(ports, record, at(), { key: `known-red:${check}`, title: `Known red on main: ${check}`, description: `${check.startsWith('test:') ? `The test ${check.slice(5)}` : `The E2E case ${check.slice(4)}`} fails on the verified commit ${short(verified)} and on ${short(tip)}. The batch gate exempts it until it is fixed.` });
      });
    }
    const verify = async (): Promise<GateOutcome> => {
      // Publish before the record names the commit verified: a mid-flight checkpoint writes the shared record, so readers never see a verified commit the ref does not yet carry.
      try { await ports.publish?.(tip); record.published = tip; clearGateNote(record, 'verified-ref'); } catch (error) {
        setGateNote(record, 'verified-ref', errorText(error));
      }
      const reverted = revertedShas(record);
      record.merges = pushBounded(record.merges, landings.filter(landing => landing.item && !reverted.has(landing.sha) && !record.merges.some(merge => merge.sha === landing.sha))
        .map(landing => ({ sha: landing.sha, item: landing.item!.key, reverted: false })), revertRateWindow);
      record.verifiedRuns = pushBounded(record.verifiedRuns, [{ ms: ports.now() - Date.parse(record.inFlight!.startedAt) - (record.inFlight!.waitedMs ?? 0), at: at() }], gateRunsWindow);
      record.verified = tip; record.verifiedAt = at(); record.attempt = { recuts: 0, timeouts: 0 };
      record.results = Object.fromEntries(Object.entries(record.results).filter(([commit]) => commit === tip));
      if (ports.codeSize) {
        try {
          const reading = await ports.codeSize(tip);
          if (reading) record.codeSize = recordCodeSize(record.codeSize, { day: record.verifiedAt.slice(0, 10), commit: tip, ...reading });
          clearGateNote(record, 'code-size');
        } catch (error) { setGateNote(record, 'code-size', errorText(error)); }
      }
      return { outcome: 'verified', tip, checks, flakes, knownRed, ...(knownFlaky.length ? { knownFlaky } : {}) };
    };
    const verifiedPasses = async (check: string): Promise<boolean> => { await probe([check]); return !record.results[verified]![check]; };
    const exemptFlaky = async (check: string, description: string) => {
      await fileFailure(ports, record, at(), { key: `flake:${check}`, title: `Flaky check on main: ${check}`, description });
      const flakyItem = record.filed?.[`flake:${check}`]?.item;
      if (flakyItem) noteFlaky(check, flakyItem);
    };
    record.sweeps = pushBounded((record.sweeps ?? []).filter(sweep => sweep.tip !== tip), [{
      at: at(), tip, items: landings.flatMap(landing => landing.item ? [landing.item.key] : []),
      failed: confirmed.filter(check => check.startsWith('test:')).map(check => check.slice(5)),
    }], 20);
    if (!confirmed.length) return verify();
    // GY-4337: re-check failing checks on main's newest tip before bisecting and between bisect steps.
    const checkedNewest = new Set<string>();
    const checkNewestTip = async () => {
      const latest = (await ports.fetch()).toLowerCase();
      if (latest === tip || latest === verified || visitedTips.has(latest) || checkedNewest.has(latest)) return;
      checkedNewest.add(latest);
      await step(`re-checking ${confirmed.join(', ')} on newest main ${short(latest)}`);
      const stillFailing = await run(latest, confirmed, files);
      if (!stillFailing.length) {
        ports.log?.(`Batch gate on ${short(tip)}: ${confirmed.join(', ')} passed on newest main ${short(latest)}; stopping bisect to verify ${short(latest)}`);
        throw new SwitchTip(latest);
      }
      ports.log?.(`Batch gate on ${short(tip)}: ${stillFailing.join(', ')} still failed on newest main ${short(latest)}; continuing bisect`);
    };
    await checkNewestTip();
    if (record.attempt.recuts >= 1) await probe(confirmed);
    for (const check of confirmed) {
      const reverted = revertedShas(record);
      const withItem = landings.filter((landing): landing is OwnedLanding => !!landing.item);
      const alreadyReverted = withItem.filter(landing => reverted.has(landing.sha));
      const owned = withItem.filter(landing => !reverted.has(landing.sha));
      if (record.attempt.recuts >= 1) {
        if (!(await verifiedPasses(check))) return hold(`the recut batch ${short(tip)} still fails ${check}; ${short(verified)} stays served`);
        if (!owned.length) {
          await exemptFlaky(check, `The batch gate's check ${check} passes on ${short(verified)} and still fails on ${short(tip)} with every culprit reverted. The batch gate exempts it; make it deterministic.`);
          continue;
        }
      } else if (!owned.length) {
        return hold(`${short(tip)} fails ${check} and no merged item in the batch is left to revert`);
      }
      // GY-3409: start bisect at the landing that introduced a new e2e case, and use it as revert fallback.
      const id = check.startsWith('e2e:') ? check.slice(4) : null;
      let introduced: OwnedLanding | undefined;
      if (id && !(await ports.catalog(verified)).includes(id))
        for (const landing of owned) if ((await ports.catalog(landing.sha)).includes(id)) { introduced = landing; break; }
      const bisect = async (candidates: readonly OwnedLanding[], priorReverts: readonly OwnedLanding[], tipCommit: string, testLast: boolean): Promise<OwnedLanding | null> => {
        if (!candidates.length) return null;
        await step(`bisecting ${check} over the batch's prefixes`);
        let lo = 0, hi = testLast ? candidates.length : candidates.length - 1;
        while (lo < hi) {
          const middle = (lo + hi - 1) >> 1, landing = candidates[middle]!;
          const commit = middle === candidates.length - 1 ? tipCommit
            : priorReverts.length && ports.without ? (await ports.without(landing.sha, priorReverts)) ?? landing.sha
            : landing.sha;
          if ((await run(commit, [check], files)).includes(check)) hi = middle; else lo = middle + 1;
          await checkNewestTip();
        }
        return candidates[lo] ?? null;
      };
      const pendingReverts: OwnedLanding[] = [];
      let remaining = introduced ? owned.slice(owned.indexOf(introduced)) : owned;
      let culprit = await bisect(remaining, alreadyReverted, tip, false);
      const tryRevert = async (target: OwnedLanding, label: string) => {
        await step(label);
        return ports.revert(target, tip, check, pendingReverts, line => void step(`${label}: ${line}`).catch(() => undefined));
      };
      while (culprit) {
        let revertedOut = await tryRevert(culprit, `reverting ${culprit.item.key} for ${check}`), fallback: string | undefined;
        if ('held' in revertedOut && introduced && introduced !== culprit && !pendingReverts.length) {
          fallback = `${revertedOut.held}; reverted ${introduced.item.key}, which added ${check}, instead`;
          culprit = introduced;
          revertedOut = await tryRevert(culprit, `reverting ${culprit.item.key}, which added ${check}`);
        }
        if ('held' in revertedOut) return hold(revertedOut.held);
        if ('retry' in revertedOut && revertedOut.retry === baseStillFails) {
          await checkNewestTip();
          if (!(await verifiedPasses(check))) return hold(`${short(tip)} fails ${check} on the verified commit too and its revert proved nothing`);
          pendingReverts.push(culprit);
          remaining = remaining.filter(landing => landing.sha !== culprit!.sha);
          culprit = await bisect(remaining, [...alreadyReverted, ...pendingReverts], revertedOut.revertSha ?? tip, true);
          if (!culprit) await exemptFlaky(check, `The batch gate's check ${check} failed on ${short(tip)} and still failed with its culprit reverted, while no prefix of the reverted tip failed. The batch gate exempts it; make it deterministic.`);
          continue;
        }
        if ('retry' in revertedOut) return { outcome: 'retry', tip, reason: revertedOut.retry };
        const revertedAll = [...pendingReverts, culprit];
        const revertedSet = new Set(revertedAll.map(entry => entry.sha));
        record.merges = pushBounded(record.merges.filter(merge => !revertedSet.has(merge.sha)), revertedAll.map(entry => ({ sha: entry.sha, item: entry.item.key, reverted: true })), revertRateWindow);
        record.reverts = pushBounded(record.reverts, revertedAll.map(entry => ({ item: entry.item.key, at: at() })), 50);
        record.attempt = { ...record.attempt, recuts: record.attempt.recuts + 1 };
        return { outcome: 'reverted', tip, check, culprit: revertedAll.map(entry => entry.item.key).join(', '), revertSha: revertedOut.revertSha, ...(fallback ? { fallback } : {}) };
      }
    }
    return verify();
  } catch (error) {
    if (error instanceof SwitchTip) { record.inFlight = null; return gateFlight(ports, record, keepInFlight, error.tip, visitedTips); }
    if (error instanceof EnvironmentFault) return { outcome: 'retry', tip, reason: error.message };
    if (error instanceof TrialHeatError && error.files.length) {
      const rerunChecks = [...new Set(error.files.map(file => `test:${file}`))];
      record.inFlight = mainKey in finished
        ? { tip, startedAt: at(), files, checks, results: finished, whole }
        : { tip, startedAt: at(), files, checks: rerunChecks, results: {}, whole: false };
      keepInFlight();
      return { outcome: 'retry', tip, reason: error.message };
    }
    if (!(error instanceof GateTimeout) && !(error instanceof TrialTimeoutError)) throw error;
    if (!(mainKey in finished)) measure(ports.now() - Date.parse(record.inFlight.startedAt));
    record.attempt = { ...record.attempt, timeouts: record.attempt.timeouts + 1 };
    return { outcome: 'timeout', tip, boundMs: bound };
  }
}

export type DiagnosePort = (commit: string) => Promise<{ failed: string[]; catalogMs: number; shards?: CatalogShard[]; previewCases?: PreviewCaseRun[]; onboarding?: OnboardingRun; details?: Record<string, string>; outputs?: Record<string, string[]> }>;

/** Runs scheduled daily diagnostics on the verified commit and files failures without blocking the gate. */
export async function runDiagnostics(ports: Pick<GatePorts, 'now' | 'file' | 'faultDedup' | 'open'> & { diagnose: DiagnosePort }, record: GateRecord): Promise<string[] | null> {
  const verified = record.verified;
  if (!verified || (record.diagnosticsAt && ports.now() - Date.parse(record.diagnosticsAt) < diagnosticsIntervalMs)) return null;
  const started = ports.now();
  const { failed: checks, catalogMs, shards, previewCases = [], onboarding, details: found = {}, outputs = {} } = await ports.diagnose(verified);
  const elapsed = ports.now() - started, at = iso(ports.now());
  const slowOnboarding = onboarding && onboardingFailure(onboarding), details = slowOnboarding ? { ...found, [onboardingCheck]: slowOnboarding } : found;
  const failed = [...new Set([...checks, ...previewCases.filter(run => run.verdict !== 'passed').map(run => `e2e:${run.case}`), ...(slowOnboarding ? [onboardingCheck] : [])])];
  record.diagnosticFailures = Object.fromEntries(failed.map(check => [check, { commit: verified, detail: details[check]?.slice(0, trialAssertionBound) ?? null, at }]));
  if (record.notes?.length) record.notes = record.notes.filter(note => !isDiagnosticNote(note));
  const formatOutput = (check: string) => outputs[check]?.length ? `\n\nThe last lines of its output:\n\n\`\`\`\n${outputs[check]!.join('\n').slice(-12_000)}\n\`\`\`` : '';
  const detailOf = (check: string) => record.diagnosticFailures![check]!.detail;
  await fileWithHostCauses(
    ports, record, () => at, failed,
    check => [detailOf(check) ?? '', ...(outputs[check] ?? [])].join('\n'),
    `The scheduled full run against the verified commit ${verified}`,
    async rest => {
      const { groups: buildGroups, rest: individual } = partitionChecks(rest, check => { const step = sharedBuildStep(detailOf(check)); return step ? { key: step, value: step } : null; }, 2);
      for (const check of individual) {
        const detail = detailOf(check);
        await fileFailure(ports, record, at, { key: `diagnostic:${check}`, title: `Diagnostic failure on main: ${check}`,
          description: `The scheduled full run against the verified commit ${verified} failed ${check}${detail ? `: ${detail}` : ''}. It never blocks a gate or a merge; fix it at its cause.${formatOutput(check)}` });
      }
      for (const { value: step, checks: hit } of buildGroups) {
        const first = hit[0]!, detail = detailOf(first);
        await fileFailure(ports, record, at, {
          key: sharedBuildKey(step),
          title: `Diagnostic failure on main: ${step} (${hit.length} cases)`,
          description: `The scheduled full run against the verified commit ${verified} failed at ${step}, stopping ${hit.length} cases: ${hit.join(', ')}.${detail ? ` ${detail}.` : ''} It never blocks a gate or a merge; fix it at its cause.${formatOutput(first)}`,
        });
      }
    },
    hit => `${detailOf(hit[0]!) ? ` First failure: ${detailOf(hit[0]!)}.` : ''}${formatOutput(hit[0]!)}`,
  );
  record.catalogMs = checks.length ? Math.max(catalogMs, elapsed) : catalogMs;
  record.diagnosticsAt = at;
  record.diagnosticsRun = { at, outcome: failed.length ? 'failed' : 'passed', reason: failed.length ? `${failed.length} failing: ${failed.join(', ')}`.slice(0, 500) : null, ...(shards?.length ? { shards } : {}) };
  if (previewCases.length) record.previewCases = Object.fromEntries(previewCases.map(run => [run.case, run]));
  if (onboarding) record.onboarding = onboarding;
  return failed;
}

/** Reverted items over merged items in the last 20 merges. */
export function revertRate(record: Pick<GateRecord, 'merges'> | null) {
  const merges = (record?.merges ?? []).slice(-revertRateWindow), reverted = merges.filter(merge => merge.reverted).length;
  return { reverted, merges: merges.length, rate: merges.length ? reverted / merges.length : 0 };
}

/** What master status shows of the gate. */
export function gateSummary(record: GateRecord | null) {
  if (!record) return null;
  const rate = revertRate(record);
  return {
    verified: record.verified ? short(record.verified) : null, verifiedAt: record.verifiedAt,
    inFlight: record.inFlight ? {
      tip: short(record.inFlight.tip), startedAt: record.inFlight.startedAt, step: record.inFlight.step ?? null,
      progress: record.inFlight.progress ?? null, run: record.inFlight.run ? basename(record.inFlight.run.directory) : null, waitedMs: record.inFlight.waitedMs ?? 0,
      holds: 'first claim on trial slots (up to half; merge trials keep the rest); implementation continues within heat and worker capacity limits',
    } : null,
    lastOutcome: record.lastOutcome ? { ...record.lastOutcome, tip: record.lastOutcome.tip ? short(record.lastOutcome.tip) : null } : null,
    held: record.held, revertRate: `${rate.reverted}/${rate.merges}`, diagnosticsAt: record.diagnosticsAt, diagnostics: record.diagnosticsRun ?? null, catalogMs: measuredCatalogMs(record, Date.now()),
    previewCases: Object.values(record.previewCases ?? {}).map(run => ({ ...run, commit: short(run.commit) })),
    onboarding: record.onboarding ? {
      minutes: record.onboarding.minutes, result: record.onboarding.result, at: record.onboarding.at, commit: short(record.onboarding.commit), handFixes: record.onboarding.handFixes,
      ...(record.onboarding.realBuilder ? { realBuilder: { minutes: record.onboarding.realBuilder.minutes, result: record.onboarding.realBuilder.result, at: record.onboarding.realBuilder.at, failedStep: record.onboarding.realBuilder.handFixes[0] ?? null } } : {}),
    } : null,
    diagnosticFailures: Object.entries(record.diagnosticFailures ?? {}).map(([check, failure]) => {
      const cause = failure.detail ? hostCause(failure.detail) : null, step = sharedBuildStep(failure.detail);
      return { check, ...failure, item: record.filed?.[`diagnostic:${check}`]?.item ?? (step ? record.filed?.[sharedBuildKey(step)]?.item ?? null : null) ?? (cause ? record.filed?.[`host-cause:${cause.key}`]?.item ?? null : null) };
    }),
    notes: record.notes ?? [],
    knownFlaky: Object.entries(record.flaky ?? {}).map(([item, failures]) => ({ item, check: failures.at(-1)!.check, failures: failures.length, lastTip: short(failures.at(-1)!.tip) })),
  };
}

/** The causes that wake the master: a held batch, and a revert rate above 1 in 5. */
export function gateCauses(record: GateRecord | null): { key: string; detail: string }[] {
  if (!record) return [];
  const rate = revertRate(record);
  return [
    ...(record.held ? [{ key: 'batch-gate', detail: `Batch gate held: ${record.held.reason}` }] : []),
    ...(rate.rate > revertRateLimit ? [{ key: 'revert-rate', detail: `Revert rate ${rate.reverted}/${rate.merges} over the last ${revertRateWindow} merges is above 1 in 5` }] : []),
  ];
}

/** Diagnostics that last completed over 30 hours ago are one master status attention line. */
export function diagnosticsAttention(record: Pick<GateRecord, 'diagnosticsAt' | 'diagnosticsRun'> | null, now: number): { subject: string; text: string; next: string }[] {
  if (!record?.diagnosticsAt || now - Date.parse(record.diagnosticsAt) <= 30 * 60 * 60_000) return [];
  const run = record.diagnosticsRun;
  return [{
    subject: 'the daily diagnostics',
    text: `Daily diagnostics last completed ${formatAge(record.diagnosticsAt, now)} ago${run ? `; the last run ${formatAge(run.at, now)} ago ${run.outcome}${run.reason ? `: ${run.reason}` : ''}` : ''}`,
    next: 'The loop retries each cycle: fix what the last run names',
  }];
}

export const timeoutHold = (held: GateRecord['held']): boolean => !!held && /timed out twice/.test(held.reason);

/** Any held gate is one master status attention line naming the hold, reason, and what clears it. */
export function gateHoldAttention(record: Pick<GateRecord, 'held'> | null, now: number): { subject: string; text: string; next: string }[] {
  const held = record?.held;
  if (!held) return [];
  return [{
    subject: 'the batch gate',
    text: `The batch gate is held on ${short(held.tip)} (for ${formatAge(held.at, now)}): ${held.reason}`,
    next: timeoutHold(held)
      ? 'A timeout is the host, not the change: the gate retries on the newest main within one cycle'
      : 'The hold clears when a merge moves main off the held tip: repair what the reason names',
  }];
}

/** The commit the deploy watch serves for `owner`: the verified one, or null when no gate record matches. */
export function servedVerified(file: string, owner: string | null): string | null {
  const record = readGateRecord(file);
  return record && owner && record.repository?.toLowerCase() === owner.toLowerCase() ? record.verified : null;
}
