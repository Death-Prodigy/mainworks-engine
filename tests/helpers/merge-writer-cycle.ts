import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../../src/child-runner.js';
import { masterStatusReport } from '../../src/cli/master-status.js';
import type { MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import { daemonStatePath, emptyDaemonState } from '../../src/daemon/state.js';
import { herdrSubcommand, isHerdrCommand } from '../../src/master/herdr.js';
import { mergeRecordKinds, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../../src/merge-writer/executor.js';
import { trialContainerLaunch } from '../../src/merge-writer/trial-container.js';
import { trialStartOrder, type TrialLoad } from '../../src/merge-writer/trial-load.js';
import type { TrialRunRequest } from '../../src/merge-writer/trial-run.js';
import { trialMerge } from '../../src/merge-writer/trial.js';
import { foldMergeLedger } from '../../src/model-boundary/merge-ledger.js';
import type { Observation, Work } from '../../src/model/work.js';
import { apiOk } from './api.js';
import { git, gitRepo } from './git-repo.js';
import { loopConfig, type LoopConfigOverrides } from './loop-fixture.js';
import { temporaryDirectory } from './temp-dirs.js';
import { workFixture } from './work-fixture.js';

// GY-4467: the config, test-stage items and ledger the merge-writer cycle tests drive the writer's
// own step over, so a merge-writer change edits this fixture once.

export const iso = (at: number) => new Date(at).toISOString();
export const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
export const base = sha('base');

/** The loop config of the fixture install (tests/helpers/loop-fixture.ts) with the CLI at /bin/graphyard; `overrides` replace its top-level fields. */
export const cycleConfig = (overrides: LoopConfigOverrides = {}) => loopConfig({ cliPath: '/bin/graphyard', ...overrides });

export type LedgerRow = { kind: string; payload: unknown; work: string };

/** The record route (server/merge-record.ts): the payload it stores drops `kind`, an intent gains the item's key, and a refusal records kind 'merge'. */
export function ledgerRow(key: string, event: MergeRecordEvent): LedgerRow {
  const { kind, ...fields } = event;
  return { kind: mergeRecordKinds[kind], payload: kind === 'intent' ? { key, ...fields } : kind === 'refused' ? { ...fields, kind: 'merge' } : fields, work: key };
}

/** The ledger `key` folds to once `events` went through the record route. */
export const ledgerOf = (key: string, events: MergeRecordEvent[]) => foldMergeLedger(events.map(event => ledgerRow(key, event)) as never)[key] ?? null;

/** The ledger of `key` whose intent on `baseTip`, recorded long ago, was refused for `reason`. */
export const refusedLedger = (key: string, head: string, baseTip: string, reason: string, cause: string) => ledgerOf(key, [
  { kind: 'intent', head, baseTip, mergeSha: sha(`refused:${head}`), risk: 'normal', at: iso(0) }, { kind: 'refused', head, reason, cause }] as MergeRecordEvent[])!;

/** The candidate `key` submits: `head` on `baseSha`. */
export const candidateOf = (key: string, head = sha(`head:${key}`), baseSha = base) => ({ sha: head, baseSha, pr: 7, branch: `graphyard/${key.toLowerCase()}-1`, author: 'worker' });

/** A head (`head`, on `baseTip`, changing `files`) submitted `ageMinutes` ago at `start` whose build and review gates pass: the writer's test stage. */
export function testStageItem(key: string, ageMinutes: number, start: number, { createdAt = start, head = sha(`head:${key}`), baseTip = base, files = ['src/app.ts'] } = {}): Work {
  return workFixture({ id: `w-${key}`, key, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }], stage: 'build', epoch: 1, submission: { epoch: 1, pr: 7 },
    candidate: candidateOf(key, head, baseTip),
    observation: { source: 'control-plane', candidate: candidateOf(key, head, baseTip), checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true, files, at: iso(start), baseTip } as unknown as Observation,
    gates: ['build', 'review'].map(name => ({ name, passed: true, reasons: [] })), createdAt: iso(createdAt), updatedAt: iso(start), stageEnteredAt: iso(start - ageMinutes * 60_000) });
}

