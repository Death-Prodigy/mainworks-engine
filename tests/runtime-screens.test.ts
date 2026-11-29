import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { HeadlessExec } from '../src/headless-session.js';
import { fileURLToPath } from 'node:url';
import { accountStartFailurePath, clearAccountStartFailures, readAccountStartFailures } from '../src/master/dispatch.js';
import { atomicPrivateWrite, loadMasterConfig, setupMaster } from '../src/master/config.js';
import { awaitRuntimeStart, observeStart, SessionStartError } from '../src/master/launch.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { type HerdrAgent } from '../src/master/herdr.js';
import { type WorkerProfile } from '../src/master/profiles.js';
import { runtimeAdapter } from '../src/master/runtimes.js';
const opencodeScreen = runtimeAdapter('opencode')!.screen!;
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, proposedRuntimes, type AgentRegistry, type FleetSession } from '../src/model/registry.js';
import type { FleetClient, FleetProbe } from '../src/fleet.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
// Time-bomb allowance (GY-1694): the 2026-09-25 `clock` is the ScreenPane's virtual start clock, advanced only by wait() and handed via bounds(); Date.now()/new Date() stamp the credential expiry and the dispatch observedAt.

// GY-417: a runtime's start is judged from the runtime's own screen, and a launch whose preferred
// account's runtime never starts is visible in the fallback it made. OpenCode 1.18's start screen
// never prints the capitalized word the old check waited for, so every OpenCode launch timed out
// and silently fell back to a Claude account. One case per proof:
// unit:opencode-start-recognized, unit:start-failure-fallback-visible.

const at = '2026-09-25T18:00:00.000Z';
const clock = Date.parse(at);
const pane = 'w1V:pGY';
/** The launch command as the pane echoes it while the shell is typing or running it. */
const command = 'GY=/home/vish/code/project/.graphyard/launch/eng-oc; opencode --prompt "$(cat "$GY.request")"';
const echoLine = `vish@host ~/code/project ❯ ${command}`;

/** A Herdr pane whose answer at each moment comes from a timeline, on a virtual clock. */
class ScreenPane {
  calls: string[][] = [];
  now = clock;
  typed: string | null = null;
  renamed: string | null = null;
  constructor(private timeline: (elapsedMs: number) => { agent?: Partial<HerdrAgent> | null; screen?: string }) {}
  wait = (ms: number) => { this.now += ms; };
  bounds() { return { clock: () => this.now, wait: this.wait }; }
  run = (_command: string, args: string[]): string => {
    this.calls.push(args);
    const json = (result: unknown) => JSON.stringify({ result });
    const shown = this.timeline(this.now - clock);
    if (args[0] === 'pane' && args[1] === 'read') return shown.screen ?? '';
    if (args[0] === 'agent' && args[1] === 'get') return shown.agent ? json({ agent: { pane_id: args[2], ...shown.agent } }) : JSON.stringify({ error: { code: 'agent_not_found', message: `agent target ${args[2]} not found` } });
    if (args[0] === 'agent' && args[1] === 'rename') { this.renamed = args[3]; return json({ agent: shown.agent }); }
    return json({});
  };
}

