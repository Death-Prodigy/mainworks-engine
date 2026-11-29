// Concern: GY-4152, GY-4154 — server API for queueing and recording typed Lead host repairs.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { demand } from '../../model.js';
import {
  disallowedLoopEnvVarMessage, invalidLoopEnvToolMessage, isLoopEnvVar, isRepairKind, isRepairStepFor, isValidLoopEnvTool,
  leadRepairEvent, leadRepairRequestEvent, unknownRepairKindMessage, unknownRepairStepMessage,
  type LeadRepairEventDetails, type LoopEnvVar, type QueuedLeadRepair,
} from '../../model/lead-repair.js';
import { defineRoutes, parseJson } from '../routes.js';

const requestSchema = z.object({
  kind: z.string().min(1).max(100),
  step: z.string().min(1).max(100),
  reason: z.string().trim().min(1, 'A reason is required').max(1000),
  faultFingerprint: z.string().max(700).nullish(),
  envVar: z.string().min(1).max(100).optional(),
  tool: z.string().min(1).max(120).optional(),
}).strict();

const completeSchema = z.object({
  command: z.string().min(1).max(500),
  outputTail: z.string().max(4000),
  verdict: z.enum(['passed', 'failed']),
  beforeOutput: z.string().max(4000).nullish(),
  afterOutput: z.string().max(4000).nullish(),
  faultFingerprint: z.string().max(700).nullish(),
  afterFingerprint: z.string().max(700).nullish(),
  escalation: z.string().max(4000).nullish(),
}).strict();

type RawEventRow = { seq: string; actor: string; kind: string; created_at: Date; details: Record<string, unknown> | null };

async function readRepairHistory(query: (sql: string, params?: unknown[]) => Promise<{ rows: RawEventRow[] }>) {
  const { rows } = await query(
    `SELECT seq, actor, kind, created_at, payload->'details' AS details
     FROM events
     WHERE work_id IS NULL AND split_part(kind, '.', 1) = 'lead' AND kind IN ($1, $2)
     ORDER BY seq DESC
     LIMIT 500`,
    [leadRepairRequestEvent, leadRepairEvent],
  );
  rows.reverse();
  const completedById = new Map<string, LeadRepairEventDetails>();
  const requests: QueuedLeadRepair[] = [];
  const completed: LeadRepairEventDetails[] = [];
  for (const row of rows) {
    const d = row.details ?? {};
    if (row.kind === leadRepairEvent && typeof d.id === 'string') {
      const entry = d as unknown as LeadRepairEventDetails;
      completedById.set(entry.id, entry);
      completed.push(entry);
    } else if (row.kind === leadRepairRequestEvent && typeof d.id === 'string') {
      requests.push(d as unknown as QueuedLeadRepair);
    }
  }
  const pending = requests.filter(req => !completedById.has(req.id));
  return { requests, pending, completed, completedById };
}

