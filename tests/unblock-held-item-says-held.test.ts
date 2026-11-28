import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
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
import { intentCommand } from '../src/cli/master/intent.js';
import type { MasterSession } from '../src/cli/master/session.js';
import { actionAccount } from '../src/model-boundary/next-action.js';
import { plainStatus } from '../src/model/plain-status.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

const exec = promisify(execFile);
const launcher = resolve('bin/graphyard.mjs');

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-4134 AC-1: when master unblock or the caretaker's unblock clears a blocker on an item that is
// still held, its output and the item's status and next action say in one line that the item stays
// held, with the hold reason and the command that releases it; the hold itself is unchanged.
const repository = 'owner/unblock-held';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const workerA: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, workerA].map(principal => ({ ...principal, token: `uh-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const loopId = 'unblock-held-operator';

let store: Store, engine: Engine, close: (() => Promise<void>) | undefined, url: string, root: string, checkout: string, config: MasterConfig;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, bearer, path, { method, body });
const reload = (id: string): Promise<Work> => call(token(operator.id), 'GET', `work/${id}`);

async function runMaster(id: string, ...args: string[]) {
  const printed: unknown[] = [];
  const extraLines: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => { extraLines.push(values.map(String).join(' ')); };
  try {
    const session = {
      id,
      args,
      print: (value: unknown) => { printed.push(value); },
      root: checkout,
      master: config,
      masterToken: token(coordinator.id),
      masterApi: (path: string) => call(token(coordinator.id), 'GET', path),
      masterMutation: async () => { throw new Error('unexpected masterMutation'); },
    } as unknown as MasterSession;
    await intentCommand(session);
  } finally {
    console.log = originalLog;
  }
  return { printed, extraLines };
}

before(async () => {
  root = await realpath(await temporaryDirectory('unblock-held-item'));
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  store = await withDatabase('unblock-held-item');
  await store.init();
  engine = new Engine(store, 300, repository);
  engine.gitRunner = gitRunnerFor(checkout);
  engine.baseBranch = 'main';
  const secrets = await realpath(await temporaryDirectory('unblock-held-secrets'));
  const agentToken = `loop-agent-${randomUUID()}`, credentialFile = join(secrets, 'operator.token');
  await mkdir(secrets, { recursive: true });
  await writeFile(credentialFile, agentToken);
  await chmod(credentialFile, 0o600);
  const profile = { name: 'one', principal: workerA.id, agentName: 'agent-one', mode: 'launch', kind: 'claude', credentialFile: '/srv/one.token', agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile;
  ({ url, close } = await listen(server(engine, credentials)));
  config = masterConfigSchema.parse({
    version: 1, url, credentialFile: '/outside/c.token', cliPath: launcher, repository, baseBranch: 'main',
    githubAppId: 1234, hostId: 'h', masterAgentName: 'm', autoMerge: true, mergeMethod: 'merge',
    operatorAgent: { id: loopId, credentialFile }, workers: [profile],
  });
  await call(token(operator.id), 'POST', 'operator-agents', {
    id: loopId, displayName: 'Loop', capabilities: [], scope: { repositories: [repository], workItems: ['*'] },
    token: agentToken, reason: 'the loop applies its decisions',
  });
});

after(async () => {
  await close?.();
  await store?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

test('integration:unblock-held-item-says-held — master unblock and caretaker unblock on a held item print one line with the hold reason and release command, and status and next action say the same while keeping the hold', async () => {
  const file = (title: string) => call(token(operator.id), 'POST', 'work', {
    why: 'w', simplest: 's', title, type: 'chore', description: 'Fixture item',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:unblock-held-item-says-held', 'e2e:fixture'] }],
    policy: { checks: ['test'], review: true },
  }) as Promise<Work>;

  const holdReason = 'Waits for GY-4089 to land first';
  const heldMaster = await file('Held item unblocked by master');
  const heldCaretaker = await file('Held item unblocked by caretaker');
  const unheld = await file('Unheld item unblocked by master');

  // Release all three, then block them as a worker.
  for (const item of [heldMaster, heldCaretaker, unheld]) {
    await runMaster('release', item.key, 'Ready to build');
    const claimed = await call(token(workerA.id), 'POST', `work/${item.id}/claim`, {});
    await call(token(workerA.id), 'POST', `work/${item.id}/blocked`, { epoch: claimed.lease.epoch, reason: 'Transient host fault' });
  }

  // Hold the first two items while they are blocked.
  await runMaster('hold', heldMaster.key, holdReason);
  await runMaster('hold', heldCaretaker.key, holdReason);

  // 1. master unblock clears the blocker on heldMaster and prints one line saying it stays held.
  const masterOut = await runMaster('unblock', heldMaster.key, 'Host fault cleared');
  assert.equal(masterOut.printed.length, 1);
  assert.equal(masterOut.extraLines.length, 1, `expected one extra hold line, got ${JSON.stringify(masterOut.extraLines)}`);
  const masterLine = masterOut.extraLines[0]!;
  assert.equal(masterLine.includes('\n'), false, 'hold notice must be a single line');
  assert.match(masterLine, /stays held/i);
  assert.ok(masterLine.includes(holdReason), `expected hold reason in: ${masterLine}`);
  assert.ok(masterLine.includes(`mainworks master release ${heldMaster.key} REASON`), `expected release command in: ${masterLine}`);

  // Hold and GY-3298 behavior are unchanged: hold=true, nextAction=null.
  const afterMaster = await reload(heldMaster.id);
  assert.equal(afterMaster.blocker, null);
  assert.equal(afterMaster.hold, true);
  assert.equal(afterMaster.holdReason, holdReason);
  assert.equal(afterMaster.nextAction, null);

  // Next action (actionAccount) says in one line that the item stays held, with reason and release command.
  const account = actionAccount(afterMaster, [afterMaster], new Date());
  assert.equal(account.action, null);
  assert.equal(account.wait?.kind, 'human');
  const waitLine = account.wait?.detail ?? '';
  assert.equal(waitLine.includes('\n'), false);
  assert.match(waitLine, /stays held/i);
  assert.ok(waitLine.includes(holdReason), `expected hold reason in wait.detail: ${waitLine}`);
  assert.ok(waitLine.includes(`mainworks master release ${heldMaster.key} REASON`), `expected release command in wait.detail: ${waitLine}`);

  // Plain status says the same in one line.
  const plain = plainStatus(afterMaster, Date.now());
  assert.equal(plain.sentence.includes('\n'), false);
  assert.match(plain.sentence, /stays held/i);
  assert.ok(plain.sentence.includes(holdReason), `expected hold reason in plainStatus: ${plain.sentence}`);
  assert.ok(plain.sentence.includes(`mainworks master release ${heldMaster.key} REASON`), `expected release command in plainStatus: ${plain.sentence}`);

  const cleanEnv = (bearer: string) => ({
    ...process.env,
    MAINWORKS_URL: url, MAINWORKS_TOKEN: bearer, MAINWORKS_TOKEN_FILE: undefined, MAINWORKS_REQUEST_ID: undefined,
    GRAPHYARD_URL: url, GRAPHYARD_TOKEN: bearer, GRAPHYARD_TOKEN_FILE: undefined, GRAPHYARD_REQUEST_ID: undefined,
  });

  // CLI `status GY-N` includes the one-line hold notice in valid JSON.
  const statusRes = await exec(process.execPath, [launcher, 'status', heldMaster.key], {
    cwd: checkout,
    env: cleanEnv(token(operator.id)),
  });
  const statusJson = JSON.parse(statusRes.stdout);
  assert.equal(typeof statusJson.holdNotice, 'string', `status GY-N should include holdNotice: ${statusRes.stdout}`);
  assert.equal(statusJson.holdNotice.includes('\n'), false);
  assert.match(statusJson.holdNotice, /stays held/i);
  assert.ok(statusJson.holdNotice.includes(holdReason));
  assert.ok(statusJson.holdNotice.includes(`mainworks master release ${heldMaster.key} REASON`));

  // 2. Caretaker's `unblock GY-N REASON` clears the blocker on heldCaretaker and prints the same one-line notice.
  const caretakerToken = (await call(token(coordinator.id), 'POST', 'caretaker-identity', {})).token as string;
  const caretakerOut = await exec(process.execPath, [launcher, 'unblock', heldCaretaker.key, 'Host fault cleared'], {
    cwd: checkout,
    env: cleanEnv(caretakerToken),
  });
  const caretakerLines = caretakerOut.stdout.trim().split('\n');
  const noteLine = caretakerLines.at(-1) ?? '';
  assert.match(noteLine, /stays held/i, `expected caretaker unblock to print hold line, got stdout:\n${caretakerOut.stdout}`);
  assert.ok(noteLine.includes(holdReason), `expected hold reason in caretaker unblock line: ${noteLine}`);
  assert.ok(noteLine.includes(`mainworks master release ${heldCaretaker.key} REASON`), `expected release command in caretaker unblock line: ${noteLine}`);
  assert.equal((await reload(heldCaretaker.id)).hold, true);

  // 3. Unblocking an unheld item prints no hold line.
  const unheldOut = await runMaster('unblock', unheld.key, 'Host fault cleared');
  assert.deepEqual(unheldOut.extraLines, []);
});
