// GY-3152: the pipeline scenario harness. A real temporary Postgres control plane behind its HTTP
// server, a scratch bare Git remote and the coordinator checkout cloned from it, and the loop's own
// cycle (runCycle: the merge writer step, then the batch gate step) over the production merge-writer
// reads — real trials, real pushes, every ledger step recorded through the plane's merge-record
// route. Agent work is scripted commits submitted as items; no AI runtime is launched.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listen } from './http-server.js';
import { apiOk } from './api.js';
import { deployPorts } from './deploy-ports.js';
import { until } from './until.js';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord, type GateRecord } from '../../src/batch-gate.js';
import { fileFlakeBurst, fileFlakyCheck } from '../../src/daemon/control-plane.js';
import { defaultChildRun, type ChildRun } from '../../src/child-runner.js';
import { runCycle } from '../../src/daemon/cycle.js';
import { mergeWriterReads, type MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import type { DaemonEffects } from '../../src/daemon/effects.js';
import { emptyDaemonState, type DaemonState } from '../../src/daemon/state.js';
import { deployOnce, deployRecordPath, type DeployWatchPorts } from '../../src/deploy-watch.js';
import { Engine } from '../../src/engine.js';
import { mergeCandidateHoldCause, mergeOpeningHold, openFlakyItem, runMergeTrial } from '../../src/merge-writer/executor.js';
import { runTrialE2eGroup } from '../../src/merge-writer/e2e-trial.js';
import { gitRunnerFor } from '../../src/merge-writer/local-observation.js';
import { masterConfigSchema, type MasterConfig } from '../../src/master/profiles.js';
import type { Principal, Work } from '../../src/model.js';
import { server } from '../../src/server.js';
import { Store } from '../../src/store.js';
import { withDatabase } from './postgres.js';
import { temporaryDirectory } from './temp-dirs.js';
import { git, gitRepo } from './git-repo.js';
import { freePort } from '../../src/cli/test-isolation.js';

export const repository = 'owner/pipeline';
const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'worker', role: 'worker' };
const coordinatorToken = `pipeline-coordinator-${'x'.repeat(32)}`, adminToken = `pipeline-admin-${'y'.repeat(32)}`;
const identity = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' };
export { git };
const githubDouble = new Proxy({}, { get: (_, name) => { throw new Error(`the loop called GitHub (${String(name)})`); } });

/** A command E2E case: `run` exits 0 to pass. */
export const commandCase = (id: string, run: string) => JSON.stringify({ id, title: id, target: 'any', required: false, steps: [{ kind: 'command', name: id, run }] });

/**
 * The scratch repository: a static application the trial serves on its own port (so concurrent
 * trials never contend for one), a TAP proof file, the bound `fixture` case and the `smoke` case
 * (gate.core), which fails once a commit holds the file `broken`; `extra` adds files.
 */
function fixtureFiles(extra: Record<string, string>, port: number): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: 'pipeline-fixture', scripts: { build: 'true', test: 'node --test-reporter=tap proof.cjs' } }),
    'proof.cjs': `const { test } = require('node:test');\ntest('unit:declared', () => {});\n`,
    'graphyard.json': JSON.stringify({ e2e: { pendingOutcomes: 'non-blocking', serve: { command: `node -e "require('http').createServer((q,r)=>r.end(require('fs').readFileSync('site/index.html'))).listen(${port},'127.0.0.1')"`, url: `http://127.0.0.1:${port}/`, readySeconds: 30 } }, featureMap: [{ name: 'Home', url: '/', traps: [] }], gate: { core: ['smoke'] }, delivery: { mode: 'local', cases: Object.fromEntries(['fixture', 'smoke', ...Object.keys(extra).filter(file => file.startsWith('e2e/cases/')).map(file => file.slice('e2e/cases/'.length, -5))].map(id => [id, 'site'])), applications: [{ id: 'site', kind: 'static', directory: 'site', build: null }] } }),
    'site/index.html': '<!doctype html><title>fixture</title>\n',
    'e2e/cases/fixture.json': commandCase('fixture', 'true'),
    'e2e/cases/smoke.json': commandCase('smoke', 'test ! -e broken'),
    ...extra,
  };
}

export interface World {
  root: string; origin: string; checkout: string; trials: string; url: string; database: string; config: MasterConfig;
  store: Store; engine: Engine; base: string;
  /** Every trial the loops in this process ran, by item key (`batch-gate` for the gate's). */
  trialLog: { key: string; mergeSha: string; startedAt: number; endedAt?: number }[];
  /** Every item the loops in this process filed, with main-gate.json as it stood on disk at that moment. */
  filings: { key: string; gate: GateRecord | null }[];
  /** Commits a branch from main's tip writing `files` (null deletes) and submits it as a reviewed item (`unreviewed`: a sensitive delta whose review gate holds). */
  submit(title: string, files: Record<string, string | null>, options?: { unreviewed?: boolean; proofs?: string[] }): Promise<Work>;
  /** Every item's current document. */
  work(): Promise<Work[]>;
  /** main's tip on the remote. */
  main(): string;
  close(): Promise<void>;
}

