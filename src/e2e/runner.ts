import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeStep, registeredRevision, scenarioDefinition, type Api, type CaseFile, type E2eStep, type ReleaseContract } from './case.js';
import { checkoutRepositoryPolicy, repositoryPolicy } from '../model-boundary/repository-policy.js';
import { type RepositoryPolicy } from '../model/repository-policy.js';
import { E2eHostError, installSecretsDirectory, loadSecrets, redact, redactValues, runAgentStep, runCommandStep, runProcess, stepEnvironment, type CompareJudge, type ProcessRunner, type StepRecord } from './steps.js';
import type { ExternalEvidence, ExternalRunResult, ExternalVerdict } from '../runner-report.js';
import { importedEvidenceArtifacts, type EvidenceArtifact } from '../model/evidence.js';

/**
 * E2E case runner (GY-1351, GY-1378, GY-1536): runs repository cases against one target URL with
 * per-step timeouts and optional retries, judges release and imported verdicts, and records each
 * attempt against its registered scenario revision.
 */
const defaultStepTimeoutMs = 30_000;

export interface E2eLauncher { launch(options: { headless: boolean }): Promise<E2eBrowser> }
interface E2eBrowser { newPage(): Promise<E2ePage>; close(): Promise<void> }
interface E2eLocator {
  first(): E2eLocator;
  click(options: { timeout: number }): Promise<void>;
  fill(value: string, options: { timeout: number }): Promise<void>;
  waitFor(options: { state: 'visible'; timeout: number }): Promise<void>;
}
export interface E2ePage {
  on(event: 'pageerror', listener: (error: Error) => void): unknown;
  goto(url: string, options: { waitUntil: 'load'; timeout: number }): Promise<unknown>;
  getByLabel(text: string): E2eLocator;
  getByRole(role: string, options: { name: string; exact: boolean }): E2eLocator;
  getByText(text: string, options: { exact: boolean }): E2eLocator;
  close(): Promise<void>;
}

export interface FailingStep { index: number; name: string; reason: string }
export type CaseVerdict = 'passed' | 'failed' | 'flaky' | 'unrun';
interface AttemptResult {
  attempt: number; outcome: 'pass' | 'fail'; durationMs: number; executed: number; failingStep: FailingStep | null;
  hostFailure?: boolean; steps?: StepRecord[];
}
export interface CaseOutcome {
  id: string; title: string; file: string;
  outcome: 'pass' | 'fail' | null;
  verdict: CaseVerdict; required: boolean;
  stoppedBy?: string;
  durationMs: number; attempts: number;
  attemptResults: AttemptResult[];
  executed: number;
  failingStep: FailingStep | null;
  pending?: true;
  recorded?: { revision: number } | { error: string };
}
export interface E2eReport {
  runId: string; url: string; environment: string; sha: string | null; startedAt: string; finishedAt: string;
  passed: number; failed: number; flaky?: number; unrun?: number; cases: CaseOutcome[];
  pendingOutcomes?: RepositoryPolicy['e2e']['pendingOutcomes'];
  suspendedDeliveries?: { cases: string[]; merger: string; repositoryWired: boolean };
  suspendedPreviews?: { cases: string[] };
  deliveryProbe?: 'unreadable';
  created?: CreatedWork[];
}

interface CreatedWork { id: string; key: string | null; case: string }
export interface RunOptions {
  url: string; token: string; environment?: string; runId?: string;
  stepTimeoutMs?: number; retries?: number;
  waitPollMs?: number; maxWaitSeconds?: number;
  waitUntil?: number;
  sleep?: (ms: number) => Promise<void>;
  stopOnRequiredFailure?: boolean;
  pendingCases?: readonly string[];
  policy?: RepositoryPolicy;
  fetcher?: typeof fetch; launcher?: E2eLauncher; now?: () => number;
  root?: string;
  secretsDirectory?: string;
  withholdSecrets?: boolean;
  artifactsDirectory?: string;
  baselineUrl?: string;
  judge?: CompareJudge;
  hostEnvironment?: NodeJS.ProcessEnv; processRunner?: ProcessRunner;
  signal?: AbortSignal;
  versionPath?: string;
}

const cancelledRun = 'cancelled';
const cancellable = (fetcher: typeof fetch, signal: AbortSignal): typeof fetch =>
  (input, init) => fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });

const fullSha = (...values: unknown[]): string | null =>
  values.map(value => typeof value === 'string' ? value.toLowerCase() : '').find(sha => /^[0-9a-f]{40}$/.test(sha)) ?? null;

