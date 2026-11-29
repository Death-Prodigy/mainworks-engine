// Concern: GY-4152, GY-4153, GY-4154 — loop execution of queued Lead host repairs (docker-builder-prune, toolchain install via mise + confined rerun, loop-env drop-in + restart + rerun + rollback).
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { hostname } from 'node:os';
import { hostCausesClearPath } from '../dispatch/cursor.js';
import { hostCausesClearedAt } from '../dispatch/host-cause.js';
import { imageLock, withHostLock } from '../host-lock.js';
import {
  controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, writeControlPlaneRecord,
} from '../deploy-watch.js';
import { activeContainedFailures, type ContainedStepFailure, type ContainedStepKind } from '../model/contained-step.js';
import {
  detectLoopSupervisorUnit, loopUnitDirectory, loopUnitOf, loopUnitPattern, testSuiteHomeGuard,
} from '../install/loop-unit.js';
import {
  disallowedLoopEnvVarMessage, faultFingerprintFor, invalidLoopEnvToolMessage, isLoopEnvVar, isRepairKind,
  isRepairStepFor, isValidLoopEnvTool, loopEnvVars, missingMiseMessage, missingToolchainDeclarationMessage,
  outputTail, parseContainedRepairStep, parseToolchainDeclarations, repairCommand,
  type LeadRepairCompletion, type LoopEnvVar, type QueuedLeadRepair, type RepairStep, type ToolchainDeclarationFile,
} from '../model/lead-repair.js';
import type { Work } from '../model.js';
import { fileLoopFault, gateFiledItem } from './control-plane.js';
import { trialImageKey } from './cycle-merge-writer.js';
import type { Cycle } from './cycle.js';
import { actionLine, message, storeAction, type DaemonState } from './state.js';

export interface LeadRepairEffects {
  pending(): Promise<QueuedLeadRepair[]>;
  complete(id: string, payload: LeadRepairCompletion): Promise<unknown>;
  runCommand(bin: string, args: readonly string[]): Promise<string>;
  rerunDeployRestart(commit: string | null): Promise<void>;
  rerunTrialImage(): Promise<void>;
  /** GY-4153: read a toolchain declaration file from `main`, or null when absent. */
  readMainFile?(file: ToolchainDeclarationFile): Promise<string | null>;
  /** GY-4153: resolve the host's `mise` binary path, or null when missing. */
  findMise?(): Promise<string | null>;
  /** GY-4153: rerun a GY-4120 recorded contained step in its exact confinement. */
  rerunContainedStep?(failure: ContainedStepFailure): Promise<string>;
  /** GY-4153: clear a recorded contained-step failure on a work item after a passing rerun. */
  clearContainedFailure?(workId: string, step: ContainedStepKind): Promise<unknown>;
  loopUnitDirectory?(): string;
  ownLoopUnit?(): string;
  restartLoopUnit?(unit: string): Promise<'restarting' | 'restarted' | void>;
}

const toolchainInstallLock = 'mainworks-toolchain-install';

const escalationPrefix = 'lead-repair-escalation:';
export const repairEscalationKey = (step: RepairStep) => `${escalationPrefix}${step}`;

const loopEnvPendingPrefix = 'lead-repair-loop-env-pending:';
const loopEnvPendingKey = (id: string) => `${loopEnvPendingPrefix}${id}`;
const loopEnvDropInFilename = 'lead-repair-loop-env.conf';

/** One drop-in file per install loop unit managed by `lead repair loop-env`. */
export const loopEnvDropInPath = (unitDirectory: string, unit: string) =>
  join(unitDirectory, `${unit}.d`, loopEnvDropInFilename);

function assertOwnLoopUnit(unit: string, ownUnit: string) {
  if (!unit || !ownUnit || unit !== ownUnit || /[/\\]|\.\./.test(unit) || !loopUnitPattern.test(unit)) {
    throw new Error(`Refused: loop-env may only modify this install's own loop unit (${ownUnit || 'unknown'}), not "${unit}"`);
  }
}

