import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { api } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { launchReview, saveReviewerProfile } from '../src/reviewer.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { main as runCli } from '../src/cli/index.js';
import { hostname } from 'node:os';
import { registryFixture } from './helpers/registry-fixture.js';
import { withEnv } from './helpers/env.js';
import { spawnHeadless, startHeadlessWorker } from '../src/headless-session.js';
import { startReviewServe } from '../src/review-serve.js';
import { piRunner } from '../src/runner/pi.js';
import { clearRuns } from '../src/runner/registry.js';
import { activeContainedFailures, attachContainedStep, containedStepOf, stripSystemdUnit, unwrappedLaunchArgv } from '../src/model/contained-step.js';

const repository = 'owner/project';
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const worker: Principal = { id: 'graphyard-claude-1', role: 'worker' };
const reader: Principal = { id: 'viewer-1', role: 'reader' };
const producer: Principal = { id: 'prover-1', role: 'producer' };
const operatorAgent: Principal = { id: 'master-agent', role: 'operator-agent' };
const credentials = [coordinator, worker, reader, producer, operatorAgent].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string;
useTestStore('contained-step-repro', { repository, credentials }, ctx => { ({ store, url } = ctx); });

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

test('integration:contained-step-repro — fails a stand-in contained review, records masked bwrap command on the item and master status, and reruns it through repro', async () => {
  const root = await temporaryDirectory('repro-review-repo');
  const credsDir = await temporaryDirectory('repro-review-creds');
  const binDir = await temporaryDirectory('repro-review-bin');
  const markerFile = join(binDir, 'repro-runs.log');
  directories.push(root, credsDir, binDir);

  // Create a stand-in bwrap executable that logs its invocation, prints a diagnostic, and exits 1.
  const fakeBwrap = join(binDir, 'bwrap');
  await writeFile(fakeBwrap, `#!/bin/sh
echo "repro-invoked:$0:$*" >> ${JSON.stringify(markerFile)}
echo "stand-in bwrap failure: npm ci exploded inside confinement" >&2
exit 1
`, 'utf8');
  await chmod(fakeBwrap, 0o755);

  const fakeBrowser = join(binDir, 'agent-browser');
  await writeFile(fakeBrowser, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(fakeBrowser, 0o755);

  // Initialize a git repo with a base commit and a candidate head that changes package-lock.json and declares e2e.serve.
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { build: 'true' } }), 'utf8');
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: {} }), 'utf8');
  await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: { command: 'node -e "setTimeout(()=>{},1000)"', url: 'http://127.0.0.1:49999/healthz', readySeconds: 2 } } }), 'utf8');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', baseSha);

  // Head commit changes package-lock.json so shareDependencies skips and triggers containedInstall (bwrap ... npm ci).
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: { 'x': {} } }), 'utf8');
  await mkdir(join(root, 'web'), { recursive: true });
  await writeFile(join(root, 'web/app.tsx'), 'export const x = 1;\n', 'utf8');
  git('add', '.');
  git('commit', '-q', '-m', 'head');
  const headSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', baseSha);

  const statusFetch = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository, baseBranch: 'main', githubAppId: 1234 }));
  await setupMaster(root, { url, token: tokenOf(coordinator), cliPath: '/bin/true', credentialDirectory: credsDir, herdrWorkspace: 'w1' }, statusFetch as typeof fetch);
  await saveReviewerProfile(root, { name: 'reviewer-1', agentName: 'review-claude-1', kind: 'claude', concurrency: 4 });
  const config = await loadMasterConfig(root);

  const candidate = { sha: headSha, baseSha, pr: 11, branch: 'graphyard/gy-4120-1', author: worker.id };
  const work = workFixture({
    id: randomUUID(),
    key: 'GY-4120',
    type: 'feature',
    title: 'Stand-in contained review failure',
    priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:smoke'] }],
    stage: 'review',
    revision: 2,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    stageEnteredAt: new Date().toISOString(),
    epoch: 1,
    candidate,
    submission: { epoch: 1, pr: 11 },
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: worker.id }],
    gates: [],
    implementers: [worker.id],
    observation: observationFixture(candidate, { source: 'control-plane', protected: false, files: ['web/app.tsx', 'package-lock.json'] }),
  });
  reconcileAutoDispatch(work, [work], new Date());
  await insert(work);

  // Fake credentials are assembled at runtime so the secrets scan never sees a literal key.
  const rawSecret = `review-secret-${'x'.repeat(16)}`;
  const rawGhToken = `ghp_${'a'.repeat(30)}`;
  const registry = registryFixture(hostname(), ['claude'], ['reviewer']);

  // Run product review with our stand-in bwrap on PATH and secrets in process.env.
  await withEnv({
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    REVIEW_API_SECRET: rawSecret,
    REVIEW_GH_VALUE: rawGhToken,
    BUILD_PROFILE: 'visible-value',
  }, async () => {
    await assert.rejects(
      launchReview(root, work, 'reviewer-1', [], new Date().toISOString(), {
        product: true,
        requestId: 'req-product-repro-1',
        browserTool: () => fakeBrowser,
        probe: registry.probe,
        sandbox: null,
      }),
      /failed in the review checkout/i,
    );
  });

  // 1. Verify the recorded contained failure on the item has exact argv, masked secrets, and repro command.
  const fetched = (await api(url, tokenOf(coordinator), `work/${work.key}`)).body as Work & { containedFailures?: Array<{ step: string; argv: string[]; cwd: string; env: Record<string, string>; error: string; repro?: string }> };
  assert.ok(Array.isArray(fetched.containedFailures) && fetched.containedFailures.length >= 1, 'Expected containedFailures recorded on the item');
  const failure = fetched.containedFailures.find(entry => entry.step === 'review');
  assert.ok(failure, 'Expected a recorded review contained failure');
  assert.equal(failure.argv[0], fakeBwrap, 'Expected exact bwrap executable recorded');
  assert.ok(failure.argv.includes('npm') && failure.argv.includes('ci'), `Expected npm ci in recorded argv: ${failure.argv.join(' ')}`);
  assert.equal(failure.env.REVIEW_API_SECRET, '[redacted]', 'Expected secret env key to be masked');
  assert.equal(failure.env.REVIEW_GH_VALUE, '[redacted]', 'Expected GitHub token value to be masked');
  assert.equal(failure.env.BUILD_PROFILE, 'visible-value', 'Expected non-secret env var preserved');
  assert.equal(failure.repro, `mainworks repro review ${work.key}`);
  const serialized = JSON.stringify(fetched);
  assert.ok(!serialized.includes(rawSecret), 'Raw secret must not appear anywhere on the item');
  assert.ok(!serialized.includes(rawGhToken), 'Raw GitHub token must not appear anywhere on the item');

  // 2. Verify master status exposes the recorded contained failure and an attention line with the repro command.
  const masterApi = async (path: string) => (await api(url, tokenOf(coordinator), path)).body;
  const status = await masterStatusReport(root, config, masterApi);
  const statusItem = status.items.find(entry => entry.key === work.key) as { key: string; containedFailures?: typeof fetched.containedFailures } | undefined;
  assert.ok(statusItem?.containedFailures?.some(entry => entry.step === 'review' && entry.argv[0] === fakeBwrap), 'Expected master status item to include containedFailures');
  assert.ok(status.attention.some(entry => entry.subject === work.key && entry.next.includes(`mainworks repro review ${work.key}`)), 'Expected master status attention to name the repro command');

  // 3. Rerun through `mainworks repro review GY-4120` and verify it prints the command first, runs it, and prints where its output went.
  const reproOut = await withEnv({ MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator), GRAPHYARD_URL: url, GRAPHYARD_TOKEN: tokenOf(coordinator), GRAPHYARD_TOKEN_FILE: undefined, MAINWORKS_TOKEN_FILE: undefined }, () =>
    captureStdout(() => runCli(['repro', 'review', work.key])),
  );
  assert.ok(reproOut.indexOf('Command:') >= 0 && reproOut.indexOf('Command:') < reproOut.indexOf('Repro '), `Expected Command: printed before execution, got:\n${reproOut}`);
  const outputMatch = /Output:\s*(\S+)/.exec(reproOut);
  assert.ok(outputMatch, `Expected repro to print Output: <path>, got:\n${reproOut}`);
  const outputPath = outputMatch[1]!;
  const logged = await readFile(outputPath, 'utf8');
  assert.match(logged, /stand-in bwrap failure: npm ci exploded inside confinement/);
  const runs = (await readFile(markerFile, 'utf8')).trim().split('\n');
  assert.ok(runs.length >= 2, `Expected stand-in bwrap to have run initially and again via repro, got ${runs.length} runs`);

  // 3b. A concurrent code-review verdict on the same head must NOT clear the product review's recorded contained failure.
  const codeToken = randomBytes(32).toString('hex');
  const codeLaunchRes = await api(url, tokenOf(coordinator), `work/${work.key}/review-launch`, {
    method: 'POST',
    body: {
      reviewer: 'review-code-1',
      head: headSha,
      baseTip: baseSha,
      tokenHash: createHash('sha256').update(codeToken, 'utf8').digest('hex'),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  assert.equal(codeLaunchRes.status, 200, `Expected 200 registering code review launch, got ${codeLaunchRes.status}: ${JSON.stringify(codeLaunchRes.body)}`);
  const codeVerdictRes = await api(url, codeToken, `work/${work.key}/review-verdict`, {
    method: 'POST',
    body: {
      event: 'APPROVE',
      body: 'AC-1 met.\nResolved threads: none\nFollow-up threads: none\nOverridden threads: none',
      sha: headSha,
      token: codeToken,
    },
  });
  assert.equal(codeVerdictRes.status, 200, `Expected 200 recording code review verdict, got ${codeVerdictRes.status}: ${JSON.stringify(codeVerdictRes.body)}`);
  const afterCodeVerdict = (await api(url, tokenOf(coordinator), `work/${work.key}`)).body as Work;
  assert.ok(activeContainedFailures(afterCodeVerdict).some(entry => entry.step === 'review' && entry.argv[0] === fakeBwrap), 'Code review verdict must not clear product review contained failure');
  const statusAfterCodeVerdict = await masterStatusReport(root, config, masterApi);
  assert.ok(statusAfterCodeVerdict.attention.some(entry => entry.subject === work.key && entry.next.includes(`mainworks repro review ${work.key}`)), 'Expected master status attention to keep repro command after code review verdict');

  // 4. Verify a passing product review clears the stale review failure on the item.
  const clearRes = await api(url, tokenOf(coordinator), `work/${work.key}/product-review`, {
    method: 'POST',
    body: { sha: headSha, baseSha, verdict: 'approved', reviewer: 'review-claude-1', findings: 'Looks good', screenshots: [] },
  });
  assert.equal(clearRes.status, 200, `Expected 200 clearing review failure, got ${clearRes.status}: ${JSON.stringify(clearRes.body)}`);
  const cleared = (await api(url, tokenOf(coordinator), `work/${work.key}`)).body as Work;
  assert.equal(activeContainedFailures(cleared).length, 0, 'Expected passing product review to clear review contained failure');
});

test('integration:contained-step-repro — enforces coordinator/admin auth, restores host secrets on repro, records real worker launch argv, and surfaces attention', async () => {
  const binDir = await temporaryDirectory('repro-other-steps');
  const root = await temporaryDirectory('repro-other-root');
  const credsDir = await temporaryDirectory('repro-other-creds');
  directories.push(binDir, root, credsDir);
  const fakeCmd = join(binDir, 'fake-systemd-run');
  await writeFile(fakeCmd, '#!/bin/sh\necho "reran:$*"\necho "token_len:${#MY_TOKEN}:missing:${MISSING_API_SECRET:-unset}"\nexit 2\n', 'utf8');
  await chmod(fakeCmd, 0o755);

  const work = workFixture({
    id: randomUUID(),
    key: 'GY-4121',
    type: 'feature',
    title: 'Other contained steps',
    priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:contained-step-repro'] }],
    stage: 'test',
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    stageEnteredAt: new Date().toISOString(),
    epoch: 1,
    candidate: { sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), pr: 12, branch: 'graphyard/gy-4121-1', author: worker.id },
    submission: { epoch: 1, pr: 12 },
    workspaces: [],
    gates: [],
  });
  await insert(work);

  // Worker, reader, producer, and operator-agent cannot record contained failures.
  for (const denied of [worker, reader, producer, operatorAgent]) {
    const attempt = await api(url, tokenOf(denied), `work/${work.key}/contained-failure`, {
      method: 'POST',
      body: { step: 'trial', argv: [fakeCmd], cwd: binDir, env: {}, error: 'boom' },
    });
    assert.equal(attempt.status, 403, `Expected 403 for role ${denied.role}, got ${attempt.status}`);
  }

  // Record proof, trial, and worker contained failures with secrets in argv (--setenv) and env.
  const restoredTokenValue = `restored-env-token-${'z'.repeat(12)}`;
  for (const step of ['proof', 'trial', 'worker'] as const) {
    const res = await api(url, tokenOf(coordinator), `work/${work.key}/contained-failure`, {
      method: 'POST',
      body: {
        step,
        label: `${step}-step`,
        argv: [fakeCmd, '--user', '--scope', '--', 'bwrap', '--setenv', 'API_SECRET', 'raw-argv-secret', '--', 'echo', step],
        cwd: binDir,
        env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgres://user:pass123@localhost/db', MY_TOKEN: 'raw-env-token', MISSING_API_SECRET: 'never-in-host', KEEP_ME: 'ok' },
        error: `${step} exited with code 2`,
      },
    });
    assert.equal(res.status, 200, `Expected 200 for ${step}, got ${res.status}: ${JSON.stringify(res.body)}`);
  }

  const fetched = (await api(url, tokenOf(coordinator), `work/${work.key}`)).body as Work;
  assert.equal(fetched.containedFailures?.length, 3);
  assert.ok(fetched.containedFailures?.every(entry => entry.sha === work.candidate!.sha), 'Expected candidate sha recorded on each failure');
  const json = JSON.stringify(fetched);
  assert.ok(!json.includes('raw-argv-secret'), 'Secret in bwrap --setenv must be masked');
  assert.ok(!json.includes('raw-env-token'), 'Secret in env must be masked');
  assert.ok(!json.includes('pass123'), 'Password in URL must be masked');

  // Verify master status surfaces attention lines with repro commands for proof, trial, and worker failures.
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/owner/project.git']);
  const statusFetch = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository, baseBranch: 'main', githubAppId: 1234 }));
  await setupMaster(root, { url, token: tokenOf(coordinator), cliPath: '/bin/true', credentialDirectory: credsDir, herdrWorkspace: 'w1' }, statusFetch as typeof fetch);
  const config = await loadMasterConfig(root);
  const masterApi = async (path: string) => (await api(url, tokenOf(coordinator), path)).body;
  const status = await masterStatusReport(root, config, masterApi);
  for (const step of ['proof', 'trial', 'worker'] as const) {
    assert.ok(status.attention.some(entry => entry.subject === work.key && entry.next === `Reproduce with: mainworks repro ${step} ${work.key}`),
      `Expected master status attention for ${step} failure`);
  }

  // Verify repro restores MY_TOKEN from host env, omits MISSING_API_SECRET and reports it in one line, and never leaks restored secrets to stdout/log.
  for (const step of ['proof', 'trial'] as const) {
    const out = await withEnv({ MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator), GRAPHYARD_URL: url, GRAPHYARD_TOKEN: tokenOf(coordinator), GRAPHYARD_TOKEN_FILE: undefined, MAINWORKS_TOKEN_FILE: undefined, MY_TOKEN: restoredTokenValue, MISSING_API_SECRET: undefined }, () =>
      captureStdout(() => runCli(['repro', step, work.key])),
    );
    assert.ok(!out.includes(restoredTokenValue), 'Restored secret must not be printed to stdout');
    assert.match(out, /Unrestored secrets.*MISSING_API_SECRET/, `Expected unrestored secret notice, got:\n${out}`);
    const match = /Output:\s*(\S+)/.exec(out);
    assert.ok(match, `Expected Output: <path> for repro ${step}, got:\n${out}`);
    const content = await readFile(match[1]!, 'utf8');
    assert.ok(!content.includes(restoredTokenValue), 'Restored secret must not be written into output header');
    assert.match(content, new RegExp(`reran:.*${step}`));
    assert.match(content, new RegExp(`token_len:${restoredTokenValue.length}:missing:unset`));
  }

  // Verify stale failures on an old head are filtered out by activeContainedFailures.
  assert.equal(activeContainedFailures({ ...fetched, candidate: { ...work.candidate!, sha: 'c'.repeat(40) } }).length, 0);

  // Verify spawnHeadless records the unwrapped confined command (not the detached /bin/sh wrapper) and survives runDir cleanup through repro.
  const runDir = await temporaryDirectory('repro-headless-run');
  directories.push(runDir);
  const fakeConfined = join(binDir, 'fake-bwrap-review');
  await writeFile(fakeConfined, '#!/bin/sh\necho "headless confined diagnostic: $*" >&2\nexit 1\n', 'utf8');
  await chmod(fakeConfined, 0o755);
  let headlessErr: unknown;
  try {
    await spawnHeadless(fakeConfined, ['--ro-bind', '/', '/', '--', 'claude', '-p', 'review'], { cwd: binDir, env: { PATH: process.env.PATH ?? '' }, timeoutMs: 5_000, signal: new AbortController().signal, detached: new AbortController().signal, run: runDir, stdin: 'review prompt payload' });
  } catch (error) { headlessErr = error; }
  const attached = containedStepOf(headlessErr);
  assert.ok(attached, 'Expected spawnHeadless failure to attach contained step');
  assert.ok(!attached.argv.includes('/bin/sh'), `Expected unwrapped command without /bin/sh wrapper, got: ${attached.argv.join(' ')}`);
  assert.ok(!attached.argv.some(word => word.includes(runDir)), `Expected no deleted runDir reference in argv, got: ${attached.argv.join(' ')}`);
  assert.ok(attached.argv.includes(fakeConfined) && attached.argv.includes('--ro-bind'), `Expected exact confined command in argv, got: ${attached.argv.join(' ')}`);
  assert.deepEqual(stripSystemdUnit(['systemd-run', '--user', '--scope', '--unit=graphyard-run-123.scope', '--', '/bin/sh', '-c', 'true']), ['systemd-run', '--user', '--scope', '--', '/bin/sh', '-c', 'true']);
  // Remove runDir as session settlement does, record on the item, and rerun via `mainworks repro review`.
  await rm(runDir, { recursive: true, force: true });
  const recHeadless = await api(url, tokenOf(coordinator), `work/${work.key}/contained-failure`, {
    method: 'POST',
    body: { step: 'review', label: 'headless-review', argv: attached.argv, cwd: attached.cwd, env: attached.env, error: attached.error },
  });
  assert.equal(recHeadless.status, 200);
  const headlessReproOut = await withEnv({ MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator), GRAPHYARD_URL: url, GRAPHYARD_TOKEN: tokenOf(coordinator), GRAPHYARD_TOKEN_FILE: undefined, MAINWORKS_TOKEN_FILE: undefined }, () =>
    captureStdout(() => runCli(['repro', 'review', work.key])),
  );
  const headlessOutMatch = /Output:\s*(\S+)/.exec(headlessReproOut);
  assert.ok(headlessOutMatch, `Expected Output: <path> for headless review repro, got:\n${headlessReproOut}`);
  const headlessLog = await readFile(headlessOutMatch[1]!, 'utf8');
  assert.match(headlessLog, /headless confined diagnostic:.*--ro-bind/);

  // Verify a real failing startReviewServe cleans up its serve directory, records the unwrapped command, and reruns cleanly through repro.
  const serveId = randomUUID();
  let serveErr: unknown;
  try {
    await startReviewServe({
      root,
      id: serveId,
      worktree: binDir,
      serve: { command: 'echo "review-serve boom on stderr" >&2; exit 3', url: 'http://127.0.0.1:49998/healthz', readySeconds: 2 },
      env: { PATH: process.env.PATH ?? '' },
      containment: 'setsid',
    });
  } catch (error) { serveErr = error; }
  const serveAttached = containedStepOf(serveErr);
  assert.ok(serveAttached, 'Expected startReviewServe failure to attach contained step');
  assert.ok(!existsSync(join(root, '.graphyard', 'review-serves', serveId)), 'Expected review-serve directory to be cleaned up on failure');
  assert.ok(!serveAttached.argv.includes('/bin/sh'), `Expected unwrapped serve command without /bin/sh launch wrapper, got: ${serveAttached.argv.join(' ')}`);
  assert.ok(!serveAttached.argv.some(word => word.includes(serveId)), `Expected no deleted serve directory reference in argv, got: ${serveAttached.argv.join(' ')}`);
  const recServe = await api(url, tokenOf(coordinator), `work/${work.key}/contained-failure`, {
    method: 'POST',
    body: { step: 'review', label: 'review-serve', argv: serveAttached.argv, cwd: serveAttached.cwd, env: serveAttached.env, error: serveAttached.error },
  });
  assert.equal(recServe.status, 200);
  const serveReproOut = await withEnv({ MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator), GRAPHYARD_URL: url, GRAPHYARD_TOKEN: tokenOf(coordinator), GRAPHYARD_TOKEN_FILE: undefined, MAINWORKS_TOKEN_FILE: undefined }, () =>
    captureStdout(() => runCli(['repro', 'review', work.key])),
  );
  const serveOutMatch = /Output:\s*(\S+)/.exec(serveReproOut);
  assert.ok(serveOutMatch, `Expected Output: <path> for review-serve repro, got:\n${serveReproOut}`);
  const serveLog = await readFile(serveOutMatch[1]!, 'utf8');
  assert.match(serveLog, /review-serve boom on stderr/);
});