/**
 * The ledger over a fixed set of `work` items: each record goes through the record route, folds onto
 * the items as the control plane's ledger would, and a reconciliation delivers its item.
 */
export function workLedger(work: Work[]) {
  const rows: LedgerRow[] = [];
  const fold = () => { const folded = foldMergeLedger(rows as never); for (const entry of work) entry.mergeLedger = folded[entry.key] ?? null; };
  const record = async (target: Pick<Work, 'key'>, event: MergeRecordEvent) => {
    rows.push(ledgerRow(target.key, event));
    if (event.kind === 'reconciled') { const landed = work.find(entry => entry.key === target.key)!; landed.stage = 'done'; if (landed.observation) landed.observation = { ...landed.observation, merged: true, mergeSha: event.mergeSha }; }
    fold();
    return {};
  };
  return { rows, fold, record };
}

/** Items GY-1..GY-`count` submitted one second apart from `start`, each carrying its ledger from `rows`: done once reconciled, at the test stage before. */
export function submittedWork(count: number, rows: readonly LedgerRow[], start: number, baseTip: string, files = (_n: number) => ['src/app.ts']): Work[] {
  const folded = foldMergeLedger(rows as never);
  return Array.from({ length: count }, (_, index) => index + 1).map(n => {
    const ledger = folded[`GY-${n}`] ?? null, delivered = ledger?.state === 'reconciled';
    const candidate = { sha: sha(`head${n}`), baseSha: base, pr: n, branch: `graphyard/gy-${n}-1`, author: 'worker' };
    return workFixture({ id: `w${n}`, key: `GY-${n}`, title: `Item ${n}`, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
      createdAt: iso(start + n * 1000), updatedAt: iso(start), stageEnteredAt: iso(start + n * 1000), epoch: 1, submission: { epoch: 1, pr: n }, candidate, mergeLedger: ledger,
      observation: { source: 'control-plane', candidate, files: files(n), checks: [], reviews: [], merged: delivered, mergeSha: delivered ? ledger!.mergeSha : null, mergeable: true, protected: false, baseTip, baseTipContained: true, at: iso(start) } as never,
      gates: ['ready', 'build', 'review'].map(name => ({ name, passed: true, reasons: [] })),
      ...(delivered ? { stage: 'done', delivery: { mergedAt: ledger!.pushedAt!, mergeSha: ledger!.mergeSha!, authorizationRevision: 1 } } : { stage: 'build' }),
    } as never);
  });
}

/** Default MergePorts for tests: main branch, wall clock, fixture base tip, deterministic merge sha, passing trial, pushed push, holds false, no-op record; `overrides` replace any field. */
export const mergePortsFixture = (overrides: Partial<MergePorts> = {}): MergePorts => ({
  baseBranch: 'main', now: Date.now, fetch: async () => base,
  merge: async (head, tip) => ({ mergeSha: sha(`merge:${head}:${tip}`), files: ['src/app.ts'] }),
  trial: async () => ({ build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['tests/app.test.ts'], proofs: {} }),
  push: async () => 'pushed', holds: async () => false, record: async () => {}, ...overrides,
});

/** Default MergeWriterReads for tests: mergePortsFixture defaults with optional MergeWriterReads overrides. */
export function mergeWriterReadsFixture(overrides: Partial<MergeWriterReads> & { git: NonNullable<MergeWriterReads['git']> }): MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
export function mergeWriterReadsFixture(overrides?: Partial<MergeWriterReads>): MergeWriterReads;
export function mergeWriterReadsFixture(overrides: Partial<MergeWriterReads> = {}): MergeWriterReads {
  return { ...mergePortsFixture(), ...overrides };
}

/** Main's chain and the ledger of items GY-1..GY-`submitted`, with the ports a merge writer that launches detached trial runs needs. */
export class CycleWorld {
  main = [base];
  recorded = new Map<number, MergeRecordEvent[]>();
  ledgerEvents: LedgerRow[] = [];
  constructor(public submitted: number, readonly start: number) {}
  snapshot(): Work[] { return submittedWork(this.submitted, this.ledgerEvents, this.start, this.main[0]!); }
  ports(): MergePorts {
    return mergePortsFixture({
      now: () => this.start,
      fetch: async () => this.main[0]!,
      merge: async (head, tip) => ({ mergeSha: sha(`merge:${head}:${tip}`), files: ['src/item.ts'] }),
      trial: async () => { throw new Error('these reads launch detached trial runs only'); },
      push: async mergeSha => { this.main.unshift(mergeSha); return 'pushed'; },
      holds: async commit => this.main.includes(commit),
      record: async (item, event) => {
        const n = Number(item.key.slice(3));
        this.recorded.set(n, [...(this.recorded.get(n) ?? []), event]);
        this.ledgerEvents.push(ledgerRow(item.key, event));
      },
    });
  }
}

