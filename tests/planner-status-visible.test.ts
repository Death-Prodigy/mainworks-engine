import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { masterStatusReport } from '../src/cli/master-status.js';
import { emptyDaemonState, writeDaemonState } from '../src/daemon/state.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { plannerMasterConfig } from './helpers/planner-fixture.js';

const proof = 'unit:planner-status-visible';

test(`${proof} — master status includes the daemon state planner record (at, filedAt, result, failures, nextAt) under planner`, async () => {
  const scratch = await temporaryDirectory('planner-status-visible');
  const root = join(scratch, 'repo');
  mkdirSync(join(root, '.graphyard'), { recursive: true });
  await gitRepo({ root });
  const coordinatorFile = join(scratch, 'coordinator.token');
  writeFileSync(coordinatorFile, 'coordinator-token-'.padEnd(40, 'y'));
  chmodSync(coordinatorFile, 0o600);

  const config: MasterConfig = plannerMasterConfig(root, {
    url: 'https://graphyard.example',
    repository: 'owner/planner-status-visible',
    credentialFile: coordinatorFile,
    cliPath: resolve('bin/graphyard.mjs'),
  });

  const readStatus = (cfg: MasterConfig = config) =>
    masterStatusReport(
      root,
      cfg,
      async () => ({ work: [], now: '2026-12-02T02:16:00.000Z' }),
      async () => '',
    );

  // 1. Before the planner has run, daemon state has planner: null and status omits lastRun.
  const emptyState = emptyDaemonState(config);
  await writeDaemonState(config, emptyState);
  const beforeRun = await readStatus();
  assert.deepEqual(beforeRun.planner, { on: true, draftsAwaitingCriteria: 0 });

  // 2. After a failed planner run with backoff, status shows all five planner record fields.
  const failedRecord = {
    at: '2026-12-02T01:30:00.000Z',
    filedAt: '2026-12-02T00:56:00.000Z',
    result: 'Failed: planner launch failed: no worker account eligible',
    failures: 2,
    nextAt: '2026-12-02T05:30:00.000Z',
  };
  await writeDaemonState(config, { ...emptyState, planner: failedRecord });
  const afterFailure = await readStatus();
  assert.deepEqual((afterFailure.planner as any).lastRun, failedRecord);

  // 3. After a successful run that files drafts, status shows the updated record with failures: 0 and nextAt: null.
  const filedRecord = {
    at: '2026-12-02T05:31:00.000Z',
    filedAt: '2026-12-02T05:31:00.000Z',
    result: 'Filed 2 drafts: GY-4501, GY-4502',
    failures: 0,
    nextAt: null,
  };
  await writeDaemonState(config, { ...emptyState, planner: filedRecord });
  const afterSuccess = await readStatus();
  assert.deepEqual((afterSuccess.planner as any).lastRun, filedRecord);

  // 4. When planner is turned off, planner.at keeps the off-switch timestamp while planner.lastRun keeps the last run record.
  const offConfig: MasterConfig = {
    ...config,
    run: {
      ...config.run,
      planner: { enabled: false, by: 'lead-operator', at: '2026-12-02T06:00:00.000Z' },
    },
  };
  const whenOff = await readStatus(offConfig);
  assert.equal((whenOff.planner as any).on, false);
  assert.equal((whenOff.planner as any).by, 'lead-operator');
  assert.equal((whenOff.planner as any).at, '2026-12-02T06:00:00.000Z');
  assert.deepEqual((whenOff.planner as any).lastRun, filedRecord);
});
