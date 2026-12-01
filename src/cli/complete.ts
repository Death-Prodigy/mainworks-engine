import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { type CliCommand } from './registry.js';
import { checkoutRoot } from './context.js';
import { checkRelativeImports } from './relative-imports.js';
import { changeBase, selfVerification } from './verify.js';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { leadingProof } from '../model/flake-ledger.js';
import { trialTimeoutMinutes } from '../master/merge-writer-settings.js';
import { workerFastGates, workerFastGatesPresent } from '../master/worker-fast-gates.js';
import { criterionProofs, e2eProofsOf, featureCaseFailure, proofTestFiles, requiredProofFailure, trialFailureReason } from '../merge-writer/executor.js';
import { trialHomeVariables, trialTemporaryMode, trialTemporaryVariables } from '../merge-writer/trial.js';
import { setting } from '../setting.js';
import { stateDirectory } from '../install/layout.js';
import { foreignAuthor, type CheckInOwner } from '../check-in-author.js';
import { parseCase, parseStepFile } from '../e2e/case.js';
import { extractChangedAssertions, validateAssertionRulings } from '../model/changed-assertions.js';

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const retryBoundText = (ms: number) => ms % 60_000 === 0 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`;

type RetryHooks = { now?: () => number; sleep?: (ms: number) => Promise<unknown>; report?: (text: string) => void };
/** Shared retry loop for submission bounds: `plan` returns null to rethrow, else `{ wait, maxWaitMs, line, expired }`. */
async function retrySubmit<T>(
  submit: () => Promise<T>,
  hooks: RetryHooks,
  plan: (error: unknown, attempt: number, now: number) => { wait: number; maxWaitMs: number; line: string; expired: string } | null,
  answered?: (attempt: number) => string,
): Promise<T> {
  const now = hooks.now ?? Date.now, sleep = hooks.sleep ?? delay, report = hooks.report ?? (text => console.error(text));
  const started = now();
  for (let attempt = 1; ; attempt++) {
    try {
      const submitted = await submit();
      if (attempt > 1 && answered) report(answered(attempt));
      return submitted;
    } catch (error) {
      const at = now(), step = plan(error, attempt, at);
      if (!step) throw error;
      if (at - started + step.wait > step.maxWaitMs) throw Object.assign(new Error(step.expired), { cause: error });
      report(step.line);
      await sleep(step.wait);
    }
  }
}

/** Retry submission across a GitHub rate-limit pause until reset, bounded by `pauseRetry`. */
const pauseRetry = { maxWaitMs: 20 * 60_000, maxAttempts: 6, marginMs: 2_000, unnamedWaitMs: 60_000 };
function submitThroughPause<T>(submit: () => Promise<T>): Promise<T> {
  return retrySubmit(submit, {}, (error, attempt, now) => {
    const text = messageOf(error);
    if (!/GitHub requests paused|requests paused until/.test(text) || attempt >= pauseRetry.maxAttempts) return null;
    const at = text.match(/paused until (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/)?.[1], parsed = at ? new Date(at) : null;
    const reset = parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
    const wait = reset ? Math.max(0, reset.getTime() - now) + pauseRetry.marginMs : pauseRetry.unnamedWaitMs;
    return {
      wait, maxWaitMs: pauseRetry.maxWaitMs,
      expired: `${text} (complete waits at most ${retryBoundText(pauseRetry.maxWaitMs)} for a GitHub request pause; submit again after the reset)`,
      line: `GitHub requests are paused${reset ? ` until ${reset.toISOString()}` : ''}; complete submits again in ${Math.ceil(wait / 1000)}s (attempt ${attempt + 1} of at most ${pauseRetry.maxAttempts})`,
    };
  });
}

const submitRetry = { totalMs: 10 * 60_000, pauseMs: 2_000 };
/** Whether a submission failure is the control plane not answering, never a `confirmedRefusal`. */
export function unansweredSubmit(error: unknown): boolean {
  if (!error || typeof error !== 'object' || (error as { confirmedRefusal?: unknown }).confirmedRefusal) return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  const text = typeof message === 'string' ? message : '';
  return /^(?:fetch failed|terminated)$/.test(text) || /Control plane unreachable at|operation was aborted due to timeout|socket hang up|ECONNRESET/.test(text);
}

/** Resend the same idempotent submission while the control plane does not answer, up to `totalMs`. */
export function submitUntilAnswered<T>(submit: () => Promise<T>, options: Partial<typeof submitRetry> & RetryHooks = {}): Promise<T> {
  const bounds = { ...submitRetry, ...options };
  return retrySubmit(submit, options, (error, attempt) => {
    if (!unansweredSubmit(error)) return null;
    const reason = messageOf(error);
    return {
      wait: bounds.pauseMs, maxWaitMs: bounds.totalMs,
      expired: `${reason} (complete keeps sending the same head under the same idempotency key for at most ${retryBoundText(bounds.totalMs)}; nothing was duplicated, so run complete again once the control plane answers)`,
      line: `the control plane has not answered the submission (${reason}); complete sends the same head under the same idempotency key again in ${Math.round(bounds.pauseMs / 1000)}s (retry ${attempt + 1}, at most ${retryBoundText(bounds.totalMs)} in total)`,
    };
  }, attempt => `the control plane answered retry ${attempt}: the submission was already recorded — one idempotency key, so one submission`);
}

/** The commit the worktree at `root` has checked out, for `--head` with no SHA. */
export function worktreeHead(root: string): string {
  const result = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`complete --head could not read the worktree's HEAD: ${result.stderr.trim() || result.error?.message || `git exited ${result.status}`}`);
  return result.stdout.trim();
}