/** Query the host's `mise` for the allowlisted variable's value; refuses anything mise does not report. */
export async function resolveLoopEnvValue(
  envVar: LoopEnvVar,
  tool: string,
  runCommand: (bin: string, args: readonly string[]) => Promise<string>,
): Promise<{ value: string; miseReported: string; commandText: string }> {
  if (!isLoopEnvVar(envVar)) throw new Error(disallowedLoopEnvVarMessage(envVar));
  if (!isValidLoopEnvTool(tool)) throw new Error(invalidLoopEnvToolMessage(tool));
  if (envVar === 'PATH') {
    let raw: string;
    try { raw = await runCommand('mise', ['where', tool]); }
    catch (error) { throw new Error(`Refused: host mise did not report a directory for ${tool}: ${message(error)}`); }
    const lines = raw.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const reported = lines.length === 1 ? lines[0]! : '';
    if (!reported || !isAbsolute(reported) || /[\r\n\0"\\:]/.test(reported)) {
      throw new Error(`Refused: host mise did not report a valid absolute path for ${tool}: ${raw.trim() || '(empty)'}`);
    }
    const binDir = join(reported, 'bin');
    const value = existsSync(binDir) ? binDir : reported;
    return { value, miseReported: reported, commandText: `mise where ${tool} -> PATH+=${value}` };
  }
  let raw: string;
  try { raw = await runCommand('mise', ['doctor', '--json']); }
  catch (error) { throw new Error(`Refused: host mise did not report MISE_DATA_DIR: ${message(error)}`); }
  let reported = '';
  try {
    const parsed = JSON.parse(raw) as { dirs?: { data?: unknown } };
    reported = typeof parsed?.dirs?.data === 'string' ? parsed.dirs.data.trim() : '';
  } catch {
    throw new Error('Refused: host mise doctor --json did not return valid JSON for MISE_DATA_DIR');
  }
  if (!reported || !isAbsolute(reported) || /[\r\n\0"\\]/.test(reported)) {
    throw new Error(`Refused: host mise did not report a valid absolute MISE_DATA_DIR: ${reported || '(empty)'}`);
  }
  return { value: reported, miseReported: reported, commandText: `mise doctor --json -> MISE_DATA_DIR=${reported}` };
}

/** Write the allowlisted variable into the install's one loop-env drop-in, refusing other units, vars, or non-mise values. */
export async function writeLoopEnvDropIn(opts: {
  unit: string;
  ownUnit: string;
  unitDirectory: string;
  envVar: LoopEnvVar;
  value: string;
  miseReported: string;
  currentPath?: string;
}): Promise<string> {
  assertOwnLoopUnit(opts.unit, opts.ownUnit);
  testSuiteHomeGuard(opts.unitDirectory);
  if (!isLoopEnvVar(opts.envVar)) throw new Error(disallowedLoopEnvVarMessage(opts.envVar));
  if (!opts.miseReported || !isAbsolute(opts.miseReported) || /[\r\n\0"\\]/.test(opts.miseReported)) {
    throw new Error(`Refused: host mise value "${opts.miseReported}" is not a valid absolute path`);
  }
  const matchesMise = opts.envVar === 'MISE_DATA_DIR'
    ? opts.value === opts.miseReported
    : opts.value === opts.miseReported || opts.value === join(opts.miseReported, 'bin');
  if (!matchesMise || /[\r\n\0"\\]/.test(opts.value) || (opts.envVar === 'PATH' && opts.value.includes(':'))) {
    throw new Error(`Refused: value "${opts.value}" for ${opts.envVar} was not reported by host mise (${opts.miseReported})`);
  }

  const dropInPath = loopEnvDropInPath(opts.unitDirectory, opts.unit);
  const preserved = new Map<LoopEnvVar, string>();
  const existing = await readFile(dropInPath, 'utf8').catch(() => null);
  if (existing) {
    for (const line of existing.split(/\r?\n/)) {
      const match = /^Environment="(PATH|MISE_DATA_DIR)=([^"\r\n\\]+)"$/.exec(line.trim());
      if (match && isLoopEnvVar(match[1]!)) preserved.set(match[1]!, match[2]!);
    }
  }

  if (opts.envVar === 'PATH') {
    const baseEntries = (preserved.get('PATH') ?? opts.currentPath ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin')
      .split(':')
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0 && !/[\r\n\0"\\]/.test(entry));
    const entries = [opts.value, ...baseEntries.filter(entry => entry !== opts.value)];
    preserved.set('PATH', entries.join(':'));
  } else {
    preserved.set('MISE_DATA_DIR', opts.value);
  }

  const envLines = loopEnvVars
    .filter(name => preserved.has(name))
    .map(name => `Environment="${name}=${preserved.get(name)!}"`);
  const content = [
    '# Managed by mainworks lead repair loop-env (GY-4154).',
    '[Service]',
    ...envLines,
    '',
  ].join('\n');

  await mkdir(dirname(dropInPath), { recursive: true });
  const temp = `${dropInPath}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { mode: 0o644, flag: 'wx' });
  await rename(temp, dropInPath);
  return dropInPath;
}

/** Remove the install's loop-env drop-in on rollback. */
export async function removeLoopEnvDropIn(opts: { unit: string; ownUnit: string; unitDirectory: string }): Promise<void> {
  assertOwnLoopUnit(opts.unit, opts.ownUnit);
  testSuiteHomeGuard(opts.unitDirectory);
  await rm(loopEnvDropInPath(opts.unitDirectory, opts.unit), { force: true });
}

/** Attention lines for any failed Lead host repair standing on the daemon cursor (`master status`). */
export function leadRepairAttention(state: Pick<DaemonState, 'actions'> | null | undefined) {
  if (!state) return [];
  return Object.entries(state.actions)
    .filter(([key, action]) => key.startsWith(escalationPrefix) && action.state === 'failed')
    .map(([, action]) => ({
      subject: 'host repair',
      text: action.detail,
      next: 'Fix the host fault named above, then run mainworks lead host-causes clear',
    }));
}

async function clearDeployFault(root: string) {
  const cpPath = controlPlaneRecordPath(root);
  const control = readControlPlaneRecord(cpPath);
  if (control?.failedStep || control?.failedReason || control?.failedAt) {
    await writeControlPlaneRecord(cpPath, { ...control, failedStep: null, failedReason: null, failedAt: null });
  }
  const dpPath = deployRecordPath(root);
  const deploy = readDeployRecord(dpPath);
  if (deploy?.failed || deploy?.reason) {
    await mkdir(dirname(dpPath), { recursive: true });
    await writeFile(`${dpPath}.tmp`, `${JSON.stringify({ ...deploy, failed: null, reason: null, at: new Date().toISOString() }, null, 2)}\n`);
    await rename(`${dpPath}.tmp`, dpPath);
  }
}

type RepairCycle = Pick<Cycle, 'config' | 'state' | 'effects' | 'clock' | 'log'> & Partial<Pick<Cycle, 'snapshot'>>;

/** Active background repair runner per daemon state so a slow prune or deploy rerun never blocks the cycle or double-runs. */
const inFlightRepairs = new WeakMap<DaemonState, Promise<void>>();

function findRecordedContainedFailure(
  work: readonly Work[] | undefined,
  step: ContainedStepKind,
  workKey: string | null,
): { work: Work; failure: ContainedStepFailure } | null {
  let latest: { work: Work; failure: ContainedStepFailure; atMs: number } | null = null;
  for (const item of work ?? []) {
    if (workKey && item.key !== workKey) continue;
    for (const failure of activeContainedFailures(item)) {
      if (failure.step !== step) continue;
      const atMs = Date.parse(failure.at) || 0;
      if (!latest || atMs >= latest.atMs) latest = { work: item, failure, atMs };
    }
  }
  return latest ? { work: latest.work, failure: latest.failure } : null;
}

interface PendingLoopEnvPhase {
  unit: string;
  unitDir: string;
  envVar: LoopEnvVar;
  tool: string;
  value: string;
  commandText: string;
  beforeOutput: string;
  beforeFingerprint: string | null;
  commit: string | null;
}

async function escalateFailedRepair(
  cycle: RepairCycle,
  req: QueuedLeadRepair,
  commandText: string,
  beforeOutput: string,
  afterOutput: string | null,
  afterDetail: string | null,
  subject: string | null,
  fixOverride?: string,
): Promise<{ escalation: string; afterFingerprint: string | null }> {
  const escKey = repairEscalationKey(req.step);
  const host = hostname();
  const fix = fixOverride ?? (req.kind === 'loop-env'
    ? `Fix the loop unit environment on ${host} for ${req.step} (repair ${req.id} tried ${commandText}, rolled back the drop-in, and rerun still failed), then run mainworks lead host-causes clear`
    : `Fix Docker on ${host} for ${req.step} (repair ${req.id} ran ${commandText} and rerun still failed), then run mainworks lead host-causes clear`);
  const escalation = [
    `next: operator — ${fix}`,
    `Before (${req.step}): ${beforeOutput || '(no prior output recorded)'}`,
    `After (${commandText} + rerun): ${afterOutput || '(no rerun output recorded)'}`,
  ].join('\n');
  const afterFingerprint = faultFingerprintFor(req.step, afterDetail, subject);

  const row = cycle.state.actions[escKey];
  const entry = storeAction(cycle.state, escKey, {
    kind: 'attention', work: null, principal: null, state: 'failed',
    detail: escalation.slice(0, 1900),
    attempts: (row?.attempts ?? 0) + 1, epoch: null, cycle: cycle.state.cycle,
    at: new Date(cycle.clock).toISOString(),
  });
  cycle.log(actionLine(cycle.state.cycle, entry));

  await cycle.effects.alertWebhook?.(escalation).catch(error => {
    cycle.log(`[mainworks-master] lead repair escalation alert failed: ${message(error)}`);
  });

  if (cycle.effects.mergeWriter?.createWork) {
    const hostFaultKey = `host-cause:repair-failed:${req.step}`;
    const item = gateFiledItem(
      { key: hostFaultKey, title: `Host cause: ${req.step} still fails after ${req.kind}`, description: escalation },
      cycle.config.baseBranch ?? 'main',
      cycle.config.repository,
    );
    await fileLoopFault(
      { work: cycle.snapshot?.work ?? [], now: cycle.clock, createWork: cycle.effects.mergeWriter.createWork, note: cycle.effects.mergeWriter.note },
      item,
      escalation,
      `${hostFaultKey}:${req.id}`,
    ).catch(error => {
      cycle.log(`[mainworks-master] could not file lead repair host-cause item: ${message(error)}`);
    });
  }
  return { escalation, afterFingerprint };
}

async function executeToolchainRepair(cycle: RepairCycle, req: QueuedLeadRepair, repairs: LeadRepairEffects): Promise<void> {
  const parsed = parseContainedRepairStep(req.step);
  const target = parsed ? findRecordedContainedFailure(cycle.snapshot?.work, parsed.step, parsed.workKey) : null;
  const beforeDetail = target?.failure.error ?? '';
  const beforeOutput = outputTail(beforeDetail, 1000);
  const beforeFingerprint = faultFingerprintFor(req.step, beforeDetail, target?.work.key ?? null) ?? req.faultFingerprint ?? null;

  let refusal: string | null = null;
  let commandText = 'mise install';
  let installOut = '';
  let verdict: 'passed' | 'failed' = 'passed';
  let afterDetail: string | null = null;
  let afterOutput: string | null = null;

  if (!target) {
    refusal = `Refused: no active failed contained step "${req.step}" is recorded`;
  } else {
    const readMain = repairs.readMainFile;
    const [miseToml, toolVersions, nodeVersion] = readMain
      ? await Promise.all([
          readMain('mise.toml').catch(() => null),
          readMain('.tool-versions').catch(() => null),
          readMain('.node-version').catch(() => null),
        ])
      : [null, null, null];
    const specs = parseToolchainDeclarations({ miseToml, toolVersions, nodeVersion });
    if (!specs.length) {
      refusal = missingToolchainDeclarationMessage;
    } else {
      const miseBin = await repairs.findMise?.().catch(() => null) ?? null;
      if (!miseBin) {
        refusal = missingMiseMessage(hostname());
      } else if (!repairs.rerunContainedStep) {
        refusal = 'Refused: contained-step rerun effect is unavailable on this host';
      } else {
        const installArgs = ['install', ...specs.map(s => s.spec)];
        commandText = `mise ${installArgs.join(' ')}`;
        let installError: string | null = null;
        await withHostLock(toolchainInstallLock, async () => {
          try {
            installOut = await repairs.runCommand(miseBin, installArgs);
          } catch (error) {
            installError = message(error);
            installOut = installError;
          }
        }, { holder: 'lead repair toolchain' });

        if (installError) {
          verdict = 'failed';
          afterDetail = installError;
          afterOutput = outputTail(installError, 1000);
        } else {
          try {
            await repairs.rerunContainedStep(target.failure);
          } catch (error) {
            verdict = 'failed';
            afterDetail = message(error);
            afterOutput = outputTail(afterDetail, 1000);
          }
        }
      }
    }
  }

  if (refusal) {
    verdict = 'failed';
    installOut = refusal;
    afterDetail = refusal;
    afterOutput = outputTail(refusal, 1000);
  }

  let escalation: string | null = null;
  let afterFingerprint: string | null = null;
  const escKey = repairEscalationKey(req.step);
  if (verdict === 'passed') {
    await repairs.clearContainedFailure?.(target!.work.id, target!.failure.step);
    delete cycle.state.actions[escKey];
  } else {
    const host = hostname();
    const fix = `Fix toolchain on ${host} for ${req.step} (repair ${req.id} ${refusal ? 'was refused' : `ran ${commandText} and rerun still failed`}), then run mainworks lead host-causes clear`;
    const escalated = await escalateFailedRepair(
      cycle, req, commandText, beforeOutput, afterOutput, afterDetail, target?.work.key ?? null, fix,
    );
    escalation = escalated.escalation;
    afterFingerprint = escalated.afterFingerprint;
  }

  await cycle.effects.persist?.(cycle.state).catch(() => {});

  try {
    await repairs.complete(req.id, {
      command: commandText,
      outputTail: outputTail(installOut),
      verdict,
      beforeOutput: beforeOutput || null,
      afterOutput,
      faultFingerprint: beforeFingerprint,
      afterFingerprint,
      escalation,
    });
    cycle.log(`[mainworks-master] lead repair ${req.id} (${req.kind} on ${req.step}): ${verdict}`);
  } catch (error) {
    cycle.log(`[mainworks-master] could not record lead repair ${req.id}: ${message(error)}`);
  }
}

function captureBeforeFault(cycle: RepairCycle, req: QueuedLeadRepair, root: string | null) {
  // Fingerprint the raw fault text identically to the CLI so long faults (>1000 chars) match.
  let beforeDetail = '';
  let commit: string | null = null;
  if (req.step === 'deploy-restart' && root) {
    const control = readControlPlaneRecord(controlPlaneRecordPath(root));
    const deploy = readDeployRecord(deployRecordPath(root));
    beforeDetail = control?.failedReason ?? deploy?.reason ?? '';
    commit = control?.verified ?? deploy?.failed ?? null;
  } else if (req.step === 'trial-image') {
    beforeDetail = cycle.state.actions[trialImageKey]?.detail ?? '';
  }
  return {
    beforeOutput: outputTail(beforeDetail, 1000),
    beforeFingerprint: faultFingerprintFor(req.step, beforeDetail, commit) ?? req.faultFingerprint ?? null,
    commit,
  };
}

async function executeLoopEnvRepair(cycle: RepairCycle, req: QueuedLeadRepair, root: string | null): Promise<'done' | 'restarting'> {
  const repairs = cycle.effects.leadRepairs!;
  const pendingKey = loopEnvPendingKey(req.id);
  const existingAction = cycle.state.actions[pendingKey];
  let phase: PendingLoopEnvPhase | null = null;
  if (existingAction?.detail) {
    try { phase = JSON.parse(existingAction.detail) as PendingLoopEnvPhase; } catch { phase = null; }
  }

  const unitDir = repairs.loopUnitDirectory?.() ?? loopUnitDirectory();
  const ownUnit = repairs.ownLoopUnit?.() ?? (detectLoopSupervisorUnit() ?? (root ? loopUnitOf(root, unitDir) : ''));

  if (!phase) {
    // Phase 1: resolve mise value, write drop-in on own loop unit, daemon-reload, persist phase, restart loop.
    const { beforeOutput, beforeFingerprint, commit } = captureBeforeFault(cycle, req, root);
    const envVar = req.envVar ?? '';
    const tool = req.tool ?? '';
    let commandText = `loop-env ${envVar} ${tool}`.trim();
    let wroteDropIn = false;
    try {
      if (!isLoopEnvVar(envVar)) throw new Error(disallowedLoopEnvVarMessage(envVar));
      if (!isValidLoopEnvTool(tool)) throw new Error(invalidLoopEnvToolMessage(tool));
      assertOwnLoopUnit(ownUnit, ownUnit);
      const resolved = await resolveLoopEnvValue(envVar, tool, repairs.runCommand);
      commandText = resolved.commandText;
      await writeLoopEnvDropIn({
        unit: ownUnit, ownUnit, unitDirectory: unitDir,
        envVar, value: resolved.value, miseReported: resolved.miseReported,
      });
      wroteDropIn = true;
      await repairs.runCommand('systemctl', ['--user', 'daemon-reload']);
      phase = {
        unit: ownUnit, unitDir, envVar, tool, value: resolved.value,
        commandText, beforeOutput, beforeFingerprint, commit,
      };
      storeAction(cycle.state, pendingKey, {
        kind: 'attention', work: null, principal: null, state: 'started',
        detail: JSON.stringify(phase),
        attempts: 1, epoch: null, cycle: cycle.state.cycle,
        at: new Date(cycle.clock).toISOString(),
      });
      await cycle.effects.persist?.(cycle.state).catch(() => {});
      const restartOutcome = repairs.restartLoopUnit
        ? await repairs.restartLoopUnit(ownUnit)
        : (await repairs.runCommand('systemctl', ['--user', '--no-block', 'restart', ownUnit]), 'restarting' as const);
      if (restartOutcome === 'restarting') return 'restarting';
    } catch (error) {
      delete cycle.state.actions[pendingKey];
      if (wroteDropIn) {
        await removeLoopEnvDropIn({ unit: ownUnit, ownUnit, unitDirectory: unitDir }).catch(() => {});
        await repairs.runCommand('systemctl', ['--user', 'daemon-reload']).catch(() => {});
      }
      const afterDetail = message(error);
      const afterOutput = outputTail(afterDetail, 1000);
      const { escalation, afterFingerprint } = await escalateFailedRepair(
        cycle, req, commandText, beforeOutput, afterOutput, afterDetail, commit,
      );
      await cycle.effects.persist?.(cycle.state).catch(() => {});
      try {
        await repairs.complete(req.id, {
          command: commandText,
          outputTail: outputTail(afterDetail),
          verdict: 'failed',
          beforeOutput: beforeOutput || null,
          afterOutput,
          faultFingerprint: beforeFingerprint,
          afterFingerprint,
          escalation,
        });
        cycle.log(`[mainworks-master] lead repair ${req.id} (${req.kind} on ${req.step}): failed`);
      } catch (completeError) {
        cycle.log(`[mainworks-master] could not record lead repair ${req.id}: ${message(completeError)}`);
      }
      return 'done';
    }
  }

  // Phase 2: loop has restarted with the drop-in applied; rerun STEP.
  let verdict: 'passed' | 'failed' = 'passed';
  let afterDetail: string | null = null;
  let afterOutput: string | null = null;
  try {
    if (req.step === 'deploy-restart') await repairs.rerunDeployRestart(phase.commit);
    else await repairs.rerunTrialImage();
  } catch (error) {
    verdict = 'failed';
    afterDetail = message(error);
    afterOutput = outputTail(afterDetail, 1000);
  }

  delete cycle.state.actions[pendingKey];
  const escKey = repairEscalationKey(req.step);
  let escalation: string | null = null;
  let afterFingerprint: string | null = null;

  if (verdict === 'passed') {
    if (req.step === 'deploy-restart' && root) await clearDeployFault(root);
    if (req.step === 'trial-image') delete cycle.state.actions[trialImageKey];
    delete cycle.state.actions[escKey];
  } else {
    // Roll back the drop-in, reload systemd, escalate the GY-4121 way, record completion, then restart again.
    await removeLoopEnvDropIn({ unit: phase.unit, ownUnit: phase.unit, unitDirectory: phase.unitDir }).catch(error => {
      cycle.log(`[mainworks-master] could not remove loop-env drop-in: ${message(error)}`);
    });
    await repairs.runCommand('systemctl', ['--user', 'daemon-reload']).catch(error => {
      cycle.log(`[mainworks-master] daemon-reload after loop-env rollback failed: ${message(error)}`);
    });
    const escalated = await escalateFailedRepair(
      cycle, req, phase.commandText, phase.beforeOutput, afterOutput, afterDetail, phase.commit,
    );
    escalation = escalated.escalation;
    afterFingerprint = escalated.afterFingerprint;
  }

  await cycle.effects.persist?.(cycle.state).catch(() => {});

  try {
    await repairs.complete(req.id, {
      command: phase.commandText,
      outputTail: outputTail(verdict === 'passed' ? `kept ${loopEnvDropInPath(phase.unitDir, phase.unit)}` : (afterDetail ?? 'rerun failed; removed drop-in')),
      verdict,
      beforeOutput: phase.beforeOutput || null,
      afterOutput,
      faultFingerprint: phase.beforeFingerprint,
      afterFingerprint,
      escalation,
    });
    cycle.log(`[mainworks-master] lead repair ${req.id} (${req.kind} on ${req.step}): ${verdict}`);
  } catch (error) {
    cycle.log(`[mainworks-master] could not record lead repair ${req.id}: ${message(error)}`);
  }

  if (verdict === 'failed') {
    try {
      if (repairs.restartLoopUnit) await repairs.restartLoopUnit(phase.unit);
      else await repairs.runCommand('systemctl', ['--user', '--no-block', 'restart', phase.unit]);
    } catch (error) {
      cycle.log(`[mainworks-master] restart after loop-env rollback failed: ${message(error)}`);
    }
  }
  return 'done';
}

async function executeRepairs(cycle: RepairCycle, pending: QueuedLeadRepair[]): Promise<void> {
  const repairs = cycle.effects.leadRepairs!;
  const root = cycle.effects.mergeWriter?.gate?.root ?? null;

  for (const req of pending) {
    if (!isRepairKind(req.kind) || !isRepairStepFor(req.kind, req.step)) {
      cycle.log(`[mainworks-master] skipping invalid lead repair ${req.id}: kind=${req.kind} step=${req.step}`);
      continue;
    }

    if (req.kind === 'toolchain') {
      await executeToolchainRepair(cycle, req, repairs);
      continue;
    }

    if (req.kind === 'loop-env') {
      const outcome = await executeLoopEnvRepair(cycle, req, root);
      if (outcome === 'restarting') return;
      continue;
    }

    // Capture the standing fault ("before" output) prior to pruning and rerunning.
    const { beforeOutput, beforeFingerprint, commit } = captureBeforeFault(cycle, req, root);

    // 1. Run the fixed repair command under the host image lock.
    const spec = repairCommand(req.kind);
    let pruneOut = '';
    let pruneError: string | null = null;
    await withHostLock(imageLock, async () => {
      try {
        pruneOut = await repairs.runCommand(spec.bin, spec.args);
      } catch (error) {
        pruneError = message(error);
        pruneOut = pruneError;
      }
    }, { holder: `lead repair ${req.kind}` });

    // 2. Rerun the failed step.
    let verdict: 'passed' | 'failed' = 'passed';
    let afterDetail: string | null = null;
    let afterOutput: string | null = null;
    if (pruneError) {
      verdict = 'failed';
      afterDetail = pruneError;
      afterOutput = outputTail(pruneError, 1000);
    } else {
      try {
        if (req.step === 'deploy-restart') await repairs.rerunDeployRestart(commit);
        else await repairs.rerunTrialImage();
      } catch (error) {
        verdict = 'failed';
        afterDetail = message(error);
        afterOutput = outputTail(afterDetail, 1000);
      }
    }

    // 3. Clear fault on pass, or keep fault and escalate the GY-4121 way on fail.
    let escalation: string | null = null;
    let afterFingerprint: string | null = null;
    const escKey = repairEscalationKey(req.step);
    if (verdict === 'passed') {
      if (req.step === 'deploy-restart' && root) await clearDeployFault(root);
      if (req.step === 'trial-image') delete cycle.state.actions[trialImageKey];
      delete cycle.state.actions[escKey];
    } else {
      const escalated = await escalateFailedRepair(
        cycle, req, spec.text, beforeOutput, afterOutput, afterDetail, commit,
      );
      escalation = escalated.escalation;
      afterFingerprint = escalated.afterFingerprint;
    }

    await cycle.effects.persist?.(cycle.state).catch(() => {});

    // 4. Append the one repair event on the control plane.
    try {
      await repairs.complete(req.id, {
        command: spec.text,
        outputTail: outputTail(pruneOut),
        verdict,
        beforeOutput: beforeOutput || null,
        afterOutput,
        faultFingerprint: beforeFingerprint,
        afterFingerprint,
        escalation,
      });
      cycle.log(`[mainworks-master] lead repair ${req.id} (${req.kind} on ${req.step}): ${verdict}`);
    } catch (error) {
      cycle.log(`[mainworks-master] could not record lead repair ${req.id}: ${message(error)}`);
    }
  }
}

/**
 * Runs every queued Lead host repair in order:
 * 1. Executes the kind's fixed command on the Lead machine under `imageLock`.
 * 2. Reruns the failed step (`deploy-restart` or `trial-image`).
 * 3. On pass, clears that step's fault; on fail, keeps the fault and escalates the GY-4121 way with before/after output.
 * 4. Records one `lead.repair` event on the control plane.
 * When `background` is true (used by the loop cycle), runs beside the cycle so a long prune or deploy rerun never stalls the loop or trips its watchdog.
 */
export async function leadRepairStep(cycle: RepairCycle, options: { background?: boolean } = {}): Promise<void> {
  // Lift any standing repair escalations cleared by `mainworks lead host-causes clear`.
  const clearedAt = cycle.config.credentialFile ? hostCausesClearedAt(hostCausesClearPath(cycle.config)) : null;
  if (clearedAt !== null) {
    for (const [key, action] of Object.entries(cycle.state.actions)) {
      if (key.startsWith(escalationPrefix) && clearedAt >= Date.parse(action.at)) delete cycle.state.actions[key];
    }
  }
  const repairs = cycle.effects.leadRepairs;
  if (!repairs || inFlightRepairs.has(cycle.state)) return;
  let pending: QueuedLeadRepair[];
  try {
    pending = await repairs.pending();
  } catch (error) {
    cycle.log(`[mainworks-master] could not read pending lead repairs: ${message(error)}`);
    return;
  }
  if (!pending.length) return;
  const work = executeRepairs(cycle, pending)
    .catch(error => { cycle.log(`[mainworks-master] lead repair execution failed: ${message(error)}`); })
    .finally(() => { if (inFlightRepairs.get(cycle.state) === work) inFlightRepairs.delete(cycle.state); });
  inFlightRepairs.set(cycle.state, work);
  if (!options.background) await work;
}