test('integration:contained-step-repro — a failed worker launch, proof run and review serve each carry the command they were spawned with', async () => {
  // A worker run that fails at once hands its contained launch to the dispatcher, which records it on the item.
  const root = await temporaryDirectory('repro-worker-root');
  const bin = await temporaryDirectory('repro-worker-bin');
  directories.push(root, bin);
  await writeFile(join(bin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const step = { step: 'worker' as const, argv: ['systemd-run', '--user', '--scope', '--', '/bin/sh', '-c', 'pi'], cwd: root, env: {}, error: 'pi exited 1' };
  const started = await startHeadlessWorker({ name: 'eng-pi-repro', work: 'GY-4120', subject: 'GY-4120: repro', epoch: 1, principal: 'worker-a', account: null, kind: 'pi', args: [],
    environment: { PATH: `${bin}:/usr/bin:/bin`, MISE_NO_CONFIG: '1' }, directory: root, supervisor: [], prompt: 'Implement it.', root, timeoutMs: 60_000, startupMs: 30_000,
    exec: async () => { throw attachContainedStep(new Error('pi exited 1'), step); } });
  clearRuns();
  assert.equal(started.ended?.ok, false);
  assert.deepEqual(started.ended?.containedStep, step, 'the failed worker run carries its contained launch');

  // A proof run's runner keeps the unwrapped confined command line, without the /bin/sh redirect wrapper or --unit.
  const cwd = await temporaryDirectory('repro-proof-cwd');
  directories.push(cwd);
  const proof = piRunner({ command: '/nonexistent/pi-binary', containment: 'setsid', confine: () => ['bwrap', '--ro-bind', '/', '/'] }).start('Prove it', { cwd, env: { GRAPHYARD_PRODUCER: 'GY-4120@abc' }, timeoutMs: 5_000, parse: () => null } as never);
  await proof.result();
  assert.ok(proof.launch, 'the proof run keeps its launch');
  assert.ok(!proof.launch.argv.includes('/bin/sh'), `Expected unwrapped command without /bin/sh wrapper, got: ${proof.launch.argv.join(' ')}`);
  assert.ok(proof.launch.argv.includes('bwrap') && proof.launch.argv.includes('/nonexistent/pi-binary'), `Expected confined runtime in the recorded argv, got: ${proof.launch.argv.join(' ')}`);
  assert.equal(proof.launch.cwd, cwd);
  assert.ok(!proof.launch.argv.some(word => word.startsWith('--unit')));

  // A review serve records its command under its scope, without the redirects into the run directory it removes.
  assert.deepEqual(unwrappedLaunchArgv(['systemd-run', '--user', '--scope', '--unit=graphyard-run-x.scope', '--', 'taskset', '-c', '2', '/bin/sh', '-c', 'trap : TERM; "$0" "$@" >/gone/stdout', 'sh', '-c', 'npm run serve'], 'sh', ['-c', 'npm run serve']),
    ['systemd-run', '--user', '--scope', '--', 'taskset', '-c', '2', 'sh', '-c', 'npm run serve']);
});
