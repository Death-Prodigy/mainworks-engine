// Concern: `mainworks master` operations subcommands — status, the confined master's restart request, dispatch, recover.
import { parseArgs } from 'node:util';
import { resourceConflicts } from '../../coordination.js';
import { dispatchWork } from '../../master/dispatch.js';
import { readWorkerCredential } from '../../master/config.js';
import { atomicPrivateWrite } from '../../private-file.js';
import { loopRestartRequestPath, plannerRunRequestPath, readDaemonState } from '../../daemon/state.js';
import { trialImageKey } from '../../daemon/cycle-merge-writer.js';
import { masterStatus } from '../master-status.js';
import { unhandled, type MasterSession } from './session.js';
import { readSecretFromStdin } from '../context.js';
import { defaultChildRun } from '../../child-runner.js';
import { installDirectory } from '../../install/secrets.js';
import { installIdFor } from '../../install/types.js';
import { knownGoodState, pinKnownGood } from '../../master/known-good.js';
import { alignLoopUnit, loopUnitOf, type LoopSupervisorHost } from '../../install/loop-unit.js';
import type { ChildRun } from '../../child-runner.js';
import { masterConfinementVariable } from '../../master/launch.js';
import { heavyDrainLine, heavyJobsDirectory, requestHeavyDrain, resumeHeavyDrain } from '../../master/verification-slots.js';
import { setting } from '../../setting.js';
import { controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, updateNowPath } from '../../deploy-watch.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostCausesClearPath } from '../../dispatch/cursor.js';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentToken } from '../../master/autonomy.js';
import { activeContainedFailures } from '../../model/contained-step.js';
import { faultFingerprintFor, parseContainedRepairStep, parseRepairArgs } from '../../model/lead-repair.js';

/** Whether this command runs inside the master session's confinement (GY-1658): its wrapper sets the variable. */
export const confinedMaster = (env: NodeJS.ProcessEnv = process.env) => setting(masterConfinementVariable, env) === 'master';

/** `master recover`: repin the known-good coordinator (GY-1529). */
const recoverUsage = 'Use master recover [--to SHA] [--reason TEXT] --admin-token-stdin (the admin credential on stdin; the pin returns to the previous known-good SHA without --to)';

/** What `master recover` does outside this process; a test hands in its own so no real unit is touched. */
export interface RecoverEffects { run: ChildRun; host: LoopSupervisorHost; restart: (unit: string) => Promise<unknown> }
const recoverEffects: RecoverEffects = { run: defaultChildRun, host: {}, restart: unit => defaultChildRun('systemctl', ['--user', 'restart', unit], { timeoutMs: 60_000 }) };

