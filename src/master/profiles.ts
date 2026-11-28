// Concern: worker, reviewer and producer profiles, the master config schema, and profile session naming.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { environmentKinds, runtimeAdapter, runtimeKinds, type EnvironmentKind } from './runtimes.js';
import { launchEnvironmentValueLimit } from '../model/registry.js';
import { defaultChildRun } from '../child-runner.js';
import { temporaryDirectories, underTestRunner } from '../runtime-environment.js';
import { narrowRoleRuntimeSchema, piRuntimeSchema } from '../runner/payloads.js';
import { maxMergeWriterParallel, mergeWriterSettingsSchema } from './merge-writer-settings.js';
import { trialHotCelsius } from '../merge-writer/trial-load.js';
import { sessionNameField, sessionNameLimit, assertSessionName, sessionNameDigestLength } from '../session-name.js';
export { checkoutGitDirectory, checkoutGitProblem, checkoutWorktreeAdminDirectory } from './checkout-git.js';

const safeEnvironment = z.record(
  z.string().regex(/^[A-Z_][A-Z0-9_]*$/)
    .refine(name => !/^(GRAPHYARD_|MAINWORKS_)/.test(name), 'GRAPHYARD_ variables are owned by the launcher and cannot be set in a worker profile')
    .refine(name => !/(TOKEN|SECRET|PASSWORD|PRIVATE|API_KEY|CREDENTIAL)/.test(name), 'Put secrets in the worker credential file or the agent runtime login, not master profile environment'),
  z.string().min(1).refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'Profile environment values cannot contain control characters'),
).default({}).superRefine((values, context) => {
  // GY-3276: a value past the limit names its variable and length, as the launch contract's refusal does.
  for (const [name, value] of Object.entries(values)) if (value.length > launchEnvironmentValueLimit)
    context.addIssue({ code: 'custom', path: [name], message: `${name} is ${value.length} characters; a profile environment value is limited to ${launchEnvironmentValueLimit}` });
});

/**
 * GY-1960: a schema that keeps the fields it does not know. The files one version writes are read
 * by others: a rollback, or a CLI pinned to the held release, opens a file a newer version wrote,
 * and a writer that dropped fields it did not set lost them for good (GY-1918). `forwardTolerant`
 * rebuilds `schema` so every object in it keeps unknown keys — zod 4 encodes `.strict()` as a
 * `never` catchall and `.passthrough()` as an `unknown` one, so each object node is cloned with the
 * `unknown` catchall — while every declared field still validates and defaults, and the wrappers
 * around them (optionals, defaults, refinements, transforms, records, unions, lazies) are carried
 * across. An unknown key then round-trips read and write unchanged, and a file a newer version
 * wrote parses here instead of failing it. The rebuilt schema keeps its own type — a ZodObject
 * stays one, shape included — so readers of the schema see exactly what they saw. A key a version
 * declared and later retired is not unknown: schemas keep dropping those on purpose (master
 * config's mergeQueue, GY-1264).
 */
export function forwardTolerant<T extends z.ZodTypeAny>(schema: T): T {
  return tolerateSchema(schema, new Map()) as T;
}

function tolerateSchema(schema: unknown, seen: Map<unknown, unknown>): any {
  if (!schema || typeof schema !== 'object' || !(schema as any)._zod?.def) return schema;
  if (seen.has(schema)) return seen.get(schema);
  const def = (schema as any)._zod.def;
  let rebuilt: unknown;
  switch (def.type) {
    case 'object': {
      const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
      rebuilt = (schema as any).clone({ ...def, shape: Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, tolerateSchema(value, seen)])), catchall: z.unknown() });
      break;
    }
    case 'optional': case 'nullable': case 'default': case 'prefault': case 'readonly': case 'catch':
      rebuilt = (schema as any).clone({ ...def, innerType: tolerateSchema(def.innerType, seen) }); break;
    case 'array': rebuilt = (schema as any).clone({ ...def, element: tolerateSchema(def.element, seen) }); break;
    case 'record': rebuilt = (schema as any).clone({ ...def, valueType: tolerateSchema(def.valueType, seen) }); break;
    case 'tuple': rebuilt = (schema as any).clone({ ...def, items: def.items.map((item: unknown) => tolerateSchema(item, seen)), ...(def.rest ? { rest: tolerateSchema(def.rest, seen) } : {}) }); break;
    case 'union': rebuilt = (schema as any).clone({ ...def, options: def.options.map((option: unknown) => tolerateSchema(option, seen)) }); break;
    case 'intersection': rebuilt = (schema as any).clone({ ...def, left: tolerateSchema(def.left, seen), right: tolerateSchema(def.right, seen) }); break;
    case 'pipe': rebuilt = (schema as any).clone({ ...def, in: tolerateSchema(def.in, seen) }); break;
    case 'lazy':
      // Registered before its getter can run, so a recursive schema reaches itself through the map.
      // zod memoizes the getter's result on the def itself (`_cachedInner`), and resolving any lazy
      // property while rebuilding earlier nodes can fill that memo on the original before this clone
      // is made; the spread would then carry the stale original inner into the clone, whose parse
      // would refuse keys the schema retired (GY-2160). Clear it so the clone resolves afresh
      // through the tolerant getter.
      rebuilt = (schema as any).clone({ ...def, getter: () => tolerateSchema(def.getter(), seen), _cachedInner: undefined });
      seen.set(schema, rebuilt);
      return rebuilt;
    default: return schema; // leaves (strings, numbers, literals) have nothing to keep
  }
  seen.set(schema, rebuilt);
  return rebuilt;
}