/** Validate `complete GY-N EPOCH [--head [SHA]]` arguments before touching any worktree or control plane. */
export function completeArgs(args: readonly string[]): { epoch: number; head?: string } {
  const rest: string[] = []; let head: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--head') { const next = args[index + 1]; if (next !== undefined && !next.startsWith('-')) { head = next; index++; } else head = undefined; continue; }
    if (argument.startsWith('--head=')) { head = argument.slice('--head='.length); continue; }
    rest.push(argument);
  }
  const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
  if (positionals[1] !== undefined) throw new Error(`complete submits a commit, never a pull request number: drop ${positionals[1]} and run complete GY-N EPOCH --head [SHA]`);
  return { epoch: Number(positionals[0]), head };
}

export function completionBody(args: readonly string[], headOf: () => string): { epoch: number; head: string } {
  const { epoch, head } = completeArgs(args);
  const sha = (head ?? headOf()).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`--head takes a 40-hex commit, or none for the worktree's HEAD; ${JSON.stringify(sha)} is neither`);
  return { epoch, head: sha };
}

/** Failing test files named by the item's latest merge-writer refusal (`trial failed: tests ...`), filtered to existing files under `root`. */
const testFilePath = /^tests\/[\w./-]+$/;
export function trialFailureTests(refusal: { kind: string; reason: string } | null | undefined, root?: string): string[] {
  const prefix = 'trial failed: tests ';
  if (refusal?.kind !== 'merge' || !refusal.reason.startsWith(prefix)) return [];
  const files = new Set<string>();
  for (const entry of (refusal.reason.split('\n')[0] ?? '').slice(prefix.length).split(',')) {
    const path = (entry.split(': ')[0] ?? '').trim();
    if (testFilePath.test(path) && (!root || existsSync(join(root, path)))) files.add(path);
  }
  return [...files];
}

/** Shared deadline budget for the whole pre-submit rerun (first run, retry, and base comparison). */
export const rerunBound = { ms: trialTimeoutMinutes * 60_000 };
const boundText = (ms: number) => ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`;

/** Command that runs only `files` in `root`, via Mainworks's runner or `node --test` (with tsx when installed). */
export function rerunCommand(root: string, files: readonly string[]): [string, string[]] {
  if (existsSync(join(root, 'tests', 'helpers', 'run-tests.ts'))) return [process.execPath, ['--import', 'tsx', 'tests/helpers/run-tests.ts', ...files]];
  let tsx = true;
  try { createRequire(join(root, 'package.json')).resolve('tsx'); } catch { tsx = false; }
  return [process.execPath, [...(tsx ? ['--import', 'tsx'] : []), '--test', ...files]];
}

/** Re-run `files` in `root` inside an isolated temp/home scratch dir and process group, bounded by `deadline`. */
export async function rerunTrialFiles(root: string, files: readonly string[], run: ChildRun = defaultChildRun, deadline = Date.now() + rerunBound.ms): Promise<{ ok: boolean; output: string; timedOut?: true }> {
  const [command, args] = rerunCommand(root, files);
  let scratch: string | undefined;
  try {
    // Use /var/tmp when writable (durable short paths outside checkout), falling back to os.tmpdir().
    scratch = await mkdtemp('/var/tmp/gy-r').catch(() => mkdtemp(join(tmpdir(), 'gy-r')));
    const home = join(scratch, 'home'), temporary = join(scratch, 'tmp');
    await mkdir(home); await mkdir(temporary); await chmod(temporary, trialTemporaryMode);
    const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
    const env = { ...inherited, ...trialHomeVariables(home), ...trialTemporaryVariables(temporary),
      PATH: [dirname(process.execPath), inherited.PATH].filter(Boolean).join(delimiter) };
    return { ok: true, output: await run(command, args, { cwd: root, env, timeoutMs: Math.max(1, deadline - Date.now()), group: true }) };
  } catch (error: any) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}` || messageOf(error);
    return error?.timedOut ? { ok: false, output, timedOut: true } : { ok: false, output };
  } finally { if (scratch) await rm(scratch, { recursive: true, force: true }); }
}

