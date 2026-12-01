import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type DaemonState, masterSummary, daemonStatePath } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { daemonSummary } from '../src/daemon/run.js';
import { writeFile } from 'node:fs/promises';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { readSessionScreen } from '../src/master/prompt-delivery.js';
import { masterProfile } from '../src/master/master-session.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { selectFleetSession, type FleetClient, type FleetSelection } from '../src/fleet.js';
import { chooseSession, emptyRegistry, proposedRuntimes, unobservedQuota, type AgentRegistry, type FleetSession } from '../src/model/registry.js';
import { foldObservations } from '../src/model/registry-sessions.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';

/**
 * GY-2949: a master session that stops on its runtime's usage or session limit used to sit adopted
 * for the rest of the window — Herdr showed a live pane, so the loop's masterSession step kept it and
 * launched nothing, while blockers only a master decides waited. The pane is now judged like a
 * worker's: a limit notice holds the account until the notice's reset, closes the pane, and launches
 * the role's next account in the same cycle.
 */

const HOST = 'machine-a';
const clock = Date.parse('2026-10-24T07:00:00Z'); // 00:00 in America/Los_Angeles (PDT, UTC-7)
const iso = (at: number) => new Date(at).toISOString();
const MASTER = 'graphyard-master-project';
const limitScreen = `✻ You've hit your session limit · resets 1:30am (America/Los_Angeles)`;
// The next 1:30am in the zone the notice names, read the way the notice's reader reads it.
const nextHalfOneLA = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });

const config = async () => (await loopConfigWithToken('master-limit', { cliPath: '/bin/graphyard' })).config;

/** The control plane's registry, in memory: a master role on claude-c and codex, concurrency 1, with the live session the spent pane runs under. */
function registryFixture() {
  let registry: AgentRegistry = emptyRegistry();
  const session = (id: string, account: string, runtime: string): FleetSession => ({ id, role: 'master', account, runtime, model: 'opus', host: HOST, work: null, principal: MASTER,
    selectedAt: iso(clock - 3_600_000), selectedBy: 'coordinator', reason: 'recorded', skipped: [], endedAt: null, endReason: null });
  const client: FleetClient = {
    document: async () => structuredClone(registry),
    observe: async request => foldObservations(registry, request, { actor: 'executor', at: iso(clock) }),
    select: async request => {
      // The control plane folds what the executor observed into the registry before it chooses (as the server does), so a held account reads exhausted here too.
      foldObservations(registry, { host: request.host, observations: request.observations }, { actor: 'executor', at: iso(clock) });
      const choice = chooseSession(registry, request, clock);
      if (!choice.account) return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision } satisfies FleetSelection;
      const added = session(`session-${choice.account.name}`, choice.account.name, choice.runtime.name);
      registry.sessions.push(added);
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session: added, account: choice.account, runtime: choice.runtime, model: choice.model, revision: registry.revision };
    },
    end: async (id, reason) => { const ended = registry.sessions.find(entry => entry.id === id && !entry.endedAt); if (ended) { ended.endedAt = iso(clock); ended.endReason = reason.slice(0, 500); } },
  };
  const apply = (accounts: { name: string; runtime: string }[]) => {
    registry = structuredClone({ ...registry, runtimes: proposedRuntimes.filter(runtime => accounts.some(account => account.runtime === runtime.name)),
      models: [{ name: 'opus', id: null }], accounts: accounts.map(account => ({ name: account.name, runtime: account.runtime, model: 'opus', enabled: true, credential: { host: HOST, home: null }, quota: { ...unobservedQuota } })),
      roles: [{ name: 'master', accounts: accounts.map(account => account.name), concurrency: 1, policy: {} }], revision: registry.revision + 1, updatedAt: iso(clock) } as AgentRegistry);
  };
  apply([{ name: 'claude-c', runtime: 'claude' }, { name: 'codex', runtime: 'codex' }]);
  registry.sessions.push(session('session-claude-c', 'claude-c', 'claude'));
  return { client, live: () => registry.sessions.filter(entry => !entry.endedAt).map(entry => entry.account) };
}

interface Fixture {
  closed: string[]; launched: { handover: string }[]; exhausted: { account: string; reason: string; resetsAt: string | null }[]; ended: { session: string; reason: string }[];
  passing?: boolean; screen: string | null; launchError: Error | null; persisted: DaemonState | null;
}
const fixture = (): Fixture => ({ closed: [], launched: [], exhausted: [], ended: [], screen: null, launchError: null, persisted: null });