export const agentKindSchema = z.enum(runtimeKinds);
const profileName = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
// 'auto' installs the runtime's own non-interactive startup contract. 'prompt' would keep the
// runtime's approval prompts for a human in the session tab, so a profile that sets it is still
// read but refused at launch (GY-184, assertNoApprovalOptOut).
const approvalMode = z.enum(['auto', 'prompt']).default('auto');

// An agent environment is one isolated config and login home for one agent CLI account, such as
// ~/.coding_agents/claude-b. The Mainworks principal a profile claims under is independent of the
// provider account its session runs on: a profile names the accounts it may use, in failover order,
// and every launch runs on the first of them that is logged in and has provider quota left.
// The environment kinds are the runtimes whose adapter names a login home (master/runtimes.ts).
export { environmentKinds, type EnvironmentKind };
export const environmentVariable = Object.fromEntries(environmentKinds.map(kind => [kind, runtimeAdapter(kind)!.home!.variable])) as Record<EnvironmentKind, string>;
/**
 * The runtime login homes a launch's environment names (GY-1856): the session's own login, set on
 * its kind's home variable, plus the registry contract's own — the credential mask keeps these
 * readable while it hides every other credential location. Only the session's own kind names a
 * login home here (GY-3303): another runtime's variable in the environment is not this session's
 * login — a Muse launch sets `XDG_DATA_HOME`, which is also OpenCode's login-home variable — so its
 * base directory stays no more writable than the runtime's own state roots under it.
 */
export const runtimeLoginHomes = (environment: Record<string, string> | undefined, homeVariable: string | null | undefined, kind: string | null | undefined): string[] => {
  const own = kind ? runtimeAdapter(kind)?.home?.variable : undefined;
  return [...new Set([...(own ? [own] : []), ...(homeVariable ? [homeVariable] : [])])].flatMap(variable => environment?.[variable] ? [environment[variable]] : []);
};
export const agentEnvironmentSchema = z.object({
  name: profileName,
  kind: z.enum(environmentKinds),
  home: z.string().min(1).max(500).refine(isAbsolute, 'An agent environment home must be an absolute path'),
}).strict();
export type AgentEnvironment = z.infer<typeof agentEnvironmentSchema>;
const accountList = z.array(profileName).min(1).max(20).optional();
// How many sessions a reviewer or producer profile runs at once (GY-107): the fleet's review and
// proof capacity is declared here, per role, never implied by the one agent name a profile has.
// Absent means one, which keeps the profile's fixed session name; see profileConcurrency.
const sessionConcurrency = z.number().int().min(1).max(20).optional();

/** The most worker profiles a master.json holds (GY-3292): the loop grows the pool no further. */
export const MAX_WORKER_PROFILES = 100;
export const workerProfileSchema = z.object({
  name: profileName,
  principal: z.string().trim().min(1).max(200),
  agentName: sessionNameField,
  mode: z.enum(['existing', 'launch']),
  kind: agentKindSchema.optional(),
  credentialFile: z.string().optional(),
  agentArgs: z.array(z.string().max(1000)).max(30).default([]),
  approvals: approvalMode,
  environment: safeEnvironment,
  accounts: accountList,
  /** GY-3293: set on every profile the loop minted itself (worker-pool.ts), so a config that will not load is repaired by removing the loop's own entries, never the operator's. */
  minted: z.literal(true).optional(),
}).strict().superRefine((profile, context) => {
  if (profile.mode === 'launch' && !profile.credentialFile) context.addIssue({ code: 'custom', message: 'A launched worker requires credentialFile', path: ['credentialFile'] });
  if (profile.credentialFile && !isAbsolute(profile.credentialFile)) context.addIssue({ code: 'custom', message: 'credentialFile must be absolute', path: ['credentialFile'] });
});
export type WorkerProfile = z.infer<typeof workerProfileSchema>;

