import { PRODUCT_NAME } from './model/product.js';
import { stateDirectory } from './install/layout.js';
import { loopStateClient, migrateLoopFile, ledgerSnapshot, saveLedger } from './loop-state.js';
import { writeFailure } from './disk-space.js';
import { parseEnvValue } from './env-file.js';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { consentAnswerSchema } from './consent-prompt.js';
import { LaunchRefusedError } from './harness.js';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { closeFailedLaunch, launchStartMs, withLaunchClose, acknowledgeLaunch, acknowledgementMs, deliverPrompt, markReprompted, neverStarted, readSessionScreen, repromptText, settlementDue, settlementReason, launchSession, type PromptDelivery, type StartBounds, type RequestDelivery } from './master/launch.js';
import { accountLaunch, onSelectedSession, registrySessionOf, selectAccount, selectRegistryAccount } from './master/environments.js';
import { allocateManagedCheckout, settleCheckout } from './master/worktrees.js';
import { loadMasterConfig, readProducerCredential } from './master/config.js';
import { autonomousSession, destructivePromptGuidance } from './master/dispatch.js';
import { closeHerdrPane, stopCreatedHerdrTab, type HerdrAgent } from './master/herdr.js';
import { credentialMaskFor } from './master/confinement.js';
import { holdRepeatedLimitAccount } from './master/launch-account.js';
import { prepareSessionHarness } from './master/harness.js';
import { runtimeLoginHomes, sessionAgentName, type MasterConfig, type ProducerProfile } from './master/profiles.js';
import type { FleetProbe, selectFleetSession } from './fleet.js';
import { implementerIdentities, type Work } from './model.js';
import type { DispatchRequest } from './model/dispatch.js';
import { evidenceProves } from './model/mechanical-proofs.js';
import { removeSessionCheckout, removeUnownedCheckouts, sessionCheckout, worktreeRoot, type FilesystemProbe, type SessionCheckout } from './install/worktree-root.js';
import { anchorSessionCheckout, sessionCoordinatorRoot, sessionWritable, verifySessionSandbox, type SessionSandboxProbe, retainSessionRecords, readReviewLedger, releaseClosedRequests, unrecordedPaneStopped, type SessionLedgerSpec } from './reviewer.js';
import { closedQuestionFor } from './model/closed-question.js';
import { paneAlreadyGone, withPaneGone } from './request-settlement.js';
import { narrowRoleRuntime, piRuntimeSchema } from './runner/payloads.js';
import { liveRun, liveRuns, registeredRun, unendedRunOnDisk, type RunAdopter } from './runner/registry.js';
import type { EvidencePayload } from './runner/payloads.js';
import { sessionVerificationEnvironment } from './master/harness.js';
import { withVerificationPath } from './master/verification-slots.js';
import { liveInstallGuidance, liveInstallProof, liveInstallRequiredEnv, liveInstallSshKeyEnv, narrowRunner, producerRunOptions, registryRunner, runOutcome, startNarrowRun, submitEvidence } from './runner/roles.js';
import { runRecordSchema, type RunRecord, type Runner } from './runner/types.js';
import { projectMemoryDigest, type ProjectMemory } from './model/project-memory.js';
import { readProjectMemory } from './project-memory.js';
import { clearContainedStepFailure, postContainedStepFailure } from './contained-failure-client.js';
import { containedStepOf } from './model/contained-step.js';

/**
 * The local secrets a live-install proof producer may receive from the repo-root .env
 * (operator-approved for GY-49's live installs, GY-73; the SSH key name since GY-1170). Nothing
 * else in .env leaves it, and none of these names can shadow a control-plane variable.
 */
const producerEnvNames = [...liveInstallRequiredEnv, liveInstallSshKeyEnv] as const;
/**
 * The proofs that provision real servers, and the .env names each cannot run without (GY-1071): a
 * launch for one of them on a host whose .env lacks a name is refused before any session exists,
 * as a host-configuration fault naming what is missing, rather than started into a proof that
 * would fail for want of a credential. Which proofs those are is liveInstallProof's one match
 * (GY-1170); the SSH key name is passed when set and never required.
 */
export function missingProducerEnv(proofs: readonly string[], env: Record<string, string>) {
  return needsProducerEnv(proofs) ? liveInstallRequiredEnv.filter(name => !env[name]) : [];
}
/**
 * Only a launch whose proofs need the .env secrets reads .env (GY-1071): a unit, integration or
 * other proof gets none of them, so a malformed .env line never refuses a launch that needs no secret.
 */
export const needsProducerEnv = (proofs: readonly string[]) => proofs.some(liveInstallProof);

