import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { main } from '../src/cli/index.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { refusedBodyDetail } from '../src/daemon/effects.js';
import { readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { RefusedResponse } from '../src/model/refusal.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { useTestStore } from './helpers/test-store.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, plannerMasterConfig } from './helpers/planner-fixture.js';

const proof = 'integration:lead-planner-run';
const start = Date.parse('2026-12-02T09:50:00Z');
const hour = 60 * 60_000;
const repository = 'owner/lead-planner-run';
const coordinatorToken = `lead-planner-coordinator-${'c'.repeat(32)}`;
const operatorToken = `lead-planner-operator-${'o'.repeat(32)}`;
const adminToken = `lead-planner-admin-${'a'.repeat(32)}`;

let serverUrl = '';
useTestStore(
  'lead-planner-run',
  {
    repository,
    principals: [
      { id: 'lead-coordinator', role: 'coordinator' },
      { id: 'lead-admin', role: 'admin' },
    ],
    credentials: [
      { id: 'lead-coordinator', role: 'coordinator', token: coordinatorToken },
      { id: 'lead-admin', role: 'admin', token: adminToken },
    ],
  },
  ctx => {
    serverUrl = ctx.url;
  },
);

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);

async function runCliIn(root: string, argv: string[]) {
  const prevCwd = process.cwd();
  const lines: string[] = [];
  const origLog = console.log;
  process.chdir(root);
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try {
    await main(argv);
  } finally {
    console.log = origLog;
    process.chdir(prevCwd);
  }
  return lines.join('\n');
}

async function setupInstall(overrides: Parameters<typeof plannerMasterConfig>[1] = {}) {
  const scratch = await temporaryDirectory('lead-planner-run');
  const root = join(scratch, 'repo');
  mkdirSync(join(root, '.graphyard'), { recursive: true });
  await gitRepo({ root });
  const coordinatorFile = join(scratch, 'coordinator.token');
  writeFileSync(coordinatorFile, coordinatorToken);
  chmodSync(coordinatorFile, 0o600);
  const operatorFile = join(scratch, 'operator.token');
  writeFileSync(operatorFile, operatorToken);
  chmodSync(operatorFile, 0o600);

  const config = plannerMasterConfig(root, {
    url: serverUrl,
    repository,
    credentialFile: coordinatorFile,
    cliPath: resolve('bin/graphyard.mjs'),
    operatorAgent: { id: 'lead-operator', credentialFile: operatorFile },
    ...overrides,
  });
  const masterConfigPath = join(root, '.graphyard', 'master.json');
  writeFileSync(masterConfigPath, JSON.stringify(config, null, 2));
  chmodSync(masterConfigPath, 0o600);
  return { root, config };
}