/** The loop's effects with a fixture Herdr showing the master pane, and the launch driven by the real account selection against the fixture registry. */
async function effectsFor(config: MasterConfig, agents: { name?: string; pane_id?: string; agent_status?: string }[], observed: Fixture, registry: ReturnType<typeof registryFixture>) {
  return loopEffects({
    snapshot: async () => ({ work: [], now: iso(clock) }),
    agents: () => agents, herdr: () => ({ agents, available: true }),
    closeSession: pane => { observed.closed.push(pane); },
    dispatch: async () => { throw new Error('no worker dispatch in this test'); },
    sessionScreen: async ({ pane }) => observed.screen !== null && pane === agents[0]?.pane_id ? observed.screen : null,
    masterSession: {
      launch: async handover => {
        if (observed.launchError) throw observed.launchError;
        observed.launched.push({ handover });
        const selected = (await selectFleetSession(config, 'master', { name: masterProfile }, { registry: registry.client, now: () => clock, runtime: { agents: [], available: true } }))!;
        return { agentName: MASTER, pane: 'pN', runtime: selected.account.kind, account: selected.account.name, session: selected.account.fleet.session };
      },
      // The production hold, on the fixture's own environment log beside the fixture credential file.
      exhaust: async (account, notice) => {
        observed.exhausted.push({ account, reason: notice.reason, resetsAt: notice.resetsAt });
        return recordObservedExhaustion(config, account, { at: iso(clock), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }, observed.passing ? clock + 10 : clock, { registry: registry.client, smoke: async () => ({ ok: !!observed.passing, error: `${notice.reason}; resets at ${notice.resetsAt}` }) });
      },
      end: async (session, reason) => { observed.ended.push({ session, reason }); await registry.client.end(session, reason); },
    },
    persist: async state => { observed.persisted = structuredClone(state); },
  });
}

test('unit:master-session-limit-fails-over — a master pane showing its provider\'s session limit is treated as absent: the account is held until the next 1:30 local time, the pane closes, and the role\'s next account launches in the same cycle', async () => {
  const master = await config(), registry = registryFixture(), observed = fixture();
  observed.screen = limitScreen;
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 3_600_000) };
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);

  assert.deepEqual(observed.exhausted, [{ account: 'claude-c', reason: 'You\'ve hit your session limit · resets 1:30am (America/Los_Angeles)', resetsAt: iso(Date.parse('2026-10-24T08:30:00Z')) }],
    'the account is marked exhausted with the reset the notice names: the next 1:30am local time');
  const [, , , hour, minute] = nextHalfOneLA.formatToParts(new Date(observed.exhausted[0]!.resetsAt!)).filter(part => part.type !== 'literal').map(part => Number(part.value));
  assert.equal(`${hour}:${minute}`, '1:30', 'the reset is a 1:30 wall clock in the notice\'s zone');
  assert.ok(Date.parse(observed.exhausted[0]!.resetsAt!) > clock, 'the reset stands after the notice');
  assert.deepEqual(observed.closed, ['pM'], 'the pane is closed');
  assert.deepEqual(observed.ended, [{ session: 'session-claude-c', reason: "the master session's pane pM is absent from Herdr's inventory; the loop launches its replacement" }], 'the registry session the pane ran under is ended, freeing the role\'s one slot');
  assert.equal(observed.launched.length, 1, 'the master launches in the same cycle');
  assert.match(observed.launched[0]!.handover, /continue from node \/bin\/graphyard master status/, 'the launch carries the handover');
  assert.deepEqual(registry.live(), ['codex'], 'the registry now counts only the next account\'s session');
  assert.equal(state.master.account, 'codex', 'the launch took the role\'s next account: the spent one was held');
  assert.equal(state.master.session, 'session-codex');
  assert.equal(state.master.limitedUntil, null, 'the replacement session clears the hold');
  assert.equal(state.master.lastEnd, null, 'the replacement session starts fresh');
  assert.equal(masterSummary(state.master, clock, { agent_status: 'working' }).state, 'working');
  const failover = state.actions['master:failover'];
  assert.equal(failover?.state, 'done');
  assert.match(failover!.detail, /treated as absent/);
  assert.ok(observed.persisted, 'the cursor is persisted');
});

