import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Store } from '../src/store.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { runCaretaker, serveCaretakerRequests } from '../src/master/caretaker.js';
import { caretakerRequestsFile } from '../src/master/caretaker-prompt.js';
import { assertDispatchable } from '../src/master/dispatch.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { hostAccountsVariable, recordHostAccountCheck } from '../src/host-accounts.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

const exec = promisify(execFile);
const launcher = resolve('bin/graphyard.mjs');

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-4134 AC-2: `caretaker dispatch GY-N PROFILE` either starts an attempt or prints and records
// the reason it did not on the item.
const repository = 'owner/caretaker-dispatch';
const operator: Principal = { id: 'cd-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'cd-loop', role: 'coordinator', sessionKind: 'ai' };
const workerA: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, workerA].map(principal => ({ ...principal, token: `cd-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;

let store: Store, engine: Engine, close: (() => Promise<void>) | undefined, url: string, root: string, checkout: string, config: MasterConfig;
let previousHostAccountsVar: string | undefined;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, bearer, path, { method, body });
const eventsFor = (id: string) => call(token(operator.id), 'GET', `events?work=${id}&view=rows&order=asc`) as Promise<Array<{ kind: string; actor: string; payload: any }>>;

before(async () => {
  previousHostAccountsVar = process.env[hostAccountsVariable];
  root = await realpath(await temporaryDirectory('caretaker-dispatch'));
  process.env[hostAccountsVariable] = join(root, 'host-accounts');
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  store = await withDatabase('caretaker-dispatch');
  await store.init();
  engine = new Engine(store, 300, repository);
  engine.gitRunner = gitRunnerFor(checkout);
  engine.baseBranch = 'main';
  ({ url, close } = await listen(server(engine, credentials)));

  const credDir = join(root, 'creds');
  await mkdir(credDir, { recursive: true });
  const coordTokenFile = join(credDir, 'coordinator.token');
  await writeFile(coordTokenFile, `${token(coordinator.id)}\n`, { mode: 0o600 });
  const workerTokenFile = join(credDir, 'worker-a.token');
  await writeFile(workerTokenFile, `${token(workerA.id)}\n`, { mode: 0o600 });

  const caretakerHome = join(root, 'homes', 'claude-care');
  await mkdir(caretakerHome, { recursive: true });
  await writeFile(join(caretakerHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture' } }), { mode: 0o600 });
  recordHostAccountCheck(caretakerHome, {
    key: null,
    at: new Date().toISOString(),
    nextCheck: new Date(Date.now() + 30 * 60_000).toISOString(),
    quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null, since: new Date().toISOString() },
  });

  await call(token(operator.id), 'POST', 'agent-registry/apply', {
    runtimes: [proposedRuntimes.find(runtime => runtime.name === 'claude')],
    models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: [{ name: 'claude-care', runtime: 'claude', model: 'opus', credential: { host: 'cd-host', home: caretakerHome } }],
    roles: [{ name: 'caretaker', accounts: ['claude-care'], concurrency: 1 }],
    reason: 'Caretaker fixture',
  });

  const profile = {
    name: 'one', principal: workerA.id, agentName: 'agent-one', mode: 'launch', kind: 'claude',
    credentialFile: workerTokenFile, agentArgs: [], approvals: 'auto', environment: {},
  } as WorkerProfile;
  config = masterConfigSchema.parse({
    version: 1, url, credentialFile: coordTokenFile, cliPath: launcher, repository, baseBranch: 'main',
    githubAppId: 1234, hostId: 'cd-host', masterAgentName: 'm', autoMerge: true, mergeMethod: 'merge',
    workers: [profile],
  });
});

after(async () => {
  if (previousHostAccountsVar === undefined) delete process.env[hostAccountsVariable];
  else process.env[hostAccountsVariable] = previousHostAccountsVar;
  await close?.();
  await store?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

test('integration:caretaker-dispatch-starts-or-refuses — caretaker dispatch prints and records refusals on the item, and starts an attempt when dispatchable', async () => {
  const item = await call(token(operator.id), 'POST', 'work', {
    why: 'w', simplest: 's', title: 'Caretaker dispatch target', type: 'chore', description: 'Fixture item',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:caretaker-dispatch-starts-or-refuses', 'e2e:fixture'] }],
    policy: { checks: ['test'], review: true },
  }) as Work;
  await call(token(operator.id), 'POST', `work/${item.id}/ready`, { expectedRevision: item.revision, reason: 'Ready' });
  const heldItem = await call(token(operator.id), 'POST', `work/${item.id}/hold`, { expectedRevision: item.revision + 1, reason: 'Waits for GY-4089' }) as Work;

  const dispatched: Array<{ key: string; profile: string }> = [];
  const fakeDispatch = async (_root: string, work: Work, profile: WorkerProfile, options: { allWork?: Work[]; observedAt?: string } = {}) => {
    assertDispatchable(work, options.allWork ?? [work], options.observedAt ?? new Date().toISOString());
    const claimed = await call(token(workerA.id), 'POST', `work/${work.id}/claim`, {});
    dispatched.push({ key: work.key, profile: profile.name });
    return { claimed } as any;
  };

  let unknownProfileError = '';
  let heldDispatchError = '';
  let startedOutput = '';

  const outcome = await runCaretaker(checkout, config, {
    dispatch: fakeDispatch as any,
    headless: async (_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      const cli = (...args: string[]) => exec(process.execPath, [launcher, ...args], {
        cwd: checkout,
        env: {
          ...process.env,
          MAINWORKS_URL: undefined, MAINWORKS_TOKEN: undefined, MAINWORKS_TOKEN_FILE: undefined, MAINWORKS_REQUEST_ID: undefined,
          ...options.env,
          GRAPHYARD_TOKEN: undefined, GRAPHYARD_REQUEST_ID: undefined,
        },
      });

      // 1. Refusal path: unknown worker profile (e.g. account name `claude-a` instead of worker profile `one`).
      try {
        await cli('caretaker', 'dispatch', heldItem.key, 'claude-a');
        assert.fail('expected caretaker dispatch with unknown profile to fail');
      } catch (error: any) {
        unknownProfileError = `${error.stdout ?? ''}${error.stderr ?? ''}${error.message ?? ''}`;
      }

      // 2. Refusal path: valid worker profile `one`, but item is held.
      try {
        await cli('caretaker', 'dispatch', heldItem.key, 'one');
        assert.fail('expected caretaker dispatch on held item to fail');
      } catch (error: any) {
        heldDispatchError = `${error.stdout ?? ''}${error.stderr ?? ''}${error.message ?? ''}`;
      }

      // 3. Release the hold, then `caretaker dispatch` starts an attempt.
      const current = await call(token(operator.id), 'GET', `work/${item.id}`) as Work;
      await call(token(operator.id), 'POST', `work/${item.id}/ready`, { expectedRevision: current.revision, reason: 'Hold lifted' });
      startedOutput = (await cli('caretaker', 'dispatch', item.key, 'one')).stdout;

      return 'done';
    },
  });

  assert.ok(!('skipped' in outcome), `caretaker should not be skipped: ${JSON.stringify(outcome)}`);
  assert.match(unknownProfileError, /unknown worker profile claude-a/i, `expected refusal printed for unknown profile, got: ${unknownProfileError}`);
  assert.match(heldDispatchError, /held/i, `expected refusal printed for held item, got: ${heldDispatchError}`);
  assert.match(heldDispatchError, /Waits for GY-4089/, `expected hold reason printed, got: ${heldDispatchError}`);

  // Both refusals were recorded on the item's history.
  const refusals = (await eventsFor(item.id)).filter(event => event.kind === 'caretaker.dispatch.refused');
  assert.equal(refusals.length, 2, `expected 2 recorded refusals on item, got ${JSON.stringify(refusals)}`);
  assert.equal(refusals[0]!.payload.details.profile, 'claude-a');
  assert.match(refusals[0]!.payload.details.reason, /unknown worker profile claude-a/i);
  assert.equal(refusals[1]!.payload.details.profile, 'one');
  assert.match(refusals[1]!.payload.details.reason, /Waits for GY-4089/);

  // The third call started an attempt (claimed epoch 1) and printed confirmation.
  assert.deepEqual(dispatched, [{ key: item.key, profile: 'one' }]);
  const parsedStart = JSON.parse(startedOutput);
  assert.equal(parsedStart.dispatched, true);
  assert.equal(parsedStart.key, item.key);
  assert.equal(parsedStart.profile, 'one');
  const afterStart = await call(token(operator.id), 'GET', `work/${item.id}`) as Work;
  assert.equal(afterStart.lease?.owner, workerA.id);
  assert.equal(afterStart.lease?.epoch, 1);

  // 4. Queued requests served via serveCaretakerRequests also record refusals on the item (active lease refusal).
  const reqFile = caretakerRequestsFile(join(root, 'queued.token'));
  await writeFile(reqFile, JSON.stringify([{ command: 'dispatch', key: item.key, profile: 'one' }]), { mode: 0o600 });
  const served = await serveCaretakerRequests(checkout, config, reqFile, fakeDispatch as any);
  assert.match(served, /active owner worker-a/i, `expected refusal in serveCaretakerRequests output: ${served}`);
  const afterQueued = (await eventsFor(item.id)).filter(event => event.kind === 'caretaker.dispatch.refused');
  assert.equal(afterQueued.length, 3, 'queued caretaker dispatch refusal is also recorded on the item');
  assert.match(afterQueued[2]!.payload.details.reason, /active owner worker-a/i);
});
