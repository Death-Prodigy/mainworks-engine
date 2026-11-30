import { continuable, headlessArgs, headlessArgv, headlessPromptInput, headlessPromptNeedsFile, HeadlessConfigurationError } from './headless-argv.js';
export { continuable, HeadlessConfigurationError } from './headless-argv.js';
// Concern: headless sessions — reviews, and since GY-3259 workers (at the end of this file). A reviewer no longer needs a Herdr pane,
// a TUI start wait or a CLI call to post: its runtime runs once, non-interactively, as one child
// process in the session's checkout, under the same coordinator confinement and credential mask a
// pane session gets, and answers with one JSON object on its output. The launcher posts that
// answer through the route the session's CLI used, with the launch's own one-time token, so the
// reviewer identity, independence and every gate are unchanged. The child never holds that token.
// GY-3113: the child is detached like a headless Pi run (its own transient scope under a systemd
// service), writes its output to a run directory on disk, and a loop restart leaves it running:
// the next loop adopts it from that directory and posts its answer.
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

/**
 * One child run: the confined command line, its directory and environment in; its standard output
 * out, or a throw naming why it failed. `run` is the run's directory on disk, where the host's exec
 * keeps its output and exit so a restarted loop can adopt it; `detached` stops the wait without
 * stopping the child.
 */
export type HeadlessExec = (command: string, args: string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number; signal: AbortSignal; run: string; detached: AbortSignal; stdin?: string }) => Promise<string>;

/** The answer's text is bounded: what the run printed past this is ignored. */
const outputLimit = 1024 * 1024;
const readText = (file: string) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
/** GY-3717: when a prompt exceeds the inline limit and its runtime has no stdin form, write it to the run directory as 0600 and return its path. */
function writePromptFile(kind: string, prompt: string, directory: string, contract?: RegisteredLaunch | null): string | undefined {
  const file = runFiles(directory).prompt;
  if (!headlessPromptNeedsFile(kind, prompt, contract)) { rmSync(file, { force: true }); return undefined; }
  writeFileSync(file, prompt, { mode: 0o600 });
  return file;
}
/**
 * One child, detached (runner/pi.ts detachedLaunch): it leads its own session and, under a systemd
 * service, its own transient scope, so a stop of the loop's unit never takes it; stdin is closed
 * unless `options.stdin` supplies the prompt (GY-3696), and its output and exit go to its run directory. A non-zero exit or the bound is a failure naming
 * the last of its standard error, carrying what it printed as `output`.
 */
export const spawnHeadless: HeadlessExec = async (command, args, options) => {
  mkdirSync(options.run, { recursive: true, mode: 0o700 });
  const files = runFiles(options.run);
  rmSync(files.exit, { force: true });
  let stdinFile: string | undefined;
  if (options.stdin !== undefined) {
    stdinFile = files.stdin;
    writeFileSync(stdinFile, options.stdin, { mode: 0o600 });
  } else {
    rmSync(files.stdin, { force: true });
  }
  const id = basename(options.run), containment = runContainment(), launch = sessionLaunch(options.run, id, command, args, containment, [], stdinFile);
  let failure: string | null = null;
  let wake: (() => void) | null = null;
  const child = spawn(launch.file, launch.args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'ignore', 'ignore'], detached: true });
  child.on('error', error => { failure = `${command} could not be started: ${error.message}`; wake?.(); });
  child.once('exit', () => { wake?.(); });
  child.unref();
  const meta: RunMeta = { version: 1, id, command: command.slice(0, 4000), pid: child.pid ?? null, identity: child.pid ? processIdentity(child.pid) : null, containment, unit: launch.unit,
    startedAt: new Date().toISOString(), timeoutMs: options.timeoutMs, exitGraceMs: 0 };
  writeFileSync(runFiles(options.run).meta, JSON.stringify(meta), { mode: 0o600 });
  const reproArgv = unwrappedLaunchArgv([launch.file, ...launch.args], command, args);
  return awaitHeadlessRun(options.run, { signal: options.signal, detached: options.detached, failure: () => failure, onWake: fn => { wake = fn; } }).catch(error => {
    throw attachContainedStep(error instanceof Error ? error : new Error(String(error)), {
      step: 'review',
      label: command,
      argv: reproArgv,
      cwd: options.cwd,
      env: options.env,
      error: error instanceof Error ? error.message : String(error),
    });
  });
};

/**
 * GY-3414: what a run that exited with nothing on its standard error said on its standard output:
 * the message of its last JSON `error` event (OpenCode's `--format json` prints `Free usage limit
 * reached` there, and the wrapper's `bwrap exited with code 1` alone named no cause), or its last
 * plain line.
 */