test('unit:master-session-limit-fails-over — a pane with ordinary output is adopted as today: no hold, no close, no launch', async () => {
  const master = await config(), registry = registryFixture(), observed = fixture();
  observed.screen = `● The master loop is cycling: GY-75's blocker is parked, next cycle dispatches GY-80.`;
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const state = loopState(master);
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);

  assert.deepEqual(observed.exhausted, [], 'no account is held');
  assert.deepEqual(observed.closed, [], 'the pane stays open');
  assert.deepEqual(observed.launched, [], 'no second master is launched');
  assert.equal(state.master.adopted, true, 'the live session is adopted as today');
  assert.equal(state.master.pane, 'pM');
  assert.equal(masterSummary(state.master, clock, { agent_status: 'working' }).state, 'working');
});

test('unit:master-session-limit-fails-over — a quoted limit leaves a live master running when its own request passes', async () => {
  const master = await config(), registry = registryFixture(), observed = fixture();
  observed.screen = limitScreen;
  observed.passing = true;
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 3_600_000) };
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);
  assert.deepEqual(observed.closed, []);
  assert.deepEqual(observed.launched, []);
  assert.equal(state.master.agentName, MASTER);
  assert.equal(state.master.lastEnd, null);
});

test('unit:master-status-shows-master-session-state — master status reads the session limited until the hold\'s instant while it stands, and absent once the pane is closed and the hold has lapsed', async () => {
  const master = await config(), registry = registryFixture(), observed = fixture();
  observed.screen = limitScreen;
  observed.launchError = new Error('No healthy agent account for master profile master: claude-c quota is exhausted until 2026-10-24T08:30:00.000Z; codex quota is exhausted');
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 3_600_000) };
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);

  assert.deepEqual(observed.closed, ['pM'], 'the pane is closed');
  assert.deepEqual(state.master.lastEnd, { cause: 'exhausted', at: iso(clock), detail: "its account failed the live request: You've hit your session limit · resets 1:30am (America/Los_Angeles); resets at 2026-10-24T08:30:00.000Z" });
  assert.equal(state.master.agentName, null, 'no session is live');
  const resetsAt = state.master.limitedUntil!;
  assert.ok(resetsAt);
  // The page's line: `master status` embeds the daemon summary's master reading (the loop's own `masterSession` field reads the same function).
  assert.equal(daemonSummary(state, clock, 60_000, HOST).master.state, `limited until ${resetsAt}`, 'while the hold stands, the master session reads limited until the reset');
  // An idle pane before any failover reads idle, not working.
  assert.equal(masterSummary({ ...state.master, agentName: MASTER, pane: 'pM' }, clock, { agent_status: 'idle' }).state, 'idle');
  // Once the hold has lapsed with the pane still closed, the session reads absent.
  assert.equal(daemonSummary(state, Date.parse(resetsAt) + 60_000, 60_000, HOST).master.state, 'absent');
  assert.equal(masterSummary(state.master, Date.parse(resetsAt) + 60_000).state, 'absent');
});

for (const [name, screen] of [
  ['weekly limit', "You've hit your weekly limit · resets Oct 25, 10pm (America/Los_Angeles)"],
  ['session limit', limitScreen],
  ['out of usage credits', "You're out of usage credits. Run /usage-credits to keep using Fable 5.1 or /model to switch models."],
]) for (const status of ['working', 'done']) test(`integration:master-limit-failover — moved ${status} master showing ${name} holds its account, closes its live pane and launches the next account in one cycle`, async () => {
  const master = await config(), registry = registryFixture(), observed = fixture();
  observed.screen = screen;
  const agents = [{ name: MASTER, pane_id: 'live-pane', agent_status: status }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'gone-pane', runtime: 'claude', account: 'claude-c', session: 'session-claude-c' };
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);
  assert.equal(observed.exhausted.length, 1);
  assert.equal(observed.exhausted[0].account, 'claude-c');
  assert.deepEqual(observed.closed, ['live-pane']);
  assert.equal(observed.launched.length, 1);
  assert.deepEqual(registry.live(), ['codex']);
  assert.equal(state.master.account, 'codex');
});