test(`${proof} — mainworks lead planner run requires operator-agent identity, clears nextAt, records who asked, and runs on the next cycle under usual supply and duplicate rules`, async () => {
  // 1. Refusals: missing subcommand, missing operator-agent identity, planner turned off.
  const noOp = await setupInstall({ operatorAgent: undefined });
  await assert.rejects(runCliIn(noOp.root, ['lead', 'planner', 'run']), /operator-agent identity/);

  const plannerOff = await setupInstall({
    run: { planner: { enabled: false, by: 'lead-operator', at: new Date(start).toISOString() } },
  });
  await assert.rejects(runCliIn(plannerOff.root, ['lead', 'planner', 'run']), /planner is off/i);

  // 2. Main flow: clear active backoff, record who asked, start on next cycle with duplicate filtering.
  const { root, config } = await setupInstall();
  await assert.rejects(runCliIn(root, ['lead', 'planner']), /lead planner run/i);
  await assert.rejects(runCliIn(root, ['lead', 'planner', 'status']), /lead planner run/i);

  // Seed an open item in the real control plane so duplicate detection is enforced by the real API.
  const seededRes = await fetch(`${serverUrl}/api/work`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'seed-open-item' },
    body: JSON.stringify({
      title: 'Existing open item',
      why: 'Already open on the board.',
      simplest: 'Existing item.',
      type: 'chore',
      priority: 2,
      criteria: [],
      reason: 'Seed open item for duplicate test',
    }),
  });
  assert.equal(seededRes.status, 200, 'seeded open item in real store');
  const seededItem = (await seededRes.json()) as Work;

  let launches = 0;
  const f = await plannerCycleFixture({
    directory: root,
    config,
    start,
    workers: 4,
    work: [seededItem],
    workSnapshot: true,
    brief: 'Keep builders fed.',
    plannerOutput: () => {
      launches += 1;
      return JSON.stringify([
        { title: 'Existing open item', why: 'Duplicate of open item.', simplest: 'Should be dropped.' },
        { title: 'Fresh planner item', why: 'Unblocks idle builders.', simplest: 'One small change.' },
      ]);
    },
    createWork: async (payload, idempotencyKey) => {
      const res = await fetch(`${serverUrl}/api/work`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(payload),
      });
      const body = await res.json();
      if (!res.ok) throw new RefusedResponse(`Mainworks refused work (${res.status}): ${refusedBodyDetail(body)}`, res.status, body);
      return body as { key: string };
    },
  });
  f.effects.persist = state => writeDaemonState(config, state);

  // Seed a 4-hour backoff from two prior failures (5 minutes ago).
  f.state.planner = {
    at: new Date(start - 5 * 60_000).toISOString(),
    filedAt: null,
    result: 'Failed: previous planner failure',
    failures: 2,
    nextAt: new Date(start + 4 * hour - 5 * 60_000).toISOString(),
  };
  await writeDaemonState(config, f.state);

  // Without `lead planner run`, the cycle respects the backoff and does not launch.
  await f.cycle();
  assert.equal(launches, 0, 'backoff prevents planner run before lead planner run');
  assert.ok(f.state.planner?.nextAt, 'backoff nextAt remains set');

  // Run `mainworks lead planner run` through the real CLI entrypoint.
  const rawOut = await runCliIn(root, ['lead', 'planner', 'run']);
  const parsed = JSON.parse(rawOut);
  assert.equal(parsed.requested, true, 'CLI confirms planner run was requested');
  assert.equal(parsed.requestedBy, 'lead-operator', 'CLI records operator-agent identity');

  // Next loop cycle clears nextAt, records who asked, runs planner, and applies duplicate rules.
  f.advance(1);
  await f.cycle();
  assert.equal(launches, 1, 'next cycle launches planner immediately after lead planner run');
  assert.match(f.state.planner?.result ?? '', /^Filed 1 draft\(s\):.*1 more proposal dropped as duplicates/, 'duplicate proposal is dropped, unique draft is filed');
  assert.equal(f.state.planner?.nextAt, null, 'nextAt is cleared');
  assert.equal(f.state.planner?.requestedBy, 'lead-operator', 'daemon state records who asked');
  assert.ok(f.logs.some(line => line.includes('lead-operator')), 'loop log records who asked');

  const persisted = await readDaemonState(root, config);
  assert.equal(persisted.planner?.requestedBy, 'lead-operator', 'persisted daemon state keeps requestedBy');
  const status = await masterStatusReport(
    root,
    config,
    async () => ({ work: f.work(), now: new Date(f.now()).toISOString() }),
    async () => '',
  );
  assert.equal((status.planner as any).lastRun?.requestedBy, 'lead-operator', 'lead status surfaces who asked');

  // 3. Supply rules still apply: when 4 ready items exist, `lead planner run` clears nextAt and records who asked without launching.
  f.setWork([
    makeWork('GY-4610', { ready: true, criteria: [{ id: 'AC-1', text: 'Done', proofs: ['unit:a'] }] }),
    makeWork('GY-4611', { ready: true, criteria: [{ id: 'AC-1', text: 'Done', proofs: ['unit:b'] }] }),
    makeWork('GY-4612', { ready: true, criteria: [{ id: 'AC-1', text: 'Done', proofs: ['unit:c'] }] }),
    makeWork('GY-4613', { ready: true, criteria: [{ id: 'AC-1', text: 'Done', proofs: ['unit:d'] }] }),
  ]);
  f.state.planner = {
    at: new Date(f.now() - 5 * 60_000).toISOString(),
    filedAt: null,
    result: 'Failed: another failure',
    failures: 2,
    nextAt: new Date(f.now() + 3 * hour).toISOString(),
  };
  await writeDaemonState(config, f.state);

  await runCliIn(root, ['lead', 'planner', 'run']);
  f.advance(1);
  await f.cycle();
  assert.equal(launches, 1, 'supply rules still prevent launching when 4 ready items exist');
  assert.equal(f.state.planner?.nextAt, null, 'nextAt is still cleared even when supply rules hold the launch');
  assert.equal(f.state.planner?.requestedBy, 'lead-operator', 'who asked is still recorded');
});
