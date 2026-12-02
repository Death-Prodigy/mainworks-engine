import { defineCommands } from './registry.js';
import type { TrialOutput } from '../model/task-evidence.js';

const formatDuration = (ms: number) => {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${(seconds - minutes * 60).toFixed(1)}s`;
};

/** Renders an item's latest merge trial for `mainworks trial GY-N` (GY-4621). */
export function renderTrialOutput(key: string, trial: TrialOutput | null): string {
  if (!trial) return `No merge trial recorded for ${key}.`;
  const parts = [
    trial.outcome,
    ...(trial.build ? [`build ${trial.build}`] : []),
    formatDuration(trial.durationMs),
    ...(trial.host ? [`host ${trial.host}`] : []),
  ];
  const lines = [`${key} trial (${parts.join(', ')}) head ${trial.head.slice(0, 12)}`];
  if (trial.reason) lines.push(`Reason: ${trial.reason}`);
  if (trial.steps.length) {
    lines.push('Steps:');
    for (const step of trial.steps) {
      const host = step.host ? `  (${step.host})` : '';
      lines.push(`  ${step.step}  ${formatDuration(step.durationMs)}  ${step.result}${host}`);
    }
  }
  if (trial.failures.length) {
    lines.push('Failing tests:');
    for (const failure of trial.failures) {
      lines.push(`  ${failure.test}${failure.host ? ` (${failure.host})` : ''}`);
      if (failure.assertion) lines.push(failure.assertion);
    }
  }
  if (trial.cpu.length) {
    lines.push('CPU:');
    for (const line of trial.cpu) lines.push(`  ${line}`);
  }
  return lines.join('\n');
}

/** GY-4621: `mainworks trial GY-N [--json]` — reads the item's latest merge trial output through the control plane. */
export const trialCommands = defineCommands([{
  name: 'trial',
  scope: 'work',
  help: ['  trial GY-N [--json]          Print an item\'s latest merge trial steps, host, failing assertions and [cpu] lines'],
  async run({ args, api, print }, work) {
    const json = args.includes('--json');
    const data = await api(`work/${encodeURIComponent(work.id)}/trial`) as { key: string; trial: TrialOutput | null };
    if (json) return print(data);
    console.log(renderTrialOutput(data.key ?? work.key, data.trial ?? null));
  },
}]);