/**
 * Why a worker profile may not launch as configured, or null (GY-857). Every worker is launched
 * with writes confined to its assigned worktree — Claude Code through harness rules that deny
 * the coordinator checkout's own files, Codex through its workspace-write sandbox and the Git
 * directories granted beside it, opencode through the repository-tree permission its launch
 * derives from the checkout it serves (GY-2959: the tree is granted so a sibling worktree never
 * prompts, everything outside the repository denied) — so a profile that turns its runtime's
 * confinement off is refused when the launcher installs the worker's harness, naming the setting.
 * It is judged at launch and not at parse (GY-184's precedent): an existing master.json keeps
 * loading and says why the profile cannot start.
 */
export function workerConfinementRefusal(profile: { kind?: string; agentArgs?: readonly string[]; environment?: Record<string, string> }): string | null {
  const args = profile.agentArgs ?? [];
  const bypass = args.find(arg => ['--dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox', '--yolo'].includes(arg));
  if (bypass) return `A worker profile cannot launch with ${bypass}: it turns the runtime's approval and write confinement off, and every worker is launched with writes confined to its assigned worktree. Remove it from the profile; the runtime's own recipe keeps the session unattended without it.`;
  if (profile.kind === 'codex') {
    for (let index = 0; index < args.length; index++) {
      const [flag, inline] = args[index].split(/=(.*)/s);
      if (flag !== '--sandbox' && flag !== '-s') continue;
      const value = inline ?? args[index + 1] ?? '';
      if (value !== 'workspace-write') return `A codex worker profile cannot set ${flag} ${value}: only the workspace-write sandbox confines the session's writes to its assigned worktree and the Git directories granted beside it. Remove the flag or set it to workspace-write.`;
    }
  }
  return null;
}

// A reviewer session reads a candidate and posts one control-plane verdict with a one-time
// token, so it needs no principal credential file.
export const reviewerProfileSchema = z.object({
  name: profileName,
  agentName: sessionNameField,
  kind: agentKindSchema,
  agentArgs: z.array(z.string().max(1000)).max(30).default([]),
  approvals: approvalMode,
  environment: safeEnvironment,
  accounts: accountList,
  concurrency: sessionConcurrency,
}).strict();
export type ReviewerProfile = z.infer<typeof reviewerProfileSchema>;

// A producer session runs one proof group on one exact head and submits evidence under its own
// producer principal. It is launched like a worker — its own credential file, runtime and
// environment — but never claims work: trust follows the principal's proof grants, and the
// control plane refuses its evidence as soon as that principal ever holds an assignment.
export const producerProfileSchema = z.object({
  name: profileName,
  principal: z.string().trim().min(1).max(200),
  agentName: sessionNameField,
  kind: agentKindSchema,
  credentialFile: z.string(),
  agentArgs: z.array(z.string().max(1000)).max(30).default([]),
  approvals: approvalMode,
  environment: safeEnvironment,
  accounts: accountList,
  concurrency: sessionConcurrency,
}).strict().superRefine((profile, context) => {
  if (!isAbsolute(profile.credentialFile)) context.addIssue({ code: 'custom', message: 'credentialFile must be absolute', path: ['credentialFile'] });
});
export type ProducerProfile = z.infer<typeof producerProfileSchema>;

/**
 * Per-role concurrency (GY-107). Reviews and proofs used to serialise across the installation
 * because each role's profile had one fixed Herdr agent name, and a second launch was refused
 * while that name was visible. A profile now runs `concurrency` sessions at once (default 1).
 * A profile that runs one session keeps its fixed name, which every existing ledger, tab label
 * and failover path expects; one that runs more names each session for the request it answers
 * — the profile's name and the first 8 hex of the request id, with the attempt appended after
 * the first, or the session's own id for a launch by hand — so a second review on another item
 * starts while the first runs and the two never share a name. The name is composed inside the
 * runtime's limit (session-name.ts): the tail that tells the sessions apart is kept whole and a
 * profile name too long for it gives way to a digest, so a session is recognised as the
 * profile's by rebuilding its name from that tail rather than by prefix.
 */
export const profileConcurrency = (profile: { concurrency?: number }) => Math.max(1, profile.concurrency ?? 1);
function derivedSessionName(profile: { agentName: string }, tag: string, attempt: number) {
  // As suffixedSessionName composes a name, with the tail kept verbatim: it is hex and digits,
  // and the name starts with the profile's own (already launchable) name, so it needs no slug.
  const tail = `${tag}${attempt > 1 ? `-${attempt}` : ''}`, head = profile.agentName;
  if (head.length + tail.length + 1 <= sessionNameLimit) return assertSessionName(`${head}-${tail}`);
  const digest = createHash('sha256').update([head, tail].join('\u0000')).digest('hex').slice(0, sessionNameDigestLength);
  const shortened = head.slice(0, Math.max(1, sessionNameLimit - tail.length - sessionNameDigestLength - 2)).replace(/-+$/, '');
  return assertSessionName(`${shortened}-${digest}-${tail}`);
}
export function sessionAgentName(profile: { agentName: string; concurrency?: number }, session: { id: string; requestId?: string; attempt?: number }) {
  const tag = (session.requestId ?? session.id).toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 8).padEnd(8, '0');
  return derivedSessionName(profile, tag, session.attempt ?? 1);
}

