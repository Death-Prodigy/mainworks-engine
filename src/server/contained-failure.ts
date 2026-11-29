import { z } from 'zod';
import { demand, type Principal } from '../model.js';
import { clearContainedFailures, containedStepKinds, sanitizeContainedStep, upsertContainedFailure, type ContainedStepInput } from '../model/contained-step.js';
import { save } from '../store.js';
import { itemDocument } from '../store/bounded-snapshot.js';
import type { Services } from './routes.js';

export const containedStepBodySchema = z.object({
  step: z.enum(containedStepKinds),
  label: z.string().max(200).optional(),
  argv: z.array(z.string().max(4000)).min(1).max(500),
  cwd: z.string().max(2000),
  env: z.record(z.string().max(200), z.string().max(4000)),
  error: z.string().max(4000),
  sha: z.string().max(64).nullable().optional(),
}).strict();

const allowedRoles = new Set<Principal['role']>(['coordinator', 'admin']);

/**
 * GY-4120: records a failed or could-not-run contained step's exact bwrap/systemd-run argv and
 * environment (with secret values masked) on the item so `master status`, the item page, and
 * `mainworks repro <step> <key>` can inspect and rerun it.
 */
export async function recordContainedFailure(services: Services, actor: Principal, id: string, body: unknown) {
  demand(allowedRoles.has(actor.role), 'Only the coordinator or an admin may record a failed contained step', 403);
  const data = containedStepBodySchema.parse(body);
  return services.engine.store.transaction(async (db, now) => {
    const work = await itemDocument(db, id);
    demand(work, 'Work item not found', 404);
    const entry = sanitizeContainedStep({ ...data, sha: data.sha ?? work!.candidate?.sha ?? null } as ContainedStepInput, work!.key, now.toISOString());
    work!.containedFailures = upsertContainedFailure(work!.containedFailures, entry);
    await save(db, work!, actor.id, 'contained-step.failed', now, { step: entry.step, label: entry.label, sha: entry.sha ?? null });
    return { recorded: true, key: work!.key, failure: entry };
  }, { coordinationLock: false, itemLock: id });
}

/**
 * Clears a recorded contained-step failure once a later run of that step succeeds so the item page
 * and `master status` never keep reporting a failure that is no longer true.
 */
export async function clearContainedFailure(services: Services, actor: Principal, id: string, body: unknown) {
  demand(allowedRoles.has(actor.role), 'Only the coordinator or an admin may clear a failed contained step', 403);
  const { step } = z.object({ step: z.enum(containedStepKinds) }).strict().parse(body);
  return services.engine.store.transaction(async (db, now) => {
    const work = await itemDocument(db, id);
    demand(work, 'Work item not found', 404);
    const before = work!.containedFailures?.length ?? 0;
    work!.containedFailures = clearContainedFailures(work!.containedFailures, step);
    if ((work!.containedFailures?.length ?? 0) !== before) {
      await save(db, work!, actor.id, 'contained-step.cleared', now, { step });
    }
    return { cleared: true, key: work!.key, step };
  }, { coordinationLock: false, itemLock: id });
}