test('unit:opencode-start-recognized — the start check matches OpenCode 1.18\'s own start screen (its input prompt and tab agents hint bar), never the echoed launch command, which also holds the lowercase word', async () => {
  // The recorded screen: captured from OpenCode 1.18.32 in a pseudo-terminal, exactly as
  // `herdr pane read` returns it. It holds no capitalized "OpenCode" anywhere.
  const screen = await readFile(fileURLToPath(new URL('fixtures/opencode-1.18-start-screen.txt', import.meta.url)), 'utf8');
  assert.equal(/\bOpenCode\b/.test(screen), false, 'the recorded 1.18 screen never prints the word the old check waited for');
  assert.equal(opencodeScreen.test(screen), true, 'the start check recognizes the recorded screen');
  assert.equal(opencodeScreen.test(echoLine), false, 'the echoed launch command is not a start screen');
  assert.equal(opencodeScreen.test('❯ '), false, 'a bare shell prompt is not a start screen');
  assert.equal(opencodeScreen.test('▄▄▀▀ welcome ▀▀▄▄\nctrl+r to search history\n❯ '), false, 'a MOTD drawn in block characters or a shell\'s ctrl+ hint is not a start screen');

  // The case every OpenCode launch died in: Herdr sees the runtime's process but has not classified
  // it, and the TUI is on screen — the session is adopted as started at once.
  const started = new ScreenPane(() => ({ agent: { agent: 'opencode', agent_status: 'unknown' }, screen }));
  const adopted = await observeStart(pane, 'opencode', command, started.run);
  assert.equal(adopted.state, 'ready');
  assert.equal(adopted.detail, 'the opencode runtime is on screen while Herdr reports it unknown');
  const waited = await awaitRuntimeStart(pane, 'opencode', command, started.run, started.bounds());
  assert.equal(waited.state, 'ready'); assert.equal(waited.waitedMs, 0);

  // The banner alone, before Herdr sees a process, is a runtime starting — the screen check is what
  // sees it, and the launcher keeps reading instead of refusing at the bound.
  const banner = new ScreenPane(() => ({ screen }));
  const starting = await observeStart(pane, 'opencode', command, banner.run);
  assert.equal(starting.state, 'starting');
  assert.equal(starting.detail, 'the opencode banner is on screen');

  // The echoed command alone — even with the runtime's process already under the pane — is never
  // taken for the runtime's screen.
  const echoing = new ScreenPane(() => ({ agent: { agent: 'opencode', agent_status: 'unknown' }, screen: `${echoLine}\n` }));
  const pending = await observeStart(pane, 'opencode', command, echoing.run);
  assert.equal(pending.state, 'starting');
  assert.equal(pending.detail.includes('its screen showing'), false, 'the echoed command does not count as the screen showing');
  // And with no process under the pane either, it is the old refusal, named as it always was.
  const bare = new ScreenPane(() => ({ screen: `${echoLine}\n` }));
  const absent = await observeStart(pane, 'opencode', command, bare.run);
  assert.equal(absent.state, 'absent');
  assert.equal(absent.detail, 'command still echoing');
  await assert.rejects(awaitRuntimeStart(pane, 'opencode', command, bare.run, bare.bounds()),
    (error: unknown) => error instanceof SessionStartError && error.startCase === 'never started' && error.message.includes('(command still echoing)'));
});