const runtimeError = (stdout: string): string => {
  for (const line of stdout.trim().split('\n').reverse().map(entry => entry.trim()).filter(Boolean)) {
    let event: any;
    try { event = JSON.parse(line); } catch { return line.slice(0, 400); }
    if (event?.type === 'error') return String(event.error?.message ?? event.error?.data?.message ?? event.message ?? line).slice(0, 400);
  }
  return '';
};
/**
 * Wait on a detached child from its run directory, whoever started it: its standard output once it
 * exits 0; a throw on any other exit, on its bound (it is killed), on `signal` (it is stopped), or
 * when its process is gone without an exit. `detached` stops the wait and leaves the child running.
 */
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
      if (options.signal?.aborted) { const reason = options.signal.reason; signalRun(meta, 'SIGTERM'); return done(() => reject(new Error(`${command} was stopped: ${String(reason ?? 'cancelled')}`))); }
      if (Date.now() - Date.parse(meta.startedAt) > meta.timeoutMs) { signalRun(meta, 'SIGKILL'); return done(() => reject(new Error(`${command} ran past its ${Math.round(meta.timeoutMs / 60_000)}-minute bound and was killed`))); }
      timer = setTimeout(tick, options.pollMs ?? 250);
    };
    options.onWake?.(() => { if (!settled) tick(); });
    tick();
  });
}
export const defaultHeadlessExec = (): HeadlessExec => underTestRunner() ? async () => { throw new Error('A test must supply a headless model executable; the host runtime is never used by tests'); } : spawnHeadless;
/** A live child may return from dispatch after this startup observation; early failures move accounts first. */
export const headlessStartupMs = 1000;
/**
 * A worker run's startup observation (GY-3259): its supervisor checks its assignment with the
 * control plane before the runtime starts, so a run that stops at once on its provider's limit
 * notice has ended well inside this, and the dispatch moves to the next account before it returns.
 */
export const workerStartupMs = 10_000;

/**
 * The last JSON object the run printed that `schema` accepts. Runtimes print prose or a code fence
 * around it, so every `{` before the final `}` is tried, nearest first; a run whose answer does
 * not parse or does not match is refused naming why, which the retry hands back to the runtime.
 */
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

/** Runs one request answers in: a malformed, refused or failed answer is run once more with the reason, then given up as an unanswered session is. */
export const headlessAttempts = 2;
/** Each run's bound: two fit inside the launch's one-hour token. */
export const headlessRunMs = 25 * 60_000;

export interface HeadlessSession<T> {
  /** The session name the run is listed under, beside Herdr's panes, while it runs. */
  name: string; work: string; subject: string;
  kind: string; args: string[]; environment: Record<string, string>; directory: string;
  /** The registry account the run is on, which its token usage is recorded under (GY-3289). */
  account?: string | null;
  contract?: RegisteredLaunch | null; credentialMask?: CredentialMask; coordinatorRoot?: string;
  /** The session's role text (prepareSessionHarness), which a pane session reads from its role file: here it opens the request. */
  role?: string | null;
  prompt: string;
  /** The host's cores the session's test budget divides (GY-3401); the host's own by default. */
  cores?: number;
  /** Posts what the run printed; a throw refuses the answer and names why. */
  answer: (output: string) => Promise<T>;
  /** The loop root whose run directory holds the run, and how a restarted loop posts its answer: the route's adopter and what it needs, never a credential (GY-3113). */
  root: string; route: HeadlessRoute; context: Record<string, string>;
  exec: HeadlessExec;
  /** Holds the run's account until the notice's reset, as a pane launch's limit-notice exit does (dispatch/effects.ts `holdAccount`), so the request's next launch takes the next account. */
  holdAccount?: (notice: ExhaustionSignal) => Promise<{ until?: string; reason?: string; resetsAt?: string | null } | void>;
  /**
   * The run's agent exited saying its account is not logged in (GY-3218): holds that account under
   * the agent's message and answers with the launch on the role's next eligible account, where the
   * request runs again at once. A throw (no account left) ends the session with that reason.
   */
  moveAccount?: (reason: string, cause?: 'login' | 'limit' | 'configuration') => Promise<HeadlessAccountLaunch>;
  /** Persist the stable run and actual runtime beside the request's verdict. */
  onRun?: (run: { id: string; kind: string; reason?: string }) => Promise<void>;
  /** GY-4131: the added host the run goes to, as a builder's does (`mainworks host session`), and this machine's CLI that runs it; `prefix` runs on the host only, and `onLocalFallback` prepares local dependencies/serving when the run stays on or falls back to this machine. */
  remote?: { host: string; cli: string; prefix?: string[]; onLocalFallback?: () => Promise<string | void> };
  /** Startup observation window before declaring a headless child running; defaults to headlessStartupMs. */
  startupMs?: number;
}
/** What the account a headless run is on decides of its launch. */
export type HeadlessAccountLaunch = Pick<HeadlessSession<unknown>, 'kind' | 'account' | 'args' | 'environment' | 'contract' | 'credentialMask' | 'role'> & {
  /** GY-4086: when borrowing from a remote login home, the session itself wraps its runtime with `host login-home run` so write-back and lease release survive a planned Lead stop or restart. */
  loginHome?: LoginHomeHandover & { cliPath: string };
};

function loginHomeRunPrefix(loginHome: LoginHomeHandover & { cliPath: string }): string[] {
  return [
    process.execPath, loginHome.cliPath, 'host', 'login-home', 'run',
    '--url', loginHome.url, '--host', loginHome.host, '--account', loginHome.account,
    '--home', loginHome.home, '--token-file', loginHome.tokenFile,
    '--session-id', loginHome.sessionId, '--holder', loginHome.holder,
    ...(loginHome.factory ? ['--factory', loginHome.factory] : []),
    ...(loginHome.conversation ? ['--conversation', loginHome.conversation] : []),
    ...(loginHome.homeVariable ? ['--home-var', loginHome.homeVariable] : []),
    '--',
  ];
}

