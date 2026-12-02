import { continuable, headlessArgs, headlessArgv, headlessPromptInput, headlessPromptNeedsFile, HeadlessConfigurationError } from './headless-argv.js';
export { continuable, HeadlessConfigurationError } from './headless-argv.js';
// Concern: headless sessions for reviews and workers (GY-3259). Each runs once, detached in a run
// directory on disk (GY-3113), under session confinement and credential masking so a loop restart
// can adopt it without losing its output or verdict.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { withAutonomyContract } from './autonomy.js';
import { assertLaunchable, launchRecipe, type RegisteredLaunch } from './harness.js';
import { sessionConfinement } from './master/launch.js';
import { detectHeadlessExhaustion } from './master/runtime-prompt.js';
import { detectLoggedOut } from './master/logged-out.js';
import type { ExhaustionSignal } from './model/capacity.js';
import type { CredentialMask } from './master/confinement.js';
import { endRun, liveRun, registerRun, sessionTestBudget, type AdoptedRun } from './runner/registry.js';
import { sessionLaunch, processIdentity, readRunMeta, runAlive, runContainment, runEnvironment, runFiles, signalRun, type RunMeta } from './runner/pi.js';
import { attachContainedStep, containedStepOf, unwrappedLaunchArgv, type ContainedStepInput } from './model/contained-step.js';
import { runRecord } from './runner/types.js';
import { underTestRunner } from './runtime-environment.js';
import { confinedRuntimeArgs } from './worker-sandbox.js';
import { freePort } from './serve-app.js';
import { runtimeReport, runtimeSessionId } from './model/token-costs.js';
import { noteRunUsage } from './usage-capture.js';
import { stateDirectory } from './install/layout.js';
import { runtimeLoginHomes } from './master/profiles.js';
import { remoteFallbackExit, remoteRuntimes } from './remote-session.js';
import type { LoginHomeHandover } from './fleet.js';

/** One child run: command line, cwd/env and run directory on disk; returns stdout or throws why it failed. */
export type HeadlessExec = (command: string, args: string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number; signal: AbortSignal; run: string; detached: AbortSignal; stdin?: string; transcript?: string }) => Promise<string>;

const outputLimit = 1024 * 1024;
const readText = (file: string) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 400);
const emptyRunRecord = (kind: string, startedAt: string) => runRecord(kind, { events: [] }, null, startedAt, new Date().toISOString());

/** GY-3717: write oversized prompts without a stdin form to the run directory as 0600 and return the path. */
function writePromptFile(kind: string, prompt: string, directory: string, contract?: RegisteredLaunch | null): string | undefined {
  const file = runFiles(directory).prompt;
  if (!headlessPromptNeedsFile(kind, prompt, contract)) { rmSync(file, { force: true }); return undefined; }
  writeFileSync(file, prompt, { mode: 0o600 });
  return file;
}

const promptDelivery = (launch: Pick<HeadlessAccountLaunch, 'kind' | 'contract'>, prompt: string, directory: string) => ({
  stdin: headlessPromptInput(launch.kind, prompt, launch.contract),
  promptFile: writePromptFile(launch.kind, prompt, directory, launch.contract),
});

/** One detached child run (runner/pi.ts); stdin is closed unless `options.stdin` supplies the prompt (GY-3696). */
export const spawnHeadless: HeadlessExec = async (command, args, options) => {
  mkdirSync(options.run, { recursive: true, mode: 0o700 });
  const files = runFiles(options.run);
  rmSync(files.exit, { force: true });
  const stdinFile = options.stdin !== undefined ? files.stdin : undefined;
  if (stdinFile) writeFileSync(stdinFile, options.stdin!, { mode: 0o600 }); else rmSync(files.stdin, { force: true });
  const id = basename(options.run), containment = runContainment(), launch = sessionLaunch(options.run, id, command, args, containment, [], stdinFile, options.transcript);
  let failure: string | null = null, wake: (() => void) | null = null;
  const child = spawn(launch.file, launch.args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'ignore', 'ignore'], detached: true });
  child.on('error', error => { failure = `${command} could not be started: ${error.message}`; wake?.(); });
  child.once('exit', () => { wake?.(); });
  child.unref();
  const meta: RunMeta = { version: 1, id, command: command.slice(0, 4000), pid: child.pid ?? null, identity: child.pid ? processIdentity(child.pid) : null, containment, unit: launch.unit,
    startedAt: new Date().toISOString(), timeoutMs: options.timeoutMs, exitGraceMs: 0 };
  writeFileSync(files.meta, JSON.stringify(meta), { mode: 0o600 });
  const reproArgv = unwrappedLaunchArgv([launch.file, ...launch.args], command, args);
  return awaitHeadlessRun(options.run, { signal: options.signal, detached: options.detached, failure: () => failure, onWake: fn => { wake = fn; } }).catch(error => {
    const err = error instanceof Error ? error : new Error(String(error));
    throw attachContainedStep(err, { step: 'review', label: command, argv: reproArgv, cwd: options.cwd, env: options.env, error: err.message });
  });
};

