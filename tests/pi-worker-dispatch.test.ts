import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchWork } from '../src/master/dispatch.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { type WorkerProfile } from '../src/master/profiles.js';
import type { FleetClient } from '../src/fleet.js';
import { appendFileSync } from 'node:fs';
import type { HeadlessExec } from '../src/headless-session.js';
import { coordinatorConfinementRefusal } from '../src/master/confinement.js';
import { runtimeSandboxes, verifyWorkerSandbox, WorkerSandboxError } from '../src/worker-sandbox.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, proposedRuntimes, type AgentRegistry, type FleetSession } from '../src/model/registry.js';
import { foldObservations } from '../src/model/registry-sessions.js';
import { workFixture } from './helpers/work-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

/**
 * GY-1746: Pi is a first-class worker runtime. Its launch is confined as any runtime without a
 * sandbox of its own is, and dispatch tries Pi accounts first only for a normal risk named change
 * (GY-1772: judged from the paths its criteria and description name, never the path lane) on its first
 * two attempts; a sensitive named change, a third or later attempt and a role with no eligible Pi account go to the strong
 * runtimes, and an account that fails to start gives way to the next.
 */

const host = 'host-1';
function fleet(): AgentRegistry {
  const home = (name: string) => ({ host, home: `/homes/${name}` });
  return applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude' || runtime.name === 'codex' || runtime.name === 'pi'),
    models: [{ name: 'opus', id: 'claude-opus-5' }, { name: 'gpt', id: 'gpt-5' }, { name: 'glm', id: 'zai/glm-5.3' }],
    accounts: [{ name: 'claude-b', runtime: 'claude', model: 'opus', credential: home('claude-b') }, { name: 'codex-a', runtime: 'codex', model: 'gpt', credential: home('codex-a') },
      { name: 'pi-a', runtime: 'pi', model: 'glm', credential: home('pi-a') }, { name: 'pi-b', runtime: 'pi', model: 'glm', credential: home('pi-b') }],
    // The stored order names the strong accounts first: the preference, not the stored order, puts Pi ahead.
    roles: [{ name: 'worker', accounts: ['claude-b', 'pi-a', 'codex-a', 'pi-b'], concurrency: 4 }],
    reason: 'fixture',
  }, { actor: 'operator', at: new Date().toISOString() }).registry;
}
// Imported when a case runs, so a checkout without the rule fails the case rather than the file.
const { workerPreference } = await import('../src/model-boundary/worker-preference.js').then(module => module as unknown as { workerPreference?: (work: object, startFailures?: number) => 'fast' | 'strong' }).then(module => ({ workerPreference: module.workerPreference ?? (() => 'fast' as const) }));
const pick = (registry: AgentRegistry, work: object, exclude: string[] = []) =>
  chooseSession(registry, { role: 'worker', host, prefer: workerPreference(work, exclude.length), exclude } as never, Date.now());

test('unit:pi-worker-confined — the pi runtime is known to the worker sandbox and a Pi worker is probed behind the coordinator confinement; a host that cannot confine it refuses the launch', async () => {
  const pi = runtimeSandboxes.pi;
  assert.ok(pi, 'worker-sandbox.ts has an entry for pi');
  assert.equal(pi.mode(['--model', 'zai/glm-5.3']), null, 'pi restricts no writes itself');
  assert.deepEqual(pi.grant(['/worktree']), [], 'pi is granted no sandbox directories');

  // The probe runs inside the confinement words the launch carries, and a refusal names the path.
  const ran: string[][] = [];
  const confinement = ['bwrap', '--unshare-pid', '--'];
  verifyWorkerSandbox({ kind: 'pi', args: [], confinement }, '/worktree', ['/worktree'], (command, args) => { ran.push([command, ...args]); return 'writable\n'; });
  assert.deepEqual(ran[0].slice(0, 3), confinement, 'the Pi worker is probed behind the read-only-mount confinement');
  assert.throws(() => verifyWorkerSandbox({ kind: 'pi', args: [], confinement }, '/worktree', ['/worktree'], () => 'unwritable\t/worktree\tRead-only file system\n'), (error: unknown) => error instanceof WorkerSandboxError && error.runtime === 'pi' && error.path === '/worktree');

  // A host without the means to confine a runtime that has no sandbox of its own never starts it.
  const { root: base } = await gitRepo({ label: 'pi-confined' });
  const refusal = await coordinatorConfinementRefusal({ kind: 'pi', args: [], coordinatorRoot: base, sessionDirectory: join(base, 'worktree'), platform: 'linux', bwrap: null });
  assert.match(refusal ?? '', /A pi session cannot be launched .* never starts a session unconfined/s);
});

