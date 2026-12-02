import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import { spawnHeadless } from '../src/headless-session.js';
import { runPlanner } from '../src/master/planner.js';
import { readRunMeta } from '../src/runner/pi.js';
import { clearRuns, detachRuns, liveRun } from '../src/runner/registry.js';
import { plannerCycleFixture, plannerMasterStatus } from './helpers/planner-fixture.js';

const proof = 'integration:planner-run-always-settles';
const start = Date.parse('2026-12-02T06:13:00Z');

test(`${proof} — a planner run whose session disappears without output leaves Running with a failure on the next cycle, counts toward failures, and backs off`, async () => {
  let released = false;
  let releaseHung: ((output: string) => void) | undefined;
  let markStarted!: () => void;
  const execStarted = new Promise<void>(resolve => { markStarted = resolve; });
  const finishHung = () => { released = true; releaseHung?.('[]'); };
  let pass = 0;
  const f = await plannerCycleFixture({
    label: 'planner-always-settles-disappeared',
    repository: 'owner/planner-always-settles',
    start,
    workers: 8,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });

  // Override planner effect to use runPlanner with a first run that hangs while registered as live,
  // and a second run (after backoff) that files one draft.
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
      headless: async () => {
        pass += 1;
        if (pass === 1) {
          markStarted();
          if (released) return '[]';
          return new Promise<string>(resolve => { releaseHung = resolve; });
        }
        return JSON.stringify([
          { title: 'Recover planner after backoff', why: 'Feeds idle builders.', simplest: 'One small change.' },
        ]);
      },
      createWork: async payload => {
        f.createdPayloads.push(payload);
        return { key: 'GY-4699' };
      },
    });

  try {
    // Cycle 1: starts the planner run beside the cycle (like runDaemon with a persistent Launcher).
    const firstLauncher = new Launcher();
    await runCycle(f.config, f.state, f.effects, f.now, firstLauncher, line => f.logs.push(line));
    assert.equal(f.state.planner?.result, 'Running', 'cycle 1 starts the planner run and records Running');
    assert.equal(f.state.planner?.failures, 0);

    // Wait for runPlanner to reach headless exec, then simulate the session disappearing
    // without output (e.g. loop restart with no live planner process left).
    await execStarted;
    detachRuns();
    assert.equal(liveRun('planner'), null, 'no live planner session exists');

    // Cycle 2 (1 minute later, fresh Launcher as after restart): must leave Running with a failure.
    f.advance(1);
    const secondLauncher = new Launcher();
    await runCycle(f.config, f.state, f.effects, f.now, secondLauncher, line => f.logs.push(line));
    assert.notEqual(f.state.planner?.result, 'Running', 'next cycle must settle a Running record whose session is gone');
    assert.match(f.state.planner?.result ?? '', /failed/i, 'settled outcome names a failure');
    assert.equal(f.state.planner?.failures, 1, 'disappeared planner run counts toward failures');
    assert.ok(f.state.planner?.nextAt, 'disappeared planner run sets failure backoff nextAt');

    const status = await plannerMasterStatus(f.config, f.state, f.work(), f.now());
    assert.equal(status.planner.lastRun?.result, f.state.planner?.result, 'master status reflects the settled failure');
    assert.equal(status.planner.lastRun?.failures, 1, 'master status shows failures: 1');

    // Even if the orphaned promise from the first run later resolves, it must not overwrite the settled record.
    finishHung();
    await firstLauncher.idle();
    assert.equal(f.state.planner?.failures, 1, 'late completion from an orphaned run does not clobber settled failure');

    // During the 30-minute first-failure backoff, planner does not relaunch.
    f.advance(29);
    await runCycle(f.config, f.state, f.effects, f.now, secondLauncher, line => f.logs.push(line));
    assert.equal(pass, 1, 'planner respects failure backoff after a disappeared session');

    // After the 30-minute backoff expires, planner runs again and clears failures when it files a draft.
    f.advance(1);
    await runCycle(f.config, f.state, f.effects, f.now, undefined, line => f.logs.push(line));
    assert.equal(pass, 2, 'planner retries once backoff expires');
    assert.equal(f.state.planner?.failures, 0, 'successful run resets failures to 0');
    assert.equal(f.state.planner?.nextAt, null, 'successful run clears nextAt');
    assert.match(f.state.planner?.result ?? '', /^Filed 1 draft\(s\): GY-4699/, 'successful run records filed draft');
  } finally {
    finishHung();
    clearRuns();
  }
});

