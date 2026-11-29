// Concern: GY-4152, GY-4154 — typed host repairs the Lead may queue for the loop (fixed list of kinds, no arbitrary shell arguments).

/** The fixed list of repair kinds the Lead may request. */
export const repairKinds = ['docker-builder-prune', 'loop-env'] as const;
export type RepairKind = typeof repairKinds[number];

/** The fixed list of environment variables `loop-env` may set on the loop unit. */
export const loopEnvVars = ['PATH', 'MISE_DATA_DIR'] as const;
export type LoopEnvVar = typeof loopEnvVars[number];

/** The failed steps a repair may rerun. */
export const repairSteps = ['deploy-restart', 'trial-image'] as const;
export type RepairStep = typeof repairSteps[number];

/** Ledger event kinds for queueing and recording a completed repair. */
export const leadRepairRequestEvent = 'lead.repair.requested';
export const leadRepairEvent = 'lead.repair';

export interface RepairCommandSpec {
  readonly bin: string;
  readonly args: readonly string[];
  readonly text: string;
}

const commands: Record<'docker-builder-prune', RepairCommandSpec> = {
  // Never prune images, containers or volumes — build cache only.
  'docker-builder-prune': { bin: 'docker', args: ['builder', 'prune', '--force'], text: 'docker builder prune --force' },
};

export const isRepairKind = (value: string): value is RepairKind => (repairKinds as readonly string[]).includes(value);
export const isRepairStep = (value: string): value is RepairStep => (repairSteps as readonly string[]).includes(value);
export const isLoopEnvVar = (value: string): value is LoopEnvVar => (loopEnvVars as readonly string[]).includes(value);
export const isValidLoopEnvTool = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,120}$/.test(value);

export const unknownRepairKindMessage = (kind: string) =>
  `Unknown repair kind "${kind}". Allowed kinds: ${repairKinds.join(', ')}`;

export const unknownRepairStepMessage = (step: string) =>
  `Unknown repair step "${step}". Supported steps: ${repairSteps.join(', ')}`;

export const disallowedLoopEnvVarMessage = (envVar: string) =>
  `Disallowed loop-env variable "${envVar}". Allowed variables: ${loopEnvVars.join(', ')}`;

export const invalidLoopEnvToolMessage = (tool: string) =>
  `Invalid tool name "${tool}" for loop-env`;

export const repairCommand = (kind: 'docker-builder-prune'): RepairCommandSpec => commands[kind];

export type ParsedRepairArgs =
  | { kind: 'docker-builder-prune'; step: RepairStep; reason: string }
  | { kind: 'loop-env'; envVar: LoopEnvVar; tool: string; step: RepairStep; reason: string };

/** Parse and validate `mainworks lead repair KIND ...`. */
export function parseRepairArgs(args: readonly string[]): ParsedRepairArgs {
  const [kind, ...rest] = args;
  if (!kind) throw new Error(`Use mainworks lead repair KIND STEP REASON (kinds: ${repairKinds.join(', ')}; steps: ${repairSteps.join(', ')})`);
  if (!isRepairKind(kind)) throw new Error(unknownRepairKindMessage(kind));
  if (kind === 'loop-env') {
    const [envVar, tool, step, ...reasonParts] = rest;
    if (!envVar) throw new Error(`Use mainworks lead repair loop-env VAR TOOL STEP REASON (vars: ${loopEnvVars.join(', ')}; steps: ${repairSteps.join(', ')})`);
    if (!isLoopEnvVar(envVar)) throw new Error(disallowedLoopEnvVarMessage(envVar));
    if (!tool) throw new Error(`Use mainworks lead repair loop-env ${envVar} TOOL STEP REASON (steps: ${repairSteps.join(', ')})`);
    if (!isValidLoopEnvTool(tool)) throw new Error(invalidLoopEnvToolMessage(tool));
    if (!step) throw new Error(`Use mainworks lead repair loop-env ${envVar} ${tool} STEP REASON (steps: ${repairSteps.join(', ')})`);
    if (!isRepairStep(step)) throw new Error(unknownRepairStepMessage(step));
    const reason = reasonParts.join(' ').trim();
    if (!reason) throw new Error('lead repair needs a REASON; every agent decision is attributable');
    return { kind, envVar, tool, step, reason };
  }
  const [step, ...reasonParts] = rest;
  if (!step) throw new Error(`Use mainworks lead repair ${kind} STEP REASON (steps: ${repairSteps.join(', ')})`);
  if (!isRepairStep(step)) throw new Error(unknownRepairStepMessage(step));
  const reason = reasonParts.join(' ').trim();
  if (!reason) throw new Error('lead repair needs a REASON; every agent decision is attributable');
  return { kind, step, reason };
}

/** Trim and bound command output to its tail. */
export function outputTail(text: string, maxChars = 1500): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(-maxChars);
}

/** Pure 128-bit digest of the full string (keeps src/model/ free of Node runtime imports). */
function digest128(text: string): string {
  const mask = 0xffff_ffff_ffff_ffffn;
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  for (let i = 0; i < text.length; i++) {
    const code = BigInt(text.charCodeAt(i));
    h1 = ((h1 ^ code) * 0x100000001b3n) & mask;
    h2 = ((h2 ^ (code + BigInt(i))) * 0x100000001b3n) & mask;
  }
  return h1.toString(16).padStart(16, '0') + h2.toString(16).padStart(16, '0');
}

/** Normalize a fault's full text into a stable fingerprint so unchanged faults match across CLI and loop regardless of length. */
export function faultFingerprintFor(step: RepairStep, detail: string | null | undefined, subject?: string | null): string | null {
  const normalized = (detail ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  return `${step}:${subject ?? ''}:${digest128(normalized)}`;
}

export interface QueuedLeadRepair {
  id: string;
  kind: RepairKind;
  step: RepairStep;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  faultFingerprint: string | null;
  envVar?: LoopEnvVar | null;
  tool?: string | null;
}

export interface LeadRepairCompletion {
  command: string;
  outputTail: string;
  verdict: 'passed' | 'failed';
  beforeOutput?: string | null;
  afterOutput?: string | null;
  faultFingerprint?: string | null;
  afterFingerprint?: string | null;
  escalation?: string | null;
}

export interface LeadRepairEventDetails extends LeadRepairCompletion {
  id: string;
  kind: RepairKind;
  step: RepairStep;
  reason: string;
  requestedBy: string;
  completedBy: string;
  completedAt: string;
  envVar?: LoopEnvVar | null;
  tool?: string | null;
}