/** The commit the target reports serving — at its declared version path, else at /healthz — or null when unreported. */
async function readServed(url: string, fetcher: typeof fetch, timeoutMs: number, versionPath?: string) {
  if (versionPath) {
    try {
      const response = await fetcher(new URL(versionPath, url), { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) {
        const text = await response.text();
        let body: any = null;
        try { body = JSON.parse(text); } catch { /* plain text */ }
        const sha = fullSha(text.trim(), body?.commit, body?.revision, body?.sha, body?.version);
        if (sha) return sha;
      }
    } catch { /* /healthz is read next */ }
  }
  try {
    const response = await fetcher(new URL('/healthz', url), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const health: any = await response.json();
    return fullSha(health?.commit, health?.revision);
  } catch { return null; }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 900);
const redactedMessage = (error: unknown, secrets: Record<string, string>) => message(redact(error instanceof Error ? error.message : String(error), secrets));

function valueAt(value: unknown, path: string): unknown {
  if (!path) return value;
  return path.split('.').reduce<unknown>((current, key) => current !== null && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined, value);
}
const matches = (actual: unknown, expected: unknown): boolean => expected !== null && typeof expected === 'object' && !Array.isArray(expected)
  ? actual !== null && typeof actual === 'object' && Object.entries(expected).every(([key, value]) => matches((actual as Record<string, unknown>)[key], value))
  : JSON.stringify(actual) === JSON.stringify(expected);
const typeOf = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

/** Every `{{name}}` or `{{secret:NAME}}` in a value replaced from `vars`; an unknown name fails the step. */
export function substitute<T>(value: T, vars: Record<string, string>): T {
  if (typeof value === 'string') return value.replace(/\{\{\s*((?:secret:)?[a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, (_, name) => {
    if (!(name in vars)) throw new Error(name.startsWith('secret:') ? `{{${name}}} is not declared: add ${name.slice('secret:'.length)} to the case's secrets` : `{{${name}}} is not set: no earlier step saved it`);
    return vars[name];
  }) as T;
  if (Array.isArray(value)) return value.map(entry => substitute(entry, vars)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry, vars)])) as T;
  return value;
}

const unsetAt = (body: unknown, path: string) => {
  const keys = path.split('.');
  for (let length = keys.length - 1; length >= 0; length--) {
    const parent = keys.slice(0, length).join('.'), value = valueAt(body, parent);
    if (value !== undefined) return `unset (${parent || '(body)'} is ${JSON.stringify(value)?.slice(0, 200)})`;
  }
  return 'unset (the answer has no body)';
};

function checkAnswer(step: Extract<E2eStep, { kind: 'http' }>, status: number, body: unknown, text: string): string | null {
  if (status !== step.status) return `expected status ${step.status}, got ${status}${text ? `: ${text.slice(0, 200)}` : ''}`;
  for (const check of step.expect) {
    const actual = valueAt(body, check.path), at = check.path || '(body)';
    if ('equals' in check && !matches(actual, check.equals)) return `${at} is ${JSON.stringify(actual)?.slice(0, 200)}, expected ${JSON.stringify(check.equals)}`;
    if (check.exists !== undefined && (actual !== undefined) !== check.exists) return `${at} ${check.exists ? 'is missing' : 'is present'}`;
    if (check.type && typeOf(actual) !== check.type) return `${at} is ${actual === undefined ? unsetAt(body, check.path) : typeOf(actual)}, expected ${check.type}`;
    if ('includes' in check) {
      const found = Array.isArray(actual) ? actual.some(entry => matches(entry, check.includes)) : typeof actual === 'string' && typeof check.includes === 'string' && actual.includes(check.includes);
      if (!found) return `${at} does not include ${JSON.stringify(check.includes)}`;
    }
  }
  return null;
}

/** `path` resolved on the target, refused when it leaves the target's origin (GY-1718). */
const onTarget = (path: string, url: string) => {
  const resolved = new URL(path, url);
  if (resolved.origin !== new URL(url).origin) throw new Error(`the path ${path} leaves the target ${new URL(url).origin}`);
  return resolved;
};

const withTimeout = <T>(work: Promise<T>, ms: number, what: string) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
};

const createdWork = (parsed: unknown): { id: string; key: string | null } | null => {
  const body = parsed as Record<string, unknown> | null;
  return body && typeof body === 'object' && typeof body.id === 'string' ? { id: body.id, key: typeof body.key === 'string' ? body.key : null } : null;
};

interface CaseContext {
  url: string; vars: Record<string, string>; timeoutMs: number; pollMs: number; maxWaitSeconds: number; waitUntil: number; waitBudgetMs: number;
  now: () => number; sleep: (ms: number) => Promise<void>; fetcher: typeof fetch; page: () => Promise<E2ePage>; pageErrors: string[];
  idempotency: (index: number) => string; created: (item: { id: string; key: string | null }) => void; secrets: Record<string, string>;
  general: { root: string; env: Record<string, string>; run: ProcessRunner; artifacts: string; session: (index: number) => string; signal?: AbortSignal; judge?: CompareJudge };
}

const timeoutOf = (step: E2eStep, context: Pick<CaseContext, 'timeoutMs' | 'maxWaitSeconds' | 'waitUntil' | 'now'>) => step.kind === 'command' || step.kind === 'agent' ? step.timeoutSeconds * 1000
  : step.kind === 'http' && step.waitSeconds ? waitMs(step.waitSeconds, context) + context.timeoutMs : context.timeoutMs;
const waitMs = (waitSeconds: number, context: Pick<CaseContext, 'maxWaitSeconds' | 'waitUntil' | 'now'>) =>
  Math.max(0, Math.min(Math.min(waitSeconds, context.maxWaitSeconds) * 1000, context.waitUntil - context.now()));
const httpWaitPollMs = 5_000;

async function runStep(step: E2eStep, index: number, context: CaseContext): Promise<Omit<StepRecord, 'index' | 'name'> | void> {
  if (step.kind === 'command' || step.kind === 'agent') {
    const general = { url: context.url, secrets: context.secrets, ...context.general, session: context.general.session(index) };
    const { record, reason } = step.kind === 'command' ? await runCommandStep(substitute(step, context.vars), general) : await runAgentStep(substitute(step, context.vars), general);
    if (reason) throw Object.assign(new Error(reason), { record });
    return record;
  }
  if (step.kind === 'http') {
    const path = substitute(step.path, context.vars);
    const body = step.body === undefined ? undefined : JSON.stringify(substitute(step.body, context.vars));
    const target = onTarget(path, context.url);
    const waitSeconds = Math.min(step.waitSeconds ?? 0, context.maxWaitSeconds), allowed = waitMs(step.waitSeconds ?? 0, context), deadline = context.now() + allowed;
    const waited = !waitSeconds ? '' : allowed < waitSeconds * 1000 ? ` (still, after waiting ${Math.round(allowed / 1000)} s, all that remained of case ${context.vars.case}'s ${Math.round(context.waitBudgetMs / 1000)} s wait budget for this attempt)` : ` (still, after waiting ${waitSeconds} s)`;
    let parsed: unknown = undefined;
    for (;;) {
      const response = await context.fetcher(target, { method: step.method, signal: AbortSignal.timeout(context.timeoutMs),
        headers: { Authorization: `Bearer ${context.vars.token}`, 'Content-Type': 'application/json', ...(step.method === 'POST' ? { 'Idempotency-Key': context.idempotency(index) } : {}) }, body });
      const text = await response.text();
      parsed = undefined;
      try { parsed = text ? JSON.parse(text) : undefined; } catch { /* a non-JSON answer passes only checks that need no body */ }
      const failure = checkAnswer(substitute(step, context.vars), response.status, parsed, text);
      if (!failure) break;
      if (context.now() + context.pollMs > deadline) throw new Error(`${failure}${waited}`);
      await context.sleep(context.pollMs);
    }
    const created = step.method === 'POST' && target.pathname === '/api/work' ? createdWork(parsed) : null;
    if (created) context.created(created);
    for (const [name, at] of Object.entries(step.save ?? {})) {
      const value = valueAt(parsed, at);
      if (value === undefined || value === null || typeof value === 'object') throw new Error(`could not save ${name}: ${at || '(body)'} is ${JSON.stringify(value) ?? 'missing'}`);
      context.vars[name] = String(value);
    }
    return;
  }
  const page = await context.page();
  const before = context.pageErrors.length, timeout = context.timeoutMs;
  const text = step.text === undefined ? '' : substitute(step.text, context.vars), exact = step.exact ?? true;
  const target = () => step.role ? page.getByRole(step.role, { name: text, exact }).first() : page.getByText(text, { exact }).first();
  if (step.action === 'open') await page.goto(onTarget(substitute(step.path!, context.vars), context.url).toString(), { waitUntil: 'load', timeout });
  else if (step.action === 'fill') await page.getByLabel(substitute(step.label!, context.vars)).first().fill(substitute(step.value!, context.vars), { timeout });
  else if (step.action === 'click') await target().click({ timeout });
  else await target().waitFor({ state: 'visible', timeout });
  if (context.pageErrors.length > before) throw new Error(`page error: ${context.pageErrors[before]}`);
}

/** Run one case once: declared secrets first, then steps in order, stopping at the first failure. */
async function attemptCase(entry: CaseFile, options: Required<Pick<RunOptions, 'url' | 'token' | 'stepTimeoutMs' | 'root' | 'artifactsDirectory' | 'hostEnvironment' | 'processRunner'>> & { runId: string; attempt: number; fetcher: typeof fetch; launcher: () => Promise<E2eLauncher>; secretsDirectory: () => string; signal?: AbortSignal; withholdSecrets?: boolean; waitPollMs?: number; maxWaitSeconds?: number; waitUntil?: number; waitBudgetMs?: number; now: () => number; sleep: (ms: number) => Promise<void>; created: (item: { id: string; key: string | null }) => void; baselineUrl?: string; judge?: CompareJudge }) {
  const { definition } = entry;
  const steps: StepRecord[] = [];
  let secrets: Record<string, string>;
  try {
    if (options.withholdSecrets && definition.secrets.length) throw new Error(`declared secret ${definition.secrets[0]} is withheld: this run never reads the install's secrets`);
    secrets = await loadSecrets(definition.secrets, definition.target, options.secretsDirectory);
  }
  catch (error) { return { executed: 0, failingStep: { index: 0, name: 'declared secrets', reason: message(error) }, steps }; }
  const vars: Record<string, string> = { token: options.token, run: `${options.runId}-${options.attempt}`, case: definition.id, ...Object.fromEntries(Object.entries(secrets).map(([name, value]) => [`secret:${name}`, value])) };
  const pageErrors: string[] = [];
  let browser: E2eBrowser | null = null, page: E2ePage | null = null;
  const session = (index: number) => `graphyard-e2e-${options.runId}-${definition.id}-${options.attempt}-${index + 1}`.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 120);
  const context: CaseContext = { url: options.url, vars, timeoutMs: options.stepTimeoutMs, pollMs: options.waitPollMs ?? httpWaitPollMs, maxWaitSeconds: options.maxWaitSeconds ?? Infinity, waitUntil: options.waitUntil ?? Infinity, waitBudgetMs: options.waitBudgetMs ?? Infinity, now: options.now, sleep: options.sleep, fetcher: options.fetcher, pageErrors, secrets, created: options.created,
    general: { root: options.root, env: stepEnvironment(options.url, secrets, options.hostEnvironment, options.baselineUrl), run: options.processRunner, artifacts: options.artifactsDirectory, session, signal: options.signal, judge: options.judge },
    idempotency: index => `e2e:${definition.id}:${options.runId}:${options.attempt}:${index}`,
    page: async () => {
      if (!page) {
        if (options.signal?.aborted) throw new Error('the run was cancelled');
        try {
          browser = await (await options.launcher()).launch({ headless: true });
          page = await browser.newPage();
        } catch (error) { throw new E2eHostError(`the browser could not start: ${message(error)}`); }
        page.on('pageerror', error => pageErrors.push(message(error)));
      }
      return page;
    } };
  let executed = 0, failingStep: FailingStep | null = null, hostFailure = false;
  const name = (step: E2eStep) => { let ran = step; try { ran = substitute(step, vars); } catch { /* the failure names the missing value */ } return describeStep(redactValues(ran, secrets)); };
  const closeOnCancel = () => { if (browser) (browser as E2eBrowser).close().catch(() => {}); };
  options.signal?.addEventListener('abort', closeOnCancel, { once: true });
  try {
    for (const [index, step] of definition.steps.entries()) {
      if (options.signal?.aborted) { failingStep = { index, name: name(step), reason: 'the run was cancelled' }; break; }
      executed++;
      try {
        const record = await withTimeout(runStep(step, index, context), timeoutOf(step, context) + 1_000, `step ${index + 1}`);
        if (record) steps.push({ index, name: name(step), ...record });
      } catch (error) {
        const record = (error as { record?: Omit<StepRecord, 'index' | 'name'> }).record;
        if (record) steps.push({ index, name: name(step), ...record });
        failingStep = { index, name: name(step), reason: redactedMessage(error, secrets) }; hostFailure = error instanceof E2eHostError; break;
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', closeOnCancel);
    if (browser) await (browser as E2eBrowser).close().catch(() => {});
  }
  return { executed, failingStep, steps, ...(hostFailure ? { hostFailure } : {}) };
}

/** Run the selected cases sequentially against `url` and report each outcome. */
export async function runCases(cases: readonly CaseFile[], options: RunOptions): Promise<E2eReport> {
  const now = options.now ?? Date.now, sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))), signal = options.signal, fetcher = signal ? cancellable(options.fetcher ?? fetch, signal) : options.fetcher ?? fetch;
  const runId = options.runId ?? randomUUID(), retries = options.retries ?? 0, stepTimeoutMs = options.stepTimeoutMs ?? defaultStepTimeoutMs;
  const pendingCases = pendingUnder(options.pendingCases ?? [], options.policy);
  const root = options.root ?? process.cwd();
  let secretsDirectory = options.secretsDirectory;
  const general = { root, artifactsDirectory: options.artifactsDirectory ?? join(tmpdir(), `graphyard-e2e-${runId}`), hostEnvironment: options.hostEnvironment ?? process.env, processRunner: options.processRunner ?? runProcess,
    secretsDirectory: () => secretsDirectory ??= installSecretsDirectory(root) };
  let launcher: E2eLauncher | undefined = options.launcher;
  const launch = async () => launcher ??= (await import('@playwright/test')).chromium as unknown as E2eLauncher;
  const startedAt = new Date(now()).toISOString();
  const sha = await readServed(options.url, fetcher, stepTimeoutMs, options.versionPath);
  const outcomes: CaseOutcome[] = [], created: CreatedWork[] = [];
  let stoppedBy: string | null = null;
  let waitLeft = (options.waitUntil ?? Infinity) - now(), waitingLeft = cases.filter(entry => !pendingCases.includes(entry.definition.id)).length;
  for (const entry of cases) {
    const { id, title, required } = entry.definition;
    if (!stoppedBy && signal?.aborted) stoppedBy = cancelledRun;
    if (stoppedBy) { outcomes.push({ id, title, file: entry.file, outcome: null, verdict: 'unrun', required, stoppedBy, durationMs: 0, attempts: 0, attemptResults: [], executed: 0, failingStep: null }); continue; }
    const started = now(), waits = !pendingCases.includes(id), waitBudgetMs = waits ? waitLeft / Math.max(1, waitingLeft) : 0;
    const attemptResults: AttemptResult[] = [];
    do {
      const began = now(), attemptBudgetMs = Math.max(0, started + waitBudgetMs - began) / (retries + 1 - attemptResults.length);
      const result = await attemptCase(entry, { url: options.url, token: options.token, stepTimeoutMs, runId, attempt: attemptResults.length + 1, fetcher, launcher: launch, signal, withholdSecrets: options.withholdSecrets, waitPollMs: options.waitPollMs, created: item => created.push({ ...item, case: id }), baselineUrl: options.baselineUrl, judge: options.judge,
        maxWaitSeconds: pendingCases.includes(id) ? 0 : options.maxWaitSeconds, waitUntil: began + attemptBudgetMs, waitBudgetMs: attemptBudgetMs, now, sleep, ...general });
      attemptResults.push({ attempt: attemptResults.length + 1, outcome: result.failingStep ? 'fail' : 'pass', durationMs: Math.max(0, now() - began), ...result });
    } while (attemptResults.at(-1)!.outcome === 'fail' && attemptResults.length <= retries && !signal?.aborted);
    const last = attemptResults.at(-1)!;
    const verdict: CaseVerdict = last.outcome === 'fail' || (attemptResults.length > 1 && !sha) ? 'failed' : attemptResults.length > 1 ? 'flaky' : 'passed';
    const pending = required && pendingCases.includes(id) && (verdict === 'failed' || verdict === 'flaky');
    outcomes.push({ id, title, file: entry.file, outcome: last.outcome, verdict, required, durationMs: Math.max(0, now() - started), attempts: attemptResults.length, attemptResults,
      executed: last.executed, failingStep: last.failingStep ?? attemptResults.find(attempt => attempt.failingStep)?.failingStep ?? null, ...(pending ? { pending: true } : {}) });
    if (waits) { waitLeft -= Math.min(now() - started, waitBudgetMs); waitingLeft--; }
    if (verdict === 'failed' && required && options.stopOnRequiredFailure && !pendingCases.includes(id)) stoppedBy = id;
  }
  const tally = (verdict: CaseVerdict) => outcomes.filter(outcome => outcome.verdict === verdict).length;
  return { runId, url: options.url, environment: options.environment ?? new URL(options.url).host, sha, startedAt, finishedAt: new Date(now()).toISOString(),
    passed: tally('passed'), failed: tally('failed'), flaky: tally('flaky'), unrun: tally('unrun'), cases: outcomes, ...(created.length ? { created } : {}),
    ...(options.policy ? { pendingOutcomes: options.policy.e2e.pendingOutcomes } : {}) };
}