test('unit:pi-first-worker-order — a normal risk named change on its first two attempts is tried on Pi accounts first; a sensitive named change, a third or later attempt and a role with no eligible Pi account go to the strong accounts', () => {
  const registry = fleet();
  // GY-1772: the class of the paths the criteria name decides, not the lane; a low lane naming a sensitive path is strong, a high lane naming normal paths is fast.
  const names = (paths: string[]) => [{ text: `The change edits ${paths.join(' and ')}` }];
  const normal = names(['src/master/dispatch.ts', 'tests/pi-worker-dispatch.test.ts']), sensitive = names(['src/master/dispatch.ts', 'src/store/work-store.ts']);
  for (const lane of ['low', 'medium', 'high']) for (const reworkRounds of [0, 1]) {
    const choice = pick(registry, { lane, criteria: normal, pipeline: { reworkRounds } });
    assert.equal(choice.account?.name, 'pi-a', `lane ${lane}, normal named files, attempt ${reworkRounds + 1} goes to Pi`);
  }
  assert.equal(pick(registry, { lane: 'low', criteria: sensitive, pipeline: { reworkRounds: 0 } }).account?.name, 'claude-b', 'a sensitive named change goes to the strong accounts');
  assert.equal(pick(registry, { lane: 'low', pipeline: { reworkRounds: 0 } }).account?.name, 'claude-b', 'an item naming no files goes to the strong accounts');
  assert.equal(pick(registry, { lane: 'low', criteria: normal, pipeline: { reworkRounds: 2 } }).account?.name, 'claude-b', 'a third attempt goes to the strong accounts');
  assert.equal(pick(registry, { lane: 'medium', criteria: normal, pipeline: { reworkRounds: 4 } }).account?.name, 'claude-b');
  // Attempts that ended without a rework round (an expired or blocked epoch) count too: the third attempt goes to the strong accounts.
  const attempt = (end: string) => ({ epoch: 1, owner: 'w', end, claimedAt: '', endedAt: '' });
  assert.equal(pick(registry, { lane: 'low', criteria: normal, pipeline: { reworkRounds: 0, attempts: [attempt('expired'), attempt('blocked')] } }).account?.name, 'claude-b', 'two failed attempts leave the third on the strong accounts');
  assert.equal(pick(registry, { lane: 'low', criteria: normal, pipeline: { reworkRounds: 0, attempts: [attempt('expired')] } }).account?.name, 'pi-a', 'one earlier attempt leaves the second on Pi');

  // No eligible Pi account: the strong accounts take a normal first attempt, and nothing is refused.
  const withoutPi = structuredClone(registry);
  for (const account of withoutPi.accounts.filter(entry => entry.runtime === 'pi')) account.enabled = false;
  const fallback = pick(withoutPi, { lane: 'low', criteria: normal, pipeline: { reworkRounds: 0 } });
  assert.equal(fallback.account?.name, 'claude-b');
  assert.match(fallback.skipped.map(entry => entry.account).join(), /pi-a,pi-b/);

  // A strong item is held when no strong account is eligible: Pi never takes it.
  const strongSpent = structuredClone(registry);
  for (const account of strongSpent.accounts.filter(entry => entry.runtime !== 'pi')) account.enabled = false;
  const held = pick(strongSpent, { lane: 'low', criteria: sensitive, pipeline: { reworkRounds: 0 } });
  assert.equal(held.account, null, 'a sensitive item waits for a strong account instead of falling to Pi');
  // The attempt count the coordination view keeps (the view drops the pipeline) counts as attempts, and so do launches this dispatch already spent.
  assert.equal(pick(registry, { lane: 'low', criteria: normal, attemptCount: 2 }).account?.name, 'claude-b');
  assert.equal(pick(registry, { lane: 'low', criteria: normal, attemptCount: 1 }).account?.name, 'pi-a');
  assert.equal(workerPreference({ criteria: normal, attemptCount: 0 }, 2), 'strong', 'two failed Pi starts leave the third launch to the strong accounts');

  // Other roles keep their stored order whatever is preferred.
  registry.roles.push({ name: 'reviewer', accounts: ['claude-b', 'pi-a'], concurrency: 2 } as AgentRegistry['roles'][number]);
  assert.equal(chooseSession(registry, { role: 'reviewer', host, prefer: 'fast' }, Date.now()).account?.name, 'claude-b');
});