test('unit:master-status-reads-live-pane — a moved master refreshes its persisted pane within one cycle; unreadable screens and ended runtimes never read working', async () => {
  const master = await config(), registry = registryFixture(), observed = fixture();
  observed.screen = 'Continuing coordination.';
  const agents = [{ name: MASTER, pane_id: 'live-pane', agent_status: 'working' }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'gone-pane' };
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);
  assert.equal(state.master.pane, 'live-pane');
  assert.equal(observed.persisted?.master.pane, 'live-pane');
  assert.deepEqual(observed.closed, []);
  assert.deepEqual(observed.launched, []);
  // Exercise the actual status reader with a stale cursor too: the Herdr handle wins.
  state.master.pane = 'gone-pane';
  await writeFile(daemonStatePath(master), JSON.stringify(state));
  let readable = true, status = 'working', visible = true;
  const reads: string[] = [];
  const report = () => masterStatusReport('.', master, async () => ({ work: [], now: iso(clock) }), async (command, args) => {
    if (!isHerdrCommand(command)) return 'a'.repeat(40);
    const call = herdrSubcommand(args);
    if (call[0] === 'agent' && call[1] === 'list') return JSON.stringify({ agents: visible ? [{ ...agents[0], agent_status: status }] : [] });
    assert.equal(call[1], 'read');
    reads.push(call[2]);
    if (!readable) throw new Error('agent_not_found');
    return observed.screen!;
  });
  assert.equal((await report()).masterSession.state, 'working');
  assert.equal((await report()).masterSession.pane, 'live-pane');
  assert.deepEqual(reads, ['live-pane', 'live-pane']);
  readable = false;
  assert.equal((await report()).masterSession.state, 'screen unreadable');
  readable = true;
  status = 'done';
  assert.equal((await report()).masterSession.state, 'done');
  status = 'idle';
  assert.equal((await report()).masterSession.state, 'idle');
  visible = false;
  assert.equal((await report()).masterSession.state, 'unknown');
});

/**
 * GY-3380: the master sat 4h23m on Claude's usage-limit menu while Herdr reported it agent_blocked:
 * the agent read was refused, the screen read as unreadable, and the failover never ran. The loop now
 * reads the pane's visible screen when the agent read is refused, through the production reader.
 */
const limitMenu = `● Checking GY-3375's trial.
  ⎿  You've hit your weekly limit · resets Oct 26, 10pm (America/Los_Angeles)

 What do you want to do?

 ❯ 1. Stop and wait for limit to reset
   2. Wait here, then continue automatically at Oct 26, 10pm
   3. Switch to usage credits

 Enter to confirm · Esc to cancel
`;
/** Herdr with the master blocked: the agent read is refused, the pane read shows `visible`. */
const blockedHerdr = (visible: string, reads: string[][]) => async (command: string, args: string[]) => {
  assert.ok(isHerdrCommand(command));
  const call = herdrSubcommand(args);
  reads.push(call.slice(0, 2));
  if (call[0] === 'agent') throw Object.assign(new Error('Command failed: herdr agent read'), { stdout: '{"error":{"code":"agent_blocked","message":"agent is blocked"}}' });
  return visible;
};
for (const [name, visible, failsOver] of [
  ['a blocked master pane showing Claude\'s usage-limit menu marks its account exhausted and relaunches on the role\'s next account in one cycle', limitMenu, true],
  ['a blocked master pane showing no limit notice is left as it is', '● Waiting on a permission prompt.\n ❯ 1. Yes\n   2. No\n Enter to confirm · Esc to cancel', false],
] as const) test(`e2e:limit-menu-blocked-failover — ${name}`, async () => {
  const master = await config(), registry = registryFixture(), observed = fixture(), reads: string[][] = [];
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'blocked' }];
  const effects = await effectsFor(master, agents, observed, registry);
  effects.sessionScreen = ({ pane }) => readSessionScreen(pane!, blockedHerdr(visible, reads));
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 3_600_000) };
  await runCycle(master, state, effects, () => clock);
  assert.deepEqual(reads, [['agent', 'read'], ['pane', 'read']], 'the refused agent read falls back to the pane\'s visible screen');
  if (failsOver) {
    assert.deepEqual(observed.exhausted.map(entry => [entry.account, entry.reason]), [['claude-c', "You've hit your weekly limit · resets Oct 26, 10pm (America/Los_Angeles)"]], 'the account is marked exhausted with the menu\'s notice');
    assert.ok(Date.parse(observed.exhausted[0]!.resetsAt!) > clock, 'the hold runs to the notice\'s reset');
    assert.deepEqual(observed.closed, ['pM'], 'the blocked pane is closed');
    assert.equal(observed.launched.length, 1, 'the master relaunches in the same cycle');
    assert.equal(state.master.account, 'codex', 'on the role\'s other eligible account');
    assert.deepEqual(registry.live(), ['codex']);
  } else {
    assert.deepEqual(observed.exhausted, []);
    assert.deepEqual(observed.closed, []);
    assert.deepEqual(observed.launched, []);
    assert.equal(state.master.account, 'claude-c');
    assert.equal(state.master.pane, 'pM');
  }
});