/** One detached trial run: alive until it reaches its verdict, watched only by the loop processes still alive. */
export class TrialRun {
  private verdict: MergeTrialRun | null = null;
  private watchers = new Set<(verdict: MergeTrialRun) => void>();
  finished = false;
  stopped = false;
  constructor(readonly spec: TrialRunRequest, readonly directory: string) {}
  watch(): Promise<MergeTrialRun> { return this.verdict ? Promise.resolve(this.verdict) : new Promise(resolve => this.watchers.add(resolve)); }
  /** The run's own process ends: its verdict reaches every watcher alive. */
  finish(verdict: MergeTrialRun) { this.verdict = verdict; for (const watcher of this.watchers) watcher(verdict); this.watchers.clear(); }
  /** The loop process watching it died (a restart): its watcher never reports. */
  die() { this.watchers.clear(); }
}

export const trialPolicy = {
  mode: 'local', mergeGate: { preMerge: [{ check: 'test', command: 'npm run test', source: 'script' as const, reason: 'fixture' }], perCandidate: [] },
  candidateSchedule: null, deploy: { adapter: 'command', project: null, uat: null, production: null },
};

export const gitIdentity = {
  GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com',
  GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

/** Local runner for fixture repos: strips wrapper, preserves git identity, records npm build and runs `node test.js` for npm test. */
export function localNpmTestRunner(onBuild?: (cwd: string) => void): ChildRun {
  return async (command, args, options) => {
    options = { ...options, wrapper: undefined };
    if (command === 'git') return defaultChildRun(command, args, { ...options, env: { ...process.env, ...gitIdentity, ...options?.env } });
    if (command !== 'npm') return defaultChildRun(command, args, options);
    if (args[0] === 'run' && args[1] === 'build') { onBuild?.(options?.cwd ?? ''); return ''; }
    if (args[0] === 'test' || (args[0] === 'run' && args[1] === 'test')) {
      try { return await defaultChildRun('node', ['test.js'], options); }
      catch (error) { throw Object.assign(new Error('Command failed: npm run test'), { status: 1, signal: null, stdout: (error as { stdout?: string }).stdout ?? '', stderr: '' }); }
    }
    return '';
  };
}

/** Stand-in docker CLI script: logs each call; `start` holds the attached client until `rm` of that container ends it. */
export const stubDocker = (log: string) => `#!/bin/sh
for name; do :; done
pidfile=${JSON.stringify(log)}."$name"
case "$3" in
  start) echo $$ > "$pidfile.tmp" && mv "$pidfile.tmp" "$pidfile"; [ -e "$pidfile.rm" ] && exit 0; echo "$*" >> ${JSON.stringify(log)}; exec sleep 60 ;;
  rm) echo "$*" >> ${JSON.stringify(log)}; : > "$pidfile.rm"; pid=$(cat "$pidfile" 2>/dev/null); [ -n "$pid" ] && kill "$pid" 2>/dev/null; exit 0 ;;
esac
echo "$*" >> ${JSON.stringify(log)}
exit 0
`;

const stubDf = `#!/bin/sh\nfor path; do :; done\necho Avail\nif [ -f "$path/.avail" ]; then cat "$path/.avail"; else echo 100000000000; fi\n`;

/** A fake host with stubbed `docker` and `df` CLIs, hwmon sensors and trial-container launch helpers. */
export async function trialDockerHost(label: string) {
  const base = await temporaryDirectory(label, process.cwd());
  const bin = join(base, 'bin'), hwmon = join(base, 'hwmon'), log = join(base, 'docker.log'), slots = join(base, 'slots'), avail = join(base, '.avail');
  const children: ChildProcess[] = [];
  await mkdir(bin); await mkdir(hwmon);
  await writeFile(join(bin, 'docker'), stubDocker(log)); await writeFile(join(bin, 'df'), stubDf);
  await chmod(join(bin, 'docker'), 0o755); await chmod(join(bin, 'df'), 0o755);
  await writeFile(avail, '100000000000\n');
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  const load = (order: number, bounds: Partial<TrialLoad> = {}): TrialLoad => ({ slots, cap: 6, order, hotCelsius: 95, floorBytes: 30e9, hwmon, pressureBoundSeconds: 600, ...bounds });
  const volume = async (name: string, free?: number) => { const path = join(base, name); await mkdir(path, { recursive: true }); if (free !== undefined) await writeFile(join(path, '.avail'), `${free}\n`); return path; };
  const sensor = async (name: string, millidegrees: number) => { await mkdir(join(hwmon, name), { recursive: true }); await writeFile(join(hwmon, name, 'name'), name); await writeFile(join(hwmon, name, 'temp1_input'), `${millidegrees}\n`); };
  const words = (mounts: string[], spec: TrialLoad) => trialContainerLaunch({ image: 'mainworks-trial:local', mounts: mounts.map(path => [path, path, false]), network: 'none', load: spec });
  const launchWith = (mounts: [string, string, boolean][], spec: TrialLoad) => {
    const [program, ...rest] = trialContainerLaunch({ image: 'mainworks-trial:local', mounts, network: 'none', load: spec });
    const child = spawn(program!, [...rest, 'sleep', '600'], { cwd: base, env, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = ''; child.stderr!.on('data', chunk => { said += chunk; }); children.push(child);
    return { child, said: () => said, ended: new Promise<number | null>(resolve => child.once('close', resolve)) };
  };
  const launch = (mountsOrLoad?: string[] | { cap?: number; order?: number; pollSeconds?: number }, spec?: TrialLoad) => Array.isArray(mountsOrLoad)
    ? launchWith(mountsOrLoad.map(path => [path, path, false]), spec!)
    : launchWith([[base, '/scratch', false]], { slots, cap: mountsOrLoad?.cap ?? 2, order: mountsOrLoad?.order ?? trialStartOrder.merge, hotCelsius: 95, floorBytes: 30e9, hwmon, pressureBoundSeconds: 600, pollSeconds: mountsOrLoad?.pollSeconds ?? 0.05 });
  const docker = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n');
  const started = async () => (await docker()).filter(line => line.includes(' start ')).length;
  const end = async (child: ChildProcess) => { const gone = new Promise(resolve => child.once('close', resolve)); child.kill('SIGTERM'); await gone; };
  const close = async () => { for (const child of children) if (child.exitCode === null && child.signalCode === null) await end(child); };
  return { base, env, slots, avail, load, volume, sensor, words, launch, docker, started, end, close };
}

/** A fixture repository whose test runner reports durations from durations.json (or 1 ms when absent) and sleeps per-file from optional delays.json. */
export async function timingsFixtureRepo(label: string, testFiles: readonly string[], options: { selectScript?: string } = {}) {
  const base = await temporaryDirectory(`${label}-base`);
  const { root, head: mergeSha, git: gitIn } = await gitRepo({ label: `${label}-repo`, files: {
    '.gitignore': 'node_modules\n.graphyard\n',
    'package.json': JSON.stringify({ name: `${label}-fixture`, scripts: { build: 'node -e ""' } }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'graphyard.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{
      check: 'test', command: 'node scripts/run-tests.mjs', source: 'script', reason: 'fixture',
      selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' },
    }] } } }),
    'scripts/select.mjs': options.selectScript ?? 'console.log("tests/alpha.test.ts");\n',
    'scripts/run-tests.mjs': `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const files = readFileSync(process.argv[process.argv.indexOf('--files-from') + 1], 'utf8').split('\\n').filter(Boolean);
const durations = existsSync('durations.json') ? JSON.parse(readFileSync('durations.json', 'utf8')) : {};
const delays = existsSync('delays.json') ? JSON.parse(readFileSync('delays.json', 'utf8')) : {};
const waitMs = Math.max(0, ...files.map(file => delays[file] ?? 0));
if (waitMs > 0) await delay(waitMs);
const results = files.map(file => ({ file, durationMs: durations[file] ?? 50, passed: true }));
for (const r of results) console.log('ok - ' + r.file);
writeFileSync(process.argv[process.argv.indexOf('--durations') + 1], results.map(r => JSON.stringify(r)).join('\\n') + '\\n');
`,
    ...Object.fromEntries(testFiles.map(file => [file, '// fixture\n'])),
  } });
  mkdirSync(join(root, '.graphyard'));
  const commit = (durations: Record<string, number>, delays?: Record<string, number>) => {
    writeFileSync(join(root, 'durations.json'), JSON.stringify(durations));
    if (delays) writeFileSync(join(root, 'delays.json'), JSON.stringify(delays));
    gitIn('add', '-A'); gitIn('commit', '-qm', 'timings');
    return gitIn('rev-parse', 'HEAD');
  };
  return { root, base, mergeSha, commit };
}