/** One failing case a rerun's output names: the case, where the run locates it, and the timing the runner reported. */
export interface RerunCase { case: string; file: string | null; line: number | null; durationMs: number | null }

const rerunTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z? ?/;
// eslint-disable-next-line no-control-regex
const rerunAnsi = /\u001b\[[0-9;]*m/g;
const specFailure = /^\s*✖ (.+?) \((\d+(?:\.\d+)?)m?s\)(?:\s+#.*)?$/;
const tapFailure = /^\s*not ok \d+ - (.+?)(\s+#\s+(?:TODO|SKIP)\b.*)?$/i;
const fileLevelFailure = /^tests\/[\w./-]+\.test\.ts$/;
const testAtLine = /^\s*test at (\S+):(\d+):\d+/;
const stackFrame = /\(([^()\s]+):(\d+):\d+\)/;
const cleanLines = (output: string) => output.split('\n').map(raw => raw.replace(rerunTimestamp, '').replace(rerunAnsi, ''));
const failureMarker = (line: string): { name: string; durationMs: number | null } | null => {
  const spec = specFailure.exec(line), tap = spec ? null : tapFailure.exec(line);
  const name = (spec?.[1] ?? (tap && !tap[2] ? tap[1] : null))?.trim() ?? null;
  if (!name || name.length > 500 || fileLevelFailure.test(name)) return null;
  return { name, durationMs: spec ? Math.round(Number(spec[2]!)) : null };
};
export const locateRerunCase = (found: RerunCase) => `${found.case}${found.file ? ` at ${found.file}:${found.line}` : ''}`;

/** Parse failing cases and their file/line locations from node/TAP runner output. */
export function rerunFailingCases(output: string, files: readonly string[]): RerunCase[] {
  const lines = cleanLines(output);
  const cases: RerunCase[] = [], byName = new Map<string, RerunCase>();
  let current: RerunCase | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = failureMarker(line);
    if (marker) {
      current = byName.get(marker.name) ?? { case: marker.name, file: null, line: null, durationMs: marker.durationMs };
      if (!byName.has(marker.name)) { cases.push(current); byName.set(marker.name, current); }
      continue;
    }
    const at = testAtLine.exec(line), frame = at ? null : stackFrame.exec(line);
    const file = at ? (files.includes(at[1]!) ? at[1]! : undefined)
      : frame ? files.find(candidate => { const path = frame[1]!.replace(/^file:\/\//, ''); return path === candidate || path.endsWith(`/${candidate}`); })
        : undefined;
    if (!file) continue;
    const below = failureMarker(lines[index + 1] ?? '');
    const located = (below ? byName.get(below.name) : null) ?? current;
    if (located && located.file === null) { located.file = file; located.line = Number((at ?? frame)![2]); }
  }
  return cases;
}

/** Extract `base` to a scratch tree with this worktree's `node_modules` linked in and run `files` there. */
export async function rerunBaseFiles(root: string, base: string, files: readonly string[], run: ChildRun = defaultChildRun, deadline = Date.now() + rerunBound.ms): Promise<{ ok: boolean; output: string } | null> {
  let scratch: string;
  try { await mkdir(join(stateDirectory(root), 'verify'), { recursive: true }); scratch = await mkdtemp(join(stateDirectory(root), 'verify', 'rerun-')); } catch { return null; }
  const tree = join(scratch, 'tree');
  try {
    await mkdir(tree);
    const extract = spawnSync('sh', ['-c', 'git archive --format=tar "$1" | tar -x -C "$2"', 'sh', base, tree], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
    if (extract.status !== 0 || extract.error) return null;
    try { await symlink(await realpath(join(root, 'node_modules')), join(tree, 'node_modules')); } catch { /* no dependencies installed */ }
    return await rerunTrialFiles(tree, files, run, deadline);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

const ownProofs = (work: { criteria?: { proofs?: readonly string[] }[] }) => new Set((work.criteria ?? []).flatMap(criterion => criterion.proofs ?? []));

export interface RerunNote { note: string; output: string }
const rerunNote = (reason: string, output: string): RerunNote => ({ note: `pre-submit rerun could not judge: ${reason}`.slice(0, 500), output: output.trimEnd().split('\n').slice(-20).join('\n').slice(-20000) });
const judged = (rerun: { ok: boolean; output: string; timedOut?: true }, files: readonly string[], what: string): { cases: RerunCase[]; note?: RerunNote } => {
  if (rerun.timedOut) return { cases: [], note: rerunNote(`${what} exceeded ${boundText(rerunBound.ms)} and was killed`, rerun.output) };
  const cases = rerunFailingCases(rerun.output, files);
  if (!rerun.ok && !cases.length) {
    const why = rerun.output.split('\n').map(line => line.trim()).find(line => /error/i.test(line) || /\bE[A-Z]{4,}\b/.test(line));
    return { cases: [], note: rerunNote(`${what} failed without naming a failing case${why ? `: ${why}` : ''}`, rerun.output) };
  }
  return { cases };
};

/**
 * Judge a failing pre-submit rerun: refuse immediately on own-proof failures; retry outside cases
 * once on head then on base to classify flakes vs base failures vs head-only regressions; record
 * rerun faults as a note rather than refusing.
 */
export async function judgeRerun(root: string, work: { key: string; criteria?: { proofs?: readonly string[] }[]; mergeLedger?: { baseTip?: string | null } | null }, failing: readonly string[], rerun: { ok: boolean; output: string; timedOut?: true }, run: ChildRun = defaultChildRun, deadline = Date.now() + rerunBound.ms): Promise<{ flaked: RerunCase[]; baseFailures: RerunCase[]; note?: RerunNote }> {
  const withNote = (note: RerunNote, flaked: RerunCase[] = []) => ({ flaked, baseFailures: [] as RerunCase[], note });
  const tail = (output: string) => output.trimEnd().slice(-4000);
  const first = judged(rerun, failing, `the rerun of ${failing.join(', ')}`);
  if (first.note) return withNote(first.note);
  const proofs = ownProofs(work);
  const outside = first.cases.filter(found => { const proof = leadingProof(found.case); return !proof || !proofs.has(proof); });
  if (outside.length < first.cases.length)
    throw new Error(`complete refused: the merge trial's failing tests still fail on this head: ${first.cases.map(locateRerunCase).join(', ')}:\n${tail(rerun.output)}`);
  const retryFiles = outside.every(found => found.file) ? [...new Set(outside.map(found => found.file!))] : [...failing];
  const retryRun = await rerunTrialFiles(root, retryFiles, run, deadline);
  const retry = judged(retryRun, retryFiles, `the retry of ${retryFiles.join(', ')}`);
  if (retry.note) return withNote(retry.note);
  const retryNames = new Set(retry.cases.map(entry => entry.case));
  const flaked = outside.filter(found => !retryNames.has(found.case));
  const still = outside.filter(found => retryNames.has(found.case));
  if (!still.length) return { flaked, baseFailures: [] };
  const base = typeof work.mergeLedger?.baseTip === 'string' && /^[0-9a-f]{40}$/.test(work.mergeLedger.baseTip) ? work.mergeLedger.baseTip.toLowerCase() : changeBase(root);
  if (!base) return withNote(rerunNote('the base to compare the failing cases against could not be resolved here', retryRun.output), flaked);
  const onBase = await rerunBaseFiles(root, base, retryFiles, run, deadline);
  if (!onBase) return withNote(rerunNote(`the base ${base.slice(0, 12)} could not be run to compare`, retryRun.output), flaked);
  const baseRun = judged(onBase, retryFiles, `the base run of ${retryFiles.join(', ')}`);
  if (baseRun.note) return withNote(baseRun.note, flaked);
  const baseNames = new Set(baseRun.cases.map(entry => entry.case));
  const headOnly = still.filter(found => !baseNames.has(found.case));
  if (headOnly.length) throw new Error(`complete refused: ${headOnly.map(locateRerunCase).join(', ')} ${headOnly.length === 1 ? 'fails' : 'fail'} on this head again and ${headOnly.length === 1 ? 'passes' : 'pass'} on the base ${base.slice(0, 12)}:\n${tail(retryRun.output)}`);
  return { flaked, baseFailures: still };
}

/** Run the refused trial files inside the caller's private checkout. */
export async function completionRerun(root: string, work: any) {
  const failing = trialFailureTests(work.mergeLedger?.refusal, root);
  if (!failing.length) return { flaked: [] as RerunCase[], baseFailures: [] as RerunCase[] };
  console.error(`complete re-runs the merge trial's failing tests on this head before submitting: ${failing.join(', ')}`);
  const deadline = Date.now() + rerunBound.ms;
  const first = await rerunTrialFiles(root, failing, defaultChildRun, deadline);
  const rerun: { flaked: RerunCase[]; baseFailures: RerunCase[]; note?: RerunNote } = first.ok
    ? { flaked: [], baseFailures: [] }
    : await judgeRerun(root, work, failing, first, defaultChildRun, deadline);
  if (rerun.note) console.error(rerun.note.note);
  if (rerun.flaked.length) console.error(`complete records the flaked ${rerun.flaked.map(locateRerunCase).join(', ')} on ${work.key}'s history`);
  if (rerun.baseFailures.length) console.error(`complete records the base failures ${rerun.baseFailures.map(locateRerunCase).join(', ')} on ${work.key}'s history`);
  return rerun;
}

export interface CompletePreflightOptions {
  /** Base branch to look up under `refs/remotes/origin/<baseBranch>`; defaults to `main` (else `origin/HEAD`). */
  baseBranch?: string;
  /** Child runner for git and fast-gate invocations; defaults to `defaultChildRun`. */
  run?: ChildRun;
  /** Install's recorded owner; when given, every commit the head adds over the base must be authored by them. */
  owner?: CheckInOwner;
  /** Owner in force when the attempt was claimed; commits authored with it are accepted too. */
  claimOwner?: CheckInOwner | null;
}

const fullSha = /^[0-9a-f]{40}$/i;
type Git = (args: string[]) => Promise<string>;
const showFile = (git: Git, rev: string, path: string) => git(['show', `${rev}:${path}`]).catch(() => '');
const nameStatus = (out: string) => out.split('\n').filter(line => line.trim()).map(line => line.trim().split('\t') as [string, string]).filter(([, path]) => Boolean(path));
const changedFiles = async (git: Git, from: string | null, to: string) =>
  nameStatus(await git(from ? ['diff', '--name-status', '--no-renames', from, to] : ['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', '--root', to]));

async function fetchedBaseTip(git: Git, baseBranch?: string): Promise<string | null> {
  const candidates = baseBranch ? [`refs/remotes/origin/${baseBranch}`] : ['refs/remotes/origin/main', 'refs/remotes/origin/HEAD'];
  for (const ref of candidates) {
    try {
      const sha = String(await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim().toLowerCase();
      if (fullSha.test(sha)) return sha;
    } catch { /* ref not present */ }
  }
  return null;
}

/** Fast static rule test files the trial always adds. */
const staticRuleTests = [
  'tests/architecture.test.ts',
  'tests/architecture-pinned.test.ts',
  'tests/barrel-imports.test.ts',
  'tests/import-cycles.test.ts',
  'tests/no-old-name.test.ts',
  'tests/knip-clean.test.ts',
  'tests/owner-asks-only-for-passwords-money-credentials.test.ts',
] as const;

/** First failing detail line from a static-rule test run: an offending `path:line:...` line, else the first assertion/error line. */
function firstFailingLine(output: string): string | null {
  const cleaned = cleanLines(output).map(line => line.trim());
  const slice = cleaned.slice(Math.max(0, cleaned.findIndex(line => failureMarker(line) !== null)));
  for (const line of slice) {
    const match = /^[-+]?\s*['"]?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+:\d+:[^'"]*)/.exec(line);
    if (match && !match[1]!.startsWith('node:')) return match[1]!.trim();
  }
  return slice.find(line => /^(?:AssertionError\b|Error:|\+ |actual:)/.test(line)) ?? slice.find(line => line && !failureMarker(line)) ?? null;
}

/** Run rule test files as the trial would, returning the trial's refusal for a failing run, else null. */
async function ruleTestFailure(root: string, files: readonly string[], run: ChildRun, detailLine: boolean): Promise<string | null> {
  if (!files.length) return null;
  const result = await rerunTrialFiles(root, files, run);
  if (result.ok) return null;
  const cases = rerunFailingCases(result.output, files);
  const failed = [...new Set(cases.map(entry => entry.file).filter((file): file is string => Boolean(file)))];
  const failingCase = (detailLine ? firstFailingLine(result.output) : null) ?? (cases[0] ? locateRerunCase(cases[0]) : undefined);
  return trialFailureReason({ run: { build: 'pass', tests: { passed: 0, failed: failed.length ? failed : [...files], files: files.length }, failingCase, timedOut: result.timedOut, logTail: result.output } });
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ruledPath = (path: string, words: string, messages: string) => new RegExp(`(?:^|[^\\w./-])${escapeRegex(path)}\\s*(?:[-–—:]\\s*)?(?:${words})\\b`, 'i').test(messages);
const commandCall = '(?:mainworks|\\$?\\{[^}]*(?:COMMAND_NAME|cli|cliPath)[^}]*\\})\\s+';
const commandCallPattern = new RegExp(`${commandCall}([a-z][a-z0-9-]{2,})(?=[:\\s'"\`/<]|$)`, 'g');
const commandFor = (name: string) => new RegExp(`${commandCall}${escapeRegex(name)}(?=[:\\s'"\`/<]|$)`);
const siblingSweepScope = /^(?:src|web|docs)\//;

/** Detect CLI command renames (`mainworks OLD` -> `mainworks NEW`) in non-test diff hunks. */
function detectCommandRenames(diff: string): { from: string; to: string }[] {
  const renames = new Map<string, { from: string; to: string }>();
  let inScope = false, removed = new Set<string>(), added = new Set<string>();
  const flush = () => {
    const removedOnly = [...removed].filter(cmd => !added.has(cmd)), addedOnly = [...added].filter(cmd => !removed.has(cmd));
    if (inScope && removedOnly.length === 1 && addedOnly.length === 1) renames.set(`${removedOnly[0]}->${addedOnly[0]}`, { from: removedOnly[0]!, to: addedOnly[0]! });
    removed = new Set<string>(); added = new Set<string>();
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { flush(); inScope = false; continue; }
    if (line.startsWith('+++ b/')) { inScope = siblingSweepScope.test(line.slice(6)); continue; }
    if (line.startsWith('@@ ')) { flush(); continue; }
    const target = !inScope ? null : line.startsWith('-') && !line.startsWith('---') ? removed : line.startsWith('+') && !line.startsWith('+++') ? added : null;
    if (target) for (const match of line.slice(1).matchAll(commandCallPattern)) target.add(match[1]!);
  }
  flush();
  return [...renames.values()];
}

/** Refuse untouched sibling callers/surfaces under `src/`, `web/`, `docs/` when a head renames a CLI command. */
async function validateSiblingCommandSweep(git: Git, head: string, diff: string, commitMessages: string): Promise<string | null> {
  for (const { from, to } of detectCommandRenames(diff)) {
    let grepOut = '';
    try { grepOut = await git(['grep', '-n', '-I', '-F', from, head, '--', 'src', 'web', 'docs']); }
    catch { continue; }
    const oldPattern = commandFor(from), newPattern = commandFor(to);
    const firstByFile = new Map<string, string>();
    for (const raw of grepOut.split('\n')) {
      if (!raw.startsWith(`${head}:`)) continue;
      const [, path, lineNo, text] = /^([^:]*):([^:]*):(.*)$/s.exec(raw.slice(head.length + 1)) ?? [];
      if (path !== undefined && !firstByFile.has(path) && oldPattern.test(text!)) firstByFile.set(path, `${path}:${lineNo}: ${text!.trim()}`);
    }
    const missed: string[] = [];
    for (const [path, detail] of firstByFile) {
      if (ruledPath(path, 'out\\s+of\\s+scope|kept\\s+old\\s+command', commitMessages)) continue;
      if (!newPattern.test(await showFile(git, head, path))) missed.push(detail);
    }
    if (missed.length) {
      return `complete refused: this head renames command \`${from}\` to \`${to}\`, but untouched sibling files still reference \`${from}\`:\n`
        + missed.join('\n')
        + `\nUpdate each sibling caller/surface (or keep the alias alongside \`${to}\`), or add a line "PATH — out of scope: WHY" for each intentionally untouched file to a commit message, then complete again.`;
    }
  }
  return null;
}

const trialAbsentBinaryCall = /\blocalTransport\s*\(|\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(\s*['"`](?:docker|mise)\b|['"`]mise['"`]\s*,\s*\[/;

/** Refuse bound proofs that only edit existing bound files in place or invoke host-only `docker`/`mise` binaries. */
async function validateBoundProofFiles(git: Git, head: string, baseFrom: string, boundFiles: ReadonlySet<string>, commitMessages: string): Promise<string | null> {
  const changed = await changedFiles(git, baseFrom, head);
  const modifiedExistingBound = changed.filter(([status, path]) => status === 'M' && boundFiles.has(path)).map(([, path]) => path);
  if (modifiedExistingBound.length && changed.every(([, path]) => boundFiles.has(path))) {
    return `complete refused: this head only edits existing bound proof file(s) in place (${modifiedExistingBound.join(', ')}), so the merge trial's base-tip check overlays the fix onto base and the proof will pass before the change.\n`
      + 'Move the regression pin into a new <name>-pinned.test.ts file separate from the fixed test so it fails on the base tip, then complete again.';
  }
  const hostOnlyCalls: string[] = [];
  for (const [status, path] of changed) {
    if ((status !== 'A' && status !== 'M') || !boundFiles.has(path) || ruledPath(path, 'trial-safe', commitMessages)) continue;
    const lines = (await showFile(git, head, path)).split('\n').map(line => line.trim());
    const index = lines.findIndex(line => !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*') && trialAbsentBinaryCall.test(line));
    if (index >= 0) hostOnlyCalls.push(`${path}:${index + 1}: ${lines[index]}`);
  }
  if (!hostOnlyCalls.length) return null;
  return 'complete refused: bound proof invokes a host-only binary (`docker` or `mise`) that is absent from the private merge-trial container:\n'
    + hostOnlyCalls.join('\n')
    + '\nStub or inject the transport/binary so the proof runs in the trial container, or add a line "PATH — trial-safe: WHY" to a commit message if it is stubbed/gated, then complete again.';
}

/** Require a chronological commit-message ruling "AC-N — met: HOW" for each non-bootstrap criterion. */
function validateCriteriaRulings(commitMessages: string, criteria: readonly { id: string; text?: string; bootstrap?: unknown }[]): string | null {
  const lines = commitMessages.split('\n');
  const unmet: typeof criteria[number][] = [], unruled: typeof criteria[number][] = [];
  for (const criterion of criteria.filter(entry => !entry.bootstrap && entry.id)) {
    const rulingPattern = new RegExp(`(?:^|[^\\w-])${escapeRegex(criterion.id)}\\s*(?:[-–—:]\\s*)?(met|unmet|not\\s+met)\\b`, 'i');
    let latest: string | null = null;
    for (const line of lines) latest = rulingPattern.exec(line)?.[1] ?? latest;
    if (latest === null) unruled.push(criterion);
    else if (!/^met$/i.test(latest)) unmet.push(criterion);
  }
  const format = (list: typeof unmet) => list.map(criterion => `[${criterion.id}]${criterion.text ? ` ${criterion.text}` : ''}`).join('\n');
  if (unmet.length) {
    return `complete refused: criterion ruling marks ${unmet.map(criterion => criterion.id).join(', ')} unmet:\n`
      + format(unmet)
      + '\nFix each unmet criterion before submitting, then add a line "AC-N — met: HOW" to a commit message and complete again.';
  }
  if (!unruled.length) return null;
  return `complete refused: review judges every acceptance criterion on this head and sends back any that is unmet:\n`
    + format(unruled)
    + '\nVerify each criterion above against your diff (code, callers, edge cases and proofs) and add a line "AC-N — met: HOW" for each to a commit message, then complete again.';
}

/** Parse added/modified `e2e/cases/*.json` and `<case>.d/*.json` in `tree` with the trial's case schema. */
async function validateAddedOrModifiedCases(git: Git, tree: string, addedOrModified: readonly string[]): Promise<string | null> {
  for (const path of addedOrModified) {
    const match = /^e2e\/cases\/([^/]+)(?:\.json|\.d\/[^/]+\.json)$/.exec(path);
    if (!match) continue;
    const source = await git(['show', `${tree}:${path}`]);
    try {
      if (path.includes('.d/')) parseStepFile(path, source);
      else parseCase(path, source);
    } catch (error) {
      return trialFailureReason({ run: { build: 'pass', tests: { passed: 0, failed: [], files: 0 }, e2e: [{ proof: `e2e:${match[1]}`, case: match[1]!, executed: 0, failed: 1, failingStep: messageOf(error) }] } });
    }
  }
  return null;
}

/** Fast local preflight before `complete` submits a head, reusing the merge-writer executor's own checks and sentences. */
export async function completePreflight(
  root: string,
  work: { key: string; type?: string; criteria?: { id: string; text?: string; proofs: string[]; bootstrap?: unknown }[] },
  head: string,
  options: CompletePreflightOptions = {},
): Promise<void> {
  const run = options.run ?? defaultChildRun;
  const criteria = work.criteria ?? [];
  const git: Git = async args => String(await run('git', ['-C', root, ...args]));
  const refuse = (failure: string | null) => { if (failure) throw new Error(failure); };

  // 1. Merge-tree conflict check against the fetched base (never fetches over the network).
  const baseTip = await fetchedBaseTip(git, options.baseBranch);
  let mergedTree: string | null = null;
  if (baseTip) {
    try {
      const tree = (await git(['merge-tree', '--write-tree', '--name-only', '-z', baseTip, head])).split('\0')[0]?.trim() ?? '';
      if (fullSha.test(tree)) mergedTree = tree;
    } catch (error: any) {
      if (error?.status === 1 && typeof error.stdout === 'string') {
        const [, ...rest] = String(error.stdout).split('\0');
        const end = rest.indexOf('');
        const conflict = [...new Set(rest.slice(0, end < 0 ? rest.length : end))].filter(Boolean);
        if (conflict.length) throw new Error(`${trialFailureReason({ conflict })}; run sync ${work.key} and resolve the conflicts`);
      }
      throw error;
    }
  }

  if (baseTip && options.owner)
    refuse(foreignAuthor(await git(['log', '--format=%H%x09%an%x09%ae', `${baseTip}..${head}`]), options.owner, options.baseBranch ? `origin/${options.baseBranch}` : baseTip.slice(0, 12), options.claimOwner));

  const addedOrModified = (await changedFiles(git, baseTip && mergedTree ? baseTip : null, mergedTree ?? head))
    .filter(([status]) => status === 'A' || status === 'M').map(([, path]) => path);
  refuse(await validateAddedOrModifiedCases(git, mergedTree ?? head, addedOrModified));

  let baseFrom: string | null = null, baseDiff = '', commitMessages = '';
  if (baseTip) {
    baseFrom = (await git(['merge-base', baseTip, head])).trim();
    baseDiff = await git(['diff', '--no-color', '--no-ext-diff', baseFrom, head]);
    commitMessages = await git(['log', '--reverse', '--format=%B', `${baseFrom}..${head}`]);
    const changed = extractChangedAssertions(baseDiff);
    if (validateAssertionRulings(commitMessages, changed)) {
      throw new Error(`complete refused: this head removes or changes ${changed.length} assertion line${changed.length === 1 ? '' : 's'} in existing tests or cases, and review sends back any that is weakened:\n`
        + changed.map(item => `${item.path}:${item.line}: ${item.before}${item.after ? ` -> ${item.after}` : ' (removed)'}`).join('\n')
        + '\nKeep each check, or add a line "PATH:LINE — kept meaning: WHY" for it to a commit message, then complete again.');
    }
  }

  // 2. Required unit/integration proof ids and bound proof checks; 3. Feature E2E case check.
  if (criteria.length) {
    const tsTests = await git(['ls-tree', '--name-only', head, 'tests/']).then(out => out.split('\n').some(line => /^tests\/[^/]+\.test\.ts$/.test(line.trim())), () => false);
    if (tsTests) {
      const activeCriteria = criteria.filter(entry => !entry.bootstrap);
      const found = await Promise.all(criterionProofs({ criteria: activeCriteria as any }).map(async proof => [proof, await proofTestFiles(run, root, head, [proof])] as const));
      const passed = [...activeCriteria.flatMap(entry => entry.proofs).filter(proof => /^e2e:/.test(proof)), ...found.filter(([, files]) => files.length).map(([proof]) => proof)];
      refuse(requiredProofFailure({ criteria: criteria as any }, { proofs: Object.fromEntries(passed.map(proof => [proof, { executed: 1, failed: 0, skipped: 0 }])) }));
      const boundProofFiles = new Set(found.flatMap(([, files]) => files));
      if (baseFrom && boundProofFiles.size) refuse(await validateBoundProofFiles(git, head, baseFrom, boundProofFiles, commitMessages));
    }
    if (work.type === 'feature' && e2eProofsOf({ criteria: criteria as any }).length)
      refuse(featureCaseFailure({ type: 'feature', criteria: criteria as any }, addedOrModified));
  }

  // 4. Fast gates; 5. Relative imports and static rule tests.
  if (workerFastGatesPresent(root)) refuse(await ruleTestFailure(root, workerFastGates.tests, run, false));
  await checkRelativeImports(git, head, baseTip);
  refuse(await ruleTestFailure(root, staticRuleTests.filter(file => existsSync(join(root, file))), run, true));

  // 6. Criterion rulings; 7. Sibling command sweep.
  if (baseFrom) {
    refuse(validateCriteriaRulings(commitMessages, criteria));
    refuse(await validateSiblingCommandSweep(git, head, baseDiff, commitMessages));
  }
}

export const completeCommand: CliCommand = {
  name: 'complete',
  scope: 'work',
  help: [],
  run: async (context, work) => {
    completeArgs(context.args);
    await checkoutRoot(context, `mainworks complete ${work.key}`);
    const root = context.repositoryRoot();
    const body = completionBody(context.args, () => worktreeHead(root)), requestId = setting('REQUEST_ID') ?? `complete:${work.id}:${body.epoch}:${body.head}`;
    const status = await Promise.resolve(context.api('status')).catch(() => undefined);
    const baseBranch = typeof status?.baseBranch === 'string' && status.baseBranch.trim() ? status.baseBranch.trim() : undefined;
    const owner = status?.owner ? { name: String(status.owner.name), email: String(status.owner.email) } : undefined;
    const claimOwner = work.lastAssignment?.epoch === body.epoch ? work.lastAssignment.checkInOwner : null;
    await completePreflight(root, work, body.head, { baseBranch, owner, claimOwner });
    let verification: Awaited<ReturnType<typeof selfVerification>> | { state: 'unavailable'; reason: string };
    try { verification = await selfVerification(root, work.key); } catch (error: any) { verification = { state: 'unavailable', reason: `the worktree could not be read: ${error.message}` }; }
    const submitted = await submitUntilAnswered(() => submitThroughPause(() => context.api(`work/${work.id}/submit`, body, requestId)));
    context.print({ ...submitted, selfVerification: verification });
  },
};
