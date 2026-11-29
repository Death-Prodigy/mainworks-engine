import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliCommand } from './registry.js';
import { activeContainedFailures, containedStepKinds, formatShellArgv, type ContainedStepKind } from '../model/contained-step.js';
import { COMMAND_NAME } from '../model/product.js';

const validSteps = new Set<string>(containedStepKinds);
const redactedMarker = '[redacted]';

/**
 * Restores masked secret values from the host's own environment (and the caller's Mainworks token
 * for `MAINWORKS_TOKEN` / `GRAPHYARD_TOKEN`) so the rerun executes with real credentials rather
 * than literal `[redacted]`. Any key that cannot be restored is omitted from the child env and
 * listed in `unrestored`.
 */
export function restoreReproSecrets(
  argv: readonly string[],
  env: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv = process.env,
  hostToken?: string,
): { argv: string[]; env: Record<string, string>; unrestored: string[] } {
  const lookup = (key: string): string | undefined => {
    const fromEnv = hostEnv[key];
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
    if ((key === 'MAINWORKS_TOKEN' || key === 'GRAPHYARD_TOKEN') && hostToken) return hostToken;
    return undefined;
  };
  const unrestored = new Set<string>();
  const restoredEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value.includes(redactedMarker)) {
      const secret = lookup(key);
      if (secret !== undefined) restoredEnv[key] = secret;
      else unrestored.add(key);
    } else {
      restoredEnv[key] = value;
    }
  }
  const restoredArgv = [...argv];
  for (let i = 0; i < restoredArgv.length; i++) {
    const word = restoredArgv[i]!;
    if (!word.includes(redactedMarker)) continue;
    if (i >= 2 && restoredArgv[i - 2] === '--setenv' && word === redactedMarker) {
      const key = restoredArgv[i - 1]!;
      const secret = lookup(key);
      if (secret !== undefined) restoredArgv[i] = secret;
      else unrestored.add(key);
      continue;
    }
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=\[redacted\]$/.exec(word);
    if (assign) {
      const key = assign[1]!;
      const secret = lookup(key);
      if (secret !== undefined) restoredArgv[i] = `${key}=${secret}`;
      else unrestored.add(key);
      continue;
    }
    unrestored.add(i >= 1 && /^--?/.test(restoredArgv[i - 1]!) ? restoredArgv[i - 1]! : `argv[${i}]`);
  }
  return { argv: restoredArgv, env: restoredEnv, unrestored: [...unrestored].sort() };
}

function runOnHost(argv: readonly string[], displayArgv: readonly string[], cwd: string, env: Record<string, string>, outputPath: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: string | null }> {
  return new Promise(resolve => {
    const out = createWriteStream(outputPath, { flags: 'w', mode: 0o600 });
    const effectiveCwd = existsSync(cwd) ? cwd : process.cwd();
    out.write(`# Command: ${formatShellArgv(displayArgv)}\n`);
    out.write(`# Cwd: ${effectiveCwd}${effectiveCwd !== cwd ? ` (recorded cwd ${cwd} no longer exists)` : ''}\n\n`);
    const child = spawn(argv[0]!, argv.slice(1), { cwd: effectiveCwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.pipe(out, { end: false });
    child.stderr?.pipe(out, { end: false });
    let settled = false;
    const finish = (result: { code: number | null; signal: NodeJS.Signals | null; spawnError: string | null }) => {
      if (settled) return;
      settled = true;
      const summary = result.spawnError ? `\n# Spawn error: ${result.spawnError}\n`
        : result.signal ? `\n# Signal: ${result.signal}\n`
          : `\n# Exit code: ${result.code}\n`;
      out.end(summary, () => resolve(result));
    };
    child.on('error', error => finish({ code: null, signal: null, spawnError: error.message }));
    child.on('close', (code, signal) => finish({ code, signal, spawnError: null }));
  });
}

/** GY-4120, GY-4158: `mainworks repro review|proof|worker GY-N` — reruns the recorded contained step command on this host and prints where its output went. */
export const reproCommands: readonly CliCommand[] = [
  {
    name: 'repro',
    help: [`  ${COMMAND_NAME} repro review|proof|worker GY-N        Rerun a failed contained review, proof or worker launch on this host and print where its output went`],
    async run(context) {
      const step = context.id;
      const target = context.args[0];
      if (!step || !validSteps.has(step) || !target) {
        throw new Error(`Usage: ${COMMAND_NAME} repro review|proof|worker GY-N`);
      }
      const { resolveWork } = await import('./context.js');
      const work = await resolveWork(context.api, target);
      const record = [...activeContainedFailures(work)].reverse().find(entry => entry.step === (step as ContainedStepKind));
      if (!record) {
        throw new Error(`No failed ${step} step is recorded on ${work.key}${work.candidate?.sha ? ` for ${work.candidate.sha.slice(0, 8)}` : ''}`);
      }
      const hostToken = await context.individualToken().catch(() => undefined);
      const restored = restoreReproSecrets(record.argv, record.env, process.env, hostToken);
      console.log(`Command: ${formatShellArgv(record.argv)}`);
      if (restored.unrestored.length) {
        console.log(`Unrestored secrets (not set in host environment): ${restored.unrestored.join(', ')}`);
      }
      const dir = mkdtempSync(join(tmpdir(), `mainworks-repro-${work.key}-${step}-`));
      const outputPath = join(dir, 'output.log');
      const result = await runOnHost(restored.argv, record.argv, record.cwd, restored.env, outputPath);
      const outcome = result.spawnError ? `spawn error: ${result.spawnError}`
        : result.signal ? `signal ${result.signal}`
          : `exit ${result.code}`;
      console.log(`Repro ${work.key} ${step} (${outcome})`);
      console.log(`Output: ${outputPath}`);
    },
  },
];
