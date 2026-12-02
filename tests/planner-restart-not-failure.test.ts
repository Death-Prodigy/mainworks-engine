import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import { runDaemon } from '../src/daemon/run.js';
import { acquireDaemonLock, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { runPlanner } from '../src/master/planner.js';
import { clearRuns, detachRuns, liveRun } from '../src/runner/registry.js';
import { plannerCycleFixture, plannerMasterStatus } from './helpers/planner-fixture.js';

const proof = 'integration:planner-restart-not-failure';
const start = Date.parse('2026-12-02T09:07:00Z');

function wirePlanner(
  f: Awaited<ReturnType<typeof plannerCycleFixture>>,
  headless: () => Promise<string>,
  draftKey = 'GY-4710',
) {
  f.effects.planner = input =>
    runPlanner(f.directory, f.config, input, {
      flow: async () => null,
      workSnapshot: async () => ({ work: f.work(), now: new Date(f.now()).toISOString() }),
      growingSourceFiles: async () => [],
      select: async () => ({
        account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
        health: null,
        skipped: [],
        release: async () => true,
      }),
      headless,
      createWork: async payload => {
        f.createdPayloads.push(payload);
        return { key: draftKey };
      },
    });
}

test(`${proof} — a Running planner record from an earlier loop process is interrupted on restart with failures unchanged, no backoff, and a fresh run on the next eligible cycle`, async () => {
  let releaseHung: ((output: string) => void) | undefined;
  let markStarted!: () => void;
  const execStarted = new Promise<void>(resolve => { markStarted = resolve; });
  let pass = 0;

  const f = await plannerCycleFixture({
    label: 'planner-restart-not-failure',
    repository: 'owner/planner-restart-not-failure',
    start,
    workers: 8,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });
  // Persist to real daemon cursor file on disk so a fresh loop process reloads it.
  f.effects.persist = state => writeDaemonState(f.config, state);
  // Start with a non-zero failure count (expired backoff) to prove restart leaves failures unchanged (neither incremented nor reset).
  f.state.planner = {
    at: new Date(start - 4 * 60 * 60_000).toISOString(),
    filedAt: null,
    result: 'Failed: earlier failure',
    failures: 2,
    nextAt: new Date(start - 60_000).toISOString(),
  };

  wirePlanner(f, async () => {
    pass += 1;
    if (pass === 1) {
      markStarted();
      return new Promise<string>(resolve => { releaseHung = resolve; });
    }
    return JSON.stringify([
      { title: 'Feed idle builders after restart', why: 'Unblocks builders immediately after deploy.', simplest: 'One small change.' },
    ]);
  });

  const firstLauncher = new Launcher();
  try {
    // Loop process 1 acquires its lock and starts a planner run that persists Running to disk.
    f.state.lock = null;
    acquireDaemonLock(f.state, { pid: process.pid, host: f.config.hostId }, f.now(), 60_000);
    await runCycle(f.config, f.state, f.effects, f.now, firstLauncher, line => f.logs.push(line));
    assert.equal(f.state.planner?.result, 'Running', 'loop 1 starts planner and persists Running');
    assert.equal(f.state.planner?.failures, 2, 'prior failure count is preserved while running');
    await execStarted;

    // Simulate loop process 1 dying on deploy restart: live in-memory run is gone, persisted state stays on disk.
    detachRuns();
    assert.equal(liveRun('planner'), null, 'no live planner job exists after restart');

    // Fresh loop process 2 reloads cursor from disk and runs two cycles via runDaemon.
    const reloaded = await readDaemonState(process.cwd(), f.config);
    assert.equal(reloaded.planner?.result, 'Running', 'persisted cursor on disk holds Running');

    f.advance(1);
    const fakeProcess = new EventEmitter();
    let seenInterrupted = false;
    let interruptedFailures: number | undefined;
    let interruptedNextAt: string | null | undefined;
    let interruptedResult: string | undefined;
    let cycleCount = 0;

    await runDaemon(f.config, reloaded, f.effects, {
      intervalMs: 60_000,
      identity: { pid: process.pid, host: f.config.hostId },
      now: f.now,
      log: line => f.logs.push(line),
      process: fakeProcess as any,
      delay: async () => {
        cycleCount += 1;
        if (cycleCount === 1) {
          interruptedResult = reloaded.planner?.result;
          interruptedFailures = reloaded.planner?.failures;
          interruptedNextAt = reloaded.planner?.nextAt;
          seenInterrupted = true;
          f.advance(1);
          return;
        }
        fakeProcess.emit('SIGTERM');
      },
    });

    assert.equal(seenInterrupted, true, 'fresh loop ran its first recovery cycle');
    assert.match(interruptedResult ?? '', /interrupted/i, 'first cycle records interrupted by restart');
    assert.equal(interruptedFailures, 2, 'restart leaves failures unchanged');
    assert.equal(interruptedNextAt, null, 'restart does not set backoff nextAt');

    assert.equal(pass, 2, 'next eligible cycle immediately starts a fresh planner run');
    assert.match(reloaded.planner?.result ?? '', /^Filed 1 draft\(s\): GY-4710/, 'fresh run files a draft');
    assert.equal(reloaded.planner?.failures, 0, 'successful fresh run resets failures to 0');
    assert.equal(reloaded.planner?.nextAt, null, 'successful fresh run clears nextAt');

    const status = await plannerMasterStatus(f.config, reloaded, f.work(), f.now());
    assert.equal(status.planner.lastRun?.result, reloaded.planner?.result, 'master status reflects settled run');
  } finally {
    releaseHung?.('[]');
    await firstLauncher.idle();
    clearRuns();
  }
});

test(`${proof} — a Running planner record that ends without an outcome in the same loop process, or passes its time bound across a restart, is still a failure with backoff`, async () => {
  let releaseHung: ((output: string) => void) | undefined;
  let markStarted!: () => void;
  const execStarted = new Promise<void>(resolve => { markStarted = resolve; });

  const f = await plannerCycleFixture({
    label: 'planner-restart-bounds-and-same-process',
    repository: 'owner/planner-restart-bounds',
    start,
    workers: 4,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });
  f.effects.persist = state => writeDaemonState(f.config, state);
  wirePlanner(f, async () => {
    markStarted();
    return new Promise<string>(resolve => { releaseHung = resolve; });
  });

  const launcher = new Launcher();
  try {
    // Same loop process: session disappears without outcome -> failure with backoff.
    f.state.lock = null;
    acquireDaemonLock(f.state, { pid: process.pid, host: f.config.hostId }, f.now(), 60_000);
    await runCycle(f.config, f.state, f.effects, f.now, launcher, line => f.logs.push(line));
    await execStarted;
    detachRuns();

    f.advance(1);
    await runCycle(f.config, f.state, f.effects, f.now, new Launcher(), line => f.logs.push(line));
    assert.match(f.state.planner?.result ?? '', /failed/i, 'same-process missing outcome is still a failure');
    assert.equal(f.state.planner?.failures, 1, 'same-process missing outcome increments failures');
    assert.ok(f.state.planner?.nextAt, 'same-process missing outcome sets backoff nextAt');
  } finally {
    releaseHung?.('[]');
    await launcher.idle();
    clearRuns();
  }

  // Across a restart, a Running record that already passed its 25-minute time bound is still a failure with backoff.
  const f2 = await plannerCycleFixture({
    label: 'planner-restart-expired',
    repository: 'owner/planner-restart-expired',
    start,
    workers: 4,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });
  f2.effects.persist = state => writeDaemonState(f2.config, state);
  const expiredLauncher = new Launcher();
  let releaseExpired: ((output: string) => void) | undefined;
  let markExpiredStarted!: () => void;
  const expiredStarted = new Promise<void>(resolve => { markExpiredStarted = resolve; });
  wirePlanner(f2, async () => {
    markExpiredStarted();
    return new Promise<string>(resolve => { releaseExpired = resolve; });
  });

  try {
    f2.state.lock = null;
    acquireDaemonLock(f2.state, { pid: process.pid, host: f2.config.hostId }, f2.now(), 60_000);
    await runCycle(f2.config, f2.state, f2.effects, f2.now, expiredLauncher, line => f2.logs.push(line));
    await expiredStarted;
    detachRuns();

    const reloaded = await readDaemonState(process.cwd(), f2.config);
    f2.advance(26);
    await runDaemon(f2.config, reloaded, f2.effects, {
      once: true,
      intervalMs: 60_000,
      identity: { pid: process.pid, host: f2.config.hostId },
      now: f2.now,
      log: line => f2.logs.push(line),
    });
    assert.match(reloaded.planner?.result ?? '', /failed.*time bound/i, 'expired Running record across restart is still a failure');
    assert.equal(reloaded.planner?.failures, 1, 'expired Running record increments failures');
    assert.ok(reloaded.planner?.nextAt, 'expired Running record sets backoff nextAt');
  } finally {
    releaseExpired?.('[]');
    await expiredLauncher.idle();
    clearRuns();
  }
});