const pendingUnder = (pendingCases: readonly string[], policy: RepositoryPolicy = repositoryPolicy()) =>
  policy.e2e.pendingOutcomes === 'blocking' ? [] : pendingCases;

/** An accepted flaky result (GY-1378): the evidence decision that accepted one case of one run at one exact SHA. */
export interface FlakyAcceptance { case: string; runId: string; sha: string; decision: string }

/** Shared verdict filter for release and imported runs: required cases block on `alwaysBlock` or unaccepted `flaky`, split into blocking vs pending. */
function filterVerdict<T extends { id: string; required: boolean; verdict: string }>(
  run: { runId: string; sha?: string | null; cases: readonly T[] },
  acceptances: readonly FlakyAcceptance[],
  pendingCases: readonly string[],
  alwaysBlock: readonly string[],
) {
  const accepted = (id: string) => !!run.sha && acceptances.some(entry => entry.case === id && entry.runId === run.runId && entry.sha === run.sha);
  const wouldBlock = (outcome: T) => outcome.required && (alwaysBlock.includes(outcome.verdict) || (outcome.verdict === 'flaky' && !accepted(outcome.id)));
  const blocking = run.cases.filter(outcome => wouldBlock(outcome) && !pendingCases.includes(outcome.id));
  const pending = run.cases.filter(outcome => wouldBlock(outcome) && pendingCases.includes(outcome.id));
  return { passed: blocking.length === 0, blocking, pending, accepted };
}