test(`${proof} — a real planner child process killed without output records a failure and increments failures`, async () => {
  const f = await plannerCycleFixture({
    label: 'planner-always-settles-killed',
    repository: 'owner/planner-always-settles-killed',
    start,
    workers: 4,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });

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
      headless: async (_command, _args, opts) => {
        const running = spawnHeadless(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], opts);
        // Wait for meta.json with pid, then SIGKILL the child so it dies without writing an exit file or output.
        for (let i = 0; i < 100; i++) {
          const meta = readRunMeta(opts.run);
          if (meta?.pid) {
            try { process.kill(meta.pid, 'SIGKILL'); } catch { /* already gone */ }
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return running;
      },
      createWork: async () => ({ key: 'GY-4700' }),
    });

  await f.cycle();
  assert.notEqual(f.state.planner?.result, 'Running', 'killed planner process does not stay Running');
  assert.match(f.state.planner?.result ?? '', /the run failed/i, 'records failure cause');
  assert.equal(f.state.planner?.failures, 1, 'killed planner session counts toward failures');
  assert.ok(f.state.planner?.nextAt, 'killed planner session sets backoff nextAt');
});

test(`${proof} — a planner run that exceeds its time bound leaves Running as failed on the next cycle`, async () => {
  let released = false;
  let releaseHung: ((output: string) => void) | undefined;
  let markStarted!: () => void;
  const execStarted = new Promise<void>(resolve => { markStarted = resolve; });
  const finishHung = () => { released = true; releaseHung?.('[]'); };
  const f = await plannerCycleFixture({
    label: 'planner-always-settles-bound',
    repository: 'owner/planner-always-settles-bound',
    start,
    workers: 4,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });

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
      headless: async () => {
        markStarted();
        if (released) return '[]';
        return new Promise<string>(resolve => { releaseHung = resolve; });
      },
      createWork: async () => ({ key: 'GY-4701' }),
    });

  const launcher = new Launcher();
  try {
    await runCycle(f.config, f.state, f.effects, f.now, launcher, line => f.logs.push(line));
    assert.equal(f.state.planner?.result, 'Running');
    await execStarted;

    // Advance simulated clock past the 25-minute planner time bound while launcher is still busy.
    f.advance(26);
    await runCycle(f.config, f.state, f.effects, f.now, launcher, line => f.logs.push(line));
    assert.notEqual(f.state.planner?.result, 'Running', 'run past its time bound leaves Running');
    assert.match(f.state.planner?.result ?? '', /time bound|bound/i, 'outcome names the exceeded time bound');
    assert.equal(f.state.planner?.failures, 1, 'timed-out run counts toward failures');
    assert.ok(f.state.planner?.nextAt, 'timed-out run sets backoff nextAt');
  } finally {
    finishHung();
    await launcher.idle();
    clearRuns();
  }
});

test(`${proof} — a disappeared Running planner record still settles even when the planner is turned off`, async () => {
  const f = await plannerCycleFixture({
    label: 'planner-always-settles-disabled',
    repository: 'owner/planner-always-settles-disabled',
    start,
    workers: 4,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });

  f.state.planner = {
    at: new Date(start).toISOString(),
    filedAt: null,
    result: 'Running',
    failures: 0,
    nextAt: null,
  };
  const offConfig = {
    ...f.config,
    run: {
      ...f.config.run,
      planner: { enabled: false as const, by: 'lead', at: new Date(start).toISOString() },
    },
  };

  f.advance(2);
  await f.cycle(offConfig);
  assert.notEqual(f.state.planner?.result, 'Running', 'disappeared Running record settles even when planner is off');
  assert.match(f.state.planner?.result ?? '', /failed/i);
  assert.equal(f.state.planner?.failures, 1);
});

test(`${proof} — runPlanner settles with a failure when its headless session hangs past its timeoutMs bound`, async () => {
  let cancelled = false;
  let releaseHung: ((output: string) => void) | undefined;
  const f = await plannerCycleFixture({
    label: 'planner-always-settles-timeout',
    repository: 'owner/planner-always-settles-timeout',
    start,
    workers: 4,
    work: [],
    workSnapshot: true,
    growingSourceFiles: async () => [],
  });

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
      startupMs: 20,
      timeoutMs: 120,
      headless: async (_command, _args, opts) => {
        opts.signal.addEventListener('abort', () => { cancelled = true; });
        return new Promise<string>(resolve => { releaseHung = resolve; });
      },
      createWork: async () => ({ key: 'GY-4702' }),
    });

  try {
    await f.cycle();
    assert.equal(cancelled, true, 'timed-out planner run cancels the live headless session');
    assert.notEqual(f.state.planner?.result, 'Running', 'timed-out runPlanner does not stay Running');
    assert.match(f.state.planner?.result ?? '', /the run failed.*bound/i, 'result names the exceeded bound');
    assert.equal(f.state.planner?.failures, 1, 'timed-out runPlanner counts toward failures');
    assert.ok(f.state.planner?.nextAt, 'timed-out runPlanner sets backoff nextAt');
  } finally {
    releaseHung?.('[]');
    clearRuns();
  }
});