/** GY-3446: a run setting that holds until `until`, then reverts to its default on its own. */
const temporaryLimit = <T extends z.ZodTypeAny>(value: T) => z.object({ value, until: z.string().datetime({ offset: true }) }).strict();
/** The value of a temporary limit standing at `now`, or undefined once it expired or was never set. */
export const standingLimit = (limit: { value: number; until: string } | undefined, now = Date.now()) => limit && Date.parse(limit.until) > now ? limit.value : undefined;

// Durable-loop settings. The daemon adds no credential of its own: a proof or smoke workflow is
// requested from the provider, which holds the trusted producer secret, and a deployment probe only reads.
export const masterRunSchema = z.object({
  intervalSeconds: z.number().int().min(5).max(900).default(20),
  proofWorkflow: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Name the trusted producer workflow file, such as acceptance.yml').optional(),
  // The deployment provider's whole name for the production environment, read from GitHub
  // deployments. Railway names it `<project> / production`
  // (`mainworks / production`); unset, GRAPHYARD_PRODUCTION_ENVIRONMENT or `production` applies.
  productionEnvironment: z.string().trim().min(1).max(100).optional(),
  smokeWorkflow: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Name the trusted post-deployment smoke workflow file, such as deploy-smoke.yml').optional(),
  // GY-3101: the stalled-yard alert. The operator's webhook — any receiver that takes a POST
  // body, such as an ntfy topic — the loop tells directly when queued work can neither start
  // nor merge, and how long a stop lasts before it alerts. The operator owns both; no CLI
  // path writes them.
  alertUrl: z.string().url().max(500).optional(),
  alertMinutes: z.number().int().min(5).max(1440).optional(),
  // How many session launches — worker dispatches, approvers, failover relaunches — the launcher
  // beside the loop's cycle runs at once (GY-616). The cycle hands launches over and never waits on
  // them; the rest queue. Each launch creates a Herdr pane, so this bounds the host's launch load.
  // Unset: 3 (`defaultLaunchConcurrency`).
  launchConcurrency: z.number().int().min(1).max(20).optional(),
  // GY-3165: how long the loop runs before it hands over to a newly served release, so serves
  // landing inside the window batch into one restart onto the newest. Unset: 15
  // (`defaultHandoverMinutes`); 0 hands over as soon as a release is served.
  handoverMinutes: z.number().int().min(0).max(1440).optional(),
  // Which reviewer profile answers a review request when more than one is configured, and how long a producer session may run.
  reviewerProfile: profileName.optional(),
  producerTimeoutMinutes: z.number().int().min(5).max(1440).default(120),
  // How long a launched reviewer or producer session may show no activity before the loop
  // re-prompts it once, and how long after that re-prompt a still-quiet session is recorded as
  // never started (see acknowledgeLaunch); default 90.
  acknowledgementSeconds: z.number().int().min(30).max(900).optional(),
  // GY-3164: how long a review session that has posted no verdict and changed no output may run
  // before it is ended and its review relaunched once on another reviewer profile; unset, 10.
  reviewSilenceMinutes: z.number().int().min(1).max(240).optional(),
  // The loop-launched master session (GY-898): how long one master session may run before the
  // loop rotates it (default 240 minutes; the 12h coordination maximum stays as the surfaced-only
  // safety bound, and a rotation defers while a guarded merge is in flight), and how long the
  // heartbeat fallback waits before it wakes a master that has had no material event (default 30).
  masterSessionMinutes: z.number().int().min(30).max(720).optional(),
  masterHeartbeatMinutes: z.number().int().min(5).max(240).optional(),
  // How long a launched runtime has to come up in its pane before the launch fails and closes it
  // (GY-413); default 60. A loaded host echoes the launch command slowly, which is a slow start.
  launchStartSeconds: z.number().int().min(10).max(600).optional(),
  // GY-2943: how long a worker session may show no recorded activity before the loop re-prompts it
  // once with its own work, and how long after that re-prompt a still-idle session is ended as
  // stalled — the attempt released and the item dispatched again. Unset: 10 minutes.
  inactivityMinutes: z.number().int().min(1).max(240).optional(),
  // GY-2961: the attempt bound is a progress bound. `attemptBoundMinutes` ends an attempt whose
  // worktree has shown neither a commit nor a changed file for the progress window (20 minutes)
  // past this many minutes since its claim — the no-submission bound, per install. Unset: 130.
  // `attemptCeilingMinutes` ends even a still-progressing attempt this long after its claim.
  // Unset: 8 hours.
  attemptBoundMinutes: z.number().int().min(10).max(1440).optional(),
  attemptCeilingMinutes: z.number().int().min(30).max(2880).optional(),
  // Managed worktree root for proof and review checkouts: absolute path outside worktrees,
  // and required free space.
  worktreeRoot: z.string().trim().min(1).max(1000).refine(isAbsolute, 'worktreeRoot must be an absolute path').optional(),
  worktreeRootMinFreeGb: z.number().min(0.1).max(10_000).optional(),
  // GY-3122: the free space every volume Mainworks writes keeps; below it the loop reclaims its own leftovers, then starts no trial or worker (default 30).
  diskFloorGb: z.number().min(0).max(100_000).optional(),
  // An account whose usage reached this percentage of any window is skipped at launch: a session started just below a hard limit would stall mid-task.
  quotaCeilingPercent: z.number().int().min(50).max(100).optional(),
  // GY-3446: temporary limits the master sets when another project on the host asks this install to
  // back off (`master config trialCap=2 launchHotCelsius=80 until=TIME`): at most this many merge
  // trials at once, and the trial cap halves under this CPU average. Each only tightens its default and is
  // ignored once `until` passes.
  trialCap: temporaryLimit(z.number().int().min(1).max(maxMergeWriterParallel)).optional(),
  launchHotCelsius: temporaryLimit(z.number().int().min(40).max(trialHotCelsius)).optional(),
  // GY-4070: the percent of the hourly GitHub API limit the loop may spend in an hour; at it, its
  // observation polling of GitHub slows until the hour drains, so the rest stays for whatever else
  // shares the token. Unset: 50.
  githubCallSharePercent: z.number().int().min(1).max(100).optional(),
  // GY-3890: on by default (absent); `master config planner=off` turns the planner off with the operator-agent identity, and `planner=on` (or `planner=`) clears it.
  planner: z.object({ enabled: z.literal(false), by: z.string().trim().min(1).max(200), at: z.string().datetime() }).strict().optional(),
  runtimes: narrowRoleRuntimeSchema.optional(),
  pi: piRuntimeSchema.optional(),
  mergeWriter: mergeWriterSettingsSchema.optional(),
  // GY-3964: retired settings nothing read; an older master.json still carrying them loads and drops them.
}).passthrough().transform(({ research, decomposition, doctor, diagnostician, candidates, awaitReviewers, awaitReviewersMinutes,
  dispatchIntervalSeconds, deploymentUrl, deploymentShaField, deploymentReuseMinutes, proofDispatchGraceMinutes, promoteEveryMinutes, worktreeRootBudgetGb, ...kept }) => kept);
