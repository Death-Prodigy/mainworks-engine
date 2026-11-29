import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { api } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loadMasterConfig, saveProducerProfile, saveWorkerProfile, setupMaster } from '../src/master/config.js';
import { launchProducer } from '../src/producer.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { main as runCli } from '../src/cli/index.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { withEnv } from './helpers/env.js';
import { spawnHeadless } from '../src/headless-session.js';
import { piRunner } from '../src/runner/pi.js';
import { activeContainedFailures, type ContainedStepFailure } from '../src/model/contained-step.js';

const repository = 'owner/project';
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const worker: Principal = { id: 'graphyard-claude-1', role: 'worker' };
const producer: Principal = { id: 'prover-1', role: 'producer', proofs: ['unit:*'] };
const credentials = [coordinator, worker, producer].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string;
useTestStore('contained-proof-worker-repro', { repository, credentials }, ctx => { ({ store, url } = ctx); });

const directories: string[] = [];
after(async () => { for (const directory of directories) await rm(directory, { recursive: true, force: true }).catch(() => {}); });

const insert = async (work: Work) => {
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  return work;
};

async function captureStdout(fn: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await fn(); } finally { console.log = origLog; }
  return lines.join('\n');
}

function initGitRepo(root: string) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
  }).trim();
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  return git;
}