/** Pure: the release verdict of a run (GY-1378, GY-1802, GY-1843). */
export function releaseVerdict(report: Pick<E2eReport, 'runId' | 'sha' | 'cases'>, acceptances: readonly FlakyAcceptance[] = [], pending: readonly string[] = [], policy?: RepositoryPolicy) {
  const { passed, blocking, pending: pendingOutcomes, accepted } = filterVerdict(report, acceptances, pendingUnder(pending, policy), ['failed']);
  const of = (verdict: CaseVerdict) => report.cases.filter(outcome => outcome.verdict === verdict);
  return {
    passed, blocking, pending: pendingOutcomes, flaky: of('flaky'), unrun: of('unrun'),
    acceptedFlaky: of('flaky').filter(outcome => outcome.required && accepted(outcome.id)),
    optionalFailures: report.cases.filter(outcome => !outcome.required && (outcome.verdict === 'failed' || outcome.verdict === 'flaky')),
  };
}

export interface ImportedBlockingCase { id: string; verdict: ExternalVerdict; reason?: string; evidence: EvidenceArtifact[]; evidencePointers?: Exclude<ExternalEvidence, string>[] }

/** Pure: the release verdict of an imported run (GY-1842, GY-1860). */
export function importedRunVerdict(run: ExternalRunResult, acceptances: readonly FlakyAcceptance[] = [], pendingCases: readonly string[] = []) {
  const { passed, blocking, pending } = filterVerdict(run, acceptances, pendingCases, ['failed', 'blocked', 'unrun', 'skipped']);
  const listed = (outcome: ExternalRunResult['cases'][number]): ImportedBlockingCase => {
    const pointers = outcome.evidence.filter(entry => typeof entry !== 'string');
    return {
      id: outcome.id, verdict: outcome.verdict, ...(outcome.reason ? { reason: outcome.reason } : {}),
      evidence: importedEvidenceArtifacts(outcome.evidence.filter(entry => typeof entry === 'string')),
      ...(pointers.length ? { evidencePointers: pointers } : {}),
    };
  };
  return { passed, blocking: blocking.map(listed), pending: pending.map(listed) };
}

