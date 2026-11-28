import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliCommand } from './registry.js';
import { containedStepKinds, formatShellArgv, type ContainedStepKind } from '../model/contained-step.js';
import { COMMAND_NAME } from '../model/product.js';

const validSteps = new Set<string>(containedStepKinds);

function runOnHost(argv: readonly string[], cwd: string, env: Record<string, string>, outputPath: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: string | null }> {
  return new Promise(resolve => {
    const out = createWriteStream(outputPath, { flags: 'w', mode: 0o600 });
    const effectiveCwd = existsSync(cwd) ? cwd : process.cwd();
    out.write(`# Command: ${formatShellArgv(argv)}\n`);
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

/** GY-4120: `mainworks repro review|proof|trial|worker GY-N` — reruns the recorded contained step command on this host and prints where its output went. */
export const reproCommands: readonly CliCommand[] = [
  {
    name: 'repro',
    help: [`  ${COMMAND_NAME} repro review|proof|trial|worker GY-N   Rerun a failed contained step on this host and print where its output went`],
    async run(context) {
      const step = context.id;
      const target = context.args[0];
      if (!step || !validSteps.has(step) || !target) {
        throw new Error(`Usage: ${COMMAND_NAME} repro review|proof|trial|worker GY-N`);
      }
      const { resolveWork } = await import('./context.js');
      const work = await resolveWork(context.api, target);
      const record = [...(work.containedFailures ?? [])].reverse().find(entry => entry.step === (step as ContainedStepKind));
      if (!record) {
        throw new Error(`No failed contained ${step} step is recorded on ${work.key}`);
      }
      const dir = mkdtempSync(join(tmpdir(), `mainworks-repro-${work.key}-${step}-`));
      const outputPath = join(dir, 'output.log');
      const result = await runOnHost(record.argv, record.cwd, record.env, outputPath);
      const outcome = result.spawnError ? `spawn error: ${result.spawnError}`
        : result.signal ? `signal ${result.signal}`
          : `exit ${result.code}`;
      console.log(`Repro ${work.key} ${step} (${outcome})`);
      console.log(`Command: ${formatShellArgv(record.argv)}`);
      console.log(`Output: ${outputPath}`);
    },
  },
];