export type MasterRun = z.infer<typeof masterRunSchema>;

export const agentIdentitySchema = z.object({ id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/), credentialFile: z.string().min(1).max(1000) }).strict();
/**
 * Who reviews and merges (GY-1501). `autonomous`, the default every existing install keeps: the
 * reviewer session reviews and the master's operator-agent identity decides. `supervised`,
 * where `up --local` starts: the operator reviews each pull request on GitHub (a non-author approval of
 * the exact head) and GitHub auto-merge merges it; the loop launches no reviewer or
 * session and the master claims no autonomy. `master promote` promotes it (GY-1502).
 */
const supervisionModes = ['autonomous', 'supervised'] as const;
export type Supervision = typeof supervisionModes[number];
export const promotionCommand = 'mainworks master promote --admin-token-stdin (after mainworks master reviewer add)';
export const masterConfigSchema = forwardTolerant(z.object({
  forPerson: z.string().trim().min(1).max(200).optional(),
  people: z.array(z.string().trim().min(1).max(200)).optional(),
  version: z.literal(1),
  // Absent is autonomous, so every existing master.json loads and is written back unchanged.
  supervision: z.enum(supervisionModes).optional(),
  // The operator's own GitHub login (supervised mode): a candidate it authored cannot be independently approved by it.
  operatorLogin: z.string().trim().min(1).max(100).optional(),
  url: z.string(),
  credentialFile: z.string(),
  cliPath: z.string(),
  repository: z.string().min(1),
  baseBranch: z.string().min(1).max(200),
  // Retained for older master.json files; control-plane reviews need no GitHub App.
  githubAppId: z.number().int().nonnegative().optional(),
  hostId: z.string().trim().min(1).max(200),
  loopStateScope: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  herdrWorkspace: z.string().trim().min(1).max(200).optional(),
  // Legacy private server, retained only until its existing panes have drained.
  herdrInstance: z.object({ configHome: z.string().trim().min(1).max(500).refine(isAbsolute, 'must be absolute'), session: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/) }).strict().optional(),
  masterAgentName: sessionNameField,
  workers: z.array(workerProfileSchema).max(MAX_WORKER_PROFILES).default([]),
  reviewers: z.array(reviewerProfileSchema).max(20).default([]),
  producers: z.array(producerProfileSchema).max(20).default([]),
  // The agent environments profiles may launch on, discovered or created by master environments.
  environments: z.array(agentEnvironmentSchema).max(50).optional(),
  run: masterRunSchema.prefault({}),
  // The master's operator-agent identity, which applies every decision it makes. Paths only, never tokens.
  operatorAgent: agentIdentitySchema.optional(),
  // GY-1856: credential locations beside the operator config home that every confined session of
  // this install must not read — a collector's token file, say. Each is masked where it exists,
  // and at the nearest directory that holds it; the session's own credential stays readable.
  // GY-3228: the host user's personal credentials (~/.ssh, ~/.config/gh, ~/.netrc, ...), other
  // installs and other agent accounts are masked by default; a repository adds its own extras as
  // `confinement.maskPaths` in graphyard.json (absolute or ~/ paths).
  confinement: z.object({
    maskPaths: z.array(z.string().trim().min(1).max(1000).refine(isAbsolute, 'maskPaths entries must be absolute paths')).max(100),
  }).strict().optional(),
  // GY-1855: install that receives uncleared loop-step stall filings; absent files into this install (slow-loop precedent).
  // GY-3344: its credential is a reporter principal there, which files items and messages that Master and nothing else.
  upstream: z.object({
    url: z.string().min(1).max(500),
    credentialFile: z.string().min(1).max(1000).refine(isAbsolute, 'upstream.credentialFile must be absolute'),
  }).strict().optional(),
  // GY-3345: the other installs this Master messages (`master peer add`), each with a reporter token that install issued.
  // GY-3385: `configDirectory` names a peer install's directory on this host — where `master peer
  // issue` places the reporter token this Master mints for it, granted writable at launch.
  peers: z.array(z.object({
    name: z.string().regex(/^[\w.-]{1,60}$/),
    url: z.string().url().max(500),
    tokenFile: z.string().min(1).max(1000).refine(isAbsolute, 'peers[].tokenFile must be absolute'),
    configDirectory: z.string().min(1).max(1000).refine(isAbsolute, 'peers[].configDirectory must be absolute').optional(),
  }).strict()).max(50).optional(),
  // GY-4086: when this Lead machine borrows agent logins from a remote login home over the tailnet,
  // where the login-home service answers (defaults to the registry's loginHome.target) and the
  // local 0600 bearer token file that authenticates to it.
  loginHome: z.object({
    url: z.string().url().max(500).optional(),
    tokenFile: z.string().min(1).max(1000).refine(isAbsolute, 'loginHome.tokenFile must be absolute'),
  }).strict().optional(),
// GY-1960: master.json is forward-tolerant — fields a newer version wrote that this one does not
// declare parse and are written back unchanged, so a rollback or a held-CLI snapshot opens the file.
}).passthrough()).transform(({ autoMerge, reviewRoundCap, reviewer, approver, invariants, browser, mergeQueue, ...kept }) => kept);
export type MasterConfig = z.infer<typeof masterConfigSchema>;
/** Sessions `run.reviewerProfile`'s profile runs at unset concurrency (GY-1072); other reviewer profiles keep one. */
export const automaticReviewerConcurrency = 4;
/** Sessions a producer profile runs at unset concurrency (GY-1113): at one, proofs queued an hour for a slot. */
export const automaticProducerConcurrency = 4;
/**
 * The config as the launchers and their readers count sessions: unset concurrency read as the role's
 * automatic default. `loadMasterConfig` applies it once at load (GY-1075) and writers read
 * `loadStoredMasterConfig`, so a default is never written back; idempotent, so any caller may apply it.
 */
