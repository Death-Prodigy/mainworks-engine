// Concern: GY-4152, GY-4153, GY-4154, GY-4197 — table-driven loop execution of queued Lead host repairs.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { hostname } from 'node:os';
import { hostCausesClearPath } from '../dispatch/cursor.js';
import { hostCausesClearedAt } from '../dispatch/host-cause.js';
import { imageLock, withHostLock } from '../host-lock.js';
import { controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, writeControlPlaneRecord } from '../deploy-watch.js';
import { activeContainedFailures, type ContainedStepFailure, type ContainedStepKind } from '../model/contained-step.js';
import { detectLoopSupervisorUnit, loopUnitDirectory, loopUnitOf, loopUnitPattern, testSuiteHomeGuard } from '../install/loop-unit.js';
import {
  disallowedLoopEnvVarMessage, faultFingerprintFor, invalidLoopEnvToolMessage, isLoopEnvVar, isRepairKind, isRepairStepFor,
  isValidLoopEnvTool, loopEnvVars, missingMiseMessage, missingToolchainDeclarationMessage, outputTail, parseContainedRepairStep,
  parseToolchainDeclarations, repairCommand, type LeadRepairCompletion, type LoopEnvVar, type QueuedLeadRepair, type RepairKind,
  type RepairStep, type ToolchainDeclarationFile,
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
  rerunDeployRestart(commit: string | null): Promise<void>; rerunTrialImage(): Promise<void>;
  readMainFile?(file: ToolchainDeclarationFile): Promise<string | null>; findMise?(): Promise<string | null>;
  rerunContainedStep?(failure: ContainedStepFailure): Promise<string>;
  clearContainedFailure?(workId: string, step: ContainedStepKind): Promise<unknown>;
  loopUnitDirectory?(): string; ownLoopUnit?(): string;
  restartLoopUnit?(unit: string): Promise<'restarting' | 'restarted' | void>;
}

type RepairCycle = Pick<Cycle, 'config' | 'state' | 'effects' | 'clock' | 'log'> & Partial<Pick<Cycle, 'snapshot'>>;
interface RepairCtx { cycle: RepairCycle; req: QueuedLeadRepair; repairs: LeadRepairEffects; root: string | null }
interface PreparedRepair {
  command: string; output: string; beforeOutput: string; beforeFingerprint: string | null; subject: string | null;
  error?: string; refused?: boolean; target?: { work: Work; failure: ContainedStepFailure };
  unit?: { unit: string; unitDir: string; wroteDropIn: boolean; restarted: boolean };
}
interface RepairRow {
  label: string;
  run(ctx: RepairCtx): Promise<PreparedRepair | 'restarting'>;
  rerun(ctx: RepairCtx, prep: PreparedRepair): Promise<void>; clear(ctx: RepairCtx, prep: PreparedRepair): Promise<void>;
  rollback?(ctx: RepairCtx, prep: PreparedRepair, phase: 'before-record' | 'after-record'): Promise<void>;
}

const escalationPrefix = 'lead-repair-escalation:';
const loopEnvPendingKey = (id: string) => `lead-repair-loop-env-pending:${id}`;
const validAbsPath = (p: string, forbidColon = false) => Boolean(p) && isAbsolute(p) && !(forbidColon ? /[\r\n\0"\\:]/ : /[\r\n\0"\\]/).test(p);
export const loopEnvDropInPath = (unitDirectory: string, unit: string) => join(unitDirectory, `${unit}.d`, 'lead-repair-loop-env.conf');
const assertOwnLoopUnit = (unit: string, ownUnit: string) => {
  if (!unit || !ownUnit || unit !== ownUnit || /[/\\]|\.\./.test(unit) || !loopUnitPattern.test(unit))
    throw new Error(`Refused: loop-env may only modify this install's own loop unit (${ownUnit || 'unknown'}), not "${unit}"`);
};

