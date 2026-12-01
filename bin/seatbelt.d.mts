// Types for bin/seatbelt.mjs.
export const sandboxExec: string;
export function canonical(path: string): string;
export function seatbeltPlan(argv: readonly string[], env?: NodeJS.ProcessEnv, scratchRoot?: () => string): { profile: string; environment: NodeJS.ProcessEnv; cwd: string | null; command: string[] };
export function parseSocketConfinement(command: readonly string[]): { writable: string[]; sockets: string[]; command: string[] } | null;
export function main(argv?: string[]): void;