/** GY-3414: last JSON `error` event message or last plain line from stdout when stderr is empty. */
const runtimeError = (stdout: string): string => {
  for (const line of stdout.trim().split('\n').reverse().map(entry => entry.trim()).filter(Boolean)) {
    let event: any;
    try { event = JSON.parse(line); } catch { return line.slice(0, 400); }
    if (event?.type === 'error') return String(event.error?.message ?? event.error?.data?.message ?? event.message ?? line).slice(0, 400);
  }
  return '';
};

/** Wait on a detached child from its run directory; `detached` stops waiting while leaving the child running. */
export function awaitHeadlessRun(directory: string, options: { signal?: AbortSignal; detached?: AbortSignal; failure?: () => string | null; pollMs?: number; onWake?: (wake: () => void) => void } = {}): Promise<string> {
  const files = runFiles(directory);
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null, settled = false;
    const done = (fn: () => void) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(); };
    const tick = (): void => {
      if (settled) return;
      if (timer) { clearTimeout(timer); timer = null; }
      if (options.detached?.aborted) return;
      const meta = readRunMeta(directory), exit = readText(files.exit)?.trim() ?? null, command = meta?.command ?? 'the headless run';
      if (exit !== null) {
        const stdout = (readText(files.stdout) ?? '').slice(-outputLimit), stderr = (readText(files.stderr) ?? '').slice(-4000);
        if (exit === '0') return done(() => resolve(stdout));
        const said = stderr.trim().slice(-400) || runtimeError(stdout);
        return done(() => reject(Object.assign(new Error(`${command} ${exit === 'spawn' ? 'could not be started' : `exited with code ${exit}`}${said ? `: ${said}` : ''}`), { output: `${stdout.slice(-4000)}\n${stderr}`, exitCode: exit === 'spawn' ? null : Number(exit) })));
      }
      const failed = options.failure?.();
      if (failed) return done(() => reject(new Error(failed)));
      if (!meta || !runAlive(meta)) return readText(files.exit) === null ? done(() => reject(new Error(`${command} is gone without recording an exit`))) : tick();
      if (options.signal?.aborted) { signalRun(meta, 'SIGTERM'); return done(() => reject(new Error(`${command} was stopped: ${String(options.signal!.reason ?? 'cancelled')}`))); }
      if (Date.now() - Date.parse(meta.startedAt) > meta.timeoutMs) { signalRun(meta, 'SIGKILL'); return done(() => reject(new Error(`${command} ran past its ${Math.round(meta.timeoutMs / 60_000)}-minute bound and was killed`))); }
      timer = setTimeout(tick, options.pollMs ?? (underTestRunner() ? 25 : 250));
    };
    options.onWake?.(() => { if (!settled) tick(); });
    tick();
  });
}

export const defaultHeadlessExec = (): HeadlessExec => underTestRunner() ? async () => { throw new Error('A test must supply a headless model executable; the host runtime is never used by tests'); } : spawnHeadless;
export const headlessStartupMs = 1000;
/** Worker startup observation (GY-3259): catches immediate limit-notice exits so dispatch moves accounts before returning. */
export const workerStartupMs = 10_000;

