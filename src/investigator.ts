import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { claudeKnownTools } from './harness.js';
import { setting } from './setting.js';
import { acceptedFlags, accountHomeEnvironment, runtimeAdapter } from './master/runtimes.js';
import { onSearchPath, realRuntimeBinary } from './runtime-binary.js';

/**
 * GY-3530 / GY-4033 / GY-4206 / GY-4336: one throwaway read-only investigator on an exported copy
 * of the item head. Launches with the investigator account's own login home and a writable run
 * directory so runtimes never fail on a Builder's confined HOME or read-only XDG directories.
 */
const claudeReadTools = ['Read', 'Grep', 'Glob'] as const;
const claudeDisallowedTools = claudeKnownTools.filter(tool => !(claudeReadTools as readonly string[]).includes(tool));
export const investigatorReadOnlyArgs: Record<string, string[]> = {
  claude: ['-p', '--output-format', 'text', '--allowedTools', claudeReadTools.join(','), '--disallowedTools', claudeDisallowedTools.join(',')],
  codex: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
  opencode: ['run', '--agent', 'plan'],
  cursor: ['-p', '--output-format', 'text', '--mode', 'ask', '--trust'],
};

/** Runtimes whose one-shot form reads no stdin: the request is their last argument. */
const promptOnArgv = new Set(['cursor']);
/** Generic XDG variables set on normal Linux desktops that do not imply a runtime-specific login home. */
const genericXdgVariables = new Set(['XDG_DATA_HOME', 'XDG_CONFIG_HOME']);

export interface InvestigatorCandidate {
  account: string | null;
  runtime: string;
  kind: string;
  home: string | null;
  homeVariable: string | null;
  environment: Record<string, string>;
}

export type InvestigatorNote = { summary: string; evidence: string[] } | { failure: string };

const maxFailureLength = 2000;

function formatFailureLine(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxFailureLength ? oneLine : `${oneLine.slice(0, maxFailureLength - 3)}...`;
}

function candidateHomeVariable(candidate: Pick<InvestigatorCandidate, 'kind' | 'homeVariable'>): string | null {
  return candidate.homeVariable ?? runtimeAdapter(candidate.kind)?.home?.variable ?? null;
}