/** Direct child runner for local fixture trials: strips wrapper and stubs `npm ci`. */
export const directTrialRunner = (): ChildRun => async (command, args, { wrapper: _wrapper, ...options } = {}) => {
  if (command === 'npm' && args[0] === 'ci') { mkdirSync(join(options.cwd!, 'node_modules'), { recursive: true }); return 'added 0 packages'; }
  return defaultChildRun(command, args, options);
};

/** Lead status report for a fixture repository with an empty daemon state and no agents. */
export async function trialStatusOf(root: string, label = 'trial-timings-creds') {
  const credentials = await temporaryDirectory(label);
  const config = cycleConfig({ url: 'http://127.0.0.1:9', credentialFile: join(credentials, 'coordinator.token'), repository: 'owner/timings', hostId: 'timings-host', masterAgentName: 'graphyard-master-timings' });
  await writeFile(daemonStatePath(config), JSON.stringify(emptyDaemonState(config)));
  const run = async (command: string, args: string[]) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`;
  return masterStatusReport(root, config, async path => { if (path === 'work-snapshot') return { work: [], now: new Date().toISOString() }; throw Object.assign(new Error('absent'), { status: 404 }); }, run);
}

/** A fixture repository with a base commit and a candidate branch (`graphyard/gy-1-1`) committing `headFiles`. */
export async function trialFixtureRepo(label: string, headFiles: Record<string, string>, options: { root?: string; baseFiles?: Record<string, string>; branch?: string; message?: string } = {}) {
  const defaultFiles: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'site', private: true, scripts: { build: 'node build.mjs', test: 'node -e 0' } }),
    'build.mjs': 'console.log("built");\n',
    'e2e/cases/fixture.json': JSON.stringify({ id: 'fixture', title: 'Fixture', target: 'any', required: false, steps: [{ kind: 'command', name: 'builds', run: 'node --eval 0' }] }),
  };
  const { root, head: base } = await gitRepo({ ...(options.root ? { root: options.root } : { label }), files: options.baseFiles ?? defaultFiles });
  git(root, 'checkout', '-q', '-b', options.branch ?? 'graphyard/gy-1-1');
  for (const [path, content] of Object.entries(headFiles)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); }
  git(root, 'add', '-A'); git(root, 'commit', '-qm', options.message ?? 'head');
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', '--detach', base);
  return { root, base, head };
}

/** MergePorts for a trial-host-fault test: merges in `root`, records events to the test store API, and never pushes. */
export function trialFaultPorts(options: { root: string; base: string; files: string[]; url: string; token: string; trial: MergePorts['trial']; trials?: Parameters<MergePorts['record']>[1][] }): MergePorts {
  return mergePortsFixture({
    fetch: async () => options.base,
    merge: async headSha => { const merged = await trialMerge(async args => git(options.root, ...args), { head: headSha, baseTip: options.base }); assert.ok('mergeSha' in merged); return { mergeSha: merged.mergeSha, files: options.files }; },
    trial: options.trial, push: async () => { throw new Error('a trial-host fault never pushes'); },
    record: async (item, event) => { if (event.kind === 'trial') options.trials?.push(event); await apiOk(options.url, options.token, `work/${item.id}/merge-record`, { body: event }); },
  });
}