/** The last JSON object the run printed that `schema` accepts, trying every `{` before the final `}` nearest first. */
export function jsonAnswer<T>(output: string, schema: z.ZodType<T>): T {
  const text = output.slice(-64 * 1024), end = text.lastIndexOf('}');
  let reason = 'it printed no JSON object';
  for (let start = text.lastIndexOf('{', end), tries = 0; start >= 0 && tries < 2000; start = start > 0 ? text.lastIndexOf('{', start - 1) : -1, tries++) {
    let value: unknown;
    try { value = JSON.parse(text.slice(start, end + 1)); } catch { continue; }
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    reason = `its JSON answer does not match: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'answer'}: ${issue.message}`).join('; ')}`;
  }
  throw new Error(reason);
}

export const headlessAttempts = 2;
export const headlessRunMs = 25 * 60_000;

export interface HeadlessSession<T> {
  name: string; work: string; subject: string;
  kind: string; args: string[]; environment: Record<string, string>; directory: string;
  account?: string | null;
  contract?: RegisteredLaunch | null; credentialMask?: CredentialMask; coordinatorRoot?: string;
  role?: string | null;
  prompt: string;
  cores?: number;
  answer: (output: string) => Promise<T>;
  root: string; route: HeadlessRoute; context: Record<string, string>;
  exec: HeadlessExec;
  holdAccount?: (notice: ExhaustionSignal) => Promise<{ until?: string; reason?: string; resetsAt?: string | null } | void>;
  moveAccount?: (reason: string, cause?: 'login' | 'limit' | 'configuration') => Promise<HeadlessAccountLaunch>;
  onRun?: (run: { id: string; kind: string; reason?: string }) => Promise<void>;
  remote?: { host: string; cli: string; prefix?: string[]; onLocalFallback?: () => Promise<string | void> };
  startupMs?: number | ((run: { account: string | null; kind: string }) => number | Promise<void>);
}

export type HeadlessAccountLaunch = Pick<HeadlessSession<unknown>, 'kind' | 'account' | 'args' | 'environment' | 'contract' | 'credentialMask' | 'role'> & {
  loginHome?: LoginHomeHandover & { cliPath: string };
};

function loginHomeRunPrefix(loginHome: LoginHomeHandover & { cliPath: string }): string[] {
  return [
    process.execPath, loginHome.cliPath, 'host', 'login-home', 'run',
    '--url', loginHome.url, '--host', loginHome.host, '--account', loginHome.account,
    '--home', loginHome.home, '--token-file', loginHome.tokenFile, '--session-id', loginHome.sessionId, '--holder', loginHome.holder,
    ...(loginHome.factory ? ['--factory', loginHome.factory] : []), ...(loginHome.conversation ? ['--conversation', loginHome.conversation] : []),
    ...(loginHome.homeVariable ? ['--home-var', loginHome.homeVariable] : []), '--',
  ];
}

/** Confined launch on one account; `ownGitHubCredential` is false for workers (GY-1523). */
async function prepareHeadlessRun(on: HeadlessAccountLaunch, prompt: string, directory: string, coordinatorRoot: string | undefined, ownGitHubCredential: boolean, cores?: number) {
  const budget = String(sessionTestBudget(cores));
  on = { ...on, environment: { ...on.environment, VITEST_MAX_WORKERS: budget, PLAYWRIGHT_WORKERS: budget } };
  headlessArgs(on.kind, on.args, prompt, on.contract);
  assertLaunchable(on.kind, on.contract ? { ...on.contract, args: on.contract.headlessArgs ?? on.contract.args } : null);
  const trust = on.loginHome ? undefined : await launchRecipe(on.kind)?.trust?.(directory, on.environment, on.args);
  const confinement = await sessionConfinement(on.kind, on.args, { directory, cwd: directory, environment: on.environment, ...(ownGitHubCredential ? { ownGitHubCredential: true } : { secretsBus: null }), credentialMask: on.credentialMask }, coordinatorRoot);
  if (trust) await launchRecipe(on.kind)?.verify?.(trust);
  const wrapper = confinement?.wrapper ?? [], args = wrapper.length ? confinedRuntimeArgs(on.kind, on.args) : on.args;
  return { kind: on.kind, account: on.account ?? null, contract: on.contract, environment: on.environment, role: on.role, wrapper, args, request: carriedRequest(prompt, on.role), ...(on.loginHome ? { loginHome: on.loginHome } : {}) };
}
type PreparedLaunch = Awaited<ReturnType<typeof prepareHeadlessRun>>;

const carriedRequest = (prompt: string, role: HeadlessAccountLaunch['role']) => {
  const carried = withAutonomyContract(false, { request: prompt, role });
  return carried.role ? `${carried.role} ${carried.request}` : carried.request;
};

/** Build the local or remote command line for one headless run (reviewer, worker or fresh retry). */
async function buildLaunchArgv(
  launch: PreparedLaunch, prompt: string, env: NodeJS.ProcessEnv,
  options: { session?: string | null; promptFile?: string; remote?: { includeLocal: boolean; prefix: (localArgv: string[] | null) => string[] } } = {},
): Promise<string[]> {
  const isRemote = !!options.remote;
  const localArgv = !isRemote || options.remote!.includeLocal
    ? [...(!isRemote && launch.loginHome ? loginHomeRunPrefix(launch.loginHome) : []), ...launch.wrapper, ...await headlessArgv({ ...launch, session: options.session, promptFile: options.promptFile }, prompt, env)]
    : null;
  return isRemote
    ? [...options.remote!.prefix(localArgv), ...await headlessArgv({ ...launch, session: options.session, remote: true }, prompt, env)]
    : localArgv!;
}

/** Register one live headless run (reviewer, adopted reviewer, or worker) in the session registry. */
function registerHeadlessRun(run: {
  id: string; name: string; role: 'reviewer' | 'worker'; work: string; subject: string; agent: string;
  directory: string; cancel: AbortController; detach: AbortController; outcome: () => Promise<unknown>;
}) {
  const tool = run.role === 'worker' ? 'complete' : 'answer';
  registerRun({ name: run.name, role: run.role, work: run.work, subject: run.subject, agent: run.agent, run: {
    id: run.id, directory: run.directory, events: [], onEvent: () => () => {},
    cancel: reason => run.cancel.abort(reason), detach: () => run.detach.abort(),
    result: () => run.outcome().then(payload => ({ ok: true as const, tool, payload, payloads: [payload] }), error => ({ ok: false as const, failure: { reason: 'no-payload' as const, detail: String(error?.message ?? error) }, payloads: [] })),
  } }, true);
}

/** Start a headless review session, listed in the registry while running; `settled` resolves to its posted answer. */
export async function startHeadlessSession<T>(input: HeadlessSession<T>): Promise<{ settled: Promise<T>; transcript: string }> {
  let currentPrompt = input.prompt;
  const prepareAccount = async (initial: HeadlessAccountLaunch) => {
    for (let on = initial; ;) {
      try { return await prepareHeadlessRun(on, currentPrompt, input.directory, input.coordinatorRoot, true, input.cores); }
      catch (error) {
        if (!(error instanceof HeadlessConfigurationError) || !input.moveAccount) throw error;
        on = await input.moveAccount(error.message, 'configuration');
      }
    }
  };
  let launch = await prepareAccount(input);
  const controller = new AbortController(), detached = new AbortController(), startedAt = new Date().toISOString();
  const id = randomUUID(), runDirectory = resolve(headlessRunsDirectory(input.root), id), transcript = runFiles(runDirectory).transcript;
  mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  let currentRecord: HeadlessSessionRecord = { id, name: input.name, work: input.work, subject: input.subject, kind: launch.kind, account: launch.account, route: input.route, context: input.context, startedAt };
  const persist = (host?: string) => {
    currentRecord = { id, name: input.name, work: input.work, subject: input.subject, kind: launch.kind, account: launch.account, route: input.route, context: input.context, startedAt, ...(host ? { host } : {}) };
    writeFileSync(join(runDirectory, sessionFile), JSON.stringify(currentRecord), { mode: 0o600 });
  };
  persist();
  let settled!: Promise<T>, ready!: () => void;
  registerHeadlessRun({ id, name: input.name, role: 'reviewer', work: input.work, subject: input.subject, agent: input.kind, directory: runDirectory, cancel: controller, detach: detached, outcome: () => settled });
  const started = new Promise<void>(resolve => { ready = resolve; });
  settled = (async () => {
    let refused = '', runs = 0, forceLocal = false, fellBackToLocal = false, containedStep: ContainedStepInput | null = null;
    const withContained = (error: Error) => containedStep ? attachContainedStep(error, containedStep) : error;
    const noteUsage = () => {
      const printed = readText(runFiles(runDirectory).stdout);
      if (printed) noteRunUsage(input.root, { id: `${id}:${++runs}`, work: input.work, role: 'reviewer', account: launch.account, runtime: launch.kind, at: new Date().toISOString() }, printed);
    };
    for (let attempt = 1; ; attempt++) {
      const formatPrompt = () => attempt === 1 ? launch.request : `${launch.request}\n\nYour previous answer was not accepted: ${refused}. Answer again with the one JSON object asked for.`;
      let prompt = formatPrompt();
      const env = runEnvironment(process.env, launch.environment);
      let delivery = promptDelivery(launch, prompt, runDirectory);
      const host = !forceLocal && input.remote && delivery.stdin === undefined && !delivery.promptFile && remoteRuntimes.includes(launch.kind) ? input.remote.host : undefined;
      if (!host && input.remote?.onLocalFallback && !fellBackToLocal) {
        fellBackToLocal = true;
        const replaced = await input.remote.onLocalFallback();
        if (replaced) {
          currentPrompt = replaced;
          launch = { ...launch, request: carriedRequest(replaced, launch.role) };
          prompt = formatPrompt();
          delivery = promptDelivery(launch, prompt, runDirectory);
        }
      }
      const argv = await buildLaunchArgv(launch, prompt, env, {
        promptFile: delivery.promptFile,
        ...(host ? { remote: { includeLocal: !input.remote!.onLocalFallback, prefix: localArgv => [...remoteSessionWords(host, input.remote!.cli, launch, localArgv, join(runDirectory, sessionFile)), ...(input.remote?.prefix ?? [])] } } : {}),
      });
      const active = liveRun(input.name);
      if (active) active.agent = launch.kind;
      await input.onRun?.({ id, kind: launch.kind, ...(refused ? { reason: refused } : {}) });
      persist(host);
      let output: string | null = null, startup: NodeJS.Timeout | undefined, startupActive = true;
      try {
        const running = input.exec(argv[0]!, argv.slice(1), { cwd: input.directory, env, timeoutMs: headlessRunMs, signal: controller.signal, run: runDirectory, detached: detached.signal, ...(delivery.stdin !== undefined ? { stdin: delivery.stdin } : {}), transcript });
        const startupWait = typeof input.startupMs === 'function' ? input.startupMs({ account: launch.account, kind: launch.kind }) : (input.startupMs ?? headlessStartupMs);
        if (typeof startupWait === 'number') startup = setTimeout(ready, startupWait);
        else void startupWait.then(() => { if (startupActive) ready(); });
        output = await running.finally(() => { startupActive = false; clearTimeout(startup); });
        noteUsage();
        return await input.answer(runtimeReport(output).reply ?? output);
      } catch (error) {
        startupActive = false;
        clearTimeout(startup);
        if (host && input.remote?.onLocalFallback && !forceLocal && !controller.signal.aborted && (error as { exitCode?: number | null })?.exitCode === remoteFallbackExit) {
          forceLocal = true;
          attempt--;
          continue;
        }
        if (output === null && !detached.signal.aborted) noteUsage();
        refused = firstLine(error);
        containedStep = containedStepOf(error) ?? containedStep;
        const raw = output ?? (error as { output?: string })?.output ?? String((error as Error)?.message ?? error), printed = runtimeReport(raw).reply ?? raw;
        const notice = detectHeadlessExhaustion(raw, launch.kind, Date.now(), output !== null);
        if (notice) {
          const hold = await input.holdAccount?.(notice);
          if (!hold?.until || Date.parse(hold.until) > Date.now()) {
            const reason = hold?.reason ?? notice.reason, resetsAt = hold?.until ?? notice.resetsAt;
            if (input.moveAccount && !controller.signal.aborted) { launch = await prepareAccount(await input.moveAccount(`the headless run stopped on its provider's limit notice: ${reason}`, 'limit')); attempt = 0; continue; }
            throw withContained(new Error(`the headless run stopped on its provider's limit notice: ${reason}; its account is held until ${resetsAt ?? 'its reset'}`));
          }
        }
        const loggedOut = output === null && input.moveAccount && !controller.signal.aborted ? detectLoggedOut(printed) : null;
        if (loggedOut) { launch = await prepareAccount(await input.moveAccount!(loggedOut, 'login')); attempt = 0; continue; }
        if (controller.signal.aborted || attempt >= headlessAttempts) throw withContained(new Error(`no answer accepted after ${attempt} run${attempt === 1 ? '' : 's'}: ${refused}`));
      }
    }
  })().finally(ready);
  void settled.catch(() => {}).finally(() => { endRun(input.name, emptyRunRecord(launch.kind, startedAt)); settleHeadlessRun(input.root, runDirectory, currentRecord); });
  await started;
  return { settled, transcript };
}