export function withReviewerDefaults<T extends Pick<MasterConfig, 'reviewers' | 'run'>>(config: T): T {
  const automatic = config.run.reviewerProfile;
  if (!automatic || !config.reviewers.some(profile => profile.name === automatic && profile.concurrency === undefined)) return config;
  return { ...config, reviewers: config.reviewers.map(profile => profile.name === automatic && profile.concurrency === undefined ? { ...profile, concurrency: automaticReviewerConcurrency } : profile) };
}
/**
 * The reviewer profile that answers automatic requests: the configured one, else the only one.
 * The configured one runs `automaticReviewerConcurrency` sessions when it declares none (GY-1072).
 */
/** Default reviewer profile when master.json names none: the registry's reviewer role picks the account (GY-3748). */
export const defaultReviewerProfile: ReviewerProfile = {
  name: 'reviewer', agentName: 'reviewer', kind: 'claude', approvals: 'auto', agentArgs: [], environment: {}, concurrency: automaticReviewerConcurrency,
};
export function selectReviewerProfile(input: Pick<MasterConfig, 'reviewers' | 'run'>): { profile: ReviewerProfile | null; reason: string | null } {
  // Every review posts through the API under a one-time token (GY-1525): it needs a profile, not a reviewer App.
  const config = withReviewerDefaults(input);
  if (config.run.reviewerProfile) {
    const profile = config.reviewers.find(item => item.name === config.run.reviewerProfile) ?? null;
    return profile ? { profile, reason: null } : { profile: null, reason: `run.reviewerProfile names ${config.run.reviewerProfile}, which is not a configured reviewer profile` };
  }
  // GY-3421: the registry chooses the account (an independent provider first); the profile is only
  // where the launch starts, and the others are its failover, so several profiles never hold a review.
  return config.reviewers.length ? { profile: config.reviewers[0], reason: null } : { profile: null, reason: 'no reviewer profile is configured; add one with master reviewer add' };
}
export function withProducerDefaults<T extends Pick<MasterConfig, 'producers'>>(config: T): T {
  if (!config.producers.some(profile => profile.concurrency === undefined)) return config;
  return { ...config, producers: config.producers.map(profile => profile.concurrency === undefined ? { ...profile, concurrency: automaticProducerConcurrency } : profile) };
}
/**
 * The config as a supervised install runs it (GY-1501): no reviewer App or operator-agent identity,
 * whatever master.json still records, so the loop applies no rework itself; its reviewer answers in control-plane mode
 * (GY-1978), which needs a profile, not an App. Autonomous configs pass unchanged.
 */