const pendingNote = '; recorded pending: its outcome has no delivered item yet, so it does not block the candidate';

const recordScenarioRun = (
  api: Api, report: E2eReport, id: string, revision: number, runId: string,
  attempt: Pick<AttemptResult, 'durationMs' | 'outcome' | 'executed' | 'failingStep'>, pending?: boolean,
) => {
  const failingStep = attempt.failingStep && pending ? { ...attempt.failingStep, reason: `${attempt.failingStep.reason}${pendingNote}`.slice(0, 1000) } : attempt.failingStep;
  return api(`scenarios/${encodeURIComponent(id)}/runs`, { revision, runId, baseUrl: report.url, sha: report.sha, environment: report.environment,
    durationMs: attempt.durationMs, outcome: attempt.outcome, executed: attempt.executed, failingStep }, `e2e-run:${runId}:${id}`);
};

/** Append each attempt of each executed case as a run of its registered scenario revision. */
export async function recordRuns(api: Api, cases: readonly CaseFile[], report: E2eReport) {
  let registry: { id: string; revision: number }[];
  try { registry = await api('scenarios'); }
  catch (error) { for (const outcome of report.cases) outcome.recorded = { error: `could not read the scenario registry: ${message(error)}` }; return report; }
  for (const outcome of report.cases) {
    if (outcome.verdict === 'unrun') continue;
    const entry = cases.find(candidate => candidate.definition.id === outcome.id)!;
    const revision = registeredRevision(registry, scenarioDefinition(entry));
    if (revision === null) { outcome.recorded = { error: `no registered revision matches ${entry.file}; run mainworks e2e sync` }; continue; }
    const attempts = outcome.attemptResults?.length ? outcome.attemptResults : [{ attempt: outcome.attempts, outcome: outcome.outcome ?? 'fail', durationMs: outcome.durationMs, executed: outcome.executed, failingStep: outcome.failingStep }];
    try {
      for (const attempt of attempts) {
        const runId = attempts.length > 1 ? `${report.runId}:attempt-${attempt.attempt}` : report.runId;
        await recordScenarioRun(api, report, outcome.id, revision, runId, attempt, outcome.pending);
      }
      const failed = outcome.pending && outcome.verdict === 'flaky' ? attempts.find(attempt => attempt.failingStep) : undefined;
      if (failed?.failingStep) await recordScenarioRun(api, report, outcome.id, revision, `${report.runId}:pending`, { ...failed, outcome: 'fail' }, true);
      outcome.recorded = { revision };
    } catch (error) { outcome.recorded = { error: message(error) }; }
  }
  return report;
}