/** GY-3405, GY-4131: `mainworks host session` words that run a session on an added host with optional local fallback. */
export function remoteSessionWords(host: string, cli: string, launch: Pick<HeadlessAccountLaunch, 'kind' | 'environment' | 'contract' | 'loginHome'> & { wrapper: readonly string[] }, localArgv: string[] | null, record: string): string[] {
  const forwarded = Object.keys(launch.environment).filter(name => !['GRAPHYARD_TOKEN_FILE', 'GRAPHYARD_TOKEN', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'PATH'].includes(name));
  const loginFlags = launch.loginHome
    ? ['--login-home-url', launch.loginHome.url, '--login-home-host', launch.loginHome.host, '--login-home-account', launch.loginHome.account, '--login-home-dir', launch.loginHome.home, '--login-home-token-file', launch.loginHome.tokenFile, '--session-id', launch.loginHome.sessionId, '--holder', launch.loginHome.holder, ...(launch.loginHome.factory ? ['--factory', launch.loginHome.factory] : []), ...(launch.loginHome.homeVariable ? ['--login-home-var', launch.loginHome.homeVariable] : [])]
    : runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind).flatMap(home => ['--home', home]);
  return [process.execPath, cli, 'host', 'session', host, ...loginFlags,
    ...forwarded.flatMap(name => ['--env', name]), '--cli', cli, ...(launch.wrapper.length ? ['--confine', JSON.stringify(launch.wrapper)] : []), ...(localArgv ? ['--local', JSON.stringify(localArgv)] : ['--no-local']), '--record', record, '--'];
}

