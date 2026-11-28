// Concern: GY-4152 — typed host repairs the Lead may queue for the loop (fixed list of kinds, no arbitrary shell arguments).

/** The fixed list of repair kinds the Lead may request. */
export const repairKinds = ['docker-builder-prune'] as const;
export type RepairKind = typeof repairKinds[number];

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

const commands: Record<RepairKind, RepairCommandSpec> = {
  // Never prune images, containers or volumes — build cache only.
  'docker-builder-prune': { bin: 'docker', args: ['builder', 'prune', '--force'], text: 'docker builder prune --force' },
};

export const isRepairKind = (value: string): value is RepairKind => (repairKinds as readonly string[]).includes(value);
export const isRepairStep = (value: string): value is RepairStep => (repairSteps as readonly string[]).includes(value);

export const unknownRepairKindMessage = (kind: string) =>
  `Unknown repair kind "${kind}". Allowed kinds: ${repairKinds.join(', ')}`;

export const unknownRepairStepMessage = (step: string) =>
  `Unknown repair step "${step}". Supported steps: ${repairSteps.join(', ')}`;

export const repairCommand = (kind: RepairKind): RepairCommandSpec => commands[kind];

/** Parse and validate `mainworks lead repair KIND STEP REASON`. */
export function parseRepairArgs(args: readonly string[]): { kind: RepairKind; step: RepairStep; reason: string } {
  const [kind, step, ...rest] = args;
  if (!kind) throw new Error(`Use mainworks lead repair KIND STEP REASON (kinds: ${repairKinds.join(', ')}; steps: ${repairSteps.join(', ')})`);
  if (!isRepairKind(kind)) throw new Error(unknownRepairKindMessage(kind));
  if (!step) throw new Error(`Use mainworks lead repair ${kind} STEP REASON (steps: ${repairSteps.join(', ')})`);
  if (!isRepairStep(step)) throw new Error(unknownRepairStepMessage(step));
  const reason = rest.join(' ').trim();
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
}