/**
 * The run's confined launch on one account: refused when its runtime has no one-task contract, its
 * folder cannot be trusted or it cannot be confined, exactly as a pane session is. `ownGitHubCredential`
 * is false for a worker, which reaches no keyring at all (GY-1523).
 */
async function prepareHeadlessRun(on: HeadlessAccountLaunch, prompt: string, directory: string, coordinatorRoot: string | undefined, ownGitHubCredential: boolean, cores?: number) {
  // GY-3401: the session's share of the host's test parallelism, recomputed at every launch; GY-3436: it caps Playwright's browsers too.
  const budget = String(sessionTestBudget(cores));
  on = { ...on, environment: { ...on.environment, VITEST_MAX_WORKERS: budget, PLAYWRIGHT_WORKERS: budget } };
  headlessArgs(on.kind, on.args, prompt, on.contract);
  assertLaunchable(on.kind, on.contract ? { ...on.contract, args: on.contract.headlessArgs ?? on.contract.args } : null);
  // GY-4086: when borrowing an account's login from a remote login home, never touch the login
  // home path on this machine's disk (trust records belong on the login home, not host B).
  const trust = on.loginHome ? undefined : await launchRecipe(on.kind)?.trust?.(directory, on.environment, on.args);
  const confinement = await sessionConfinement(on.kind, on.args, { directory, cwd: directory, environment: on.environment, ...(ownGitHubCredential ? { ownGitHubCredential: true } : { secretsBus: null }), credentialMask: on.credentialMask }, coordinatorRoot);
  if (trust) await launchRecipe(on.kind)?.verify?.(trust);
  const wrapper = confinement?.wrapper ?? [], args = wrapper.length ? confinedRuntimeArgs(on.kind, on.args) : on.args;
  // Every session carries the autonomy contract (GY-184), as a pane session's first request does.
  return { kind: on.kind, account: on.account ?? null, contract: on.contract, environment: on.environment, role: on.role, wrapper, args, request: carriedRequest(prompt, on.role), ...(on.loginHome ? { loginHome: on.loginHome } : {}) };
}
const carriedRequest = (prompt: string, role: HeadlessAccountLaunch['role']) => {
  const carried = withAutonomyContract(false, { request: prompt, role });
  return carried.role ? `${carried.role} ${carried.request}` : carried.request;
};

/**
 * Start a headless session: refused before anything runs when the runtime has no launch contract,
 * its folder cannot be trusted, or it cannot be confined — exactly as a pane session is. The run is
 * then listed under its session name while it lasts, so slots and supervision see it as a working
 * session; `settled` is its posted answer, or the reason no answer was accepted.
 */