// ---- Run directory scans and adoption (GY-3113) ----------------------------------------------------

export const headlessRunsDirectory = (root: string) => resolve(stateDirectory(root), 'headless-runs');
export const workerRunsDirectory = (root: string) => resolve(stateDirectory(root), 'worker-runs');
const sessionFile = 'session.json';
const runLogName = 'log.jsonl';
export type HeadlessRoute = 'review';
const headlessReviewRetention = 50;
const sessionRecordSchema = z.object({ id: z.string().optional(), name: z.string().min(1).max(200), work: z.string().min(1).max(200), subject: z.string().min(1).max(200), kind: z.string().min(1).max(40),
  account: z.string().max(200).nullable().optional(), route: z.enum(['review']), context: z.record(z.string(), z.string()), startedAt: z.string().max(40),
  settledAt: z.string().max(40).optional(),
  host: z.string().max(300).optional() });
export type HeadlessSessionRecord = z.infer<typeof sessionRecordSchema>;
const workerRecordSchema = z.object({ id: z.string().uuid(), name: z.string().min(1).max(200), work: z.string().min(1).max(200), epoch: z.number().int().positive(),
  principal: z.string().min(1).max(200), account: z.string().max(200).nullable(), kind: z.string().min(1).max(40), subject: z.string().min(1).max(300), startedAt: z.string().max(40),
  host: z.string().max(300).optional() });
