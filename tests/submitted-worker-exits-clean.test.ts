import { installedMaster } from './helpers/installed-master.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { api } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Principal, Work } from '../src/model.js';
import { activeContainedFailures, type ContainedStepFailure } from '../src/model/contained-step.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { loadMasterConfig, saveWorkerProfile } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { spawnHeadless, type HeadlessExec } from '../src/headless-session.js';
import { masterStatusReport } from '../src/cli/master-status.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const repository = 'owner/project';
type Credential = Principal & { token: string };
const operator: Credential = { id: 'human-operator', role: 'admin', sessionKind: 'human', token: `op-token-${'x'.repeat(32)}` };
const coordinator: Credential = { id: 'graphyard-master', role: 'coordinator', token: `coord-token-${'x'.repeat(32)}` };
const worker: Credential = { id: 'graphyard-claude-1', role: 'worker', sessionKind: 'ai', token: `worker-token-${'x'.repeat(32)}` };
const credentials = [operator, coordinator, worker];

const directories: string[] = [];
after(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('integration:submitted-worker-exits-clean — a supervised worker stopped by its own submission exits 0 with no launch failure in master status; other renewal refusals still exit non-zero and report a launch failure', { timeout: 60_000 }, async () => {
  const root = await temporaryDirectory('submitted-worker-repo');
  const credsDir = await temporaryDirectory('submitted-worker-creds');
  const binDir = await temporaryDirectory('submitted-worker-bin');
  const submittedWt = await temporaryDirectory('submitted-worker-wt-1');
  const refusedWt = await temporaryDirectory('submitted-worker-wt-2');
  directories.push(root, credsDir, binDir, submittedWt, refusedWt);

  const { git, head: baseSha } = await gitRepo({ root, files: { 'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }) } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  git('update-ref', 'refs/remotes/origin/main', baseSha);
  await writeFile(join(root, 'change.txt'), 'done\n', 'utf8');
  git('add', '.');
  git('commit', '-q', '-m', 'worker change');
  const headSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', baseSha);

  for (const dir of [submittedWt, refusedWt]) {
    const { git: wtGit } = await gitRepo({ root: dir, files: { 'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }) } });
    wtGit('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  }

  const store = await withDatabase('submitted-worker-exits-clean');
  await store.init();
  const engine = new Engine(store, 3, repository);
  engine.principals = credentials;
  engine.gitRunner = gitRunnerFor(root);
  const http = server(engine, credentials);
  const { port, close } = await listen(http);
  const url = `http://127.0.0.1:${port}`;

  try {
    const cliPath = resolve(process.cwd(), 'bin', 'mainworks.mjs');
    const statusFetch = async () => new Response(JSON.stringify({ actor: { id: coordinator.id, role: 'coordinator' }, repository, baseBranch: 'main', githubAppId: 1234 }));
    await installedMaster('submitted-worker-exits-clean', { root, input: { url, token: coordinator.token, cliPath, credentialDirectory: credsDir, herdrWorkspace: 'w1' }, fetcher: statusFetch as typeof fetch });

    const workerTokenFile = join(credsDir, 'worker.token');
    await writeFile(workerTokenFile, `${worker.token}\n`, { mode: 0o600 });
    await saveWorkerProfile(root, {
      name: 'worker-1',
      agentName: 'worker-1',
      principal: worker.id,
      kind: 'claude',
      mode: 'launch',
      credentialFile: workerTokenFile,
    }, async () => ({ actor: worker }));
    const config = await loadMasterConfig(root);
    const workerProfile = config.workers.find(w => w.name === 'worker-1')!;
    const hostId = config.hostId;
    const workerRegistry = registryFixture(hostname(), ['claude'], ['worker']);

    // Stand-in bwrap passes through to the wrapped command so the test does not require nested user namespaces.
    const fakeBwrap = join(binDir, 'bwrap');
    await writeFile(fakeBwrap, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
exec "$@"
`, 'utf8');
    await chmod(fakeBwrap, 0o755);

    const submittedMarker = join(binDir, 'submitted.marker');
    const startedRefusedMarker = join(binDir, 'refused-started.marker');

    // Stand-in claude: in submit mode, submits the item then stays alive until the supervisor stops it;
    // in hang mode, records that it started and stays alive until the supervisor stops it on lease loss.
    const fakeClaude = join(binDir, 'claude');
    await writeFile(fakeClaude, `#!${process.execPath}
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const mode = process.env.TEST_WORKER_MODE;
if (mode === 'submit') {
  (async () => {
    const res = await fetch(process.env.TEST_SUBMIT_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.GRAPHYARD_TOKEN,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify({ epoch: Number(process.env.TEST_EPOCH), head: process.env.TEST_HEAD }),
    });
    if (!res.ok) { console.error(await res.text()); process.exit(2); }
    fs.writeFileSync(${JSON.stringify(submittedMarker)}, 'submitted');
  })();
} else if (mode === 'hang') {
  fs.writeFileSync(${JSON.stringify(startedRefusedMarker)}, 'started');
}
setTimeout(() => {}, 30_000);
`, 'utf8');
    await chmod(fakeClaude, 0o755);

    // ---- Case 1: Worker submits, then next supervisor renewal is refused because this epoch was submitted ----
    let submittedWork = await engine.execute(operator, 'create', null, {
      title: 'Submitted worker exits cleanly',
      type: 'bug',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }],
    }, randomUUID());
    submittedWork = await engine.execute(operator, 'ready', submittedWork.id, {}, randomUUID());
    const submittedEpoch = 1;

    let submittedRunResult: { ok: boolean; error: unknown } | null = null;
    const trackingExec = (onResult: (result: { ok: boolean; error: unknown }) => void): HeadlessExec =>
      (file, args, options) => spawnHeadless(file, args, options).then(
        out => { onResult({ ok: true, error: null }); return out; },
        error => { onResult({ ok: false, error }); throw error; },
      );

    await withEnv({
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TEST_WORKER_MODE: 'submit',
      TEST_SUBMIT_URL: `${url}/api/work/${submittedWork.id}/submit`,
      TEST_EPOCH: String(submittedEpoch),
      TEST_HEAD: headSha,
    }, async () => {
      await dispatchWork(root, submittedWork, workerProfile, {
        coordinatorRoot: root,
        headless: trackingExec(result => { submittedRunResult = result; }),
        startupMs: 200,
        probe: workerRegistry.probe,
        prepare: async () => {
          const claimed = await engine.execute(worker, 'claim', submittedWork.id, {}, randomUUID());
          const branch = `graphyard/${submittedWork.key.toLowerCase()}-${claimed.epoch}`;
          await engine.execute(worker, 'workspace', submittedWork.id, { epoch: claimed.epoch, host: hostId, path: submittedWt, branch }, randomUUID());
          return { path: submittedWt, base: baseSha, branch, epoch: claimed.epoch };
        },
        release: async () => {},
      });
    });

    await until(() => existsSync(submittedMarker), 'worker submitted its head', 10_000, 50);
    await until(() => submittedRunResult !== null, 'supervisor stopped the submitted worker', 15_000, 50);

    // Allow post-exit settleHeadless to finish before checking server state and master status.
    await new Promise(resolve => setTimeout(resolve, 250));

    assert.equal(submittedRunResult!.ok, true, `Expected supervisor for submitted worker to exit 0, got error: ${submittedRunResult!.error instanceof Error ? submittedRunResult!.error.message : String(submittedRunResult!.error)}`);
    const fetchedSubmitted = (await api(url, coordinator.token, `work/${submittedWork.key}`)).body as Work & { containedFailures?: ContainedStepFailure[] };
    assert.equal(fetchedSubmitted.submission?.epoch, submittedEpoch, 'Expected work item to stay submitted');
    assert.equal(activeContainedFailures(fetchedSubmitted).length, 0, `Expected no contained worker failure after submission, got: ${JSON.stringify(fetchedSubmitted.containedFailures)}`);

    const masterApi = async (path: string) => (await api(url, coordinator.token, path)).body;
    const statusAfterSubmit = await masterStatusReport(root, config, masterApi);
    assert.ok(
      !statusAfterSubmit.attention.some(entry => entry.subject === submittedWork.key && /worker launch failed/i.test(entry.text)),
      `Expected no worker launch failure attention for ${submittedWork.key}, got: ${JSON.stringify(statusAfterSubmit.attention)}`,
    );

    // ---- Case 2: Refusal for another reason (lease released/lost) still exits non-zero and is reported ----
    let refusedWork = await engine.execute(operator, 'create', null, {
      title: 'Other refusal still reports launch failure',
      type: 'bug',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }],
    }, randomUUID());
    refusedWork = await engine.execute(operator, 'ready', refusedWork.id, {}, randomUUID());
    const refusedEpoch = 1;

    let refusedRunResult: { ok: boolean; error: unknown } | null = null;
    await withEnv({
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TEST_WORKER_MODE: 'hang',
    }, async () => {
      await dispatchWork(root, refusedWork, workerProfile, {
        coordinatorRoot: root,
        headless: trackingExec(result => { refusedRunResult = result; }),
        startupMs: 200,
        probe: workerRegistry.probe,
        prepare: async () => {
          const claimed = await engine.execute(worker, 'claim', refusedWork.id, {}, randomUUID());
          const branch = `graphyard/${refusedWork.key.toLowerCase()}-${claimed.epoch}`;
          await engine.execute(worker, 'workspace', refusedWork.id, { epoch: claimed.epoch, host: hostId, path: refusedWt, branch }, randomUUID());
          return { path: refusedWt, base: baseSha, branch, epoch: claimed.epoch };
        },
        release: async () => {},
      });
    });

    await until(() => existsSync(startedRefusedMarker), 'hanging worker started', 10_000, 50);
    // End the lease for a non-submission reason so the supervisor's next renewal gets a 409 refusal.
    await engine.execute(worker, 'release', refusedWork.id, { epoch: refusedEpoch, cause: 'simulated lease loss' }, randomUUID());
    await until(() => refusedRunResult !== null, 'supervisor stopped worker on non-submission refusal', 15_000, 50);
    await until(async () => {
      const current = (await api(url, coordinator.token, `work/${refusedWork.key}`)).body as Work & { containedFailures?: ContainedStepFailure[] };
      return activeContainedFailures(current).some(entry => entry.step === 'worker');
    }, 'non-submission refusal recorded as contained worker failure', 10_000, 50);

    assert.equal(refusedRunResult!.ok, false, 'Expected non-submission renewal refusal to still exit non-zero');
    const statusAfterRefusal = await masterStatusReport(root, config, masterApi);
    assert.ok(
      statusAfterRefusal.attention.some(entry => entry.subject === refusedWork.key && /worker launch failed/i.test(entry.text)),
      `Expected worker launch failure attention for ${refusedWork.key}, got: ${JSON.stringify(statusAfterRefusal.attention)}`,
    );
  } finally {
    await close();
    await store.close();
  }
});
