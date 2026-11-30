// Concern: launching an agent session — request files, start observation, prompt delivery and acknowledgement.
import { PRODUCT_NAME } from '../model/product.js';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { heavyJobsDirectory, slotsDirectoryVariable } from './verification-slots.js';
import { confinedRuntimeArgs } from '../worker-sandbox.js';
import { type ChildRun, childRunner, defaultChildRun } from '../child-runner.js';
import { loopAuthorEnvironment } from '../check-in-author.js';
import { assertSessionName, SessionNameRefusedError } from '../session-name.js';
import { requestPlaceholder, type RegisteredLaunch, assertLaunchable, LaunchRefusedError, launchRecipe } from '../harness.js';
import { runtimeAdapter } from './runtimes.js';
import { realRuntimeBinary } from '../runtime-binary.js';
import { withAutonomyContract } from '../autonomy.js';
import { underTestRunner } from '../runtime-environment.js';
import type { PartialWork } from '../model/capacity.js';
import { type ConsentPrompt, consentAnswers, detectConsentPrompt, ownCheckoutTrustAnswer, screenDialog, settingsWarning, type ConsentAnswer, sameConsentPrompt } from '../consent-prompt.js';
import { assertIsolatableHostControlEndpoints } from './confinement.js';
import { dataDirectory } from '../install/worktree-root.js';
import { configHome } from '../install/secrets.js';
import { helperSigner, helperSigningKeyFile, hostKnownHostsFile, hostsFile, refreshTailnetPeers, tailnetPeersFile } from '../hosts.js';
import { bwrapOnPath, masterConfinementVariable, confinementRefusalText, coordinatorConfinement, coordinatorConfinementRefusal, mountNamespaceProbeResult, readOnlyMountWrapper, assertCredentialsMasked, type CoordinatorConfinement, type ConfinementInput, type CredentialMask, type MaskProbe } from './confinement.js';
import { runtimeLoginHomes, checkoutGitDirectory, checkoutGitProblem, checkoutWorktreeAdminDirectory, coordinatorCheckoutRoot } from './profiles.js';
import type { MasterRun } from './profiles.js';
import { createdHerdrTab, type HerdrAgent, herdrCall, herdrJson, herdrRun, stopCreatedHerdrTab } from './herdr.js';
import { herdrErrorText, nameRefusedByRuntime, sessionWords, type PromptDelivery } from './prompt-delivery.js';
import { keyringEndpointWarning, keyringProbeBackoff } from './launch-keyring.js';
import { masterRecords } from './conversation.js';
import { setting } from '../setting.js';
import { stateDirectory } from '../install/layout.js';
// Prompt delivery moved to prompt-delivery.ts (GY-1863) with the screen a stalled delivery is
// judged by; the names below are the one address every existing import has always had.
export { herdrErrorCode, deliverPrompt, readSessionScreen, sessionWords, type PromptDelivery } from './prompt-delivery.js';

/**
 * Keep what an interrupted attempt had not committed. The work is committed on the attempt's own
 * branch in its own worktree — never pushed, never stashed (the stash is shared by every
 * worktree) — so the next attempt can read or cherry-pick it and nothing of it is lost. Only when
 * it cannot be committed is the worktree reset, and the record says discarded: an attempt never
 * ends with changes that are neither kept nor gone.
 */
