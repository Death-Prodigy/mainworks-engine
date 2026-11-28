import { COMMAND_NAME } from './product.js';

const secretValuePattern = /((?:authorization\s*:\s*)?bearer\s+|(?:token|password|passwd|secret|api[_-]?key|authorization)\s*[=:]\s*)\S+|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^@\s]+@/gi;
const maskSecrets = (value: string) => value.replace(secretValuePattern, (_match, label?: string, scheme?: string) => label ? `${label}[redacted]` : scheme ? `${scheme}[redacted]@` : '[redacted]');

export const containedStepKinds = ['review', 'proof', 'trial', 'worker'] as const;
export type ContainedStepKind = typeof containedStepKinds[number];

export interface ContainedStepFailure {
  step: ContainedStepKind;
  label?: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  error: string;
  sha?: string | null;
  at: string;
  repro: string;
}

export interface ContainedStepInput {
  step: ContainedStepKind;
  label?: string;
  argv: readonly string[];
  cwd: string;
  env: Record<string, string | undefined>;
  error: string;
  sha?: string | null;
}

const secretEnvKeyPattern = /(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|auth|credential|cookie|session[_-]?key|access[_-]?key|signing[_-]?key)/i;
const secretFlagPattern = /^--?(?:token|secret|password|passwd|api[_-]?key|auth)$/i;

export function isSecretEnvKey(key: string): boolean {
  return secretEnvKeyPattern.test(key);
}

export function maskContainedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    masked[key] = value && isSecretEnvKey(key) ? '[redacted]' : maskSecrets(value).slice(0, 4000);
  }
  return masked;
}

export function maskContainedArgv(argv: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i] ?? '');
    if (i >= 2 && argv[i - 2] === '--setenv' && isSecretEnvKey(String(argv[i - 1] ?? ''))) {
      result.push(raw ? '[redacted]' : '');
      continue;
    }
    if (i >= 1 && secretFlagPattern.test(String(argv[i - 1] ?? ''))) {
      result.push(raw ? '[redacted]' : '');
      continue;
    }
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(raw);
    if (assign && isSecretEnvKey(assign[1]!)) {
      result.push(`${assign[1]}=[redacted]`);
      continue;
    }
    result.push(maskSecrets(raw).slice(0, 4000));
  }
  return result;
}

export function reproCommandFor(step: ContainedStepKind, key: string): string {
  return `${COMMAND_NAME} repro ${step} ${key}`;
}

export function sanitizeContainedStep(input: ContainedStepInput, key: string, at: string): ContainedStepFailure {
  return {
    step: input.step,
    ...(input.label ? { label: input.label.slice(0, 200) } : {}),
    argv: maskContainedArgv(input.argv.slice(0, 500)),
    cwd: input.cwd.slice(0, 2000),
    env: maskContainedEnv(input.env),
    error: maskSecrets(input.error).slice(0, 4000),
    ...(input.sha ? { sha: input.sha } : {}),
    at,
    repro: reproCommandFor(input.step, key),
  };
}

/** Keeps the latest recorded failure per contained step kind, oldest first. */
export function upsertContainedFailure(existing: readonly ContainedStepFailure[] | undefined, next: ContainedStepFailure): ContainedStepFailure[] {
  return [...(existing ?? []).filter(entry => entry.step !== next.step), next];
}

/** Removes recorded failures for `step` (or all failures when `step` is omitted). */
export function clearContainedFailures(existing: readonly ContainedStepFailure[] | undefined, step?: ContainedStepKind): ContainedStepFailure[] | undefined {
  if (!existing?.length) return existing as ContainedStepFailure[] | undefined;
  const remaining = step ? existing.filter(entry => entry.step !== step) : [];
  return remaining.length ? remaining : undefined;
}

/** Failures that still apply to this item's current head (none once done or closed). */
export function activeContainedFailures(work: { stage?: string; candidate?: { sha: string } | null; containedFailures?: readonly ContainedStepFailure[] }): ContainedStepFailure[] {
  if (!work.containedFailures?.length || work.stage === 'done' || work.stage === 'closed') return [];
  const head = work.candidate?.sha ?? null;
  if (!head) return [...work.containedFailures];
  return work.containedFailures.filter(entry => !entry.sha || entry.sha === head);
}

/** Removes unique `--unit` arguments from a `systemd-run` launch so a rerun gets a fresh transient scope. */
export function stripSystemdUnit(argv: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word.startsWith('--unit=')) continue;
    if (word === '--unit' && i + 1 < argv.length) { i++; continue; }
    result.push(word);
  }
  return result;
}

/**
 * A detached launch's argv (systemd-run scope, CPU prefix) with its `/bin/sh -c` redirect wrapper
 * replaced by the command it wraps, so a rerun prints to the caller and needs no run directory.
 */
export function unwrappedLaunchArgv(argv: readonly string[], command: string, args: readonly string[]): string[] {
  const shell = argv.findIndex((word, index) => word === '/bin/sh' && argv[index + 1] === '-c');
  return stripSystemdUnit([...shell < 0 ? [] : argv.slice(0, shell), command, ...args]);
}

export const containedStepLabel: Record<ContainedStepKind, string> = {
  review: 'Product review',
  proof: 'Proof check',
  trial: 'Merge trial',
  worker: 'Builder launch',
};

export function formatShellArgv(argv: readonly string[]): string {
  return argv.map(word => /^[A-Za-z0-9_./:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`).join(' ');
}

const containedStepSymbol = Symbol.for('mainworks.containedStep');

export function attachContainedStep<T extends object>(error: T, step: ContainedStepInput): T {
  Object.defineProperty(error, containedStepSymbol, { value: step, enumerable: false, configurable: true });
  return error;
}

export function containedStepOf(error: unknown): ContainedStepInput | null {
  if (!error || typeof error !== 'object') return null;
  const value = (error as Record<symbol, unknown>)[containedStepSymbol];
  return value && typeof value === 'object' ? value as ContainedStepInput : null;
}
