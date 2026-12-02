import { temporaryDirectory } from './helpers/temp-dirs.js';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runCycle, standingStepFailures, stepTimeoutMs } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { mergeWriterIdle, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergePorts, MergeRecordEvent } from '../src/merge-writer/executor.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import { trialRunsDirectory, stopTrialRun } from '../src/merge-writer/trial-run.js';
import { pipelineWorld } from './helpers/pipeline-world.js';
import { until } from './helpers/until.js';
import { workFixture } from './helpers/work-fixture.js';
import { cycleConfig, iso, sha, testStageItem } from './helpers/merge-writer-cycle.js';

const start = Date.parse('2030-04-01T00:00:00Z');
const tip = sha('main-tip');
const worker = { name: 'w1', principal: 'w1-principal', agentName: 'agent-w1', mode: 'launch', kind: 'claude', credentialFile: '/outside/w1.token', agentArgs: [], environment: {} } as unknown as WorkerProfile;
const config = cycleConfig({ workers: [worker], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
const gates = (passed: string[]) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed.includes(name), reasons: passed.includes(name) ? [] : [`${name} refused`] }));
const makeItem = (fields: Record<string, unknown>) => workFixture({
  priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
  createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start - 60_000), sessions: [], gates: gates(['ready']), ...fields,
});
const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };

test('unit:timed-out-step-is-not-reentered — a merge step whose body takes three cycles is entered once, close and dispatch run in between, and status shows one line while it lasts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = start;
  let mergeEntries = 0, dispatches = 0, closes = 0;
  let releaseMerge!: () => void;
  const mergeBody = new Promise<null>(resolve => { releaseMerge = () => resolve(null); });
  let snapshotCount = 0;
  const doneItem = (n: number) => makeItem({
    id: `w3-${n}`, key: `GY-3${n}`, title: 'Delivered', stage: 'done', epoch: n,
    sessions: [{ id: `w1-principal:${n}`, kind: 'implementation', principal: 'w1-principal', epoch: n, runtime: 'claude', host: 'machine-a', workspace: null, tab: null, pane: `p${n}`, agentName: 'agent-w1', role: null, head: null, attach: null, transcript: null, subject: `GY-3${n}: Delivered`, startedAt: iso(start), updatedAt: iso(start), endedAt: null, state: 'running', outcome: null }],
  });
  const reads: MergeWriterReads = {
    baseBranch: 'main', now: () => clock,
    fetch: async () => tip,
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async () => ({ build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }),
    push: async () => 'pushed',
    holds: async () => false,
    record: async () => {},
    memory: () => { mergeEntries += 1; return mergeEntries === 1 ? mergeBody : Promise.resolve(null); },
  };
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [doneItem(++snapshotCount)], now: iso(clock) }),
    agents: () => [], herdr: () => ({ agents: [], available: true }),
    credentials: async () => ({ w1: { available: true, reason: null } }),
    closeSession: () => { closes += 1; },
    dispatch: async () => {},
    dispatchTick: async () => { dispatches += 1; },
    mergeWriter: reads,
    persist: async () => {},
  };
  const state = emptyDaemonState(config);
  const lines: string[] = [];

  // Cycle 1: merge writer starts and outlives its step timeout.
  const c1 = runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  await settle();
  assert.equal(mergeEntries, 1, 'merge step entered on cycle 1');
  t.mock.timers.tick(stepTimeoutMs(config));
  await c1;
  assert.equal(closes, 1, 'close ran on cycle 1');
  assert.equal(dispatches, 1, 'dispatch ran on cycle 1');
  const status1 = standingStepFailures(state);
  assert.equal(status1.length, 1, `status shows one line while merge writer is still running: ${JSON.stringify(status1)}`);
  assert.ok(status1[0]!.includes('merge writer') && status1[0]!.includes(iso(start)), status1[0]);

  // Cycle 2: merge writer is still running — skipped, while close and dispatch still run.
  clock += 30_000;
  const c2 = await runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  assert.equal(mergeEntries, 1, 'merge step is NOT re-entered on cycle 2 while cycle 1 body is still running');
  assert.equal(closes, 2, 'close still runs on cycle 2');
  assert.equal(dispatches, 2, 'dispatch still runs on cycle 2');
  assert.deepEqual(c2.metrics.steps, ['snapshot', 'close', 'dispatch', 'persist']);
  assert.equal(standingStepFailures(state).length, 1, 'status still shows one line on cycle 2');

  // Cycle 3: still running — skipped again, while close and dispatch still run.
  clock += 30_000;
  const c3 = await runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  assert.equal(mergeEntries, 1, 'merge step is NOT re-entered on cycle 3 while cycle 1 body is still running');
  assert.equal(closes, 3, 'close still runs on cycle 3');
  assert.equal(dispatches, 3, 'dispatch still runs on cycle 3');
  assert.deepEqual(c3.metrics.steps, ['snapshot', 'close', 'dispatch', 'persist']);

  // Now the cycle 1 body settles; status clears and cycle 4 enters merge writer again.
  releaseMerge();
  await settle();
  assert.equal(standingStepFailures(state).length, 0, 'status clears once the running step settles');
  clock += 30_000;
  await runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  assert.equal(mergeEntries, 2, 'merge step is entered again on cycle 4 after the old body settled');
});

