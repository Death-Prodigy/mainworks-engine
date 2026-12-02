import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDatabase } from './postgres.js';
import { listen } from './http-server.js';
import { api as apiCall, apiOk } from './api.js';
import type { CliContext } from '../../src/cli/context.js';
import { createWorktree } from '../../src/cli/workspace-worktree.js';
import { temporaryDirectory } from './temp-dirs.js';
import { gitRepo } from './git-repo.js';
import { workFixture } from './work-fixture.js';
import { AgentRegistry } from '../../src/agent-registry.js';
import { Engine } from '../../src/engine.js';
import { loadMasterConfig, saveWorkerProfile, setupMaster } from '../../src/master/config.js';
import { dispatchWork, prepareWorkerLaunch, releaseWorkerLaunch, workerCommand, workerRunHandle } from '../../src/master/dispatch.js';
import { runtimeKinds, type RuntimeKind } from '../../src/master/runtimes.js';
import { gitRunnerFor } from '../../src/merge-writer/local-observation.js';
import { bridgeTerminals } from '../../src/master/terminal-bridge.js';
import { spawnHeadless, workerRunsDirectory, type HeadlessWorker } from '../../src/headless-session.js';
import { liveRun } from '../../src/runner/registry.js';
import { shellQuote } from '../../src/shell-quote.js';
import type { Principal, Work } from '../../src/model.js';
import { server } from '../../src/server.js';
import { Store } from '../../src/store.js';

// GY-3259: workers run through the headless runner. The real control plane, agent registry, CLI
// claim/worktree/watch and dispatch; the only substitute is each runtime's model executable, which
// commits in its worktree and submits its head under its own lease. Herdr is never called.
//
// The kind matrix spans two files (the built-in contracts here, the registry-contract kinds in
// tests/headless-workers-registry-kinds.test.ts): a merge trial bounds one file at five minutes
// (tests/helpers/bounded-tests.mjs), and the whole matrix at the trial host's own pace overruns
// that bound while either half stays well inside it.
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const worker: Principal = { id: 'worker-a', role: 'worker' };
const reader: Principal = { id: 'reader', role: 'reader' } as Principal;
const token = (principal: Principal) => `${principal.id}-token-${'x'.repeat(32)}`;
const now = () => new Date().toISOString();
const launcher = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));

/** Everything one matrix file's tests share: its control plane, fixture directories and helpers. */
export interface HeadlessWorkers {
  /** The coordinator root the dispatch launches from; `workerRunsDirectory(root)` holds each run's record. */
  root: string;
  /** The launch profile's agent name, distinct per fixture so fixtures can run at once in one process. */
  agentName: string;
  url: string;
  hostId: string;
  herdrCalls: string;
  homes: Map<string, string>;
  registry: AgentRegistry;
  api: (principal: Principal, method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; body: any }>;
  stored: (id: string) => Promise<Work>;
  readyItem: (key: string) => Promise<Work>;
  /** One registry account per entry, each with a stub model executable for its runtime kind. */
  configure: (entries: { name: string; kind: string; failure?: string; result?: string; printed?: string; exit?: number; smokePass?: boolean; wait?: boolean; afterWait?: string }[]) => Promise<void>;
  /** One host dispatch invocation: the real launcher, its origin fetch answered from the local base; `startupMs` is how long its start is watched. */
  dispatch: (work: Work, startupMs?: HeadlessWorker['startupMs'], overrides?: { agentName?: string; accounts?: string[]; watchLeaseSeconds?: number }) => Promise<Awaited<ReturnType<typeof dispatchWork>>>;
  submitted: (id: string, epoch: number, liveAgentName?: string) => Promise<Work>;
  started: (name: string) => Promise<{ args: string[]; cwd: string; tty: boolean }>;
  runLog: (work: Work, run: string) => Promise<{ status: number; body: any }>;
  stop: () => Promise<void>;
}

let sharedHerdrCalls: string | undefined;
let worktreeLock: Promise<unknown> = Promise.resolve();

/** Serialize in-process calls that rely on process.cwd() across concurrent tests. */
export function withCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const run = async () => {
    const previous = process.cwd();
    process.chdir(dir);
    try { return await fn(); }
    finally { process.chdir(previous); }
  };
  const next = worktreeLock.then(run, run);
  worktreeLock = next.catch(() => {});
  return next;
}

/** The running fixture behind `started`/`submitted`: one per matrix file, from its `before` hook. */
export type HeadlessWorkersHandle = () => HeadlessWorkers;

