import { masterRunSchema } from '../src/master/profiles.js';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Work } from '../src/model.js';
import { loadMasterConfig, saveProducerProfile, setupMaster } from '../src/master/config.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { launchProducer, readProducerLedger, reconcileProducers } from '../src/producer.js';
import { narrowRoleRuntime, piRuntimeSchema } from '../src/runner/payloads.js';
import { clearRuns } from '../src/runner/registry.js';
import { startedAtOnce } from './helpers/launch-shell.js';
import type { FilesystemProbe } from '../src/install/worktree-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { patchEnv } from './helpers/env.js';
import { workFixture } from './helpers/work-fixture.js';
import { writePiExtensionStub } from './helpers/pi-fixture.js';

// GY-169 AC-3, proof integration:pi-narrow-roles. The master config selects the runtime of each
// narrow role; with `pi` the unit proof producer runs through the headless runner
// on a fake Pi — a wrapper command, configured exactly as `pi-a` would be, that loads the real
// Mainworks extension and makes the tool calls its scenario names the way Pi does, emitting Pi's
// JSONL — and what the run submitted is applied through the control-plane routes with the role's
// own credential. Without the setting it launches in Herdr as today.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const coordinatorToken = 'coordinator-token-'.padEnd(40, 'x'), producerToken = 'producer-token-'.padEnd(40, 'x');
const coordinatorStatus = (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch;
const H = 'c'.repeat(40), B = 'd'.repeat(40);
const durable: FilesystemProbe = async path => ({ probed: path, volatile: null, freeBytes: 200e9 });

async function installation(runtimes?: { producer?: 'herdr' | 'pi' }) {
  const scratch = await realpath(await temporaryDirectory('pi-roles'));
  const root = join(scratch, 'repository'), credentials = join(scratch, 'credentials'), managed = join(scratch, 'data', 'worktrees');
  await mkdir(credentials, { mode: 0o700 });
  const { git } = await gitRepo({ root, files: { 'README.md': 'narrow roles\n' }, message: 'initial' });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await setupMaster(root, { url: 'https://graphyard.example', token: coordinatorToken, cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'workspace', run: { worktreeRoot: managed } }, coordinatorStatus, { probe: durable });
  const producerFile = join(credentials, 'producer.token');
  await writeFile(producerFile, producerToken, { mode: 0o600 });
  await saveProducerProfile(root, { name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'codex', credentialFile: producerFile }, async () => ({ actor: { id: 'proof-runner', role: 'producer', proofs: ['unit:*', 'integration:*'] } }));
  const { wrapper, bin, scenario } = await writePiExtensionStub(scratch);
  const file = join(root, '.graphyard/master.json'), config = JSON.parse(await readFile(file, 'utf8'));
  if (runtimes) config.run = { ...config.run, runtimes, pi: { command: wrapper, model: 'zai/glm-5.3-flash' } };
  await writeFile(file, JSON.stringify(masterConfigSchema.parse(config), null, 2), { mode: 0o600 });
  const posted: { url: string; auth: string | null; body: any }[] = [];
  let answer = (_url: string): Response => new Response('{}', { status: 200 });
  const fetcher = (async (url: string, init: RequestInit) => { posted.push({ url: String(url), auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) }); return answer(String(url)); }) as typeof fetch;
  return { root, managed, scenario, posted, fetcher, bin, answer: (next: typeof answer) => { answer = next; }, cleanup: () => { clearRuns(); } };
}

