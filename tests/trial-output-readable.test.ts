import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { main as runCli } from '../src/cli/index.js';

const repository = 'owner/project';
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const worker: Principal = { id: 'mainworks-builder-1', role: 'worker' };
const credentials = [coordinator, worker].map(principal => ({
  ...principal,
  token: `${principal.id}-token-${'x'.repeat(32)}`,
}));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string;
useTestStore('trial-output-readable', { repository, credentials }, ctx => { ({ store, url } = ctx); });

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

function submittedWork(key: string, headSha: string, baseSha: string): Work {
  const now = new Date().toISOString();
  const candidate = { sha: headSha, baseSha, pr: 42, branch: `mainworks/${key.toLowerCase()}-1`, author: worker.id };
  return workFixture({
    id: randomUUID(),
    key,
    type: 'chore',
    title: `Trial output test for ${key}`,
    priority: 2,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:trial-output-readable'] }],
    stage: 'review',
    revision: 2,
    createdAt: now,
    updatedAt: now,
    stageEnteredAt: now,
    epoch: 1,
    candidate,
    submission: { epoch: 1, pr: 42 },
    workspaces: [{ host: 'remote-builder', path: '/tmp/worktree', branch: candidate.branch, epoch: 1, owner: worker.id }],
    gates: [],
    implementers: [worker.id],
    observation: observationFixture(candidate, { source: 'control-plane', protected: false, files: ['src/cli/trial.ts'] }),
  });
}

test('integration:trial-output-readable — Builder reads latest failed trial steps, host, full assertion and [cpu] lines through mainworks trial GY-N', async () => {
  const headSha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const mergeSha = 'c'.repeat(40);
  const work = await insert(submittedWork('GY-4602', headSha, baseSha));

  const t0 = '2026-12-02T09:00:00.000Z';
  const t1 = '2026-12-02T09:00:02.500Z';
  const t2 = '2026-12-02T09:00:15.000Z';
  const fullAssertion = [
    'AssertionError [ERR_ASSERTION]: Expected viewport to follow active screen',
    '  Expected: "screen-2"',
    '  Received: "screen-1"',
    '  at browser-tests/pane-change.spec.ts:88:12',
  ].join('\n');
  const cpuLine = '[cpu] tests on build-2: 18% steal, 12% idle, load 11.4 / 8 cores';

  // Coordinator records the failed merge trial through the real merge-record endpoint.
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: { kind: 'intent', head: headSha, baseTip: baseSha, mergeSha, risk: 'normal', at: t0 },
  });
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: { kind: 'trial-step', head: headSha, step: 'checkout', at: t0 },
  });
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: { kind: 'trial-step', head: headSha, step: 'build on build-2', at: t1 },
  });
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: { kind: 'trial-step', head: headSha, step: 'tests on build-2', at: t2 },
  });
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: {
      kind: 'trial',
      head: headSha,
      baseTip: baseSha,
      mergeSha,
      outcome: 'verdict',
      build: 'pass',
      host: 'build-2',
      tests: {
        passed: 3,
        failed: ['browser-tests/pane-change.spec.ts'],
        files: 4,
        assertions: { 'browser-tests/pane-change.spec.ts': fullAssertion },
      },
      files: ['browser-tests/pane-change.spec.ts'],
      proofs: { 'integration:trial-output-readable': { executed: 1, failed: 1 } },
      durationMs: 28_400,
      phases: { install: 2500, build: 12500, selection: 400, tests: 13000 },
      attempts: [],
      cpu: [cpuLine],
    },
  });
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: { kind: 'refused', head: headSha, reason: '1 test file failed: browser-tests/pane-change.spec.ts', cause: 'trial-failed' },
  });

  const workerEnv = { MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(worker), GRAPHYARD_URL: undefined, GRAPHYARD_TOKEN: undefined, MAINWORKS_TOKEN_FILE: undefined, GRAPHYARD_TOKEN_FILE: undefined };
  // Builder runs `mainworks trial GY-4602` from a remote machine (only URL + worker token, no local trial-runs dir).
  const out = await withEnv(workerEnv, () =>
    captureStdout(() => runCli(['trial', work.key])));

  assert.match(out, /GY-4602/, 'prints item key');
  assert.match(out, /checkout/, 'prints checkout step');
  assert.match(out, /build on build-2/, 'prints build step');
  assert.match(out, /tests on build-2/, 'prints tests step');
  assert.match(out, /build-2/, 'prints trial host');
  assert.match(out, /2\.5s/, 'prints step timing');
  assert.match(out, /browser-tests\/pane-change\.spec\.ts/, 'prints failing test name');
  assert.ok(out.includes(fullAssertion), `prints full multiline assertion text; got:\n${out}`);
  assert.ok(out.includes(cpuLine), `prints [cpu] line; got:\n${out}`);

  // Also check --json mode returns structured data.
  const jsonOut = await withEnv(workerEnv, () =>
    captureStdout(() => runCli(['trial', work.key, '--json'])));
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.trial.host, 'build-2');
  assert.equal(parsed.trial.failures[0].assertion, fullAssertion);
  assert.deepEqual(parsed.trial.cpu, [cpuLine]);
  assert.equal(parsed.trial.steps.length, 3);
});

test('integration:trial-output-readable — prints clean message when no trial is recorded and updates when a newer trial runs', async () => {
  const headSha = 'd'.repeat(40);
  const baseSha = 'e'.repeat(40);
  const mergeSha = 'f'.repeat(40);
  const work = await insert(submittedWork('GY-4699', headSha, baseSha));

  const workerEnv = { MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(worker), GRAPHYARD_URL: undefined, GRAPHYARD_TOKEN: undefined, MAINWORKS_TOKEN_FILE: undefined, GRAPHYARD_TOKEN_FILE: undefined };
  const emptyOut = await withEnv(workerEnv, () =>
    captureStdout(() => runCli(['trial', work.key])));
  assert.match(emptyOut, /No merge trial recorded for GY-4699/i);

  // Record a timeout (no-verdict) trial with a [cpu] line.
  const cpuTimeout = '[cpu] tests: 31% steal, 0% idle, load 19.2 / 8 cores';
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: { kind: 'intent', head: headSha, baseTip: baseSha, mergeSha, risk: 'normal', at: '2026-12-02T10:00:00.000Z' },
  });
  await apiOk(url, tokenOf(coordinator), `work/${work.id}/merge-record`, {
    body: {
      kind: 'trial',
      head: headSha,
      baseTip: baseSha,
      mergeSha,
      outcome: 'timeout',
      phase: 'tests',
      reason: 'tests timed out after 300s',
      phases: { install: 1000, build: 5000, selection: 200, tests: 300000 },
      attempts: [{ outcome: 'timeout', phase: 'tests', reason: 'tests timed out after 300s', phases: { install: 1000, build: 5000, selection: 200, tests: 300000 } }],
      durationMs: 306200,
      host: 'vishrog',
      cpu: [cpuTimeout],
    },
  });

  const timeoutOut = await withEnv(workerEnv, () =>
    captureStdout(() => runCli(['trial', work.key])));
  assert.match(timeoutOut, /timeout/);
  assert.match(timeoutOut, /5m 6\.2s/);
  assert.match(timeoutOut, /vishrog/);
  assert.match(timeoutOut, /tests timed out after 300s/);
  assert.ok(timeoutOut.includes(cpuTimeout));
});