export async function startHeadlessSession<T>(input: HeadlessSession<T>): Promise<{ settled: Promise<T> }> {
  let currentPrompt = input.prompt;
  const prepare = (on: HeadlessAccountLaunch) => prepareHeadlessRun(on, currentPrompt, input.directory, input.coordinatorRoot, true, input.cores);
  const prepareAccount = async (initial: HeadlessAccountLaunch) => {
    let on = initial;
    for (;;) {
      try { return await prepare(on); }
      catch (error) {
        if (!(error instanceof HeadlessConfigurationError) || !input.moveAccount) throw error;
        on = await input.moveAccount(error.message, 'configuration');
      }
    }
  };
  let launch = await prepareAccount(input);
  const controller = new AbortController(), detached = new AbortController(), startedAt = new Date().toISOString();
  const id = randomUUID(), runDirectory = resolve(headlessRunsDirectory(input.root), id);
  mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  const persist = (host?: string) => writeFileSync(join(runDirectory, sessionFile), JSON.stringify({ id, name: input.name, work: input.work, subject: input.subject, kind: launch.kind, account: launch.account, route: input.route, context: input.context, startedAt, ...(host ? { host } : {}) } satisfies HeadlessSessionRecord), { mode: 0o600 });
  persist();
  let settled!: Promise<T>;
  registerRun({ name: input.name, role: 'reviewer', work: input.work, subject: input.subject, agent: input.kind, run: {
    id, directory: runDirectory, events: [], onEvent: () => () => {}, cancel: reason => controller.abort(reason), detach: () => detached.abort(),
    result: () => settled.then(payload => ({ ok: true as const, tool: 'answer', payload, payloads: [payload] }), error => ({ ok: false as const, failure: { reason: 'no-payload' as const, detail: String(error?.message ?? error) }, payloads: [] })),
  } }, true);
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  settled = (async () => {
    let refused = '', runs = 0, forceLocal = false, fellBackToLocal = false, containedStep: ContainedStepInput | null = null;
    // GY-4120: the session's last failed contained launch travels on its rejection, for the launcher to record on the item.
    const withContained = (error: Error) => containedStep ? attachContainedStep(error, containedStep) : error;
    // What each run's runtime reported of its tokens is noted for the loop's usage report (GY-3289), whatever became of its answer.
    const noteUsage = () => {
      const printed = readText(runFiles(runDirectory).stdout);
      // A run that printed nothing never reached its runtime: there is no session to count.
      if (printed) noteRunUsage(input.root, { id: `${id}:${++runs}`, work: input.work, role: 'reviewer', account: launch.account, runtime: launch.kind, at: new Date().toISOString() }, printed);
    };
    for (let attempt = 1; ; attempt++) {
      const formatPrompt = () => attempt === 1 ? launch.request : `${launch.request}\n\nYour previous answer was not accepted: ${refused}. Answer again with the one JSON object asked for.`;
      let prompt = formatPrompt();
      const env = runEnvironment(process.env, launch.environment);
      let stdin = headlessPromptInput(launch.kind, prompt, launch.contract);
      let promptFile = writePromptFile(launch.kind, prompt, runDirectory, launch.contract);
      // GY-4131: on a ready host with room, as a builder runs (remote-session.ts); a prompt on stdin or in a file here keeps it on this machine.
      const host = !forceLocal && input.remote && stdin === undefined && !promptFile && remoteRuntimes.includes(launch.kind) ? input.remote.host : undefined;
      if (!host && input.remote?.onLocalFallback && !fellBackToLocal) {
        fellBackToLocal = true;
        const replaced = await input.remote.onLocalFallback();
        if (replaced) {
          currentPrompt = replaced;
          launch = { ...launch, request: carriedRequest(replaced, launch.role) };
          prompt = formatPrompt();
          stdin = headlessPromptInput(launch.kind, prompt, launch.contract);
          promptFile = writePromptFile(launch.kind, prompt, runDirectory, launch.contract);
        }
      }
      const localArgv = !host || !input.remote?.onLocalFallback ? [...(!host && launch.loginHome ? loginHomeRunPrefix(launch.loginHome) : []), ...launch.wrapper, ...await headlessArgv({ ...launch, promptFile }, prompt, env)] : null;
      const remotePrefix = input.remote?.prefix ?? [];
      const argv = host ? [...remoteSessionWords(host, input.remote!.cli, launch, input.remote!.onLocalFallback ? null : localArgv, join(runDirectory, sessionFile)), ...remotePrefix, ...await headlessArgv({ ...launch, remote: true }, prompt, env)] : localArgv!;
      const active = liveRun(input.name);
      if (active) active.agent = launch.kind;
      await input.onRun?.({ id, kind: launch.kind, ...(refused ? { reason: refused } : {}) });
      persist(host);
      let output: string | null = null;
      let startup: NodeJS.Timeout | undefined;
      try {
        const running = input.exec(argv[0]!, argv.slice(1), { cwd: input.directory, env, timeoutMs: headlessRunMs, signal: controller.signal, run: runDirectory, detached: detached.signal, ...(stdin !== undefined ? { stdin } : {}) });
        startup = setTimeout(ready, input.startupMs ?? headlessStartupMs);
        output = await running.finally(() => clearTimeout(startup));
        noteUsage();
        // A runtime asked for its JSON report wraps the answer in it.
        return await input.answer(runtimeReport(output).reply ?? output);
      } catch (error) {
        clearTimeout(startup);
        if (host && input.remote?.onLocalFallback && !forceLocal && !controller.signal.aborted && (error as { exitCode?: number | null })?.exitCode === remoteFallbackExit) {
          forceLocal = true;
          attempt--;
          continue;
        }
        if (output === null && !detached.signal.aborted) noteUsage();
        refused = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 400);
        containedStep = containedStepOf(error) ?? containedStep;
        // The provider's limit notice, read as a pane's is: the account is spent, so it is held and not run again.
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
        // A failed run whose agent said it is not logged in (GY-3218): its account is held and the request runs on the next.
        const loggedOut = output === null && input.moveAccount && !controller.signal.aborted ? detectLoggedOut(printed) : null;
        if (loggedOut) { launch = await prepareAccount(await input.moveAccount!(loggedOut, 'login')); attempt = 0; continue; }
        if (controller.signal.aborted || attempt >= headlessAttempts) throw withContained(new Error(`no answer accepted after ${attempt} run${attempt === 1 ? '' : 's'}: ${refused}`));
      }
    }
  })().finally(ready);
  void settled.catch(() => {}).finally(() => { endRun(input.name, runRecord(launch.kind, { events: [] }, null, startedAt, new Date().toISOString())); rmSync(runDirectory, { recursive: true, force: true }); });
  await started;
  return { settled };
}

/**
 * GY-3405, GY-4131: the `mainworks host session` words that run a session on an added host: its login homes handed over in memory,
 * its environment by name, this machine's confinement for its relayed calls, and the local command it starts instead when the host cannot.
 */
export function remoteSessionWords(host: string, cli: string, launch: Pick<HeadlessAccountLaunch, 'kind' | 'environment' | 'contract' | 'loginHome'> & { wrapper: readonly string[] }, localArgv: string[] | null, record: string): string[] {
  const forwarded = Object.keys(launch.environment).filter(name => !['GRAPHYARD_TOKEN_FILE', 'GRAPHYARD_TOKEN', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'PATH'].includes(name));
  const loginFlags = launch.loginHome
    ? ['--login-home-url', launch.loginHome.url, '--login-home-host', launch.loginHome.host, '--login-home-account', launch.loginHome.account, '--login-home-dir', launch.loginHome.home, '--login-home-token-file', launch.loginHome.tokenFile, '--session-id', launch.loginHome.sessionId, '--holder', launch.loginHome.holder, ...(launch.loginHome.factory ? ['--factory', launch.loginHome.factory] : []), ...(launch.loginHome.homeVariable ? ['--login-home-var', launch.loginHome.homeVariable] : [])]
    : runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind).flatMap(home => ['--home', home]);
  return [process.execPath, cli, 'host', 'session', host, ...loginFlags,
    ...forwarded.flatMap(name => ['--env', name]), '--cli', cli, ...(launch.wrapper.length ? ['--confine', JSON.stringify(launch.wrapper)] : []), ...(localArgv ? ['--local', JSON.stringify(localArgv)] : ['--no-local']), '--record', record, '--'];
}