function work(key: string, group: string, proofs: string[], overrides: Partial<Work> = {}): Work {
  const candidate = { sha: H, baseSha: B, pr: 169, branch: `graphyard/${key.toLowerCase()}-1`, author: 'implementer' };
  const request = { id: `request-${key}-${group}`, kind: 'producer', sha: H, baseSha: B, policyRevision: 4, pr: 169, group, proofs, state: 'requested', requestedAt: new Date().toISOString(), reason: 'r' };
  return workFixture({ key, title: 'Narrow roles', priority: 1,
    criteria: [{ id: 'AC-2', text: 'Typed tools', proofs: ['unit:pi-mainworks-tools'] }, { id: 'AC-5', text: 'Guard', proofs: ['unit:pi-destructive-guard'] }, { id: 'AC-3', text: 'Roles', proofs: ['integration:pi-narrow-roles'] }],
    stage: 'review', revision: 3, policyRevision: 4, epoch: 1, candidate, submission: { epoch: 1, pr: 169 }, gates: [], implementers: ['implementer'],
    observation: { at: new Date().toISOString(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true, files: [], scopeFiles: [] },
    autoDispatch: { review: null, producers: [request], history: [] } as never, ...overrides });
}
const requestOf = (item: Work) => item.autoDispatch!.producers[0] as any;
function herdr(calls: string[][] = []) {
  let pane = 0;
  return (_command: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'tab') { pane++; return JSON.stringify({ result: { type: 'tab_created', root_pane: { pane_id: `pane-${pane}`, tab_id: `tab-${pane}` }, tab: { tab_id: `tab-${pane}` } } }); }
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ result: { agents: [] } });
    return startedAtOnce(args) ?? JSON.stringify({ result: args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {} });
  };
}
const evidence = (proof: string, result = 'pass') => ({ proof, sha: H, baseSha: B, policyRevision: 4, result, executed: 3, skipped: 0, exercise: { criterion: 'AC-2', behaviour: 'schema checks removed', result: 'fail', executed: 3 } });

test('integration:pi-narrow-roles the master config selects each narrow role\'s runtime, and an absent setting is today\'s Herdr launch', () => {
  assert.equal(narrowRoleRuntime(undefined, 'producer', 'unit'), 'herdr');
  assert.equal(narrowRoleRuntime({}, 'producer', 'unit'), 'herdr');
  assert.equal(narrowRoleRuntime({ runtimes: { producer: 'pi' } }, 'producer', 'unit'), 'pi');
  assert.equal(narrowRoleRuntime({ runtimes: { producer: 'pi' } }, 'producer', 'integration'), 'herdr', 'only the unit proof producer runs on Pi');
  assert.throws(() => masterRunSchema.parse({ runtimes: { producer: 'opencode' } }), 'an unknown runtime is refused at load');
  assert.deepEqual(masterRunSchema.parse({ runtimes: { approver: 'pi' }, pi: { approverTimeoutMinutes: 10 } }).runtimes, {}, 'the retired approver settings still load and are dropped');
  assert.deepEqual(masterRunSchema.parse({ runtimes: { future: 'pi' } }).runtimes, { future: 'pi' }, 'unknown settings survive without becoming selectable roles');
  assert.deepEqual(piRuntimeSchema.parse({}), { command: 'pi', model: 'zai/glm-5.3-flash' });
});