/** Headless worker runs where Pi stops at once on its provider's limit notice and every other runtime runs on (GY-3259). */
function runs() {
  const kinds: string[] = [];
  const exec: HeadlessExec = async (_command, args, options) => {
    const kind = basename(args[args.indexOf('--') + 1] ?? '');
    kinds.push(kind);
    if (kind !== 'pi') return '';
    appendFileSync(join(options.run, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), stream: 'stderr', text: 'Error: 429: {"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2030-10-17 08:27:35"}' })}\n`);
    throw new Error('exited with code 1');
  };
  return { kinds, exec };
}

test('unit:pi-launch-failure-falls-back — a Pi run that stops at once on its limit records the failure on the account and the same real dispatch launches the next account', async () => {
  // One marked parent holds the repository and the credentials, so the loop's reclaim pass sees one directory, not an empty-looking sibling.
  const holder = await temporaryDirectory('pi-dispatch'), root = join(holder, 'repository'), credentials = join(holder, 'credentials');
  await mkdir(credentials, { mode: 0o700 });
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const coordinatorStatus = (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch;
  await setupMaster(root, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url)), credentialDirectory: credentials, herdrWorkspace: 'w1V' }, coordinatorStatus);
  const master = await loadMasterConfig(root), hostId = master.hostId ?? 'unknown-host';
  // The worker's token lives beside, not inside, the coordinator's credential directory: the launcher sweeps the former.
  const workerDirectory = join(holder, 'worker-credentials'), credentialFile = join(workerDirectory, 'worker.token');
  await mkdir(workerDirectory, { mode: 0o700 });
  await writeFile(credentialFile, 'worker-token-'.padEnd(40, 'x'), { mode: 0o600 });
  await mkdir(join(root, 'assigned'), { recursive: true });
  const profile: WorkerProfile = { name: 'registry-worker', principal: 'graphyard-worker-1', agentName: 'eng-pi', mode: 'launch', kind: 'pi', credentialFile, agentArgs: [], approvals: 'auto', environment: {} };
  const item = workFixture({ id: 'work-1746', key: 'GY-1746', title: 'Pi first', priority: 1, lane: 'low', pipeline: { reworkRounds: 0, attempts: [] } as never,
    criteria: [{ id: 'AC-3', text: 'Fallback in src/master/dispatch.ts', proofs: ['unit:pi-launch-failure-falls-back'] }], createdAt: '', updatedAt: '', stageEnteredAt: '' }) as any;

  const dispatch = async (piAccounts = ['pi-a', 'pi-b']) => {
    const at = new Date().toISOString();
    await mkdir(dirname(master.credentialFile), { recursive: true });
    let registry: AgentRegistry = applyRegistryMutation(emptyRegistry(), 'apply', { runtimes: proposedRuntimes.filter(runtime => ['pi', 'claude'].includes(runtime.name)),
      models: [{ name: 'glm', id: 'zai/glm-5.3' }, { name: 'opus', id: 'claude-opus-5' }],
      accounts: [{ name: 'claude-b', runtime: 'claude', model: 'opus', credential: { host: hostId, home: null } }, ...piAccounts.map(name => ({ name, runtime: 'pi', model: 'glm', credential: { host: hostId, home: null } }))],
      roles: [{ name: 'worker', accounts: ['claude-b', ...piAccounts], concurrency: 4 }], reason: 'fixture' }, { actor: 'operator', at }).registry;
    const chosen: string[] = [], ended: string[] = [];
    const client: FleetClient = {
      document: async () => structuredClone(registry),
      observe: async request => { foldObservations(registry, request, { actor: 'executor', at }); },
      select: async request => {
        foldObservations(registry, { host: request.host, observations: request.observations }, { actor: 'executor', at });
        const choice = chooseSession(registry, request, Date.now());
        if (!choice.account) return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision };
        const session: FleetSession = { id: `session-${chosen.length + 1}`, role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name, host: request.host, work: request.work, principal: request.principal, group: request.group,
          selectedAt: at, selectedBy: 'master', reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null };
        registry = { ...registry, sessions: [...registry.sessions, session] };
        chosen.push(choice.account.name);
        return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
      },
      end: async id => { ended.push(id); registry = { ...registry, sessions: registry.sessions.map(session => session.id === id ? { ...session, endedAt: at, endReason: 'ended' } : session) }; },
    };
    let claims = 0;
    const prepare = async () => ({ epoch: ++claims, path: join(root, 'assigned'), base: 'c'.repeat(40) });
    const worker = runs();
    const dispatched = await dispatchWork(root, item, profile, { allWork: [item], prepare, release: async () => {}, observedAt: at, headless: worker.exec, probe: { registry: client, quota: false, cacheMs: 0, smoke: async () => ({ ok: !worker.kinds.includes('pi'), error: 'Weekly/Monthly Limit Exhausted. Your limit will reset at 2030-10-17 08:27:35' }), now: () => Date.parse(at) } as never });
    return { dispatched, kinds: worker.kinds, chosen, ended, claims };
  };

  // Both Pi accounts stop at once on their limit: each is recorded and the strong account takes the same dispatch.
  const spent = await dispatch();
  assert.deepEqual(spent.kinds, ['pi', 'pi', 'claude'], 'Pi is tried first, then the next Pi account, then the strong account, in one dispatch');
  assert.equal(spent.dispatched.account!.environment, 'claude-b');
  assert.deepEqual(spent.dispatched.fallback!.failed.map(failure => [failure.account, failure.kind]), [['pi-a', 'pi'], ['pi-b', 'pi']], 'the failure is recorded on each Pi account the dispatch passed over');
  // Three Pi accounts: the two launches the dispatch spent on Pi are all it gets; the third launch goes to the strong account.
  const three = await dispatch(['pi-a', 'pi-b', 'pi-c']);
  assert.deepEqual(three.kinds, ['pi', 'pi', 'claude'], 'no third Pi start within one dispatch');
});

test('unit:pi-default-worker-roles — a Pi account joins the worker role by default on connection and in a discovery proposal', async () => {
  const { connectDefaultRoles } = await import('../src/fleet.js');
  assert.ok(connectDefaultRoles('fast', 'pi').includes('worker'));
  assert.ok(!connectDefaultRoles('fast', 'opencode').includes('worker'), 'a Settings-connected fast OpenCode account stays out of the worker role');
  const { proposedRuntimeRoles } = await import('../src/model/registry-proposal.js');
  assert.ok(proposedRuntimeRoles.pi?.includes('worker'));
});

test('unit:pi-coordination-view-attempts — the coordination view keeps the attempts already made', async () => {
  const { coordinationWork } = await import('../src/server/work-view.js') as any;
  const view = coordinationWork?.({ key: 'GY-1', stage: 'ready', evidence: [], pipeline: { reworkRounds: 0, attempts: [{}, {}] } }, { evidence: 0, dispatchHistory: 0, queueHistory: 0, actionHistory: 0, sessions: 0 });
  assert.equal(view?.attemptCount, 2);
});

test('unit:pi-coordination-projection-attempts — the saved-document projection keeps the attempt count a worker preference reads', async () => {
  const { coordinationProjection } = await import('../src/store/locked-read.js');
  const { workerPreference } = await import('../src/model-boundary/worker-preference.js');
  const projected = coordinationProjection({ key: 'GY-1', lane: 'low', stage: 'ready', evidence: [], criteria: [{ id: 'AC-1', text: 'Edits src/master/dispatch.ts', proofs: ['unit:x'] }], pipeline: { reworkRounds: 0, attempts: [{}, {}] } } as any) as any;
  assert.equal(projected.attemptCount, 2);
  assert.deepEqual(projected.criteria.map((criterion: { text: string }) => criterion.text), ['Edits src/master/dispatch.ts'], 'the projection keeps the criteria the preference reads (GY-1772)');
  assert.equal(workerPreference(projected), 'strong', 'two ended attempts and no rework round still send the third to the strong profiles');
  assert.equal(workerPreference({ ...projected, attemptCount: 1 }), 'fast', 'the projected criteria let a normal change\'s second attempt go to Pi');
});

test('unit:pi-old-server-selection — a control plane that rejects the preference fields is asked again without them', async () => {
  const { httpFleetClient } = await import('../src/fleet.js');
  const holder = await temporaryDirectory('pi-old-server'), credentialFile = join(holder, 'token');
  await writeFile(credentialFile, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const bodies: any[] = [];
  const fetcher = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body); bodies.push(body);
    return 'prefer' in body ? new Response(JSON.stringify({ error: 'Unrecognized key: prefer' }), { status: 400 }) : new Response(JSON.stringify({ selected: false }), { status: 200 });
  }) as unknown as typeof fetch;
  const client = httpFleetClient({ url: 'https://graphyard.example', credentialFile }, fetcher);
  const result = await client.select({ role: 'worker', host, work: 'GY-1', group: null, principal: null, prefer: 'fast', exclude: ['pi-a'], observations: [] });
  assert.equal(result.selected, false);
  assert.equal(bodies.length, 2);
  assert.ok(!('prefer' in bodies[1]) && !('exclude' in bodies[1]));
});
