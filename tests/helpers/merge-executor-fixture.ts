import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { databaseUrl } from './postgres.js';
import { listen } from './http-server.js';
import { server } from '../../src/server.js';
import { emptyDaemonState, type DaemonState } from '../../src/daemon/state.js';
import { runCycle } from '../../src/daemon/cycle.js';
import { type DaemonEffects } from '../../src/daemon/effects.js';
import { mergeRecordKey, mergeWriterIdle, mergeWriterReads, snapshotLedger, type MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import { countProofCases, mergeOne, reconcileIntents, runMergeTrial, unpushedIntentReason, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../../src/merge-writer/executor.js';
import { loopConfig, loopEffects } from './loop-fixture.js';
import { type Principal, type Work } from '../../src/model.js';
import { Store, save } from '../../src/store.js';
import { lockedWork } from '../../src/store/locked-read.js';
import { Engine } from '../../src/engine.js';
import { gitRunnerFor, type GitRunner } from '../../src/merge-writer/local-observation.js';
import { completionBody } from '../../src/cli/complete.js';
import { defaultChildRun, type ChildRun } from '../../src/child-runner.js';
import { temporaryDirectory } from './temp-dirs.js';
import { isolatedTestEnvironment } from '../../src/cli/test-isolation.js';
import { trialPhases, type TrialPhaseDurations } from '../../src/merge-writer/trial.js';
import { runCommandStep, runProcess } from '../../src/e2e/steps.js';
import { api } from './api.js';

export const repository = 'owner/project';
export const start = Date.parse('2030-04-01T00:00:00Z');
export const iso = (at: number) => new Date(at).toISOString();
export const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
export const config = loopConfig({ run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });

export const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
export const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
export const worker: Principal = { id: 'implementer', role: 'worker' };
export const credentials = [admin, coordinator, worker].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
export const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

export const inFlightKey = (state: DaemonState) => (state.mergeWriter.inFlight as { key: string } | null)?.key ?? null;
const githubDouble = new Proxy({}, { get: (_, name) => { throw new Error(`the merge writer step called GitHub (${String(name)})`); } });
export const effectsFor = (world: { work: () => Work[] | Promise<Work[]>; now: () => number; mergeWriter: MergeWriterReads | null | undefined; rework?: DaemonEffects['rework'] }) =>
  loopEffects({ snapshot: async () => ({ work: await world.work(), now: iso(world.now()) }), github: githubDouble, merge: githubDouble, mergeWriter: world.mergeWriter, ...(world.rework ? { rework: world.rework } : {}) } as Partial<DaemonEffects>);

const gitIdentity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
export const gitAsync = (cwd: string, ...args: string[]) => new Promise<string>((resolve, reject) => {
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...gitIdentity } }, (err, stdout, stderr) =>
    err ? reject(Object.assign(err, { stderr })) : resolve(stdout.trim()));
});
export const fastImportStream = (commits: { ref: string; from?: string; mark?: number; message: string; files: Record<string, string> }[]) => {
  const parts: string[] = [];
  let ts = 1900000000;
  for (const spec of commits) {
    const msg = Buffer.from(`${spec.message}\n`);
    parts.push(`commit ${spec.ref}\n`);
    if (spec.mark !== undefined) parts.push(`mark :${spec.mark}\n`);
    parts.push(`author t <t@t> ${ts} +0000\ncommitter t <t@t> ${ts++} +0000\ndata ${msg.length}\n${spec.message}\n`);
    if (spec.from) parts.push(`from ${spec.from}\n`);
    for (const [path, text] of Object.entries(spec.files)) {
      const buf = Buffer.from(text);
      parts.push(`M 100644 inline ${path}\ndata ${buf.length}\n${text}\n`);
    }
  }
  return parts.join('');
};
export function gitStdin(cwd: string, args: string[], input: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, ...gitIdentity } });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`git ${args[0]} exited ${code}: ${stderr}`)));
    child.stdin.end(input);
  });
}
export const fastImport = (cwd: string, commits: Parameters<typeof fastImportStream>[0]) =>
  gitStdin(cwd, ['fast-import', '--quiet'], fastImportStream(commits));