function isWritableDirectory(path: string | undefined): boolean {
  if (!path?.trim()) return false;
  try {
    accessSync(path, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep the caller's own login first when running inside a session that owns one: try (1) the
 * registered candidate whose home matches the caller's existing home variable, (2) a runtime-only
 * candidate of the caller's kind preserving that home (ignoring generic desktop XDG variables unless
 * the session itself runs that runtime), and (3) every other registered account in registry order.
 */
function orderInvestigatorCandidates(matching: InvestigatorCandidate[], baseEnv: NodeJS.ProcessEnv = process.env): InvestigatorCandidate[] {
  const callerHome = (candidate: Pick<InvestigatorCandidate, 'kind' | 'homeVariable'>) => {
    const variable = candidateHomeVariable(candidate);
    const value = variable ? baseEnv[variable]?.trim() : '';
    return value ? resolve(value) : null;
  };
  const callerAgentKind = setting('HERDR_AGENT_KIND', baseEnv);
  const sameHome: InvestigatorCandidate[] = [];
  const sameHomeRuntimes = new Set<string>();
  const rest: InvestigatorCandidate[] = [];
  for (const candidate of matching) {
    const own = callerHome(candidate);
    if (own && candidate.home && resolve(candidate.home) === own) {
      sameHome.push(candidate);
      sameHomeRuntimes.add(candidate.runtime);
    } else {
      rest.push(candidate);
    }
  }
  const callerKindRuntimeOnly: InvestigatorCandidate[] = [];
  const seenRuntimeOnly = new Set<string>(sameHomeRuntimes);
  for (const candidate of rest) {
    const variable = candidateHomeVariable(candidate);
    if (!variable || !callerHome(candidate) || seenRuntimeOnly.has(candidate.runtime)) continue;
    if (genericXdgVariables.has(variable) && callerAgentKind !== candidate.kind) continue;
    seenRuntimeOnly.add(candidate.runtime);
    callerKindRuntimeOnly.push({
      account: null,
      runtime: candidate.runtime,
      kind: candidate.kind,
      home: null,
      homeVariable: candidate.homeVariable,
      environment: candidate.environment,
    });
  }
  const filteredRest = rest.filter(candidate => !(candidate.account === null && candidate.home === null && seenRuntimeOnly.has(candidate.runtime)));
  return [...sameHome, ...callerKindRuntimeOnly, ...filteredRest];
}

function investigatorEnvironment(candidate: InvestigatorCandidate, baseEnv: NodeJS.ProcessEnv, runDir: string): NodeJS.ProcessEnv {
  const basePath = baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const runtimePath = candidate.environment.PATH;
  const mergedPath = runtimePath
    ? [...new Set([...runtimePath.split(delimiter), ...basePath.split(delimiter)].filter(Boolean))].join(delimiter)
    : basePath;
  const writableCache = join(runDir, 'cache');
  const writableState = join(runDir, 'state');
  const writableConfig = join(runDir, 'config');
  const writableData = join(runDir, 'data');
  const writableHome = join(runDir, 'home');
  for (const dir of [writableCache, writableState, writableConfig, writableData, writableHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const homeVariable = candidateHomeVariable(candidate);
  const keepCallerXdgData = candidate.home === null && homeVariable === 'XDG_DATA_HOME' && isWritableDirectory(baseEnv.XDG_DATA_HOME);
  const keepCallerXdgConfig = candidate.home === null && homeVariable === 'XDG_CONFIG_HOME' && isWritableDirectory(baseEnv.XDG_CONFIG_HOME);

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOME: isWritableDirectory(baseEnv.HOME) ? baseEnv.HOME : writableHome,
    XDG_CACHE_HOME: writableCache,
    XDG_STATE_HOME: writableState,
    XDG_CONFIG_HOME: keepCallerXdgConfig ? baseEnv.XDG_CONFIG_HOME : writableConfig,
    XDG_DATA_HOME: keepCallerXdgData ? baseEnv.XDG_DATA_HOME : writableData,
    MISE_NO_CONFIG: '1',
    ...candidate.environment,
    ...accountHomeEnvironment(candidate.kind, candidate.home),
    PATH: mergedPath,
  };
  if (homeVariable && candidate.home) env[homeVariable] = candidate.home;
  return env;
}

/** The last few lines a failed run printed: its stderr, or its stdout when stderr is empty (claude -p prints "Not logged in" there). */
function lastLines(stderr: string, stdout: string): string {
  const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);
  return (lines(stderr).length ? lines(stderr) : lines(stdout)).slice(-5).join(' / ');
}

function investigate(kind: string, program: string, args: string[], request: string, cwd: string, boundSeconds: number, env: NodeJS.ProcessEnv): Promise<{ stdout: string; failure?: string; exitFailure?: string; startFailure?: string }> {
  return new Promise(resolve => {
    const onArgv = promptOnArgv.has(kind);
    const child = spawn(program, onArgv ? [...args, request] : args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    child.stdin.on('error', () => {});
    child.stdin.end(onArgv ? '' : request);
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-256 * 1024); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, boundSeconds * 1000);
    child.on('error', error => { clearTimeout(timer); resolve({ stdout, startFailure: error.message }); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) return resolve({ stdout, failure: `The investigator ran past its ${boundSeconds}-second bound and was stopped.` });
      const said = lastLines(stderr, stdout);
      resolve(code === 0 ? { stdout } : { stdout, exitFailure: `exited with code ${code}${said ? `: ${said}` : ''}` });
    });
  });
}

