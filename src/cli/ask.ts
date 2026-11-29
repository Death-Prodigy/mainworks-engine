import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { defineCommands } from './registry.js';
import { claudeKnownTools } from '../harness.js';
import { setting } from '../setting.js';
import { acceptedFlags, runtimeAdapter } from '../master/runtimes.js';

/**
 * GY-3530: one throwaway read-only investigator. The item's head is exported (git archive, no
 * link back to the repository) into a read-only temporary folder; one headless run answers the
 * question there with read tools only, under a time bound, holding no lease. Its answer — or one
 * plain failure line — is recorded on the item's history, where the next attempt finds it.
 * GY-3898: the request goes on stdin, as headless sessions take large prompts (GY-3713); a trailing
 * argument after Claude's variadic tool lists was read as one more tool, leaving no prompt.
 * GY-4033: resolve the investigator's runtime the way worker launches do — from the control-plane
 * registry's account, program path and environment — rather than spawning a bare `claude` on the
 * caller's PATH; when no runtime can start, name every runtime tried and why each failed.
 * GY-4056: build Claude's read-only permission lists from claudeKnownTools so removed or legacy
 * tool names (MultiEdit, Task) never cause Claude Code to exit on startup.
 * GY-4206: an opencode or cursor worker's session masks every Claude and Codex login, so those print
 * "Not logged in" and exit 1. A runtime that exits non-zero hands over to the next one, the worker's
 * own runtime among them (read-only: cursor's ask mode, opencode's plan agent), and a failure keeps
 * the last lines the investigator printed.
 */
const claudeReadTools = ['Read', 'Grep', 'Glob'] as const;
const claudeDisallowedTools = claudeKnownTools.filter(tool => !(claudeReadTools as readonly string[]).includes(tool));
const readOnlyArgs: Record<string, string[]> = {
  claude: ['-p', '--output-format', 'text', '--allowedTools', claudeReadTools.join(','), '--disallowedTools', claudeDisallowedTools.join(',')],
  codex: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
  opencode: ['run', '--agent', 'plan'],
  cursor: ['-p', '--output-format', 'text', '--mode', 'ask', '--trust'],
};
/** Runtimes whose one-shot form reads no stdin: the request is their last argument. */
const promptOnArgv = new Set(['cursor']);

interface InvestigatorCandidate {
  account: string | null;
  runtime: string;
  kind: string;
  home: string | null;
  homeVariable: string | null;
  environment: Record<string, string>;
}

type Note = { summary: string; evidence: string[] } | { failure: string };

const maxFailureLength = 2000;

function formatFailureLine(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxFailureLength ? oneLine : `${oneLine.slice(0, maxFailureLength - 3)}...`;
}

function candidateHomeVariable(candidate: Pick<InvestigatorCandidate, 'kind' | 'homeVariable'>): string | null {
  return candidate.homeVariable ?? runtimeAdapter(candidate.kind)?.home?.variable ?? null;
}

/**
 * Keep the caller's own login first: in a confined session, every other account's home is masked
 * unreadable (GY-1856, GY-3228). Try (1) the registered candidate whose home matches the caller's
 * existing home variable, (2) a runtime-only candidate of the caller's kind preserving that home,
 * and (3) only then other accounts' homes.
 */