export type HeadlessWorkerRecord = z.infer<typeof workerRecordSchema>;
export type HeadlessAdopter = (session: HeadlessSessionRecord) => { answer: (output: string) => Promise<unknown>; settle: (failure: string | null) => Promise<unknown> };

const readSessionRecord = <T>(directory: string, schema: z.ZodType<T>): T | null => {
  try { return schema.parse(JSON.parse(readFileSync(join(directory, sessionFile), 'utf8'))); } catch { return null; }
};
export const readWorkerRecord = (directory: string) => readSessionRecord(directory, workerRecordSchema);

/** Scan a run directory (reviews or workers) once, returning each valid record with its live state. */
function scanRuns<T>(runsRoot: string, schema: z.ZodType<T>, pruneInvalid = false) {
  let names: string[];
  try { names = readdirSync(runsRoot); } catch { return []; }
  return names.flatMap(name => {
    const directory = join(runsRoot, name), record = readSessionRecord(directory, schema);
    if (!record) { if (pruneInvalid) rmSync(directory, { recursive: true, force: true }); return []; }
    const meta = readRunMeta(directory);
    return [{ name, directory, record, meta, running: !!meta && readText(runFiles(directory).exit) === null && runAlive(meta) }];
  });
}

/** Mark a settled review run directory on disk and keep the newest `headlessReviewRetention` settled runs for diagnostics (GY-4406). */
function settleHeadlessRun(root: string, directory: string, record: HeadlessSessionRecord): void {
  try { writeFileSync(join(directory, sessionFile), JSON.stringify({ ...record, settledAt: new Date().toISOString() } satisfies HeadlessSessionRecord), { mode: 0o600 }); } catch { /* directory may already be gone */ }
  const runsRoot = headlessRunsDirectory(root);
  try { if (readdirSync(runsRoot).length <= headlessReviewRetention) return; } catch { return; }
  const settled = scanRuns(runsRoot, sessionRecordSchema)
    .filter(entry => !entry.running && !!entry.record.settledAt)
    .sort((a, b) => Date.parse(b.record.settledAt ?? b.record.startedAt) - Date.parse(a.record.settledAt ?? a.record.startedAt) || b.name.localeCompare(a.name));
  for (const stale of settled.slice(headlessReviewRetention)) rmSync(stale.directory, { recursive: true, force: true });
}

/** Adopt every headless review run a stopped loop left behind, post its answer, settle it, and retain its transcript. */
export function adoptHeadlessSessions(root: string, adopters: Record<HeadlessRoute, HeadlessAdopter>): AdoptedRun[] {
  return scanRuns(headlessRunsDirectory(root), sessionRecordSchema, true).flatMap(({ name, directory, record: session, meta }) => {
    if (session.settledAt || liveRun(session.name)) return [];
    const route = adopters[session.route](session), controller = new AbortController(), detached = new AbortController();
    let answered!: Promise<unknown>;
    registerHeadlessRun({ id: session.id ?? name, name: session.name, role: 'reviewer', work: session.work, subject: session.subject, agent: session.kind, directory, cancel: controller, detach: detached, outcome: () => answered });
    answered = awaitHeadlessRun(directory, { signal: controller.signal, detached: detached.signal }).then(output => {
      noteRunUsage(root, { id: `${session.id ?? name}:adopted`, work: session.work, role: 'reviewer', account: session.account ?? null, runtime: session.kind, at: new Date().toISOString() }, output);
      return route.answer(runtimeReport(output).reply ?? output);
    });
    const settled = answered.then(() => null, firstLine).then(failure => route.settle(failure)).catch(() => {}).then(() => {
      const record = emptyRunRecord(session.kind, session.startedAt);
      endRun(session.name, record);
      settleHeadlessRun(root, directory, session);
      return record;
    });
    return [{ name: session.name, role: 'reviewer' as const, work: session.work, subject: session.subject, directory, live: !!meta && runAlive(meta), settled }];
  });
}

// ---- Workers (GY-3259) -----------------------------------------------------------------------------

export interface HeadlessWorker extends HeadlessAccountLaunch {
  name: string; work: string; subject: string; epoch: number; principal: string; account: string | null;
  directory: string; supervisor: string[]; coordinatorRoot?: string; prompt: string;
  root: string; exec: HeadlessExec; cores?: number;
  session?: string | null;
  freshPrompt?: string;
  timeoutMs: number;
  startupMs?: number | ((run: { account: string | null; epoch: number }) => number | Promise<void>);
  remote?: { host: string; words: string[] };
  settle?: (ended: { output: string; ok: boolean; containedStep?: ContainedStepInput | null }) => Promise<unknown>;
}