test('integration:contained-proof-worker-repro — fails a stand-in contained proof run and worker launch, records masked confined commands on the item, and reruns each through repro', async () => {
  const root = await temporaryDirectory('repro-proof-worker-repo');
  const credsDir = await temporaryDirectory('repro-proof-worker-creds');
  const binDir = await temporaryDirectory('repro-proof-worker-bin');
  const worktreeDir = await temporaryDirectory('repro-proof-worker-wt');
  const proofMarker = join(binDir, 'proof-bwrap.log');
  const workerMarker = join(binDir, 'worker-bwrap.log');
  directories.push(root, credsDir, binDir, worktreeDir);

  // Stand-in bwrap: lets the mount-namespace probe (`-- true`) succeed, and fails stand-in pi (proof) and claude (worker) runs.
  const fakeBwrap = join(binDir, 'bwrap');
  await writeFile(fakeBwrap, `#!/bin/sh
case "$*" in
  *"--mode json"*)
    echo "proof-bwrap:$0:$*" >> ${JSON.stringify(proofMarker)}
    echo "stand-in proof bwrap failure: sandbox refused write" >&2
    exit 1
    ;;
  *" claude "*|*"/claude "*)
    echo "worker-bwrap:$0:$*" >> ${JSON.stringify(workerMarker)}
    echo "stand-in worker bwrap failure: runtime exploded inside confinement" >&2
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`, 'utf8');
  await chmod(fakeBwrap, 0o755);

  const fakePi = join(binDir, 'pi');
  await writeFile(fakePi, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(fakePi, 0o755);

  const fakeClaude = join(binDir, 'claude');
  await writeFile(fakeClaude, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(fakeClaude, 0o755);

  // Stand-in CLI for `mainworks watch KEY EPOCH -- <confined-cmd...>`: runs the command after `--` and propagates its exit code.
  const fakeCli = join(binDir, 'fake-cli.mjs');
  await writeFile(fakeCli, `import { spawnSync } from 'node:child_process';
const sep = process.argv.indexOf('--');
if (sep < 0 || sep + 1 >= process.argv.length) process.exit(2);
const res = spawnSync(process.argv[sep + 1], process.argv.slice(sep + 2), { stdio: 'inherit' });
process.exit(res.status ?? 1);
`, 'utf8');

  const git = initGitRepo(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }), 'utf8');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', baseSha);
  await writeFile(join(root, 'feature.txt'), 'change\n', 'utf8');
  git('add', '.');
  git('commit', '-q', '-m', 'head');
  const headSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', baseSha);

  // Also initialize the assigned worktree directory for the worker launch.
  const wtGit = initGitRepo(worktreeDir);
  await writeFile(join(worktreeDir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }), 'utf8');
  wtGit('add', '.');
  wtGit('commit', '-q', '-m', 'base');

  const statusFetch = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository, baseBranch: 'main', githubAppId: 1234 }));
  await setupMaster(root, { url, token: tokenOf(coordinator), cliPath: fakeCli, credentialDirectory: credsDir, herdrWorkspace: 'w1' }, statusFetch as typeof fetch);

  const producerTokenFile = join(credsDir, 'producer.token');
  await writeFile(producerTokenFile, `${tokenOf(producer)}\n`, { mode: 0o600 });
  const workerTokenFile = join(credsDir, 'worker.token');
  await writeFile(workerTokenFile, `${tokenOf(worker)}\n`, { mode: 0o600 });

  await saveProducerProfile(root, { name: 'prover-1', principal: producer.id, agentName: 'prover-1', credentialFile: producerTokenFile, kind: 'pi', concurrency: 2 }, async () => ({ actor: { id: producer.id, role: 'producer', proofs: ['unit:*'] } }));
  await saveWorkerProfile(root, { name: 'worker-1', principal: worker.id, agentName: 'worker-1', credentialFile: workerTokenFile, kind: 'claude', mode: 'launch' }, async () => ({ actor: worker }));

  const config = await loadMasterConfig(root);

  // ---- Part 1: Failed contained proof run ----
  const candidate = { sha: headSha, baseSha, pr: 21, branch: 'graphyard/gy-4158-1', author: worker.id };
  const proofWork = workFixture({
    id: randomUUID(),
    key: 'GY-4158',
    type: 'feature',
    title: 'Stand-in contained proof run failure',
    priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:demo'] }],
    stage: 'acceptance',
    revision: 2,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    stageEnteredAt: new Date().toISOString(),
    epoch: 1,
    candidate,
    submission: { epoch: 1, pr: 21 },
    workspaces: [{ host: 'h', path: worktreeDir, branch: candidate.branch, epoch: 1, owner: worker.id }],
    gates: [],
    implementers: [worker.id],
    observation: observationFixture(candidate, { source: 'control-plane', protected: false, files: ['feature.txt'] }),
  });
  reconcileAutoDispatch(proofWork, [proofWork], new Date());
  const producerRequest = {
    id: 'producer-unit-repro',
    kind: 'producer' as const,
    group: 'unit' as const,
    proofs: ['unit:demo'],
    sha: headSha,
    baseSha,
    policyRevision: proofWork.policyRevision,
    pr: 21,
    requestedAt: new Date().toISOString(),
    reason: 'unproven',
    state: 'requested' as const,
  };
  proofWork.autoDispatch!.producers.push(producerRequest);
  await insert(proofWork);

  const proofRawSecret = `proof-secret-${'p'.repeat(16)}`;
  const proofProfile = config.producers.find(p => p.name === 'prover-1')!;
  const proofRegistry = registryFixture(hostname(), ['pi'], ['producer']);

  const launchedProof = await withEnv({
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    PROOF_API_SECRET: proofRawSecret,
    PROOF_VISIBLE: 'proof-ok',
  }, async () => {
    const res = await launchProducer(root, proofWork, producerRequest, proofProfile, [], new Date().toISOString(), {
      coordinatorRoot: root,
      probe: proofRegistry.probe,
    });
    if ('settled' in res && res.settled) await res.settled;
    return res;
  });
  assert.equal('runtime' in launchedProof ? launchedProof.runtime : null, 'pi');

  const fetchedProofWork = (await api(url, tokenOf(coordinator), `work/${proofWork.key}`)).body as Work & { containedFailures?: ContainedStepFailure[] };
  const proofFailure = fetchedProofWork.containedFailures?.find(entry => entry.step === 'proof');
  assert.ok(proofFailure, `Expected a recorded proof contained failure, got: ${JSON.stringify(fetchedProofWork.containedFailures)}`);
  assert.equal(proofFailure.argv[0], fakeBwrap, `Expected exact confined bwrap command, got: ${proofFailure.argv.join(' ')}`);
  assert.ok(!proofFailure.argv.includes('/bin/sh'), `Expected no /bin/sh launch wrapper in proof argv: ${proofFailure.argv.join(' ')}`);
  assert.ok(proofFailure.argv.includes('pi'), `Expected pi runtime in proof argv: ${proofFailure.argv.join(' ')}`);
  assert.equal(proofFailure.env.PROOF_API_SECRET, '[redacted]', 'Expected proof secret env key masked');
  assert.equal(proofFailure.env.PROOF_VISIBLE, 'proof-ok', 'Expected non-secret proof env preserved');
  assert.equal(proofFailure.repro, `mainworks repro proof ${proofWork.key}`);
  assert.ok(!JSON.stringify(fetchedProofWork).includes(proofRawSecret), 'Raw proof secret must not appear on the item');

  // Verify `mainworks repro proof GY-4158` reruns the exact confined command and prints where its output went.
  const proofReproOut = await withEnv({
    MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator), GRAPHYARD_URL: url, GRAPHYARD_TOKEN: tokenOf(coordinator),
    GRAPHYARD_TOKEN_FILE: undefined, MAINWORKS_TOKEN_FILE: undefined,
  }, () => captureStdout(() => runCli(['repro', 'proof', proofWork.key])));
  const proofOutMatch = /Output:\s*(\S+)/.exec(proofReproOut);
  assert.ok(proofOutMatch, `Expected repro proof to print Output: <path>, got:\n${proofReproOut}`);
  const proofLog = await readFile(proofOutMatch[1]!, 'utf8');
  assert.match(proofLog, /stand-in proof bwrap failure: sandbox refused write/);
  const proofRuns = (await readFile(proofMarker, 'utf8')).trim().split('\n');
  assert.ok(proofRuns.length >= 2, `Expected stand-in proof bwrap to run initially and again via repro, got ${proofRuns.length}`);

  // ---- Part 2: Failed contained worker launch ----
  const workerWork = workFixture({
    id: randomUUID(),
    key: 'GY-4159',
    type: 'feature',
    title: 'Stand-in contained worker launch failure',
    priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:demo'] }],
    stage: 'build',
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    stageEnteredAt: new Date().toISOString(),
    epoch: 0,
    ready: true,
    workspaces: [],
    gates: [],
  });
  await insert(workerWork);

  const workerRawSecret = `worker-secret-${'w'.repeat(16)}`;
  const workerProfile = config.workers.find(w => w.name === 'worker-1')!;
  const workerRegistry = registryFixture(hostname(), ['claude'], ['worker']);

  await withEnv({
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    WORKER_API_SECRET: workerRawSecret,
    WORKER_VISIBLE: 'worker-ok',
  }, async () => {
    await assert.rejects(
      dispatchWork(root, workerWork, workerProfile, {
        coordinatorRoot: root,
        headless: spawnHeadless,
        startupMs: 5_000,
        probe: workerRegistry.probe,
        prepare: async () => ({ path: worktreeDir, base: baseSha, branch: 'graphyard/gy-4159-1', epoch: 1 }),
        release: async () => {},
      }),
      /exited at once/i,
    );
  });

  const fetchedWorkerWork = (await api(url, tokenOf(coordinator), `work/${workerWork.key}`)).body as Work & { containedFailures?: ContainedStepFailure[] };
  const workerFailure = fetchedWorkerWork.containedFailures?.find(entry => entry.step === 'worker');
  assert.ok(workerFailure, `Expected a recorded worker contained failure, got: ${JSON.stringify(fetchedWorkerWork.containedFailures)}`);
  assert.ok(workerFailure.argv[0] === 'bwrap' || workerFailure.argv[0] === fakeBwrap, `Expected exact confined bwrap command, got: ${workerFailure.argv.join(' ')}`);
  assert.ok(!workerFailure.argv.includes('/bin/sh'), `Expected no /bin/sh launch wrapper in worker argv: ${workerFailure.argv.join(' ')}`);
  assert.ok(!workerFailure.argv.includes('watch'), `Expected no watch supervisor wrapper in worker argv: ${workerFailure.argv.join(' ')}`);
  assert.ok(workerFailure.argv.includes('claude'), `Expected claude runtime in worker argv: ${workerFailure.argv.join(' ')}`);
  assert.equal(workerFailure.env.WORKER_API_SECRET, '[redacted]', 'Expected worker secret env key masked');
  assert.equal(workerFailure.env.WORKER_VISIBLE, 'worker-ok', 'Expected non-secret worker env preserved');
  assert.equal(workerFailure.repro, `mainworks repro worker ${workerWork.key}`);
  assert.ok(!JSON.stringify(fetchedWorkerWork).includes(workerRawSecret), 'Raw worker secret must not appear on the item');

  // Verify `master status` exposes both active failures and repro commands.
  const masterApi = async (path: string) => (await api(url, tokenOf(coordinator), path)).body;
  const status = await masterStatusReport(root, config, masterApi);
  assert.ok(status.attention.some(entry => entry.subject === proofWork.key && entry.next.includes(`mainworks repro proof ${proofWork.key}`)), 'Expected master status attention for proof failure');
  assert.ok(status.attention.some(entry => entry.subject === workerWork.key && entry.next.includes(`mainworks repro worker ${workerWork.key}`)), 'Expected master status attention for worker failure');
  assert.equal(activeContainedFailures(fetchedProofWork).length, 1);
  assert.equal(activeContainedFailures(fetchedWorkerWork).length, 1);

  // Verify `mainworks repro worker GY-4159` reruns the exact confined command and prints where its output went.
  const workerReproOut = await withEnv({
    MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator), GRAPHYARD_URL: url, GRAPHYARD_TOKEN: tokenOf(coordinator),
    GRAPHYARD_TOKEN_FILE: undefined, MAINWORKS_TOKEN_FILE: undefined,
  }, () => captureStdout(() => runCli(['repro', 'worker', workerWork.key])));
  const workerOutMatch = /Output:\s*(\S+)/.exec(workerReproOut);
  assert.ok(workerOutMatch, `Expected repro worker to print Output: <path>, got:\n${workerReproOut}`);
  const workerLog = await readFile(workerOutMatch[1]!, 'utf8');
  assert.match(workerLog, /stand-in worker bwrap failure: runtime exploded inside confinement/);
  const workerRuns = (await readFile(workerMarker, 'utf8')).trim().split('\n');
  assert.ok(workerRuns.length >= 2, `Expected stand-in worker bwrap to run initially and again via repro, got ${workerRuns.length}`);

  // ---- Part 3: Later success on the same head clears each failure so errors never stay false ----
  const evidenceRes = await api(url, tokenOf(producer), `work/${proofWork.id}/evidence`, {
    body: { proof: 'unit:demo', sha: headSha, baseSha, policyRevision: proofWork.policyRevision, result: 'pass', executed: 1, skipped: 0 },
  });
  assert.equal(evidenceRes.status, 200, `Expected trusted proof evidence to be accepted: ${JSON.stringify(evidenceRes.body)}`);
  const clearedProofWork = (await api(url, tokenOf(coordinator), `work/${proofWork.key}`)).body as Work & { containedFailures?: ContainedStepFailure[] };
  assert.equal(activeContainedFailures(clearedProofWork).length, 0, 'Expected proof failure to clear once trusted evidence is accepted on the same head');

  let finishWorker!: () => void;
  const workerLifetime = new Promise<void>(resolve => { finishWorker = resolve; });
  await withEnv({ PATH: `${binDir}:${process.env.PATH ?? ''}` }, async () => {
    await dispatchWork(root, fetchedWorkerWork, workerProfile, {
      coordinatorRoot: root,
      headless: async () => { await workerLifetime; return ''; },
      startupMs: 40,
      probe: workerRegistry.probe,
      prepare: async () => ({ path: worktreeDir, base: baseSha, branch: 'graphyard/gy-4159-2', epoch: 2 }),
      release: async () => {},
    });
  });
  finishWorker();
  const clearedWorkerWork = (await api(url, tokenOf(coordinator), `work/${workerWork.key}`)).body as Work & { containedFailures?: ContainedStepFailure[] };
  assert.equal(activeContainedFailures(clearedWorkerWork).length, 0, 'Expected worker failure to clear once a later launch starts and outlives its startup window');

  const statusAfter = await masterStatusReport(root, config, masterApi);
  assert.ok(!statusAfter.attention.some(entry => entry.subject === proofWork.key && entry.next.includes('mainworks repro proof')), 'Expected master status to drop cleared proof failure');
  assert.ok(!statusAfter.attention.some(entry => entry.subject === workerWork.key && entry.next.includes('mainworks repro worker')), 'Expected master status to drop cleared worker failure');

  // Verify piRunner under systemd containment records systemd-run (without --unit) + bwrap, never /bin/sh.
  const systemdRunDir = await temporaryDirectory('repro-systemd-proof');
  directories.push(systemdRunDir);
  const runner = piRunner({
    command: fakePi,
    containment: 'systemd',
    confine: () => [fakeBwrap, '--ro-bind', '/', '/', '--'],
    spawn: (() => { throw new Error('systemd-run unavailable in test'); }) as unknown as typeof import('node:child_process').spawn,
  });
  const run = runner.start('prove AC-1', { cwd: binDir, env: { PROOF_TOKEN: 'secret-val' }, tool: 'graphyard_submit_evidence', validate: x => x, timeoutMs: 5_000, runs: systemdRunDir });
  const result = await run.result();
  assert.equal(result.ok, false);
  assert.ok(run.containedStep, 'Expected piRunner to expose containedStep');
  assert.equal(run.containedStep.argv[0], 'systemd-run');
  assert.ok(!run.containedStep.argv.some(word => word.startsWith('--unit')), `Expected --unit stripped from systemd-run argv: ${run.containedStep.argv.join(' ')}`);
  assert.ok(!run.containedStep.argv.includes('/bin/sh'), `Expected /bin/sh unwrapped from systemd-run argv: ${run.containedStep.argv.join(' ')}`);
  assert.ok(run.containedStep.argv.includes(fakeBwrap), `Expected bwrap preserved in systemd-run argv: ${run.containedStep.argv.join(' ')}`);
});