export async function commitOn(cwd: string, ref: string, parent: string, files: Record<string, string>, message: string) {
  await fastImport(cwd, [{ ref, from: parent, files, message }]);
  return gitAsync(cwd, 'rev-parse', ref);
}
async function seedFixtureRepo(root: string, branches: readonly (readonly [number, string])[] = []) {
  const checkoutDir = join(root, 'checkout'), originDir = join(root, 'origin.git'), managedDir = join(root, 'managed');
  await Promise.all([mkdir(checkoutDir, { recursive: true }), mkdir(originDir, { recursive: true })]);
  await Promise.all([gitAsync(checkoutDir, 'init', '-q', '-b', 'main'), gitAsync(originDir, 'init', '-q', '--bare', '-b', 'main')]);
  const configPath = join(checkoutDir, '.git', 'config');
  await writeFile(configPath, `${await readFile(configPath, 'utf8')}[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n[remote "origin"]\n\turl = ${originDir}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  await fastImport(checkoutDir, [
    { ref: 'refs/heads/main', mark: 1, message: 'base', files: { 'README.md': '# Fixture\n' } },
    { ref: 'refs/heads/main', mark: 2, from: ':1', message: 'app', files: { 'src/app.ts': 'export const app = 1;\n' } },
    { ref: 'refs/heads/main', mark: 3, from: ':2', message: 'test', files: { 'tests/app.test.ts': "import { test } from 'node:test';\ntest('unit:app-works — the app answers', () => {});\n" } },
    ...branches.map(([n, file]) => ({ ref: `refs/heads/graphyard/gy-${n}-1`, from: ':3', message: `change ${n}`, files: { [file]: `export const value = ${n};\n` } })),
  ]);
  await gitAsync(checkoutDir, 'push', '-q', '-u', 'origin', 'main');
  const refs = ['refs/remotes/origin/main', ...branches.map(([n]) => `refs/heads/graphyard/gy-${n}-1`)];
  const shas = (await gitAsync(checkoutDir, 'rev-parse', ...refs)).split('\n');
  const branchHeads: Record<number, string> = {};
  branches.forEach(([n], i) => { branchHeads[n] = shas[i + 1]!; });
  return { checkout: checkoutDir, origin: originDir, worktreeBase: managedDir, baseTip: shas[0]!, heads: branchHeads };
}

let templateDbName = '', templateAdminUrl = '', templateRepoRoot = '', templateBaseTip = '';
let templateAdminClient: pg.Client | undefined;
let templateReady: Promise<void> | undefined;
let cloneChain: Promise<unknown> = Promise.resolve();

export function ensureTemplate() {
  return templateReady ??= (async () => {
    const [tplUrl, tplRoot] = await Promise.all([
      databaseUrl('merge_exec_tpl', { migrated: true }),
      temporaryDirectory('merge-exec-tpl-repo').then(dir => realpath(dir)),
    ]);
    templateRepoRoot = tplRoot;
    const tplStore = new Store(tplUrl);
    const [, seeded] = await Promise.all([tplStore.init(), seedFixtureRepo(tplRoot)]);
    templateBaseTip = seeded.baseTip;
    await tplStore.close();
    const parsed = new URL(tplUrl);
    templateDbName = parsed.pathname.slice(1);
    parsed.pathname = '/postgres';
    templateAdminUrl = parsed.href;
    templateAdminClient = new pg.Client({ connectionString: templateAdminUrl });
    await templateAdminClient.connect();
  })();
}
export async function closeTemplate() {
  await templateAdminClient?.end();
  templateAdminClient = undefined;
}
export async function cloneDatabase(label: string): Promise<Store> {
  await ensureTemplate();
  const name = `${label.replace(/[^a-z0-9_]/gi, '_').slice(0, 24)}_${randomUUID().replaceAll('-', '')}`;
  const job = cloneChain.then(() => templateAdminClient!.query(`CREATE DATABASE "${name}" TEMPLATE "${templateDbName}"`));
  cloneChain = job.catch(() => {});
  await job;
  const dbUrl = new URL(templateAdminUrl);
  dbUrl.pathname = `/${name}`;
  return new Store(dbUrl.href);
}
export async function cloneFixtureRepo(root: string) {
  await ensureTemplate();
  const checkoutDir = join(root, 'checkout'), originDir = join(root, 'origin.git'), managedDir = join(root, 'managed');
  await cp(templateRepoRoot, root, { recursive: true });
  const configPath = join(checkoutDir, '.git', 'config');
  const text = await readFile(configPath, 'utf8');
  await writeFile(configPath, text.replace(join(templateRepoRoot, 'origin.git'), originDir));
  return { checkout: checkoutDir, origin: originDir, worktreeBase: managedDir, baseTip: templateBaseTip };
}
export async function dbEndpoint(label: string, runner: GitRunner, direct = false) {
  const localStore = direct ? new Store(await databaseUrl(label, { migrated: true })) : await cloneDatabase(label);
  if (direct) await localStore.init();
  const localEngine = new Engine(localStore, 120, repository);
  localEngine.gitRunner = runner;
  localEngine.baseBranch = 'main';
  const bound = await listen(server(localEngine, credentials));
  const localRequest = (credential: string, path: string, body?: unknown, key?: string, method = 'POST') => api(bound.url, credential, path, { method, body, key });
  const localRecord: MergePorts['record'] = async (work, event) => {
    const answer = await localRequest(token(coordinator), `work/${work.id}/merge-record`, event, mergeRecordKey(work, event));
    if (answer.status !== 200) throw Object.assign(new Error(`merge-record ${event.kind} refused (${answer.status}): ${JSON.stringify(answer.body)}`), { status: answer.status });
    return answer.body;
  };
  return {
    store: localStore, engine: localEngine, request: localRequest, record: localRecord,
    document: async (id: string) => (await localStore.workDocument(id))!,
    ledgerKinds: async (id: string) => (await localStore.pool.query("SELECT kind FROM events WHERE work_id=$1 AND kind LIKE 'merge%' ORDER BY seq", [id])).rows.map(row => row.kind as string),
    close: async () => { await bound.close(); await localStore.close(); },
  };
}
export async function isolatedFixture(label: string, direct = false) {
  const root = await realpath(await temporaryDirectory(label));
  let baseGit!: GitRunner;
  const gitCache = new Map<string, ReturnType<GitRunner>>();
  const invalidateGitCache = () => gitCache.clear();
  const cachedRunner: GitRunner = (args, options) => {
    const key = args.join('\0');
    let hit = gitCache.get(key);
    if (!hit) { hit = baseGit(args, options); gitCache.set(key, hit); }
    return hit;
  };
  const [repo, ep] = await Promise.all([direct ? seedFixtureRepo(root) : cloneFixtureRepo(root), dbEndpoint(label, cachedRunner, direct)]);
  baseGit = gitRunnerFor(repo.checkout);
  let originSynced = true;
  const localReads = (options: { record?: MergePorts['record']; trial?: (input: Parameters<typeof runMergeTrial>[0]) => Promise<MergeTrialRun> } = {}) => {
    const pushes: { args: string[]; env?: NodeJS.ProcessEnv }[] = [], trials: Parameters<typeof runMergeTrial>[0][] = [];
    const run: ChildRun = async (command, args, runOptions) => {
      if (command === 'git') {
        if (args.includes('get-url') && args.includes('origin')) return `${repo.origin}\n`;
        if (args.includes('fetch') && args.includes('origin') && originSynced) return '';
        if (args.includes('push')) pushes.push({ args, env: runOptions?.env });
      }
      const result = await defaultChildRun(command, args, runOptions);
      if (command === 'git') {
        if (args.includes('push')) { originSynced = false; invalidateGitCache(); }
        else if (args.includes('fetch')) { originSynced = true; invalidateGitCache(); }
        else if (args.includes('commit-tree') || args.includes('update-ref')) invalidateGitCache();
      }
      return result;
    };
    const trial = options.trial ?? (async (given: Parameters<typeof runMergeTrial>[0]): Promise<MergeTrialRun> => { const input = { ...given, proofFiles: [...given.proofFiles, ...(await given.discoverProofFiles?.({}) ?? [])] }; trials.push(input); return { build: 'pass', tests: { passed: input.proofFiles.length, failed: [], files: input.proofFiles.length }, durationMs: 5, logTail: 'ok', files: [...input.proofFiles], proofs: Object.fromEntries([...input.proofs, ...(input.e2eProofs ?? [])].map(proof => [proof, { executed: 1, failed: 0 }])) }; });
    const fixtureConfig = loopConfig({ run: { mergeWriter: { deployKeyFile: join(root, 'deploy-key') } } });
    const reads = mergeWriterReads(fixtureConfig, repo.checkout, run, { base: repo.worktreeBase, record: options.record ?? ep.record, trial });
    return { reads, pushes, trials };
  };
  const localSubmittedItem = async (n: number, head: string, proofs = ['unit:app-works', 'e2e:fixture'], workspace = n, actor: Principal = worker) => {
    let w = await ep.engine.execute(admin, 'create', null, { type: 'chore', title: `Executor fixture ${n}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs }] }, randomUUID());
    w = await ep.engine.execute(admin, 'ready', w.id, {}, randomUUID());
    const pulled = await ep.engine.pullAssignment(actor, { work: w.id }, randomUUID());
    assert.equal(pulled.assigned?.id, w.id, JSON.stringify(pulled.refused)); w = pulled.assigned!;
    await ep.engine.execute(actor, 'workspace', w.id, { epoch: 1, host: 'test', path: `/tmp/exec-${label}-${workspace}`, branch: `graphyard/gy-${workspace}-1` }, randomUUID());
    const body = completionBody(['1', '--head', head], () => head);
    assert.deepEqual(body, { epoch: 1, head });
    return ep.engine.execute(actor, 'submit', w.id, body, randomUUID());
  };
  const localCommitOn = async (ref: string, parent: string, files: Record<string, string>, message: string) => {
    const s = await commitOn(repo.checkout, ref, parent, files, message);
    invalidateGitCache();
    return s;
  };
  const localFastImport = async (commits: Parameters<typeof fastImportStream>[0]) => {
    await fastImport(repo.checkout, commits);
    invalidateGitCache();
  };
  /** Clone an item produced by the real routes into `count` independent work items on `targetStore` in one transaction. */
  const cloneWorkItems = async (sourceId: string, count: number, targetStore: Store = ep.store): Promise<Work[]> => {
    const [itemRes, eventsRes] = await Promise.all([
      ep.store.pool.query('SELECT number, document FROM work_items WHERE id=$1', [sourceId]),
      ep.store.pool.query('SELECT actor, kind, payload FROM events WHERE work_id=$1 ORDER BY seq', [sourceId]),
    ]);
    const srcDoc = itemRes.rows[0].document as Work;
    const srcKey = srcDoc.key;
    const srcEvents = eventsRes.rows as { actor: string; kind: string; payload: unknown }[];
    const cloned: Work[] = [];
    const client = await targetStore.pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < count; i++) {
        const newId = randomUUID();
        const inserted = await client.query('INSERT INTO work_items(id, document) VALUES($1, $2) RETURNING number', [newId, '{}']);
        const newNum = inserted.rows[0].number as number;
        const newKey = `GY-${newNum}`;
        const rewrite = (val: unknown) => JSON.parse(JSON.stringify(val).replaceAll(sourceId, newId).replaceAll(`"${srcKey}"`, `"${newKey}"`));
        const newDoc = rewrite(srcDoc) as Work;
        (newDoc as { number?: number }).number = newNum;
        await client.query('UPDATE work_items SET document=$1 WHERE id=$2', [JSON.stringify(newDoc), newId]);
        for (const ev of srcEvents) {
          await client.query('INSERT INTO events(work_id, actor, kind, payload) VALUES($1, $2, $3, $4)', [newId, ev.actor, ev.kind, JSON.stringify(rewrite(ev.payload))]);
        }
        cloned.push(newDoc);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    return cloned;
  };
  return { ...repo, ...ep, cachedRunner, fixtureReads: localReads, firstParents: async () => (await gitAsync(repo.origin, 'rev-list', '--first-parent', 'main')).split('\n'), submittedItem: localSubmittedItem, commitOn: localCommitOn, fastImport: localFastImport, invalidateGitCache, cloneWorkItems };
}

