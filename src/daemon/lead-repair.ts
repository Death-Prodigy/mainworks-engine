// Concern: GY-4152, GY-4153, GY-4154, GY-4197 — loop execution of queued Lead host repairs.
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
import * as model from '../model/lead-repair.js';
import type { LeadRepairCompletion, LoopEnvVar, QueuedLeadRepair, RepairKind, RepairStep, ToolchainDeclarationFile } from '../model/lead-repair.js';
import type { Work } from '../model.js';
import { fileLoopFault, gateFiledItem } from './control-plane.js';
import { trialImageKey } from './cycle-merge-writer.js';
import type { Cycle } from './cycle.js';
import { actionLine, message, storeAction, type DaemonState } from './state.js';

export interface LeadRepairEffects {
  pending(): Promise<QueuedLeadRepair[]>; complete(id: string, payload: LeadRepairCompletion): Promise<unknown>;
  runCommand(bin: string, args: readonly string[]): Promise<string>;
  rerunDeployRestart(commit: string | null): Promise<void>; rerunTrialImage(): Promise<void>;
  readMainFile?(file: ToolchainDeclarationFile): Promise<string | null>; findMise?(): Promise<string | null>;
  rerunContainedStep?(failure: ContainedStepFailure): Promise<string>; clearContainedFailure?(workId: string, step: ContainedStepKind): Promise<unknown>;
  loopUnitDirectory?(): string; ownLoopUnit?(): string; restartLoopUnit?(unit: string): Promise<'restarting' | 'restarted' | void>;
}

type RepairCycle = Pick<Cycle, 'config' | 'state' | 'effects' | 'clock' | 'log'> & Partial<Pick<Cycle, 'snapshot'>>;
interface PreparedRepair {
  command: string; output: string; beforeOutput: string; beforeFingerprint: string | null; subject: string | null;
  error?: string; refused?: boolean; target?: { work: Work; failure: ContainedStepFailure };
  unit?: { unit: string; unitDir: string; wroteDropIn: boolean; restarted: boolean };
}

const escalationPrefix = 'lead-repair-escalation:';
const loopEnvPendingKey = (id: string) => `lead-repair-loop-env-pending:${id}`;
const repairLabels: Record<RepairKind, string> = { 'docker-builder-prune': 'Docker', toolchain: 'toolchain', 'loop-env': 'the loop unit environment' };
const validAbsPath = (p: string, forbidColon = false) => Boolean(p) && isAbsolute(p) && !(forbidColon ? /[\r\n\0"\\:]/ : /[\r\n\0"\\]/).test(p);
export const loopEnvDropInPath = (unitDirectory: string, unit: string) => join(unitDirectory, `${unit}.d`, 'lead-repair-loop-env.conf');
const assertOwnLoopUnit = (unit: string, ownUnit: string) => {
  if (!unit || !ownUnit || unit !== ownUnit || /[/\\]|\.\./.test(unit) || !loopUnitPattern.test(unit))
    throw new Error(`Refused: loop-env may only modify this install's own loop unit (${ownUnit || 'unknown'}), not "${unit}"`);
};
const logErr = (cycle: RepairCycle, label: string) => (e: unknown) => { cycle.log(`[mainworks-master] ${label}: ${message(e)}`); };
const faultBefore = (req: QueuedLeadRepair, detail: string, subject: string | null) => ({
  beforeOutput: model.outputTail(detail, 1000), beforeFingerprint: model.faultFingerprintFor(req.step, detail, subject) ?? req.faultFingerprint ?? null, subject,
});
const recordAttention = (cycle: RepairCycle, key: string, state: 'started' | 'failed', detail: string, attempts = 1) =>
  storeAction(cycle.state, key, { kind: 'attention', work: null, principal: null, state, detail, attempts, epoch: null, cycle: cycle.state.cycle, at: new Date(cycle.clock).toISOString() });
async function atomicWrite(path: string, content: string, opts?: Parameters<typeof writeFile>[2]) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true }); await writeFile(temp, content, opts); await rename(temp, path);
}