async function writeFiles(root: string, files: Record<string, string | null>) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) { git(root, 'rm', '-q', path); continue; }
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** The plane, the remote and the checkout, with `extra` fixture files in the base commit. `repo` overrides the managed repository (GY-3199: a world that gates Mainworks itself). */
export async function pipelineWorld(label: string, extra: Record<string, string> = {}, repo: string = repository): Promise<World> {
  const root = await temporaryDirectory(label);
  const checkout = join(root, 'checkout'), trials = join(root, 'trials');
  const [store, { origin }] = await Promise.all([
    withDatabase(label, { migrated: true }).then(async s => { await s.init(); return s; }),
    freePort().then(port => gitRepo({ root: checkout, label, origin: true, files: { '.gitignore': '.graphyard/\n', ...fixtureFiles(extra, port) } })),
  ]);
  const database = store.pool.options.connectionString!;
  const engine = new Engine(store, 120, repo);
  const { url, close: closeHttp } = await listen(server(engine, [{ id: 'coordinator', role: 'coordinator', token: coordinatorToken }, { ...operator, token: adminToken }]));
  const base = git(origin, 'rev-parse', 'main');
  git(checkout, 'checkout', '-q', '--detach');
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const config = masterConfigSchema.parse({ version: 1, repository: repo, baseBranch: 'main', url, credentialFile: '/unused', cliPath: '/unused', githubAppId: 1, hostId: 'fixture',
    masterAgentName: 'fixture', workers: [], run: { mergeWriter: { deployKeyFile: join(root, 'unused-key'), parallel: 2 } } });
  let branches = 0;
  const work = async () => (await Promise.all((await store.list()).map(async item => (await store.workDocument(item.id))!)));
  return {
    root, origin, checkout, trials, url, database, config, store, engine, base, trialLog: [], filings: [],
    work,
    main: () => git(origin, 'rev-parse', 'main'),
    submit: async (title, files, options: { unreviewed?: boolean; proofs?: string[] } = {}) => {
      const branch = `graphyard/pipeline-${++branches}-1`;
      git(checkout, 'fetch', '-q', 'origin', 'main');
      git(checkout, 'checkout', '-qb', branch, 'origin/main');
      await writeFiles(checkout, files);
      git(checkout, 'add', '-A'); git(checkout, 'commit', '-qm', title);
      const head = git(checkout, 'rev-parse', 'HEAD');
      git(checkout, 'checkout', '-q', '--detach');
      let item = await engine.execute(operator, 'create', null, { type: 'chore', title, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture', ...(options.proofs ?? [])] }, { id: 'AC-2', text: 'Observe after deployment', proofs: ['manual:post-deploy/observed'] }] }, randomUUID());
      item = await engine.execute(operator, 'ready', item.id, {}, randomUUID());
      item = await engine.execute(worker, 'claim', item.id, {}, randomUUID());
      await engine.execute(worker, 'workspace', item.id, { epoch: item.epoch, host: 'fixture', path: join(root, branch), branch }, randomUUID());
      item = await engine.execute(worker, 'submit', item.id, { epoch: item.epoch, head }, randomUUID());
      // GY-3164: an unreviewed submission (a sensitive delta, whose review gate holds until an exact
      // approval) still owes its build-passed head a trial; test, acceptance and merge wait on that trial.
      const review = item.gates.find(gate => gate.name === 'review')!;
      if (options.unreviewed ? review.passed || !item.gates.filter(gate => !['review', 'test', 'acceptance', 'merge'].includes(gate.name)).every(gate => gate.passed)
        : !item.gates.every(gate => ['test', 'acceptance', 'merge'].includes(gate.name) || gate.passed))
        throw new Error(`${item.key} is not ready to merge: ${JSON.stringify(item.gates)}`);
      return item;
    },
    close: async () => { await closeHttp(); await store.close(); },
  };
}

/**
 * The nested trial's children run directly, never under its private-root wrapper: the trial that
 * runs this test already confines them, and a nested bubblewrap is not available everywhere this
 * test runs (a worker sandbox, the trial container). The trusted harness the confined runner names
 * resolves to this checkout.
 */
const harnessLoader = '/mainworks-harness/node_modules/tsx/dist/loader.mjs';
const e2eCallPrefix = 'const cases = await runTrialE2eGroup(';
const e2eDataSuffix = ', proofs: [], holds: async () => true, log: console.log }, ';
const trialVerdictPrefix = 'mainworks-verdict:';

async function runHarnessInProcess(source: string, nonce: string): Promise<string | null> {
  const lines = source.split('\n');
  const callLine = lines.find(line => line.startsWith(e2eCallPrefix) && line.endsWith(','));
  const dataLine = lines.find(line => line.startsWith('  { ...') && line.includes(e2eDataSuffix) && line.endsWith(');'));
  if (!callLine || !dataLine) return null;
  const [target, proofs] = JSON.parse(`[${callLine.slice(e2eCallPrefix.length, -1)}]`);
  const split = dataLine.indexOf(e2eDataSuffix);
  const data = JSON.parse(dataLine.slice('  { ...'.length, split));
  const originRaw = dataLine.slice(split + e2eDataSuffix.length, -2);
  const origin = originRaw === 'undefined' ? undefined : JSON.parse(originRaw);
  const logs: string[] = [];
  const cases = await runTrialE2eGroup(target, proofs, { ...data, proofs: [], holds: async () => true, log: line => { logs.push(line); } }, origin);
  return `${logs.join('\n')}\n${trialVerdictPrefix}${nonce} ${JSON.stringify(cases)}\n`;
}

const fixtureRun: ChildRun = async (command, args, options) => {
  if (args.includes(harnessLoader)) {
    const script = args.at(-1)!;
    const source = await readFile(script, 'utf8');
    const nonce = typeof options?.input === 'string' ? options.input.trim() : '';
    if (nonce) {
      const output = await runHarnessInProcess(source, nonce);
      if (output !== null) return output;
    }
    const harness = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
    await writeFile(script, source.replaceAll('/mainworks-harness', harness));
    args = args.map(arg => arg === harnessLoader ? fileURLToPath(new URL(import.meta.resolve('tsx'))) : arg);
  }
  if (command === 'npm' && options?.cwd && ((args.length === 1 && args[0] === 'test') || (args.length === 2 && args[0] === 'run'))) {
    const name = args[0] === 'test' ? 'test' : args[1]!;
    try {
      const pkg = JSON.parse(await readFile(join(options.cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
      const script = pkg.scripts?.[name];
      if (script) return defaultChildRun('/bin/sh', ['-c', script], { ...options, wrapper: [] });
    } catch { /* fall back to npm */ }
  }
  if (command === 'git') return defaultChildRun(command, args, { ...options, env: { ...process.env, ...identity, ...options?.env } });
  return defaultChildRun(command, args, { ...options, wrapper: [] });
};

type Where = Pick<World, 'checkout' | 'trials' | 'url' | 'config'> & { snapshot(): Promise<Work[]>; trialLog?: World['trialLog']; filings?: World['filings'] };

const post = (url: string, token: string, path: string, body: unknown, key: string) => apiOk(url, token, path, { method: 'POST', body, key });

/** The production merge-writer reads (effects-production.ts) over this world: trials in the checkout, records and filings through the plane. */
export function loopReads(where: Where, options: { gate: boolean; attribute?: boolean }): MergeWriterReads {
  const reads = mergeWriterReads(where.config, where.checkout, fixtureRun, {
    base: where.trials,
    // GY-3164: the build gate alone opens a flight (the trial runs beside review); both gates land it.
    hold: async work => mergeCandidateHoldCause((await where.snapshot()).find(item => item.id === work.id), work),
    holdOpening: async work => mergeOpeningHold((await where.snapshot()).find(item => item.id === work.id), work),
    // The trial reports a verdict at once: a failure is not re-run or attributed on the base, unless `attribute` asks for production's rerun (GY-3735).
    trial: input => runMergeTrial({ ...input, retries: 0, attribute: options.attribute ?? false, secretScan: false, remote: { hosts: [] } }),
    record: (work, event) => post(where.url, coordinatorToken, `work/${work.id}/merge-record`, event, randomUUID()),
  });
  const trial: MergeWriterReads['trial'] = async (mergeSha, ...rest) => {
    const entry = { key: rest[1].key, mergeSha, startedAt: Date.now() } as World['trialLog'][number];
    where.trialLog?.push(entry);
    try { return await reads.trial(mergeSha, ...rest); } finally { entry.endedAt = Date.now(); }
  };
  const note: MergeWriterReads['note'] = (item, text, key) => post(where.url, coordinatorToken, `work/${item.id}/request`, { type: 'note', reason: text }, key);
  const createWork: MergeWriterReads['createWork'] = (input, key) => {
    where.filings?.push({ key, gate: readGateRecord(gateRecordPath(where.checkout)) });
    return post(where.url, adminToken, 'work', input, key);
  };
  return { ...reads, trial, cores: 8,
    flaky: async check => openFlakyItem(await where.snapshot(), check),
    note, createWork,
    fileFlaky: async (check, text) => fileFlakyCheck({ ...reads, createWork, note }, where.config.repository, await where.snapshot(), check, text),
    fileFlakeBurst: async (trial, checks, machines) => fileFlakeBurst({ ...reads, createWork, note }, where.config.repository, await where.snapshot(), { trial, checks, machines }),
    // The gate record this loop keeps is its own managed repository's (GY-3199: a world may gate Mainworks itself).
    ...(options.gate ? { gate: { root: where.checkout, repository: where.config.repository } } : {}) };
}

/** One loop process: its own daemon state and effects over the world; `cycle()` runs one coordination cycle. */
export function pipelineLoop(where: Where, options: { gate: boolean; attribute?: boolean; wrapMergeWriter?: (reads: MergeWriterReads) => MergeWriterReads }) {
  const state: DaemonState = emptyDaemonState(where.config);
  const lines: string[] = [], reworks: string[] = [];
  let gate = options.gate, lastSnapshot: Work[] = [];
  const effects = () => {
    const mergeWriter = loopReads(where, { gate, attribute: options.attribute });
    return { agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}),
      snapshot: async () => ({ work: lastSnapshot = await where.snapshot(), now: new Date().toISOString() }), closeSession: () => {}, dispatch: async () => {},
      decisions: async () => ({ decisions: [] }), persist: async () => {}, github: githubDouble, merge: githubDouble,
      mergeWriter: options.wrapMergeWriter ? options.wrapMergeWriter(mergeWriter) : mergeWriter, rework: async (item: Work) => { reworks.push(item.key); } } as unknown as DaemonEffects;
  };
  return {
    state, lines, reworks,
    get lastSnapshot() { return lastSnapshot; },
    gating: (on: boolean) => { gate = on; },
    cycle: () => runCycle(where.config, state, effects(), Date.now, undefined, line => { lines.push(line); }),
  };
}

/** Runs `loop`'s cycles until `done` answers true, or fails naming `what` and the loop's journal. */
export async function cycleUntil(loop: Omit<ReturnType<typeof pipelineLoop>, 'reworks'>, what: string, done: () => boolean | Promise<boolean>, deadlineMs = 90_000) {
  await until(async () => {
    await loop.cycle();
    if (await done()) return true;
    // A head the merge writer refused never lands: fail now, naming why. GY-3164: the settle that
    // keeps a passing trial for its head's review (`trial passed ahead of review`) is a head waiting
    // for approval, not a failed landing — its head lands once the same head is approved.
    const refused = loop.lastSnapshot.find(item => item.mergeLedger?.state === 'refused' && item.mergeLedger.refusal?.cause !== 'ahead-of-review');
    if (refused) throw new Error(`${what}: ${refused.key} was refused: ${refused.mergeLedger!.refusal?.reason}`);
    return false;
  }, what, deadlineMs, 20);
}

/**
 * The deploy watch's ports over the checkout: fetch and ancestry are real git, and the base commit
 * served before the watch kept a record; the provider's
 * build, restart, health, publish and pin steps succeed and record the commit, as the compose
 * provider would once the image runs.
 */
export function watchPorts(world: Pick<World, 'checkout' | 'base'>, built: string[]): DeployWatchPorts {
  return deployPorts(() => { git(world.checkout, 'fetch', '-q', 'origin', 'main'); return git(world.checkout, 'rev-parse', 'refs/remotes/origin/main'); }, world.base, {
    contains: async (ancestor, commit) => { try { git(world.checkout, 'merge-base', '--is-ancestor', ancestor, commit); return true; } catch { return false; } },
    build: async commit => { built.push(commit); },
    schema: async () => null, database: async () => null,
  });
}

/** One deploy-watch pass over the checkout: what it did and the commit its record serves. */
export const deployPass = (world: Pick<World, 'checkout' | 'base'>, built: string[] = []) => deployOnce(deployRecordPath(world.checkout), watchPorts(world, built), () => {}, repository);

/** The rollout the loop's first gate step makes, with the daily diagnostics already run: the base commit serves and is the first verified one. */
export const rollout = (world: Pick<World, 'checkout' | 'base'>) =>
  writeGateRecord(gateRecordPath(world.checkout), { ...bootstrapGate(repository, world.base), diagnosticsAt: new Date().toISOString() });

/** A loop in this process over `world`. */
export const worldLoop = (world: World, options: { gate: boolean; attribute?: boolean; wrapMergeWriter?: (reads: MergeWriterReads) => MergeWriterReads }) => pipelineLoop({ ...world, snapshot: world.work }, options);

/** The snapshot a loop in another process reads: the same plane's database. */
export function storeSnapshot(database: string) {
  const store = new Store(database);
  return { snapshot: async () => (await Promise.all((await store.list()).map(async item => (await store.workDocument(item.id))!))), close: () => store.close() };
}

export { adminToken, coordinatorToken };
