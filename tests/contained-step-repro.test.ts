import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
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

const repository = 'owner/project';
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const worker: Principal = { id: 'graphyard-claude-1', role: 'worker' };
const reader: Principal = { id: 'viewer-1', role: 'reader' };
const credentials = [coordinator, worker, reader].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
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

  // 2. Verify master status exposes the recorded contained failure and repro command.
  const masterApi = async (path: string) => (await api(url, tokenOf(coordinator), path)).body;
  const status = await masterStatusReport(root, config, masterApi);
  const statusItem = status.items.find(entry => entry.key === work.key) as { key: string; containedFailures?: typeof fetched.containedFailures } | undefined;
  assert.ok(statusItem?.containedFailures?.some(entry => entry.step === 'review' && entry.argv[0] === fakeBwrap), 'Expected master status item to include containedFailures');

  // 3. Rerun through `mainworks repro review GY-4120` and verify it runs the exact recorded command and prints where its output went.
  const reproOut = await withEnv({ MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator) }, () =>
    captureStdout(() => runCli(['repro', 'review', work.key])),
  );
  const outputMatch = /Output:\s*(\S+)/.exec(reproOut);
  assert.ok(outputMatch, `Expected repro to print Output: <path>, got:\n${reproOut}`);
  const outputPath = outputMatch[1]!;
  const logged = await readFile(outputPath, 'utf8');
  assert.match(logged, /stand-in bwrap failure: npm ci exploded inside confinement/);
  const runs = (await readFile(markerFile, 'utf8')).trim().split('\n');
  assert.ok(runs.length >= 2, `Expected stand-in bwrap to have run initially and again via repro, got ${runs.length} runs`);
});

test('integration:contained-step-repro — proof, trial, and worker failures mask secrets in argv and env, enforce auth, and repro reruns proof and trial', async () => {
  const binDir = await temporaryDirectory('repro-other-steps');
  directories.push(binDir);
  const fakeCmd = join(binDir, 'fake-systemd-run');
  await writeFile(fakeCmd, '#!/bin/sh\necho "reran:$*"\nexit 2\n', 'utf8');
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
    candidate: null,
    submission: null,
    workspaces: [],
    gates: [],
  });
  await insert(work);

  // Worker and reader cannot record contained failures.
  const workerAttempt = await api(url, tokenOf(worker), `work/${work.key}/contained-failure`, {
    method: 'POST',
    body: { step: 'trial', argv: [fakeCmd], cwd: binDir, env: {}, error: 'boom' },
  });
  assert.equal(workerAttempt.status, 403);
  const readerAttempt = await api(url, tokenOf(reader), `work/${work.key}/contained-failure`, {
    method: 'POST',
    body: { step: 'trial', argv: [fakeCmd], cwd: binDir, env: {}, error: 'boom' },
  });
  assert.equal(readerAttempt.status, 403);

  // Record proof, trial, and worker contained failures with secrets in argv (--setenv) and env.
  for (const step of ['proof', 'trial', 'worker'] as const) {
    const res = await api(url, tokenOf(coordinator), `work/${work.key}/contained-failure`, {
      method: 'POST',
      body: {
        step,
        label: `${step}-step`,
        argv: [fakeCmd, '--user', '--scope', '--', 'bwrap', '--setenv', 'API_SECRET', 'raw-argv-secret', '--', 'echo', step],
        cwd: binDir,
        env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgres://user:pass123@localhost/db', MY_TOKEN: 'raw-env-token', KEEP_ME: 'ok' },
        error: `${step} exited with code 2`,
      },
    });
    assert.equal(res.status, 200, `Expected 200 for ${step}, got ${res.status}: ${JSON.stringify(res.body)}`);
  }

  const fetched = (await api(url, tokenOf(coordinator), `work/${work.key}`)).body as Work & { containedFailures?: Array<{ step: string; argv: string[]; env: Record<string, string>; repro?: string }> };
  assert.equal(fetched.containedFailures?.length, 3);
  const json = JSON.stringify(fetched);
  assert.ok(!json.includes('raw-argv-secret'), 'Secret in bwrap --setenv must be masked');
  assert.ok(!json.includes('raw-env-token'), 'Secret in env must be masked');
  assert.ok(!json.includes('pass123'), 'Password in URL must be masked');

  for (const step of ['proof', 'trial'] as const) {
    const out = await withEnv({ MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(coordinator) }, () =>
      captureStdout(() => runCli(['repro', step, work.key])),
    );
    const match = /Output:\s*(\S+)/.exec(out);
    assert.ok(match, `Expected Output: <path> for repro ${step}, got:\n${out}`);
    const content = await readFile(match[1]!, 'utf8');
    assert.match(content, new RegExp(`reran:.*${step}`));
  }
});
