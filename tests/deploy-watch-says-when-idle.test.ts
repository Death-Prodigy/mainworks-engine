// GY-4332: a deploy watch logs one line when it starts (including a successor after a release
// handover), naming the release it runs, and one line per pass naming what it deployed or that
// nothing newer than the served commit is verified; lead status shows the watch's last pass time
// and outcome, and calls it stale when no pass has been seen for 10 minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { readControlPlaneRecord } from '../src/deploy-watch.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { startDeployWatchHarness } from './helpers/deploy-watch-harness.js';
import { until } from './helpers/until.js';
import { git } from './helpers/git-repo.js';

test('integration:deploy-watch-says-when-idle — a handed-over watch logs its startup release and each idle pass when nothing newer is verified, and lead status shows its last pass time, outcome, and 10-minute staleness', { timeout: 300_000 }, async () => {
  const { repository, checkout, initialCommit: a, initialBundle: aBundle, masterConfig, watch, controlRecord, servedTip, seedRelease, stop } = await startDeployWatchHarness('deploy-watch-says-when-idle');

  try {
    await writeFile(daemonStatePath(masterConfig as unknown as MasterConfig), JSON.stringify(emptyDaemonState(masterConfig as unknown as MasterConfig)));

    // Initial watch logs startup naming release A and an idle pass on A.
    const initialStartupRe = new RegExp(`deploy watch started.*${a.slice(0, 12)}`, 'i');
    const initialIdleRe = new RegExp(`nothing newer than ${a.slice(0, 12)} is verified`, 'i');
    await until(() => initialStartupRe.test(watch.err) && initialIdleRe.test(watch.err),
      `initial watch logged startup and idle pass for ${a.slice(0, 12)}; got:\n${watch.err}`, 10_000, 50);
    assert.match(watch.err, initialStartupRe, `initial watch logs startup naming ${a.slice(0, 12)}`);
    assert.match(watch.err, initialIdleRe, `initial idle pass logs nothing newer than ${a.slice(0, 12)}`);

    // Commit B, verify it, and let the watch deploy B and hand over to release B (with no newer verified commit).
    await writeFile(join(checkout, 'README.md'), `${await readFile(join(checkout, 'README.md'), 'utf8')}\nRelease B.\n`);
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'B: release handover target');
    const b = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    await seedRelease(b, aBundle);
    await writeGateRecord(gateRecordPath(checkout), bootstrapGate(repository, b));

    await until(() => servedTip() === b, 'B is served', 150_000, 50);
    await until(() => /release handover: retry/i.test(watch.err), 'the watch handed itself over to B', 60_000, 50);

    // Wait for the successor process on B to complete at least one idle pass after handover.
    const afterHandover = () => {
      const marker = 'release handover: retry';
      const idx = watch.err.lastIndexOf(marker);
      return idx >= 0 ? watch.err.slice(idx + marker.length) : '';
    };
    const startupRe = new RegExp(`deploy watch started.*${b.slice(0, 12)}`, 'i');
    const idleRe = new RegExp(`nothing newer than ${b.slice(0, 12)} is verified`, 'i');
    await until(() => startupRe.test(afterHandover()) && idleRe.test(afterHandover()) && idleRe.test(readControlPlaneRecord(controlRecord)?.lastPassOutcome ?? ''),
      `successor logged startup for ${b.slice(0, 12)} and idle pass; stderr after handover:\n${afterHandover()}`, 30_000, 50);

    assert.match(watch.err, new RegExp(`serving ${b.slice(0, 12)}`, 'i'), 'deploy pass named what it deployed');
    assert.match(afterHandover(), startupRe, 'successor logs one startup line naming release B');
    assert.match(afterHandover(), idleRe, 'successor logs an idle-pass line naming nothing newer than B');

    // Lead status shows the watch's last pass time and outcome, fresh now and stale after 10 minutes.
    // The watch stops first, so the pass read here is the one the status lines report.
    await stop();
    const control = readControlPlaneRecord(controlRecord);
    const passAt = control?.lastPassAt ?? control?.checkedAt;
    assert.ok(passAt, 'control-plane record has a last pass timestamp');
    const passMs = Date.parse(passAt);
    assert.ok(Number.isFinite(passMs), 'last pass timestamp is valid ISO');

    const statusAt = async (atMs: number) => masterStatusReport(
      checkout,
      masterConfig as unknown as MasterConfig,
      async () => ({ work: [], now: new Date(atMs).toISOString() }),
      async () => `${b}\n`,
    );

    const fresh = await statusAt(passMs + 30_000) as Record<string, unknown>;
    assert.equal(typeof fresh.deployWatch, 'string', `lead status includes deployWatch status line; got: ${JSON.stringify(fresh.deployWatch)}`);
    assert.ok((fresh.deployWatch as string).includes(passAt), `fresh status line includes pass time ${passAt}; got: ${fresh.deployWatch}`);
    assert.match(fresh.deployWatch as string, idleRe, `fresh status line includes idle outcome; got: ${fresh.deployWatch}`);
    assert.doesNotMatch(fresh.deployWatch as string, /\bstale\b/i, `fresh status line is not stale at 30s; got: ${fresh.deployWatch}`);

    const almostStale = await statusAt(passMs + 9 * 60_000) as Record<string, unknown>;
    assert.doesNotMatch(almostStale.deployWatch as string, /\bstale\b/i, `status line is not stale at 9m; got: ${almostStale.deployWatch}`);

    const stale = await statusAt(passMs + 10 * 60_000) as Record<string, unknown>;
    assert.match(stale.deployWatch as string, /\bstale\b/i, `status line calls watch stale at 10m; got: ${stale.deployWatch}`);
    assert.ok((stale.deployWatch as string).includes(passAt), `stale status line still includes pass time ${passAt}; got: ${stale.deployWatch}`);
    assert.match(stale.deployWatch as string, idleRe, `stale status line still includes last outcome; got: ${stale.deployWatch}`);
  } finally {
    await stop();
  }
});