export async function runInvestigator(input: {
  work: { key: string; title: string };
  head: string;
  question: string;
  candidates: InvestigatorCandidate[];
  registryError?: string | null;
  explicitKind?: string | null;
  boundSeconds?: number;
  repoDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): Promise<InvestigatorNote> {
  const explicitKind = input.explicitKind ?? null;
  const bound = input.boundSeconds ?? 600;
  const baseEnv = input.baseEnv ?? process.env;
  const repoDir = input.repoDir ?? process.cwd();
  const matching = input.candidates.filter(candidate => candidate.kind in investigatorReadOnlyArgs && (!explicitKind || candidate.kind === explicitKind));
  const candidates = orderInvestigatorCandidates(
    matching.length
      ? matching
      : (explicitKind ? [explicitKind] : Object.keys(investigatorReadOnlyArgs)).map(kind => ({ account: null, runtime: kind, kind, home: null, homeVariable: null, environment: {} })),
    baseEnv,
  );
  const request = `You are a read-only investigator on a copy of ${input.work.key} (${input.work.title}) at ${input.head}. Read the files here to answer one question; change nothing. Question: ${input.question}\nEnd with one JSON object: {"summary": "the plain answer in at most five sentences", "evidence": ["path/file.ts:LINE"]}.`;
  const checkout = mkdtempSync(join(tmpdir(), 'mainworks-ask-'));
  const runDir = mkdtempSync(join(tmpdir(), 'mainworks-ask-run-'));
  try {
    execFileSync('tar', ['-x', '-C', checkout], { input: execFileSync('git', ['archive', input.head], { cwd: repoDir, maxBuffer: 1 << 30 }) });
    execFileSync('chmod', ['-R', 'a-w', checkout]);
    const startFailures: string[] = [];
    const exitFailures: { label: string; hasAccount: boolean; detail: string }[] = [];
    let run: { stdout: string; failure?: string } | null = null;
    for (const candidate of candidates) {
      const label = candidate.account ? `${candidate.runtime} (account ${candidate.account})` : candidate.runtime;
      const env = investigatorEnvironment(candidate, baseEnv, runDir);
      const form = runtimeAdapter(candidate.kind)?.headless;
      const real = realRuntimeBinary(form?.program ?? candidate.kind, env);
      const program = onSearchPath(real, env.PATH);
      if (!program) {
        startFailures.push(`${label}: ${real} not found on PATH`);
        continue;
      }
      const optional = form?.optional ? await acceptedFlags(program, form.before, form.optional, env) : [];
      const attempt = await investigate(candidate.kind, program, [...investigatorReadOnlyArgs[candidate.kind]!, ...optional], request, checkout, bound, env);
      if (attempt.startFailure) {
        startFailures.push(`${label}: ${attempt.startFailure}`);
        continue;
      }
      if (attempt.exitFailure) {
        exitFailures.push({ label, hasAccount: !!candidate.account, detail: attempt.exitFailure });
        continue;
      }
      run = attempt;
      break;
    }
    if (!run && exitFailures.length) {
      const single = exitFailures.length === 1 && !startFailures.length ? exitFailures[0]! : null;
      if (single) {
        return { failure: formatFailureLine(single.hasAccount ? `The investigator failed on ${single.label}: ${single.detail}.` : `The investigator ${single.detail}.`) };
      }
      return { failure: formatFailureLine(`The investigator failed on every runtime: ${[...exitFailures.map(({ label, detail }) => `${label} ${detail}`), ...startFailures].join('; ')}.`) };
    }
    if (!run) {
      const registryNote = input.registryError ? `registry unavailable (${input.registryError}); ` : '';
      return { failure: formatFailureLine(`The investigator could not start: ${registryNote}tried ${startFailures.join('; ')}.`) };
    }
    if (run.failure) return { failure: formatFailureLine(run.failure) };
    const [{ z }, { jsonAnswer }] = await Promise.all([import('zod'), import('./headless-session.js')]);
    const answerSchema = z.object({ summary: z.string().trim().min(1), evidence: z.array(z.string().regex(/^\S+:\d+/, 'each entry is file:line')) });
    try { return jsonAnswer(run.stdout, answerSchema); }
    catch (error) { return { failure: formatFailureLine(`The investigator's answer could not be read: ${(error as Error).message}.`) }; }
  } finally {
    execFileSync('chmod', ['-R', 'u+w', checkout]);
    rmSync(checkout, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
}
