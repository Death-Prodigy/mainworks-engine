// Concern: GY-4152 — loop execution of queued Lead host repairs (prune under host image lock, rerun step, clear fault on pass or escalate GY-4121 way on fail).
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostname } from 'node:os';
import { hostCausesClearPath } from '../dispatch/cursor.js';
import { hostCausesClearedAt } from '../dispatch/host-cause.js';
import { imageLock, withHostLock } from '../host-lock.js';
import {
  controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, writeControlPlaneRecord,
} from '../deploy-watch.js';
import {
  faultFingerprintFor, isRepairKind, isRepairStep, outputTail, repairCommand,
  type LeadRepairCompletion, type QueuedLeadRepair, type RepairStep,
} from '../model/lead-repair.js';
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
}

const escalationPrefix = 'lead-repair-escalation:';
export const repairEscalationKey = (step: RepairStep) => `${escalationPrefix}${step}`;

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

async function executeRepairs(cycle: RepairCycle, pending: QueuedLeadRepair[]): Promise<void> {
  const repairs = cycle.effects.leadRepairs!;
  const root = cycle.effects.mergeWriter?.gate?.root ?? null;

  for (const req of pending) {
    if (!isRepairKind(req.kind) || !isRepairStep(req.step)) {
      cycle.log(`[mainworks-master] skipping invalid lead repair ${req.id}: kind=${req.kind} step=${req.step}`);
      continue;
    }

    // Capture the standing fault ("before" output) prior to pruning and rerunning.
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
    const beforeOutput = outputTail(beforeDetail, 1000);
    const beforeFingerprint = faultFingerprintFor(req.step, beforeDetail, commit) ?? req.faultFingerprint ?? null;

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
      const host = hostname();
      const fix = `Fix Docker on ${host} for ${req.step} (repair ${req.id} ran ${spec.text} and rerun still failed), then run mainworks lead host-causes clear`;
      escalation = [
        `next: operator — ${fix}`,
        `Before (${req.step}): ${beforeOutput || '(no prior output recorded)'}`,
        `After (${spec.text} + rerun): ${afterOutput || '(no rerun output recorded)'}`,
      ].join('\n');
      afterFingerprint = faultFingerprintFor(req.step, afterDetail, commit);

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