export async function runRefusedIntentRecoveryTest(advanceBase: boolean) {
  const n = advanceBase ? 41 : 11;
  const fx = await isolatedFixture(advanceBase ? 'recovery-advance' : 'recovery-push', true);
  const extraShardsPromise = Promise.all(
    (advanceBase ? ['recovery-advance-b', 'recovery-advance-c', 'recovery-advance-d'] : ['recovery-push-b', 'recovery-push-c'])
      .map(name => dbEndpoint(name, fx.cachedRunner, true)),
  );
  const { document, ledgerKinds, store } = fx;
  const pendingCleanups: Promise<unknown>[] = [];
  try {
    const refreshOn = async (ep: Awaited<ReturnType<typeof dbEndpoint>>, id: string) => {
      const current = await ep.document(id);
      const observation = await ep.engine.observeControlPlaneCandidate(current);
      assert.ok(observation);
      return ep.engine.observe(id, current.revision, observation);
    };
    const approveOn = async (ep: Awaited<ReturnType<typeof dbEndpoint>>, work: Work | string) => {
      const current = typeof work === 'string' ? await ep.document(work) : work;
      return ep.engine.observe(current.id, current.revision, { ...current.observation!, reviews: [
        { id: 101, reviewer: 'independent-reviewer', sha: current.candidate!.sha, state: 'APPROVED', source: 'control-plane' },
      ] });
    };
    const boundCase = { kind: 'command' as const, name: 'bound recovery fixture', run: 'node --test tests/recovery.test.ts', timeoutSeconds: 30 };
    const ref = `refs/heads/graphyard/gy-${n}-1`;
    const sideNumber = n + 20, sideRef = `refs/heads/graphyard/gy-${sideNumber}-1`;
    await fx.fastImport([
      { ref, mark: 1, from: fx.baseTip, message: 'recovery proof', files: { 'tests/recovery.test.ts': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('integration:recovery-fixture', () => assert.equal(2 + 2, 4));\n" } },
      ...(advanceBase ? [{ ref, mark: 2, from: ':1', message: 'sensitive repair', files: { 'src/store/recovery.ts': 'export const repaired = true;\n' } }] : []),
      { ref, from: advanceBase ? ':2' : ':1', message: 'bound case', files: { 'e2e/cases/fixture.json': JSON.stringify({ id: 'fixture', title: 'Fixture', target: 'any', required: false, steps: [boundCase] }) } },
      { ref: sideRef, from: fx.baseTip, message: 'side parent', files: { [`src/side-parent-${n}.ts`]: 'export const side = true;\n' } },
    ]);
    const [headN, sideSha] = (await gitAsync(fx.checkout, 'rev-parse', ref, sideRef)).split('\n') as [string, string];
    const variants = ['failed-build', 'failed-tests', 'latest-failed', 'latest-timeout', 'trial-refusal', 'unheld', 'second-parent', 'wrong-merge', 'wrong-base', 'wrong-head', 'missing-proof', 'policy', 'review', 'superseded', ...(advanceBase ? ['original-binding-base', 'approval-superseded', 'changes-requested', 'rework'] as const : [])] as const;
    const [filed] = await Promise.all([
      fx.submittedItem(n, headN, ['integration:recovery-fixture', 'e2e:fixture'], n, { id: `implementer-rec-${n}`, role: 'worker' }),
      gitStdin(fx.checkout, ['update-ref', '--stdin'], variants.map((_, index) => `create refs/heads/graphyard/gy-${n + index + 1}-1 ${headN}\n`).join('')),
    ]);
    if (advanceBase) await approveOn(fx, filed.id);
    let begin!: () => void, release!: () => void;
    const began = new Promise<void>(resolve => { begin = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const measured = fx.fixtureReads({
      record: async (w, event) => { if (event.kind === 'pushed') throw new Error('interrupted final record'); return fx.record(w, event); },
      trial: async input => {
        begin();
        const trialStarted = Date.now();
        const scratch = await temporaryDirectory('refused-recovery-trial');
        const tree = join(scratch, 'tree');
        await gitAsync(fx.checkout, 'worktree', 'add', '--detach', '-q', tree, input.mergeSha);
        try {
          const [tap, , result] = await Promise.all([
            defaultChildRun('node', ['--test', '--test-reporter=tap', 'tests/app.test.ts', 'tests/recovery.test.ts'], { cwd: tree, env: isolatedTestEnvironment() }).then(String),
            defaultChildRun('node', ['--check', 'src/app.ts'], { cwd: tree }),
            readFile(join(tree, 'e2e/cases/fixture.json'), 'utf8').then(text =>
              runCommandStep(JSON.parse(text).steps[0], { url: 'http://127.0.0.1:9', root: tree, env: { PATH: `${dirname(process.execPath)}:${process.env.PATH!}` }, secrets: {}, run: runProcess, artifacts: scratch, session: 'recovery' })),
          ]);
          assert.equal(result.record.outcome, 'pass', JSON.stringify(result));
          const { executed, failed } = countProofCases(tap, 'integration:recovery-fixture');
          assert.ok(executed > 0 && failed === 0);
          await waiting;
          return { build: 'pass', tests: { passed: 2, failed: [], files: 2 }, files: ['tests/app.test.ts', 'tests/recovery.test.ts'], durationMs: Date.now() - trialStarted, logTail: tap,
            proofs: { 'integration:recovery-fixture': { executed, failed }, 'e2e:fixture': { executed: 1, failed: 0 } },
            e2e: [{ proof: 'e2e:fixture', case: 'fixture', executed: 1, failed: 0 }] };
        } finally { pendingCleanups.push(gitAsync(fx.checkout, 'worktree', 'remove', '--force', tree).catch(() => {})); }
      },
    });
    const running = mergeOne(measured.reads, await document(filed.id));
    const stopped = assert.rejects(running, /interrupted final record/);
    await began;
    const original = await document(filed.id);
    const originalBase = original.mergeLedger!.baseTip!;
    const mergeSha = original.mergeLedger!.mergeSha!;
    const stale = fx.fixtureReads();
    await reconcileIntents(stale.reads, [original], snapshotLedger([original]));
    assert.equal((await document(filed.id)).mergeLedger?.state, 'refused', 'old loop falsely refuses while the real trial runs');
    release(); await stopped;
    const refused = await document(filed.id);
    assert.ok((await fx.firstParents()).includes(mergeSha), 'the actual push succeeded');
    assert.equal(refused.mergeLedger?.state, 'refused');
    const trialsBefore = (await store.pool.query("SELECT payload FROM events WHERE work_id=$1 AND kind='merge.trial' ORDER BY seq", [filed.id])).rows;
    const evidenceBefore = refused.evidence;
    const healthy = fx.fixtureReads();
    let observedBase = refused.candidate!.baseSha;
    if (advanceBase) {
      // Minimal sanitized facts from the actual flight: only the observed base moves.
      const later = await fx.commitOn('refs/heads/later-main', mergeSha, { 'src/later-main.ts': 'export const later = true;\n' }, 'unrelated later main');
      assert.equal(await healthy.reads.push(later, mergeSha), 'pushed');
      await healthy.reads.fetch();
      healthy.pushes.length = 0;
      const refreshed = await refreshOn(fx, filed.id);
      observedBase = later;
      assert.equal(refreshed.candidate!.baseSha, later);
      assert.notEqual(refreshed.candidate!.baseSha, original.candidate!.baseSha);
      assert.deepEqual(refreshed.observation!.reviews, original.observation!.reviews);
      assert.deepEqual(refreshed.mergeLedger, refused.mergeLedger);
      assert.deepEqual(refreshed.evidence, evidenceBefore);
    }
    const state = emptyDaemonState(config), now = () => start;
    const effects = effectsFor({ work: async () => [await document(filed.id)], now, mergeWriter: healthy.reads });
    await runCycle(config, state, effects, now);
    const done = await document(filed.id);
    assert.deepEqual([done.stage, done.delivery?.mergeSha, done.mergeLedger?.baseTip], ['done', mergeSha, originalBase]);
    assert.equal(done.candidate!.baseSha, observedBase, 'recovery preserves the current observation binding');
    assert.deepEqual(done.mergeLedger?.trial, refused.mergeLedger?.trial);
    assert.deepEqual(done.evidence, evidenceBefore);
    assert.deepEqual((await store.pool.query("SELECT payload FROM events WHERE work_id=$1 AND kind='merge.trial' ORDER BY seq", [filed.id])).rows, trialsBefore);
    await runCycle(config, state, effects, now);
    assert.equal((await ledgerKinds(filed.id)).filter(kind => kind === 'merge-writer.delivered').length, 1);
    assert.deepEqual([healthy.trials.length, healthy.pushes.length, measured.pushes.length], [0, 0, 1]);
    // The same real, measured flight supplies adversarial records; none may deliver a held
    // commit just because it is on main. Every mutation still goes through the typed route.
    const actualTrial = trialsBefore[0]!.payload;
    // A real second-parent ancestor satisfies ordinary reconciliation, but cannot
    // establish that a refused flight landed on main's first-parent chain.
    const mainTip = await gitAsync(fx.checkout, 'rev-parse', 'refs/remotes/origin/main');
    const tree = (await gitAsync(fx.checkout, 'merge-tree', '--write-tree', mainTip, sideSha)).split('\n')[0]!;
    const containing = await gitAsync(fx.checkout, 'commit-tree', tree, '-p', mainTip, '-p', sideSha, '-m', 'include side parent');
    assert.equal(await healthy.reads.push(containing, mainTip), 'pushed');
    await healthy.reads.fetch();
    const [holdsSide, isAncestor] = await Promise.all([
      healthy.reads.holds(sideSha),
      gitAsync(fx.checkout, 'merge-base', '--is-ancestor', sideSha, containing),
    ]);
    assert.equal(holdsSide, false);
    assert.equal(isAncestor, '');
    const nextNumber = n + 19;
    const nextHead = await fx.commitOn(`refs/heads/graphyard/gy-${nextNumber}-1`, containing, { [`src/after-recovery-${n}.ts`]: 'export const next = true;\n' }, 'unrelated queued change');
    const runOrdinary = async (ep: Awaited<ReturnType<typeof dbEndpoint>>) => {
      const actor: Principal = { id: `implementer-side-${n}`, role: 'worker' };
      let ordinary = await ep.engine.execute(admin, 'create', null, { type: 'chore', title: `Executor fixture ${sideNumber}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:app-works', 'e2e:fixture'] }] }, randomUUID());
      ordinary = await ep.engine.execute(admin, 'ready', ordinary.id, {}, randomUUID());
      const pulled = await ep.engine.pullAssignment(actor, { work: ordinary.id }, randomUUID());
      assert.equal(pulled.assigned?.id, ordinary.id, JSON.stringify(pulled.refused)); ordinary = pulled.assigned!;
      await ep.engine.execute(actor, 'workspace', ordinary.id, { epoch: 1, host: 'test', path: `/tmp/exec-side-${n}`, branch: `graphyard/gy-${sideNumber}-1` }, randomUUID());
      ordinary = await ep.engine.execute(actor, 'submit', ordinary.id, { epoch: 1, head: sideSha }, randomUUID());
      const ordinaryRecord = (event: MergeRecordEvent) => ep.record({ ...ordinary, mergeAttempt: { id: randomUUID(), write: 0 } }, event);
      await ordinaryRecord({ kind: 'intent', head: sideSha, baseTip: originalBase, mergeSha: sideSha, risk: 'normal', at: iso(start) });
      await approveOn(ep, ordinary.id);
      await ordinaryRecord({ kind: 'trial', head: sideSha, baseTip: originalBase, mergeSha: sideSha, outcome: 'verdict', build: 'pass', tests: { passed: 2, failed: [], files: 1 }, files: ['tests/app.test.ts'], proofs: { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } }, durationMs: 5, attempts: [] });
      await ordinaryRecord({ kind: 'pushed', mergeSha: sideSha, pushedAt: iso(start) });
      await ordinaryRecord({ kind: 'reconciled', mergeSha: sideSha, observedTip: containing });
      assert.equal((await ep.document(ordinary.id)).stage, 'done');
    };
    let policyHeld: { w: Work; held: Work } | undefined;
    let next!: Work;
    const extraShards = await extraShardsPromise;
    // Overlap ordinary reconciliation on the last shard with seed creation on fx.
    const ordinaryPromise = runOrdinary(extraShards[extraShards.length - 1]!);
    // Seed one real submitted (+ approved) item through the real engine commands, clone for the
    // two non-mergeSha intents, then record intent+refused on the seed and clone for the rest.
    const seedWorkspace = n + 1;
    const seedActor: Principal = { id: `implementer-var-${n}-${seedWorkspace}`, role: 'worker' };
    let seed = await fx.engine.execute(admin, 'create', null, { type: 'chore', title: `Executor fixture ${n}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:recovery-fixture', 'e2e:fixture'] }] }, randomUUID());
    seed = await fx.engine.execute(admin, 'ready', seed.id, {}, randomUUID());
    seed = await fx.engine.execute(seedActor, 'claim', seed.id, {}, randomUUID());
    await fx.engine.execute(seedActor, 'workspace', seed.id, { epoch: 1, host: 'test', path: `/tmp/exec-var-${n}-${seedWorkspace}`, branch: `graphyard/gy-${seedWorkspace}-1` }, randomUUID());
    seed = await fx.engine.execute(seedActor, 'submit', seed.id, { epoch: 1, head: headN }, randomUUID());
    if (advanceBase) seed = await approveOn(fx, seed);
    const altVariants = variants.filter(v => v === 'unheld' || v === 'second-parent');
    const otherMain = variants.filter(v => v !== 'unheld' && v !== 'second-parent' && v !== 'policy');
    const altEp = extraShards[extraShards.length - 1]!;
    const altItems = await fx.cloneWorkItems(seed.id, altVariants.length, altEp.store);
    const seedSend = (event: MergeRecordEvent) => fx.record({ ...seed, mergeAttempt: { id: randomUUID(), write: 0 } }, event);
    await seedSend({ kind: 'intent', head: headN, baseTip: originalBase, mergeSha, risk: 'normal', at: iso(start) });
    await seedSend({ kind: 'refused', head: headN, reason: unpushedIntentReason(mergeSha, 'main'), cause: 'stale' });
    const extraBuckets: (typeof variants)[number][][] = extraShards.map(() => []);
    otherMain.forEach((v, i) => extraBuckets[i % extraShards.length]!.push(v));
    const clonedExtra = await Promise.all(extraShards.map(async (ep, shardIndex) => {
      const bucket = extraBuckets[shardIndex]!;
      const items = bucket.length ? await fx.cloneWorkItems(seed.id, bucket.length, ep.store) : [];
      return bucket.map((v, i) => [v, items[i]!] as const);
    }));
    const runVariant = async (ep: Awaited<ReturnType<typeof dbEndpoint>>, w: Work, variant: (typeof variants)[number], needsIntentRefused: boolean) => {
      const send = (event: MergeRecordEvent) => ep.record({ ...w, mergeAttempt: { id: randomUUID(), write: 0 } }, event);
      const intended = variant === 'unheld' ? sha('unheld-recovery') : variant === 'second-parent' ? sideSha : mergeSha;
      if (needsIntentRefused) {
        await send({ kind: 'intent', head: headN, baseTip: originalBase, mergeSha: intended, risk: 'normal', at: iso(start) });
        await send({ kind: 'refused', head: headN, reason: unpushedIntentReason(intended, 'main'), cause: 'stale' });
      }
      if (variant === 'original-binding-base') {
        const current = await ep.document(w.id);
        await ep.engine.observe(w.id, current.revision, { ...current.observation!,
          candidate: { ...current.candidate!, baseSha: originalBase } });
      }
      const trial = structuredClone(actualTrial);
      if (variant === 'failed-build') trial.build = 'fail';
      if (variant === 'failed-tests') trial.tests.failed = ['tests/unrelated.test.ts'];
      if (variant === 'wrong-base') trial.baseTip = sha('wrong-base');
      if (variant === 'wrong-merge') trial.mergeSha = sha('wrong-merge');
      if (variant === 'missing-proof') delete trial.proofs['integration:recovery-fixture'];
      if (variant === 'unheld' || variant === 'second-parent') trial.mergeSha = intended;
      if (variant === 'wrong-head') {
        trial.head = sha('wrong-head');
        assert.equal((await ep.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'trial', ...trial })).status, 409);
      } else await send({ kind: 'trial', ...trial });
      if (variant === 'latest-failed') await send({ kind: 'trial', ...actualTrial, tests: { ...actualTrial.tests, failed: ['tests/unrelated.test.ts'] } });
      if (variant === 'latest-timeout') {
        // Use the production phase names, so a final no-verdict supersedes the older pass.
        const durations = Object.fromEntries(trialPhases.map(phase => [phase, 0])) as TrialPhaseDurations;
        await send({ kind: 'trial', head: headN, baseTip: originalBase, mergeSha, outcome: 'timeout', phase: 'tests', reason: 'timed out', durationMs: 0,
          phases: durations, attempts: [{ outcome: 'timeout', phase: 'tests', reason: 'timed out', phases: durations }] });
      }
      if (variant === 'trial-refusal') await send({ kind: 'refused', head: headN, reason: 'trial failed: tests tests/recovery.test.ts', cause: 'trial-failed' });
      if (variant === 'policy') {
        const current = await ep.document(w.id);
        await ep.engine.execute(admin, 'requirements', w.id, {
          expectedPolicyRevision: current.policyRevision, reason: 'revised requirements', owner: current.owner,
          criteria: current.criteria, dependencies: current.dependencies, exclusiveResources: current.exclusiveResources ?? [], producerProofs: current.producerProofs,
        }, randomUUID());
      }
      if (variant === 'original-binding-base') await refreshOn(ep, w.id);
      if (variant === 'approval-superseded' || variant === 'changes-requested') {
        const current = await ep.document(w.id);
        await ep.engine.observe(w.id, current.revision, { ...current.observation!, reviews: [
          ...(variant === 'changes-requested' ? current.observation!.reviews : []),
          { id: 102, reviewer: 'replacement-reviewer', sha: current.candidate!.sha,
            state: variant === 'changes-requested' ? 'CHANGES_REQUESTED' : 'APPROVED', source: 'control-plane' },
        ] });
      }
      if (variant === 'review' || variant === 'superseded' || variant === 'rework') {
        // Model changed review/candidate facts under the same locking and save path. An HTTP
        // caller has no arbitrary state endpoint; this fixture only changes the rejection input.
        await ep.store.transaction(async (db, now) => {
          const changed = (await lockedWork(db, [w.id])).find(entry => entry.id === w.id)!;
          if (variant === 'superseded') changed.candidate = { ...changed.candidate!, sha: sha('superseded') };
          else if (variant === 'rework') changed.reworkRequested = true;
          else changed.observation = { ...changed.observation!, scopeFiles: undefined, landing: undefined, files: ['src/store/schema.ts'], reviews: [] };
          ep.engine.evaluate(changed, [changed], now);
          await save(db, changed, admin.id, 'fixture.binding-changed', now);
        });
      }
      await Promise.all(([{ kind: 'pushed', mergeSha: intended, pushedAt: iso(start) }, { kind: 'reconciled', mergeSha: intended, observedTip: mergeSha }] as const).map(async event => {
        const rejected = await ep.request(token(coordinator), `work/${w.id}/merge-record`, event);
        assert.equal(rejected.status, 409, `${variant}: ${JSON.stringify(rejected.body)}`);
      }));
      const held = await ep.document(w.id);
      assert.notEqual(held.stage, 'done', variant);
      assert.equal(held.delivery ?? null, null, variant);
      assert.equal(held.mergeLedger?.state, 'refused', variant);
      if (variant === 'policy') policyHeld = { w, held };
    };
    // Canonical restart runs on fx right after `policy` + `next`, overlapping the other shards.
    const runCanonicalRestart = async () => {
      await runVariant(fx, seed, 'policy', false);
      next = await fx.submittedItem(nextNumber, nextHead, ['unit:app-works', 'e2e:fixture'], nextNumber, { id: `implementer-next-${n}`, role: 'worker' });
      const { w, held } = policyHeld!;
      const eventsBefore = await fx.ledgerKinds(w.id);
      const restartHealthy = fx.fixtureReads(), cycleState = emptyDaemonState(config);
      const restartEffects = effectsFor({ work: async () => [await fx.document(w.id), await fx.document(next.id)], now: () => start, mergeWriter: restartHealthy.reads });
      const restarted = await runCycle(config, cycleState, restartEffects, () => start);
      assert.ok(restarted.actions.some(action => action.work === w.key && action.state === 'failed' && /remains held/.test(action.detail)));
      assert.equal(inFlightKey(cycleState), next.key);
      await mergeWriterIdle(cycleState);
      await runCycle(config, cycleState, restartEffects, () => start);
      assert.equal((await fx.document(next.id)).stage, 'done');
      assert.equal((await fx.firstParents())[0], (await fx.document(next.id)).delivery?.mergeSha);
      // Restart again to show the held source cannot be retrialled against itself.
      await runCycle(config, emptyDaemonState(config), restartEffects, () => start);
      assert.deepEqual([restartHealthy.trials.length, restartHealthy.pushes.length], [1, 1]);
      assert.equal(restartHealthy.trials[0]!.mergeSha, (await fx.document(next.id)).delivery?.mergeSha);
      assert.deepEqual(await fx.ledgerKinds(w.id), eventsBefore);
      const stillHeld = await fx.document(w.id);
      assert.deepEqual(stillHeld.mergeLedger, held.mergeLedger);
      assert.deepEqual(stillHeld.evidence, held.evidence);
      assert.equal(stillHeld.delivery ?? null, null);
    };
    await Promise.all([
      runCanonicalRestart(),
      ...extraShards.map(async (ep, shardIndex) => {
        if (shardIndex === extraShards.length - 1) {
          await ordinaryPromise;
          for (let i = 0; i < altVariants.length; i++) await runVariant(ep, altItems[i]!, altVariants[i]!, true);
        }
        for (const [variant, item] of clonedExtra[shardIndex]!) await runVariant(ep, item, variant, false);
      }),
    ]);
  } finally {
    await Promise.all([...pendingCleanups, fx.close(), extraShardsPromise.then(list => Promise.all(list.map(ep => ep.close())), () => {})]);
  }
}