function withSupervision<T extends { supervision?: Supervision; operatorAgent?: unknown }>(config: T): T {
  if (config.supervision !== 'supervised') return config;
  const { operatorAgent: _operatorAgent, ...kept } = config;
  return kept as T;
}
export const withRoleDefaults = <T extends Pick<MasterConfig, 'reviewers' | 'producers' | 'run'> & { supervision?: Supervision; operatorAgent?: unknown }>(config: T): T => withSupervision(withProducerDefaults(withReviewerDefaults(config)));

/** The master config's githubAppId on an install that registered no GitHub App (GY-1413); since GY-2010 none binds one. */
export const APP_PENDING = 0;

/** The master is bound to the control plane serving its repository and base branch; a recorded App id is history and binds nothing (GY-2010). */
export function assertMasterBinding(config: MasterConfig, status: any) {
  if (status.actor?.role !== 'coordinator') throw new Error('Master commands require the configured coordinator identity');
  if (typeof status.repository !== 'string' || status.repository.toLowerCase() !== config.repository.toLowerCase() || status.baseBranch !== config.baseBranch)
    throw new Error('The Mainworks repository or managed base branch changed; rerun master init before continuing');
}

// ---- The coordinator checkout guard (GY-857) -----------------------------------------------------
//
// Worker confinement is one half of the containment; this is the other: nothing that runs
// Mainworks's own code — the master loop, an executor — may start, self-upgrade or restart from
// a coordinator checkout holding uncommitted work, because that is how unreviewed half-finished
// files reach the live loop (workers wrote them there by absolute path, and a restart loaded
// them). The checkout a process runs from is derived from the configured CLI launcher exactly as
// repository-setup links the plugin: `<root>/bin/graphyard.mjs`. `dirty` here means tracked
// files that differ from HEAD, or untracked files under the source paths — a scratch or ignored
// file is nobody's code.

/** The coordinator checkout the CLI launcher at `cliPath` runs from: `<root>/bin/graphyard.mjs`. */
export const coordinatorCheckoutRoot = (cliPath: string) => dirname(dirname(cliPath));
/** The checkout areas whose files the loop and the executors load; untracked files under them are uncommitted source, not scratch. */
const coordinatorSourcePrefixes = ['src/', 'scripts/', 'bin/', 'tests/', 'docs/'];
const coordinatorSourceFiles = ['package.json', 'package-lock.json', 'tsconfig.json'];
const isCoordinatorSourcePath = (path: string) => coordinatorSourceFiles.includes(path) || coordinatorSourcePrefixes.some(prefix => path.startsWith(prefix));

/** How a coordinator checkout stands: its commit, and the paths that make it dirty. */
export interface CoordinatorCheckout { root: string; commit: string | null; /** Tracked files that differ from HEAD. */ modified: string[]; /** Untracked, not ignored files under the source paths. */ untracked: string[] }
export type CheckoutRun = (command: string, args: string[]) => Promise<string> | string;
/** The commit and porcelain status a checkout read produced; both verbatim (`-z`), never trimmed. */
function parseCoordinatorCheckout(root: string, commitRead: string, status: string): CoordinatorCheckout {
  const commit = commitRead.trim() || null;
  const modified: string[] = [], untracked: string[] = [];
  // -z: entries verbatim and NUL-separated; a rename or copy carries its old path in a second field.
  const entries = status.split('\0');
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2), path = entry.slice(3);
    if (xy === '!!') continue;
    if (xy === '??') { if (isCoordinatorSourcePath(path)) untracked.push(path); continue; }
    if (xy.includes('R') || xy.includes('C')) index++;
    modified.push(path);
  }
  return { root, commit, modified, untracked };
}
const checkoutGitRun: CheckoutRun = (command, args) => defaultChildRun(command, args).then(output => String(output));