function orderInvestigatorCandidates(matching: InvestigatorCandidate[], baseEnv: NodeJS.ProcessEnv = process.env): InvestigatorCandidate[] {
  const callerHome = (candidate: Pick<InvestigatorCandidate, 'kind' | 'homeVariable'>) => {
    const variable = candidateHomeVariable(candidate);
    const value = variable ? baseEnv[variable]?.trim() : '';
    return value ? resolve(value) : null;
  };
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
    if (!callerHome(candidate) || seenRuntimeOnly.has(candidate.runtime)) continue;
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

function investigatorEnvironment(candidate: InvestigatorCandidate, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const basePath = baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const runtimePath = candidate.environment.PATH;
  const mergedPath = runtimePath
    ? [...new Set([...runtimePath.split(delimiter), ...basePath.split(delimiter)].filter(Boolean))].join(delimiter)
    : basePath;
  const env: NodeJS.ProcessEnv = { ...baseEnv, MISE_NO_CONFIG: '1', ...candidate.environment, PATH: mergedPath };
  const homeVariable = candidateHomeVariable(candidate);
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

export const askCommands = defineCommands([{
  name: 'ask',
  scope: 'work',
  help: ['  ask GY-N QUESTION            One read-only investigator answers on the item head; the answer is noted on the item'],
  async run({ args, api, print, individualHostId }, work) {
    const question = args.join(' ').trim();
    if (!question) throw new Error('Use ask GY-N QUESTION');
    const head: string = work.candidate?.sha ?? work.workspaces?.at(-1)?.branch ?? 'HEAD';
    const explicitKind = setting('ASK_RUNTIME'), bound = Number(setting('ASK_TIMEOUT_SECONDS') ?? 600);
    if (explicitKind && !readOnlyArgs[explicitKind]) throw new Error(`GRAPHYARD_ASK_RUNTIME must be one of ${Object.keys(readOnlyArgs).join(', ')}`);
    const host = individualHostId();
    let registryError: string | null = null;
    const registered: InvestigatorCandidate[] = await api(`agent-registry/investigator?host=${encodeURIComponent(host)}`)
      .then((body: any) => Array.isArray(body?.candidates) ? body.candidates : [])
      .catch((error: unknown) => {
        registryError = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
        return [];
      });
    const matching = registered.filter(candidate => candidate.kind in readOnlyArgs && (!explicitKind || candidate.kind === explicitKind));
    const candidates = orderInvestigatorCandidates(
      matching.length
        ? matching
        : (explicitKind ? [explicitKind] : Object.keys(readOnlyArgs)).map(kind => ({ account: null, runtime: kind, kind, home: null, homeVariable: null, environment: {} })),
    );
    const request = `You are a read-only investigator on a copy of ${work.key} (${work.title}) at ${head}. Read the files here to answer one question; change nothing. Question: ${question}\nEnd with one JSON object: {"summary": "the plain answer in at most five sentences", "evidence": ["path/file.ts:LINE"]}.`;
    const checkout = mkdtempSync(join(tmpdir(), 'mainworks-ask-'));
    let note: Note;
    try {
      execFileSync('tar', ['-x', '-C', checkout], { input: execFileSync('git', ['archive', head], { maxBuffer: 1 << 30 }) });
      execFileSync('chmod', ['-R', 'a-w', checkout]);
      const { onSearchPath, realRuntimeBinary } = await import('../runtime-binary.js');
      const startFailures: string[] = [], exitFailures: { label: string; detail: string }[] = [];
      let run: { stdout: string; failure?: string } | null = null;
      for (const candidate of candidates) {
        const label = candidate.account ? `${candidate.runtime} (account ${candidate.account})` : candidate.runtime;
        const env = investigatorEnvironment(candidate);
        const form = runtimeAdapter(candidate.kind)?.headless;
        const real = realRuntimeBinary(form?.program ?? candidate.kind, env);
        const program = onSearchPath(real, env.PATH);
        if (!program) {
          startFailures.push(`${label}: ${real} not found on PATH`);
          continue;
        }
        const optional = form?.optional ? await acceptedFlags(program, form.before, form.optional, env) : [];
        const attempt = await investigate(candidate.kind, program, [...readOnlyArgs[candidate.kind]!, ...optional], request, checkout, bound, env);
        if (attempt.startFailure) {
          startFailures.push(`${label}: ${attempt.startFailure}`);
          continue;
        }
        if (attempt.exitFailure) {
          exitFailures.push({ label, detail: attempt.exitFailure });
          continue;
        }
        run = attempt;
        break;
      }
      if (!run && exitFailures.length) {
        const only = exitFailures.length === 1 && !startFailures.length ? exitFailures[0]!.detail : null;
        note = { failure: formatFailureLine(`The investigator ${only ?? `failed on every runtime: ${[...exitFailures.map(({ label, detail }) => `${label} ${detail}`), ...startFailures].join('; ')}`}.`) };
      } else if (!run) {
        const registryNote = registryError ? `registry unavailable (${registryError}); ` : '';
        note = { failure: formatFailureLine(`The investigator could not start: ${registryNote}tried ${startFailures.join('; ')}.`) };
      } else if (run.failure) note = { failure: formatFailureLine(run.failure) };
      else {
        const [{ z }, { jsonAnswer }] = await Promise.all([import('zod'), import('../headless-session.js')]);
        const answerSchema = z.object({ summary: z.string().trim().min(1), evidence: z.array(z.string().regex(/^\S+:\d+/, 'each entry is file:line')) });
        try { note = jsonAnswer(run.stdout, answerSchema); } catch (error) { note = { failure: formatFailureLine(`The investigator's answer could not be read: ${(error as Error).message}.`) }; }
      }
    } finally {
      execFileSync('chmod', ['-R', 'u+w', checkout]);
      rmSync(checkout, { recursive: true, force: true });
    }
    return print(await api(`work/${encodeURIComponent(work.id)}/note`, { question, head, ...note }));
  },
}]);