/** Headless worker runs (GY-3259): a runtime outside `healthy` exits at once saying it is not logged in; a healthy one runs on. */
function fallbackRuns(healthy: Set<string>) {
  const kinds: string[] = [];
  const exec: HeadlessExec = async (_command, args, options) => {
    const kind = basename(args[args.indexOf('--') + 1] ?? '');
    kinds.push(kind);
    if (healthy.has(kind)) return '';
    appendFileSync(join(options.run, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), stream: 'stderr', text: 'Not logged in · Please run /login' })}\n`);
    throw new Error('exited with code 1');
  };
  return { kinds, exec };
}

const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const item = workFixture({ id: 'work-499', key: 'GY-499', title: 'OpenCode sessions never count as started', type: 'bug', priority: 0,
  criteria: [{ id: 'AC-1', text: 'Start check', proofs: ['unit:opencode-start-recognized'] }], createdAt: at, updatedAt: at, stageEnteredAt: at }) as any;

/** A master with one OpenCode account and one Claude account, both logged in, and one launch profile naming them in that order. */
async function installed() {
  const root = await temporaryDirectory('runtime-screens'), credentials = await temporaryDirectory('runtime-screens-credentials');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/project.git'], { cwd: root });
  await setupMaster(root, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'w1V' }, coordinatorStatus as typeof fetch);
  const homes = await temporaryDirectory('runtime-screens-homes');
  const opencodeHome = join(homes, 'opencode-a');
  await mkdir(join(opencodeHome, 'opencode'), { recursive: true });
  await writeFile(join(opencodeHome, 'opencode/auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key: 'k' } }), { mode: 0o600 });
  const claudeHome = join(homes, 'claude-b');
  await mkdir(claudeHome, { recursive: true });
  await writeFile(join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'claude-b-token', refreshToken: 'r', expiresAt: Date.now() + 5 * 3_600_000, subscriptionType: 'max' } }), { mode: 0o600 });
  // The stubbed fallback starts no Claude process and trusts only this fixture's checkout.
  await writeFile(join(claudeHome, '.claude.json'), JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } } }));
  const credential = join(credentials, 'worker.token');
  await writeFile(credential, 'worker-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const config = await loadMasterConfig(root);
  await atomicPrivateWrite(join(root, '.graphyard/master.json'), { ...config,
    environments: [{ name: 'opencode-a', kind: 'opencode', home: opencodeHome }, { name: 'claude-b', kind: 'claude', home: claudeHome }] });
  const master = await loadMasterConfig(root);
  const profile: WorkerProfile = { name: 'opencode-primary', principal: 'graphyard-worker-1', agentName: 'eng-fallback', mode: 'launch', kind: 'opencode', credentialFile: credential, agentArgs: [], approvals: 'auto', environment: {}, accounts: ['opencode-a', 'claude-b'] };
  return { root, master, profile };
}

/**
 * GY-3030: the control-plane registry grants every launch. Its worker role names opencode-a, then
 * claude-b, and it honours the launch's `exclude`, so an account whose runtime failed to start is
 * passed over for the next one. Each dispatch takes a fresh registry: a launched session holds its
 * item's reservation until its work ends.
 */
function workerRegistry(host: string): FleetProbe {
  let registry: AgentRegistry = applyRegistryMutation(emptyRegistry(), 'apply', { runtimes: proposedRuntimes.filter(runtime => ['opencode', 'claude'].includes(runtime.name))
    .map(runtime => runtime.name === 'claude' ? { ...runtime, launch: { ...runtime.launch, args: [...runtime.launch.args, '--setting-sources', 'user'] } } : runtime),
    models: [{ name: 'glm', id: 'zai-coding-plan/glm-5' }, { name: 'opus', id: 'claude-opus-5' }],
    accounts: [{ name: 'opencode-a', runtime: 'opencode', model: 'glm', credential: { host, home: null } }, { name: 'claude-b', runtime: 'claude', model: 'opus', credential: { host, home: null } }],
    roles: [{ name: 'worker', accounts: ['opencode-a', 'claude-b'], concurrency: 4 }], reason: 'fixture' }, { actor: 'operator', at }).registry;
  const client: FleetClient = {
    document: async () => structuredClone(registry),
    select: async request => {
      const choice = chooseSession(registry, request, clock);
      if (!choice.account) return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision };
      const session: FleetSession = { id: `session-${registry.sessions.length + 1}`, role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name, host: request.host, work: request.work, principal: request.principal, group: request.group,
        selectedAt: at, selectedBy: 'master', reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null };
      registry = { ...registry, sessions: [...registry.sessions, session] };
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async (id, reason) => { registry = { ...registry, sessions: registry.sessions.map(session => session.id === id ? { ...session, endedAt: at, endReason: reason } : session) }; },
  };
  return { registry: client, quota: false, cacheMs: 0 };
}

test('unit:start-failure-fallback-visible — a launch whose preferred account\'s run exits at once falls back to the profile\'s next account and the dispatch record and master status name both; three consecutive failures raise one attention item naming the account and runtime', async () => {
  const { root, master, profile } = await installed();
  await clearAccountStartFailures(master, 'opencode-a');
  let claims = 0;
  const prepare = async () => ({ epoch: ++claims, path: join(root, `assigned-${claims}`), base: 'c'.repeat(40) });
  const release = async () => {};
  const dispatch = async (healthy: Set<string>) => {
    const pane = fallbackRuns(healthy);
    return { dispatched: await dispatchWork(root, item, profile, { allWork: [item], prepare, release, headless: pane.exec, probe: workerRegistry(master.hostId!) }), pane };
  };

  // The preferred account's runtime never comes up; the launch falls forward to the Claude account
  // and the dispatch record names both, in that order.
  const { dispatched, pane } = await dispatch(new Set(['claude']));
  assert.deepEqual(pane.kinds, ['opencode', 'claude'], 'the fallback launches the next account\'s runtime');
  assert.deepEqual(claims, 2, 'the fallback claims afresh, after the failed launch released its claim');
  assert.equal(dispatched.account!.environment, 'claude-b');
  assert.ok(dispatched.fallback!.note.startsWith('opencode-a failed to start: the opencode worker exited at once: Not logged in'), dispatched.fallback!.note);
  assert.ok(dispatched.fallback!.note.endsWith('; launched on claude-b'), dispatched.fallback!.note);
  assert.deepEqual(dispatched.fallback!.failed.map(failure => [failure.account, failure.kind]), [['opencode-a', 'opencode']]);

  // The account's consecutive failures are counted.
  assert.equal((await readAccountStartFailures(master))['opencode-a'].failures, 1);

  // A second, then a third launch on the same broken account.
  await (await dispatch(new Set(['claude']))).dispatched;
  assert.equal((await readAccountStartFailures(master))['opencode-a'].failures, 2);
  await (await dispatch(new Set(['claude']))).dispatched;
  const failures = await readAccountStartFailures(master);
  assert.equal(failures['opencode-a'].failures, 3);

  // A launch on the account that starts clears its run of failures.
  const healthy = await dispatch(new Set(['opencode']));
  assert.deepEqual(healthy.pane.kinds, ['opencode']);
  assert.equal(healthy.dispatched.fallback, null);
  assert.deepEqual(await readAccountStartFailures(master), {});

  // A profile whose every account failed to start says so instead of dying on the last one alone.
  const lone: WorkerProfile = { ...profile, name: 'opencode-only', accounts: ['opencode-a'] };
  const failing = fallbackRuns(new Set());
  await assert.rejects(dispatchWork(root, item, lone, { allWork: [item], prepare, release, headless: failing.exec, probe: workerRegistry(master.hostId!) }),
    (error: unknown) => error instanceof Error && error.message.startsWith('opencode-a failed to start: ')
      && error.message.endsWith('; launched on no named account; no further account of profile opencode-only to fall back to'));
  assert.ok(accountStartFailurePath(master).endsWith('.start-failures.json'), 'the start-failure ledger is kept beside the coordinator\'s other private launch state');
});

test('unit:start-failure-fallback-visible — a worker role the agent registry decides never relaunches the account whose runtime just failed to start: the dispatch ends once, naming it, and gives both registry sessions back', async () => {
  const { root, master, profile } = await installed();
  await clearAccountStartFailures(master, 'opencode-a');
  // The registry's worker role prefers opencode-a, then claude-b, and ignores the profile's own
  // `accounts`, which this profile does not list at all (docs/onboarding.md: `master registry role set worker …`).
  const host = master.hostId ?? 'unknown-host', context = { actor: 'operator', at };
  let registry: AgentRegistry = applyRegistryMutation(emptyRegistry(), 'apply', { runtimes: proposedRuntimes.filter(runtime => ['opencode', 'claude'].includes(runtime.name))
    .map(runtime => runtime.name === 'claude' ? { ...runtime, launch: { ...runtime.launch, args: [...runtime.launch.args, '--setting-sources', 'user'] } } : runtime),
    models: [{ name: 'glm', id: 'zai-coding-plan/glm-5' }, { name: 'opus', id: 'claude-opus-5' }],
    accounts: [{ name: 'opencode-a', runtime: 'opencode', model: 'glm', credential: { host, home: null } }, { name: 'claude-b', runtime: 'claude', model: 'opus', credential: { host, home: null } }],
    roles: [{ name: 'worker', accounts: ['opencode-a', 'claude-b'], concurrency: 4 }], reason: 'fixture' }, context).registry;
  const chosen: string[] = [], ended: [string, string][] = [];
  const client: FleetClient = {
    document: async () => structuredClone(registry),
    select: async request => {
      // A registry that predates the request's `exclude` (GY-1746) chooses the failed account again: the launcher's own guard still ends the dispatch.
      const choice = chooseSession(registry, { ...request, exclude: [] }, clock);
      if (!choice.account) return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision };
      const session: FleetSession = { id: `session-${chosen.length + 1}`, role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name, host: request.host, work: request.work, principal: request.principal, group: request.group,
        selectedAt: at, selectedBy: 'master', reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null };
      registry = { ...registry, sessions: [...registry.sessions, session] };
      chosen.push(choice.account.name);
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async (id, reason) => { ended.push([id, reason]); registry = { ...registry, sessions: registry.sessions.map(session => session.id === id ? { ...session, endedAt: at, endReason: reason } : session) }; },
  };
  const managed: WorkerProfile = { ...profile, name: 'registry-worker', accounts: undefined }, probe: FleetProbe = { registry: client };
  let claims = 0;
  const prepare = async () => ({ epoch: ++claims, path: join(root, `assigned-${claims}`), base: 'c'.repeat(40) });
  const pane = fallbackRuns(new Set(['claude']));
  await assert.rejects(dispatchWork(root, item, managed, { allWork: [item], prepare, release: async () => {}, headless: pane.exec, probe }),
    (error: unknown) => error instanceof Error && error.message.startsWith('opencode-a failed to start: the opencode worker exited at once')
      && error.message.endsWith('; the agent registry chose opencode-a again, so no further account of the worker role to fall back to'));
  assert.deepEqual(pane.kinds, ['opencode'], 'the runtime that never started is launched once, not again and again');
  assert.equal(claims, 1, 'nothing is claimed for the repeated choice');
  assert.deepEqual(chosen, ['opencode-a', 'opencode-a']);
  assert.deepEqual(ended.map(([id]) => id), ['session-1', 'session-2'], 'both registry sessions are given back at once');
  assert.ok(ended[1][1].includes('opencode-a already failed to start under this dispatch'), ended[1][1]);
  // The failure is counted like any other.
  assert.equal((await readAccountStartFailures(master))['opencode-a'].failures, 1);
});