const verdictWord: Record<CaseVerdict, string> = { passed: 'PASS', failed: 'FAIL', flaky: 'FLAKY', unrun: 'UNRUN' };
const stepLine = (step: FailingStep) => `step ${step.index + 1} ${step.name}: ${step.reason}`;

/** The report in words: one line per case, the failing step and reason under each failure. */
export function summarize(report: E2eReport) {
  const lines = report.cases.map(outcome => {
    const verdict = outcome.verdict ?? (outcome.outcome === 'pass' ? 'passed' : 'failed');
    const head = `${verdictWord[verdict]} ${outcome.id}${outcome.required ? '' : ' (optional)'}`;
    if (verdict === 'unrun') return `${head}: not run, the run stopped at required case ${outcome.stoppedBy}`;
    return `${head} (${outcome.durationMs} ms)`
      + (outcome.pending ? `\n     pending: its outcome has no delivered item yet, so it does not block` : '')
      + (verdict === 'flaky' && outcome.failingStep ? `\n     attempt 1 failed at ${stepLine(outcome.failingStep)}; attempt ${outcome.attempts} passed at ${report.sha}` : '')
      + (verdict === 'failed' && outcome.failingStep ? `\n     ${stepLine(outcome.failingStep)}` : '')
      + (outcome.recorded && 'error' in outcome.recorded ? `\n     not recorded: ${outcome.recorded.error}` : '');
  });
  const pending = report.cases.filter(outcome => outcome.pending).length;
  const extra = [report.flaky ? `${report.flaky} flaky` : '', report.unrun ? `${report.unrun} unrun` : '', pending ? `${pending} pending` : ''].filter(Boolean);
  return [`E2E run ${report.runId} against ${report.url} (${report.environment}, serving ${report.sha ?? 'an unreported commit'})`, ...lines,
    [`${report.passed} passed, ${report.failed} failed`, ...extra].join(', ')].join('\n');
}