/** Read the producer-approved environment variables from the repo-root .env file. */
export async function readProducerEnvironment(root: string): Promise<Record<string, string>> {
  const envFile = resolve(root, '.env');
  let content: string;
  try {
    content = await readFile(envFile, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
  const env: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^export\s+/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    if (!(producerEnvNames as readonly string[]).includes(key)) continue;
    // The value is never named: a refusal says which line, not what it holds.
    const value = parseEnvValue(trimmed.slice(separator + 1));
    if (value === null) throw new Error(`${envFile}: the value of ${key} has unpaired quotes or text after its closing quote; write it unquoted or in one matching pair of quotes`);
    if (value) env[key] = value;
  }
  return env;
}

/**
 * The producer secrets a Herdr session receives, kept off every command line (GY-1071): they are
 * written to a 0600 file in the session's own directory, and the runtime is started under `sh`,
 * which exports that file's assignments and execs the runtime. `herdr tab create --env NAME=VALUE`
 * would put each value in the host's process list while the command runs.
 *
 * The directory is the session directory, beside its git checkout (`checkout/`), never inside it,
 * so no `git add -A` or `git stash -u` in the checkout can stage the file; it is removed with the
 * session. The file is always created new (O_EXCL), so its first byte is written under 0600: a
 * file already there is removed first rather than rewritten under whatever mode it had. A value
 * holding a line break is refused before anything is written: the file is sourced one assignment
 * per line, so such a value would end its quote on a later line the shell reads as a command.
 */
export async function producerSecretsPrefix(directory: string, env: Record<string, string>): Promise<string[]> {
  if (!Object.keys(env).length) return [];
  // The value is never named: the refusal says which variable, not what it holds.
  for (const [name, value] of Object.entries(env)) if (/[\r\n\0]/.test(value)) throw new Error(`producer secret ${name} contains a line break or NUL; a producer secret must be a single line`);
  const file = resolve(directory, 'producer.env');
  await rm(file, { force: true });
  await writeFile(file, Object.entries(env).map(([name, value]) => `${name}='${value.replaceAll("'", "'\\''")}'\n`).join(''), { mode: 0o600, flag: 'wx' });
  return ['sh', '-c', 'set -a; . "$1"; set +a; shift 2; exec "$@"', 'sh', file, '--'];
}

/**
 * Producer sessions launched for the control plane's producer requests (model/dispatch.ts).
 *
 * A producer session is the proof counterpart of a reviewer session: one exact head, one proof
 * group, one principal whose evidence the control plane trusts by its grants and never by what
 * the session says. The session holds the producer's own credential file (a path in its
 * environment, never a value on a command line), works in a detached worktree it creates in the
 * session directory Mainworks allocated for it under the managed worktree root — on durable
 * storage, outside every Mainworks worktree, removed when the session resolves — and submits
 * each proof with the exact head, base and policy revision it was launched for. The ledger here
 * records launch, completion and outcome per session, which is what `master status` reports as
 * running per candidate and since when.
 */

const sha40 = z.string().regex(/^[0-9a-f]{40}$/i);
/** `unexercised`: the pass was recorded as not exercising its criterion (GY-135, model/evidence.ts exerciseRefusal). */
const producerOutcomes = ['pass', 'fail', 'unexercised', 'untrusted', 'missing'] as const;
export type ProducerOutcome = typeof producerOutcomes[number];
export const producerRecordSchema = z.object({
  id: z.string().uuid(),
  /** The control-plane producer request this session answers; one live session per request id. */
  requestId: z.string().min(1).max(64),
  /** Which launch for the request this is: a failed or expired session is relaunched as the next attempt. */
  attempt: z.number().int().min(1).max(50).default(1),
  /** When the loop saw the control plane no longer request `requestId`; until then the record is pinned (reviewer.ts retainSessionRecords). */
  requestClosedAt: z.string().min(1).max(40).optional(),
  /** The agent registry session the launch was chosen under (GY-205): ended once this record settles, so the role's slot frees with it. */
  session: z.string().min(1).max(200).optional(),
  key: z.string().min(1).max(40), pr: z.number().int().positive(),
  sha: sha40, baseSha: sha40, policyRevision: z.number().int().nonnegative(),
  group: z.string().min(1).max(40), proofs: z.array(z.string().min(1).max(200)).min(1).max(50),
  /** `agentName` is the Herdr session name: the profile's fixed agent name, or one derived per request when the profile runs several sessions (GY-107, sessionAgentName). */
  profile: z.string().min(1).max(80), principal: z.string().min(1).max(200), agentName: z.string().min(1).max(120),
  pane: z.string().min(1).max(200).nullable(),
  requestedAt: z.string().min(1).max(40), expiresAt: z.string().min(1).max(40),
  state: z.enum(['pending', 'completed', 'cancelled', 'expired', 'failed']),
  /** What the control plane holds for each proof of the group, as last reconciled. */
  outcome: z.record(z.string(), z.enum(producerOutcomes)).default({}),
  /** When the session was first seen finished by Herdr without every proof submitted. */
  idleSince: z.string().min(1).max(40).optional(),
  /** How the request reached the session: on its command line, or as a paste for a runtime without that contract (GY-93). */
  delivery: z.enum(['request', 'paste']).optional(),
  /** The first-run consent prompts the launcher answered before the session took its request, with the option it chose (GY-130). */
  consent: z.array(consentAnswerSchema).max(8).optional(),
  /** Acknowledgement of the request, judged by the loop (acknowledgeLaunch): when sustained activity was seen, when it was re-prompted once, and the observation window. */
  acknowledgedAt: z.string().min(1).max(40).optional(),
  repromptedAt: z.string().min(1).max(40).optional(),
  activeSince: z.string().min(1).max(40).optional(),
  screen: z.string().min(1).max(64).optional(),
  resolution: z.string().min(1).max(900).optional(),
  closedAt: z.string().min(1).max(40).optional(),
  closeFailure: z.string().min(1).max(500).optional(),
  /** The session directory under the managed worktree root; removed when the session resolves. */
  checkout: z.string().min(1).max(1200).optional(),
  /** Why the checkout could not be removed at settlement. */
  checkoutFailure: z.string().min(1).max(500).optional(),
  /** `pi`: a headless run (GY-169), with no pane; absent is a Herdr session. */
  runtime: z.enum(['herdr', 'pi']).optional(),
  /** The process that launched a headless run: when it is gone the run went with it (GY-496, `lostRun`). */
  launcherPid: z.number().int().positive().optional(),
  /** A headless run's record: its last events, its result, and what became of each submission. */
  run: runRecordSchema.optional(),
}).strict();
export type ProducerRecord = z.infer<typeof producerRecordSchema>;
const producerLedgerSchema = z.object({ version: z.literal(1), producers: z.array(producerRecordSchema).default([]) }).strict();
export type ProducerLedger = z.infer<typeof producerLedgerSchema>;
const producerLedgerSpec: SessionLedgerSpec = { name: 'producer ledger', path: '.graphyard/producers.json', role: 'producer', idleGraceMs: 5 * 60_000 };

export async function readProducerLedger(root: string): Promise<ProducerLedger> {
  const client = await loopStateClient(root);
  await migrateLoopFile(client, 'producers', resolve(stateDirectory(root), 'producers.json'), value => producerLedgerSchema.parse(value).producers);
  const producers = (await client.read('producers')).map(record => producerRecordSchema.parse(record));
  return ledgerSnapshot({ version: 1, producers }, producers);
}
export const saveProducerLedger = async (root: string, ledger: ProducerLedger) => saveLedger(await loopStateClient(root), 'producers', ledger, retainSessionRecords(ledger.producers));

/** A finished session that submitted nothing for a proof is given this long to finish submitting before it is recorded as failed. */
export const producerIdleGraceMs = producerLedgerSpec.idleGraceMs;

/**
 * A session recorded failed or expired does not end its request: the loop relaunches it for the
 * same request, up to `sessionRetryLimit` sessions in all, each after a wider wait than the last
 * (1, 4 and 16 minutes, never more than 30). Any other recorded state — pending, completed,
 * cancelled — means the request has its session, and nothing is launched for it again.
 *
 * A session that never started (GY-93: it took up neither its request nor the re-prompt) is a
 * launch that failed, not work that failed, and it does not spend that budget: it neither counts
 * toward the limit nor widens the wait, and the request is launched again after the base wait.
 * Such sessions have a bound of their own, `unstartedRetryLimit`, because a request whose
 * sessions keep not starting has a launcher problem that more launches will not fix.
 *
 * A run that was lost (GY-496, `lostRun`) — killed on exit 143 or 137, gone from Herdr, or stopped
 * with the supervisor that launched it — reached no verdict at all, so it neither counts toward
 * the limit nor waits: the request is launched again on the next tick. Only runs that produced
 * failing or unexercised evidence, ended without it on their own, or ran past their timeout count.
 * Every session a request had, however it ended, stays bounded by `requestAttemptLimit`.
 */
/** Every session one request may have in all, however each ended: the dispatch failure limit (dispatch/cursor.ts). */
export const requestAttemptLimit = 12;
export const sessionRetryLimit = 4;
export const sessionRetryBaseMs = 60_000;
const sessionRetryMaxMs = 30 * 60_000;
export const unstartedRetryLimit = 3;
const sessionRetryDelay = (attempts: number) => Math.min(sessionRetryBaseMs * 4 ** Math.max(0, attempts - 1), sessionRetryMaxMs);
const retriedStates = ['failed', 'expired'];
/**
 * GY-496. The prefix of a settled session's resolution when the run ended without a verdict
 * because its process was killed or lost, rather than because it did the work and failed. On
 * 2026-09-25 GY-421's four unit-producer runs were all killed by loop restarts (exit 143), spent
 * every attempt, and the request was stranded with nothing asking for another.
 */
export const lostRunReason = 'lost';
export const lostRun = (record: { state: string; resolution?: string | null }) => retriedStates.includes(record.state) && !!record.resolution?.startsWith(`${lostRunReason}: `);
/** A headless run that exited on a kill signal (143 is SIGTERM, 137 is SIGKILL) rather than on its own. */
const killedRun = (result: RunRecord['result'] | null | undefined) => !!result && !result.ok && result.reason === 'exit' && /\b(?:on SIG(?:TERM|KILL)|with code (?:143|137))\b/.test(result.detail);
/** Whether a process is alive: signal 0 probes it, and a probe refused for permission means it exists. */
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };
/**
 * GY-3428. A session that failed because its runtime could not start judged nothing: the runtime
 * could not be spawned or rejected its own command line, its sandbox would not start, or it
 * exited at once on its provider's quota. Such a failure is the runtime's, not the request's: it
 * neither counts toward `sessionRetryLimit` nor widens the wait, so a runtime broken for everyone
 * cannot spend a request's attempts; `requestAttemptLimit` still bounds every session the request
 * has. Read from the failure the session recorded, never from a session's quoted last words.
 */
const runtimeStartFault = /could not (?:be )?start|never confirmed its runtime started|refused before it started|failed before it started|launch refused|exited (?:at launch|within seconds of its launch)|\bbwrap\b|unknown (?:option|flag|argument)|usage limit|session limit|rate limit|quota/i;
const runtimeStartFailure = (record: { state: string; resolution?: string | null }) =>
  record.state === 'failed' && !neverStarted(record) && !lostRun(record) && runtimeStartFault.test((record.resolution ?? '').split(' Its last words:')[0]!);
