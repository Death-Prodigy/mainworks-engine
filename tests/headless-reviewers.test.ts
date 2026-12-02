import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { Principal, Work } from '../src/model.js';
import { runtimeKinds } from '../src/master/runtimes.js';
import { registeredReview } from '../src/master/autonomy.js';
import { launchReview, readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { headlessStartupMs, spawnHeadless, type HeadlessExec, type HeadlessSession } from '../src/headless-session.js';
import { headlessInventory } from '../src/session-inventory.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import type { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';
import { apiOk } from './helpers/api.js';
import { until } from './helpers/until.js';
import { withEnv } from './helpers/env.js';

const execFileAsync = promisify(execFile);
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const reviewer = 'independent-reviewer';
const now = () => new Date().toISOString();
let store: Store, registry: AgentRegistry, masterConfig: Awaited<ReturnType<typeof loadMasterConfig>>;
let root: string, scratch: string, bin: string, base: string, head: string, url: string, hostId: string;
const homes = new Map<string, string>();
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));

const repoReady = (async () => {
  // Visible under confinement (which mounts its own temporary filesystem).
  await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
  const scratchDir = await temporaryDirectory('headless-reviewers', join(process.cwd(), '.graphyard'));
  const [rootDir, binDir, credentialDirectory, worktreeRoot] = await Promise.all([
    temporaryDirectory('coordinator', scratchDir),
    temporaryDirectory('bin', scratchDir),
    temporaryDirectory('credentials', scratchDir),
    temporaryDirectory('checkouts', scratchDir),
  ]);
  const { git, head: tip } = await gitRepo({ root: rootDir, files: { 'README.md': 'Named spec file.' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  git('update-ref', 'refs/remotes/origin/main', tip);
  await writeFile(join(rootDir, 'Dockerfile'), 'export const flag = "held";');
  git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'head');
  const headSha = git('rev-parse', 'HEAD'); git('checkout', '-q', tip);
  return { scratchDir, rootDir, binDir, credentialDirectory, worktreeRoot, baseSha: tip, headSha };
})();

useTestStore('headless-reviewers', { credentials: [{ ...coordinator, token: coordinatorToken }], storeOptions: { migrated: true } }, async ctx => {
  ({ store, url } = ctx); ctx.engine.gitRunner = null;
  const repo = await repoReady;
  scratch = repo.scratchDir; root = repo.rootDir; bin = repo.binDir; base = repo.baseSha; head = repo.headSha;
  await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: repo.credentialDirectory, herdrWorkspace: 'w', run: { worktreeRoot: repo.worktreeRoot } });
  registry = new AgentRegistry(store);
  await saveReviewerProfile(root, { name: 'reviewer', agentName: reviewer, kind: 'claude', agentArgs: [] });
  masterConfig = await loadMasterConfig(root);
  hostId = masterConfig.hostId;
});