const caseFailure = (outcome: CaseOutcome) => outcome.verdict === 'flaky'
  ? `case ${outcome.id} was flaky: it failed at step ${outcome.failingStep!.index + 1} (${outcome.failingStep!.name}) and passed on attempt ${outcome.attempts}; it blocks until an evidence decision accepts it`
  : `case ${outcome.id} failed at step ${outcome.failingStep!.index + 1} (${outcome.failingStep!.name}): ${outcome.failingStep!.reason}`;
const failureDetail = (verdict: ReturnType<typeof releaseVerdict>) => [
  verdict.blocking.filter(outcome => outcome.failingStep).map(caseFailure).join('; '),
  verdict.unrun.length ? `unrun after required case ${verdict.unrun[0].stoppedBy} stopped the run: ${verdict.unrun.map(outcome => outcome.id).join(', ')}` : '',
  verdict.pending.length ? `pending, not blocking: ${verdict.pending.map(caseFailure).join('; ')}` : '',
  verdict.optionalFailures.length ? `optional, not blocking: ${verdict.optionalFailures.map(outcome => `${outcome.id} ${outcome.verdict}`).join(', ')}` : '',
].filter(Boolean).join('; ');

const releaseRetries = 1, releaseWaitBudgetMs = 1800 * 1000;
const exercisesDelivery = (definition: Pick<CaseFile['definition'], 'steps'>): boolean =>
  definition.steps.some(step => step.kind === 'http' && (step.path.startsWith('/api/delivery') || step.path.startsWith('/production/')));

/** Probe whether the install at `url` serves deliveries (GY-1938) and application previews (GY-2217). */
const installServesDeliveries = async (url: string, token: string, fetcher: typeof fetch = fetch, uat = true) => {
  const read = async (path: string): Promise<any> => {
    try { const response = await fetcher(new URL(path, url), { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }); return response.ok ? await response.json() : null; } catch { return null; }
  };
  const merger = await read('api/merger'), mode = merger?.mode ?? merger?.merger;
  if (!mode) return { servesDeliveries: true, merger: 'unreadable', repositoryWired: true, previewsServed: true };
  const status = await read('api/status');
  const previewsServed = !!status?.project?.delivery && status.project.delivery.previews === 'local'
    && (status.project.delivery.applications?.length ?? 0) > 0 && Object.keys(status.project.delivery.cases ?? {}).length > 0;
  const repositoryWired = mode !== 'github' || (!!status && (status.github === true || status.githubRepository != null));
  return { servesDeliveries: mode === 'github' ? repositoryWired : uat, merger: mode, repositoryWired, previewsServed };
};

const deliverySuspendedCases = (cases: readonly CaseFile[], servesDeliveries: boolean): string[] =>
  servesDeliveries ? [] : cases.filter(entry => entry.definition.required && exercisesDelivery(entry.definition)).map(entry => entry.definition.id);