export function sessionRetry(records: { requestId?: string; state: string; requestedAt: string; closedAt?: string | null; resolution?: string | null }[], requestId: string, now: number, review = false) {
  const launched = records.filter(record => record.requestId === requestId);
  const last = launched.at(-1);
  // Producers keep counting runtime failures: their requests relaunch on a recovered profile instead (GY-1227).
  const runtimeFault = (record: (typeof launched)[number]) => review && runtimeStartFailure(record);
  const unstarted = launched.filter(neverStarted), lost = launched.filter(lostRun), runtimeFailed = launched.filter(runtimeFault);
  // `started` is the attempts counted against the limit: a lost run reached no verdict to count, nor did a runtime that never started.
  const started = launched.length - unstarted.length - lost.length - runtimeFailed.length;
  const report = { requestId, attempts: launched.length, started, neverStarted: unstarted.length, lost: lost.length, limit: sessionRetryLimit, unstartedLimit: unstartedRetryLimit, last: last ? { state: last.state, resolution: last.resolution ?? null } : null };
  if (!last) return { ...report, launch: true, settled: false, nextAt: null, exhausted: false };
  if (!retriedStates.includes(last.state)) return { ...report, launch: false, settled: true, nextAt: null, exhausted: false };
  if (started >= sessionRetryLimit || unstarted.length >= unstartedRetryLimit || launched.length >= requestAttemptLimit) return { ...report, launch: false, settled: false, nextAt: null, exhausted: true };
  const nextAt = Date.parse(last.closedAt ?? last.requestedAt) + (lostRun(last) ? 0 : neverStarted(last) || runtimeFault(last) ? sessionRetryBaseMs : sessionRetryDelay(started));
  return { ...report, launch: now >= nextAt, settled: false, nextAt: new Date(nextAt).toISOString(), exhausted: false };
}

// The request must still be the one the record holds for the exact current candidate; a session
// launched for anything else would submit evidence the gates cannot bind.
function assertProducerCandidate(work: Work, request: DispatchRequest, observedAt: string) {
  const now = Date.parse(observedAt);
  if (!Number.isFinite(now)) throw new Error('A producer launch requires a valid Mainworks snapshot clock');
  if (request.kind !== 'producer' || !request.group || !request.proofs?.length) throw new Error(`${work.key} request ${request.id} is not a producer request`);
  const live = work.autoDispatch?.producers.find(entry => entry.id === request.id);
  if (!live || live.state !== 'requested') throw new Error(`${work.key} no longer requests a producer for ${request.group} proofs on ${request.sha.slice(0, 12)}`);
  const candidate = work.candidate;
  if (!work.submission || !candidate) throw new Error(`${work.key} has no independently observed pull-request candidate`);
  if (work.reworkRequested) throw new Error(`${work.key} is awaiting rework; the next submitted candidate is requested afresh`);
  if (candidate.sha !== request.sha || candidate.baseSha !== request.baseSha || work.policyRevision !== request.policyRevision) throw new Error(`${work.key} candidate ${candidate.sha.slice(0, 12)} is not the requested head ${request.sha.slice(0, 12)}`);
  if (work.observation?.prState === 'closed') throw new Error(`${work.key} pull request is closed`);
  return { key: work.key, id: work.id, pr: candidate.pr, sha: candidate.sha, baseSha: candidate.baseSha, policyRevision: work.policyRevision, group: request.group, proofs: request.proofs, requestId: request.id, branch: candidate.branch };
}
export type ProducerBinding = ReturnType<typeof assertProducerCandidate>;

/** Profiles whose principal never implemented the item: only their evidence can be trusted. */
export function independentProducerProfiles(work: Work, profiles: ProducerProfile[]) {
  const implementers = new Set(implementerIdentities(work));
  return profiles.filter(profile => !implementers.has(profile.principal));
}

/**
 * Closed-question proofs (GY-109). Before a session is launched for a group, every proof of it
 * that its criterion declares answerable as a closed question is put to the control plane, which
 * asks the configured responder against the bound candidate state and records the answer as
 * evidence. A decided proof needs no session. An answer below the threshold — or no answer at all:
 * no responder configured, a refusal, an unreachable server — leaves the proof on its ordinary
 * path, so the session is launched for exactly the proofs no answer decided.
 */