// GY-3271: AGENTS.md's managed `<!-- graphyard -->` block (repository-setup.ts renders it) is
// Mainworks's own writing — the refresh step rewrites the committed block (GY-2240) — and a change
// Mainworks itself writes must never block Mainworks. The checkout guard and the loop's release
// reading both ignore a diff confined to that block; a change outside it still refuses as before.
const managedBlockStart = '<!-- graphyard -->', managedBlockEnd = '<!-- /graphyard -->';
/** AGENTS.md's text outside its managed block, or null when its markers are malformed — never judged confined. */
function outsideManagedBlock(text: string): string | null {
  const starts = text.split(managedBlockStart).length - 1, ends = text.split(managedBlockEnd).length - 1;
  if (!starts && !ends) return text;
  const start = text.indexOf(managedBlockStart), end = text.indexOf(managedBlockEnd);
  if (starts !== ends || starts > 1 || start < 0 || end < start) return null;
  return text.slice(0, start) + text.slice(end + managedBlockEnd.length);
}
/** Whether HEAD's and the working AGENTS.md differ only inside the managed block (GY-3271). */
export function managedBlockConfined(head: string, working: string): boolean {
  const outside = [outsideManagedBlock(head), outsideManagedBlock(working)];
  return outside[0] !== null && outside[1] !== null && outside[0] === outside[1];
}
/** Reads how the checkout at `root` stands, through the asynchronous runner. An unreadable checkout (no git, no commit) is never dirty: it cannot be read as code either. */
export async function readCoordinatorCheckout(root: string, run: CheckoutRun = checkoutGitRun): Promise<CoordinatorCheckout> {
  const git = async (args: string[]) => String(await run('git', ['-C', root, ...args]));
  let commitRead: string;
  try { commitRead = await git(['rev-parse', 'HEAD']); }
  catch { return { root, commit: null, modified: [], untracked: [] }; }
  let checkout: CoordinatorCheckout;
  try { checkout = parseCoordinatorCheckout(root, commitRead, await git(['status', '--porcelain', '-z', '--untracked-files=normal'])); }
  catch { return { root, commit: commitRead.trim() || null, modified: [], untracked: [] }; }
  // GY-3271: AGENTS.md alone changed, and only inside its managed block, is Mainworks's own
  // writing, not uncommitted work. An AGENTS.md that cannot be read stays dirty, as before.
  if (checkout.modified.length === 1 && checkout.modified[0] === 'AGENTS.md' && !checkout.untracked.length) {
    try {
      if (managedBlockConfined(await git(['show', 'HEAD:AGENTS.md']), await readFile(join(root, 'AGENTS.md'), 'utf8'))) return { ...checkout, modified: [] };
    } catch { /* unreadable stays dirty */ }
  }
  return checkout;
}
/** Every path that makes the checkout dirty: what a refusal names and what a lease match is judged on. */
export const dirtyCheckoutPaths = (checkout: CoordinatorCheckout) => checkout.commit ? [...checkout.modified, ...checkout.untracked] : [];
/**
 * Whether the guard judges this checkout at all. In production every checkout is judged; under
 * the test runner only one under the temporary directories is, so the suite — which runs from
 * the real checkout — tests the refusal with fixtures, and the real checkout's own scratch never
 * refuses a test's loop or executor.
 */
export function checkoutGuardApplies(root: string): boolean {
  if (!underTestRunner()) return true;
  const directory = resolve(root);
  return temporaryDirectories().some(temporary => directory === temporary || directory.startsWith(`${temporary}${sep}`));
}
/** Why `subject` refuses the checkout, or null when it is clean (or has no readable commit). */
export function coordinatorCheckoutRefusal(checkout: CoordinatorCheckout, subject: string): string | null {
  const dirty = dirtyCheckoutPaths(checkout);
  if (!checkout.commit || !dirty.length) return null;
  const named = dirty.slice(0, 8).join(', ');
  const paths = `dirty path(s): ${named}${dirty.length > 8 ? `; and ${dirty.length - 8} more` : ''}`;
  return `${subject} refuses to start, self-upgrade or restart from the coordinator checkout at ${checkout.root}: it holds uncommitted work at ${checkout.commit.slice(0, 12)} — ${checkout.modified.length} modified and ${checkout.untracked.length} untracked source ${paths}. It keeps running the last clean code; clean or stash these paths, then restart ${subject}`;
}
