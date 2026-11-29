import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { apiOk } from './helpers/api.js';

const owner: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const leadCoordinator: Principal = { id: 'hello-huck-huck-master', role: 'coordinator', sessionKind: 'ai' };
const leadOperatorAgent: Principal = { id: 'master-operator', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: ['owner/project'], workItems: ['*'] } };
const leadAiAdmin: Principal = { id: 'master-admin', role: 'admin', sessionKind: 'ai' };
const worker: Principal = { id: 'worker', role: 'worker', sessionKind: 'ai' };
const reader: Principal = { id: 'reader', role: 'reader', sessionKind: 'ai' };
const token = (actor: Principal) => `${actor.id}-${'x'.repeat(32)}`;

let engine: Engine, url = '';
useTestStore(
  'owner-said-relay-every-lead',
  { credentials: [owner, leadCoordinator, leadOperatorAgent, leadAiAdmin, worker, reader].map(actor => ({ ...actor, token: token(actor) })) },
  ctx => { ({ engine, url } = ctx); engine.gitRunner = null; },
);

const runCli = (actor: Principal, ...args: string[]) => {
  const env: NodeJS.ProcessEnv = { ...process.env, MAINWORKS_URL: url, MAINWORKS_TOKEN: token(actor), GRAPHYARD_URL: url, GRAPHYARD_TOKEN: token(actor) };
  delete env.MAINWORKS_TOKEN_FILE;
  delete env.GRAPHYARD_TOKEN_FILE;
  return promisify(execFile)(process.execPath, [resolve('bin/graphyard.mjs'), ...args], { env });
};

const cliError = async (actor: Principal, ...args: string[]) => {
  try {
    await runCli(actor, ...args);
    assert.fail(`expected CLI refusal for ${actor.id} ${args.join(' ')}`);
  } catch (error: any) {
    return `${error?.stderr ?? ''}\n${error?.stdout ?? ''}`.trim();
  }
};

test('integration:owner-said-relay-every-lead — every Lead identity relays with --owner-said=WORDS or --owner-said WORDS, and non-relay roles get a role refusal without --owner-said', async () => {
  const post = (actor: Principal, path: string, body: unknown) => apiOk(url, token(actor), path, { body });
  const read = async (path: string) => (await fetch(`${url}/api/${path}`, { headers: { Authorization: `Bearer ${token(owner)}` } })).json();

  const parkWork = async (title: string) => {
    const work = await lifecycle(engine, owner, { type: 'chore', title, criteria: [{ id: 'AC-1', text: 'The printer prints a receipt', proofs: ['human:receipt', 'e2e:fixture'] }] }, { claim: worker });
    const parked = await post(worker, `work/${work.id}/park`, {
      epoch: work.epoch, kind: 'goals-and-priorities', needed: 'Proceed now or hold?',
      reason: 'Owner decides priority', recommendation: 'Approve this plan', why: 'Waiting on owner direction.',
    });
    return { work, requestId: parked.humanRequest.id as string };
  };

  // 1. Coordinator Lead identity (like hello-huck/huck's Lead) with --owner-said=WORDS and explicit REQUEST UUID.
  const first = await parkWork('Coordinator relays with equals form');
  const withoutFlag = await cliError(leadCoordinator, 'answer', first.work.key, first.requestId, 'Not yet');
  assert.match(withoutFlag, /--owner-said/);

  const emptyFlag = await cliError(leadCoordinator, 'answer', first.work.key, first.requestId, '--owner-said=', 'Not yet');
  assert.match(emptyFlag, /--owner-said needs the owner's own words/);

  // Non-relay roles (worker, reader) passing --owner-said=WORDS get a refusal naming their role and the roles that may, never telling them to pass --owner-said.
  for (const disallowed of [worker, reader]) {
    const refused = await cliError(disallowed, 'answer', first.work.key, first.requestId, '--owner-said=Go ahead', 'Owner said go ahead');
    assert.match(refused, new RegExp(`\\b${disallowed.role}\\b`), `${disallowed.role} refusal must name its role: ${refused}`);
    assert.match(refused, /operator-agent/, `${disallowed.role} refusal must name operator-agent: ${refused}`);
    assert.match(refused, /coordinator/, `${disallowed.role} refusal must name coordinator: ${refused}`);
    assert.doesNotMatch(refused, /--owner-said/, `${disallowed.role} refusal must not tell it to pass --owner-said when it already did: ${refused}`);
  }

  await runCli(leadCoordinator, 'answer', first.work.key, first.requestId, '--owner-said=Go ahead after launch', 'Not yet: wait until after launch');
  let saved = await read(`work/${first.work.id}`);
  assert.equal(saved.humanRequest, null);
  assert.equal(saved.humanRequests[0].answer.by, leadCoordinator.id);
  assert.equal(saved.humanRequests[0].answer.ownerSaid, 'Go ahead after launch');
  assert.equal(saved.humanRequests[0].answer.text, 'Not yet: wait until after launch');
  assert.equal(saved.humanRequests[0].answer.outcome, 'provided');

  // Coordinator Lead identity also relays a human-proof answer with --owner-said=WORDS.
  await post(owner, `work/${first.work.id}/human-proof-request`, { proof: 'human:receipt', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40) });
  await runCli(leadCoordinator, 'answer', first.work.key, '--owner-said=Looks right on staging', 'Verified on staging');
  saved = await read(`work/${first.work.id}`);
  assert.equal(saved.humanProofs[0].answer.by, leadCoordinator.id);
  assert.equal(saved.humanProofs[0].answer.ownerSaid, 'Looks right on staging');

  // 2. Coordinator Lead identity with separate-argument --owner-said WORDS.
  const second = await parkWork('Coordinator relays with separate argument');
  await runCli(leadCoordinator, 'answer', second.work.key, '--owner-said', 'Hold until Monday', '--decline', 'Wait until Monday');
  saved = await read(`work/${second.work.id}`);
  assert.equal(saved.humanRequest, null);
  assert.equal(saved.humanRequests[0].answer.by, leadCoordinator.id);
  assert.equal(saved.humanRequests[0].answer.ownerSaid, 'Hold until Monday');
  assert.equal(saved.humanRequests[0].answer.outcome, 'declined');

  // 3. operator-agent and ai admin Lead identities also work with --owner-said=WORDS.
  const ownerSaidEq = (words: string) => `--owner-said=${words}`;
  const third = await parkWork('Operator-agent relays with equals form');
  await runCli(leadOperatorAgent, 'answer', third.work.key, ownerSaidEq('Ship it now'), 'Approved by owner');
  saved = await read(`work/${third.work.id}`);
  assert.equal(saved.humanRequests[0].answer.by, leadOperatorAgent.id);
  assert.equal(saved.humanRequests[0].answer.ownerSaid, 'Ship it now');

  const fourth = await parkWork('AI admin relays with equals form');
  await runCli(leadAiAdmin, 'answer', fourth.work.key, ownerSaidEq('Prioritize this first'), 'Owner prioritized');
  saved = await read(`work/${fourth.work.id}`);
  assert.equal(saved.humanRequests[0].answer.by, leadAiAdmin.id);
  assert.equal(saved.humanRequests[0].answer.ownerSaid, 'Prioritize this first');
});
