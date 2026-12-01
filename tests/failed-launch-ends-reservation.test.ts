import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { api as request } from './helpers/api.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import type { SessionHandleInput } from '../src/model/sessions.js';
import { httpFleetClient, type FleetClient } from '../src/fleet.js';
import { onSelectedSession, selectAccount } from '../src/master/environments.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { proposedRuntimes, type AgentRegistry } from '../src/model/registry.js';

// GY-4488: GY-4480's review never relaunched. Its reviewer launch reserved an account in the agent
// registry, then failed before its session started (a restart, a network error) and the reservation
// was never ended, so every relaunch was refused with "role reviewer already reserved for GY-4480",
// which reads like an account shortage. A failed launch now ends its reservation with the failure as
// its reason, and a reservation for the same item and role that no session started under is ended
// by the next reservation instead of refusing it. Driven through the loop's dispatch tick against a
// temporary control plane on a real Postgres.

const proof = 'integration:failed-launch-ends-reservation';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'executor-a', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `reserve-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;

let url: string, store: Store, engine: Engine;
useTestStore('failed-launch-ends-reservation', { repository: 'owner/project', principals: [operator, coordinator], credentials }, ctx => { ({ url, store, engine } = ctx); });

const call = async (bearer: string, path: string, body?: unknown) => {
  const { status, body: json } = await request(url, bearer, path, { body });
  if (status >= 300) throw new Error(`${path} answered ${status}: ${JSON.stringify(json)}`);
  return json;
};

async function setup() {
  const secrets = await temporaryDirectory('reservation-secrets'), credentialFile = join(secrets, 'coordinator.token');
  await writeFile(credentialFile, token(coordinator.id), { mode: 0o600 });
  const config: MasterConfig = masterConfigSchema.parse({ version: 1, url, credentialFile, cliPath: '/bin/graphyard', repository: 'owner/project', baseBranch: 'main', githubAppId: 1234,
    hostId: 'machine-a', masterAgentName: 'graphyard-master-project', herdrWorkspace: 'wA',
    reviewer: { appId: 4242, installationId: 99, slug: 'graphyard-reviewer', credentialFile: '/outside/reviewer.json', boundAt: '2026-09-01T00:00:00.000Z' },
    reviewers: [{ name: 'claude-reviewer', agentName: 'review-claude', kind: 'claude', approvals: 'auto' }], run: { reviewerProfile: 'claude-reviewer' } });
  await call(token(operator.id), 'agent-registry/apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'default', id: null }],
    accounts: [{ name: 'claude-fixture', runtime: 'claude', model: 'default', credential: { host: 'machine-a', home: null } }],
    roles: [{ name: 'reviewer', accounts: ['claude-fixture'], concurrency: 4 }], reason: 'one reviewer account',
  });
  let item = await engine.execute(operator, 'create', null, { type: 'chore', title: `Review relaunch ${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Relaunched', proofs: ['unit:relaunched', 'e2e:fixture'] }] }, randomUUID());
  item = await engine.execute(operator, 'ready', item.id, {}, randomUUID());
  const sha = 'a'.repeat(40);
  const review = { id: randomUUID(), kind: 'review', provider: 'github', sha, baseSha: 'b'.repeat(40), policyRevision: 1, pr: 7, state: 'requested', requestedAt: new Date().toISOString(), reason: 'the head needs a review' };
  const snapshot = async () => {
    const work = (await store.list()).find(entry => entry.id === item.id)!;
    return { work: [{ ...work, stage: 'review', candidate: { sha, baseSha: 'b'.repeat(40), pr: 7, branch: 'graphyard/x-1', author: 'a' }, autoDispatch: { review, producers: [], history: [] } } as unknown as Work], now: new Date().toISOString() };
  };
  const fleet = httpFleetClient({ url, credentialFile });
  /** The registry as this executor reaches it; `endFails` is a network that drops the end request. */
  let endFails = false;
  const registry: FleetClient = { ...fleet, end: async (session, reason, outcome) => { if (endFails) throw new Error('The agent registry is unreachable: connect ECONNRESET'); return fleet.end(session, reason, outcome); } };
  const started: string[] = [];
  /** The loop's reviewer launch: it reserves an account in the registry, then either starts its session or fails before it starts. */
  let fail: string | null = null;
  const launchReview = async (work: Work) => {
    const selected = await selectAccount(config, 'reviewer', { name: 'claude-reviewer' }, { registry, work: work.key, quota: false, cacheMs: 0 });
    return onSelectedSession(selected, `reviewer launch for ${work.key} failed`, async () => {
      if (fail) throw new Error(fail);
      started.push(selected.account!.name);
      return { pane: `wA:p${started.length}`, agentName: `review-claude-${started.length}` };
    });
  };
  const effects = { snapshot, agents: () => [], credentials: async () => ({}), reconcileReviews: async () => ({ reviews: [] }), reconcileProducers: async () => ({ producers: [] }), persist: async () => {},
    launchReview, launchProducer: async () => { throw new Error('no producer is launched here'); },
    recordSession: (work: Work, handle: SessionHandleInput) => engine.execute(coordinator, 'session', work.id, handle, randomUUID()) };
  const tick = (cursor = emptyDispatchCursor(config)) => runDispatchTick(config, cursor, effects as never, Date.now);
  const sessions = async () => ((await fleet.document()) as AgentRegistry).sessions.filter(session => session.role === 'reviewer' && session.work === item.key);
  return { item, review, tick, sessions, started, failWith: (reason: string | null) => { fail = reason; }, dropEnds: (value: boolean) => { endFails = value; } };
}