const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
const insert = async (work: Work) => { await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]); return work; };
function reviewItem(key: string): Work {
  const candidate = { sha: head, baseSha: base, pr: 7, branch: 'graphyard/gy-7-1', author: 'graphyard-claude-1' };
  return workFixture({ id: randomUUID(), key, title: `Item ${key}`, priority: 1, criteria: [{ id: 'AC-1', text: 'The flag reads held', proofs: ['unit:works'] }],
    stage: 'review', revision: 3, createdAt: now(), updatedAt: now(), stageEnteredAt: now(), epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }], candidate, submission: { epoch: 1, pr: 7 }, gates: [], implementers: ['graphyard-claude-1'],
    observation: { source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['Dockerfile'], scopeFiles: [{ path: 'Dockerfile', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true } as never });
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

async function configure(entries: { name: string; kind: string; failure?: string; contract?: boolean; wait?: boolean }[]) {
  const accounts = (await registry.document(coordinator)).accounts.filter(account => !entries.some(entry => entry.name === account.name)).map(({ quota, quotaDecision, smoke, unjudged, ...account }) => ({ ...account, enabled: false }));
  const built = await Promise.all(entries.map(async entry => {
    const home = await temporaryDirectory(entry.name, scratch); homes.set(entry.name, home);
    const failure = entry.failure ?? '';
    const verdict = JSON.stringify({ verdict: 'APPROVE', body: `Reviewed head ${head} against base ${base}. AC-1 met.`, findings: [] });
    await Promise.all([
      writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } })),
      writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key', anthropic: { type: 'api', key: 'fixture-key' } })),
      writeFile(join(home, 'cli-config.json'), JSON.stringify({ authInfo: { userId: entry.name } })),
      // GY-3329: a cursor account's usable sign-in is cursor/auth.json under its home — what the
      // launch's account probe reads, so a cursor reviewer is eligible to be chosen.
      ...(entry.kind === 'cursor' ? [mkdir(join(home, 'cursor')).then(() => writeFile(join(home, 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'fixture-sign-in' })))] : []),
      ...(entry.kind === 'opencode' ? [mkdir(join(home, 'opencode')).then(() => writeFile(join(home, 'opencode/auth.json'), JSON.stringify({ anthropic: { type: 'api', key: 'fixture-key' } })))] : []),
      // The only substitute is the model executable. It records its actual argv, home and namespace.
      writeFile(join(bin, entry.kind === 'cursor' ? 'cursor-agent' : entry.kind), `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "Reply with the single word OK." ]; then
    ${failure ? `printf '%s\\n' ${shellQuote(failure)} >&2; exit 1` : `printf 'OK\\n'; exit 0`}
  fi
done
printf '1' >> "$RUNTIME_HOME/starts"
printf '%s\\0' "$@" > "$RUNTIME_HOME/started.args"
{
  printf '%s\\n' "$RUNTIME_HOME"
  readlink /proc/self/ns/mnt
  printf '%s\\n' "\${GRAPHYARD_TOKEN:-}"
  [ -e ${shellQuote(masterConfig.credentialFile)} ] && echo 1 || echo 0
  [ -t 1 ] && echo 1 || echo 0
} > "$RUNTIME_HOME/started.meta.tmp"
mv -f "$RUNTIME_HOME/started.meta.tmp" "$RUNTIME_HOME/started.meta"
${failure ? `printf '%s\\n' ${shellQuote(failure)} >&2; exit 1` : ''}
${entry.wait ? `while [ ! -e "$RUNTIME_HOME/release" ]; do sleep 0.01; done` : ''}
printf '%s\\n' ${shellQuote(verdict)}
`, { mode: 0o755 }),
    ]);
    return {
      runtime: { name: entry.name, launch: { kind: entry.kind, args: ['--interactive-must-not-appear'], ...(entry.contract === false ? {} : { headlessArgs: ['one-task', '--prompt', '{request}'] }),
        environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model', toolsFlag: '--tools' } },
      account: { enabled: true, maxSessions: null, name: entry.name, runtime: entry.name, model: 'fixture', credential: { host: hostId, home } },
    };
  }));
  const runtimes = built.map(entry => entry.runtime);
  accounts.push(...built.map(entry => entry.account));
  await registry.mutate(coordinator, 'apply', { runtimes, accounts, models: [{ name: 'fixture', id: 'fixture-model' }],
    roles: [{ name: 'reviewer', accounts: entries.map(entry => entry.name), concurrency: Math.max(4, entries.length), policy: { args: ['--role-policy'], tools: ['read'] } }], reason: 'fixture runtime matrix' }, randomUUID());
  await registry.observe(coordinator, { host: hostId, observations: entries.map(entry => ({ account: entry.name, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } })) }, randomUUID());
}

const directExec: HeadlessExec = async (command, args, options) => {
  try {
    return (await execFileAsync(command, args, { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, signal: options.signal, encoding: 'utf8' })).stdout;
  } catch (error: any) {
    const stdout = String(error?.stdout ?? ''), stderr = String(error?.stderr ?? '');
    const said = stderr.trim().slice(-400) || stdout.trim().slice(-400);
    const code = typeof error?.code === 'number' ? error.code : null;
    throw Object.assign(new Error(`${command} ${code === null ? 'could not be started' : `exited with code ${code}`}${said ? `: ${said}` : ''}`), { output: `${stdout.slice(-4000)}\n${stderr}`, exitCode: code });
  }
};

const gitCache = new Map<string, Promise<string>>();
const runCommand = async (command: string, args: string[], options?: { cwd?: string }) => {
  assert.notEqual(command, 'herdr', 'reviews must never call Herdr');
  if (command === 'git' && (args.includes('diff') || args.includes('rev-parse') || args.includes('ls-tree'))) {
    const key = JSON.stringify([options?.cwd ?? '', args]);
    let cached = gitCache.get(key);
    if (!cached) {
      cached = execFileAsync(command, args, { encoding: 'utf8', cwd: options?.cwd }).then(r => r.stdout);
      gitCache.set(key, cached);
    }
    return cached;
  }
  return (await execFileAsync(command, args, { encoding: 'utf8', cwd: options?.cwd })).stdout;
};