/** Reading status and acting on one item: dispatch. */
export async function operationsCommand(session: MasterSession, effects: RecoverEffects = recoverEffects): Promise<unknown> {
  const { id, args, print, root, master, masterApi, masterMutation, coordinator } = session;
  if (id === 'status') return print(await masterStatus(root, master, masterApi));
  // The confined master session sees no host systemd (GY-1658), so its restart is a request the loop serves through its own unit.
  if (id === 'restart' && confinedMaster()) {
    await atomicPrivateWrite(loopRestartRequestPath(master), { requestedAt: new Date().toISOString(), requestedBy: String(coordinator?.actor?.id ?? 'master'), reason: args.join(' ') || 'master restart from the confined master session' });
    return print({ requested: true, file: loopRestartRequestPath(master), detail: 'the loop restarts through its unit after its current cycle' });
  }
  // GY-3304: drain the host's heavy work for another project's quiet window, and resume it.
  if (id === 'drain') {
    if (!args.length) throw new Error('Use master drain REASON (say who asked and for how long)');
    const drain = requestHeavyDrain(heavyJobsDirectory(), args.join(' '), String(coordinator?.actor?.id ?? master.masterAgentName));
    return print({ drained: true, ...drain, detail: heavyDrainLine(drain) });
  }
  if (id === 'resume') {
    const lifted = resumeHeavyDrain(heavyJobsDirectory());
    return print({ resumed: !!lifted, lifted, detail: lifted ? 'New heavy jobs start again from the next loop cycle, each with all its gates' : 'Heavy work was not drained' });
  }
  // GY-4121: the operator fixed the host: every standing host cause lifts on the loop's next dispatch tick and its retries resume.
  if (id === 'host-causes') {
    if (args[0] !== 'clear') throw new Error('Use master host-causes clear once the host is fixed');
    await writeFile(hostCausesClearPath(master), `${new Date().toISOString()}\n`, { mode: 0o600 });
    return print({ cleared: true, detail: 'Retries of every host cause resume on the next dispatch tick' });
  }
  // GY-4622: clear planner backoff and start a planner run on the next loop cycle (operator-agent only).
  if (id === 'planner') {
    if (args[0] !== 'run' || args.length > 1) throw new Error('Use lead planner run');
    await agentToken(root, master, 'operatorAgent');
    if (master.run.planner?.enabled === false) throw new Error('The planner is off; turn it back on with mainworks lead config planner=on');
    const requestedBy = master.operatorAgent!.id;
    const requestedAt = new Date().toISOString();
    const file = plannerRunRequestPath(master);
    await atomicPrivateWrite(file, { requestedAt, requestedBy });
    return print({ requested: true, requestedBy, requestedAt, file, detail: 'Planner backoff clears and a planner run starts on the next loop cycle' });
  }
  // GY-4152, GY-4153, GY-4154: queue a typed host repair for the loop (operator-agent only).
  if (id === 'repair') {
    const parsed = parseRepairArgs(args);
    let faultFingerprint: string | null = null;
    if (parsed.step === 'deploy-restart') {
      const control = readControlPlaneRecord(controlPlaneRecordPath(root));
      const deploy = readDeployRecord(deployRecordPath(root));
      faultFingerprint = faultFingerprintFor(parsed.step, control?.failedReason ?? deploy?.reason, control?.verified ?? deploy?.failed ?? null);
    } else if (parsed.step === 'trial-image') {
      const state = await readDaemonState(root, master).catch(() => null);
      faultFingerprint = faultFingerprintFor(parsed.step, state?.actions[trialImageKey]?.detail);
    } else if (parsed.kind === 'toolchain') {
      const contained = parseContainedRepairStep(parsed.step);
      if (contained) {
        const snapshot = await masterApi('work-snapshot').catch(() => null);
        let latest: { key: string; error: string; atMs: number } | null = null;
        for (const item of snapshot?.work ?? []) {
          if (contained.workKey && item.key !== contained.workKey) continue;
          for (const failure of activeContainedFailures(item)) {
            if (failure.step !== contained.step) continue;
            const atMs = Date.parse(failure.at) || 0;
            if (!latest || atMs >= latest.atMs) latest = { key: item.key, error: failure.error, atMs };
          }
        }
        if (latest) faultFingerprint = faultFingerprintFor(parsed.step, latest.error, latest.key);
      }
    }
    const token = await agentToken(root, master, 'operatorAgent');
    const body = {
      kind: parsed.kind,
      step: parsed.step,
      reason: parsed.reason,
      ...(parsed.kind === 'loop-env' ? { envVar: parsed.envVar, tool: parsed.tool } : {}),
      ...(faultFingerprint ? { faultFingerprint } : {}),
    };
    return print(await masterMutation('lead/repair', body, randomUUID(), token));
  }
  // GY-3746: the deploy watch takes the waiting newer build on its next pass instead of waiting for a quiet moment.
  if (id === 'update') {
    if (args[0] !== 'now') throw new Error('Use master update now');
    const file = updateNowPath(root);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${new Date().toISOString()}\n`);
    const waiting = readControlPlaneRecord(controlPlaneRecordPath(root))?.waiting;
    return print({ requested: true, detail: waiting ? `The deploy watch takes ${waiting.tip.slice(0, 12)} on its next pass` : 'No build is waiting; the deploy watch takes the next newer verified build at once' });
  }
  if (id === 'dispatch') {
    const { positionals } = parseArgs({ args, options: {}, allowPositionals: true });
    if (!positionals[0]) throw new Error('Use master dispatch GY-N PROFILE');
    const snapshot = await masterApi('work-snapshot');
    const work = snapshot.work.find((item: any) => item.id === positionals[0] || item.key === positionals[0]);
    const profile = master.workers.find(item => item.name === positionals[1]);
    if (!work) throw new Error(`Unknown work item ${positionals[0]}`);
    if ((work.owner ?? null) !== (master.forPerson ?? null)) throw new Error('This master dispatches only its own items');
    if (!profile) throw new Error(`Unknown worker profile ${positionals[1]}`);
    const conflicts = resourceConflicts(work, snapshot.work, Date.parse(snapshot.now)); if (conflicts.length) throw new Error(`Dispatch blocked by exclusive resources: ${conflicts.map((conflict: any) => `${conflict.resource} held by ${conflict.key}`).join(', ')}`);
    if (profile.credentialFile) {
      const workerStatus = await masterApi('status', await readWorkerCredential(root, profile.credentialFile));
      if (workerStatus.actor?.role !== 'worker' || workerStatus.actor.id !== profile.principal) throw new Error('Worker credential no longer matches the configured principal; update the profile before dispatch');
    }
    return print(await dispatchWork(root, work, profile, { allWork: snapshot.work, observedAt: snapshot.now }));
  }
  // GY-1529: repin the coordinator the loop runs from (previous known-good, or --to SHA), restart its unit, record the move.
  if (id === 'recover') {
    const { values } = parseArgs({ args, options: { to: { type: 'string' }, reason: { type: 'string' }, 'admin-token-stdin': { type: 'boolean' } }, allowPositionals: false });
    if (!values['admin-token-stdin']) throw new Error(recoverUsage);
    const installDir = installDirectory(installIdFor(master.repository)), before = knownGoodState(installDir);
    const wanted = values.to ?? before?.previous;
    if (!wanted) throw new Error(`There is no previous known-good SHA to return to: pass --to SHA. ${recoverUsage}`);
    const to = (await effects.run('git', ['-C', root, 'rev-parse', '--verify', `${wanted}^{commit}`])).trim().toLowerCase();
    const token = await readSecretFromStdin(10_000);
    const pinned = await pinKnownGood({ installDir, repository: root }, to, effects.run);
    const unit = await alignLoopUnit({ root, cliPath: master.cliPath, repository: master.repository, intervalSeconds: master.run.intervalSeconds, installDir }, effects.host);
    if (unit.wrote === 'refused') throw new Error(`The coordinator was repinned to ${to}, but its unit was not rewritten: ${unit.reason}`);
    await effects.restart(loopUnitOf(root, undefined, effects.host.home));
    const reason = values.reason?.trim() || (values.to ? `recovered to ${to}` : 'recovered to the previous known-good SHA');
    const event = await masterMutation('coordinator/recovered', { from: before?.sha ?? null, to, reason }, undefined, token);
    return print({ recovered: true, from: before?.sha ?? null, to, previous: pinned.previous, unit: loopUnitOf(root, undefined, effects.host.home), unitFile: unit.wrote, event });
  }
  return unhandled;
}