const exercisesApplications = (definition: Pick<CaseFile['definition'], 'tags'>): boolean => definition.tags.includes('preview') || definition.tags.includes('static-preview');
export const applicationSuspendedCases = (cases: readonly CaseFile[], previewsServed: boolean): string[] =>
  previewsServed ? [] : cases.filter(entry => exercisesApplications(entry.definition)).map(entry => entry.definition.id);
const contractPendingCases = (contract: Pick<ReleaseContract, 'outcomes'> | null | undefined, pendingOutcomes: readonly string[] | undefined): string[] =>
  !contract || !pendingOutcomes?.length ? [] : [...new Set(contract.outcomes.filter(outcome => pendingOutcomes.includes(outcome.id)).flatMap(outcome => outcome.cases))]
    .filter(id => !contract.outcomes.some(outcome => !pendingOutcomes.includes(outcome.id) && outcome.cases.includes(id)));

type E2eSuiteOptions = Pick<RunOptions, 'fetcher' | 'launcher' | 'stepTimeoutMs' | 'root' | 'signal' | 'withholdSecrets' | 'hostEnvironment' | 'artifactsDirectory' | 'policy' | 'processRunner' | 'versionPath' | 'waitUntil' | 'now' | 'sleep'> & {
  report?: (report: E2eReport) => void | Promise<void>;
  select?: (entry: CaseFile) => boolean;
  runAll?: boolean;
  contract?: ReleaseContract | null;
  uat?: boolean;
};

/** The release `e2e` suite (GY-1351, GY-1535, GY-1938, GY-2217). */
export const e2eSuite = (cases: readonly CaseFile[], token: string, options: E2eSuiteOptions = {}) => ({
  name: 'e2e',
  run: async (url: string, candidate: { id: string; pendingOutcomes?: readonly string[] } | null) => {
    const selected = cases.filter(options.select ?? (entry => entry.definition.target === 'uat'));
    if (!selected.length) return { name: 'e2e', passed: false, detail: options.select ? 'no required or uat E2E case is in the checkout, so the suite exercised nothing' : 'no E2E case targets uat, so the suite exercised nothing' };
    const policy = options.policy ?? (options.root ? checkoutRepositoryPolicy(options.root) : repositoryPolicy());
    const probed = options.signal ? { servesDeliveries: true, merger: 'unreadable', repositoryWired: true, previewsServed: true } : await installServesDeliveries(url, token, options.fetcher ?? fetch, options.uat ?? true);
    const suspended = deliverySuspendedCases(selected, probed.servesDeliveries);
    const suspendedPreviews = applicationSuspendedCases(selected, probed.previewsServed);
    const pendingCases = pendingUnder([...contractPendingCases(options.contract, candidate?.pendingOutcomes), ...suspended, ...suspendedPreviews], policy);
    const report = await runCases(selected, { url, token, environment: 'uat', runId: candidate ? `rc-${candidate.id}` : undefined, fetcher: options.fetcher, launcher: options.launcher, stepTimeoutMs: options.stepTimeoutMs,
      root: options.root, retries: releaseRetries, waitUntil: options.waitUntil ?? (options.now ?? Date.now)() + releaseWaitBudgetMs, now: options.now, sleep: options.sleep, stopOnRequiredFailure: !options.runAll, signal: options.signal, withholdSecrets: options.withholdSecrets, hostEnvironment: options.hostEnvironment, artifactsDirectory: options.artifactsDirectory, pendingCases, policy, processRunner: options.processRunner, versionPath: options.versionPath });
    if (suspended.length) report.suspendedDeliveries = { cases: suspended, merger: probed.merger, repositoryWired: probed.repositoryWired };
    if (suspendedPreviews.length) report.suspendedPreviews = { cases: suspendedPreviews };
    if (!options.signal && probed.merger === 'unreadable') report.deliveryProbe = 'unreadable';
    await options.report?.(report);
    const verdict = releaseVerdict(report, [], pendingCases, policy), detail = failureDetail(verdict);
    const suspension = suspended.length ? `; the install serves no deliveries (merger ${probed.merger} without ${probed.merger === 'github' ? 'a repository wired' : 'a UAT the loop promotes through'}), so its delivery cases ${suspended.join(', ')} are pending, not blocking`
      : suspendedPreviews.length ? `; the install declares no application previews, so the cases exercising one ${suspendedPreviews.join(', ')} are pending, not blocking` : '';
    const executed = report.cases.length - verdict.unrun.length;
    return !verdict.passed
      ? { name: 'e2e', passed: false, detail: `${verdict.blocking.length} of ${executed} E2E cases ${verdict.blocking.every(outcome => outcome.verdict === 'flaky') ? 'were flaky' : 'failed'}: ${detail}${suspension}` }
      : { name: 'e2e', passed: true, detail: `${report.passed} E2E case${report.passed === 1 ? '' : 's'} passed against UAT serving ${report.sha ?? 'an unreported commit'}${suspension}${detail ? `; ${detail}` : ''}` };
  },
});
