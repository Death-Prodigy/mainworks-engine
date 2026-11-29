// Concern: GY-4152, GY-4153, GY-4154 — typed host repairs the Lead may queue for the loop (fixed list of kinds, no arbitrary shell arguments).
import { containedStepKinds, type ContainedStepKind } from './contained-step.js';

/** The fixed list of repair kinds the Lead may request. */
export const repairKinds = ['docker-builder-prune', 'toolchain', 'loop-env'] as const;
export type RepairKind = typeof repairKinds[number];

/** The failed host steps `docker-builder-prune` and `loop-env` may rerun. */
const hostRepairSteps = ['deploy-restart', 'trial-image'] as const;

/** The fixed list of environment variables `loop-env` may set on the loop unit. */
export const loopEnvVars = ['PATH', 'MISE_DATA_DIR'] as const;
export type LoopEnvVar = typeof loopEnvVars[number];

/** The failed steps a repair may rerun. */
export const repairSteps = [...hostRepairSteps, ...containedStepKinds] as const;
export type RepairStep = typeof repairSteps[number] | `${ContainedStepKind}:${string}`;

/** Ledger event kinds for queueing and recording a completed repair. */
export const leadRepairRequestEvent = 'lead.repair.requested';
export const leadRepairEvent = 'lead.repair';

/** The files on `main` that may declare toolchain versions for `lead repair toolchain`. */
export const toolchainDeclarationFiles = ['mise.toml', '.tool-versions', '.node-version'] as const;
export type ToolchainDeclarationFile = typeof toolchainDeclarationFiles[number];

export interface ToolVersionSpec {
  readonly tool: string;
  readonly version: string;
  readonly spec: string;
  readonly source: ToolchainDeclarationFile;
}

export interface RepairCommandSpec {
  readonly bin: string;
  readonly args: readonly string[];
  readonly text: string;
}

const commands: Record<'docker-builder-prune', RepairCommandSpec> = {
  // Never prune images, containers or volumes — build cache only.
  'docker-builder-prune': { bin: 'docker', args: ['builder', 'prune', '--force'], text: 'docker builder prune --force' },
};

const containedStepPattern = new RegExp(`^(${containedStepKinds.join('|')})(?::([A-Za-z][A-Za-z0-9_-]*-\\d+))?$`);

/** Parse a toolchain repair STEP (`review` or `review:GY-42`), or null if it is not a contained step. */
export function parseContainedRepairStep(value: string): { step: ContainedStepKind; workKey: string | null } | null {
  const match = containedStepPattern.exec(value);
  if (!match) return null;
  return { step: match[1] as ContainedStepKind, workKey: match[2] ?? null };
}

export const isRepairKind = (value: string): value is RepairKind => (repairKinds as readonly string[]).includes(value);
export const isRepairStep = (value: string): value is RepairStep =>
  (hostRepairSteps as readonly string[]).includes(value) || parseContainedRepairStep(value) !== null;

export function isRepairStepFor(kind: RepairKind, step: string): step is RepairStep {
  if (kind === 'toolchain') return parseContainedRepairStep(step) !== null;
  return (hostRepairSteps as readonly string[]).includes(step);
}

export const isLoopEnvVar = (value: string): value is LoopEnvVar => (loopEnvVars as readonly string[]).includes(value);
export const isValidLoopEnvTool = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,120}$/.test(value);

export const unknownRepairKindMessage = (kind: string) =>
  `Unknown repair kind "${kind}". Allowed kinds: ${repairKinds.join(', ')}`;

export const unknownRepairStepMessage = (step: string, kind?: RepairKind) => {
  if (kind === 'docker-builder-prune' || kind === 'loop-env') return `Unknown repair step "${step}" for ${kind}. Supported steps: ${hostRepairSteps.join(', ')}`;
  if (kind === 'toolchain') return `Unknown repair step "${step}" for ${kind}. Supported steps: ${containedStepKinds.join(', ')} (or STEP:KEY)`;
  return `Unknown repair step "${step}". Supported steps: ${repairSteps.join(', ')}`;
};

export const missingToolchainDeclarationMessage =
  'Refused: main declares no tool versions in .node-version, .tool-versions, or mise.toml';

export const missingMiseMessage = (host: string) =>
  `Refused: mise is missing on ${host}; install mise on the host (sudo and system packages are never used)`;

export const disallowedLoopEnvVarMessage = (envVar: string) =>
  `Disallowed loop-env variable "${envVar}". Allowed variables: ${loopEnvVars.join(', ')}`;

export const invalidLoopEnvToolMessage = (tool: string) =>
  `Invalid tool name "${tool}" for loop-env`;

export const repairCommand = (kind: 'docker-builder-prune'): RepairCommandSpec => commands[kind];

export type ParsedRepairArgs =
  | { kind: 'docker-builder-prune' | 'toolchain'; step: RepairStep; reason: string }
  | { kind: 'loop-env'; envVar: LoopEnvVar; tool: string; step: RepairStep; reason: string };