export type ClosedQuestionJudge = (proof: string) => Promise<{ verdict: 'decided' | 'escalated'; escalation?: { reason: string } | null }>;
async function judgeClosedQuestions(work: Work, binding: Pick<ProducerBinding, 'proofs'>, judge: ClosedQuestionJudge) {
  const decided: string[] = [], escalated: { proof: string; reason: string }[] = [];
  for (const proof of binding.proofs.filter(entry => closedQuestionFor(work, entry))) {
    try {
      const judged = await judge(proof);
      if (judged.verdict === 'decided') decided.push(proof);
      else escalated.push({ proof, reason: judged.escalation?.reason ?? 'the answer was below the threshold' });
    } catch (error) { escalated.push({ proof, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { decided, escalated, remaining: binding.proofs.filter(proof => !decided.includes(proof)) };
}
/** The control plane's judge, called with the producer's own credential: it triggers the judgement and supplies nothing it rests on. */
const httpClosedQuestionJudge = (url: string, token: string, binding: Pick<ProducerBinding, 'key' | 'sha' | 'baseSha' | 'policyRevision'>, fetcher: typeof fetch = fetch): ClosedQuestionJudge => async proof => {
  const response = await fetcher(`${url}/api/work/${encodeURIComponent(binding.key)}/closed-question`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `closed-question:${binding.key}:${binding.sha}:${binding.baseSha}:${binding.policyRevision}:${proof}` },
    body: JSON.stringify({ proof, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision }), signal: AbortSignal.timeout(150_000),
  });
  const body = await response.json().catch(() => ({})) as any;
  if (!response.ok) throw new Error(`closed question for ${proof} refused (${response.status}): ${body?.error ?? 'no reason given'}`);
  return body;
};
/** Thrown instead of launching when every proof of the group was decided by a closed-question answer. */
export class ClosedQuestionsDecided extends Error {
  constructor(readonly work: string, readonly proofs: string[]) { super(`No producer session launched for ${work}: ${proofs.join(', ')} ${proofs.length === 1 ? 'was' : 'were'} decided by a closed-question answer recorded as evidence`); }
}

/**
 * Thrown instead of launching when a session for the item's proof group is already pending
 * (GY-415). The loop's own tick and the control-plane executors both launch producers for one
 * request; whichever claims it second finds the other's session in the ledger. A session pending on
 * the requested head is that request being answered, and the executor settles its row on it
 * (`answeredByPendingSession`) rather than failing it for as long as the session runs — which read
 * as a stalled dispatch. A session pending on another head is still a refusal: it must be
 * reconciled before the group is launched again.
 *
 * Recognised by its brand, never by `instanceof` (GY-1090): the executor process loads this module
 * once for its effects and once more through `executor.ts`, each `tsImport` its own module
 * instance, so the class the launch threw was never the class the handler tested for. Every proof
 * dispatch an executor claimed while the loop's session ran failed for that reason until the row
 * stalled — the same refusal this class exists to settle.
 */
export class ProducerSessionPending extends Error {
  readonly producerSessionPending = true;
  constructor(readonly work: string, readonly group: string, readonly pending: Pick<ProducerRecord, 'id' | 'sha' | 'requestId' | 'agentName'>) {
    super(`A producer session for ${work} ${group} proofs is already pending on ${pending.sha.slice(0, 7)}; reconcile it with master status before launching another`);
  }
}
const producerSessionPending = (error: unknown): error is ProducerSessionPending => (error as { producerSessionPending?: boolean } | null)?.producerSessionPending === true;
/** The pending session a launch was refused for, when it is already producing the requested head. */
export const answeredByPendingSession = (error: unknown, request: Pick<DispatchRequest, 'sha'>) =>
  producerSessionPending(error) && error.pending.sha === request.sha ? error.pending : null;

/**
 * `checkout` is the session directory a launch allocated under the managed worktree root; a
 * session record carries its own, so the request rebuilt from a record (the GY-93 re-prompt) names
 * the directory the session was launched into. Without either the prompt names the directory a
 * launch from this checkout would allocate, so what is previewed is always a path under the
 * configured root.
 */
export function producerPrompt(config: Pick<MasterConfig, 'repository' | 'cliPath'> & { run?: MasterConfig['run'] }, binding: Pick<ProducerBinding, 'key' | 'pr' | 'sha' | 'baseSha' | 'policyRevision' | 'proofs'> & { group: string; requestId?: string; checkout?: string }, profile: Pick<ProducerProfile, 'principal'>,
  checkout: SessionCheckout = binding.checkout ? { directory: binding.checkout, worktree: resolve(binding.checkout, 'checkout') } : sessionCheckout(worktreeRoot(process.cwd(), config), 'proof', binding.key, binding.sha, binding.requestId ?? '0'.repeat(8)),
  memory?: ProjectMemory | null) {
  return producerRequest(config, binding, profile.principal, [], checkout, memory, cliEvidenceSubmit(config.cliPath, binding.key, checkout.directory, binding.proofs[0]));
}

/** A headless (`pi`) producer's request: the same request, submitting through its graphyard_submit_evidence tool. */
export function piProducerPrompt(config: { repository: string; cliPath?: string }, binding: Pick<ProducerBinding, 'key' | 'pr' | 'sha' | 'baseSha' | 'policyRevision' | 'proofs'> & { group: string },
  criteria: { id: string; text: string; proofs: string[] }[], checkout: { directory: string; worktree: string }, memory?: ProjectMemory | null, principal?: string) {
  return producerRequest(config, binding, principal, criteria, checkout, memory, toolEvidenceSubmit(binding));
}

/** How a CLI producer session submits each proof: an evidence file passed to `mainworks evidence`. */
export const cliEvidenceSubmit = (cliPath: string, key: string, directory: string, proof: string) =>
  `Write each proof's evidence JSON at ${resolve(directory, `${proof.replace(/[^a-zA-Z0-9]+/g, '-')}.evidence.json`)} (node ${cliPath} guide proof names the fields) and submit it with node ${cliPath} evidence ${key} FILE. `;
/** How a headless producer submits each proof: its graphyard_submit_evidence tool, which Mainworks submits as the producer principal. */
export const toolEvidenceSubmit = (binding: Pick<ProducerBinding, 'sha' | 'baseSha' | 'policyRevision'>) =>
  `Submit each proof with the graphyard_submit_evidence tool: proof, sha "${binding.sha}", baseSha "${binding.baseSha}", policyRevision ${binding.policyRevision}, result, executed, skipped, and exercise {criterion, behaviour, result, executed} from the stripped run. `;

/**
 * The one producer request every runtime receives (GY-3492): only `submit`, how the session hands
 * Mainworks its evidence, differs between a CLI session and a headless one.
 */
export function producerRequest(config: { repository: string; cliPath?: string }, binding: Pick<ProducerBinding, 'key' | 'pr' | 'sha' | 'baseSha' | 'policyRevision' | 'proofs'>,
  principal: string | undefined, criteria: { id: string; text: string; proofs: string[] }[], checkout: { directory: string; worktree: string }, memory: ProjectMemory | null | undefined, submit: string) {
  const cli = config.cliPath ?? 'graphyard', { key, sha } = binding, worktree = checkout.worktree, stripped = resolve(checkout.directory, 'exercise');
  const attached = criteria.filter(criterion => criterion.proofs.some(proof => binding.proofs.includes(proof)));
  return `You are an independent Mainworks proof producer for ${config.repository}${principal ? `, principal ${principal}` : ''}. Produce trusted evidence for work item ${key} (pull request #${binding.pr}) at head ${sha} on base ${binding.baseSha}, policy revision ${binding.policyRevision}: ${binding.proofs.join(', ')}. `
    + (projectMemoryDigest(memory, 'producer', { baseSha: binding.baseSha }) || '')
    + (attached.length ? `The criteria these proofs establish: ${attached.map(criterion => `${criterion.id} (${criterion.proofs.filter(proof => binding.proofs.includes(proof)).join(', ')}): ${criterion.text}`).join(' ')} ` : '')
    + `Your Mainworks credential is the file named by GRAPHYARD_TOKEN_FILE, for node ${cli} only; never print, copy, cat, or echo it or any other credential, or read .graphyard/connection.json, .graphyard/credentials.json, .env or ~/.config. `
    + liveInstallGuidance(binding.proofs, checkout.directory, key, sha)
    + `Work only in a detached worktree at the allocated path, never under a temporary directory: git fetch --no-write-fetch-head origin ${sha} && git worktree add --detach ${worktree} ${sha}. `
    + `Build there and run each proof's tests and the criteria from node ${cli} status ${key}, with GRAPHYARD_* and HERDR_* unset and a free GRAPHYARD_TEST_PORT; node ${cli} guide proof names the runner, the title rule and the manual: judging. `
    + 'Never change the candidate, claim work, review, or weaken, skip or narrow a test. '
    + `A proof that passes against an unchanged tree proves nothing: if it passes, run it again with the behaviour removed — in git worktree add --detach ${stripped} ${sha}, revert or stub exactly the lines that implement its criterion. `
    + submit + 'Submit a failing or incomplete run as result fail, never omit it. '
    + `Write only inside ${checkout.directory}. Once every proof is submitted, remove both worktrees (git worktree remove --force ${worktree} ${stripped}) and stop. `
    + destructivePromptGuidance
    + autonomousSession('submit pass or fail evidence for every proof of the group', `submit that proof as result fail with executed as the cases that ran, putting the blocked command and its error in environment`);
}

export async function launchProducer(root: string, work: Work, request: DispatchRequest, profile: ProducerProfile, agents: { name?: string }[], observedAt: string, dependencies: {
  run?: ChildRun;
  coordinatorRoot?: string;
  now?: () => Date;
  /** How the profile's agent accounts are checked before the launch, and how its prompt is confirmed. */
  probe?: FleetProbe;
  prompt?: PromptDelivery;
  /** The start bound: how long the pane is read for the runtime before the launch is refused (master.ts awaitRuntimeStart). */
  start?: StartBounds;
  /** How the managed worktree root's volume is read; the kernel's own answer by default. */
  filesystem?: FilesystemProbe;
  /** How closed-question proofs are judged before the launch (GY-109); the control plane's route by default. */
  judge?: ClosedQuestionJudge;
  /** How the runtime's sandbox probe runs before the session starts (GY-1507); on the host by default. */
  sandbox?: SessionSandboxProbe;
  /** The headless runner a `pi` producer runs on (GY-169); the configured Pi runner by default. */
  runner?: Runner;
  fetcher?: typeof fetch;
} = {}) {
  dependencies = { ...dependencies, coordinatorRoot: sessionCoordinatorRoot(root, dependencies) };
  const now = dependencies.now ?? (() => new Date());
  const config = await loadMasterConfig(root);
  let binding = assertProducerCandidate(work, request, observedAt);
  if (!config.producers.some(item => item.name === profile.name)) throw new Error(`Unknown producer profile ${profile.name}`);
  if (!independentProducerProfiles(work, [profile]).length) throw new Error(`Producer principal ${profile.principal} has held an assignment on ${work.key}; its evidence would not be trusted`);
  const ledger = await readProducerLedger(root);
  const pending = ledger.producers.find(record => record.state === 'pending' && record.key === work.key && record.group === binding.group);
  if (pending) throw new ProducerSessionPending(work.key, binding.group, pending);
  // One live session per request: a request whose sessions all failed or expired may be launched
  // again, as its next attempt, until the retry limit. A session that settled any other way while
  // the request still stands answered nothing, and the dispatcher attempts it again (GY-193), up to
  // `requestAttemptLimit` sessions for the request in all. A lost run is not a failed one (GY-496).
  const prior = ledger.producers.filter(record => record.requestId === request.id);
  if (prior.some(record => record.state === 'pending')) throw new Error(`Request ${request.id} was already launched for ${work.key}; one session per request`);
  const failedRuns = prior.filter(record => retriedStates.includes(record.state) && !lostRun(record)).length;
  if (retriedStates.includes(prior.at(-1)?.state ?? '') && failedRuns >= sessionRetryLimit) throw new Error(`Request ${request.id} for ${work.key} already had ${failedRuns} sessions fail or expire; no further automatic attempt`);
  if (prior.length >= requestAttemptLimit) throw new Error(`Request ${request.id} for ${work.key} already had ${prior.length} sessions; no further automatic attempt`);
  // The profile's room (GY-107): one session per name, and no more sessions than it declares.
  // A name this session would take that Herdr already shows is the same launch twice.
  const id = randomUUID();
  const agentName = sessionAgentName(profile, { id, requestId: request.id, attempt: prior.length + 1 });
  if (agents.some(agent => agent.name === agentName)) throw new Error(`Producer agent ${agentName} is already visible in Herdr`);

  const credential = await readProducerCredential(root, profile.credentialFile);
  // A closed question answers in seconds what a session takes most of an hour to; the session is
  // launched only for the proofs no confident answer decided.
  if (binding.proofs.some(proof => closedQuestionFor(work, proof))) {
    const judged = await judgeClosedQuestions(work, binding, dependencies.judge ?? httpClosedQuestionJudge(config.url, credential, binding));
    if (!judged.remaining.length) throw new ClosedQuestionsDecided(work.key, judged.decided);
    binding = { ...binding, proofs: judged.remaining };
  }
  // A live-install proof left for a session on a host whose .env was never provisioned is a
  // host-configuration fault, refused before any account or session is taken; one a closed question
  // decided needs no session and so no credential (GY-1071). The dispatcher records
  // the refusal against the request and retries it on its widening backoff, up to its attempt limit
  // (dispatch/tick.ts), so it surfaces once per attempt and launches once .env is provisioned.
  const producerEnv = needsProducerEnv(binding.proofs) ? await readProducerEnvironment(root) : {};
  const missingEnv = missingProducerEnv(binding.proofs, producerEnv);
  if (missingEnv.length) throw new Error(`${PRODUCT_NAME} refuses to launch the ${binding.key} ${binding.group} proofs (${binding.proofs.join(', ')}): ${missingEnv.join(' and ')} ${missingEnv.length > 1 ? 'are' : 'is'} not set in ${resolve(root, '.env')} on this coordinator; add ${missingEnv.length > 1 ? 'them' : 'it'} there and the request is launched again`);
  // The group is part of the request: a producer session answers one proof group of one item, so a
  // relaunch for that group replaces its own predecessor instead of being refused by it.
  // GY-1705: re-hold a producer account this item's last two sessions each spent, before registry /
  // selectAccount — auto-dispatch and manual launches call this path directly, not only failover.
  await holdRepeatedLimitAccount(config, work, now().getTime(), { registry: dependencies.probe?.registry }, 'producer').catch((error: unknown) => {
    throw new Error(`${work.key}'s last producer sessions each ended on one account's limit notice, and the hold that keeps the next launch off it could not be placed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500), { cause: error });
  });
  // GY-170: when the registry defines the producer role its choice decides the runtime: a unit-group
  // session on a `pi` account runs headless on that account, and any other group on one is refused
  // below; `run.runtimes` covers only a producer role the registry does not define.
  const registry = await selectRegistryAccount(config, 'producer', profile, { ...dependencies.probe, work: work.key, group: binding.group });
  if (registry ? registry.account.kind === 'pi' && binding.group === 'unit' : narrowRoleRuntime(config.run, 'producer', binding.group) === 'pi')
    return launchHeadlessProducer(root, config, work, binding, request, profile, { id, agentName, credential, attempt: prior.length + 1 }, { ...dependencies, now, registry, producerEnv });
  // Pi runs a producer headless for the unit group only; a Pi account chosen for any other group is
  // refused, its session given back, rather than started as a Herdr terminal session no launch path
  // supervises for Pi (GY-397).
  if (registry?.account.kind === 'pi') {
    const reason = `${PRODUCT_NAME} refuses to launch account ${registry.account.name} for ${work.key} ${binding.group} proofs: runtime ${registry.account.fleet.runtime} runs producer sessions headless for the unit group only. Name an account of a terminal runtime ahead of it in the producer role (master registry role set producer ACCOUNT[,ACCOUNT…] --reason R).`;
    await registry.release(reason.slice(0, 400));
    throw new LaunchRefusedError('pi', reason);
  }
  const selected = registry ?? await selectAccount(config, 'producer', profile, { ...dependencies.probe, work: work.key, group: binding.group });
  // Everything past the choice can fail; the session it chose is given back at once when it does.
  return onSelectedSession(selected, `producer launch for ${work.key} ${binding.group} proofs failed`, async () => {
    // A producer builds in a detached worktree that commits into the repository's Git directory. Its
    // session directory is allocated under the managed worktree root — durable storage with room
    // left, outside every worktree — and is the only place beside the Git directory it may write.
    const checkout = await allocateManagedCheckout(root, config, 'proof', binding.key, binding.sha, id, dependencies.filesystem);
    await anchorSessionCheckout(root, checkout.directory);
    const writable = await sessionWritable(root, config, checkout.directory);
    const launch = accountLaunch(profile, selected.account, { writable });
    // The producer loads its own role rules, never the master's. The harness follows the account's
    // runtime, so a cross-runtime failover keeps its role rules.
    let pane: string | undefined, tabId: string | undefined, delivery: RequestDelivery | undefined, consent: z.infer<typeof consentAnswerSchema>[] = [];
    try {
      const harness = await prepareSessionHarness(root, config, { role: 'producer', kind: launch.kind, profile: profile.name, credentialFiles: [profile.credentialFile] });
      // The install's credential locations are hidden from this session (GY-1856); the producer's
      // own credential file — often under the operator config home — and its runtime login stay.
      const credentialMask = credentialMaskFor(config, { credentialFile: profile.credentialFile, runtimeHomes: runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind) });
      await verifySessionSandbox('producer', { ...launch, args: [...launch.args, ...harness.args] }, checkout.directory, writable, dependencies.sandbox, false, credentialMask, dependencies.coordinatorRoot);
      // The producer secrets never reach Herdr's argv: they are exported from a 0600 file as the runtime starts.
      const environment = { ...withVerificationPath(harness.environment, launch.environment), GRAPHYARD_URL: config.url, GRAPHYARD_TOKEN_FILE: profile.credentialFile, GRAPHYARD_HOST_ID: config.hostId, GRAPHYARD_PRODUCER: `${binding.key}@${binding.sha}`,
        GRAPHYARD_PRODUCER_BINDING: `${binding.key}@${binding.sha}@${binding.baseSha}@${binding.policyRevision}` };
      const prefix = await producerSecretsPrefix(checkout.directory, producerEnv);

      const memory = await readProjectMemory(root).catch(() => null);
      // The request is the session's own first message, on the runtime's command line (GY-93), read
      // from the request file in the session's checkout so the typed line stays short (GY-121).
      ({ delivery, consent } = await launchSession({ name: agentName, kind: launch.kind!, args: [...launch.args, ...harness.args], text: producerPrompt(config, binding, profile, checkout, memory), workspace: config.herdrWorkspace, label: `${binding.key} ${binding.group} proofs · ${agentName}`, run: dependencies.run, onPane: (nextPane, nextTab) => { pane = nextPane; tabId = nextTab; }, start: { ...dependencies.prompt, ...dependencies.start, timeoutMs: dependencies.start?.timeoutMs ?? launchStartMs(config), directory: checkout.directory, cwd: checkout.directory, environment, prefix, role: harness.role, contract: launch.contract, coordinatorRoot: dependencies.coordinatorRoot, credentialMask } }));
    } catch (error) {
      const failedStep = containedStepOf(error);
      if (failedStep) await postContainedStepFailure(config, work, { ...failedStep, step: 'proof', sha: binding.sha }, dependencies.fetcher).catch(() => {});
      // A launch that never became a session leaves no checkout behind.
      await removeSessionCheckout(root, dirname(checkout.directory), checkout.directory).catch(() => {});
      const malformedTab = (error as any)?.herdrTab as string | undefined;
      // Closed through the loop's own close path, and recorded in the failure (GY-413).
      let closed: string | null = null;
      if (pane || tabId || malformedTab) try { closed = await closeFailedLaunch(pane, tabId ?? malformedTab, dependencies.run); }
        catch { throw new Error(`${error instanceof Error ? error.message : 'Producer launch failed'}; Herdr could not confirm cleanup of the created tab`); }
      // A launch that failed for want of room says so, with the path and the reclaim command.
      const failure = writeFailure(error, `Launching the ${binding.key} producer session (${String((error as Error)?.message ?? error).split('\n')[0]})`, checkout.directory);
      // A disk-exhaustion report keeps its advice last; the close rides on it as `paneClosed` (GY-413).
      if (closed) { if (failure === error) withLaunchClose(failure, closed); else Object.assign(failure, { paneClosed: closed }); }
      throw failure;
    }
    const requestedAt = now();
    const record: ProducerRecord = producerRecordSchema.parse({ id, requestId: request.id, attempt: prior.length + 1, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision,
      group: binding.group, proofs: binding.proofs, profile: profile.name, principal: profile.principal, agentName, pane: pane ?? null,
      requestedAt: requestedAt.toISOString(), expiresAt: new Date(requestedAt.getTime() + config.run.producerTimeoutMinutes * 60_000).toISOString(), state: 'pending', outcome: Object.fromEntries(binding.proofs.map(proof => [proof, 'missing'])), delivery, ...(consent.length ? { consent } : {}), checkout: checkout.directory,
      ...(registrySessionOf(selected) ? { session: registrySessionOf(selected) } : {}) });
    // A record that cannot be written leaves no session behind.
    try { await saveProducerLedger(root, { ...ledger, producers: [...ledger.producers, record] }); }
    catch (error) {
      // A pane Herdr could not confirm closed keeps its checkout and is named in the refusal, so it is not lost with the record.
      if (!await unrecordedPaneStopped(error, pane, tabId, agentName, () => stopCreatedHerdrTab(pane, tabId, dependencies.run))) throw error;
      await removeSessionCheckout(root, dirname(checkout.directory), checkout.directory).catch(() => {}); throw error;
    }
    return { producer: record.id, requestId: request.id, attempt: record.attempt, work: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, group: binding.group, proofs: binding.proofs,
      profile: profile.name, principal: profile.principal, agentName, pane: record.pane, checkout: checkout.directory, expiresAt: record.expiresAt, approvals: launch.plan.approvals, delivery,
      account: selected.account ? { environment: selected.account.name, kind: selected.account.kind, quota: selected.health?.quota ?? null, skipped: selected.skipped } : null,
      recorded: 'the launch is recorded; master status reconciles the evidence and closes the session' };
  });
}

/**
 * The unit proof producer on the headless runner (GY-169). The same request, binding, profile and
 * principal as a Herdr session, and the same ledger record, but no pane: the run is registered
 * under the session name, each proof comes back as a validated graphyard_submit_evidence call, and
 * the loop submits it as the producer principal on the route `mainworks evidence` uses, so the
 * server trusts it by the producer's grants and the exercise rule exactly as it does today. When
 * the run ends its record is kept on the session record, and reconciliation settles it as usual.
 */
async function launchHeadlessProducer(root: string, config: MasterConfig, work: Work, binding: ProducerBinding, request: DispatchRequest, profile: ProducerProfile,
  session: { id: string; agentName: string; credential: string; attempt: number }, dependencies: { now: () => Date; coordinatorRoot?: string; runner?: Runner; fetcher?: typeof fetch; filesystem?: FilesystemProbe; registry?: Awaited<ReturnType<typeof selectFleetSession>>; producerEnv: Record<string, string> }) {
  const pi = piRuntimeSchema.parse(config.run.pi ?? {}), registry = dependencies.registry ?? null;
  // The runner and the name evidence is attributed to come from the registry's choice when it made one.
  // A launch the registry's contract refuses (a tools allowlist with no tools flag) gives its session back.
  let runner: Runner;
  // The install's credential locations are hidden from this run too (GY-1856); the run's own
  // credential file — the one its environment names — and a registry account's login home stay.
  const credentialMask = credentialMaskFor(config, { credentialFile: profile.credentialFile, runtimeHomes: registry?.account.home ? [registry.account.home] : [] });
  try { runner = dependencies.runner ?? (registry ? registryRunner(registry.account, [], credentialMask, dependencies.coordinatorRoot) : narrowRunner(pi, credentialMask, dependencies.coordinatorRoot)); }
  catch (error) { await registry?.release(`producer run for ${binding.key} was refused before it started: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400)); throw error; }
  const via = registry ? `${registry.account.fleet.runtime} ${registry.account.fleet.modelId ?? registry.account.fleet.model} on ${registry.account.name}` : `pi ${pi.model} via ${pi.command}`;
  let checkout: Awaited<ReturnType<typeof allocateManagedCheckout>>;
  try { checkout = await allocateManagedCheckout(root, config, 'proof', binding.key, binding.sha, session.id, dependencies.filesystem); await anchorSessionCheckout(root, checkout.directory); }
  catch (error) { await registry?.release(`producer run for ${binding.key} failed before it started: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400)); throw error; }
  const requestedAt = dependencies.now();
  const timeoutMs = config.run.producerTimeoutMinutes * 60_000;
  const record: ProducerRecord = producerRecordSchema.parse({ id: session.id, requestId: request.id, attempt: session.attempt, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision,
    group: binding.group, proofs: binding.proofs, profile: profile.name, principal: profile.principal, agentName: session.agentName, pane: null,
    // A run holds its request on its command line from its first instant: there is nothing to re-prompt.
    requestedAt: requestedAt.toISOString(), expiresAt: new Date(requestedAt.getTime() + timeoutMs).toISOString(), state: 'pending', outcome: Object.fromEntries(binding.proofs.map(proof => [proof, 'missing'])),
    delivery: 'request', acknowledgedAt: requestedAt.toISOString(), checkout: checkout.directory, runtime: 'pi', launcherPid: process.pid, ...(registry ? { session: registry.account.fleet.session } : {}) });
  const ledger = await readProducerLedger(root);
  try { await saveProducerLedger(root, { ...ledger, producers: [...ledger.producers, record] }); }
  catch (error) { await removeSessionCheckout(root, dirname(checkout.directory), checkout.directory).catch(() => {}); await registry?.release('the producer record could not be written'); throw error; }
  const memory = await readProjectMemory(root).catch(() => null);
  // The headless run's child receives them in its own environment, never on a command line.
  const environment = { ...sessionVerificationEnvironment(config), GRAPHYARD_URL: config.url, GRAPHYARD_TOKEN_FILE: profile.credentialFile, GRAPHYARD_HOST_ID: config.hostId, GRAPHYARD_PRODUCER: `${binding.key}@${binding.sha}`, ...dependencies.producerEnv };
  let started: ReturnType<typeof startNarrowRun>;
  try {
    started = startNarrowRun({ runner, name: session.agentName, role: 'producer', work: binding.key, subject: session.id, root,
      // What an adoption after a restart needs to judge and submit the run's evidence (producerRunAdopter); the credential is read from its file then.
      context: { url: config.url, credentialFile: profile.credentialFile, workId: binding.id, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, proofs: binding.proofs, via, timeoutMs, checkout: checkout.directory, account: registry?.account.name ?? null },
      prompt: piProducerPrompt(config, binding, work.criteria, checkout, memory, profile.principal),
      options: producerRunOptions(checkout.directory, binding, environment, timeoutMs),
      apply: async result => { const applied = []; for (const payload of result.payloads) applied.push(await submitEvidence(config.url, session.credential, { id: binding.id }, payload, via, dependencies.fetcher)); return applied; } });
  } catch (error) {
    const failedStep = containedStepOf(error);
    if (failedStep) await postContainedStepFailure(config, work, { ...failedStep, step: 'proof', sha: binding.sha }, dependencies.fetcher).catch(() => {});
    await updateProducerRecord(root, session.id, entry => ({ ...entry, state: 'failed', resolution: `the headless run could not start: ${error instanceof Error ? error.message : String(error)}`.slice(0, 900), closedAt: new Date().toISOString() }));
    await removeSessionCheckout(root, dirname(checkout.directory), checkout.directory).catch(() => {});
    await registry?.release(`producer run for ${binding.key} failed to start`);
    throw error;
  }
  // A registry session is the run: its slot is given back the moment the run ends.
  const settled = started.settled.then(async run => {
    if (run.result && !run.result.ok && run.result.reason !== 'cancelled' && started.run.containedStep) {
      await postContainedStepFailure(config, work, { ...started.run.containedStep, step: 'proof', sha: binding.sha, error: run.result.detail }, dependencies.fetcher).catch(() => {});
    } else if (run.result?.ok && work.containedFailures?.some(entry => entry.step === 'proof')) {
      await clearContainedStepFailure(config, work, 'proof', dependencies.fetcher).catch(() => {});
    }
    await registry?.release(`the headless producer run for ${binding.key} ended`, runOutcome(run));
    return run;
  }, async error => {
    const failedStep = containedStepOf(error) ?? (started.run.containedStep ? { ...started.run.containedStep, step: 'proof' as const, error: error instanceof Error ? error.message : String(error) } : null);
    if (failedStep) await postContainedStepFailure(config, work, { ...failedStep, step: 'proof', sha: binding.sha }, dependencies.fetcher).catch(() => {});
    await registry?.release(`the headless producer run for ${binding.key} ended`, 'no-result');
    throw error;
  }).then(run => updateProducerRecord(root, session.id, entry => ({ ...entry, run })).then(() => run));
  settled.catch(() => { /* reconciliation settles the record on its expiry */ });
  return { producer: record.id, requestId: request.id, attempt: record.attempt, work: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, group: binding.group, proofs: binding.proofs,
    profile: profile.name, principal: profile.principal, agentName: session.agentName, pane: null, checkout: checkout.directory, expiresAt: record.expiresAt, runtime: 'pi' as const, delivery: 'request' as const,
    account: registry ? { environment: registry.account.name, kind: registry.account.kind, quota: registry.health?.quota ?? null, skipped: registry.skipped } : null, approvals: null,
    run: started.record, settled, recorded: 'the headless run is recorded; its evidence is submitted as it arrives and master status reconciles it' };
}
const producerRunContextSchema = z.object({ url: z.string(), credentialFile: z.string(), workId: z.string(), sha: sha40, baseSha: sha40, policyRevision: z.number().int().nonnegative(),
  proofs: z.array(z.string()).min(1), via: z.string(), timeoutMs: z.number().int().positive(), checkout: z.string() }).passthrough();
/**
 * How a restarted loop takes back a headless producer run (GY-453, registry.ts adoptRuns): the
 * same validation of each submission against the run's binding, each proof submitted as the
 * producer principal (its credential read from its file now), and the run's record kept on its
 * ledger entry. A run whose ledger entry already settled is stopped instead: nothing wants it.
 */
export function producerRunAdopter(root: string, fetcher?: typeof fetch): RunAdopter {
  return async owner => {
    const context = producerRunContextSchema.parse(owner.context);
    const record = (await readProducerLedger(root)).producers.find(entry => entry.id === owner.subject);
    const options = producerRunOptions(context.checkout, { sha: context.sha, baseSha: context.baseSha, policyRevision: context.policyRevision, proofs: context.proofs }, {}, context.timeoutMs);
    if (!record || record.state !== 'pending') return { options, apply: async () => [], cancel: `the producer session ${owner.subject} already settled${record ? ` (${record.state})` : ''}` };
    return {
      options,
      apply: async result => {
        if (!result.payloads.length) return [];
        const credential = await readProducerCredential(root, context.credentialFile);
        const applied = [];
        for (const payload of result.payloads) applied.push(await submitEvidence(context.url, credential, { id: context.workId }, payload as EvidencePayload, context.via, fetcher));
        return applied;
      },
      settled: run => updateProducerRecord(root, owner.subject, entry => ({ ...entry, run })),
    };
  };
}
async function updateProducerRecord(root: string, id: string, change: (record: ProducerRecord) => ProducerRecord) {
  const ledger = await readProducerLedger(root);
  await saveProducerLedger(root, { ...ledger, producers: ledger.producers.map(entry => entry.id === id ? change(entry) : entry) });
}

/** What the control plane holds for one proof on the exact head the session was launched for. */
export function proofOutcome(work: Work | undefined, record: Pick<ProducerRecord, 'sha' | 'baseSha' | 'policyRevision'>, proof: string): ProducerOutcome {
  const bound = (work?.evidence ?? []).filter(entry => entry.proof === proof && entry.sha === record.sha && entry.baseSha === record.baseSha && entry.policyRevision === record.policyRevision && !entry.revocation);
  const trusted = bound.filter(entry => entry.trusted).at(-1);
  // GY-895: a manual: proof is judged, never counted from titles, so its trusted pass proves it
  // whatever it executed. One recorded with executed = 0 judged nothing (GY-868): the finding the
  // attestation answers, which the session reports as `unexercised` rather than as a failure.
  if (trusted) {
    if (evidenceProves(proof, trusted)) return 'pass';
    if (trusted.proof.startsWith('manual:') && trusted.executed === 0) return 'unexercised';
    return 'fail';
  }
  if (bound.at(-1)?.unexercised) return 'unexercised';
  return bound.length ? 'untrusted' : 'missing';
}

/**
 * Settle pending producer sessions against the control plane and Herdr: completed once every
 * proof of the group has a trusted outcome (or one failed), cancelled when the control plane
 * withdrew the request, expired past the configured timeout, and failed when the session
 * finished without submitting. A pane is closed on every settlement; if Herdr cannot confirm
 * it, the record stays pending with the reason rather than claiming the session is gone.
 *
 * Every pending session is also judged for acknowledgement (master.ts acknowledgeLaunch): one
 * that shows no activity for `run.acknowledgementSeconds` is re-prompted once with its request,
 * and one that then settles without evidence is recorded as never started, in the session's own
 * words, rather than as work that failed. The grace never settles an unacknowledged session that
 * is still in Herdr before its re-prompt and the interval after it (settlementDue), whatever the
 * interval is set to.
 */
/** `agents` is null when Herdr could not be read: a session is then never judged finished. */
export async function reconcileProducers(root: string, config: MasterConfig, work: Work[], agents: HerdrAgent[] | null, dependencies: {
  run?: ChildRun;
  now?: () => Date;
  /** Re-prompts a quiet session with its request; the default delivers it in Herdr. */
  reprompt?: (record: ProducerRecord, message: string) => void | Promise<void>;
  /** Whether the process that launched a headless run is still alive; the default probes it. */
  alive?: (pid: number) => boolean;
} = {}) {
  const ledger = await readProducerLedger(root);
  const now = (dependencies.now ?? (() => new Date()))();
  const run = dependencies.run ?? defaultChildRun;
  const reprompt = dependencies.reprompt ?? (async (record: ProducerRecord, message: string) => { await deliverPrompt(record.agentName, message, run); });
  const ackMs = acknowledgementMs(config);
  const alive = dependencies.alive ?? processAlive;
  let changed = 0;
  for (const record of ledger.producers) {
    if (record.state !== 'pending') continue;
    const item = work.find(candidate => candidate.key === record.key);
    const outcome = Object.fromEntries(record.proofs.map(proof => [proof, proofOutcome(item, record, proof)])) as Record<string, ProducerOutcome>;
    if (JSON.stringify(outcome) !== JSON.stringify(record.outcome)) { record.outcome = outcome; changed++; }
    const results = Object.values(outcome);
    const request = item?.autoDispatch ? [...item.autoDispatch.producers, ...item.autoDispatch.history].find(entry => entry.id === record.requestId) : undefined;
    const agent = agents?.find(candidate => candidate.name === record.agentName);
    // A headless run (GY-169) has finished once it ended, which its record or this process's
    // registry says; a run neither knows about belongs to another process and is left to its expiry.
    const headless = record.runtime === 'pi', ended = headless ? record.run?.endedAt ? record.run : registeredRun(record.agentName)?.record ?? null : null;
    if (headless && ended && !record.run) { record.run = ended; changed++; }
    const lost = headless && ended?.result?.ok === false && ended.result.reason === 'lost';
    const finished = headless ? !!ended && !liveRun(record.agentName) : agents !== null && (!agent || ['done', 'idle', 'blocked'].includes(agent.agent_status ?? ''));
    const screen = () => readSessionScreen(record.agentName, run);
    // Acknowledgement is judged only from a Herdr that could be read; a submitted proof is the
    // strongest acknowledgement of all. A headless run holds its request from its start.
    if (agents !== null && !headless) {
      const judged = await acknowledgeLaunch(record, agent, { now: now.getTime(), ackMs, result: results.some(result => result !== 'missing'), screen });
      if (judged.changed) changed++;
      if (judged.reprompt) {
        markReprompted(record, now.getTime()); changed++;
        try { await reprompt(record, repromptText(producerPrompt(config, record, record), ackMs)); }
        catch { /* the settlement below records a session the re-prompt could not reach */ }
      }
    }
    let next: { state: ProducerRecord['state']; resolution: string } | null = null;
    if (results.some(result => result === 'fail')) next = { state: 'completed', resolution: `trusted evidence failed for ${record.proofs.filter(proof => outcome[proof] === 'fail').join(', ')}` };
    // A pass recorded as not exercising its criterion is the producer's finding about the proof: the
    // worker fixes it from the reason, which names the proof, the criterion and the behaviour. The
    // session keeps its time for the group's other proofs until none is still missing.
    else if (results.some(result => result === 'unexercised') && !results.includes('missing')) next = { state: 'completed', resolution: `evidence does not exercise its criterion: ${record.proofs.filter(proof => outcome[proof] === 'unexercised')
      .map(proof => item?.evidence.filter(entry => entry.proof === proof && entry.sha === record.sha && entry.unexercised).at(-1)?.unexercised ?? proof).join('; ')}`.slice(0, 900) };
    else if (results.every(result => result === 'pass')) next = { state: 'completed', resolution: `trusted passing evidence recorded for ${record.proofs.join(', ')}` };
    else if (request && request.state === 'cancelled') next = { state: 'cancelled', resolution: request.resolution ?? 'the control plane withdrew the request' };
    else if (item && (!item.candidate || item.candidate.sha !== record.sha || item.candidate.baseSha !== record.baseSha || item.policyRevision !== record.policyRevision)) next = { state: 'cancelled', resolution: `head changed from ${record.sha.slice(0, 12)} to ${item.candidate?.sha.slice(0, 12) ?? 'none'}` };
    // A lost run judged nothing and never will: it is settled at once and retried as if it never started.
    else if (lost) next = { state: 'failed', resolution: `${lostRunReason}: ${ended!.result!.ok === false ? ended!.result!.detail : ''}; retried without spending an attempt`.slice(0, 900) };
    // A headless run whose launcher is gone went with it — a supervisor restart stops the run
    // (GY-496) — and no process is left to record its end: it is lost, not left to its expiry. A run
    // with a directory under the run registry and no record is detached from its launcher (GY-453):
    // adoption watches it, and resolves it as lost itself if its process is gone.
    else if (headless && !ended && !liveRun(record.agentName) && record.launcherPid && record.launcherPid !== process.pid && !alive(record.launcherPid) && !unendedRunOnDisk(root, record.id)) next = { state: 'failed',
      resolution: `${lostRunReason}: the headless run's launcher (pid ${record.launcherPid}) is gone, a supervisor restart, so the run stopped with it before it reached a verdict; it is relaunched and not counted as an attempt` };
    else if (Date.parse(record.expiresAt) <= now.getTime()) next = { state: 'expired', resolution: `no trusted evidence for ${record.proofs.filter(proof => outcome[proof] !== 'pass').join(', ')} within ${config.run.producerTimeoutMinutes} minutes` };
    else if (finished) {
      if (!record.idleSince) { record.idleSince = now.toISOString(); changed++; }
      else if (now.getTime() - Date.parse(record.idleSince) >= producerIdleGraceMs && settlementDue(record, agent, { now: now.getTime(), ackMs })) {
        const missing = record.proofs.filter(proof => outcome[proof] !== 'pass').map(proof => `${proof} (${outcome[proof]})`).join(', ');
        if (headless) {
          const result = ended?.result, refused = ended?.applied.filter(entry => entry.outcome === 'refused').map(entry => `${entry.subject}: ${entry.detail}`) ?? [];
          if (killedRun(result) && !refused.length) next = { state: 'failed', resolution: `${lostRunReason}: the headless run was killed (${result && !result.ok ? result.detail : 'on a signal'}) before it reached a verdict, without trusted evidence for ${missing}; it is relaunched and not counted as an attempt`.slice(0, 900) };
          else next = { state: 'failed', resolution: `the headless run ended (${!result ? 'no result recorded' : result.ok ? `${result.submitted} submission(s)` : `${result.reason}: ${result.detail}`}) without trusted evidence for ${missing}${refused.length ? `; refused: ${refused.join('; ')}` : ''}`.slice(0, 900) };
        } else {
        const failure = agent?.agent_status === 'blocked'
          ? `the session ended waiting on input (Herdr reports it blocked) instead of deciding on its own, without trusted evidence for ${missing}`
          : !agent ? `${lostRunReason}: the session vanished from Herdr before it reached a verdict, without trusted evidence for ${missing}; it is relaunched and not counted as an attempt`
          : `the session finished (${agent.agent_status}) without trusted evidence for ${missing}`;
        next = { state: 'failed', resolution: await settlementReason(record, agent, { now: now.getTime(), ackMs, screen }, failure) };
        }
      }
    } else if (record.idleSince) { delete record.idleSince; changed++; }
    if (!next) continue;
    // A headless run still going when its request settles is stopped, as a pane would be closed.
    if (headless) liveRun(record.agentName)?.run.cancel(next.resolution);
    let closeFailure: string | undefined, paneGone = false;
    // A pane that is already gone is the state the close wanted (GY-137), so it settles the record
    // with the absence named on the resolution; any other close failure keeps it pending and retried.
    // A session Herdr no longer reports is not closed at all, so an expired request settles as expired.
    try { if (record.pane && (agent || agents === null)) await closeHerdrPane(record.pane, run); }
    catch (error) { if (paneAlreadyGone(error)) paneGone = true; else closeFailure = `Herdr could not close pane ${record.pane}: ${error instanceof Error ? error.message : 'unknown reason'}`; }
    record.closeFailure = closeFailure;
    if (!closeFailure) {
      // The session is gone, so its checkout goes with it — whatever the outcome. One that cannot
      // be removed is said so on the record.
      const failure = await settleCheckout(root, record.checkout);
      if (failure) record.checkoutFailure = failure; else delete record.checkoutFailure;
      record.state = next.state; record.resolution = paneGone ? withPaneGone(next.resolution, record.pane!) : next.resolution; record.closedAt = now.toISOString();
    }
    changed++;
  }
  // A request the control plane no longer holds open releases its records to the retention window.
  changed += releaseClosedRequests(ledger.producers, work, now);
  if (changed) await saveProducerLedger(root, ledger);
  return { producers: ledger.producers, changed };
}

/**
 * Take back the managed checkouts nothing owns any more (GY-2876 review): no pending producer or
 * reviewer record and no live run of this process. The grace outlasts a merge trial, whose
 * checkout no record names.
 */
export async function sweepManagedCheckouts(root: string, config: MasterConfig, now = Date.now()) {
  const [producers, reviews] = await Promise.all([readProducerLedger(root), readReviewLedger(root)]);
  const live = [...producers.producers, ...reviews.reviews].filter(record => record.state === 'pending' && record.checkout).map(record => record.checkout!);
  for (const entry of liveRuns()) if (entry.checkout) live.push(entry.checkout);
  return removeUnownedCheckouts(root, worktreeRoot(root, config), live, { now, graceMs: 60 * 60_000 });
}