// ---- Adoption after a loop restart (GY-3113) -------------------------------------------------------

export const headlessRunsDirectory = (root: string) => resolve(stateDirectory(root), 'headless-runs');
const sessionFile = 'session.json';
export type HeadlessRoute = 'review';
const sessionRecordSchema = z.object({ id: z.string().optional(), name: z.string().min(1).max(200), work: z.string().min(1).max(200), subject: z.string().min(1).max(200), kind: z.string().min(1).max(40),
  account: z.string().max(200).nullable().optional(), route: z.enum(['review']), context: z.record(z.string(), z.string()), startedAt: z.string().max(40),
  /** GY-4131: the added host the run's session runs on; absent on this machine. */ host: z.string().max(300).optional() });
export type HeadlessSessionRecord = z.infer<typeof sessionRecordSchema>;
/**
 * How a restarted loop finishes a route's run: posts what it printed (a throw refuses it) and then
 * settles the session either way, as the launch would have. Only one run: an adopted answer that
 * is refused settles the session unanswered, and its request relaunches.
 */
export type HeadlessAdopter = (session: HeadlessSessionRecord) => { answer: (output: string) => Promise<unknown>; settle: (failure: string | null) => Promise<unknown> };

/**
 * Adopt every headless run a stopped loop left in its run directory that no run of this process
 * holds: watch it until it ends (at once when it already has), post its answer through its route,
 * settle its session, and remove its directory. A run whose process is gone without an exit
 * settles unanswered.
 */
export function adoptHeadlessSessions(root: string, adopters: Record<HeadlessRoute, HeadlessAdopter>): AdoptedRun[] {
  const runsRoot = headlessRunsDirectory(root);
  let names: string[];
  try { names = readdirSync(runsRoot); } catch { return []; }
  return names.flatMap(name => {
    const directory = join(runsRoot, name);
    let session: HeadlessSessionRecord;
    try { session = sessionRecordSchema.parse(JSON.parse(readFileSync(join(directory, sessionFile), 'utf8'))); }
    catch { rmSync(directory, { recursive: true, force: true }); return []; }
    if (liveRun(session.name)) return [];
    const route = adopters[session.route](session), controller = new AbortController(), detached = new AbortController();
    const meta = readRunMeta(directory);
    let answered!: Promise<unknown>;
    registerRun({ name: session.name, role: 'reviewer', work: session.work, subject: session.subject, agent: session.kind, run: {
      id: session.id ?? name, directory, events: [], onEvent: () => () => {}, cancel: reason => controller.abort(reason), detach: () => detached.abort(),
      result: () => answered.then(payload => ({ ok: true as const, tool: 'answer', payload, payloads: [payload] }), error => ({ ok: false as const, failure: { reason: 'no-payload' as const, detail: String(error?.message ?? error) }, payloads: [] })),
    } }, true);
    answered = awaitHeadlessRun(directory, { signal: controller.signal, detached: detached.signal }).then(output => {
      noteRunUsage(root, { id: `${session.id ?? name}:adopted`, work: session.work, role: 'reviewer', account: session.account ?? null, runtime: session.kind, at: new Date().toISOString() }, output);
      return route.answer(runtimeReport(output).reply ?? output);
    });
    const settled = answered.then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 400))
      .then(failure => route.settle(failure)).catch(() => {}).then(() => {
        const record = runRecord(session.kind, { events: [] }, null, session.startedAt, new Date().toISOString());
        endRun(session.name, record);
        rmSync(directory, { recursive: true, force: true });
        return record;
      });
    return [{ name: session.name, role: 'reviewer' as const, work: session.work, subject: session.subject, directory, live: !!meta && runAlive(meta), settled }];
  });
}

// ---- Workers (GY-3259) -----------------------------------------------------------------------------

/**
 * Where a worker's runs live: in the loop's own installation state, never in the worktree the
 * worker writes, and kept after the run ends so its log stays readable through every handoff.
 */
export const workerRunsDirectory = (root: string) => resolve(stateDirectory(root), 'worker-runs');
const runLogName = 'log.jsonl';
const workerRecordSchema = z.object({ id: z.string().uuid(), name: z.string().min(1).max(200), work: z.string().min(1).max(200), epoch: z.number().int().positive(),
  principal: z.string().min(1).max(200), account: z.string().max(200).nullable(), kind: z.string().min(1).max(40), subject: z.string().min(1).max(300), startedAt: z.string().max(40),
  /** GY-3405: the added host the run's session runs on; absent on this machine. */ host: z.string().max(300).optional() });
export type HeadlessWorkerRecord = z.infer<typeof workerRecordSchema>;