test(`${proof} — a launch that fails before its session starts ends its reservation with the failure as the reason, and the next launch for the item reserves and starts`, async () => {
  const { item, tick, sessions, started, failWith } = await setup();
  failWith('herdr refused the new tab: connection reset');
  const failed = await tick();
  assert.equal(failed.launched.length, 0);
  const [reserved] = await sessions();
  assert.ok(reserved, 'the failed launch had reserved a reviewer account');
  assert.ok(reserved.endedAt, 'its reservation is ended');
  assert.equal(reserved.endReason, `reviewer launch for ${item.key} failed: herdr refused the new tab: connection reset`, 'the failure is the end reason');

  failWith(null);
  const next = await tick();
  assert.deepEqual(next.launched.map(entry => entry.work), [item.key], `the next launch starts; it waited on ${JSON.stringify([next.waiting, next.refused])}`);
  assert.deepEqual(started, ['claude-fixture']);
  assert.equal((await sessions()).filter(session => !session.endedAt).length, 1, 'one live reservation, the started session\'s');
});

test(`${proof} — a reservation a failed launch could not end (the end request lost to a network error) is ended by the next reservation for the item and role, which starts`, async () => {
  const { item, tick, sessions, started, failWith, dropEnds } = await setup();
  failWith('connect ECONNREFUSED 127.0.0.1:443');
  dropEnds(true);
  const failed = await tick();
  assert.equal(failed.launched.length, 0);
  const [leaked] = await sessions();
  assert.ok(leaked && !leaked.endedAt, 'the reservation the failed launch made is still open: its end request never arrived');

  failWith(null);
  dropEnds(false);
  const next = await tick();
  assert.deepEqual(next.launched.map(entry => entry.work), [item.key], `the next launch reserves and starts instead of being refused as already reserved; it waited on ${JSON.stringify([next.waiting, next.refused])}`);
  assert.deepEqual(started, ['claude-fixture']);
  const after = await sessions(), old = after.find(session => session.id === leaked.id)!;
  assert.ok(old.endedAt, 'the leaked reservation is ended');
  assert.match(old.endReason ?? '', /^stale: no reviewer session of .* started under it/);
  assert.equal(after.filter(session => !session.endedAt).length, 1, 'one live reservation, the started session\'s');

  // The started session's reservation is backed by its running handle: a further reservation for the item is refused, not stolen.
  const again = await tick();
  assert.deepEqual(again.launched, [], 'no second reviewer launches beside the running one');
  assert.equal((await sessions()).filter(session => !session.endedAt).length, 1);
});
