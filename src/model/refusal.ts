import type { Principal } from './work.js';

// Refusals carry the HTTP status a route answers with; the reconciliation variants tell
// callers that the same command may succeed once the current state is re-read.

export class Refusal extends Error {
  /** `details` travel beside `error` in the response body, so a caller reads them without parsing the prose. */
  constructor(message: string, public status = 409, public details?: Record<string, unknown>) { super(message); }
}
/**
 * A control-plane response a client was refused, keeping the response body: a caller reads its
 * structured fields (such as `standingRefusal`) rather than matching the message's wording (GY-265).
 */
export class RefusedResponse extends Error {
  constructor(message: string, public status: number, public body: unknown) { super(message); }
}
export class ReconciliationRetry extends Refusal {}
export function requireCurrent(value: unknown, message: string): asserts value {
  if (!value) throw new ReconciliationRetry(message, 409);
}
export function demand(value: unknown, message: string, status = 409): asserts value {
  if (!value) throw new Refusal(message, status);
}
/**
 * The machine-readable code on the refusal of a command against a work item the server does not
 * have (GY-448). A bare 404 can come from a mis-routed proxy during a deploy, so a client treats it
 * as transient; one carrying this code is the control plane's own answer that the item is gone.
 */
export const unknownWorkCode = 'work-not-found';
/** GY-4072: the 401 body's code when a presented token is unknown or expired, the one answer on which the dashboard drops its stored session. */
export const sessionExpiredCode = 'session_expired';
/** GY-4532: the 409 body's code when a heartbeat or release targets an epoch whose lease ended on submission. */
export const submittedEpochCode = 'lease-ended-submitted';
export const duplicateTitleCode = 'duplicate-title';

export function demandWork<T>(work: T | undefined | null): asserts work is T {
  if (!work) throw new Refusal('Work item not found', 404, { code: unknownWorkCode });
}
export function admin(actor: Principal) { demand(actor.role === 'admin', 'Operator permission required', 403); }

// A memory failure is the control plane's only when it names the server: a worker's own build or
// test running out of memory is about the item, not the plane.
const planeMemory = String.raw`\b(?:server|postgres(?:ql)?|database|control plane)\b[^.\n]*\b(?:out of memory|ENOMEM)\b|\b(?:out of memory|ENOMEM)\b[^.\n]*\b(?:on|in|from|at) (?:the )?(?:mainworks )?(?:server|postgres(?:ql)?|database|control plane)\b`;
const planeWideShape = new RegExp(String.raw`\bHTTP 50[234]\b|\(50[234]\)|\b50[234] (?:Bad Gateway|Service Unavailable|Gateway)|"(?:status|code)":\s*50[234]\b|ECONNREFUSED|ECONNRESET|socket hang up|(?<!git )fetch failed|Application failed to respond|server (?:is )?(?:down|unavailable|unreachable)|${planeMemory}`, 'i');
// A server call that ran into its own timeout: while the plane is slow, every call does.
const serverCallTimeout = /\bThe operation was aborted due to timeout\b/;
// GY-1375: the server's own 503 while it is restarting (src/server/main.ts, GY-1127).
const startupReadiness = /\bStartup validation has not completed\b/;
/**
 * Whether a failure is the control plane's as a whole (GY-1345): down, unreachable or overloaded, the
 * server out of memory, its startup-readiness 503 (GY-1375), or a server call that ran into its own
 * timeout. The loop rides such a window out and retries; it is no failure of the step that met it.
 */
export const planeWideFailure = (text: string | null | undefined) => !!text && (planeWideShape.test(text) || serverCallTimeout.test(text) || startupReadiness.test(text));