/** Parse and validate `mainworks lead repair KIND ...`. */
export function parseRepairArgs(args: readonly string[]): ParsedRepairArgs {
  const [kind, ...rest] = args;
  if (!kind) throw new Error(`Use mainworks lead repair KIND STEP REASON (kinds: ${repairKinds.join(', ')}; steps: ${repairSteps.join(', ')})`);
  if (!isRepairKind(kind)) throw new Error(unknownRepairKindMessage(kind));
  if (kind === 'loop-env') {
    const [envVar, tool, step, ...reasonParts] = rest;
    if (!envVar) throw new Error(`Use mainworks lead repair loop-env VAR TOOL STEP REASON (vars: ${loopEnvVars.join(', ')}; steps: ${hostRepairSteps.join(', ')})`);
    if (!isLoopEnvVar(envVar)) throw new Error(disallowedLoopEnvVarMessage(envVar));
    if (!tool) throw new Error(`Use mainworks lead repair loop-env ${envVar} TOOL STEP REASON (steps: ${hostRepairSteps.join(', ')})`);
    if (!isValidLoopEnvTool(tool)) throw new Error(invalidLoopEnvToolMessage(tool));
    if (!step) throw new Error(`Use mainworks lead repair loop-env ${envVar} ${tool} STEP REASON (steps: ${hostRepairSteps.join(', ')})`);
    if (!isRepairStepFor(kind, step)) throw new Error(unknownRepairStepMessage(step, kind));
    const reason = reasonParts.join(' ').trim();
    if (!reason) throw new Error('lead repair needs a REASON; every agent decision is attributable');
    return { kind, envVar, tool, step, reason };
  }
  const [step, ...reasonParts] = rest;
  const supported = kind === 'toolchain' ? `${containedStepKinds.join(', ')} (or STEP:KEY)` : hostRepairSteps.join(', ');
  if (!step) throw new Error(`Use mainworks lead repair ${kind} STEP REASON (steps: ${supported})`);
  if (!isRepairStepFor(kind, step)) throw new Error(unknownRepairStepMessage(step, kind));
  const reason = reasonParts.join(' ').trim();
  if (!reason) throw new Error('lead repair needs a REASON; every agent decision is attributable');
  return { kind, step, reason };
}

const validToolName = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;
const validToolVersion = /^[A-Za-z0-9][A-Za-z0-9_.+:/-]*$/;

function canonicalTool(tool: string): string {
  return tool === 'nodejs' ? 'node' : tool;
}

function normalizeVersion(tool: string, raw: string): string {
  const trimmed = raw.trim();
  return tool === 'node' ? trimmed.replace(/^v(?=\d)/, '') : trimmed;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseMiseTomlTools(text: string): { tool: string; version: string }[] {
  const entries: { tool: string; version: string }[] = [];
  let table = '';
  for (const rawLine of text.split('\n')) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { table = header[1]!.trim(); continue; }
    if (table !== 'tools') continue;
    const assign = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.:/-]+))\s*=\s*(.+)$/.exec(line);
    if (!assign) continue;
    const rawTool = (assign[1] ?? assign[2] ?? assign[3] ?? '').trim();
    const rhs = assign[4]!.trim();
    if (!rawTool) continue;
    const single = /^["']([^"']+)["']$/.exec(rhs);
    if (single) { entries.push({ tool: rawTool, version: single[1]! }); continue; }
    const obj = /^\{.*\bversion\s*=\s*["']([^"']+)["'].*\}$/.exec(rhs);
    if (obj) { entries.push({ tool: rawTool, version: obj[1]! }); continue; }
    const arr = /^\[(.+)\]$/.exec(rhs);
    if (arr) {
      for (const match of arr[1]!.matchAll(/["']([^"']+)["']/g)) {
        entries.push({ tool: rawTool, version: match[1]! });
      }
    }
  }
  return entries;
}

function parseToolVersionsFile(text: string): { tool: string; version: string }[] {
  const entries: { tool: string; version: string }[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [tool, ...versions] = line.split(/\s+/);
    if (!tool || !versions.length) continue;
    for (const version of versions) entries.push({ tool, version });
  }
  return entries;
}

function parseNodeVersionFile(text: string): { tool: string; version: string }[] {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (line) return [{ tool: 'node', version: line }];
  }
  return [];
}

/**
 * Parse tool versions declared on `main` across `mise.toml`, `.tool-versions`, and `.node-version`.
 * Higher-precedence files (`mise.toml` > `.tool-versions` > `.node-version`) win for the same tool;
 * non-overlapping tools combine. Invalid tool names or versions are ignored.
 */
export function parseToolchainDeclarations(files: {
  miseToml?: string | null;
  toolVersions?: string | null;
  nodeVersion?: string | null;
}): ToolVersionSpec[] {
  const sources: { source: ToolchainDeclarationFile; items: { tool: string; version: string }[] }[] = [
    { source: 'mise.toml', items: files.miseToml ? parseMiseTomlTools(files.miseToml) : [] },
    { source: '.tool-versions', items: files.toolVersions ? parseToolVersionsFile(files.toolVersions) : [] },
    { source: '.node-version', items: files.nodeVersion ? parseNodeVersionFile(files.nodeVersion) : [] },
  ];
  const seenTools = new Set<string>();
  const specs: ToolVersionSpec[] = [];
  for (const { source, items } of sources) {
    const declaredInThisFile = new Set<string>();
    for (const item of items) {
      const tool = canonicalTool(item.tool.trim());
      const version = normalizeVersion(tool, item.version);
      if (!validToolName.test(tool) || !validToolVersion.test(version)) continue;
      if (seenTools.has(tool)) continue;
      declaredInThisFile.add(tool);
      specs.push({ tool, version, spec: `${tool}@${version}`, source });
    }
    for (const tool of declaredInThisFile) seenTools.add(tool);
  }
  return specs;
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