test('unit:a-flying-head-is-not-started-twice — a head offered twice in overlapping merge steps gets one trial, and an open intent is not started again', async () => {
  const work = { ...testStageItem('GY-7', 1, start, { head: sha('head-overlap'), baseTip: tip }), id: 'w7', title: 'Submitted', gates: gates(['ready', 'build', 'review', 'test']) };
  let trials = 0, releaseServe!: () => void, serveCalls = 0;
  const gate = new Promise<null>(resolve => { releaseServe = () => resolve(null); });
  const events: MergeRecordEvent[] = [];
  const ports: MergePorts = {
    baseBranch: 'main', now: () => start,
    fetch: async () => tip,
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async () => { trials += 1; return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: ['tests/item.test.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }; },
    push: async () => 'pushed',
    holds: async () => false,
    record: async (_target, event) => { events.push(event); },
  };
  const reads: MergeWriterReads = {
    ...ports,
    memory: () => { serveCalls += 1; return gate; },
  };
  const state = emptyDaemonState(config);
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [work], now: iso(start) }),
    agents: () => [], credentials: async () => ({}), closeSession: () => {}, dispatch: async () => {},
    mergeWriter: reads,
    persist: async () => {},
  };
  const makeCycle = () => ({
    config, state, effects, now: () => start, snapshot: { work: [work], now: iso(start) }, clock: start,
    herdr: { agents: [], available: true }, credentials: {}, performed: [], launcher: {} as never,
    reservedProfiles: new Set<string>(), log: () => {},
  });

  // Two overlapping mergeWriterStep calls both see an empty `live` set before reaching startMergeFlight.
  const first = mergeWriterStep(makeCycle());
  const second = mergeWriterStep(makeCycle());
  await settle();
  assert.equal(serveCalls, 2, 'both overlapping merge steps are in flight together');
  releaseServe();
  await Promise.all([first, second]);
  await mergeWriterIdle(state);
  assert.equal(trials, 1, 'a head offered twice in overlapping steps gets one trial, not two');
  assert.equal(events.filter(event => event.kind === 'intent').length, 1, 'one intent recorded');
  assert.equal(events.filter(event => event.kind === 'trial').length, 1, 'one trial verdict recorded');
});

const waitFor = async <T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string, ms = 60_000): Promise<T> =>
  (await until(async () => { const value = await read(); return ready(value) ? { value } : null; }, label, ms, 20)).value;