export async function resolveLoopEnvValue(envVar: LoopEnvVar, tool: string, runCommand: LeadRepairEffects['runCommand']) {
  if (!isLoopEnvVar(envVar)) throw new Error(disallowedLoopEnvVarMessage(envVar));
  if (!isValidLoopEnvTool(tool)) throw new Error(invalidLoopEnvToolMessage(tool));
  const isPath = envVar === 'PATH';
  const raw = await runCommand('mise', isPath ? ['where', tool] : ['doctor', '--json'])
    .catch(e => { throw new Error(`Refused: host mise did not report ${isPath ? `a directory for ${tool}` : 'MISE_DATA_DIR'}: ${message(e)}`); });
  let reported = '';
  if (isPath) { const lines = raw.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean); reported = lines.length === 1 ? lines[0]! : ''; }
  else { try { const d = (JSON.parse(raw) as { dirs?: { data?: unknown } })?.dirs?.data; reported = typeof d === 'string' ? d.trim() : ''; } catch { throw new Error('Refused: host mise doctor --json did not return valid JSON for MISE_DATA_DIR'); } }
  if (!validAbsPath(reported, isPath)) throw new Error(`Refused: host mise did not report a valid absolute ${isPath ? `path for ${tool}` : 'MISE_DATA_DIR'}: ${reported || raw.trim() || '(empty)'}`);
  const value = isPath && existsSync(join(reported, 'bin')) ? join(reported, 'bin') : reported;
  return { value, miseReported: reported, commandText: isPath ? `mise where ${tool} -> PATH+=${value}` : `mise doctor --json -> MISE_DATA_DIR=${reported}` };
}