test('integration:pi-narrow-roles with pi selected the unit proof producer runs headless, its evidence is submitted as the producer principal, and the session record keeps the run', async () => {
  const { root, scenario, posted, fetcher, bin, cleanup } = await installation({ producer: 'pi' });
  const restorePath = patchEnv({ PATH: `${bin}:${process.env.PATH}` });
  try {
    const proofs = ['unit:pi-mainworks-tools', 'unit:pi-destructive-guard'];
    const item = work('GY-89', 'unit', proofs);
    await writeFile(scenario, JSON.stringify({ calls: [
      { tool: 'bash', input: { command: 'rm -rf "$WORKTREE"/node_modules' } },
      { tool: 'graphyard_submit_evidence', input: evidence(proofs[0]) },
      { tool: 'graphyard_submit_evidence', input: evidence(proofs[1], 'fail') },
    ] }));
    const config = await loadMasterConfig(root);
    const launched = await launchProducer(root, item, requestOf(item), config.producers[0], [], new Date().toISOString(), { fetcher, filesystem: durable, probe: registryFixture(config.hostId!, ['pi'], ['producer']).probe }) as any;
    assert.equal(launched.runtime, 'pi');
    assert.equal(launched.pane, null);
    let ledger = await readProducerLedger(root);
    assert.deepEqual(ledger.producers.map(record => [record.state, record.runtime, record.pane, record.principal]), [['pending', 'pi', null, 'proof-runner']]);

    const run = await launched.settled;
    assert.deepEqual(run.result, { ok: true, tool: 'graphyard_submit_evidence', submitted: 2 });
    assert.deepEqual(posted.map(call => [call.url, call.auth, call.body.proof, call.body.result]), [
      ['https://graphyard.example/api/work/id-GY-89/evidence', `Bearer ${producerToken}`, proofs[0], 'pass'],
      ['https://graphyard.example/api/work/id-GY-89/evidence', `Bearer ${producerToken}`, proofs[1], 'fail'],
    ], 'each proof submitted on the evidence route with the producer credential');
    const { environment, ...submitted } = posted[0].body;
    assert.deepEqual(submitted, evidence(proofs[0]), 'the validated payload, unchanged');
    assert.equal(environment, 'pi default on pi-fixture', 'the run names the registry account it ran on');
    assert.ok(run.events.some((event: any) => event.kind === 'tool-end' && event.tool === 'bash' && event.error && /Mainworks refused this command/.test(event.text)), 'the destructive-command guard ran in the session');
    const launch = JSON.parse(await readFile(`${scenario}.launched`, 'utf8'));
    assert.equal(launch.role, 'producer');
    assert.equal(launch.cwd, launched.checkout, 'the run works in the session directory allocated for it');

    // The session record keeps the run: its events, result, and what became of each submission.
    ledger = await readProducerLedger(root);
    const kept = ledger.producers[0].run!;
    assert.deepEqual(kept.applied.map(entry => [entry.subject, entry.outcome]), [[`proof ${proofs[0]}`, 'applied'], [`proof ${proofs[1]}`, 'applied']]);
    assert.ok(kept.endedAt && kept.events.length > 0);

    // Trust is the control plane's: reconciliation settles the record from the evidence the server
    // holds, exactly as for a Herdr session, and removes the checkout.
    const trusted = proofs.map((proof, index) => ({ proof, sha: H, baseSha: B, policyRevision: 4, result: index ? 'fail' : 'pass', executed: 3, skipped: 0, trusted: true }));
    await reconcileProducers(root, config, [{ ...item, evidence: trusted } as any], [], { run: herdr() });
    ledger = await readProducerLedger(root);
    assert.equal(ledger.producers[0].state, 'completed');
    assert.match(ledger.producers[0].resolution!, /trusted evidence failed for unit:pi-destructive-guard/);
    assert.equal(existsSync(launched.checkout), false);
  } finally { restorePath(); await cleanup(); }
});

test('integration:pi-narrow-roles without the setting, and for non-unit proof groups, the roles launch in Herdr as today', async () => {
  const { root, scenario, cleanup } = await installation();
  try {
    await writeFile(scenario, JSON.stringify({ calls: [] }));
    const config = await loadMasterConfig(root);
    assert.equal(config.run.runtimes, undefined);
    const item = work('GY-90', 'unit', ['unit:pi-mainworks-tools']);
    const calls: string[][] = [];
    const launched = await launchProducer(root, item, requestOf(item), config.producers[0], [], new Date().toISOString(), { run: herdr(calls), filesystem: durable, probe: registryFixture(config.hostId!, ['codex'], ['producer']).probe }) as any;
    assert.equal(launched.pane, 'pane-1', 'a Herdr pane was created');
    assert.equal(launched.runtime, undefined);
    assert.ok(calls.some(args => args[0] === 'tab' && args[1] === 'create'));
    assert.equal((await readProducerLedger(root)).producers[0].runtime, undefined);
    assert.equal(existsSync(`${scenario}.launched`), false, 'Pi was never started');
  } finally { await cleanup(); }

  const selected = await installation({ producer: 'pi' });
  try {
    const config = await loadMasterConfig(selected.root);
    const item = work('GY-91', 'integration', ['integration:pi-narrow-roles']);
    const launched = await launchProducer(selected.root, item, requestOf(item), config.producers[0], [], new Date().toISOString(), { run: herdr(), filesystem: durable, probe: registryFixture(config.hostId!, ['codex'], ['producer']).probe }) as any;
    assert.equal(launched.pane, 'pane-1', 'an integration group still launches in Herdr');
    assert.equal(existsSync(`${selected.scenario}.launched`), false);
  } finally { await selected.cleanup(); }
});