describe('stuck-step process isolation and adoption', { concurrency: true }, () => {
  let bundleDir = '';
  let loopEntry = '';
  let trialEntry = '';

  // Compile the two child-process helpers once so the 6 child spawns across these three tests
  // launch directly under node without paying cold tsx loader startup on every spawn.
  before(async () => {
    bundleDir = await temporaryDirectory('stuck-step-bundle');
    await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(bundleDir, 'node_modules'));
    const { build } = await import('esbuild');
    await build({
      entryPoints: {
        'stuck-step-process': fileURLToPath(new URL('./helpers/stuck-step-process.ts', import.meta.url)),
        'trial-restart-process': fileURLToPath(new URL('./helpers/trial-restart-process.ts', import.meta.url)),
      },
      outdir: bundleDir, outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external',
      logLevel: 'warning', define: { 'import.meta.url': '__moduleUrl', 'import.meta.dirname': '__moduleDir' },
      plugins: [{ name: 'source-paths', setup(context) {
        context.onLoad({ filter: /\.(ts|mjs|js)$/ }, async ({ path }) => ({
          contents: `const __moduleUrl = ${JSON.stringify(pathToFileURL(path).href)}; const __moduleDir = ${JSON.stringify(dirname(path))};\n${await readFile(path, 'utf8')}`,
          loader: path.endsWith('.ts') ? 'ts' : 'js',
        }));
      } }],
    });
    loopEntry = join(bundleDir, 'stuck-step-process.mjs');
    trialEntry = join(bundleDir, 'trial-restart-process.mjs');
  });

  after(async () => {
    if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
  });

  test('unit:timed-out-step-reentry-pinned — a loop that does not hang its merge step keeps running when its steps outlast the shortened stuck bound given to the hanging loop', { timeout: 60_000 }, async () => {
    const world = await pipelineWorld('stuck-step-bound-scope');
    const cursor = join(world.root, 'cursor.json');
    await mkdir(world.trials, { recursive: true });
    // The race, injected: a stuck bound of 0 ms means every step of this loop outlasts it, as a busy host makes a 1.5 s bound do.
    const proc = spawn(process.execPath, [
      loopEntry,
      JSON.stringify({ checkout: world.checkout, trials: world.trials, url: world.url, config: world.config, database: world.database, cursor, hangMergeAfterTrialStart: false, stuckBoundMs: 0, trialProcess: trialEntry, cycleDelayMs: 20 }),
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let logs = '';
    proc.stderr!.on('data', data => { logs += String(data); });
    const exited = once(proc, 'exit').then(([code]) => { throw new Error(`the adopting loop exited ${code} on a slow step; stderr: ${logs}`); });
    const readCursor = async () => { try { return JSON.parse(await readFile(cursor, 'utf8')); } catch { return null; } };
    let done = false;
    try {
      await Promise.race([exited, waitFor(readCursor, value => done || (value?.cycle ?? 0) >= 3, 'adopting loop runs three cycles')]);
      assert.equal(proc.exitCode, null, logs);
    } finally {
      done = true;
      exited.catch(() => {});
      if (proc.exitCode === null && proc.signalCode === null) { const gone = once(proc, 'exit'); proc.kill('SIGKILL'); await gone; }
      await world.close();
    }
  });

  test('unit:timed-out-step-reentry-pinned — a hanging loop only applies its shortened stuck bound to the merge writer step once the trial reaches tests, never to earlier steps', { timeout: 60_000 }, async () => {
    const world = await pipelineWorld('stuck-step-hanging-bound-scope');
    const cursor = join(world.root, 'cursor.json');
    await mkdir(world.trials, { recursive: true });
    await world.submit('Slow trial before hang', { 'item.txt': 'item\n' });
    // The race, injected: a stuck bound of 0 ms means every non-hanging step (snapshot, initial merge writer,
    // persist) outlasts it, as a busy host makes a 1.5 s bound do before the trial reaches tests.
    const proc = spawn(process.execPath, [
      loopEntry,
      JSON.stringify({ checkout: world.checkout, trials: world.trials, url: world.url, config: world.config, database: world.database, cursor, hangMergeAfterTrialStart: true, stuckBoundMs: 0, trialProcess: trialEntry, cycleDelayMs: 20 }),
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let logs = '';
    proc.stderr!.on('data', data => { logs += String(data); });
    const readCursor = async () => { try { return JSON.parse(await readFile(cursor, 'utf8')); } catch { return null; } };
    const exitTimeout = new AbortController();
    try {
      const [code] = await Promise.race([
        once(proc, 'exit'),
        delay(45_000, undefined, { ref: false, signal: exitTimeout.signal }).then(() => { throw new Error(`hanging loop did not exit on stuck merge writer; stderr: ${logs}`); }),
      ]);
      assert.ok(typeof code === 'number' && code !== 0, `expected non-zero exit code, got ${code}; stderr: ${logs}`);
      assert.ok(logs.includes('merge writer'), `expected stuck merge writer logged, not an earlier step; stderr: ${logs}`);
      const saved = await readCursor();
      assert.equal(saved?.mergeWriter?.inFlight?.step, 'tests', `expected trial to reach tests before exit; stderr: ${logs}`);
      assert.ok(saved?.mergeWriter?.inFlight?.run, `expected detached trial run persisted before exit; stderr: ${logs}`);
    } finally {
      exitTimeout.abort();
      if (proc.exitCode === null && proc.signalCode === null) { const gone = once(proc, 'exit'); proc.kill('SIGKILL'); await gone; }
      for (const name of await readdir(trialRunsDirectory(world.checkout)).catch(() => []))
        await stopTrialRun({ directory: join(trialRunsDirectory(world.checkout), name) });
      await world.close();
    }
  });

  test('integration:stuck-step-exits-and-trial-is-adopted-once — a first loop whose merge step never settles exits non-zero after the bound while a trial runs, a second loop adopts it, and the trial reaches one verdict', { timeout: 120_000 }, async () => {
    const world = await pipelineWorld('stuck-step-adopt');
    const cursor = join(world.root, 'cursor.json');
    await mkdir(world.trials, { recursive: true });
    const item = await world.submit('Slow trial under stuck step', { 'item.txt': 'item\n' });
    let child: ChildProcess | undefined, firstLogs = '', secondLogs = '';
    const spawnLoop = (hangMergeAfterTrialStart: boolean, onErr: (chunk: string) => void) => {
      const proc = spawn(process.execPath, [
        loopEntry,
        JSON.stringify({ checkout: world.checkout, trials: world.trials, url: world.url, config: world.config, database: world.database, cursor, hangMergeAfterTrialStart, stuckBoundMs: 100, trialProcess: trialEntry, cycleDelayMs: 20 }),
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      proc.stderr!.on('data', data => onErr(String(data)));
      return proc;
    };
    const stop = async (proc?: ChildProcess) => {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = once(proc, 'exit');
      proc.kill('SIGTERM');
      const timer = setTimeout(() => proc.kill('SIGKILL'), 2_000);
      await exited; clearTimeout(timer);
    };
    const readCursor = async () => { try { return JSON.parse(await readFile(cursor, 'utf8')); } catch { return null; } };
    const exitTimeout = new AbortController();
    try {
      // Process 1: starts the detached trial, then hangs inside the merge writer step forever.
      child = spawnLoop(true, chunk => { firstLogs += chunk; });
      const firstExit = once(child, 'exit');
      await waitFor(readCursor, value => value?.mergeWriter?.inFlight?.step === 'tests', 'first loop starts trial');
      const commandsPath = join(world.trials, 'commands.jsonl');
      const commands = async () => (await readFile(commandsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      await waitFor(commands, rows => rows.some(row => row.step === 'tests'), 'detached trial reached tests');
      const initial = (await readCursor())!.mergeWriter.inFlight!;

      // Process 1 must exit non-zero after the shortened bound, logging the stuck step.
      const [code] = await Promise.race([
        firstExit,
        delay(15_000, undefined, { ref: false, signal: exitTimeout.signal }).then(() => { throw new Error(`first loop did not exit on stuck step; stderr: ${firstLogs}`); }),
      ]);
      exitTimeout.abort();
      assert.ok(typeof code === 'number' && code !== 0, `expected non-zero exit code, got ${code}; stderr: ${firstLogs}`);
      assert.ok(firstLogs.includes('merge writer'), `expected stuck step logged; stderr: ${firstLogs}`);

      // Process 2: adopts the running detached trial and finishes it to one verdict.
      child = spawnLoop(false, chunk => { secondLogs += chunk; });
      const adopted = await waitFor(readCursor, value => Boolean(value?.actions?.['merge-writer-trial-adoption']) && value.mergeWriter?.inFlight?.step === 'tests', 'second loop adopts running trial');
      assert.equal(adopted.mergeWriter.inFlight.attempt, initial.attempt, secondLogs);
      assert.deepEqual(adopted.mergeWriter.inFlight.run, initial.run, secondLogs);

      await writeFile(join(world.trials, 'release'), '');
      await waitFor(world.work, work => work.find(entry => entry.id === item.id)?.mergeLedger?.state === 'reconciled', 'adopted trial completes: ' + secondLogs);
      const events = await world.store.events(item.id);
      assert.equal(events.filter(event => event.kind === 'merge.trial').length, 1, 'exactly one trial verdict, never two');
      assert.equal(events.filter(event => event.kind === 'merge.pushed').length, 1, 'exactly one push');
      assert.equal((await readdir(trialRunsDirectory(world.checkout))).length, 1, 'one detached trial run');
      assert.equal((await world.work()).find(entry => entry.id === item.id)!.mergeLedger!.mergeSha, world.main());
    } finally {
      exitTimeout.abort();
      await stop(child);
      for (const name of await readdir(trialRunsDirectory(world.checkout)).catch(() => []))
        await stopTrialRun({ directory: join(trialRunsDirectory(world.checkout), name) });
      await world.close();
    }
  });
});