async function dispatch(work: Work, options: { confined?: boolean; only?: string; headless?: HeadlessExec; headlessStartupMs?: HeadlessSession<unknown>['startupMs'] } = {}) {
  const { confined = false, only, headless = spawnHeadless, headlessStartupMs } = options;
  const config = masterConfig;
  const request = { id: randomUUID(), kind: 'review' as const, provider: 'github' as const, reason: 'fixture needs independent review', pr: 7, sha: head, baseSha: base, policyRevision: 1, state: 'requested' as const, requestedAt: now(), requestedBy: 'graphyard', attempts: 0 };
  work.autoDispatch = { review: request, producers: [], history: [] };
  await insert(work);
  const mutate = (path: string, body: unknown) => apiOk(url, coordinatorToken, path, { body });
  if (confined) {
    await withEnv({ GRAPHYARD_CONFINEMENT: 'master' }, async () => {
      const queued = await registeredReview(config, [work.key, 'reviewer'], { work: [work] }, mutate, async () => assert.fail('confined caller attempted a launch'));
      assert.equal(queued.queued, true);
      assert.equal((queued as { previous?: string }).previous, request.id, 'master review renews the request');
    });
  }
  let calls = 0, dispatchCalls = 0;
  const effects = dispatchEffects(root, config, { snapshot: async () => { dispatchCalls++; return { work: [await stored(work.id)], now: now() }; }, mutate, run: runCommand, headless, ...(headlessStartupMs !== undefined ? { headlessStartupMs } : {}), ...(only ? { probe: { only } } : {}), ...(confined ? { coordinatorRoot: root } : {}) });
  // There are no interactive agents in this fixture; the real headless inventory is authoritative.
  effects.inventory = async () => headlessInventory();
  const launch = effects.launchReview;
  effects.launchReview = (...args) => { calls++; return launch(...args); };
  const tick = await runDispatchTick(config, emptyDispatchCursor(config), effects);
  assert.equal(dispatchCalls, 1, 'one host dispatch invocation');
  assert.equal(calls, 1, JSON.stringify(tick));
  assert.equal(tick.launched.length, 1, JSON.stringify(tick));
  const record = (await readReviewLedger(root)).reviews.find(record => record.key === work.key)!;
  assert.ok(record, 'the real dispatch recorded the review');
  return record;
}

async function reviewed(id: string) {
  return until(async () => {
    const record = (await readReviewLedger(root)).reviews.find(entry => entry.id === id)!;
    return !liveRun(record.agentName) && (record.verdict || record.state !== 'pending') ? record : null;
  }, 'review to settle', 10_000, 15);
}
const started = async (name: string) => {
  const dir = homes.get(name)!;
  const [meta, rawArgs] = await Promise.all([readFile(join(dir, 'started.meta'), 'utf8'), readFile(join(dir, 'started.args'), 'utf8')]);
  const [home, namespace, token, credential, tty] = meta.split('\n');
  const args = rawArgs.endsWith('\0') ? rawArgs.slice(0, -1).split('\0') : rawArgs ? rawArgs.split('\0') : [];
  return { args, home, namespace, token: token || null, credential: credential === '1', tty: tty === '1' };
};

for (const [index, failure] of ['Not logged in · Please run /login', "You've hit your session limit"].entries()) test(`e2e:headless-reviewers — ${failure} starts a successor within ONE dispatch invocation`, async () => {
  const failed = `failed-${index}`, successor = `successor-${index}`;
  await configure([{ name: failed, kind: 'claude', failure }, { name: successor, kind: 'muse', wait: true }]);
  const work = reviewItem(`GY-${9450 + index}`);
  const record = await dispatch(work, { headless: directExec, headlessStartupMs: ({ account }) => account === successor
    ? until(() => started(successor).catch(() => null), 'successor to start', 10_000, 10).then(() => {})
    : headlessStartupMs });
  assert.ok(await started(failed));
  assert.ok(await started(successor), 'successor process started before dispatch returned');
  assert.ok(liveRun(record.agentName));
  const snapshot = await registry.snapshot(hostId);
  assert.equal(snapshot.accounts.find(account => account.name === failed)?.eligible, false);
  assert.equal(snapshot.sessions.filter(session => session.account === failed && !session.endedAt).length, 0);
  assert.equal(record.headless?.kind, 'muse');
  const durable = JSON.parse(await readFile(join(liveRun(record.agentName)!.run.directory!, 'session.json'), 'utf8'));
  assert.equal(durable.id, record.headless!.id);
  assert.equal(durable.kind, 'muse'); assert.equal(durable.context.kind, 'muse');
  assert.match(record.headless?.reason ?? '', /login|limit/i);
  await writeFile(join(homes.get(successor)!, 'release'), '');
  assert.equal((await reviewed(record.id)).verdict?.state, 'APPROVED');
});