/**
 * Builds one file's fixture: its database, served control plane, coordinator root and bridge.
 * `bridge` connects the loop's host bridge that serves run logs; the server holds one per process, so only
 * one fixture that reads run logs may run at a time (GY-3715).
 */
export async function headlessWorkers(label: string, leaseSeconds = 120, agentName = 'eng-a', bridge = true): Promise<HeadlessWorkers> {
  // GY-3627: inheriting NODE_COMPILE_CACHE lets bin/graphyard.mjs load dist/cli.mjs in-process instead of spawning a second Node per CLI call.
  process.env.NODE_COMPILE_CACHE ??= join(tmpdir(), 'node-compile-cache');
  const storePromise = withDatabase(label, { migrated: true }).then(async created => { await created.init(); return created; });
  let store!: Store;
  let engine!: Engine;
  let close: (() => Promise<void>) | undefined;
  const bridged = new AbortController();
  let root!: string, bin!: string, scratch!: string, url!: string, herdrCalls!: string, hostId!: string, credentialFile!: string;
  try {
    await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
    scratch = await temporaryDirectory(label, join(process.cwd(), '.graphyard'));
    const [coordDir, binDir, credentials, checkouts] = await Promise.all([
      temporaryDirectory('coordinator', scratch),
      temporaryDirectory('bin', scratch),
      temporaryDirectory('credentials', scratch),
      temporaryDirectory('checkouts', scratch),
    ]);
    root = coordDir; bin = binDir;
    herdrCalls = sharedHerdrCalls ??= join(scratch, 'herdr-calls');
    credentialFile = join(credentials, 'worker-a.token');
    const [{ git, head }, initializedStore] = await Promise.all([
      gitRepo({ root, files: { 'README.md': 'Fixture.\n' } }),
      storePromise,
      writeFile(join(bin, 'herdr'), `#!/bin/sh\necho "$@" >> ${herdrCalls}\nexit 1\n`, { mode: 0o755 }),
      writeFile(credentialFile, token(worker), { mode: 0o600 }),
    ]);
    store = initializedStore;
    git('remote', 'add', 'origin', 'https://github.com/owner/project.git'); git('update-ref', 'refs/remotes/origin/main', head);
    process.env.PATH = `${bin}:${process.env.PATH}`;
    engine = new Engine(store, leaseSeconds, 'owner/project'); engine.gitRunner = gitRunnerFor(root);
    ({ url, close } = await listen(server(engine, [coordinator, worker, reader, { id: 'fixture-admin', role: 'admin' } as Principal].map(principal => ({ ...principal, token: token(principal) })))));
    await setupMaster(root, { url, token: token(coordinator), cliPath: launcher, credentialDirectory: credentials, run: { worktreeRoot: checkouts } });
    hostId = (await loadMasterConfig(root)).hostId;
    await saveWorkerProfile(root, { name: 'launch', principal: worker.id, agentName, mode: 'launch', kind: 'claude', credentialFile }, async () => ({ actor: worker }));
    // The loop's host bridge, which serves run logs to the item page.
    if (bridge) await new Promise<void>(resolve => bridgeTerminals(url, token(coordinator), bridged.signal, resolve, undefined, root));
  } catch (error) {
    bridged.abort();
    await close?.();
    await (store ?? await storePromise.catch(() => undefined))?.close();
    throw error;
  }
  const registry = new AgentRegistry(store);
  const homes = new Map<string, string>();

  const api = (principal: Principal, method: 'GET' | 'POST', path: string, body?: unknown) => apiCall(url, token(principal), path, { method, body });
  const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
  async function readyItem(key: string): Promise<Work> {
    const work = workFixture({ id: randomUUID(), key, title: `Item ${key}`, description: 'Write change.txt.', type: 'bug', priority: 1, criteria: [{ id: 'AC-1', text: 'change.txt exists', proofs: ['unit:works'] }] });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
    return work;
  }
  async function configure(entries: { name: string; kind: string; failure?: string; result?: string; printed?: string; exit?: number; smokePass?: boolean; wait?: boolean; afterWait?: string }[]) {
    const accounts = (await registry.document(coordinator)).accounts.filter(account => !entries.some(entry => entry.name === account.name)).map(({ quota, quotaDecision, smoke, unjudged, ...account }) => ({ ...account, enabled: false }));
    const configured = await Promise.all(entries.map(async entry => {
      const home = await temporaryDirectory(entry.name, scratch); homes.set(entry.name, home);
      const accountBin = join(home, 'bin');
      const executable = entry.kind === 'cursor' ? 'cursor-agent' : entry.kind;
      await Promise.all([
        mkdir(join(home, 'cursor'), { recursive: true }),
        mkdir(join(home, 'opencode'), { recursive: true }),
        mkdir(accountBin, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } })),
        writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key', anthropic: { type: 'api', key: 'fixture-key' } })),
        writeFile(join(home, 'cli-config.json'), JSON.stringify({ authInfo: { userId: entry.name } })),
        // GY-3329: a cursor account's usable sign-in is cursor/auth.json under its home.
        writeFile(join(home, 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'fixture-sign-in' })),
        writeFile(join(home, 'opencode/auth.json'), JSON.stringify({ anthropic: { type: 'api', key: 'fixture-key' } })),
        // The model executable: it records its argv, prints on both streams, leaves uncommitted work, and
        // then either stops on its failure or commits and submits its head as the leased worker.
        // Failure-only stubs use /bin/sh so limit-exit runs and live smoke probes avoid a Node startup each.
        writeFile(join(accountBin, executable), entry.failure && !entry.result && !entry.printed && !entry.wait && !entry.afterWait
          ? `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "Reply with the single word OK." ]; then
    ${entry.smokePass ? "printf 'OK\\n'; exit 0" : `printf '%s\\n' ${shellQuote(entry.failure)} >&2; exit 1`}
  fi
done
printf '1' >> "$RUNTIME_HOME/starts"
key=""; epoch=""
for a in "$@"; do
  case "$a" in
    *"complete GY-"*" --head"*)
      rest=\${a#*complete }
      key=\${rest%% *}
      rest=\${rest#* }
      epoch=\${rest%% *}
      ;;
  esac
done
printf 'stub %s working on %s epoch %s\\n' ${shellQuote(entry.kind)} "$key" "$epoch"
printf 'stub %s diagnostics token=leaked-secret-value\\n' ${shellQuote(entry.kind)} >&2
printf 'partial work of epoch %s\\n' "$epoch" > "notes-$epoch.txt"
printf '%s\\n' ${shellQuote(entry.failure)} >&2
exit 1
`
          : `#!${process.execPath}
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const home = process.env.RUNTIME_HOME, args = process.argv.slice(2);
if (args.includes('Reply with the single word OK.')) { const error = ${JSON.stringify(entry.smokePass ? '' : entry.failure ?? entry.result ?? entry.printed ?? '')}; if (error) { console.error(error); process.exit(1); } console.log('OK'); process.exit(0); }
fs.appendFileSync(home + '/starts', '1');
fs.writeFileSync(home + '/started.json', JSON.stringify({ args, cwd: process.cwd(), tty: !!process.stdout.isTTY }));
const [, key, epoch] = /complete (GY-\\d+) (\\d+) --head/.exec(args.join(' ')) ?? [];
console.log('stub ${entry.kind} working on ' + key + ' epoch ' + epoch);
console.error('stub ${entry.kind} diagnostics token=leaked-secret-value');
fs.writeFileSync('notes-' + epoch + '.txt', 'partial work of epoch ' + epoch + '\\n');
// \`result\`: the run ends at once with this reply in its JSON report, as \`claude -p --output-format json\` does: an error reply, or with \`exit: 0\` a successful one.
if (${JSON.stringify(entry.result ?? '')}) { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: ${(entry.exit ?? 1) !== 0}, duration_ms: 412, num_turns: 1, result: ${JSON.stringify(entry.result ?? '')}, session_id: 'fixture', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {} })); process.exit(${entry.exit ?? 1}); }
// \`printed\`: the run prints this line and exits at once (with \`exit\`, 1 by default), as OpenCode does on Z.AI's quota error.
if (${JSON.stringify(entry.printed ?? '')}) { console.log(${JSON.stringify(entry.printed ?? '')}); process.exit(${entry.exit ?? 1}); }
if (${JSON.stringify(entry.failure ?? '')}) { console.error(${JSON.stringify(entry.failure ?? '')}); process.exit(1); }
(async () => {
  while (${!!entry.wait} && !fs.existsSync(home + '/release')) await new Promise(resolve => setTimeout(resolve, 10));
  ${entry.afterWait ?? ''}
  fs.writeFileSync('change.txt', 'done by ${entry.kind}\\n');
  execFileSync('git', ['add', '-A']);
  execFileSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@example.invalid', 'commit', '-qm', 'work']);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const response = await fetch(process.env.GRAPHYARD_URL + '/api/work/' + key + '/submit', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.GRAPHYARD_TOKEN, 'Content-Type': 'application/json', 'Idempotency-Key': key + ':' + epoch }, body: JSON.stringify({ epoch: Number(epoch), head }) });
  console.log('submitted ' + head + ' ' + response.status);
})();
`, { mode: 0o755 }),
      ]);
      return {
        runtime: { name: entry.name, launch: { kind: entry.kind, args: ['--interactive-must-not-appear'], headlessArgs: ['one-task', '--prompt', '{request}'],
          environment: { PATH: `${accountBin}:${bin}:/usr/bin:/bin`, HOME: home }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model' } },
        account: { enabled: true, maxSessions: null, name: entry.name, runtime: entry.name, model: 'fixture', credential: { host: hostId, home } },
      };
    }));
    const runtimes = configured.map(item => item.runtime);
    accounts.push(...configured.map(item => item.account));
    await registry.mutate(coordinator, 'apply', { runtimes, accounts, models: [{ name: 'fixture', id: 'fixture-model' }],
      roles: [{ name: 'worker', accounts: entries.map(entry => entry.name), concurrency: Math.max(4, entries.length) }], reason: 'fixture runtime matrix' }, randomUUID());
    await registry.observe(coordinator, { host: hostId, observations: entries.map(entry => ({ account: entry.name, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } })) }, randomUUID());
  }
  async function dispatch(work: Work, startupMs: HeadlessWorker['startupMs'] = 5000, overrides?: { agentName?: string; accounts?: string[]; watchLeaseSeconds?: number }) {
    const config = await loadMasterConfig(root);
    const profile = { ...config.workers[0]!, ...(overrides?.agentName ? { agentName: overrides.agentName } : {}), ...(overrides?.accounts ? { accounts: overrides.accounts } : {}) };
    const exclude = overrides?.accounts ? [...homes.keys()].filter(name => !overrides.accounts!.includes(name)) : undefined;
    // Claim, unclaim and worktree talk to the real control plane with the worker's own token
    // and run the real createWorktree() implementation in-process, avoiding extra Node+CLI
    // startups per dispatch while keeping the real `watch` supervisor process end-to-end.
    const inProcessWorkerCommand: Parameters<typeof prepareWorkerLaunch>[3] = async (command, args, options) => {
      if (command === 'git' && args[0] === 'fetch') return '';
      if (command === process.execPath && args[0] === launcher && (args[1] === 'claim' || args[1] === 'unclaim')) {
        const workerToken = (await readFile(options!.env!.GRAPHYARD_TOKEN_FILE!, 'utf8')).trim();
        const target = await apiOk(url, workerToken, `work/${encodeURIComponent(args[2]!)}`) as { id: string };
        const endpoint = args[1] === 'claim' ? 'claim' : 'release';
        const body = args[1] === 'claim' ? {} : { epoch: Number(args[3]) };
        return JSON.stringify(await apiOk(url, workerToken, `work/${target.id}/${endpoint}`, { method: 'POST', body }));
      }
      if (command === process.execPath && args[0] === launcher && args[1] === 'worktree') {
        const workerToken = (await readFile(options!.env!.GRAPHYARD_TOKEN_FILE!, 'utf8')).trim();
        const workerHostId = options!.env!.GRAPHYARD_HOST_ID!;
        const workerApi: CliContext['api'] = (path, data) => apiOk(url, workerToken, path, { method: data === undefined ? 'GET' : 'POST', body: data });
        const target = await workerApi(`work/${encodeURIComponent(args[2]!)}`);
        let printed = '';
        const context: CliContext = {
          command: 'worktree', id: args[2], args: args.slice(3), rest: args.slice(2), base: url, connection: null,
          api: workerApi, print: value => { printed = JSON.stringify(value); },
          individualToken: async () => workerToken, individualHostId: () => workerHostId,
          activeCliPath: async () => launcher, repositoryRoot: () => options?.cwd ?? root,
        };
        await createWorktree(context, target);
        return printed;
      }
      return workerCommand(command, args, options);
    };
    // GY-3715: a short startup observation. Every fixture run that ends at once (a limit exit) has
    // ended well inside it, and a live successor no longer holds each dispatch for the full ten seconds.
    return dispatchWork(root, work, profile, { allWork: [work], observedAt: now(), headless: spawnHeadless, startupMs, exclude, remoteHost: async () => null, verificationMaps: async () => [],
      prepare: async (at, key, profileName, _run, claimBy, keep, cycle) => {
        const prepared = await prepareWorkerLaunch(at, key, profileName, inProcessWorkerCommand, claimBy, keep, cycle);
        if (overrides?.watchLeaseSeconds !== undefined) engine.leaseSeconds = overrides.watchLeaseSeconds;
        return prepared;
      },
      release: (at, key, epoch, profileName, blocker) => releaseWorkerLaunch(at, key, epoch, profileName, blocker, inProcessWorkerCommand),
      capacity: async event => { const result = await api(coordinator, 'POST', `work/${work.id}/capacity`, event); assert.equal(result.status, 200, JSON.stringify(result.body)); },
      // The loop records each run on the item as it starts (daemon/cycle.ts), as the coordinator.
      onRun: async run => { const result = await api(coordinator, 'POST', `work/${work.id}/session`, workerRunHandle(work, profile, hostId, run)); assert.equal(result.status, 200, JSON.stringify(result.body)); } });
  }
  async function submitted(id: string, epoch: number, liveAgentName = agentName) {
    for (let tries = 0; tries < 2000; tries++) {
      const item = await stored(id);
      if (item.submission?.epoch === epoch && !liveRun(liveAgentName)) return item;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail(`${id} epoch ${epoch} was never submitted by its worker: ${JSON.stringify((await stored(id)).lease)}`);
  }
  const started = async (name: string) => JSON.parse(await readFile(join(homes.get(name)!, 'started.json'), 'utf8'));
  const runLog = async (work: Work, run: string) => api(reader, 'GET', `work/${work.key}/runs/${run}/log`);
  return { root, agentName, url, hostId, herdrCalls, homes, registry, api, stored, readyItem, configure, dispatch, submitted, started, runLog,
    stop: async () => { bridged.abort(); await close?.(); await store.close(); } };
}