export async function resolveLoopEnvValue(envVar: LoopEnvVar, tool: string, runCommand: LeadRepairEffects['runCommand']) {
  if (!model.isLoopEnvVar(envVar)) throw new Error(model.disallowedLoopEnvVarMessage(envVar));
  if (!model.isValidLoopEnvTool(tool)) throw new Error(model.invalidLoopEnvToolMessage(tool));
  const isPath = envVar === 'PATH', raw = await runCommand('mise', isPath ? ['where', tool] : ['doctor', '--json'])
    .catch(e => { throw new Error(`Refused: host mise did not report ${isPath ? `a directory for ${tool}` : 'MISE_DATA_DIR'}: ${message(e)}`); });
  let reported = '';
  if (isPath) { const lines = raw.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean); reported = lines.length === 1 ? lines[0]! : ''; }
  else { try { const d = (JSON.parse(raw) as { dirs?: { data?: unknown } })?.dirs?.data; reported = typeof d === 'string' ? d.trim() : ''; } catch { throw new Error('Refused: host mise doctor --json did not return valid JSON for MISE_DATA_DIR'); } }
  if (!validAbsPath(reported, isPath)) throw new Error(`Refused: host mise did not report a valid absolute ${isPath ? `path for ${tool}` : 'MISE_DATA_DIR'}: ${reported || raw.trim() || '(empty)'}`);
  const value = isPath && existsSync(join(reported, 'bin')) ? join(reported, 'bin') : reported;
  return { value, miseReported: reported, commandText: isPath ? `mise where ${tool} -> PATH+=${value}` : `mise doctor --json -> MISE_DATA_DIR=${reported}` };
}

