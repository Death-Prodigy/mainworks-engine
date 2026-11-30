// Concern: GY-4436 — when a trial's rerun clears three or more failed checks together, file one
// burst item naming the trial, every check, and each machine's load and reachability at the time.
import { machineName } from './machine-load.js';

/** Three or more checks cleared together on one trial's rerun file one burst item instead of one flaky item per check. */
export const flakeBurstThreshold = 3;

export interface FlakeBurstMachine {
  host: string;
  local?: boolean;
  away: boolean;
  reason?: string;
  cores: number | null;
  busy?: number | null;
  celsius?: number | null;
}

export function formatFlakeBurstMachines(machines: readonly FlakeBurstMachine[]): string {
  if (!machines.length) return 'no machine readings recorded';
  return machines.map(machine => {
    const name = machine.local ? `${machineName(machine.host)} (this machine)` : machineName(machine.host);
    if (machine.away) return `${name}: unreachable${machine.reason ? ` (${machine.reason})` : ''}`;
    const load = machine.busy == null ? 'load unknown' : `${Math.round(machine.busy * 10) / 10} of ${machine.cores ?? '?'} cores busy`;
    const temp = machine.celsius == null ? '' : `, ${Math.round(machine.celsius)}°C`;
    return `${name}: reachable, ${load}${temp}`;
  }).join('; ');
}

export function flakeBurstFiling(input: {
  trial: string;
  checks: readonly string[];
  machines: readonly FlakeBurstMachine[];
}): { key: string; title: string; description: string } {
  const checks = [...new Set(input.checks)];
  const machines = formatFlakeBurstMachines(input.machines);
  return {
    key: 'flake-burst:trial',
    title: `Flake burst in ${input.trial} (${checks.length} checks passed on rerun)`.slice(0, 200),
    description: [
      `${checks.length} checks failed together in ${input.trial} and passed on rerun of the same tree: ${checks.join(', ')}.`,
      `Machines at the time: ${machines}.`,
      'Investigate trial load, machine reachability, or shared contention rather than fixing each check as an isolated flake.',
    ].join('\n\n'),
  };
}