export async function writeLoopEnvDropIn(opts: { unit: string; ownUnit: string; unitDirectory: string; envVar: LoopEnvVar; value: string; miseReported: string; currentPath?: string }): Promise<string> {
  assertOwnLoopUnit(opts.unit, opts.ownUnit);
  testSuiteHomeGuard(opts.unitDirectory);
  if (!isLoopEnvVar(opts.envVar)) throw new Error(disallowedLoopEnvVarMessage(opts.envVar));
  if (!validAbsPath(opts.miseReported)) throw new Error(`Refused: host mise value "${opts.miseReported}" is not a valid absolute path`);
  const matches = opts.envVar === 'MISE_DATA_DIR' ? opts.value === opts.miseReported : opts.value === opts.miseReported || opts.value === join(opts.miseReported, 'bin');
  if (!matches || !validAbsPath(opts.value, opts.envVar === 'PATH')) throw new Error(`Refused: value "${opts.value}" for ${opts.envVar} was not reported by host mise (${opts.miseReported})`);
  const dropInPath = loopEnvDropInPath(opts.unitDirectory, opts.unit), preserved = new Map<LoopEnvVar, string>();
  for (const line of (await readFile(dropInPath, 'utf8').catch(() => '')).split(/\r?\n/)) {
    const m = /^Environment="(PATH|MISE_DATA_DIR)=([^"\r\n\\]+)"$/.exec(line.trim());
    if (m && isLoopEnvVar(m[1]!)) preserved.set(m[1]!, m[2]!);
  }
  preserved.set(opts.envVar, opts.envVar === 'PATH'
    ? [opts.value, ...(preserved.get('PATH') ?? opts.currentPath ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').map(e => e.trim()).filter(e => e && e !== opts.value && !/[\r\n\0"\\]/.test(e))].join(':')
    : opts.value);
  const envLines = loopEnvVars.filter(n => preserved.has(n)).map(n => `Environment="${n}=${preserved.get(n)!}"`);
  const temp = `${dropInPath}.${randomUUID()}.tmp`;
  await mkdir(dirname(dropInPath), { recursive: true });
  await writeFile(temp, ['# Managed by mainworks lead repair loop-env (GY-4154).', '[Service]', ...envLines, ''].join('\n'), { mode: 0o644, flag: 'wx' });
  await rename(temp, dropInPath);
  return dropInPath;
}

export const leadRepairAttention = (state: Pick<DaemonState, 'actions'> | null | undefined) =>
  Object.entries(state?.actions ?? {}).filter(([k, a]) => k.startsWith(escalationPrefix) && a.state === 'failed')
    .map(([, a]) => ({ subject: 'host repair', text: a.detail, next: 'Fix the host fault named above; the Lead clears host causes with mainworks lead host-causes clear' }));

function captureHostFault(cycle: RepairCycle, req: QueuedLeadRepair, root: string | null) {
  let detail = '', subject: string | null = null;
  if (req.step === 'deploy-restart' && root) {
    const control = readControlPlaneRecord(controlPlaneRecordPath(root)), deploy = readDeployRecord(deployRecordPath(root));
    detail = control?.failedReason ?? deploy?.reason ?? '';
    subject = control?.verified ?? deploy?.failed ?? null;
  } else if (req.step === 'trial-image') detail = cycle.state.actions[trialImageKey]?.detail ?? '';
  return { beforeOutput: outputTail(detail, 1000), beforeFingerprint: faultFingerprintFor(req.step, detail, subject) ?? req.faultFingerprint ?? null, subject };
}
const rerunHostStep = (repairs: LeadRepairEffects, step: RepairStep, commit: string | null) =>
  step === 'deploy-restart' ? repairs.rerunDeployRestart(commit) : repairs.rerunTrialImage();
async function clearHostFault(cycle: RepairCycle, step: RepairStep, root: string | null) {
  if (step === 'trial-image') { delete cycle.state.actions[trialImageKey]; return; }
  if (step !== 'deploy-restart' || !root) return;
  const cpPath = controlPlaneRecordPath(root), control = readControlPlaneRecord(cpPath);
  if (control?.failedStep || control?.failedReason || control?.failedAt) await writeControlPlaneRecord(cpPath, { ...control, failedStep: null, failedReason: null, failedAt: null });
  const dpPath = deployRecordPath(root), deploy = readDeployRecord(dpPath);
  if (deploy?.failed || deploy?.reason) {
    await mkdir(dirname(dpPath), { recursive: true });
    await writeFile(`${dpPath}.tmp`, `${JSON.stringify({ ...deploy, failed: null, reason: null, at: new Date().toISOString() }, null, 2)}\n`);
    await rename(`${dpPath}.tmp`, dpPath);
  }
}
async function runLockedCommand(lock: string, holder: string, repairs: LeadRepairEffects, bin: string, args: readonly string[]) {
  let output = '', error: string | undefined;
  await withHostLock(lock, async () => { try { output = await repairs.runCommand(bin, args); } catch (e) { error = message(e); output = error; } }, { holder });
  return { output, error };
}
const restartLoop = (repairs: LeadRepairEffects, unit: string) =>
  repairs.restartLoopUnit ? repairs.restartLoopUnit(unit) : repairs.runCommand('systemctl', ['--user', '--no-block', 'restart', unit]).then(() => 'restarting' as const);

const repairTable: Record<RepairKind, RepairRow> = {
  'docker-builder-prune': {
    label: 'Docker',
    async run({ cycle, req, repairs, root }) { const spec = repairCommand('docker-builder-prune'); return { ...captureHostFault(cycle, req, root), command: spec.text, ...await runLockedCommand(imageLock, `lead repair ${req.kind}`, repairs, spec.bin, spec.args) }; },
    rerun: ({ req, repairs }, prep) => rerunHostStep(repairs, req.step, prep.subject),
    clear: ({ cycle, req, root }) => clearHostFault(cycle, req.step, root),
  },
  toolchain: {
    label: 'toolchain',
    async run({ cycle, req, repairs }) {
      const parsed = parseContainedRepairStep(req.step);
      const target = parsed ? (cycle.snapshot?.work ?? []).filter(w => !parsed.workKey || w.key === parsed.workKey)
        .flatMap(work => activeContainedFailures(work).filter(f => f.step === parsed.step).map(failure => ({ work, failure, at: Date.parse(failure.at) || 0 })))
        .reduce<{ work: Work; failure: ContainedStepFailure; at: number } | undefined>((best, cur) => (!best || cur.at >= best.at ? cur : best), undefined) : undefined;
      const beforeDetail = target?.failure.error ?? '', before = { beforeOutput: outputTail(beforeDetail, 1000), beforeFingerprint: faultFingerprintFor(req.step, beforeDetail, target?.work.key ?? null) ?? req.faultFingerprint ?? null, subject: target?.work.key ?? null };
      const refuse = (msg: string): PreparedRepair => ({ ...before, command: 'mise install', output: msg, error: msg, refused: true });
      if (!target) return refuse(`Refused: no active failed contained step "${req.step}" is recorded`);
      const [miseToml, toolVersions, nodeVersion] = repairs.readMainFile
        ? await Promise.all(['mise.toml', '.tool-versions', '.node-version'].map(f => repairs.readMainFile!(f as ToolchainDeclarationFile).catch(() => null))) : [null, null, null];
      const specs = parseToolchainDeclarations({ miseToml, toolVersions, nodeVersion });
      if (!specs.length) return refuse(missingToolchainDeclarationMessage);
      const miseBin = await repairs.findMise?.().catch(() => null) ?? null;
      if (!miseBin) return refuse(missingMiseMessage(hostname()));
      if (!repairs.rerunContainedStep) return refuse('Refused: contained-step rerun effect is unavailable on this host');
      const args = ['install', ...specs.map(s => s.spec)];
      return { ...before, command: `mise ${args.join(' ')}`, ...await runLockedCommand('mainworks-toolchain-install', 'lead repair toolchain', repairs, miseBin, args), target };
    },
    rerun: async ({ repairs }, prep) => { await repairs.rerunContainedStep!(prep.target!.failure); },
    clear: async ({ repairs }, prep) => { await repairs.clearContainedFailure?.(prep.target!.work.id, prep.target!.failure.step); },
  },
  'loop-env': {
    label: 'the loop unit environment',
    async run({ cycle, req, repairs, root }) {
      const pendingKey = loopEnvPendingKey(req.id), saved = cycle.state.actions[pendingKey]?.detail;
      if (saved) { try { const p = JSON.parse(saved); return { ...p, output: '', unit: { unit: p.unit, unitDir: p.unitDir, wroteDropIn: true, restarted: true } }; } catch { /* phase 1 */ } }
      const before = captureHostFault(cycle, req, root), unitDir = repairs.loopUnitDirectory?.() ?? loopUnitDirectory();
      const ownUnit = repairs.ownLoopUnit?.() ?? (detectLoopSupervisorUnit() ?? (root ? loopUnitOf(root, unitDir) : ''));
      const envVar = req.envVar ?? '', tool = req.tool ?? '';
      let command = `loop-env ${envVar} ${tool}`.trim(), wroteDropIn = false;
      try {
        assertOwnLoopUnit(ownUnit, ownUnit);
        const resolved = await resolveLoopEnvValue(envVar as LoopEnvVar, tool, repairs.runCommand);
        command = resolved.commandText;
        await writeLoopEnvDropIn({ unit: ownUnit, ownUnit, unitDirectory: unitDir, envVar: envVar as LoopEnvVar, value: resolved.value, miseReported: resolved.miseReported });
        wroteDropIn = true;
        await repairs.runCommand('systemctl', ['--user', 'daemon-reload']);
        storeAction(cycle.state, pendingKey, { kind: 'attention', work: null, principal: null, state: 'started', detail: JSON.stringify({ unit: ownUnit, unitDir, command, ...before }), attempts: 1, epoch: null, cycle: cycle.state.cycle, at: new Date(cycle.clock).toISOString() });
        await cycle.effects.persist?.(cycle.state).catch(() => {});
        if (await restartLoop(repairs, ownUnit) === 'restarting') return 'restarting';
        return { ...before, command, output: '', unit: { unit: ownUnit, unitDir, wroteDropIn: true, restarted: true } };
      } catch (e) {
        delete cycle.state.actions[pendingKey];
        const err = message(e);
        return { ...before, command, output: err, error: err, unit: { unit: ownUnit, unitDir, wroteDropIn, restarted: false } };
      }
    },
    async rerun({ cycle, req, repairs }, prep) { try { await rerunHostStep(repairs, req.step, prep.subject); } finally { delete cycle.state.actions[loopEnvPendingKey(req.id)]; } },
    async clear({ cycle, req, root }, prep) { await clearHostFault(cycle, req.step, root); if (prep.unit) prep.output = `kept ${loopEnvDropInPath(prep.unit.unitDir, prep.unit.unit)}`; },
    async rollback({ cycle, repairs }, { unit: u }, phase) {
      if (phase === 'before-record' && u?.wroteDropIn) {
        await (async () => { assertOwnLoopUnit(u.unit, u.unit); testSuiteHomeGuard(u.unitDir); await rm(loopEnvDropInPath(u.unitDir, u.unit), { force: true }); })().catch(e => cycle.log(`[mainworks-master] could not remove loop-env drop-in: ${message(e)}`));
        await repairs.runCommand('systemctl', ['--user', 'daemon-reload']).catch(e => cycle.log(`[mainworks-master] daemon-reload after loop-env rollback failed: ${message(e)}`));
      } else if (phase === 'after-record' && u?.restarted) await restartLoop(repairs, u.unit).catch(e => cycle.log(`[mainworks-master] restart after loop-env rollback failed: ${message(e)}`));
    },
  },
};

async function runRepair(ctx: RepairCtx): Promise<'done' | 'restarting'> {
  const { cycle, req, repairs } = ctx, row = repairTable[req.kind], prep = await row.run(ctx);
  if (prep === 'restarting') return 'restarting';
  let afterDetail: string | null = prep.error ?? null;
  if (!afterDetail) { try { await row.rerun(ctx, prep); } catch (e) { afterDetail = message(e); } }
  const verdict: 'passed' | 'failed' = afterDetail ? 'failed' : 'passed', afterOutput = afterDetail ? outputTail(afterDetail, 1000) : null, escKey = `${escalationPrefix}${req.step}`;
  let escalation: string | null = null, afterFingerprint: string | null = null;
  if (verdict === 'passed') { await row.clear(ctx, prep); delete cycle.state.actions[escKey]; }
  else {
    await row.rollback?.(ctx, prep, 'before-record');
    const action = prep.refused ? 'was refused' : req.kind === 'loop-env' ? `tried ${prep.command}, rolled back the drop-in, and rerun still failed` : `ran ${prep.command} and rerun still failed`;
    escalation = [`next: operator — Fix ${row.label} on ${hostname()} for ${req.step} (repair ${req.id} ${action}); the Lead clears it with mainworks lead host-causes clear`, `Before (${req.step}): ${prep.beforeOutput || '(no prior output recorded)'}`, `After (${prep.command} + rerun): ${afterOutput || '(no rerun output recorded)'}`].join('\n');
    afterFingerprint = faultFingerprintFor(req.step, afterDetail, prep.subject);
    const entry = storeAction(cycle.state, escKey, { kind: 'attention', work: null, principal: null, state: 'failed', detail: escalation.slice(0, 1900), attempts: (cycle.state.actions[escKey]?.attempts ?? 0) + 1, epoch: null, cycle: cycle.state.cycle, at: new Date(cycle.clock).toISOString() });
    cycle.log(actionLine(cycle.state.cycle, entry));
    await cycle.effects.alertWebhook?.(escalation).catch(e => cycle.log(`[mainworks-master] lead repair escalation alert failed: ${message(e)}`));
    if (cycle.effects.mergeWriter?.createWork) {
      const key = `host-cause:repair-failed:${req.step}`, item = gateFiledItem({ key, title: `Host cause: ${req.step} still fails after ${req.kind}`, description: escalation }, cycle.config.baseBranch ?? 'main', cycle.config.repository);
      await fileLoopFault({ work: cycle.snapshot?.work ?? [], now: cycle.clock, createWork: cycle.effects.mergeWriter.createWork, note: cycle.effects.mergeWriter.note }, item, escalation, `${key}:${req.id}`).catch(e => cycle.log(`[mainworks-master] could not file lead repair host-cause item: ${message(e)}`));
    }
  }
  await cycle.effects.persist?.(cycle.state).catch(() => {});
  try {
    await repairs.complete(req.id, { command: prep.command, outputTail: outputTail(prep.output || afterDetail || ''), verdict, beforeOutput: prep.beforeOutput || null, afterOutput, faultFingerprint: prep.beforeFingerprint, afterFingerprint, escalation });
    cycle.log(`[mainworks-master] lead repair ${req.id} (${req.kind} on ${req.step}): ${verdict}`);
  } catch (e) { cycle.log(`[mainworks-master] could not record lead repair ${req.id}: ${message(e)}`); }
  if (verdict === 'failed') await row.rollback?.(ctx, prep, 'after-record');
  return 'done';
}

const inFlightRepairs = new WeakMap<DaemonState, Promise<void>>();
export async function leadRepairStep(cycle: RepairCycle, options: { background?: boolean } = {}): Promise<void> {
  const clearedAt = cycle.config.credentialFile ? hostCausesClearedAt(hostCausesClearPath(cycle.config)) : null;
  if (clearedAt !== null) for (const [k, a] of Object.entries(cycle.state.actions)) if (k.startsWith(escalationPrefix) && clearedAt >= Date.parse(a.at)) delete cycle.state.actions[k];
  const repairs = cycle.effects.leadRepairs;
  if (!repairs || inFlightRepairs.has(cycle.state)) return;
  const pending = await repairs.pending().catch(e => { cycle.log(`[mainworks-master] could not read pending lead repairs: ${message(e)}`); return null; });
  if (!pending?.length) return;
  const root = cycle.effects.mergeWriter?.gate?.root ?? null;
  const work = (async () => {
    for (const req of pending) {
      if (!isRepairKind(req.kind) || !isRepairStepFor(req.kind, req.step)) { cycle.log(`[mainworks-master] skipping invalid lead repair ${req.id}: kind=${req.kind} step=${req.step}`); continue; }
      if (await runRepair({ cycle, req, repairs, root }) === 'restarting') return;
    }
  })().catch(e => cycle.log(`[mainworks-master] lead repair execution failed: ${message(e)}`))
    .finally(() => { if (inFlightRepairs.get(cycle.state) === work) inFlightRepairs.delete(cycle.state); });
  inFlightRepairs.set(cycle.state, work);
  if (!options.background) await work;
}