export async function writeLoopEnvDropIn(opts: { unit: string; ownUnit: string; unitDirectory: string; envVar: LoopEnvVar; value: string; miseReported: string; currentPath?: string }): Promise<string> {
  assertOwnLoopUnit(opts.unit, opts.ownUnit); testSuiteHomeGuard(opts.unitDirectory);
  if (!model.isLoopEnvVar(opts.envVar)) throw new Error(model.disallowedLoopEnvVarMessage(opts.envVar));
  if (!validAbsPath(opts.miseReported)) throw new Error(`Refused: host mise value "${opts.miseReported}" is not a valid absolute path`);
  const matches = opts.envVar === 'MISE_DATA_DIR' ? opts.value === opts.miseReported : opts.value === opts.miseReported || opts.value === join(opts.miseReported, 'bin');
  if (!matches || !validAbsPath(opts.value, opts.envVar === 'PATH')) throw new Error(`Refused: value "${opts.value}" for ${opts.envVar} was not reported by host mise (${opts.miseReported})`);
  const dropInPath = loopEnvDropInPath(opts.unitDirectory, opts.unit), preserved = new Map<LoopEnvVar, string>();
  for (const line of (await readFile(dropInPath, 'utf8').catch(() => '')).split(/\r?\n/)) {
    const m = /^Environment="(PATH|MISE_DATA_DIR)=([^"\r\n\\]+)"$/.exec(line.trim());
    if (m) preserved.set(m[1] as LoopEnvVar, m[2]!);
  }
  preserved.set(opts.envVar, opts.envVar === 'PATH'
    ? [opts.value, ...(preserved.get('PATH') ?? opts.currentPath ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').map(e => e.trim()).filter(e => e && e !== opts.value && !/[\r\n\0"\\]/.test(e))].join(':')
    : opts.value);
  await atomicWrite(dropInPath, ['# Managed by mainworks lead repair loop-env (GY-4154).', '[Service]', ...model.loopEnvVars.filter(n => preserved.has(n)).map(n => `Environment="${n}=${preserved.get(n)!}"`), ''].join('\n'), { mode: 0o644, flag: 'wx' });
  return dropInPath;
}

export const leadRepairAttention = (state: Pick<DaemonState, 'actions'> | null | undefined) =>
  Object.entries(state?.actions ?? {}).filter(([k, a]) => k.startsWith(escalationPrefix) && a.state === 'failed')
    .map(([, a]) => ({ subject: 'host repair', text: a.detail, next: 'Fix the host fault named above; the Lead clears host causes with mainworks lead host-causes clear' }));

function captureHostFault(cycle: RepairCycle, req: QueuedLeadRepair, root: string | null) {
  const control = req.step === 'deploy-restart' && root ? readControlPlaneRecord(controlPlaneRecordPath(root)) : null;
  const deploy = req.step === 'deploy-restart' && root ? readDeployRecord(deployRecordPath(root)) : null;
  return faultBefore(req, control?.failedReason ?? deploy?.reason ?? (req.step === 'trial-image' ? (cycle.state.actions[trialImageKey]?.detail ?? '') : ''), control?.verified ?? deploy?.failed ?? null);
}
async function clearHostFault(cycle: RepairCycle, step: RepairStep, root: string | null) {
  if (step === 'trial-image') { delete cycle.state.actions[trialImageKey]; return; }
  if (step !== 'deploy-restart' || !root) return;
  const cpPath = controlPlaneRecordPath(root), control = readControlPlaneRecord(cpPath);
  if (control?.failedStep || control?.failedReason || control?.failedAt) await writeControlPlaneRecord(cpPath, { ...control, failedStep: null, failedReason: null, failedAt: null });
  const dpPath = deployRecordPath(root), deploy = readDeployRecord(dpPath);
  if (deploy?.failed || deploy?.reason) await atomicWrite(dpPath, `${JSON.stringify({ ...deploy, failed: null, reason: null, at: new Date().toISOString() }, null, 2)}\n`);
}
async function runLockedCommand(lock: string, holder: string, repairs: LeadRepairEffects, bin: string, args: readonly string[]) {
  let output = '', error: string | undefined;
  await withHostLock(lock, async () => { try { output = await repairs.runCommand(bin, args); } catch (e) { error = message(e); output = error; } }, { holder });
  return { output, error };
}
const restartLoop = (repairs: LeadRepairEffects, unit: string) =>
  repairs.restartLoopUnit ? repairs.restartLoopUnit(unit) : repairs.runCommand('systemctl', ['--user', '--no-block', 'restart', unit]).then(() => 'restarting' as const);

async function prepareRepair(cycle: RepairCycle, req: QueuedLeadRepair, repairs: LeadRepairEffects, root: string | null): Promise<PreparedRepair | 'restarting'> {
  if (req.kind === 'docker-builder-prune') {
    const spec = model.repairCommand('docker-builder-prune');
    return { ...captureHostFault(cycle, req, root), command: spec.text, ...await runLockedCommand(imageLock, `lead repair ${req.kind}`, repairs, spec.bin, spec.args) };
  }
  if (req.kind === 'toolchain') {
    const parsed = model.parseContainedRepairStep(req.step);
    const target = parsed ? (cycle.snapshot?.work ?? []).filter(w => !parsed.workKey || w.key === parsed.workKey)
      .flatMap(work => activeContainedFailures(work).filter(f => f.step === parsed.step).map(failure => ({ work, failure, at: Date.parse(failure.at) || 0 })))
      .reduce<{ work: Work; failure: ContainedStepFailure; at: number } | undefined>((best, cur) => (!best || cur.at >= best.at ? cur : best), undefined) : undefined;
    const before = faultBefore(req, target?.failure.error ?? '', target?.work.key ?? null);
    const [miseToml, toolVersions, nodeVersion] = target && repairs.readMainFile
      ? await Promise.all(model.toolchainDeclarationFiles.map(f => repairs.readMainFile!(f).catch(() => null))) : [];
    const specs = target ? model.parseToolchainDeclarations({ miseToml, toolVersions, nodeVersion }) : [];
    const miseBin = specs.length ? await repairs.findMise?.().catch(() => null) ?? null : null;
    const refusal = !target ? `Refused: no active failed contained step "${req.step}" is recorded` : !specs.length ? model.missingToolchainDeclarationMessage
      : !miseBin ? model.missingMiseMessage(hostname()) : !repairs.rerunContainedStep ? 'Refused: contained-step rerun effect is unavailable on this host' : null;
    if (refusal) return { ...before, command: 'mise install', output: refusal, error: refusal, refused: true };
    const args = ['install', ...specs.map(s => s.spec)];
    return { ...before, command: `mise ${args.join(' ')}`, ...await runLockedCommand('mainworks-toolchain-install', 'lead repair toolchain', repairs, miseBin!, args), target };
  }
  const pendingKey = loopEnvPendingKey(req.id), saved = cycle.state.actions[pendingKey]?.detail;
  if (saved) { try { const p = JSON.parse(saved); return { ...p, output: '', unit: { unit: p.unit, unitDir: p.unitDir, wroteDropIn: true, restarted: true } }; } catch { /* phase 1 */ } }
  const before = captureHostFault(cycle, req, root), unitDir = repairs.loopUnitDirectory?.() ?? loopUnitDirectory(), ownUnit = repairs.ownLoopUnit?.() ?? detectLoopSupervisorUnit() ?? (root ? loopUnitOf(root, unitDir) : '');
  const envVar = req.envVar ?? '', tool = req.tool ?? '';
  let command = `loop-env ${envVar} ${tool}`.trim(), wroteDropIn = false;
  try {
    assertOwnLoopUnit(ownUnit, ownUnit);
    const { value, miseReported, commandText } = await resolveLoopEnvValue(envVar as LoopEnvVar, tool, repairs.runCommand);
    command = commandText;
    await writeLoopEnvDropIn({ unit: ownUnit, ownUnit, unitDirectory: unitDir, envVar: envVar as LoopEnvVar, value, miseReported });
    wroteDropIn = true;
    await repairs.runCommand('systemctl', ['--user', 'daemon-reload']);
    recordAttention(cycle, pendingKey, 'started', JSON.stringify({ unit: ownUnit, unitDir, command, ...before }));
    await cycle.effects.persist?.(cycle.state).catch(() => {});
    if (await restartLoop(repairs, ownUnit) === 'restarting') return 'restarting';
    return { ...before, command, output: '', unit: { unit: ownUnit, unitDir, wroteDropIn: true, restarted: true } };
  } catch (e) {
    delete cycle.state.actions[pendingKey]; const err = message(e);
    return { ...before, command, output: err, error: err, unit: { unit: ownUnit, unitDir, wroteDropIn, restarted: false } };
  }
}

async function runRepair(cycle: RepairCycle, req: QueuedLeadRepair, repairs: LeadRepairEffects, root: string | null): Promise<'done' | 'restarting'> {
  const prep = await prepareRepair(cycle, req, repairs, root);
  if (prep === 'restarting') return 'restarting';
  let afterDetail: string | null = prep.error ?? null;
  if (!afterDetail) {
    try { await (prep.target ? repairs.rerunContainedStep!(prep.target.failure) : req.step === 'deploy-restart' ? repairs.rerunDeployRestart(prep.subject) : repairs.rerunTrialImage()); }
    catch (e) { afterDetail = message(e); }
    finally { if (req.kind === 'loop-env') delete cycle.state.actions[loopEnvPendingKey(req.id)]; }
  }
  const verdict: 'passed' | 'failed' = afterDetail ? 'failed' : 'passed', afterOutput = afterDetail ? model.outputTail(afterDetail, 1000) : null, escKey = `${escalationPrefix}${req.step}`;
  let escalation: string | null = null, afterFingerprint: string | null = null;
  if (verdict === 'passed') {
    await (prep.target ? repairs.clearContainedFailure?.(prep.target.work.id, prep.target.failure.step) : clearHostFault(cycle, req.step, root));
    if (prep.unit) prep.output = `kept ${loopEnvDropInPath(prep.unit.unitDir, prep.unit.unit)}`;
    delete cycle.state.actions[escKey];
  } else {
    if (prep.unit?.wroteDropIn) {
      const { unit, unitDir } = prep.unit;
      try { assertOwnLoopUnit(unit, unit); testSuiteHomeGuard(unitDir); await rm(loopEnvDropInPath(unitDir, unit), { force: true }); } catch (e) { logErr(cycle, 'could not remove loop-env drop-in')(e); }
      await repairs.runCommand('systemctl', ['--user', 'daemon-reload']).catch(logErr(cycle, 'daemon-reload after loop-env rollback failed'));
    }
    const action = prep.refused ? 'was refused' : req.kind === 'loop-env' ? `tried ${prep.command}, rolled back the drop-in, and rerun still failed` : `ran ${prep.command} and rerun still failed`;
    escalation = [`next: operator — Fix ${repairLabels[req.kind]} on ${hostname()} for ${req.step} (repair ${req.id} ${action}); the Lead clears it with mainworks lead host-causes clear`, `Before (${req.step}): ${prep.beforeOutput || '(no prior output recorded)'}`, `After (${prep.command} + rerun): ${afterOutput || '(no rerun output recorded)'}`].join('\n');
    afterFingerprint = model.faultFingerprintFor(req.step, afterDetail, prep.subject);
    cycle.log(actionLine(cycle.state.cycle, recordAttention(cycle, escKey, 'failed', escalation.slice(0, 1900), (cycle.state.actions[escKey]?.attempts ?? 0) + 1)));
    await cycle.effects.alertWebhook?.(escalation).catch(logErr(cycle, 'lead repair escalation alert failed'));
    if (cycle.effects.mergeWriter?.createWork) {
      const key = `host-cause:repair-failed:${req.step}`, item = gateFiledItem({ key, title: `Host cause: ${req.step} still fails after ${req.kind}`, description: escalation }, cycle.config.baseBranch ?? 'main', cycle.config.repository);
      await fileLoopFault({ work: cycle.snapshot?.work ?? [], now: cycle.clock, createWork: cycle.effects.mergeWriter.createWork, note: cycle.effects.mergeWriter.note }, item, escalation, `${key}:${req.id}`).catch(logErr(cycle, 'could not file lead repair host-cause item'));
    }
  }
  await cycle.effects.persist?.(cycle.state).catch(() => {});
  await repairs.complete(req.id, { command: prep.command, outputTail: model.outputTail(prep.output || afterDetail || ''), verdict, beforeOutput: prep.beforeOutput || null, afterOutput, faultFingerprint: prep.beforeFingerprint, afterFingerprint, escalation })
    .then(() => cycle.log(`[mainworks-master] lead repair ${req.id} (${req.kind} on ${req.step}): ${verdict}`), logErr(cycle, `could not record lead repair ${req.id}`));
  if (verdict === 'failed' && prep.unit?.restarted) await restartLoop(repairs, prep.unit.unit).catch(logErr(cycle, 'restart after loop-env rollback failed'));
  return 'done';
}

const inFlightRepairs = new WeakMap<DaemonState, Promise<void>>();
export async function leadRepairStep(cycle: RepairCycle, options: { background?: boolean } = {}): Promise<void> {
  const clearedAt = cycle.config.credentialFile ? hostCausesClearedAt(hostCausesClearPath(cycle.config)) : null;
  if (clearedAt !== null) for (const [k, a] of Object.entries(cycle.state.actions)) if (k.startsWith(escalationPrefix) && clearedAt >= Date.parse(a.at)) delete cycle.state.actions[k];
  const repairs = cycle.effects.leadRepairs;
  if (!repairs || inFlightRepairs.has(cycle.state)) return;
  const pending = await repairs.pending().catch(e => { logErr(cycle, 'could not read pending lead repairs')(e); return null; });
  if (!pending?.length) return;
  const root = cycle.effects.mergeWriter?.gate?.root ?? null;
  const work = (async () => {
    for (const req of pending) {
      if (!model.isRepairKind(req.kind) || !model.isRepairStepFor(req.kind, req.step)) { cycle.log(`[mainworks-master] skipping invalid lead repair ${req.id}: kind=${req.kind} step=${req.step}`); continue; }
      if (await runRepair(cycle, req, repairs, root) === 'restarting') return;
    }
  })().catch(logErr(cycle, 'lead repair execution failed'))
    .finally(() => { if (inFlightRepairs.get(cycle.state) === work) inFlightRepairs.delete(cycle.state); });
  inFlightRepairs.set(cycle.state, work);
  if (!options.background) await work;
}