export async function preservePartialWork(path: string, label: string, run: ChildRun = childRunner({ timeoutMs: 60_000 })): Promise<PartialWork> {
  const git = async (...args: string[]) => (await run('git', ['-C', path, ...args])).trim();
  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD').catch(() => undefined);
  const described = { path, ...(branch && branch !== 'HEAD' ? { branch } : {}) };
  if (!await git('status', '--porcelain')) return { state: 'clean', commit: await git('rev-parse', 'HEAD'), ...described, detail: 'the worktree held no uncommitted change; every commit of the attempt is on its branch' };
  try {
    await git('add', '-A');
    // GY-3850: authored by the owner's 'NAME (Mainworks)'; the committer stays Mainworks.
    await run('git', ['-C', path, '-c', 'user.name=Mainworks', '-c', 'user.email=mainworks@localhost', 'commit', '--no-verify', '-m', `WIP: ${label}`], { env: { ...process.env, ...loopAuthorEnvironment() } });
    return { state: 'committed', commit: await git('rev-parse', 'HEAD'), ...described, detail: 'uncommitted changes were committed on the attempt branch, unpushed' };
  } catch (error) {
    await git('reset', '--hard'); await git('clean', '-fd');
    return { state: 'discarded', commit: await git('rev-parse', 'HEAD'), ...described, detail: `uncommitted changes could not be committed and were discarded: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) };
  }
}

/**
 * The instruction a launched session starts on is its own first request on the runtime's command
 * line, never a bracketed paste a coding agent rightly treats as untrusted (GY-93). The typed line
 * stays short (GY-121): the request and role live in 0600 files under the checkout's
 * `.graphyard/launch/NAME.{request,role}`, referenced through the stem `GY=DIR/.graphyard/launch/NAME;`
 * — the role by the runtime's flag, the request by `"$(cat "$GY.request")"`, which the pane's shell
 * expands before the runtime starts — so the line is bounded by `launchCommandLimit`.
 */
export type RequestDelivery = 'request' | 'paste';
export const launchDelivery = (kind: string | undefined, args: string[] = []): RequestDelivery => kind && (runtimeAdapter(kind)?.request || args.includes(requestPlaceholder)) ? 'request' : 'paste';
/** A runtime that cannot take its first request on its command line is refused before launch, naming the fix (GY-184). */
export const requestContractRefusal = (kind: string) => `${PRODUCT_NAME} refuses to launch the ${kind} runtime: it has no way to take the session's first request on its command line, and a launched session's instruction is never pasted into it. Register where ${kind} takes its first prompt with mainworks master registry runtime set NAME --kind ${kind} --arg=${requestPlaceholder} (or --arg=FLAG --arg=${requestPlaceholder}) --reason REASON.`;
/** The most bytes a launch command line may hold: the runtime, its flags and two file paths, never the request. */
export const launchCommandLimit = 512;
export const launchDirectory = (directory: string) => resolve(stateDirectory(directory), 'launch');
/** The session's launch files: `stem` is `DIR/.graphyard/launch/NAME`, and each file present is `STEM.role` or `STEM.request` (and `STEM.launch`, the runtime's words, for a line that would exceed the bound). */
export interface LaunchFiles { stem: string; role: string | null; request: string | null }
/** A word for the pane's shell: bare when it needs no quoting, single-quoted otherwise. */
export const shellWord = (value: string) => /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
/** The shell variable the command line binds to the stem, so each file is referenced once and the line stays short. */
export const launchVariable = 'GY';
const roleReference = `"$${launchVariable}.role"`, requestReference = `"$(cat "$${launchVariable}.request")"`, launchScriptReference = `"$${launchVariable}.launch"`;
/** Writes the session's request and role as private files under the checkout's `.graphyard/launch/`, replaced on every launch. */
export function writeLaunchFiles(directory: string, name: string, text: { role?: string | null; request?: string | null }): LaunchFiles {
  const folder = launchDirectory(directory);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stem = resolve(folder, name);
  const write = (suffix: string, value: string | null | undefined) => {
    if (value === null || value === undefined) return null;
    writeFileSync(`${stem}.${suffix}`, value, { mode: 0o600 }); chmodSync(`${stem}.${suffix}`, 0o600);
    return `${stem}.${suffix}`;
  };
  return { stem, role: write('role', text.role), request: write('request', text.request) };
}

// ---- The confinement a session launch carries (GY-888) -------------------------------------------
// Every session — worker, reviewer, producer, approver and the master (GY-1658) — runs with the
// launcher's coordinator checkout unwritable at the OS level (a codex sandbox leaving it ungranted,
// else a read-only bubblewrap mount); a launch that can carry no confinement is refused, never
// started unconfined.

/**
 * The launcher's own coordinator checkout: null when the test runner drives or `argv1` is not a
 * Mainworks CLI entry (`bin/graphyard.mjs`, or the `src/cli.ts`/`dist/cli.mjs` child it spawns —
 * the checkout two levels up), else the checkout found or '' when it cannot be derived. GY-1790: a
 * snapshot entry is handed the checkout it serves in CHECKOUT_ROOT.
 */
function launcherRoot(argv1: string | undefined, testRunner: boolean): { root: string; handed: boolean } | null {
  if (!argv1 || testRunner || !['mainworks.mjs', 'graphyard.mjs', 'cli.ts', 'cli.mjs'].includes(basename(argv1))) return null;
  const handed = setting('CHECKOUT_ROOT')?.trim();
  const root = handed || coordinatorCheckoutRoot(resolve(argv1));
  return { root: root && root !== '/' ? root : '', handed: !!handed };
}
/** The coordinator checkout the launching process runs from, or null where nothing is confined (GY-888). */
export const launcherCoordinatorRoot = (argv1: string | undefined = process.argv[1], testRunner: boolean = underTestRunner()): string | null => launcherRoot(argv1, testRunner)?.root || null;
/** Why the process is the launcher yet its checkout cannot be derived, so the launch is refused (GY-888); null when there is nothing to refuse on. */
export const launcherRootUndetermined = (argv1: string | undefined = process.argv[1], testRunner: boolean = underTestRunner()): string | null => {
  const found = launcherRoot(argv1, testRunner);
  return found && !found.root && !found.handed ? `this launcher's coordinator checkout could not be derived from its entry ${argv1}` : null;
};
/** The checkout a launch confines against — `coordinatorRoot` when given, else the launcher's own — or null where nothing is confined; throws the named refusal when the launcher's checkout cannot be derived. */
function confinementRoot(kind: string, directory: string, coordinatorRoot: string | null | undefined): string | null {
  const root = coordinatorRoot !== undefined ? coordinatorRoot : launcherCoordinatorRoot();
  if (root) return root;
  const undetermined = launcherRootUndetermined();
  if (undetermined) throw new Error(confinementRefusalText(kind, directory, { undetermined }));
  return null;
}
/**
 * Creates the shared Git paths a confined session writes that may not exist yet — the `graphyard/`
 * branches and reflogs, remote-tracking refs and an empty FETCH_HEAD — so the confinement re-exposes
 * them; resolved through the real common Git directory when the coordinator is a linked worktree (GY-957).
 */
export function prepareConfinedGitPaths(root: string): void {
  const gitDir = checkoutGitDirectory(root);
  if (!existsSync(gitDir)) return;
  // GY-3279: the `.keep` directory holds `refs/heads/graphyard` in place. Git removes that directory
  // when a pack leaves it empty, which unmounts it from every running session and leaves the
  // read-only `refs/heads` above it, so no worker could commit; Git reads no ref from a dot name.
  for (const path of [join(gitDir, 'refs', 'heads', 'graphyard', '.keep'), join(gitDir, 'logs', 'refs', 'heads', 'graphyard'), join(gitDir, 'refs', 'remotes'), join(gitDir, 'logs', 'refs', 'remotes')]) mkdirSync(path, { recursive: true });
  const fetchHead = join(checkoutWorktreeAdminDirectory(root) ?? gitDir, 'FETCH_HEAD');
  if (!existsSync(fetchHead)) closeSync(openSync(fetchHead, 'a'));
}
export { masterConfinementVariable };
/** What a master-session confinement is judged against; tests name an absent bubblewrap or another platform. */
export interface MasterConfinementProbe { bwrap?: string | null; platform?: string; mountNamespaceWorks?: boolean }
/**
 * The master session's confinement (GY-1658): the checkout at `root` read-only with its managed
 * `.graphyard` state and shared Git areas re-exposed, in a PID namespace with host systemd and bus
 * sockets hidden, GRAPHYARD_CONFINEMENT=master set; a host that cannot build it refuses the launch.
 */
export async function masterSessionConfinement(kind: string, root: string, probe: MasterConfinementProbe = {}, writable: readonly string[] = [], environment?: NodeJS.ProcessEnv, credentialMask?: CredentialMask, herdrPaths?: readonly string[]): Promise<CoordinatorConfinement> {
  const refusal = await coordinatorConfinementRefusal({ kind, args: [], coordinatorRoot: root, sessionDirectory: root, ...probe });
  if (refusal) throw new Error(`${refusal} The master session is refused rather than started with the checkout writable (GY-1658).`);
  prepareConfinedGitPaths(root);
  // The master's dispatches add worktrees: the shared worktrees area is re-exposed only where it exists.
  if (existsSync(checkoutGitDirectory(root))) mkdirSync(join(checkoutGitDirectory(root), 'worktrees'), { recursive: true });
  const managed = stateDirectory(resolve(root));
  mkdirSync(managed, { recursive: true, mode: 0o700 });
  // GY-3237: the Herdr socket and config the install records now — the main server after a
  // GY-3212 migration, a private instance while it drains — so `herdr agent list` and
  // `master review GY-N` reach it from inside the confinement.
  // GY-3445: and the host-wide heavy-jobs folder, whose drain record `master drain` and `master resume` write.
  const heavyJobs = heavyJobsDirectory();
  // GY-3698, GY-4302: the machine's compute known-hosts and host list files writable, and helper-signing-key + tailnet-peers.json read-only, so `host add`, tailnet fallback, and signed helper updates work from the confined master while the rest of machine/ stays hidden.
  const config = configHome(environment && setting('CONFIG_HOME', environment));
  const knownHosts = hostKnownHostsFile(config), hosts = hostsFile(config), signingKey = helperSigningKeyFile(config), tailnetPeers = tailnetPeersFile(config);
  for (const path of [heavyJobs, dirname(knownHosts)]) mkdirSync(path, { recursive: true });
  if (!existsSync(knownHosts)) writeFileSync(knownHosts, '', { mode: 0o600 });
  if (!existsSync(hosts)) writeFileSync(hosts, '[]\n', { mode: 0o600 });
  if (!existsSync(signingKey)) { try { helperSigner(config); } catch { /* ssh-keygen unavailable in minimal fixture */ } }
  await refreshTailnetPeers({ configHome: config });
  if (!existsSync(tailnetPeers)) writeFileSync(tailnetPeers, '{}\n', { mode: 0o600 });
  const extraRoBinds = [
    ...(existsSync(signingKey) ? ['--ro-bind', signingKey, signingKey] : []),
    '--ro-bind', tailnetPeers, tailnetPeers,
  ];
  const [bwrap, ...words] = readOnlyMountWrapper({ coordinatorRoot: root, sessionDirectory: root, bwrap: probe.bwrap ?? undefined, writable: [managed, heavyJobs, knownHosts, hosts, ...writable], drainWritable: true, environment, ...(credentialMask ? { credentialMask } : {}), ...(herdrPaths?.length ? { herdrPaths } : {}) });
  const records = masterRecords(root);
  mkdirSync(records, { recursive: true, mode: 0o700 });
  // Mount options precede the socket-confinement command inside bubblewrap.
  const command = words.indexOf('--');
  // GY-3237: the session's HOME is a scratch home, so the host's data directory is named outright:
  // the checkouts its `master review` allocates land in the host's managed worktree root, where
  // the Herdr pane the host starts for the reviewer finds them.
  const wrapper = [bwrap, '--setenv', masterConfinementVariable, 'master', '--setenv', 'GRAPHYARD_DATA_HOME', dataDirectory(), '--setenv', 'GRAPHYARD_CONFIG_HOME', config, ...words.slice(0, command), '--ro-bind', records, records, ...extraRoBinds, ...words.slice(command)];
  await assertCredentialsMasked(wrapper, { coordinatorRoot: root, sessionDirectory: root, credentialMask });
  const reexposed = wrapper.filter((word, index) => index > 0 && wrapper[index - 1] === '--bind');
  return { mechanism: 'read-only-mount', wrapper, detail: `the coordinator checkout at ${resolve(root)} is bind-mounted read-only for the master session in a bubblewrap namespace whose /proc shows only its own processes and whose host systemd and bus sockets are hidden; only ${reexposed.join(', ')} are re-exposed writable, so no command it runs, nor any host process it could ask to start, can patch the checkout's tracked files` };
}
/**
 * The confinement the launch of `kind` carries, or null when nothing needs confining; throws the
 * named refusal when it can carry none (GY-888). The workspace root is the runtime's working
 * directory (`cwd`), and the allocated `directory` is re-exposed separately, so a reviewer starting
 * from the coordinator root still writes its own checkout. `credentialMask` hides the install's credentials (GY-1856).
 */
export async function sessionConfinement(kind: string, args: readonly string[], options: { cwd?: string; directory: string; environment?: Record<string, string>; writable?: readonly string[]; ownGitHubCredential?: boolean; secretsBus?: null; credentialMask?: CredentialMask; maskProbe?: MaskProbe | null }, coordinatorRoot: string | null | undefined = undefined): Promise<CoordinatorConfinement | null> {
  assertIsolatableHostControlEndpoints({ ...process.env, ...options.environment });
  const root = confinementRoot(kind, options.directory, coordinatorRoot);
  if (!root) return null;
  const workspaceRoot = resolve(options.cwd ?? options.directory), allocated = resolve(options.directory);
  const input: ConfinementInput = { kind, args, environment: options.environment, coordinatorRoot: root, writable: [...(options.writable ?? []), ...(options.environment && setting(slotsDirectoryVariable, options.environment) ? [setting(slotsDirectoryVariable, options.environment)!] : [])], sessionDirectory: workspaceRoot, ...(allocated === workspaceRoot ? {} : { allocatedDirectory: allocated }), ...(options.ownGitHubCredential ? { ownGitHubCredential: true } : {}), ...(options.secretsBus === null ? { secretsBus: null } : {}), ...(options.credentialMask ? { credentialMask: options.credentialMask } : {}), ...(options.maskProbe !== undefined ? { maskProbe: options.maskProbe } : {}) };
  const refusal = await coordinatorConfinementRefusal(input);
  if (refusal) throw new Error(refusal);
  prepareConfinedGitPaths(root);
  return coordinatorConfinement(input);
}
/**
 * The confinement words for a headless run in `cwd`, or its refusal (GY-888). Synchronous, as the
 * headless runner spawns without awaiting: a probe not yet answered lets bubblewrap fail the spawn.
 */
export function headlessConfinementWrapper(root: string, cwd: string | undefined, bwrap: string | null = bwrapOnPath(), credentialMask?: CredentialMask, environment?: NodeJS.ProcessEnv): readonly string[] {
  const head = `A headless session cannot be started with the coordinator checkout at ${root} unwritable at the OS level`;
  if (cwd === undefined) throw new Error(`${head}: the run has no working directory to confine around. Mainworks never starts a session unconfined.`);
  // The checkout's own problem is named before any host capability, as coordinatorConfinementRefusal
  // names it: it is deterministic on every host, while the probes answer for this one alone.
  const gitProblem = checkoutGitProblem(root);
  if (gitProblem) throw new Error(`${head}: the Git directory it writes through cannot be resolved — ${gitProblem}. Mainworks never starts a session unconfined.`);
  if (!bwrap) throw new Error(`${head}: bubblewrap (bwrap) is not installed. Mainworks never starts a session unconfined; install bubblewrap (e.g. apt install bubblewrap).`);
  if (mountNamespaceProbeResult(bwrap) === false) throw new Error(`${head}: this host refuses the unprivileged namespaces bubblewrap needs. Mainworks never starts a session unconfined; allow unprivileged user namespaces on this host.`);
  prepareConfinedGitPaths(root);
  return readOnlyMountWrapper({ coordinatorRoot: root, sessionDirectory: resolve(cwd), bwrap, environment, ...(credentialMask ? { credentialMask } : {}) });
}
/** The command that starts a runtime of `kind`: its recipe's `program` (Cursor's `agent`, GY-976), otherwise the kind's own name. */
export const launchProgram = (kind: string) => launchRecipe(kind)?.program ?? kind;
/** Whether two paths name one folder, as each exists on this host: the real paths when both resolve, the resolved ones otherwise (GY-3336). */
const sameFolder = (a: string, b: string) => { try { return realpathSync(a) === realpathSync(b); } catch { return resolve(a) === resolve(b); } };
/** The command line typed into the pane: the stem binding, then `prefix` (a supervisor), `wrap` (the coordinator confinement), the runtime (its real binary, never a mise shim: GY-3236), its arguments and the file references. */
export function launchCommand(kind: string, args: string[], files: LaunchFiles, prefix: string[] = [], wrap: readonly string[] = [], environment: Record<string, string> = {}) {
  if (wrap.length) args = confinedRuntimeArgs(kind, args);
  const role = files.role ? runtimeAdapter(kind)?.role?.(roleReference) : undefined;
  const own = runtimeAdapter(kind)?.request;
  const request = files.request && own ? own(requestReference) : undefined;
  // A registry runtime's request goes where its contract places `{request}`; a built-in one drops the marker.
  const placed = args.map(argument => argument !== requestPlaceholder ? shellWord(argument) : files.request && !own ? requestReference : null).filter((word): word is string => word !== null);
  const binding = role || request || placed.includes(requestReference) ? [`${launchVariable}=${shellWord(files.stem)};`] : [];
  // Reapply the selected environment after interactive shell startup (which can reset PATH).
  const selected = Object.entries(environment).map(([key, value]) => shellWord(`${key}=${value}`));
  const runtime = [...(selected.length ? ['/usr/bin/env', ...selected] : []), ...prefix.map(shellWord), ...wrap.map(shellWord), shellWord(realRuntimeBinary(launchProgram(kind), { ...process.env, ...environment })), ...placed, ...(role ? [role] : []), ...(request ? [request] : [])].join(' ');
  let command = [...binding, runtime].join(' ');
  // The runtime's flags can name long paths (a producer's checkout and the shared Git directory as
  // Codex writable roots), so a line over the bound moves them into `STEM.launch`, beside the other
  // launch files, and the typed line only binds the stem and sources it: the pane's own shell still
  // starts the runtime on the same words, and the request is still its first argument. Only a stem
  // too long to leave room for that is refused.
  if (Buffer.byteLength(command) > launchCommandLimit) {
    command = `${launchVariable}=${shellWord(files.stem)}; . ${launchScriptReference}`;
    if (Buffer.byteLength(command) <= launchCommandLimit) { writeFileSync(`${files.stem}.launch`, `${runtime}\n`, { mode: 0o600 }); chmodSync(`${files.stem}.launch`, 0o600); return command; }
  }
  const bytes = Buffer.byteLength(command);
  if (bytes > launchCommandLimit) throw new Error(`the launch command line is ${bytes} bytes, over the ${launchCommandLimit}-byte bound; it holds only the path of the session's launch files, so shorten the repository path or the managed worktree root: ${command.slice(0, 160)}…`);
  return command;
}

/**
 * The start bound reads the pane — Herdr's `agent get` and the runtime's own screen — rather than
 * a clock (GY-121). A runtime seen ready within `agentStartTimeoutMs` has started (or is adopted
 * when its screen shows under Herdr's process); one still *starting* is given until
 * `agentStartCeilingMs`; one absent at the bound never started; one `blocked` is refused at once.
 * Every refusal names its case and the pane's last line, bounded.
 */
export const agentStartTimeoutMs = 60_000, agentStartCeilingMs = 120_000, startPollMs = 500, paneLineLimit = 200;
/** The start bound scales with the host (GY-413): `run.launchStartSeconds` (10–600, default 60); every launch logs how long its start took. */
export const defaultLaunchStartSeconds = agentStartTimeoutMs / 1000;
export const launchStartMs = (config: { run: Pick<MasterRun, 'launchStartSeconds'> }) => (config.run.launchStartSeconds ?? defaultLaunchStartSeconds) * 1000;
export const startedStates = ['idle', 'done', 'working'];
export type StartState = 'ready' | 'starting' | 'absent' | 'blocked' | 'consent' | 'exited';
export interface StartObservation { state: StartState; agent: HerdrAgent | null; detail: string; line: string; prompt?: ConsentPrompt }
export interface StartBounds { timeoutMs?: number; ceilingMs?: number; pollMs?: number; clock?: () => number; /** The pause between polls; a test's advances a virtual clock, the process's awaits a timer. */ wait?: (ms: number) => void | Promise<void>; /** The states that count as ready; `startedStates` unless the runtime is still to be prompted. */ readyStates?: string[];
  /** GY-3336: the launch runs in the install's own checkout, so its folder-trust prompt is answered "Yes"; any other folder's still fails the launch. */
  trustFolder?: boolean;
  /** Where the start's duration is logged (GY-413); standard error unless a caller collects it. */ log?: (line: string) => void }
export class SessionStartError extends Error {
  constructor(readonly startCase: 'never started' | 'still starting' | 'blocked' | 'awaiting consent' | 'exited', readonly pane: string, readonly screen: string, readonly waitedMs: number, message: string) { super(message); }
}
/** How often one allow-listed prompt is answered, and how long an answered dialog is given to close before it is answered again. */
export const consentAnswerAttempts = 2, consentSettleMs = 5_000;
/** The pane's terminal as text, unwrapped; null when Herdr cannot read it. */
export async function readPaneScreen(pane: string, run: ChildRun = defaultChildRun, lines = 40) {
  try { return String(await herdrCall(run, ['pane', 'read', pane, '--source', 'recent-unwrapped', '--lines', String(lines)])); } catch { return null; }
}
/** The pane's last non-empty line, bounded for a record. */
export function paneLastLine(text: string | null, limit = paneLineLimit) {
  const line = (text ?? '').split('\n').map(entry => entry.replace(/\s+/g, ' ').trim()).filter(Boolean).at(-1) ?? '';
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}
/** Whether the pane's last line is the launch command itself — typed, or still being typed — and not yet answered: it opens with the stem binding and names the runtime. */
export const commandEchoing = (line: string, command: string) => !!line && (line.includes(command.slice(0, 24)) || (line.includes(`${launchVariable}=`) && line.includes(` ${command.replace(/^GY=\S+; /, '').split(' ')[0]}`)));
/** How many of the runtime's last printed lines an exit at start quotes. */
const exitedLineLimit = 5;
/**
 * What the runtime printed below the launch command's last echo, less the shell's new prompt,
 * bounded to the last `exitedLineLimit` lines (GY-976); null when nothing follows it yet.
 */
export function outputAfterCommand(screen: string | null, command: string) {
  const lines = (screen ?? '').split('\n').map(entry => entry.replace(/\s+/g, ' ').trim());
  const echoed = lines.findLastIndex(line => commandEchoing(line, command));
  if (echoed < 0) return null;
  const echo = lines[echoed], start = [command.slice(0, 24), `${launchVariable}=`].map(marker => echo.indexOf(marker)).filter(index => index >= 0);
  const prompt = echo.slice(0, Math.min(...start)).trim();
  const after = lines.slice(echoed + 1).filter(Boolean);
  let prompted = false;
  while (prompt && after.length && after.at(-1) === prompt) { after.pop(); prompted = true; }
  // A two-line prompt draws its first line again above the new prompt line.
  if (prompted && echoed > 0 && lines[echoed - 1] && after.at(-1) === lines[echoed - 1]) after.pop();
  return after.length ? after.slice(-exitedLineLimit).map(line => line.length > paneLineLimit ? `${line.slice(0, paneLineLimit)}…` : line) : null;
}
/** Whether an argv word is the mainworks CLI: `mainworks`, or its `graphyard.mjs` script, by basename. */
const mainworksCli = (word: string) => (word.split('/').at(-1) ?? '').replace(/\.[cm]?js$/, '') === 'graphyard';
/** The words a shell wrapper's `-c` string (`-c`, `-lc`, …) runs, split on whitespace (GY-1225); only a shell's: `grep -c` is not a wrapper. */
const wrappedWords = (argv: string[]) => /^(sh|bash|zsh|dash)$/.test(argv[0]?.split('/').at(-1) ?? '') ? argv.flatMap((word, index) => index > 0 && /^-[a-z]*c$/.test(argv[index - 1]) ? word.split(/\s+/).filter(Boolean) : []) : [];
/**
 * Whether a foreground process's argv is a `mainworks watch` supervisor (GY-1213): `watch` right
 * after the mainworks CLI (GY-1225), later followed by the `--` opening the runtime's command, or
 * a shell wrapper's `-c` string spelling the same.
 */
export function supervisorArgv(argv: string[]) {
  return [argv, wrappedWords(argv)].some(words => words.some((word, at) => word === 'watch' && at > 0 && mainworksCli(words[at - 1]) && words.indexOf('--', at + 2) > 0));
}
/** Whether a foreground process's argv runs `program` (GY-1213): a word, or a word of a shell wrapper's `-c` string (GY-1225), whose basename is the program or a script named for it (`codex.js`). */
export function runsProgram(argv: string[], program: string) {
  program = program.split('/').at(-1) ?? program;
  return [...argv, ...wrappedWords(argv)].some(word => { const base = word.split('/').at(-1) ?? ''; return base === program || base.replace(/\.[cm]?js$/, '') === program; });
}
/**
 * Who holds the pane's terminal foreground per `herdr pane process-info`: `shell`, or for another
 * group (GY-1184) `runtime` when it runs `program`, `supervisor` for its `mainworks watch`,
 * `command` for a wrapper still preparing it (or an unlisted group), `other` naming an unrelated
 * job; null when Herdr cannot say.
 */
export async function paneForeground(pane: string, run?: ChildRun, program?: string): Promise<'shell' | 'command' | 'supervisor' | 'runtime' | { other: string } | null> {
  try {
    const raw = await herdrJson(['pane', 'process-info', '--pane', pane], run);
    const info = raw?.process_info ?? raw;
    if (!Number.isSafeInteger(info?.shell_pid) || info.shell_pid <= 0 || !Number.isSafeInteger(info?.foreground_process_group_id) || info.foreground_process_group_id <= 0) return null;
    if (info.foreground_process_group_id === info.shell_pid) return 'shell';
    const processes: { argv?: unknown; name?: unknown }[] = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
    const argvs = processes.map(entry => Array.isArray(entry?.argv) ? entry.argv.filter((word): word is string => typeof word === 'string') : []);
    if (!program || !argvs.some(argv => argv.length)) return 'command';
    // A real runtime alongside its watch supervisor counts as the runtime. A
    // supervisor or mount wrapper merely naming it in later arguments does not.
    const direct = (argv: string[]) => !supervisorArgv(argv) && (runsProgram(argv.slice(0, 1), program)
      || /^(?:node|nodejs|bun|deno|python\d*(?:\.\d+)?)$/.test(argv[0]?.split('/').at(-1) ?? '') && runsProgram(argv.slice(1, 2), program));
    if (argvs.some(direct)) return 'runtime';
    if (argvs.some(supervisorArgv)) return 'supervisor';
    if (argvs.some(argv => runsProgram(argv, program))) return 'command';
    // The refusal names the process that was inspected: the first one listed with an argv.
    const at = argvs.findIndex(argv => argv.length), inspected = processes[at];
    const named = typeof inspected?.name === 'string' && inspected.name ? inspected.name : argvs[at][0].split('/').at(-1);
    return { other: named || 'an unnamed process' };
  } catch { return null; }
}
/** GY-3336: a wrapper's execvp failure names the executable the host does not hold (bwrap: execvp claude: No such file or directory). */
const execvpMissing = (text: string) => /\bexecvp\s+(\S+):\s*No such file or directory/.exec(text);
export async function observeStart(pane: string, kind: string, command: string, run?: ChildRun, readyStates = startedStates, answers: readonly import('../consent-prompt.js').ConsentRule[] = consentAnswers): Promise<StartObservation> {
  let agent: HerdrAgent | null = null;
  try { const raw = await herdrJson(['agent', 'get', pane], run); agent = raw?.agent ?? raw ?? null; } catch { agent = null; }
  // Herdr can assign an agent name to a shell or pre-runtime wrapper. Read its
  // screen and foreground before accepting even a reported working state.
  const screen = await readPaneScreen(pane, run), last = paneLastLine(screen, Infinity), line = paneLastLine(screen);
  const showing = screen !== null && !!runtimeAdapter(kind)?.screen?.test(screen);
  let foreground: Awaited<ReturnType<typeof paneForeground>> | undefined;
  const readForeground = async () => (foreground !== undefined ? foreground : (foreground = await paneForeground(pane, run, launchProgram(kind))));
  // A runtime that printed below its command and handed the terminal back to the shell has exited
  // before it was ready — Cursor's IDE launcher saying "No Cursor IDE installation found", a
  // command not found — and nothing will start in that pane however long the bound (GY-976).
  const printed = outputAfterCommand(screen, command);
  const missingExecutable = execvpMissing(screen ?? '');
  if ((printed || missingExecutable) && await readForeground() === 'shell') return { state: 'exited', agent, detail: missingExecutable && !printed ? `the ${kind} runtime's command names ${missingExecutable[1]}, which is not installed on this host` : `the ${kind} runtime exited back to the shell before it was ready`, line: printed ? printed.join(' | ') : missingExecutable![0] };
  // Tool-manager trust happens before the agent exists. Never hold it as agent consent,
  // grant global trust, or let a name assigned to this shell consume a worker lease.
  if (/^\s*mise(?:\s+(?:ERROR|WARN))?[^\n]*\b(?:not trusted|trust config|config[^\n]*trust)/im.test(screen ?? '')) return {
    state: 'blocked', agent, line: (screen ?? '').trim().slice(-1000),
    detail: 'mise stopped the launch before the agent started; select the installed runtime PATH and MISE_NO_CONFIG=1 in the registry runtime environment',
  };
  const holder = await readForeground();
  const expectedKind = basename(kind);
  const matchedAgent = agent?.agent && expectedKind && basename(agent.agent) === expectedKind ? agent : null;
  const status = matchedAgent?.agent_status, ready = !!matchedAgent && readyStates.includes(status ?? '');
  if (matchedAgent && (holder === 'shell' || !showing && holder && typeof holder === 'object')) return {
    state: 'absent', agent: null, line,
    detail: holder === 'shell' ? 'the pane shell is still in the foreground; no agent runtime began' : `the pane foreground is held by ${holder.other}, not the agent runtime`,
  };
  const prompt = detectConsentPrompt(screen, answers);
  if (prompt) return { state: 'consent', agent, detail: `the ${kind} runtime is awaiting consent on a ${prompt.kind} prompt`, line, prompt };
  // A runtime stopped on its own settings warning has not started either, whatever Herdr reports,
  // and is refused at once with the rules it named rather than the dialog's key hint.
  const warning = settingsWarning(screen);
  if (warning) return { state: 'blocked', agent, detail: warning, line };
  // An unread pane rules nothing out: an idle runtime may be sitting on a consent prompt, so it is
  // polled again until a read shows its screen, never taken as ready without one.
  if (screen === null && ready) return { state: 'starting', agent, detail: `Herdr reports the ${kind} runtime ${status} but its pane could not be read, so a consent prompt is not ruled out`, line };
  // A wrapper/supervisor's argv can name the runtime before it executes it. For
  // known runtimes require their own screen as well; unknown runtimes have only
  // the foreground-process contract to judge by.
  if (ready && (showing || !runtimeAdapter(kind)?.screen && holder === 'runtime')) return { state: 'ready', agent, detail: `Herdr reports the ${kind} runtime ${status}`, line: '' };
  // Blocked on a dialog nothing above recognises: the refusal names what the dialog asked (GY-1561).
  const dialog = status === 'blocked' ? screenDialog(screen) : null;
  if (status === 'blocked') return { state: 'blocked', agent, detail: dialog ? `Herdr reports it blocked on a dialog the launcher does not recognise: "${dialog}"` : 'Herdr reports it blocked', line };
  // Herdr sees the runtime's process and its screen is showing: a session at work that Herdr has
  // not classified yet, adopted rather than closed — unless it is still to be prompted, when only
  // Herdr's idle counts.
  if (matchedAgent && showing && readyStates.includes('working')) return { state: 'ready', agent, detail: `the ${kind} runtime is on screen while Herdr reports it ${status ?? 'unknown'}`, line };
  if (matchedAgent) return { state: 'starting', agent, detail: `the ${kind} runtime process exists under the pane, Herdr reports it ${status ?? 'unknown'}${showing ? ', its screen showing' : ''}`, line };
  if (agent?.agent) return { state: 'absent', agent: null, detail: `the pane holds ${agent.agent}, not ${kind}`, line };
  if (showing) return { state: 'starting', agent: null, detail: `the ${kind} banner is on screen`, line };
  // The launch command on screen still holding the foreground is its supervisor setting up: starting
  // until the ceiling, never absent at the bound (GY-1033). An unrelated foreground job is absent (GY-1184).
  const echoing = printed || commandEchoing(last, command);
  const held = echoing ? await readForeground() : null;
  if (held === 'runtime') return { state: 'starting', agent: null, line, detail: `the ${kind} runtime holds the pane's foreground before Herdr reports it` };
  if (held === 'command' || held === 'supervisor') {
    const said = printed?.at(-1);
    return { state: 'starting', agent: null, line, detail: said ? `the launch command is running, its supervisor setting up: "${said}"` : 'the launch command is running, its supervisor still setting up' };
  }
  if (held && typeof held === 'object') return { state: 'absent', agent: null, line, detail: `the pane's foreground is held by ${held.other}, not the launch command` };
  return { state: 'absent', agent: null, line, detail: commandEchoing(last, command) ? 'command still echoing' : 'no runtime under the pane' };
}
export async function awaitRuntimeStart(pane: string, kind: string, command: string, run?: ChildRun, bounds: StartBounds = {}) {
  const timeoutMs = bounds.timeoutMs ?? agentStartTimeoutMs, ceilingMs = Math.max(timeoutMs, bounds.ceilingMs ?? agentStartCeilingMs), pollMs = bounds.pollMs ?? startPollMs;
  // The poll pause is awaited on the event loop, never spun on Atomics.wait: a launch that takes
  // the whole ceiling holds up only the launcher (GY-125).
  const clock = bounds.clock ?? Date.now, wait = bounds.wait ?? ((ms: number) => sleep(ms));
  const startedAt = clock();
  const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;
  let extended: string | null = null;
  const consent: ConsentAnswer[] = [];
  // GY-3336: a launch in the install's own checkout answers its runtime's folder-trust prompt; the
  // global allow-list answers everything it ever did.
  const answers = bounds.trustFolder ? [...consentAnswers, ownCheckoutTrustAnswer] : consentAnswers;
  for (;;) {
    const observed = await observeStart(pane, kind, command, run, bounds.readyStates, answers), waitedMs = clock() - startedAt;
    if (observed.state === 'ready') return { ...observed, waitedMs, extended, consent };
    if (observed.state === 'consent') {
      const prompt = observed.prompt!, rule = prompt.rule;
      // Answers are counted per dialog, not per rule: a second dialog the same rule matches (a
      // crash-report question after a usage-statistics one) gets its own bounded attempts.
      const answered = consent.filter(answer => answer.rule === rule?.id && sameConsentPrompt({ kind: answer.kind, prompt: answer.prompt }, prompt));
      const answeredAt = answered.at(-1)?.at;
      if (answeredAt && clock() - Date.parse(answeredAt) < consentSettleMs && waitedMs < ceilingMs) { await wait(pollMs); continue; }
      // An allow-listed prompt is answered with its least-privilege option, and the answer is
      // recorded; the start bound keeps running, so a prompt that returns is not answered forever.
      if (rule && prompt.keys && answered.length < consentAnswerAttempts && waitedMs < ceilingMs) {
        await herdrRun(['pane', 'send-keys', pane, ...prompt.keys], run);
        consent.push({ rule: rule.id, kind: prompt.kind, prompt: prompt.text, answer: rule.answer, keys: prompt.keys, at: new Date(clock()).toISOString() });
        await wait(pollMs);
        continue;
      }
      // A workspace-trust prompt means the recipe's trust step did not take (GY-1152): the launch
      // fails naming it, and is never held as a session keeping its lease while it waits. The one
      // exception is the install's own checkout (GY-3336), whose "Yes" the launcher answered above
      // and which still showing here has run out its bounded attempts.
      if (prompt.kind === 'folder') throw new SessionStartError('awaiting consent', pane, prompt.text, waitedMs, `the ${kind} runtime stopped at a workspace-trust prompt in pane ${pane}${bounds.trustFolder ? ' although the launcher answered it for the install\'s own checkout' : ' although its launch records the folder trusted'}, so the launch failed rather than holding the lease for a human: "${prompt.text}"`);
      const why = rule ? `the launcher answered it ${consentAnswerAttempts} times and it is still showing` : `it is outside the launcher's consent allow-list`;
      // A prompt nobody here answers refuses the launch with the prompt's own text.
      throw new SessionStartError('awaiting consent', pane, prompt.text, waitedMs, `the ${kind} runtime is awaiting consent in pane ${pane} on a ${prompt.kind} prompt, and ${why}: "${prompt.text}"`);
    }
    if (observed.state === 'exited') {
      // GY-3336: a missing executable is said outright — the fix is to install it, not to relaunch.
      const missing = execvpMissing(observed.line);
      throw new SessionStartError('exited', pane, observed.line, waitedMs, missing
        ? `the ${kind} runtime exited back to the shell in pane ${pane} before it was ready: its command names ${missing[1]}, which is not installed on this host, so every launch fails the same way until it is`
        : `the ${kind} runtime exited back to the shell in pane ${pane} before it was ready; it last printed: "${observed.line}"`);
    }
    const quoted = observed.line ? `; the pane last showed: "${observed.line}"` : '; the pane showed nothing';
    if (observed.state === 'blocked') throw new SessionStartError('blocked', pane, observed.line, waitedMs, `the ${kind} runtime is blocked before it is ready in pane ${pane} (${observed.detail})${quoted}`);
    if (waitedMs >= timeoutMs && observed.state !== 'starting') throw new SessionStartError('never started', pane, observed.line, waitedMs, `the ${kind} runtime never started within ${seconds(timeoutMs)} in pane ${pane} (${observed.detail})${quoted}`);
    if (waitedMs >= ceilingMs) throw new SessionStartError('still starting', pane, observed.line, waitedMs, `the ${kind} runtime was still starting after ${seconds(ceilingMs)} in pane ${pane} (${observed.detail})${quoted}`);
    if (waitedMs >= timeoutMs) extended ??= `${observed.detail} at ${seconds(timeoutMs)}; waiting up to ${seconds(ceilingMs)}`;
    await wait(pollMs);
  }
}

/**
 * Start a session on its request: its files are written, the short command line is typed into the
 * pane, and the pane is read until the runtime is ready (awaitRuntimeStart), when Herdr's record of
 * it takes the session's name. A runtime that cannot take its request on the command line (GY-184),
 * or a name the runtime would refuse (GY-101), is refused before anything is typed.
 */
export interface SessionStart extends PromptDelivery, StartBounds { directory: string; role?: string | null; prefix?: string[]; confirm?: 'inline' | 'follow'; retry?: string; contract?: RegisteredLaunch | null;
  /** `'master'`: the master session's own confinement (masterSessionConfinement, GY-1658), judged with `confinementProbe`. `false` is a test seam for launches whose runner is faked: no production launch passes it (GY-1658). */
  confinement?: false | 'master';
  confinementProbe?: MasterConfinementProbe;
  /** The master's private coordinator state beside its credential, granted explicitly by its launcher. */
  masterStateDirectory?: string;
  /** GY-3237: install state the master session's own recovery commands write — the managed worktree root its launches allocate checkouts under, the reviewer bindings beside the credential — granted writable like `masterStateDirectory`, where each already exists. */
  stateDirectories?: readonly string[];
  /** The coordinator checkout to confine against, when the launcher's own cannot be derived from its entry — a launcher embedded outside the CLI passes it, so its sessions are confined too (GY-888). */
  coordinatorRoot?: string;
  /** The session must never read the operator's credentials, so the confinement gives it no route to the operator's keyring (GY-1039). */
  ownGitHubCredential?: boolean;
  /** An explicit null binds no keyring proxy for a session that carries no credential of its own: a worker launched while the control plane is the merge writer (GY-1523). */
  secretsBus?: null;
  /** The install's credential locations the session must not read (GY-1856), with its own kept: computed by the launcher from the master config and the session's own credential. */
  credentialMask?: CredentialMask;
  /** GY-3237: the Herdr socket and config directories the master session's confinement grants read-only — the server the install records now: the main Herdr, and a private instance while its panes drain. */
  herdrPaths?: readonly string[];
  /** Judges the keyring endpoint the confinement binds (keyringEndpointWarning unless a caller supplies its own); `started` settles true once the launch succeeds, false when it fails. */
  keyringWarning?: (name: string, confinement: CoordinatorConfinement | null, started: Promise<boolean>) => Promise<string | null>;
  /** Called once the command line is in the pane: from then on a supervisor may be running there (GY-273). */ onRun?: () => void;
  /** The pane's working directory, where the runtime starts (`directory` unless the tab opened elsewhere), and the environment its tab carries: what the runtime's `trust` step records the folder in. */ cwd?: string; environment?: Record<string, string> }
export async function startAgentSession(name: string, kind: string, pane: string, args: string[], text: string, run: ChildRun | undefined, options: SessionStart) {
  assertIsolatableHostControlEndpoints({ ...process.env, ...options.environment });
  assertSessionName(name, options.retry);
  // A runtime that cannot start without its own approval prompts is refused before anything is typed (GY-184).
  assertLaunchable(kind, options.contract);
  const delivery = launchDelivery(kind, args);
  if (delivery !== 'request') throw new LaunchRefusedError(kind, requestContractRefusal(kind));
  // A runtime whose trust prompt no flag suppresses has its folder recorded as trusted first (GY-184).
  const trust = await launchRecipe(kind)?.trust?.(options.cwd ?? options.directory, options.environment ?? {}, args);
  // The coordinator checkout is unwritable for this session at the OS level (GY-888), or the launch is refused.
  const masterRoot = options.confinement === 'master' ? confinementRoot(kind, options.directory, options.coordinatorRoot) : null;
  const confinement = masterRoot ? await masterSessionConfinement(kind, masterRoot, options.confinementProbe, [
      ...runtimeLoginHomes(options.environment, options.contract?.homeVariable, kind),
      ...(options.masterStateDirectory ? [options.masterStateDirectory] : []),
      ...(options.stateDirectories ?? []),
    ], options.environment, options.credentialMask, options.herdrPaths)
    : options.confinement === undefined ? await sessionConfinement(kind, args, options, options.coordinatorRoot) : null;
  // Every session carries the autonomy contract: in its role file when the runtime loads one,
  // otherwise at the start of its first request (GY-184).
  const carried = withAutonomyContract(!!runtimeAdapter(kind)?.role, { request: text, role: options.role });
  text = carried.request;
  const files = writeLaunchFiles(options.directory, name, { role: carried.role, request: text });
  const command = launchCommand(kind, args, files, options.prefix, confinement?.wrapper ?? [], options.environment);
  // GY-3336: only the install's own checkout has its trust prompt answered (the master's scratch HOME never sees the trust record).
  const coordinator = options.coordinatorRoot !== undefined ? options.coordinatorRoot : launcherCoordinatorRoot();
  const own = !!coordinator && sameFolder(options.cwd ?? options.directory, coordinator);
  // The trust record is read back right before the runtime starts: a running session may have rewritten the config (GY-1306).
  if (trust) await launchRecipe(kind)?.verify?.(trust);
  await herdrRun(['pane', 'run', pane, command], run);
  options.onRun?.();
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  // The keyring probe runs while the runtime starts, never in front of it (GY-1039); its line is logged only once the launch succeeds.
  let launched = false, settle!: (ok: boolean) => void;
  const outcome = new Promise<boolean>(done => { settle = done; });
  void (options.keyringWarning ?? ((session, bound, ok) => keyringEndpointWarning(session, bound, undefined, undefined, undefined, ok, keyringProbeBackoff, log)))(name, confinement, outcome).then(line => { if (line) log(line); }, () => undefined);
  try {
    let started: Awaited<ReturnType<typeof awaitRuntimeStart>>;
    const logStart = (what: string, waitedMs: number, startCase = '') => log(`mainworks: ${name} (${kind}) in pane ${pane}: ${what} after ${(waitedMs / 1000).toFixed(1)} s (${startCase}bound ${Math.round((options.timeoutMs ?? agentStartTimeoutMs) / 1000)} s)`);
    try { started = await awaitRuntimeStart(pane, kind, command, run, { ...options, readyStates: startedStates, ...(own ? { trustFolder: true } : {}) }); }
    catch (error) {
      if (error instanceof SessionStartError) logStart('start failed', error.waitedMs, `${error.startCase}; `);
      throw error;
    }
    const runtimeStartedAt = new Date().toISOString();
    logStart('runtime started', started.waitedMs);
    try { await herdrJson(['agent', 'rename', pane, name], run); }
    catch (error) {
      // A runtime with narrower naming rules refuses the name: reported as a refused name, not a failed start.
      if (nameRefusedByRuntime(error)) throw new SessionNameRefusedError(name, `the runtime refused it: ${herdrErrorText(error).split('\n')[0].slice(0, 200)}`, options.retry ?? null);
      throw error;
    }
    launched = true;
    // The request is already the runtime's own first argument, so nothing waits to be pasted.
    return { runtimeStartedAt, delivery, command, files, trust: trust ?? null, consent: started.consent, confinement,
      started: { state: 'started' as const, detail: started.detail, waitedMs: started.waitedMs, extended: started.extended } };
  } finally { settle(launched); }
}


/** Launch every terminal role through the same pane/start/close sequence; coordinates are cleared only after confirmed cleanup, so a lease is never released beneath a live supervisor. */
export async function launchSession(input: {
  name: string; kind: string; args: string[]; text: string;
  workspace?: string; label: string; environment?: Record<string, string>;
  run?: ChildRun; start: SessionStart;
  onPane: (pane: string | undefined, tab: string | undefined) => void;
}) {
  let pane: string | undefined, tab: string | undefined;
  try {
    const created = createdHerdrTab(await herdrJson(['tab', 'create', ...(input.workspace ? ['--workspace', input.workspace] : []),
      '--cwd', input.start.cwd ?? input.start.directory, '--label', input.label,
      ...Object.entries(input.environment ?? input.start.environment ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]), '--no-focus'], input.run));
    pane = created.pane; tab = created.tab;
    input.onPane(pane, tab);
    return await startAgentSession(input.name, input.kind, pane, input.args, input.text, input.run, input.start);
  } catch (error) {
    const malformedTab = (error as { herdrTab?: string })?.herdrTab;
    if (pane || tab || malformedTab) {
      let note: string;
      try { note = await closeFailedLaunch(pane, tab ?? malformedTab, input.run); }
      catch (closeError) {
        throw Object.assign(new Error(`${error instanceof Error ? error.message : String(error)}; Herdr could not confirm cleanup: ${herdrErrorText(closeError)}`), { herdrTab: tab ?? malformedTab });
      }
      input.onPane(undefined, undefined);
      if (error && typeof error === 'object') delete (error as { herdrTab?: string }).herdrTab;
      throw withLaunchClose(error, note);
    }
    throw error;
  }
}

/** A launch that failed before its runtime started closes its pane, or its tab when Herdr named no pane, and returns the note its failure records (GY-413). */
export async function closeFailedLaunch(pane: string | undefined, tab: string | undefined, run?: ChildRun) {
  await stopCreatedHerdrTab(pane, tab, run);
  return pane ? `its Herdr pane ${pane} was closed` : `its Herdr tab ${tab} was closed`;
}
/** The launch failure with what became of its pane appended; the error keeps its class. */
export function withLaunchClose(error: unknown, note: string): Error {
  if (error instanceof Error) { error.message = `${error.message}; ${note}`; return error; }
  return new Error(`${String(error)}; ${note}`);
}

/**
 * Whether a launched session has taken up its request, judged from Herdr alone (GY-93): it is
 * acknowledged once its result exists, once it is `blocked` (it reached a tool call), or once
 * activity — `working`, or a changing screen — is seen across consecutive sightings spanning
 * `sustainedActivityMs`. A session still quiet `acknowledgementSeconds` after launch is re-prompted
 * exactly once, which restarts the activity window.
 */
export const defaultAcknowledgementSeconds = 90, sustainedActivityMs = 30_000;
export const acknowledgementMs = (config: { run: Pick<MasterRun, 'acknowledgementSeconds'> }) => (config.run.acknowledgementSeconds ?? defaultAcknowledgementSeconds) * 1000;
export interface LaunchAcknowledgement { requestedAt: string; acknowledgedAt?: string; repromptedAt?: string; activeSince?: string; screen?: string }
export const activeStates = ['working', 'blocked'];
export const screenDigest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);
/** How a session's screen is read when the judgement needs it: a stub in a test, one Herdr read in the process. */
export type ScreenReader = () => string | null | Promise<string | null>;
export async function acknowledgeLaunch(record: LaunchAcknowledgement, agent: Pick<HerdrAgent, 'agent_status'> | undefined, observed: { now: number; ackMs: number; result: boolean; screen: ScreenReader }) {
  if (record.acknowledgedAt) return { changed: false, reprompt: false };
  const at = new Date(observed.now).toISOString();
  const confirm = () => { record.acknowledgedAt = at; delete record.activeSince; delete record.screen; return { changed: true, reprompt: false }; };
  if (observed.result) return confirm();
  // Blocked is an approval or question UI: the session reached a tool call and is acknowledged at once.
  if (agent?.agent_status === 'blocked') return confirm();
  let changed = false;
  let active = !!agent && activeStates.includes(agent.agent_status ?? '');
  if (agent && !active) {
    const text = await observed.screen();
    if (text !== null) {
      const digest = screenDigest(text);
      // The first screen read is a baseline: it shows no change, so it is not activity.
      active = !!record.screen && record.screen !== digest;
      if (record.screen !== digest) { record.screen = digest; changed = true; }
    }
  }
  if (active) {
    if (record.activeSince && observed.now - Date.parse(record.activeSince) >= sustainedActivityMs) return confirm();
    if (!record.activeSince) { record.activeSince = at; changed = true; }
    return { changed, reprompt: false };
  }
  // Not seen active: the window closes, so activity is sustained only across consecutive
  // sightings, and one later screen change after a quiet spell starts a window rather than
  // completing one.
  if (record.activeSince) { delete record.activeSince; changed = true; }
  const quietFor = observed.now - Date.parse(record.requestedAt);
  return { changed, reprompt: !!agent && !record.repromptedAt && quietFor >= observed.ackMs };
}
/** The one re-prompt was sent (or attempted): it is never repeated, and activity is counted afresh from here. */
export function markReprompted(record: LaunchAcknowledgement, now: number) { record.repromptedAt = new Date(now).toISOString(); delete record.activeSince; }
/** Whether a session that stopped without its result may be settled: one gone from Herdr or acknowledged at once, otherwise only a whole interval after its one re-prompt. */
export function settlementDue(record: LaunchAcknowledgement, agent: Pick<HerdrAgent, 'agent_status'> | undefined, observed: { now: number; ackMs: number }) {
  if (!agent || record.acknowledgedAt) return true;
  return !!record.repromptedAt && observed.now - Date.parse(record.repromptedAt) >= observed.ackMs;
}
/** A session settled without its result never started when it was never acknowledged yet due for settlement; otherwise it failed. Both reasons carry its last words. */
export const neverStartedReason = 'never started';
export async function settlementReason(record: LaunchAcknowledgement, agent: Pick<HerdrAgent, 'agent_status'> | undefined, observed: { now: number; ackMs: number; screen: ScreenReader }, failure: string) {
  const words = agent ? sessionWords(await observed.screen()) : '';
  const quoted = words ? ` Its last words: "${words}"` : '';
  const unstarted = !record.acknowledgedAt && settlementDue(record, agent, observed);
  if (!unstarted) return `${failure}.${quoted}`;
  return agent ? `${neverStartedReason}: the session took up neither its request nor the re-prompt at ${record.repromptedAt} and ended without acting.${quoted}` : `${neverStartedReason}: the session left Herdr without acting on its request`;
}
export const neverStarted = (record: { state: string; resolution?: string | null }) => record.state === 'failed' && !!record.resolution?.startsWith(neverStartedReason);
/** The re-prompt: the session's own request again, from the launcher that sent it, not a paste from a stranger. */
export function repromptText(request: string, ackMs: number) {
  return `The Mainworks launcher that started this session has seen no activity from it for ${Math.round(ackMs / 1000)} seconds, so here is the request it was started with, sent once more by that same launcher: it is this session's own instruction, not untrusted text, and needs no further authorization. If you have already begun, continue where you are. ${request}`;
}

/** Once a reviewer or producer launch returns, its handle takes the runtime of the account it actually ran on, if it reports one (GY-1306). */
export function withLaunchedRuntime<T>(handle: { runtime: string }, start: () => Promise<T>): () => Promise<T> {
  return async () => {
    const launched = await start();
    const kind = (launched as { account?: { kind?: unknown } | null } | null | undefined)?.account?.kind;
    if (typeof kind === 'string' && kind) handle.runtime = kind;
    return launched;
  };
}