export interface HeadlessWorker extends HeadlessAccountLaunch {
  /** The profile's agent name the run is listed under while it lasts, beside the role's other sessions. */
  name: string; work: string; subject: string; epoch: number; principal: string; account: string | null;
  /** The worktree the attempt was assigned; `supervisor` the `mainworks watch KEY EPOCH --` words that hold its lease. */
  directory: string; supervisor: string[]; coordinatorRoot?: string; prompt: string;
  root: string; exec: HeadlessExec; cores?: number;
  /** GY-3632: the runtime session this run continues; its request is then `prompt` alone, the session's next message. */
  session?: string | null;
  /** GY-4018: the usual prompt a continued run starts fresh with when its runtime cannot find that session. */
  freshPrompt?: string;
  /** The run's hard bound, the configured attempt ceiling; the loop's attempt bound stops a run without progress first. */
  timeoutMs: number;
  /** How long the start is watched (milliseconds, or a callback returning milliseconds or a promise resolved once live); `workerStartupMs` by default. */
  startupMs?: number | ((run: { account: string | null; epoch: number }) => number | Promise<void>);
  /** GY-3405: the added host the session runs on, and the `mainworks host session … --` words that run it there in place of this machine's confinement. */
  remote?: { host: string; words: string[] };
  /** Hears a run that outlived its startup observation end, with what it printed, once its process has ended. */
  settle?: (ended: { output: string; ok: boolean; containedStep?: ContainedStepInput | null }) => Promise<unknown>;
}

function stripLeadingSubsequence(argv: readonly string[], sub: readonly string[]): string[] {
  if (!sub.length) return [...argv];
  for (let i = 0; i <= argv.length - sub.length; i++) {
    if (sub.every((word, offset) => argv[i + offset] === word)) {
      return [...argv.slice(0, i), ...argv.slice(i + sub.length)];
    }
  }
  return [...argv];
}

/**
 * Start one worker run: its runtime's one-task form under `mainworks watch`, which claims nothing
 * itself but heartbeats the lease the launcher claimed under the worker's own identity, stops the
 * runtime the moment that lease is lost and releases it when the runtime exits without `complete`.
 * The run is watched for `workerStartupMs`; one that ended in that time is returned with what it
 * printed and whether it exited 0, so the launcher can move a spent account on before it returns. Otherwise it is listed as
 * a live session until it ends, and its log and record stay on disk after.
 */
