import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate, gateRecordPath, gateSummary, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { mergeWriterIdle, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { batchGateBusySlots } from '../src/daemon/trial-slots.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { trialContainerLaunch } from '../src/merge-writer/trial-container.js';
import { trialStartOrder } from '../src/merge-writer/trial-load.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4166: while a release check runs, merge trials keep at least half of the trial slots and start
// within one cycle when a slot in that half is free; no limit is raised, and the release check still
// finishes and keeps every check.

const fakeDocker = (log: string) => `#!/bin/sh
for name; do :; done
pidfile=${JSON.stringify(log)}."$name"
case "$3" in
  start)
    echo $$ > "$pidfile.tmp" && mv "$pidfile.tmp" "$pidfile"
    [ -e "$pidfile.rm" ] && exit 0
    echo "$*" >> ${JSON.stringify(log)}
    exec sleep 60
    ;;
  rm)
    : > "$pidfile.rm"
    pid=$(cat "$pidfile" 2>/dev/null)
    [ -n "$pid" ] && kill "$pid" 2>/dev/null
    exit 0
    ;;
esac
exit 0
`;

async function containerHost(label: string) {
  const base = await temporaryDirectory(label, process.cwd());
  const bin = join(base, 'bin'), hwmon = join(base, 'hwmon'), log = join(base, 'docker.log'), avail = join(base, 'avail');
  const children: ChildProcess[] = [];
  await mkdir(bin); await mkdir(hwmon);
  await writeFile(join(bin, 'docker'), fakeDocker(log));
  await writeFile(join(bin, 'df'), `#!/bin/sh\necho Avail\ncat ${JSON.stringify(avail)}\n`);
  await chmod(join(bin, 'docker'), 0o755); await chmod(join(bin, 'df'), 0o755);
  await writeFile(avail, '100000000000\n');
  const started = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(line => line.includes(' start ')).length;
  const launch = (who: keyof typeof trialStartOrder, cap: number) => {
    const [program, ...words] = trialContainerLaunch({
      image: 'mainworks-trial:local',
      mounts: [[base, '/scratch', false]],
      network: 'none',
      load: {
        slots: join(base, 'slots'),
        cap,
        order: trialStartOrder[who],
        ...(who === 'gate' ? { hotCap: Math.max(1, Math.floor(cap / 2)) } : {}),
        hotCelsius: 95,
        floorBytes: 30e9,
        hwmon,
        pressureBoundSeconds: 600,
        pollSeconds: 0.05,
      },
    });
    const child = spawn(program!, [...words, 'sleep', '600'], { cwd: base, env: { PATH: `${bin}:/usr/bin:/bin` }, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr!.on('data', chunk => { said += chunk; });
    children.push(child);
    return { child, said: () => said };
  };
  const end = async (child: ChildProcess) => { const gone = new Promise(resolve => child.once('close', resolve)); child.kill('SIGTERM'); await gone; };
  const close = async () => { for (const child of children) if (child.exitCode === null && child.signalCode === null) await end(child); };
  return { started, launch, end, close };
}

test('integration:merge-trials-run-beside-release-check — a release check trying to fill every trial slot leaves at least half for queued merge trials, which start before the check ends while the check finishes every step', { timeout: 60_000 }, async () => {
  // 1. Machine-wide trial container slots: cap 4, gate attempts to fill all 4 slots with 4 containers.
  const host = await containerHost('merge-beside-gate-slots');
  try {
    const cap = 4;
    const gateStarts = [
      host.launch('gate', cap),
      host.launch('gate', cap),
      host.launch('gate', cap),
      host.launch('gate', cap),
    ];
    // Wait until two gate containers have started and the other two are waiting.
    await until(async () => await host.started() >= 2 && gateStarts.filter(entry => entry.said().includes('waiting')).length >= 2,
      'release check holds at most half the slots and queues its remaining checks', 10_000, 50);
    assert.equal(await host.started(), 2, 'release check takes at most half of the 4 trial slots');

    // Queue two merge trials while the release check is still running: both must start before any gate container ends.
    const merge1 = host.launch('merge', cap);
    const merge2 = host.launch('merge', cap);
    await until(async () => await host.started() === 4, 'both queued merge trials start in their reserved half before the release check ends', 10_000, 50);

    // No limit raised: a third merge trial must wait while all 4 slots are occupied (2 gate + 2 merge).
    const merge3 = host.launch('merge', cap);
    await until(() => merge3.said().includes('waiting: the machine-wide cap of 4 trial containers is reached'),
      'a fifth container waits because the total cap of 4 is not raised', 10_000, 50);
    assert.equal(await host.started(), 4);

    // Release the first two running gate containers: the two waiting gate containers take their freed slots and finish.
    const runningGates = gateStarts.filter(entry => !entry.said().includes('waiting'));
    const waitingGates = gateStarts.filter(entry => entry.said().includes('waiting'));
    assert.equal(runningGates.length, 2);
    assert.equal(waitingGates.length, 2);
    await Promise.all(runningGates.map(entry => host.end(entry.child)));
    await until(async () => waitingGates.every(entry => entry.said().includes('starting')) && await host.started() === 6,
      'the release check finishes its remaining containers once its own slots free', 10_000, 50);

    // Free a merge slot: the third merge trial starts.
    await host.end(merge1.child);
    await until(async () => merge3.said().includes('starting') && await host.started() === 7, 'the queued third merge trial takes the freed merge slot', 10_000, 50);
    await Promise.all([merge2, merge3, ...waitingGates].map(entry => host.end(entry.child)));
  } finally {
    await host.close();
  }

  // 2. Daemon cycle: release check + diagnostics fill all 2 host slots, yet a queued merge trial starts within one cycle before the release check ends, and the release check finishes keeping every check.
  const base = await temporaryDirectory('merge-beside-gate-cycle');
  const pusher = join(base, 'pusher'), coordinator = join(base, 'coordinator');
  const repository = 'owner/project';
  const start = Date.parse('2030-05-01T00:00:00Z');
  const iso = (at: number) => new Date(at).toISOString();
  const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } as NodeJS.ProcessEnv;
  const repo = await gitRepo({ root: pusher, label: 'merge-beside-gate-repo', files: { 'README.md': 'base\n', 'graphyard.json': JSON.stringify({ gate: { core: ['smoke'] } }), 'e2e/cases/smoke.json': '{"id":"smoke"}' }, origin: true });
  const verified = repo.head;
  git(pusher, 'checkout', '-q', '-b', 'item-1');
  await mkdir(join(pusher, 'src'), { recursive: true });
  await writeFile(join(pusher, 'src', 'a.ts'), 'export const a = 1;\n');
  git(pusher, 'add', '.');
  git(pusher, 'commit', '-q', '-m', 'change 1');
  git(pusher, 'checkout', '-q', 'main');
  git(pusher, 'merge', '-q', '--no-ff', '-m', 'Merge GY-1: change 1', 'item-1');
  git(pusher, 'push', '-q', 'origin', 'HEAD:main');
  const tip = git(pusher, 'rev-parse', 'HEAD');
  git(base, 'clone', '-q', repo.origin, coordinator);
  await mkdir(join(coordinator, '.graphyard'), { recursive: true });
  // diagnosticsAt: null so both the release check AND diagnostics run together, occupying both slots.
  await writeGateRecord(gateRecordPath(coordinator), { ...bootstrapGate(repository, verified), diagnosticsAt: null });

  const config = masterConfigSchema.parse({
    version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
    repository, baseBranch: 'main', hostId: 'machine-a', masterAgentName: 'master', workers: [],
    run: { mergeWriter: { deployKeyFile: '/keys/deploy', parallel: 2 } },
  });
  const candidate = { sha: sha('head-2'), baseSha: tip, pr: 2, branch: 'graphyard/gy-2-1', author: 'worker' };
  const gates = (passed: string[]) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed.includes(name), reasons: passed.includes(name) ? [] : [`${name} refused`] }));
  const queued = workFixture({
    id: 'w2', key: 'GY-2', title: 'Queued merge', stage: 'build', epoch: 1, priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
    createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start - 60_000), sessions: [],
    submission: { epoch: 1, pr: 2 }, candidate, gates: gates(['ready', 'build', 'review', 'test']),
    observation: { source: 'control-plane', candidate, files: ['src/b.ts'], checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip: tip, baseTipContained: true, at: iso(start) },
  });

  let gateStarted!: () => void, diagStarted!: () => void, releaseGate!: () => void, releaseDiag!: () => void, mergeStarted!: () => void;
  const gateEntered = new Promise<void>(resolve => { gateStarted = resolve; });
  const diagEntered = new Promise<void>(resolve => { diagStarted = resolve; });
  const gateHold = new Promise<void>(resolve => { releaseGate = resolve; });
  const diagHold = new Promise<void>(resolve => { releaseDiag = resolve; });
  const mergeEntered = new Promise<void>(resolve => { mergeStarted = resolve; });
  let gateEnded = false;
  let mergeStartedBeforeGateEnd = false;
  const gateObservedChecks: string[] = [];

  const reads: MergeWriterReads = {
    baseBranch: 'main', now: () => start, fetch: async () => tip, cores: 4, parallel: 2,
    git: async (args, extra) => execFileSync('git', ['-C', coordinator, ...args], { encoding: 'utf8', env: { ...env, ...extra } }),
    gate: { root: coordinator, repository },
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/b.ts'] }),
    trial: async (commit, files, item) => {
      if (commit === tip) {
        gateObservedChecks.push(...(item.criteria?.flatMap(c => c.proofs) ?? []), ...(files.length ? ['affected'] : []));
        gateStarted();
        await gateHold;
        gateEnded = true;
      } else if (commit === verified) {
        diagStarted();
        await diagHold;
      } else {
        mergeStartedBeforeGateEnd = !gateEnded;
        mergeStarted();
      }
      return {
        build: 'pass',
        tests: { passed: 1, failed: [], files: 1 },
        durationMs: 10,
        logTail: '',
        files: ['tests/item.test.ts'],
        proofs: { 'unit:works': { executed: 1, failed: 0 } },
        e2e: (item.criteria?.flatMap(c => c.proofs) ?? []).filter(p => p.startsWith('e2e:')).map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0, missing: false })),
      };
    },
    push: async () => 'pushed',
    holds: async () => false,
    record: async () => {},
  };

  const state = emptyDaemonState(config);
  const cycle = {
    config,
    state,
    effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} },
    snapshot: { work: [queued], now: iso(start) },
    performed: [],
    now: () => start,
    log: () => {},
  } as unknown as Cycle;

  const flights = await batchGateStep(cycle);
  try {
    await Promise.all([gateEntered, diagEntered]);
    assert.equal(batchGateBusySlots(state), 2, 'release check and diagnostics occupy both host slots');

    // One mergeWriterStep cycle must start the queued merge trial before the release check ends.
    await mergeWriterStep(cycle);
    let mergeTimer: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([mergeEntered, new Promise((_, reject) => { mergeTimer = setTimeout(() => reject(new Error('queued merge trial did not start within one cycle while release check ran')), 5_000); })]);
    } finally {
      clearTimeout(mergeTimer!);
    }
    assert.equal(mergeStartedBeforeGateEnd, true, 'queued merge trial started before the release check ended');
    await mergeWriterIdle(state);

    const inFlight = gateSummary(readGateRecord(gateRecordPath(coordinator)))!.inFlight;
    assert.ok(inFlight, 'release check is still in flight');
    assert.match(inFlight.holds, /half/, 'status notes that merge trials keep their share of slots');
  } finally {
    releaseGate();
    releaseDiag();
    await flights?.gate;
    await flights?.diagnostics;
  }

  const finalRecord = readGateRecord(gateRecordPath(coordinator))!;
  assert.equal(finalRecord.verified, tip, 'release check finishes and verifies the tip');
  assert.ok(gateObservedChecks.includes('e2e:smoke'), 'release check keeps its core e2e check');
  assert.ok(gateObservedChecks.includes('affected'), 'release check keeps its affected test check');
});