function stripLeadingSubsequence(argv: readonly string[], sub: readonly string[]): string[] {
  const i = sub.length ? argv.findIndex((_, at) => at <= argv.length - sub.length && sub.every((word, offset) => argv[at + offset] === word)) : -1;
  return i >= 0 ? [...argv.slice(0, i), ...argv.slice(i + sub.length)] : [...argv];
}

/** Start one worker run under `mainworks watch`; returns early if it exits within `startupMs`, otherwise lists it live. */
export async function startHeadlessWorker(input: HeadlessWorker): Promise<{ id: string; ended: { output: string; ok: boolean; containedStep?: ContainedStepInput | null } | null }> {
  const persistConversation = input.work !== 'caretaker' && input.work !== 'planner' && continuable(input.kind, input.contract);
  const launch = await prepareHeadlessRun({ ...input, ...(input.loginHome && persistConversation ? { loginHome: { ...input.loginHome, conversation: `${input.loginHome.factory ?? input.loginHome.holder}:${input.work}` } } : {}) }, input.prompt, input.directory, input.coordinatorRoot, false, input.cores);
  const id = randomUUID(), directory = resolve(workerRunsDirectory(input.root), id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const env = runEnvironment(process.env, { ...launch.environment, GRAPHYARD_RUN_LOG: join(directory, runLogName), GRAPHYARD_E2E_SERVE_PORT: String(await freePort()) });
  const request = input.session ? input.prompt : launch.request;
  const { stdin, promptFile } = promptDelivery(launch, request, directory);
  const remoteBase = input.remote && stdin === undefined && !promptFile
    ? [...input.remote.words.slice(0, -1), ...(launch.wrapper.length ? ['--confine', JSON.stringify(launch.wrapper)] : [])]
    : undefined;
  const record: HeadlessWorkerRecord = { id, name: input.name, work: input.work, epoch: input.epoch, principal: input.principal, account: input.account, kind: launch.kind, subject: input.subject.slice(0, 300), startedAt: new Date().toISOString(), ...(remoteBase && input.remote ? { host: input.remote.host } : {}) };
  writeFileSync(join(directory, sessionFile), JSON.stringify(record), { mode: 0o600 });
  const workerRemote = remoteBase ? { includeLocal: true, prefix: (localArgv: string[] | null) => [...remoteBase, '--local', JSON.stringify(localArgv), '--record', join(directory, sessionFile), '--'] } : undefined;
  const confinedArgv = await buildLaunchArgv(launch, request, env, { session: input.session, promptFile, remote: workerRemote });
  const argv = [...input.supervisor, ...confinedArgv];
  // GY-4018: the supervisor starts this fresh command line, under the same lease, when the resume cannot find its conversation.
  const fresh = input.session && input.freshPrompt ? carriedRequest(input.freshPrompt, input.role) : null;
  if (fresh && headlessPromptInput(launch.kind, fresh, launch.contract) === undefined && !headlessPromptNeedsFile(launch.kind, fresh, launch.contract)) {
    writeFileSync(join(directory, 'fresh.json'), JSON.stringify(await buildLaunchArgv(launch, fresh, env, { remote: workerRemote })), { mode: 0o600 });
  }
  const workerContainedStep = (error: unknown): ContainedStepInput => {
    const raw = containedStepOf(error), message = error instanceof Error ? error.message : String(error);
    return raw ? { ...raw, step: 'worker', argv: stripLeadingSubsequence(raw.argv, input.supervisor), error: raw.error || message } : { step: 'worker', label: launch.kind, argv: confinedArgv, cwd: input.directory, env, error: message };
  };
  const stop = new AbortController(), detached = new AbortController();
  const running = input.exec(argv[0]!, argv.slice(1), { cwd: input.directory, env, timeoutMs: input.timeoutMs, signal: stop.signal, run: directory, detached: detached.signal, ...(stdin !== undefined ? { stdin } : {}) });
  const outcome = running.then(() => ({ ok: true as const, error: null as unknown }), (error: unknown) => ({ ok: false as const, error }));
  const finish = (result: { ok: boolean; error: unknown }) => {
    const containedStep = result.ok ? null : workerContainedStep(result.error);
    return { ok: result.ok, output: runLogTail(input.root, id) ?? '', ...(containedStep ? { containedStep } : {}) };
  };
  const startupWait = typeof input.startupMs === 'function' ? input.startupMs({ account: input.account, epoch: input.epoch }) : (input.startupMs ?? workerStartupMs);
  const ended = await Promise.race([
    outcome,
    typeof startupWait === 'number' ? new Promise<null>(done => setTimeout(() => done(null), startupWait).unref()) : startupWait.then(() => null),
  ]);
  if (ended) return { id, ended: finish(ended) };
  void watchWorker(record, directory, running, stop, detached).then(async () => {
    if (!detached.signal.aborted) await input.settle?.(finish(await outcome));
  }).catch(() => {});
  return { id, ended: null };
}

/** Lists the run as a live worker session until it ends; stopping the loop detaches it, and the next loop adopts it. */
function watchWorker(record: HeadlessWorkerRecord, directory: string, running: Promise<unknown>, stop: AbortController, detached: AbortController) {
  registerHeadlessRun({ id: record.id, name: record.name, role: 'worker', work: record.work, subject: record.subject, agent: record.kind, directory, cancel: stop, detach: detached, outcome: () => running });
  return running.catch(() => {}).then(() => {
    const ended = emptyRunRecord(record.kind, record.startedAt);
    if (!detached.signal.aborted) endRun(record.name, ended);
    return ended;
  });
}

/** Adopt every worker run a stopped loop left running (GY-3113). */
export function adoptHeadlessWorkers(root: string): AdoptedRun[] {
  return scanRuns(workerRunsDirectory(root), workerRecordSchema).flatMap(({ directory, record, running }) => {
    if (!running || liveRun(record.name)) return [];
    const stop = new AbortController(), detached = new AbortController();
    return [{ name: record.name, role: 'worker' as const, work: record.work, subject: record.subject, directory, live: true, settled: watchWorker(record, directory, awaitHeadlessRun(directory, { signal: stop.signal, detached: detached.signal }), stop, detached) }];
  });
}
export const hasRunningWorker = (root: string): boolean => scanRuns(workerRunsDirectory(root), workerRecordSchema).some(entry => entry.running);
export const remoteWorkerRuns = (root: string): { work: string; host: string; startedAt: string; running: boolean }[] =>
  scanRuns(workerRunsDirectory(root), workerRecordSchema).flatMap(({ record, running }) => record.host ? [{ work: record.work, host: record.host, startedAt: record.startedAt, running }] : []).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
export const runningWorkerPlaces = (root: string): (string | null)[] => scanRuns(workerRunsDirectory(root), workerRecordSchema).filter(entry => entry.running).map(entry => entry.record.host ?? null);
export const liveWorkerHosts = (root: string) => remoteWorkerRuns(root).filter(run => run.running).map(run => run.host);
export const runningReviewPlaces = (root: string): { work: string; host: string | null }[] =>
  scanRuns(headlessRunsDirectory(root), sessionRecordSchema).filter(entry => entry.running).map(entry => ({ work: entry.record.work, host: entry.record.host ?? null }));
export const liveSessionHosts = (root: string) => [...liveWorkerHosts(root), ...runningReviewPlaces(root).flatMap(run => run.host ? [run.host] : [])];

/** The last of what a worker run printed, as text. Null for a run this installation does not hold. */
export function runLogTail(root: string, id: string, bytes = 4000): string | null {
  if (!z.string().uuid().safeParse(id).success || !existsSync(join(workerRunsDirectory(root), id))) return null;
  const size = logSize(root, id);
  return parseLog(readLogBytes(root, id, Math.max(0, size - 4 * bytes), 4 * bytes)).map(line => line.text).join('\n').slice(-bytes);
}
export function runSessionId(root: string, id: string): string | null {
  const head = readRunLog(root, id)?.lines.map(line => line.text).join('\n') ?? '';
  return runtimeSessionId(head) ?? runtimeSessionId(runLogTail(root, id, runLogChunkBytes) ?? '');
}
const logFile = (root: string, id: string) => join(workerRunsDirectory(root), id, runLogName);
const logSize = (root: string, id: string) => { try { return statSync(logFile(root, id)).size; } catch { return 0; } };
function readLogBytes(root: string, id: string, from: number, length: number): Buffer {
  let fd: number;
  try { fd = openSync(logFile(root, id), 'r'); } catch { return Buffer.alloc(0); }
  try { const buffer = Buffer.alloc(length); return buffer.subarray(0, readSync(fd, buffer, 0, length, from)); } finally { closeSync(fd); }
}
const parseLog = (bytes: Buffer) => bytes.toString('utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as RunLogLine]; } catch { return []; } });

export const runLogChunkBytes = 64 * 1024;
export interface RunLogLine { at: string; stream: 'stdout' | 'stderr'; text: string }
/** One bounded chunk of a worker run's log from byte `cursor`, whole lines only, with its record and ended state. */
export function readRunLog(root: string, id: string, cursor = 0): { run: HeadlessWorkerRecord; lines: RunLogLine[]; cursor: number; ended: boolean } | null {
  if (!z.string().uuid().safeParse(id).success) return null;
  const directory = join(workerRunsDirectory(root), id), run = readWorkerRecord(directory);
  if (!run) return null;
  const exited = readText(runFiles(directory).exit) !== null, size = logSize(root, id);
  const from = Math.max(0, Math.min(cursor, size)), chunk = readLogBytes(root, id, from, runLogChunkBytes);
  const whole = chunk.lastIndexOf(10) + 1 || (chunk.length === runLogChunkBytes ? chunk.length : 0);
  return { run, lines: parseLog(chunk.subarray(0, whole)), cursor: from + whole, ended: exited && from + whole >= size };
}