export async function startHeadlessWorker(input: HeadlessWorker): Promise<{ id: string; ended: { output: string; ok: boolean; containedStep?: ContainedStepInput | null } | null }> {
  // One-shot roles never resume; retaining their transcripts would grow on every cycle.
  const persistConversation = input.work !== 'caretaker' && input.work !== 'planner' && continuable(input.kind, input.contract);
  const launch = await prepareHeadlessRun({ ...input, ...(input.loginHome && persistConversation ? { loginHome: { ...input.loginHome, conversation: `${input.loginHome.factory ?? input.loginHome.holder}:${input.work}` } } : {}) }, input.prompt, input.directory, input.coordinatorRoot, false, input.cores);
  const id = randomUUID(), directory = resolve(workerRunsDirectory(input.root), id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // GY-3584: the session's e2e serve (scripts/e2e-serve.mjs) takes a free port of its own, so reviews and trials keep the declared 4391.
  const env = runEnvironment(process.env, { ...launch.environment, GRAPHYARD_RUN_LOG: join(directory, runLogName), GRAPHYARD_E2E_SERVE_PORT: String(await freePort()) });
  const request = input.session ? input.prompt : launch.request;
  const stdin = headlessPromptInput(launch.kind, request, launch.contract);
  const promptFile = writePromptFile(launch.kind, request, directory, launch.contract);
  // GY-3405: on a host the container confines the runtime; its relayed `mainworks` calls run here under this machine's confinement, as a local worker's do.
  // A prompt too long for argv (on stdin or in a file here) keeps the session on this machine: the host's runtime has neither.
  let remote = input.remote && stdin === undefined && !promptFile ? (launch.wrapper.length ? [...input.remote.words.slice(0, -1), '--confine', JSON.stringify(launch.wrapper), '--'] : input.remote.words) : undefined;
  const record: HeadlessWorkerRecord = { id, name: input.name, work: input.work, epoch: input.epoch, principal: input.principal, account: input.account, kind: launch.kind, subject: input.subject.slice(0, 300), startedAt: new Date().toISOString(), ...(remote && input.remote ? { host: input.remote.host } : {}) };
  writeFileSync(join(directory, sessionFile), JSON.stringify(record), { mode: 0o600 });
  const localArgv = [...(!remote && launch.loginHome ? loginHomeRunPrefix(launch.loginHome) : []), ...launch.wrapper, ...await headlessArgv({ ...launch, session: input.session, promptFile }, request, env)];
  if (remote) remote = [...remote.slice(0, -1), '--local', JSON.stringify(localArgv), '--record', join(directory, sessionFile), '--'];
  const confinedArgv = remote ? [...remote, ...await headlessArgv({ ...launch, session: input.session, remote: true }, request, env)] : localArgv;
  const argv = [...input.supervisor, ...confinedArgv];
  // GY-4018: the supervisor starts this fresh command line, under the same lease, when the resume cannot find its conversation.
  const fresh = input.session && input.freshPrompt ? carriedRequest(input.freshPrompt, input.role) : null;
  if (fresh && headlessPromptInput(launch.kind, fresh, launch.contract) === undefined && !headlessPromptNeedsFile(launch.kind, fresh, launch.contract)) {
    const freshLocal = [...(!remote && launch.loginHome ? loginHomeRunPrefix(launch.loginHome) : []), ...launch.wrapper, ...await headlessArgv(launch, fresh, env)];
    const freshRemote = remote ? remote.map((word, index) => remote![index - 1] === '--local' ? JSON.stringify(freshLocal) : word) : undefined;
    writeFileSync(join(directory, 'fresh.json'), JSON.stringify(freshRemote ? [...freshRemote, ...await headlessArgv({ ...launch, remote: true }, fresh, env)] : freshLocal), { mode: 0o600 });
  }
  const workerContainedStep = (error: unknown): ContainedStepInput => {
    const raw = containedStepOf(error);
    const errorText = error instanceof Error ? error.message : String(error);
    if (raw) {
      return { ...raw, step: 'worker', argv: stripLeadingSubsequence(raw.argv, input.supervisor), error: raw.error || errorText };
    }
    return { step: 'worker', label: launch.kind, argv: confinedArgv, cwd: input.directory, env, error: errorText };
  };
  const stop = new AbortController(), detached = new AbortController();
  const running = input.exec(argv[0]!, argv.slice(1), { cwd: input.directory, env, timeoutMs: input.timeoutMs, signal: stop.signal, run: directory, detached: detached.signal, ...(stdin !== undefined ? { stdin } : {}) });
  const startupWait = typeof input.startupMs === 'function' ? input.startupMs({ account: input.account, epoch: input.epoch }) : (input.startupMs ?? workerStartupMs);
  const ended = await Promise.race([
    running.then(() => ({ ok: true as const, error: null as unknown }), (error: unknown) => ({ ok: false as const, error })),
    typeof startupWait === 'number'
      ? new Promise<null>(done => setTimeout(() => done(null), startupWait).unref())
      : startupWait.then(() => null),
  ]);
  const printed = () => runLogTail(input.root, id) ?? '';
  if (ended) {
    const containedStep = ended.ok ? null : workerContainedStep(ended.error);
    return { id, ended: { ok: ended.ok, output: printed(), ...(containedStep ? { containedStep } : {}) } };
  }
  void watchWorker(record, directory, running, stop, detached).then(async () => {
    if (detached.signal.aborted) return;
    const outcome = await running.then(() => ({ ok: true as const, error: null as unknown }), (error: unknown) => ({ ok: false as const, error }));
    const containedStep = outcome.ok ? null : workerContainedStep(outcome.error);
    await input.settle?.({ output: printed(), ok: outcome.ok, ...(containedStep ? { containedStep } : {}) });
  }).catch(() => {});
  return { id, ended: null };
}

/** Lists the run as a live worker session until it ends; stopping the loop detaches it, and the next loop adopts it. */
function watchWorker(record: HeadlessWorkerRecord, directory: string, running: Promise<unknown>, stop: AbortController, detached: AbortController) {
  registerRun({ name: record.name, role: 'worker', work: record.work, subject: record.subject, agent: record.kind, run: {
    id: record.id, directory, events: [], onEvent: () => () => {}, cancel: reason => stop.abort(reason), detach: () => detached.abort(),
    result: () => running.then(payload => ({ ok: true as const, tool: 'complete', payload, payloads: [payload] }), error => ({ ok: false as const, failure: { reason: 'no-payload' as const, detail: String(error?.message ?? error) }, payloads: [] })),
  } }, true);
  return running.catch(() => {}).then(() => {
    const ended = runRecord(record.kind, { events: [] }, null, record.startedAt, new Date().toISOString());
    if (!detached.signal.aborted) endRun(record.name, ended);
    return ended;
  });
}

/** Every worker run a stopped loop left running, adopted and listed again until it ends (GY-3113's restart adoption). */
export function adoptHeadlessWorkers(root: string): AdoptedRun[] {
  let names: string[];
  try { names = readdirSync(workerRunsDirectory(root)); } catch { return []; }
  return names.flatMap(name => {
    const directory = join(workerRunsDirectory(root), name), record = readWorkerRecord(directory), meta = readRunMeta(directory);
    if (!record || !meta || readText(runFiles(directory).exit) !== null || !runAlive(meta) || liveRun(record.name)) return [];
    const stop = new AbortController(), detached = new AbortController();
    const settled = watchWorker(record, directory, awaitHeadlessRun(directory, { signal: stop.signal, detached: detached.signal }), stop, detached);
    return [{ name: record.name, role: 'worker' as const, work: record.work, subject: record.subject, directory, live: true, settled }];
  });
}
/** Whether any headless builder session in `root` is still running (GY-3785). */
export function hasRunningWorker(root: string): boolean {
  let names: string[];
  try { names = readdirSync(workerRunsDirectory(root)); } catch { return false; }
  return names.some(name => {
    const directory = join(workerRunsDirectory(root), name);
    const record = readWorkerRecord(directory), meta = readRunMeta(directory);
    return !!record && !!meta && readText(runFiles(directory).exit) === null && runAlive(meta);
  });
}
/** GY-3405: every worker run that ran on an added host, newest first: its item, the host, when it started and whether it still runs. */
export function remoteWorkerRuns(root: string): { work: string; host: string; startedAt: string; running: boolean }[] {
  let names: string[];
  try { names = readdirSync(workerRunsDirectory(root)); } catch { return []; }
  return names.flatMap(name => {
    const directory = join(workerRunsDirectory(root), name), record = readWorkerRecord(directory), meta = readRunMeta(directory);
    return record?.host ? [{ work: record.work, host: record.host, startedAt: record.startedAt, running: !!meta && readText(runFiles(directory).exit) === null && runAlive(meta) }] : [];
  }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
/** GY-4004: where each worker run still running runs: its added host, or null on this machine. */
export function runningWorkerPlaces(root: string): (string | null)[] {
  let names: string[];
  try { names = readdirSync(workerRunsDirectory(root)); } catch { return []; }
  return names.flatMap(name => {
    const directory = join(workerRunsDirectory(root), name), record = readWorkerRecord(directory), meta = readRunMeta(directory);
    return record && meta && readText(runFiles(directory).exit) === null && runAlive(meta) ? [record.host ?? null] : [];
  });
}
/** The added host of each worker run still running, one entry per run. */
export const liveWorkerHosts = (root: string) => remoteWorkerRuns(root).filter(run => run.running).map(run => run.host);
/** GY-4131: each review run still running: its item and where it runs, its added host or null on this machine. */
export function runningReviewPlaces(root: string): { work: string; host: string | null }[] {
  let names: string[];
  try { names = readdirSync(headlessRunsDirectory(root)); } catch { return []; }
  return names.flatMap(name => {
    const directory = join(headlessRunsDirectory(root), name), meta = readRunMeta(directory);
    let record: HeadlessSessionRecord;
    try { record = sessionRecordSchema.parse(JSON.parse(readFileSync(join(directory, sessionFile), 'utf8'))); } catch { return []; }
    return meta && readText(runFiles(directory).exit) === null && runAlive(meta) ? [{ work: record.work, host: record.host ?? null }] : [];
  });
}
/** GY-4131: the added host of each builder and review session running now, one entry per session: what a host's session room counts. */
export const liveSessionHosts = (root: string) => [...liveWorkerHosts(root), ...runningReviewPlaces(root).flatMap(run => run.host ? [run.host] : [])];
export const readWorkerRecord = (directory: string) => { try { return workerRecordSchema.parse(JSON.parse(readFileSync(join(directory, sessionFile), 'utf8'))); } catch { return null; } };

/** The last of what a worker run printed, as text: what its limit notice, login refusal or crash is read from. Null for a run this installation does not hold. */
export function runLogTail(root: string, id: string, bytes = 4000): string | null {
  if (!z.string().uuid().safeParse(id).success || !existsSync(join(workerRunsDirectory(root), id))) return null;
  const size = logSize(root, id);
  return parseLog(readLogBytes(root, id, Math.max(0, size - 4 * bytes), 4 * bytes)).map(line => line.text).join('\n').slice(-bytes);
}
/** GY-3632: the runtime's own session id a worker run printed, read from the start and the end of its log; null when it printed none. */
export function runSessionId(root: string, id: string): string | null {
  const head = readRunLog(root, id)?.lines.map(line => line.text).join('\n') ?? '';
  return runtimeSessionId(head) ?? runtimeSessionId(runLogTail(root, id, runLogChunkBytes) ?? '');
}
const logFile = (root: string, id: string) => join(workerRunsDirectory(root), id, runLogName);
const logSize = (root: string, id: string) => { try { return statSync(logFile(root, id)).size; } catch { return 0; } };
/** Up to `length` bytes of a run's log from `from`, read without loading the rest. */
function readLogBytes(root: string, id: string, from: number, length: number): Buffer {
  let fd: number;
  try { fd = openSync(logFile(root, id), 'r'); } catch { return Buffer.alloc(0); }
  try { const buffer = Buffer.alloc(length); return buffer.subarray(0, readSync(fd, buffer, 0, length, from)); } finally { closeSync(fd); }
}
/** The whole JSON lines of a log chunk; a line cut at the chunk's start is not one. */
const parseLog = (bytes: Buffer) => bytes.toString('utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as RunLogLine]; } catch { return []; } });

/** The most a log read returns at once. */
export const runLogChunkBytes = 64 * 1024;
export interface RunLogLine { at: string; stream: 'stdout' | 'stderr'; text: string }
/**
 * One bounded chunk of a worker run's log from byte `cursor`, whole lines only, with the run's
 * record and whether it has ended; null for a run this installation does not hold. The lines were
 * redacted as they were written.
 */
export function readRunLog(root: string, id: string, cursor = 0): { run: HeadlessWorkerRecord; lines: RunLogLine[]; cursor: number; ended: boolean } | null {
  if (!z.string().uuid().safeParse(id).success) return null;
  const directory = join(workerRunsDirectory(root), id), run = readWorkerRecord(directory);
  if (!run) return null;
  const exited = readText(runFiles(directory).exit) !== null, size = logSize(root, id);
  const from = Math.max(0, Math.min(cursor, size)), chunk = readLogBytes(root, id, from, runLogChunkBytes);
  // Whole lines only: a chunk ends after its last newline, unless one line alone is longer than a chunk.
  const whole = chunk.lastIndexOf(10) + 1 || (chunk.length === runLogChunkBytes ? chunk.length : 0);
  return { run, lines: parseLog(chunk.subarray(0, whole)), cursor: from + whole, ended: exited && from + whole >= size };
}