/** The kinds with a built-in startup contract (tests/headless-workers.test.ts); `devin` is the first registry-contract kind. */
export const contractKinds = runtimeKinds.slice(0, runtimeKinds.indexOf('devin'));
/** The kinds launched only through an agent-registry contract (tests/headless-workers-registry-kinds.test.ts). */
export const registryKinds = runtimeKinds.slice(runtimeKinds.indexOf('devin'));

/**
 * The per-kind matrix tests for `kinds`, as both matrix files declare them (GY-3715): `groups` fixtures,
 * each with its own agent name, run their share of the kinds in turn, and the groups run at once
 * inside the caller's concurrent suite.
 */
export function headlessWorkerKindGroups(label: string, kinds: readonly RuntimeKind[], groups = 2) {
  for (let group = 0; group < groups; group++) describe(`${label} ${group + 1}`, { concurrency: 1 }, () => {
    let workers: HeadlessWorkers;
    before(async () => { workers = await headlessWorkers(`${label}-${group + 1}`, 120, `eng-${group + 1}`, false); });
    after(async () => { await workers.stop(); });
    for (const kind of kinds.filter((_, index) => index % groups === group)) headlessWorkerKindTest(() => workers, kind);
  });
}

/** One per-kind matrix test, as both files declare it: the kind claims, commits and completes as one headless run. */
export function headlessWorkerKindTest(workers: HeadlessWorkersHandle, kind: RuntimeKind, options?: { agentName?: string; accounts?: string[] }) {
  test(`e2e:headless-workers — ${kind} claims, commits and completes as one headless run`, async () => {
    const f = workers();
    if (!options?.accounts) await f.configure([{ name: kind, kind }]);
    const work = await f.readyItem(`GY-${9600 + runtimeKinds.indexOf(kind)}`);
    const launched = await f.dispatch(work, undefined, options);
    assert.equal(launched.epoch, 1);
    assert.equal(launched.runtime, kind);
    assert.match(launched.run, /^[0-9a-f-]{36}$/);
    const item = await f.submitted(work.id, 1, options?.agentName);
    assert.equal(item.lease, null, 'complete ended the lease');
    assert.equal(item.workspaces[0]?.owner, worker.id, 'the worker claimed under its own identity');
    const argv = (await f.started(kind)).args as string[];
    assert.equal(argv[0], 'one-task');
    assert.ok(!argv.includes('--interactive-must-not-appear'));
    assert.equal(argv.filter(word => word.includes(`complete ${work.key} 1 --head`)).length, 1, 'the brief is the one request on the command line');
    assert.equal((await f.started(kind)).tty, false);
    assert.equal((await f.started(kind)).cwd, item.workspaces[0]!.path);
    // The durable run record names the work, epoch, principal, account and runtime, outside the worktree.
    const record = JSON.parse(await readFile(join(workerRunsDirectory(f.root), launched.run, 'session.json'), 'utf8'));
    assert.deepEqual([record.work, record.epoch, record.principal, record.account, record.kind], [work.key, 1, worker.id, kind, kind]);
    assert.ok(!join(workerRunsDirectory(f.root), launched.run).startsWith(item.workspaces[0]!.path));
    assert.equal(existsSync(f.herdrCalls), false, 'no Herdr call is made for workers');
  });
}