export const leadRepairRoutes = defineRoutes('lead-repair', [
  {
    method: 'POST',
    path: '/api/lead/repair',
    async handle(context) {
      const { actor, services } = context;
      demand(actor.role === 'operator-agent', 'Only the Lead (operator-agent) may request a host repair', 403);
      const raw = await parseJson(context);
      if (raw && typeof raw === 'object') {
        demand(!('value' in raw), 'loop-env values must come from the host mise, not caller input', 400);
        demand(!('unit' in raw), 'loop-env targets only the requesting install\'s own loop unit', 400);
      }
      const input = requestSchema.parse(raw);
      demand(isRepairKind(input.kind), unknownRepairKindMessage(input.kind), 400);
      demand(isRepairStepFor(input.kind, input.step), unknownRepairStepMessage(input.step, input.kind), 400);
      let envVar: LoopEnvVar | undefined;
      let tool: string | undefined;
      if (input.kind === 'loop-env') {
        demand(typeof input.envVar === 'string' && isLoopEnvVar(input.envVar), disallowedLoopEnvVarMessage(input.envVar ?? ''), 400);
        demand(typeof input.tool === 'string' && isValidLoopEnvTool(input.tool), invalidLoopEnvToolMessage(input.tool ?? ''), 400);
        envVar = input.envVar;
        tool = input.tool;
      } else {
        demand(input.envVar === undefined && input.tool === undefined, `${input.kind} does not accept envVar or tool`, 400);
      }

      const sameTarget = (entry: { kind: string; step: string; envVar?: string | null; tool?: string | null }) =>
        entry.kind === input.kind && entry.step === input.step
        && (entry.envVar ?? null) === (envVar ?? null)
        && (entry.tool ?? null) === (tool ?? null);

      const client = await services.engine.store.pool.connect();
      try {
        await client.query('BEGIN');
        // Serialize repair queueing so duplicate requests cannot race.
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('lead.repair'))`);
        const { pending, completed } = await readRepairHistory((sql, params) => client.query(sql, params));

        const alreadyQueued = pending.find(sameTarget);
        demand(!alreadyQueued, `Repair ${alreadyQueued?.id} is already queued for ${input.kind} on ${input.step}`, 409);

        const lastForStep = [...completed].reverse().find(sameTarget);
        if (lastForStep && lastForStep.verdict === 'failed') {
          const incoming = input.faultFingerprint ?? null;
          const sameFault = !incoming
            || incoming === (lastForStep.faultFingerprint ?? null)
            || incoming === (lastForStep.afterFingerprint ?? null);
          demand(
            !sameFault,
            `Repair ${lastForStep.id} already ran ${input.kind} for ${input.step} on this unchanged fault and failed; escalate to the operator or wait until the fault changes`,
            409,
          );
        }

        const id = `repair-${randomUUID().slice(0, 8)}`;
        const requestedAt = new Date().toISOString();
        const details: QueuedLeadRepair = {
          id,
          kind: input.kind,
          step: input.step,
          reason: input.reason,
          requestedBy: actor.id,
          requestedAt,
          faultFingerprint: input.faultFingerprint ?? null,
          ...(envVar ? { envVar, tool } : {}),
        };
        await client.query(
          'INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)',
          [actor.id, leadRepairRequestEvent, JSON.stringify({ details })],
        );
        await client.query('COMMIT');
        return { queued: true, ...details };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  },
  {
    method: 'GET',
    path: '/api/lead/repairs',
    async handle({ actor, services, url }) {
      demand(['coordinator', 'operator-agent', 'admin', 'reader'].includes(actor.role), 'Not authorized to read lead repairs', 403);
      const { pending, completed } = await readRepairHistory((sql, params) => services.engine.store.pool.query(sql, params));
      if (url.searchParams.get('state') === 'pending') return { repairs: pending };
      return { pending, repairs: completed };
    },
  },
  {
    method: 'POST',
    path: /^\/api\/lead\/repairs\/([^/]+)\/complete$/,
    async handle(context, [id]) {
      const { actor, services } = context;
      demand(actor.role === 'coordinator', 'Only the loop (coordinator) may record a completed host repair', 403);
      const input = completeSchema.parse(await parseJson(context));
      const client = await services.engine.store.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('lead.repair'))`);
        const { requests, completedById } = await readRepairHistory((sql, params) => client.query(sql, params));
        const existing = completedById.get(id);
        if (existing) {
          await client.query('COMMIT');
          return { recorded: true, id: existing.id, verdict: existing.verdict };
        }
        const req = requests.find(entry => entry.id === id);
        demand(req, `Unknown repair request ${id}`, 404);
        const completedAt = new Date().toISOString();
        const details: LeadRepairEventDetails = {
          id: req!.id,
          kind: req!.kind,
          step: req!.step,
          reason: req!.reason,
          requestedBy: req!.requestedBy,
          ...(req!.envVar ? { envVar: req!.envVar, tool: req!.tool ?? null } : {}),
          command: input.command,
          outputTail: input.outputTail,
          verdict: input.verdict,
          beforeOutput: input.beforeOutput ?? null,
          afterOutput: input.afterOutput ?? null,
          faultFingerprint: input.faultFingerprint ?? req!.faultFingerprint ?? null,
          afterFingerprint: input.afterFingerprint ?? null,
          escalation: input.escalation ?? null,
          completedBy: actor.id,
          completedAt,
        };
        await client.query(
          'INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)',
          [req!.requestedBy, leadRepairEvent, JSON.stringify({ details })],
        );
        await client.query('COMMIT');
        return { recorded: true, id: req!.id, verdict: input.verdict };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  },
]);