test('e2e:headless-reviewers — a missing contract refuses that runtime and tries the next eligible account', async () => {
  await configure([{ name: 'missing', kind: 'kilo', contract: false }, { name: 'configured', kind: 'muse' }]);
  const record = await dispatch(reviewItem('GY-9460'), { headless: directExec });
  assert.equal((await reviewed(record.id)).verdict?.state, 'APPROVED');
  await assert.rejects(started('missing'), /ENOENT/);
  assert.equal(record.headless?.kind, 'muse');
  const sessions = (await registry.snapshot(hostId)).sessions;
  assert.ok(sessions.some(session => session.account === 'missing' && /headlessArgs/.test(session.endReason ?? '')));
});

test('e2e:headless-reviewers — confined request runs on the host with mount isolation and masked credentials', async () => {
  await configure([{ name: 'confined', kind: 'muse' }]);
  const namespace = await readlink('/proc/self/ns/mnt');
  const record = await dispatch(reviewItem('GY-9470'), { confined: true });
  assert.equal((await reviewed(record.id)).verdict?.state, 'APPROVED');
  const child = await started('confined');
  assert.notEqual(child.namespace, namespace);
  assert.equal(child.credential, false);
  assert.equal(child.token, null);
});


test('e2e:headless-reviewers — confinement refusal starts no model and never falls back to a pane', async () => {
  await configure([{ name: 'refused', kind: 'muse' }]);
  const work = await insert(reviewItem('GY-9471'));
  await assert.rejects(launchReview(root, work, 'reviewer', [], now(), { headless: spawnHeadless, coordinatorRoot: join(scratch, 'missing-coordinator') }), /cannot be launched|Git directory|not a git repository/i);
  await assert.rejects(started('refused'), /ENOENT/);
});

test('e2e:headless-reviewers — exhausting every account leaves the exact request pending with its diagnosis', async () => {
  await configure([{ name: 'last-login', kind: 'muse', failure: 'Not logged in' }, { name: 'last-limit', kind: 'claude', failure: "You've hit your session limit" }]);
  const work = reviewItem('GY-9480');
  const launched = await dispatch(work, { headless: directExec });
  const record = await reviewed(launched.id);
  assert.equal(record.state, 'failed');
  assert.match(record.resolution!, /limit/i);
  const pending = (await stored(work.id)).autoDispatch!.review!;
  assert.equal(pending.id, record.requestId);
  assert.equal(pending.state, 'requested');
  assert.equal(pending.sha, head); assert.equal(pending.baseSha, base);
  for (const name of ['last-login', 'last-limit']) assert.equal(await readFile(join(homes.get(name)!, 'starts'), 'utf8'), '1', 'each eligible account starts at most once');
  assert.equal((await registry.snapshot(hostId)).sessions.filter(session => !session.endedAt).length, 0);
});

describe('e2e:headless-reviewers — runtime matrix', { concurrency: 8 }, () => {
  before(() => configure(runtimeKinds.map(kind => ({ name: kind, kind }))));
  for (const [index, kind] of runtimeKinds.entries()) test(`e2e:headless-reviewers — ${kind} dispatches its explicit one-task argv and posts a bound verdict`, async () => {
    const work = reviewItem(`GY-${9400 + index}`);
    const reviewId = index === 0
      ? (await dispatch(work, { only: kind, headless: spawnHeadless })).id
      : (await launchReview(root, await insert(work), 'reviewer', [], now(), { run: runCommand, headless: directExec, probe: { only: kind }, requestId: randomUUID(), request: { sha: head, baseSha: base, policyRevision: 1 }, verificationMaps: async () => [], sessionHost: async () => null })).review;
    const record = await reviewed(reviewId);
    assert.equal(record.verdict?.state, 'APPROVED', record.resolution);
    assert.equal(record.verdict?.reviewer, reviewer);
    assert.equal(record.headless?.kind, kind);
    assert.match(record.headless!.id, /^[0-9a-f-]{36}$/);
    const launch = await started(kind);
    const argv = launch.args as string[];
    assert.equal(argv[0], 'one-task');
    assert.equal(argv.filter(word => word.includes('You are the independent Mainworks reviewer')).length, 1);
    assert.ok(argv.includes('--role-policy') && argv.includes('--tools') && argv.includes('read'));
    assert.ok(!argv.includes('--interactive-must-not-appear'));
    assert.equal(argv[argv.indexOf('--prompt') + 1].includes(head), true);
    assert.equal(launch.home, homes.get(kind));
    assert.equal(launch.tty, false);
    const observed = await stored(work.id);
    assert.equal(observed.reviewLaunch?.verdict?.reviewId, record.verdict?.reviewId);
    assert.equal(observed.reviewLaunch?.head, head);
    assert.equal(observed.reviewLaunch?.baseTip, base);
    assert.equal(record.policyRevision, 1);
  });
});
