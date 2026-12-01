import { describe, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defaultChildRun } from '../src/child-runner.js';
import { credentialTrialVariable, groupTestFiles, mergeSubject, runnerDiagnosticTailLength, runTrial, trialAuthor, trialEnvironment, trialMerge, trialRef, lookupPoisoned, trialLookupEntries, trialCheckoutPrefix, trialCheckoutRoot, trialCheckoutRoots, trialExcludedRoots, reclaimTrialCheckouts, clearTrialCheckout, durableTemporaryRoot, trialTemporaryPrefix, trialTemporaryRoot, trialTemporaryRoots, trialTemporaryVariables, trialTestGroupSize, TrialCleanupError, TrialEnvironmentError, TrialRunnerError, TrialTimeoutError, withheldTrialVariables, type RunTrialInput } from '../src/merge-writer/trial.js';
import { listTestFiles } from '../scripts/ci-tests.mjs';
import { until } from './helpers/until.js';
import { checkoutKinds, sessionCheckoutName } from '../src/install/worktree-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { processPidNamespace, processStartTicks, tempOwnerMarker, writeTempOwner } from '../src/tmp-reclaim.js';
import type { FilesystemProbe } from '../src/install/worktree-root.js';
import { evaluate } from '../src/model-boundary/gates.js';
import { livePaths } from '../src/session-processes.js';
import { actionAccount } from '../src/model-boundary/next-action.js';
import { trialFailedGround } from '../src/model/rework-ground.js';
import { trialFailureRework } from '../src/daemon/cycle-merge-writer.js';
import { trialFailureReason } from '../src/merge-writer/executor.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-3715: the cases share no state, so they run at once under one suite, each titled as before; one at
// a time, the file spent minutes starting trial children one after another.
const cases: [string, { timeout?: number }, () => Promise<void>][] = [];
function test(name: string, ...rest: [() => Promise<void>] | [{ timeout?: number }, () => Promise<void>]) { cases.push(rest.length === 1 ? [name, {}, rest[0]] : [name, ...rest]); }

// GY-1522: the merge writer's trial merge — the exact merge commit made in the object store, and its
// build and affected tests run in a detached, credential-free checkout that is always removed.

// Every scratch directory here sits under the host's tmpdir without the `mainworks-` prefix: a trial takes seconds to
// minutes, and a runner sweep by a session in another PID namespace (a confined worker beside this one) would take a
// prefixed directory whose owner it cannot see out from under the running trial. The file's after hook removes them.
const identity = { GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com', GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } }).trim();
const gitFor = (root: string) => async (args: string[], env: Record<string, string> = {}) => String(await defaultChildRun('git', ['-C', root, ...args], { env: { ...process.env, ...identity, ...env } }));
// The install this checkout resolves, wherever it sits above it.
const installedModules = resolve(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), '..');

async function repository(files: Record<string, string>) {
  const root = await temporaryDirectory('trial-merge-repo', tmpdir());
  const write = (path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  const git = gitFor(root);
  // GY-4570: async git setup so 15 concurrent cases do not stall the event loop with synchronous execFileSync calls.
  await git(['init', '-q', '-b', 'main']);
  for (const [path, content] of Object.entries(files)) write(path, content);
  await git(['add', '-A']);
  await git(['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = (await git(['rev-parse', 'HEAD'])).trim();
  /** A branch off base with the given files, left as a commit (no branch ref survives, so refs/heads holds main only). */
  const commitOnBase = async (files: Record<string, string>, message: string) => {
    await git(['checkout', '-q', '--detach', base]);
    for (const [path, content] of Object.entries(files)) write(path, content);
    await git(['add', '-A']); await git(['commit', '-q', '-m', message]);
    const sha = (await git(['rev-parse', 'HEAD'])).trim();
    await git(['checkout', '-q', 'main']);
    return sha;
  };
  return { root, base, commitOnBase, write };
}

test('unit:trial-merge-exact-commit — a head whose first-parent chain does not hold the base tip gets its merge commit in the object store: parents [baseTip, head], the merged tree, committer mainworks-merge-writer and author Mainworks while no owner is named (GY-3850), the subject the caller names (`Merge GY-N: title`), only refs/graphyard/trial/<head> written, and no worktree, branch or remote touched', async () => {
  const repo = await repository({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
  const baseTip = gitIn(repo.root, 'commit-tree', gitIn(repo.root, 'rev-parse', 'HEAD^{tree}'), '-p', repo.base, '-m', 'main moved');
  gitIn(repo.root, 'reset', '-q', '--hard', baseTip);
  // main moved by editing b.txt; the head edits a.txt from the older base.
  writeFileSync(join(repo.root, 'b.txt'), 'two main\n'); gitIn(repo.root, 'commit', '-q', '-am', 'main edit');
  const tip = gitIn(repo.root, 'rev-parse', 'HEAD');
  const head = await repo.commitOnBase({ 'a.txt': 'one head\n' }, 'head edit');
  const before = { heads: gitIn(repo.root, 'for-each-ref', 'refs/heads'), status: gitIn(repo.root, 'status', '--porcelain'), worktrees: gitIn(repo.root, 'worktree', 'list'), remotes: gitIn(repo.root, 'remote') };
  const result = await trialMerge(gitFor(repo.root), { head, baseTip: tip, subject: mergeSubject({ key: 'GY-9', title: 'Edit a' }) });
  assert.ok('mergeSha' in result, JSON.stringify(result));
  assert.notEqual(result.mergeSha, head, 'the head does not hold the tip, so it is merged, not fast-forwarded');
  assert.equal(gitIn(repo.root, 'rev-list', '--parents', '-n', '1', result.mergeSha), `${result.mergeSha} ${tip} ${head}`, 'the parents are the base tip, then the head');
  assert.equal(gitIn(repo.root, 'rev-parse', `${result.mergeSha}^{tree}`), result.tree);
  assert.equal(gitIn(repo.root, 'show', `${result.mergeSha}:a.txt`), 'one head', 'the head\'s change is in the merge');
  assert.equal(gitIn(repo.root, 'show', `${result.mergeSha}:b.txt`), 'two main', 'and main\'s');
  assert.equal(gitIn(repo.root, 'log', '-1', '--format=%cn', result.mergeSha), trialAuthor);
  assert.equal(gitIn(repo.root, 'log', '-1', '--format=%an', result.mergeSha), 'Mainworks');
  assert.equal(gitIn(repo.root, 'log', '-1', '--format=%s', result.mergeSha), 'Merge GY-9: Edit a');
  assert.equal(mergeSubject({ key: 'GY-9' }), 'Merge GY-9', 'an item whose title is not at hand is named by its key');
  assert.equal(gitIn(repo.root, 'rev-parse', trialRef(head)), result.mergeSha, 'the one ref written');
  assert.equal(gitIn(repo.root, 'for-each-ref', '--format=%(refname)', 'refs/graphyard'), trialRef(head));
  assert.deepEqual({ heads: gitIn(repo.root, 'for-each-ref', 'refs/heads'), status: gitIn(repo.root, 'status', '--porcelain'), worktrees: gitIn(repo.root, 'worktree', 'list'), remotes: gitIn(repo.root, 'remote') }, before, 'no branch, worktree, index or remote moved');
  // A head that merged the moved tip in as a second parent still does not hold it on its own first-parent chain: merged, never fast-forwarded past main's own history.
  gitIn(repo.root, 'checkout', '-q', '--detach', head); gitIn(repo.root, 'merge', '-q', '--no-edit', tip); const synced = gitIn(repo.root, 'rev-parse', 'HEAD'); gitIn(repo.root, 'checkout', '-q', 'main');
  const ofSynced = await trialMerge(gitFor(repo.root), { head: synced, baseTip: tip });
  assert.ok('mergeSha' in ofSynced && ofSynced.mergeSha !== synced);
  assert.equal(gitIn(repo.root, 'rev-list', '--parents', '-n', '1', ofSynced.mergeSha), `${ofSynced.mergeSha} ${tip} ${synced}`);
  assert.equal(gitIn(repo.root, 'log', '-1', '--format=%s', ofSynced.mergeSha), `Merge ${synced.slice(0, 12)}`, 'the subject with no item named');
  await assert.rejects(trialMerge(gitFor(repo.root), { head: 'main', baseTip: tip }), /full 40-hex/);
});

test('unit:trial-merge-fast-forward — a head whose first-parent chain holds the base tip is its own merge commit: trialMerge answers the head sha and its tree, writes only refs/graphyard/trial/<head> at the head, makes no commit, and the tip itself fast-forwards to itself', async () => {
  const repo = await repository({ 'a.txt': 'one\n' });
  const first = await repo.commitOnBase({ 'a.txt': 'one head\n' }, 'first edit');
  gitIn(repo.root, 'checkout', '-q', '--detach', first); writeFileSync(join(repo.root, 'a.txt'), 'two head\n'); gitIn(repo.root, 'commit', '-q', '-am', 'second edit');
  const head = gitIn(repo.root, 'rev-parse', 'HEAD'); gitIn(repo.root, 'checkout', '-q', 'main');
  const objects = gitIn(repo.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)');
  const result = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base, subject: 'Merge GY-9: unused' });
  assert.deepEqual(result, { mergeSha: head, tree: gitIn(repo.root, 'rev-parse', `${head}^{tree}`) }, 'the tested and pushed sha is the head itself');
  assert.equal(gitIn(repo.root, 'rev-parse', trialRef(head)), head, 'the trial ref keeps the head resolving');
  assert.equal(gitIn(repo.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)'), objects, 'no commit was made');
  assert.deepEqual(await trialMerge(gitFor(repo.root), { head: repo.base, baseTip: repo.base }), { mergeSha: repo.base, tree: gitIn(repo.root, 'rev-parse', `${repo.base}^{tree}`) });
  // Chained as a batch: a second head that holds the first fast-forwards onto it; one that does not is merged onto it.
  gitIn(repo.root, 'checkout', '-q', '--detach', head); writeFileSync(join(repo.root, 'b.txt'), 'new\n'); gitIn(repo.root, 'add', 'b.txt'); gitIn(repo.root, 'commit', '-q', '-m', 'third edit');
  const onHead = gitIn(repo.root, 'rev-parse', 'HEAD'); gitIn(repo.root, 'checkout', '-q', 'main');
  const chained = await trialMerge(gitFor(repo.root), { head: onHead, baseTip: head });
  assert.ok('mergeSha' in chained && chained.mergeSha === onHead);
  const apart = await repo.commitOnBase({ 'c.txt': 'apart\n' }, 'apart edit');
  const merged = await trialMerge(gitFor(repo.root), { head: apart, baseTip: onHead });
  assert.ok('mergeSha' in merged && merged.mergeSha !== apart);
  assert.equal(gitIn(repo.root, 'rev-list', '--parents', '-n', '1', merged.mergeSha), `${merged.mergeSha} ${onHead} ${apart}`);
});

test('unit:trial-merge-conflict-reported — a head that conflicts with the base tip gives the conflicted paths and writes no commit and no ref', async () => {
  const repo = await repository({ 'a.txt': 'one\n', 'c.txt': 'clean\n' });
  writeFileSync(join(repo.root, 'a.txt'), 'main side\n'); gitIn(repo.root, 'commit', '-q', '-am', 'main edit');
  const tip = gitIn(repo.root, 'rev-parse', 'HEAD');
  const head = await repo.commitOnBase({ 'a.txt': 'head side\n', 'd.txt': 'new\n' }, 'head edit');
  const result = await trialMerge(gitFor(repo.root), { head, baseTip: tip });
  assert.deepEqual(result, { conflict: ['a.txt'] });
  assert.equal(gitIn(repo.root, 'for-each-ref', 'refs/graphyard'), '', 'a conflict writes no ref');
  assert.equal(gitIn(repo.root, 'status', '--porcelain'), '');
});

const fixtureFiles = {
  '.gitignore': 'node_modules\n',
  'graphyard.json': readFileSync(new URL('../graphyard.json', import.meta.url), 'utf8'),
  'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'node build.js' } }),
  'package-lock.json': '{"lockfileVersion":3}\n',
  // With a `kill-build` marker the build child dies on a signal, as a host out of memory ends it.
  'build.js': "const { existsSync } = require('node:fs'); console.log('ENV:' + JSON.stringify({ keys: Object.keys(process.env), global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM, home: process.env.HOME, tmpdir: require('node:os').tmpdir(), tmpEntries: require('node:fs').readdirSync(require('node:os').tmpdir()), tmpVariables: [process.env.TMPDIR, process.env.TMP, process.env.TEMP], cwd: process.cwd() })); require('node:fs').writeFileSync(require('node:path').join(require('node:os').tmpdir(), 'build-scratch'), 'x'); if (existsSync('poison-root')) require('node:fs').writeFileSync(require('node:path').join(require('node:path').dirname(require('node:os').tmpdir()), 'package.json'), '{}'); if (existsSync('stick-tmp')) { const stuck = require('node:path').join(require('node:os').tmpdir(), 'stuck'); require('node:fs').mkdirSync(stuck); require('node:fs').writeFileSync(require('node:path').join(stuck, 'f'), 'x'); require('node:fs').chmodSync(stuck, 0o500); } if (existsSync('break-build')) { console.error('build broke'); process.exit(1); } if (existsSync('kill-build')) { console.error('build killed'); process.kill(process.pid, 'SIGKILL'); }\n",
  // The stand-in for scripts/ci-tests.mjs: `affected` answers the changed test files, or a full selection (every pre-merge
  // file, never a soak) when package.json changed.
  'scripts/ci-tests.mjs': "import { readdirSync } from 'node:fs'; const [command, ...files] = process.argv.slice(2); const suite = () => readdirSync('tests').filter(name => name.endsWith('.test.ts') && !name.startsWith('soak')).sort().map(name => 'tests/' + name);\n"
    + "if (files.includes('package.json')) { console.log('full: package.json changes the install'); console.log(suite().join('\\n')); } else { console.log('affected: selected'); for (const file of files) if (file.startsWith('tests/')) console.log(file); }\n",
  // The stand-in runner: it runs only the listed files and refuses to run without a list. It writes the real runner's
  // per-file records under --durations (a `bad` file fails), names the tree it ran in (`tree-marker`), and ends as a
  // runner that names no failing test does: with a `crash` file listed it prints every credential-shaped variable it sees and exits 3 after
  // every file passed, with a `killed` file listed a signal ends it. A `partial` file listed writes passing records for
  // every other file, prints a named failure for itself without a completion record, and exits 1 — as a runner that dies
  // mid-group after some files finished (GY-1548).
  'tests/helpers/run-tests.ts': "import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { homedir, tmpdir } from 'node:os'; import { dirname, join } from 'node:path'; const at = process.argv.indexOf('--files-from'); if (at < 0) { console.error('no --files-from: the runner would run every test file'); process.exit(2); } const files = readFileSync(process.argv[at + 1], 'utf8').split('\\n').filter(Boolean);\n"
    + "console.log('group: ' + files.length + ' file(s)' + (existsSync('tree-marker') ? ' in ' + readFileSync('tree-marker', 'utf8').trim() : ''));\n"
    + "const durations = process.argv.indexOf('--durations');\n"
    + "if (files.some(file => file.includes('partial'))) { const done = files.filter(file => !file.includes('partial')); for (const file of done) console.log('ok - ' + file); const failed = files.find(file => file.includes('partial')); console.log('not ok - ' + failed); console.log('  test at ' + failed + ':1:1'); if (durations >= 0) writeFileSync(process.argv[durations + 1], done.map(file => JSON.stringify({ file, durationMs: 1, passed: true })).join('\\n') + (done.length ? '\\n' : '')); process.exit(1); }\n"
    + "let shadowed = null; for (let dir = tmpdir(); process.env.LOOKUP_ROOT && dir.startsWith(process.env.LOOKUP_ROOT); dir = dirname(dir)) if (existsSync(join(dir, 'node_modules'))) { shadowed = join(dir, 'node_modules'); break; }\n"
    + "const bad = file => file.includes('bad') || (file.includes('lookup') && shadowed !== null);\n"
    + "for (const file of files) console.log((bad(file) ? 'not ok - ' : 'ok - ') + file + (file.includes('lookup') && shadowed ? ' — the upward lookup found ' + shadowed : ''));\n"
    + "if (durations >= 0) writeFileSync(process.argv[durations + 1], files.map(file => JSON.stringify({ file, durationMs: 1, passed: !bad(file) })).join('\\n') + '\\n');\n"
    + "if (files.some(file => file.includes('crash'))) { console.error('the runner process is leaving without a verdict'); console.error('credentials seen: ' + JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => /TOKEN|SECRET|SOCK|AUTH|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL/.test(name))))); process.exit(3); }\n"
    + "if (files.some(file => file.includes('killed'))) process.kill(process.pid, 'SIGKILL');\n"
    + "if (files.some(bad)) process.exit(1);\n",
};
const fixture = async () => {
  const repo = await repository(fixtureFiles);
  symlinkSync(installedModules, join(repo.root, 'node_modules'));
  await gitFor(repo.root)(['config', 'user.name', 'x']);
  return repo;
};
const trialOf = async (repo: Awaited<ReturnType<typeof fixture>>, head: string, changedFiles: string[], environment: NodeJS.ProcessEnv = { PATH: process.env.PATH! }, remove?: RunTrialInput['remove'], cpu?: RunTrialInput['cpu']) => {
  const merged = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base });
  assert.ok('mergeSha' in merged);
  const base = await temporaryDirectory('trial-merge-root', tmpdir());
  const result = await runTrial({ root: repo.root, base, mergeSha: merged.mergeSha, changedFiles, timeoutMs: 120_000, key: 'GY-9', environment, remove, ...(cpu ? { cpu } : {}) });
  return { result, base };
};

test('integration:trial-run-build-and-tests — the merge commit is checked out detached as a trial checkout, npm run build then the affected tests run, the verdict reports build, passed and failed files and the duration, and the checkout is removed pass or fail', async () => {
  assert.ok((checkoutKinds as readonly string[]).includes('trial'));
  const repo = await fixture();
  const good = await repo.commitOnBase({ 'src/a.ts': 'export {};\n', 'tests/a.test.ts': 'x\n' }, 'good head');
  const passing = await trialOf(repo, good, ['src/a.ts', 'tests/a.test.ts']);
  assert.equal(passing.result.build, 'pass', passing.result.logTail);
  assert.deepEqual(passing.result.tests, { passed: 1, failed: [], files: 1 }, passing.result.logTail);
  assert.ok(passing.result.durationMs >= 0 && passing.result.logTail.includes('ok - tests/a.test.ts'));
  assert.equal(existsSync(passing.base) ? readdirSync(passing.base).length : 0, 0, 'the trial checkout is removed after a pass');
  assert.equal(gitIn(repo.root, 'worktree', 'list').split('\n').length, 1, 'and its registration with it');

  const failing = await repo.commitOnBase({ 'tests/bad.test.ts': 'x\n', 'tests/ok.test.ts': 'x\n' }, 'failing head');
  const failed = await trialOf(repo, failing, ['tests/bad.test.ts', 'tests/ok.test.ts']);
  assert.equal(failed.result.build, 'pass');
  assert.deepEqual(failed.result.tests, { passed: 1, failed: ['tests/bad.test.ts'], files: 2 }, failed.result.logTail);
  assert.equal(existsSync(failed.base) ? readdirSync(failed.base).length : 0, 0, 'and after a test failure');

  const broken = await repo.commitOnBase({ 'break-build': '', 'tests/a.test.ts': 'x\n' }, 'breaks the build');
  const noBuild = await trialOf(repo, broken, ['tests/a.test.ts']);
  assert.equal(noBuild.result.build, 'fail');
  assert.deepEqual(noBuild.result.tests, { passed: 0, failed: [], files: 0 }, 'no test runs after a failed build');
  assert.match(noBuild.result.logTail, /build broke/);
  assert.equal(existsSync(noBuild.base) ? readdirSync(noBuild.base).length : 0, 0, 'and after a failed build');
});

test('integration:trial-run-build-and-tests — a full selection runs exactly the pre-merge files ci-tests lists, never the release-candidate suites, and the verdict counts the files that ran', async () => {
  const repo = await fixture();
  const suite = { 'tests/a.test.ts': 'x\n', 'tests/bad.test.ts': 'x\n', 'tests/soak-day.test.ts': 'x\n' };
  const full = await repo.commitOnBase({ ...suite, 'package.json': JSON.stringify({ name: 'fixture', version: '2', scripts: { build: 'node build.js' } }) }, 'install change');
  const listed = await trialOf(repo, full, ['package.json', 'tests/a.test.ts']);
  assert.equal(listed.result.build, 'pass', listed.result.logTail);
  assert.deepEqual(listed.result.tests, { passed: 1, failed: ['tests/bad.test.ts'], files: 2 }, listed.result.logTail);
  assert.match(listed.result.logTail, /--files-from/, 'the runner always gets the list');
  assert.ok(!listed.result.logTail.includes('ok - tests/soak-day.test.ts'), `the soak never runs in a trial:\n${listed.result.logTail}`);
  assert.equal(existsSync(listed.base) ? readdirSync(listed.base).length : 0, 0);
});

test('integration:trial-run-build-and-tests — a trial checkout that cannot be removed is reported: runTrial rejects with TrialCleanupError naming the directory and carrying the verdict it reached, or the failure it met', async () => {
  // Pin a healthy host: the reporting is this test's concern, and on a saturated one the real
  // monitor attributes the timed-out child below as the host's own overload (GY-3332), so the
  // message the assertions read would name host noise instead of the trial's timeout.
  let ticks = 0;
  const cpu: RunTrialInput['cpu'] = () => ({ total: ++ticks * 100, idle: ticks * 90, steal: 0, load: 0, at: ticks * 1000 });
  const repo = await fixture();
  const head = await repo.commitOnBase({ 'tests/a.test.ts': 'x\n' }, 'head');
  const stuck: RunTrialInput['remove'] = async () => { throw new Error('EBUSY: the checkout is in use'); };
  await assert.rejects(trialOf(repo, head, ['tests/a.test.ts'], { PATH: process.env.PATH! }, stuck, cpu), (error: unknown) =>
    error instanceof TrialCleanupError && error.directory.includes(sessionCheckoutName('trial', 'GY-9', '', '').replace(/-+$/, '-')) && /EBUSY/.test(error.message) && /answered build pass, 0 failing/.test(error.message)
    && error.verdict?.build === 'pass' && error.verdict.tests.files === 1);
  const broken = await repo.commitOnBase({ 'break-build': '' }, 'breaks the build');
  await assert.rejects(trialOf(repo, broken, [], { PATH: process.env.PATH! }, stuck, cpu), (error: unknown) => error instanceof TrialCleanupError && error.verdict?.build === 'fail');
  const run = ((command: string, args: string[], options: unknown) => {
    if (command === 'npm' && args[0] === 'run') throw Object.assign(new Error('killed'), { timedOut: true, stdout: '', stderr: '' });
    return defaultChildRun(command, args, options as never);
  }) as never;
  const merged = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base });
  assert.ok('mergeSha' in merged);
  await assert.rejects(runTrial({ root: repo.root, base: await temporaryDirectory('trial-merge-root', tmpdir()), mergeSha: merged.mergeSha, changedFiles: [], timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, run, remove: stuck, cpu }),
    (error: unknown) => error instanceof TrialCleanupError && error.verdict === null && /the trial itself failed: The trial timed out during its build/.test(error.message));
});

/** This repository's own trial: HEAD's tree with tests/ reduced to two fast, Postgres-free files, committed in a shared scratch clone that borrows this checkout's install. */
// GY-4118: its git work is asynchronous, as the cases run at once in one process and a synchronous clone stalls every other case's trial.
async function ownRepositoryTrial(keep: readonly string[], build?: string, files: Record<string, string> = {}) {
  const own = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const scratch = await temporaryDirectory('trial-merge-own', tmpdir());
  const root = join(scratch, 'repo');
  mkdirSync(root, { recursive: true });
  const git = async (args: string[], input?: string, cwd = root) =>
    String(await defaultChildRun('git', ['-C', cwd, ...args], { env: { ...process.env, ...identity, GIT_INDEX_FILE: join(scratch, 'index') }, ...(input !== undefined ? { input } : {}) })).trim();
  // GY-4570: share the object store via alternates instead of `git clone --shared`, which copies all refs (~12k refs in this repo),
  // and build the scratch commit in one `git fast-import` pass instead of per-file `hash-object`/`update-index` spawns.
  await git(['init', '-q']);
  const [common, head] = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir', 'HEAD'], undefined, own)).split('\n');
  writeFileSync(join(root, '.git', 'objects', 'info', 'alternates'), `${join(common, 'objects')}\n`);
  // Drop other tests and directories neither fast trial uses (docs/ holds multi-MB walkthrough videos) so checkout stays light (GY-4570).
  const dropped = (await git(['ls-tree', '--name-only', head, 'tests/'])).split('\n').filter(path => path.endsWith('.test.ts') && !keep.includes(path));
  const extraDirs = ['docs', 'e2e', 'web', 'browser-tests', 'verification', 'benchmarks', 'eval', 'examples', 'fixtures', 'tests/fixtures', 'tests/browser'];
  // With `build`, the scratch tree's package.json builds with that script instead of the repository's own; `files` are added as written.
  // Its kept tests are Postgres-free, so skip booting an embedded Postgres cluster inside the nested runner (GY-4570).
  files = { 'tests/helpers/postgres.ts': "export const startPostgres = async () => ({ url: 'postgres://unused', stop: async () => {} });\n", ...files };
  if (build) {
    const manifest = JSON.parse(readFileSync(join(own, 'package.json'), 'utf8'));
    files = { ...files, 'package.json': JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, build } }) };
  }
  const message = `Trial of ${keep.join(' and ')}`;
  const stream = [
    `commit refs/heads/trial\ncommitter Someone <someone@example.com> 0 +0000\ndata ${Buffer.byteLength(message)}\n${message}\nfrom ${head}\n`,
    ...[...dropped, ...extraDirs].map(path => `D ${path}\n`),
    ...Object.entries(files).map(([path, content]) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`),
    'done\n',
  ].join('');
  await git(['fast-import', '--quiet', '--done'], stream);
  const mergeSha = readFileSync(join(root, '.git', 'refs', 'heads', 'trial'), 'utf8').trim();
  // The scratch root is the coordinator checkout: its lockfile is the merge's, so the trial borrows its install.
  copyFileSync(join(own, 'package-lock.json'), join(root, 'package-lock.json'));
  symlinkSync(installedModules, join(root, 'node_modules'));
  return { root, base: join(scratch, 'root'), mergeSha, dropped: dropped.length };
}

test('integration:trial-hung-test-fails-fast — a hung file fails by name while a slow finishing file passes', async () => {
  const hung = 'tests/hung.test.ts', slow = 'tests/slow.test.ts';
  // The subject is the bound and its verdict, not this repository's own build: a trial host loaded
  // enough to run six trials spent most of this trial's deadline building the scratch tree, leaving
  // the runner this regression exercises too little of it (GY-3366's trial), so the build is stubbed
  // in-process (writing fresh dist stubs so run-tests.ts skips rebuilding dist/*.mjs, GY-4570).
  const trial = await ownRepositoryTrial([], 'node -e 0', {
    ...Object.fromEntries(['run-tests.ts', 'bounded-tests.mjs'].map(name => [`tests/helpers/${name}`, readFileSync(new URL(`./helpers/${name}`, import.meta.url), 'utf8')])),
    [hung]: "import { test } from 'node:test'; test('hung', async () => { await new Promise(() => { setInterval(() => {}, 1000); }); });\n",
    [slow]: "import { test } from 'node:test'; test('slow', async () => { await new Promise(resolve => setTimeout(resolve, 50)); });\n",
  });
  let testRuns = 0;
  const result = await runTrial({
    ...trial, changedFiles: [hung, slow],
    timeoutMs: 600_000, retries: 0, groupSize: 2, cores: 2,
    // This timeout is deliberate, even under real CPU load: keep its named verdict
    // instead of classifying it as host overload. CPU attribution has its own tests.
    cpu: () => null,
    run: async (command, args, options) => {
      if (command === 'npm' && args[0] === 'run' && args[1] === 'build' && options?.cwd) {
        mkdirSync(join(options.cwd, 'dist'), { recursive: true });
        for (const name of ['cli', 'server', 'watch', 'verify']) writeFileSync(join(options.cwd, 'dist', `${name}.mjs`), '');
        return '';
      }
      // The selection is not this regression's subject: the two fixtures are the selection, without this repository's import graph (GY-4118).
      if (args.some(arg => arg.endsWith('scripts/ci-tests.mjs'))) return `affected: selected\n${hung}\n${slow}\n`;
      if (args.includes('tests/helpers/run-tests.ts')) {
        testRuns++;
        assert.ok(args.includes('--file-timeout=300000'), 'production bounds each file at five minutes');
        // Keep the real timeout and named verdict, with 2.5 s for child startup on a
        // saturated host (GY-3715, GY-4570); the hung file holds the case for the whole bound (GY-4254).
        // The finishing fixture waits only 50 ms (GY-3386).
        args = args.map(arg => arg === '--file-timeout=300000' ? '--file-timeout=2500' : arg);
      }
      // This regression exercises test processes, not the separately tested container boundary.
      // All executed code belongs to this repository or the two fixtures above.
      return defaultChildRun(command, args, { ...options, wrapper: undefined });
    },
  });
  assert.equal(testRuns, 1, result.logTail);
  assert.equal(result.build, 'pass');
  assert.deepEqual(result.tests, { passed: 1, failed: [hung], files: 2 });
  // GY-3599: the hung file is the slowest, named for the Task page.
  assert.equal(result.slowest?.file, hung);
  assert.equal(result.runnerExit, 1);
  assert.match(result.logTail, /hung\.test\.ts/);
  // The file bound ended the hung file, not the overall deadline (which would leave no verdict):
  // no wall-clock limit here, so a hot or busy host cannot fail it (GY-3374).
  assert.match(result.logTail, /test file timed out after 2500ms/);
  assert.deepEqual(result.retried ?? [], [], 'a named failure is a verdict, not a no-verdict retry');
});

test('unit:trial-credential-free-runner-exits-zero — this repository\'s own two-file fast selection, built and run by the real runner in a credential-free scratch checkout through runTrial\'s environment (GH_CONFIG_DIR, GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK, GIT_SSH_COMMAND and every GRAPHYARD_*/HERDR_* variable removed, GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL=/dev/null), records no failed file and a runner exit code of 0 (GY-1549)', async () => {
  const keep = ['tests/stable-json.test.ts', 'tests/vite-config-loader.test.ts'];
  // The build is the repository's own CLI/server entrypoints without the type check (GY-3715) or the
  // dashboard Vite bundle (GY-4570), which neither fast test uses.
  const trial = await ownRepositoryTrial(keep, 'node bin/built-entry.mjs');
  assert.ok(trial.dropped > 100, `the scratch tree keeps only the two files (${trial.dropped} dropped)`);
  const planted: NodeJS.ProcessEnv = { ...process.env, GH_CONFIG_DIR: '/nowhere/gh', GH_TOKEN: 'gh-secret', GITHUB_TOKEN: 'github-secret', SSH_AUTH_SOCK: '/nowhere/agent.sock', GIT_SSH_COMMAND: 'ssh -i /nowhere/key', GRAPHYARD_TOKEN: 'mainworks-secret', HERDR_PANE_ID: 'p1', GIT_CONFIG_GLOBAL: '/nowhere/.gitconfig' };
  const environment = trialEnvironment(planted);
  for (const name of [...withheldTrialVariables, 'GRAPHYARD_TOKEN', 'GRAPHYARD_TEST_PORT', 'HERDR_PANE_ID']) assert.ok(!(name in environment), `${name} is withheld from the trial`);
  assert.deepEqual([environment.GIT_CONFIG_NOSYSTEM, environment.GIT_CONFIG_GLOBAL], ['1', '/dev/null']);
  // The runner changed, so the selection is the full pre-merge suite of the scratch tree: exactly the two files.
  const result = await runTrial({ root: trial.root, base: trial.base, mergeSha: trial.mergeSha, changedFiles: ['tests/helpers/run-tests.ts'], timeoutMs: 10 * 60_000, key: 'GY-1549', groupSize: 2, cores: 2, environment: planted });
  assert.equal(result.build, 'pass', result.logTail);
  assert.deepEqual(result.tests, { passed: 2, failed: [], files: 2 }, result.logTail);
  assert.equal(result.runnerExit, 0, result.logTail);
  assert.match(result.logTail, /run-tests\.ts --files-from/, 'the real runner ran the listed files');
  assert.equal(existsSync(trial.base) ? readdirSync(trial.base).length : 0, 0, 'the trial checkout is removed');
});

test('unit:trial-run-credential-free — the trial child sees none of GH_CONFIG_DIR, GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK, GIT_SSH_COMMAND, the host\'s TMPDIR, AWS_SECRET_ACCESS_KEY, NPM_TOKEN or any GRAPHYARD_*/HERDR_* variable, and git\'s global configuration is off', async () => {
  const planted: NodeJS.ProcessEnv = { PATH: process.env.PATH!, HOME: '/home/me', GH_CONFIG_DIR: '/home/me/.config/gh', GH_TOKEN: 'gh-secret', GITHUB_TOKEN: 'github-secret', SSH_AUTH_SOCK: '/run/agent.sock', GIT_SSH_COMMAND: 'ssh -i key',
    XDG_RUNTIME_DIR: '/run/user/1000', TMPDIR: '/var/tmp', TMP: '/var/tmp', TEMP: '/var/tmp', AWS_SECRET_ACCESS_KEY: 'aws-secret-key', NPM_TOKEN: 'npm-secret-token',
    GRAPHYARD_TOKEN: 'mainworks-secret', GRAPHYARD_URL: 'https://example.test', GRAPHYARD_TIMING_RECORD: '/tmp/record', HERDR_PANE_ID: 'p1', HERDR_SOCKET_PATH: '/run/herdr.sock', GIT_CONFIG_GLOBAL: '/home/me/.gitconfig', KEPT: 'yes' };
  const withheld = [...withheldTrialVariables, 'AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN', 'GRAPHYARD_TOKEN', 'GRAPHYARD_URL', 'GRAPHYARD_TIMING_RECORD', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH'];
  const environment = trialEnvironment(planted);
  for (const name of withheld) assert.ok(!(name in environment), `${name} is withheld`);
  assert.ok(credentialTrialVariable('AWS_SECRET_ACCESS_KEY') && credentialTrialVariable('NPM_TOKEN') && credentialTrialVariable('GH_TOKEN'));
  assert.ok(!credentialTrialVariable('PATH') && !credentialTrialVariable('KEPT') && !credentialTrialVariable('HOME'));
  assert.deepEqual([environment.KEPT, environment.XDG_RUNTIME_DIR, environment.HOME], ['yes', '/run/user/1000', '/home/me'], 'everything else, the home among it, stays');
  assert.equal(environment.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(environment.GIT_CONFIG_GLOBAL, '/dev/null');
  // And the child that runs the build sees exactly that, under the platform's temporary directory.
  const repo = await fixture();
  const head = await repo.commitOnBase({ 'src/a.ts': 'export {};\n' }, 'head');
  const { result } = await trialOf(repo, head, ['src/a.ts'], planted);
  const seen = JSON.parse(/ENV:(.*)/.exec(result.logTail)![1]!) as { keys: string[]; global: string; nosystem: string; home: string; tmpdir: string };
  // TMPDIR, TMP and TEMP reach the child only as the trial's own directory (GY-1565), never the host's value.
  for (const name of withheld.filter(name => !['TMPDIR', 'TMP', 'TEMP'].includes(name))) assert.ok(!seen.keys.includes(name), `the child saw ${name}`);
  assert.ok(seen.keys.includes('KEPT'));
  assert.deepEqual([seen.global, seen.nosystem], ['/dev/null', '1']);
  assert.equal(dirname(seen.home), dirname(seen.tmpdir), 'the fresh home uses the short temporary root, keeping nested socket paths bounded');
  assert.equal(existsSync(seen.home), false, 'the fresh home is removed with the trial');
  assert.notEqual(seen.home, '/home/me', 'the child\'s home is the trial\'s own fresh one (GY-2997)');
  assert.notEqual(seen.tmpdir, '/var/tmp', 'the host\'s TMPDIR is withheld (GY-1549); the trial\'s own replaces it (GY-1565)');
});

test('unit:trial-base-run-registry-files-pass — with a stray .git in each shared temporary root (/tmp and the coordinator\'s tmpdir, as this host has had since 2026-10-24 07:41Z), the trial\'s temporary directory is the suite\'s short durable root, never the session directory: the managed-root tmpdir the base fell back to is what failed main\'s own fifteen registry and confinement files on every merge-trial base run, its unix sockets past the kernel\'s 108-byte sun_path (listen EINVAL) and its launch lines past launchCommandLimit', async () => {
  // The durable fallback root is the suite's own durableTestTmpdir (tests/helpers/run-tests.ts): short, on disk, lookup-clean.
  assert.equal(durableTemporaryRoot('/home/me'), '/home/me/.gy/tmp');
  assert.deepEqual(trialTemporaryRoots('/var/tmp', '/home/me'), ['/tmp', '/var/tmp', '/home/me/.gy/tmp']);
  // Both shared roots poisoned by an empty .git each, exactly the host's state: the durable root is chosen, the session directory never.
  const sharedTmp = '/trial-shared/tmp', sharedVar = '/trial-shared/var';
  const home = await temporaryDirectory('h', '/tmp');
  const durable = durableTemporaryRoot(home);
  mkdirSync(durable, { recursive: true });
  const entries = new Set([sharedTmp, sharedVar, durable, join(sharedTmp, '.git'), join(sharedVar, '.git')]);
  const exists = (path: string) => entries.has(path);
  // This case asserts the poison fallback on a host whose every root is on disk; the real /tmp the
  // fixture builds its durable root under may itself be a tmpfs (the trial container's is), and the
  // volatility skip that would pass such a root over is the admission case's own concern (GY-3332).
  const onDisk = () => null;
  assert.equal(trialTemporaryRoot('/session', [sharedTmp, sharedVar, durable], exists, onDisk), durable, 'a poisoned shared pair falls through to the durable root');
  assert.equal(trialTemporaryRoot(durable, [sharedTmp, sharedVar, durable], exists, onDisk), durable, 'never the session directory while the durable root is clean');
  entries.add(join(home, '.git'));
  assert.equal(trialTemporaryRoot('/session', [sharedTmp, sharedVar, durable], exists, onDisk), '/session', 'an isolated HOME below a checkout is not a clean fallback');
  // Check the production short-root shape separately from the caller's arbitrary HOME length.
  const endpoint = join(durable, 'mainworks-keyring-probe-backoff-abcdefghij', 'graphyard-secrets-bus');
  assert.ok(endpoint.length <= 107, `the socket path stays inside the kernel's 108-byte sun_path (${endpoint.length} bytes)`);
  mkdirSync(dirname(endpoint), { recursive: true });
  const server = createServer();
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(endpoint, done); });
  await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
});

test('unit:trial-tmpdir-isolated — the trial child gets a fresh, empty, short temporary directory made for the trial in the first of /tmp and the coordinator\'s tmpdir that no stray node_modules, .git or package.json sits in or above, the filesystem root included, else the suite\'s short durable root (GY-2954), else its session directory, never the host\'s TMPDIR, so a fixture\'s upward lookup cannot resolve one; a root that gains one during the trial makes it no verdict; its checkout goes beside it only on durable storage with room; the directories are removed with the checkout, pass or fail, a read-only one included (GY-1565, GY-3343)', async () => {
  assert.deepEqual(trialTemporaryRoots('/var/tmp', '/home/me'), ['/tmp', '/var/tmp', '/home/me/.gy/tmp']);
  assert.deepEqual(trialTemporaryRoots('/tmp', '/home/me'), ['/tmp', '/home/me/.gy/tmp']);
  assert.deepEqual([...trialLookupEntries], ['node_modules', '.git', 'package.json']);
  assert.deepEqual(trialTemporaryVariables('/var/tmp/gy-tx'), { TMPDIR: '/var/tmp/gy-tx', TMP: '/var/tmp/gy-tx', TEMP: '/var/tmp/gy-tx', TURBO_CACHE_DIR: '/var/tmp/gy-tx/turbo' });
  // The filesystem root is inspected too: a container\'s /node_modules poisons /tmp and /var/tmp alike.
  for (const entry of trialLookupEntries) assert.equal(lookupPoisoned('/var/tmp', path => path === `/${entry}`), true, `a /${entry} poisons every candidate`);
  assert.equal(lookupPoisoned('/var/tmp', () => false), false);
  // The host's shared tmp, poisoned as vishrog's /tmp was: a dependency cache with no lockfile and an empty .git.
  const shared = await temporaryDirectory('trial-shared-tmp', tmpdir());
  mkdirSync(join(shared, 'node_modules', '.vite'), { recursive: true }); mkdirSync(join(shared, '.git'));
  const clean = await temporaryDirectory('trial-clean-tmp', tmpdir());
  for (const entry of trialLookupEntries) {
    const poisoned = await temporaryDirectory(`trial-poisoned-${entry.replace('.', '')}`, tmpdir());
    if (entry === 'package.json') writeFileSync(join(poisoned, entry), '{}\n'); else mkdirSync(join(poisoned, entry));
    mkdirSync(join(poisoned, 'a', 'b'), { recursive: true });
    assert.equal(lookupPoisoned(join(poisoned, 'a', 'b')), true, `a ${entry} above the directory poisons it`);
  }
  assert.equal(trialTemporaryRoot('/session', [join(clean, 'missing'), shared]), '/session', 'no clean root: the session directory');
  // The clean candidate is clean unless the host's own tmp above it is poisoned, as vishrog's is: then the session directory.
  const usable = !lookupPoisoned(clean);
  assert.equal(trialTemporaryRoot('/session', [shared, clean]), usable ? clean : '/session');
  // The checkout goes only where the managed worktree root\'s guard would let it: never a tmpfs, never a volume short of room,
  // and never a root a stray node_modules, .git or package.json sits in or above, durable or not.
  const near = await temporaryDirectory('trial-near-tmp', tmpdir());
  const durable: FilesystemProbe = async path => ({ probed: path, volatile: null, freeBytes: null });
  const memory: FilesystemProbe = async path => ({ probed: path, volatile: path === clean ? 'tmpfs' : null, freeBytes: null });
  const full: FilesystemProbe = async path => ({ probed: path, volatile: null, freeBytes: path === clean ? 1e6 : 1e12 });
  const tmpfs: FilesystemProbe = async path => ({ probed: path, volatile: 'tmpfs', freeBytes: null });
  assert.equal(await trialCheckoutRoot([clean, shared], 2e9, durable, []), usable ? clean : null);
  assert.equal(await trialCheckoutRoot([shared, clean], 2e9, durable, []), usable ? clean : null, 'a poisoned root is passed over though it is durable with room');
  assert.equal(await trialCheckoutRoot([shared], 2e9, durable, []), null, 'a durable host /tmp holding a stray node_modules: the checkout stays in the managed session directory');
  assert.equal(await trialCheckoutRoot([clean, near, shared], 2e9, memory, []), usable ? near : null, 'a tmpfs is passed over');
  assert.equal(await trialCheckoutRoot([clean, near, shared], 2e9, full, []), usable ? near : null, 'so is a volume below the minimum free');
  assert.equal(await trialCheckoutRoot([clean, shared], 2e9, memory, []), null, 'none: the checkout stays in the managed session directory');
  const host: NodeJS.ProcessEnv = { PATH: process.env.PATH!, TMPDIR: shared, TMP: shared, TEMP: shared };
  const repo = await fixture();
  const seen = (logTail: string) => JSON.parse(/ENV:(.*)/.exec(logTail)![1]!) as { tmpdir: string; tmpEntries: string[]; tmpVariables: string[]; cwd: string };
  const trial = async (files: Record<string, string>, changed: string[], label: string, options: Partial<RunTrialInput> = {}) => {
    const head = await repo.commitOnBase(files, label);
    const merged = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base });
    assert.ok('mergeSha' in merged);
    const base = await temporaryDirectory('trial-merge-root', tmpdir());
    return { base, run: () => runTrial({ root: repo.root, base, mergeSha: merged.mergeSha, changedFiles: changed, timeoutMs: 120_000, key: 'GY-9', environment: host, temporaryRoots: [shared, clean], checkoutRoots: [shared, clean], probe: durable, ...options }) };
  };
  const directories: string[] = [];
  for (const [files, changed, outcome, probe] of [
    [{ 'tests/a.test.ts': 'x\n' }, ['tests/a.test.ts'], 'pass', durable],
    [{ 'tests/bad.test.ts': 'x\n' }, ['tests/bad.test.ts'], 'test failure', durable],
    [{ 'break-build': '', 'tests/a.test.ts': 'x\n' }, ['tests/a.test.ts'], 'failed build', durable],
    [{ 'tests/a.test.ts': 'x\n', 'memory.txt': '\n' }, ['tests/a.test.ts'], 'pass with a memory-backed tmp', tmpfs],
  ] as const) {
    const { base, run } = await trial(files, [...changed], outcome, { probe });
    const result = await run();
    const child = seen(result.logTail);
    assert.ok(!child.tmpdir.startsWith(`${shared}/`), `the ${outcome} trial never runs in the poisoned tmp`);
    assert.ok(child.tmpdir.startsWith(usable ? `${clean}/${trialTemporaryPrefix}` : `${base}/`), `its tmpdir is made for it in the clean root: ${child.tmpdir}`);
    assert.deepEqual(child.tmpVariables, [child.tmpdir, child.tmpdir, child.tmpdir], 'TMPDIR, TMP and TEMP all name it');
    // Its checkout is short beside it on durable storage, as CI's is, so no launch line the suite types outgrows its bound, never in the
    // poisoned root though it is durable; else the session's own.
    assert.ok(!child.cwd.startsWith(`${shared}/`), `the ${outcome} trial's checkout is never made in the poisoned tmp`);
    const near = probe === durable && usable ? `${clean}/${trialCheckoutPrefix}` : `${base}/`;
    assert.ok(child.cwd.startsWith(near) && child.cwd.endsWith('/checkout'), `its checkout is made in ${near}: ${child.cwd}`);
    // When the host allocations live under /tmp, bubblewrap also creates their
    // mount points in its private /tmp. None is an upward-lookup poison entry.
    const namespaceEntries = ['node-compile-cache', 'home', 'runtime', basename(repo.root), basename(base)];
    assert.deepEqual(child.tmpEntries.filter(entry => !namespaceEntries.includes(entry)), [], 'only namespace scratch and allocated mount points exist when the suite starts: no node_modules, no .git');
    assert.equal(existsSync(child.tmpdir), false, `it is removed with the checkout after a ${outcome}`);
    assert.equal(existsSync(tempOwnerMarker(child.tmpdir)), false, `its owner marker goes with it after a ${outcome}`);
    assert.equal(existsSync(child.cwd), false, `the checkout goes with it after a ${outcome}`);
    assert.equal(existsSync(base) ? readdirSync(base).length : 0, 0);
    directories.push(child.tmpdir);
  }
  assert.equal(new Set(directories).size, directories.length, 'every trial gets a fresh directory');
  assert.deepEqual(readdirSync(shared).sort(), ['.git', 'node_modules'], 'the host\'s tmp is left as it was');
  assert.deepEqual(readdirSync(clean), [], 'and nothing of the trials is left in the clean root');
  if (usable) {
    // The candidate sees a private parent. A write there cannot poison the
    // host's lookup root, even when it succeeds in private temporary scratch.
    const denied = await trial({ 'tests/a.test.ts': 'x\n', 'poison-root': '' }, ['tests/a.test.ts'], 'cannot poison its root');
    const refused = await denied.run();
    // A parent under private /tmp is writable; other private-root ancestors
    // are read-only. Both keep the host parent unchanged.
    if (refused.build === 'fail') assert.match(refused.logTail, /EROFS|Read-only file system/);
    assert.deepEqual(readdirSync(clean), [], 'the ungranted parent stays unchanged');
    // A separate host process could still contaminate the parent during a trial. Inject that
    // host write outside the child wrapper; the guard must return no verdict and clean up.
    const poisoning = await trial({ 'tests/a.test.ts': 'x\n' }, ['tests/a.test.ts'], 'host poisons its root', { retries: 0, run: async (command, args, options) => {
      const output = await defaultChildRun(command, args, options);
      if (command === 'npm' && args.join(' ') === 'run build') writeFileSync(join(clean, 'package.json'), '{}');
      return output;
    } });
    await assert.rejects(poisoning.run(), (error: unknown) => error instanceof TrialEnvironmentError && error.root === clean && /gained a node_modules, \.git or package\.json/.test(error.message));
    assert.deepEqual(readdirSync(clean), ['package.json'], 'its directories are removed all the same');
    rmSync(join(clean, 'package.json'));
  }
  if (usable) {
    // GY-3343: a temporary directory the build left read-only goes all the same, and the trial reports no leftover.
    const sticking = await trial({ 'tests/a.test.ts': 'x\n', 'stick-tmp': '' }, ['tests/a.test.ts'], 'read-only tmp');
    const verdict = await sticking.run();
    assert.equal(verdict.build, 'pass', verdict.logTail);
    assert.deepEqual(readdirSync(clean), [], 'the read-only temporary directory is removed');
    assert.equal(existsSync(sticking.base) ? readdirSync(sticking.base).length : 0, 0, 'the session directory goes');
  }
});

test('integration:shadow-trial-stable-green — three consecutive trials of one head, on a host whose shared tmp holds a stray node_modules, pass every time: a test whose upward lookup from its tmpdir would resolve that node_modules (as tests/worktree-reclaim.test.ts did on vishrog) runs under the trial\'s own tmpdir and never sees it, while the shared tmp stays dirty (GY-1565)', async () => {
  // The host: its shared tmp poisoned as vishrog's /tmp is, a persistent tmp beside it, and the managed worktree root.
  const host = await temporaryDirectory('trial-stable-host', tmpdir());
  const shared = join(host, 'tmp'), persistent = join(host, 'var-tmp');
  mkdirSync(join(shared, 'node_modules', '.vite'), { recursive: true }); mkdirSync(join(shared, '.git')); mkdirSync(persistent);
  const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH!, TMPDIR: shared, TMP: shared, TEMP: shared, LOOKUP_ROOT: host };
  const repo = await fixture();
  const head = await repo.commitOnBase({ 'src/a.ts': 'export {};\n', 'tests/lookup.test.ts': 'x\n', 'tests/ok.test.ts': 'x\n' }, 'one submitted head');
  const merged = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base });
  assert.ok('mergeSha' in merged);
  // The stand-in lookup does detect the contamination: run as the trial ran before GY-1565, with the host's shared tmp as
  // the platform's own, it fails as the GY-1535 trials did.
  const list = join(host, 'lookup.txt'); writeFileSync(list, 'tests/lookup.test.ts\n');
  assert.throws(() => execFileSync('node', ['tests/helpers/run-tests.ts', '--files-from', list], { cwd: repo.root, env: { ...trialEnvironment(environment), TMPDIR: shared }, encoding: 'utf8', stdio: 'pipe' }),
    (error: { stdout?: string }) => /not ok - tests\/lookup\.test\.ts — the upward lookup found .*\/tmp\/node_modules/.test(String(error.stdout)), 'under the shared tmp the lookup resolves the stray node_modules');
  for (const attempt of [1, 2, 3]) {
    const base = join(host, `worktrees-${attempt}`);
    const result = await runTrial({ root: repo.root, base, mergeSha: merged.mergeSha, changedFiles: ['tests/lookup.test.ts', 'tests/ok.test.ts'], timeoutMs: 120_000, key: 'GY-1535', environment, temporaryRoots: [shared, persistent], checkoutRoots: [shared, persistent] });
    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual(result.tests, { passed: 2, failed: [], files: 2 }, `trial ${attempt} has no shadow-only-fail from the contamination: ${result.logTail}`);
    assert.equal(result.runnerExit, 0);
    assert.doesNotMatch(result.logTail, /the upward lookup found/);
  }
  assert.deepEqual(readdirSync(shared).sort(), ['.git', 'node_modules'], 'the shared tmp stays dirty throughout');
});

test('integration:trial-run-build-and-tests — a merge that changes the lockfile installs its own dependencies with npm ci, and one that leaves it alone reuses the coordinator\'s install', async () => {
  const repo = await fixture();
  const same = await repo.commitOnBase({ 'src/a.ts': 'export {};\n' }, 'no dependency change');
  const changed = await repo.commitOnBase({ 'package-lock.json': '{"lockfileVersion":3,"packages":{"x":{}}}\n' }, 'new lockfile');
  const commands: string[] = [];
  const run = ((command: string, args: string[], options: { cwd?: string }) => {
    commands.push(`${command} ${args[0]}`);
    if (command === 'npm' && args[0] === 'ci') { assert.ok(!existsSync(join(options.cwd!, 'node_modules')), 'npm ci installs into a checkout holding no borrowed install'); return 'installed'; }
    return defaultChildRun(command, args, options as never);
  }) as never;
  for (const head of [same, changed]) {
    const merged = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base });
    assert.ok('mergeSha' in merged);
    const base = await temporaryDirectory('trial-merge-root', tmpdir());
    const result = await runTrial({ root: repo.root, base, mergeSha: merged.mergeSha, changedFiles: [], timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, run });
    assert.equal(result.build, 'pass', result.logTail);
  }
  assert.equal(commands.filter(command => command === 'npm ci').length, 1, 'only the changed lockfile installs');
});

test('integration:trial-run-build-and-tests — a trial that outruns its time budget is no verdict: runTrial rejects with TrialTimeoutError naming the phase, and the checkout is still removed', async () => {
  // Pin a healthy host: this checks the deadline itself, not overload attribution.
  let ticks = 0;
  const cpu = () => ({ total: ++ticks * 100, idle: ticks * 90, steal: 0, load: 0, at: ticks * 1000 });
  const repo = await fixture();
  const head = await repo.commitOnBase({ 'src/a.ts': 'export {};\n' }, 'slow head');
  const merged = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base });
  assert.ok('mergeSha' in merged);
  const base = await temporaryDirectory('trial-merge-root', tmpdir());
  // The build child is killed at the deadline, as the child runner reports it.
  const run = ((command: string, args: string[], options: unknown) => {
    if (command === 'npm' && args[0] === 'run') throw Object.assign(new Error('npm run build did not finish within 1000ms and was killed'), { timedOut: true, stdout: 'building…', stderr: '' });
    return defaultChildRun(command, args, options as never);
  }) as never;
  await assert.rejects(runTrial({ cpu, root: repo.root, base, mergeSha: merged.mergeSha, changedFiles: ['src/a.ts'], timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, run }),
    (error: unknown) => error instanceof TrialTimeoutError && error.phase === 'build' && /timed out during its build/.test(error.message) && error.logTail.includes('building…'));
  assert.equal(existsSync(base) ? readdirSync(base).length : 0, 0, 'the trial checkout is removed after a timeout');
  assert.equal(gitIn(repo.root, 'worktree', 'list').split('\n').length, 1);
  // A deadline that passed while a child ran to completion ends the trial the same way.
  let clock = 0;
  const slow = ((command: string, args: string[], options: unknown) => { if (command === 'npm' && args[0] === 'run') clock += 200_000; return defaultChildRun(command, args, options as never); }) as never;
  await assert.rejects(runTrial({ cpu, root: repo.root, base, mergeSha: merged.mergeSha, changedFiles: ['src/a.ts'], timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, run: slow, now: () => clock }),
    (error: unknown) => error instanceof TrialTimeoutError && error.phase === 'build' && error.durationMs === 200_000);
  assert.equal(existsSync(base) ? readdirSync(base).length : 0, 0);
});

// ——— GY-1548: a runner exit that names no failing test is a runner failure, never a failing verdict; the selection runs in bounded groups. ———
const mergeOf = async (repo: Awaited<ReturnType<typeof fixture>>, head: string) => { const merged = await trialMerge(gitFor(repo.root), { head, baseTip: repo.base }); assert.ok('mergeSha' in merged); return merged.mergeSha; };
const planted: NodeJS.ProcessEnv = { PATH: process.env.PATH!, GH_TOKEN: 'gh-secret-token', GITHUB_TOKEN: 'github-secret-token', GRAPHYARD_TOKEN: 'mainworks-secret-token', SSH_AUTH_SOCK: '/nowhere/agent.sock', AWS_SECRET_ACCESS_KEY: 'aws-secret-access-key', NPM_TOKEN: 'npm-registry-token' };
const secrets = ['gh-secret-token', 'github-secret-token', 'mainworks-secret-token', '/nowhere/agent.sock', 'aws-secret-access-key', 'npm-registry-token'];

test('integration:shadow-trial-failure-diagnostics — a runner that exits non-zero naming a failing file is a failing verdict with the exit, the group and the files; one that exits non-zero or on a signal naming none (every record passed) rejects with TrialRunnerError carrying the phase, status or signal, the group\'s files and how many finished, a bounded credential-free output tail and the trial merge sha, as does a build a signal ended; a partial-record run that prints a named failure is still a failing verdict; and the loop records a runner exit against head, base tip and merge sha, retried twice then given up under one attention line, never as a verdict', async () => {
  const repo = await fixture();
  // GY-4254: the commits and merges are made one after another in the fixture's worktree, then the seven trials run at once.
  // A named failing test file: the merge's, so a failing verdict, with how the runner ended beside it.
  const named = await mergeOf(repo, await repo.commitOnBase({ 'tests/bad.test.ts': 'x\n', 'tests/ok.test.ts': 'x\n' }, 'named failure'));
  const partial = await mergeOf(repo, await repo.commitOnBase({ 'tests/ok.test.ts': 'x\n', 'tests/partial.test.ts': 'x\n' }, 'partial records'));
  const crashedMerge = await mergeOf(repo, await repo.commitOnBase({ 'tests/crash.test.ts': 'x\n', 'tests/ok.test.ts': 'x\n' }, 'runner exit')), crashedBase = await temporaryDirectory('trial-merge-root', tmpdir());
  const killed = await mergeOf(repo, await repo.commitOnBase({ 'tests/killed.test.ts': 'x\n' }, 'runner killed'));
  const buildKilled = await mergeOf(repo, await repo.commitOnBase({ 'kill-build': '', 'tests/ok.test.ts': 'x\n' }, 'build killed'));
  const buildBroken = await mergeOf(repo, await repo.commitOnBase({ 'break-build': '', 'tests/ok.test.ts': 'x\n' }, 'build broken'));
  const root = () => temporaryDirectory('trial-merge-root', tmpdir());
  const npmReportsKill = ((command: string, args: string[], options: unknown) => {
    if (command === 'npm' && args[0] === 'run') throw Object.assign(new Error('Command failed: npm run build'), { status: 137, signal: null, stdout: '', stderr: 'build killed\n' });
    return defaultChildRun(command, args, options as never);
  }) as never;
  await Promise.all([
    (async () => {
      const verdict = await runTrial({ root: repo.root, base: await root(), mergeSha: named, changedFiles: ['tests/bad.test.ts', 'tests/ok.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, groupSize: 2, environment: planted });
      assert.deepEqual([verdict.build, verdict.tests, verdict.runnerExit], ['pass', { passed: 1, failed: ['tests/bad.test.ts'], files: 2 }, 1], verdict.logTail);
      assert.deepEqual(verdict.groups, [{ files: ['tests/bad.test.ts', 'tests/ok.test.ts'], status: 1, signal: null, failed: ['tests/bad.test.ts'] }], 'the group record names the failing file and the exit status');
    })(),
    // A partial-record run: one file finished (passing record), another printed a named failure without a completion record — still the merge's failing verdict, never a runner retry.
    (async () => {
      const partialVerdict = await runTrial({ root: repo.root, base: await root(), mergeSha: partial, changedFiles: ['tests/ok.test.ts', 'tests/partial.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, groupSize: 2, environment: planted });
      assert.deepEqual([partialVerdict.build, partialVerdict.tests, partialVerdict.runnerExit], ['pass', { passed: 1, failed: ['tests/partial.test.ts'], files: 2 }, 1], partialVerdict.logTail);
      assert.deepEqual(partialVerdict.groups, [{ files: ['tests/ok.test.ts', 'tests/partial.test.ts'], status: 1, signal: null, failed: ['tests/partial.test.ts'] }], 'the log names the failing file when records do not');
    })(),
    // A runner that exits 3 after every file passed, records and all: no test is named, so no verdict; the record says how it ended and holds no credential.
    (async () => {
      await assert.rejects(runTrial({ root: repo.root, base: crashedBase, mergeSha: crashedMerge, changedFiles: ['tests/crash.test.ts', 'tests/ok.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, groupSize: 2, environment: planted }), (error: unknown) => {
        assert.ok(error instanceof TrialRunnerError, String(error));
        assert.deepEqual([error.phase, error.status, error.signal, error.files, error.finished, error.mergeSha], ['tests', 3, null, ['tests/crash.test.ts', 'tests/ok.test.ts'], 2, crashedMerge]);
        assert.match(error.message, /tests runner exited \(status 3\) naming no failing test; 2 of its 2 file\(s\) finished/);
        assert.ok(error.outputTail.length <= runnerDiagnosticTailLength && error.outputTail.includes('the runner process is leaving without a verdict') && error.outputTail.includes('[exit status 3]'), error.outputTail);
        assert.ok(error.outputTail.includes('credentials seen: {'), 'the child printed every credential-shaped variable it saw into the tail');
        for (const secret of secrets) assert.ok(!error.outputTail.includes(secret) && !error.message.includes(secret), `the record carries ${secret}`);
        assert.ok(error.durationMs >= 0);
        return true;
      });
      assert.equal(existsSync(crashedBase) ? readdirSync(crashedBase).length : 0, 0, 'the trial checkout is removed after a runner failure');
    })(),
    // A signal that ends the runner, as the output cap or the OOM killer does, is the same: the signal is recorded, not a status.
    (async () => assert.rejects(runTrial({ root: repo.root, base: await root(), mergeSha: killed, changedFiles: ['tests/killed.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, environment: planted }),
      (error: unknown) => error instanceof TrialRunnerError && error.phase === 'tests' && error.status === null && error.signal === 'SIGKILL' && error.outputTail.includes('[exit signal SIGKILL]') && error.files.length === 1))(),
    // A build child a signal ended measures the host too; npm often reports that as status 137 with no signal field — still a runner failure. One that exits non-zero without a signal is still the merge's failed build.
    (async () => assert.rejects(runTrial({ root: repo.root, base: await root(), mergeSha: buildKilled, changedFiles: ['tests/ok.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, environment: planted }),
      (error: unknown) => error instanceof TrialRunnerError && error.phase === 'build' && error.signal === 'SIGKILL' && error.files.length === 0 && error.outputTail.includes('build killed')))(),
    (async () => assert.rejects(runTrial({ root: repo.root, base: await root(), mergeSha: buildKilled, changedFiles: ['tests/ok.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, environment: planted, run: npmReportsKill }),
      (error: unknown) => error instanceof TrialRunnerError && error.phase === 'build' && error.signal === 'SIGKILL' && error.status === null && error.outputTail.includes('build killed')))(),
    (async () => assert.equal((await runTrial({ root: repo.root, base: await root(), mergeSha: buildBroken, changedFiles: ['tests/ok.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, environment: planted })).build, 'fail'))(),
  ]);

});

test('integration:trial-run-build-and-tests — the trial reads package.json and scripts/ci-tests.mjs from the merge commit: only a listing that answers without them skips install, build and selection, and a probe git cannot answer is a runner failure, never a passing trial with zero checks (GY-1675)', async () => {
  const repo = await fixture();
  // A merge that holds neither file installs, builds and selects nothing: a passing trial of no tests.
  const bare = gitIn(repo.root, 'commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', 'a merge of no Node package');
  const absent = await runTrial({ root: repo.root, base: await temporaryDirectory('trial-merge-root', tmpdir()), mergeSha: bare, changedFiles: ['README.md'], timeoutMs: 120_000, key: 'GY-9', cores: 2, environment: { PATH: process.env.PATH! } });
  assert.equal(absent.build, 'pass'); assert.deepEqual(absent.tests, { passed: 0, failed: [], files: 0 });
  // A probe that fails — an object store git cannot read — rejects as a runner failure naming the path, and the checkout still goes.
  const head = await repo.commitOnBase({ 'tests/bad.test.ts': 'x\n' }, 'head with a failing test');
  const unreadable = ((command: string, args: string[], options: unknown) => {
    if (command === 'git' && (args[2] === 'cat-file' || args[2] === 'ls-tree')) throw Object.assign(new Error('Command failed: git ' + args[2]), { status: 128, signal: null, stdout: '', stderr: 'fatal: unable to read tree\n' });
    return defaultChildRun(command, args, options as never);
  }) as never;
  const base = await temporaryDirectory('trial-merge-root', tmpdir());
  await assert.rejects(runTrial({ root: repo.root, base, mergeSha: await mergeOf(repo, head), changedFiles: ['tests/bad.test.ts'], timeoutMs: 120_000, key: 'GY-9', cores: 2, environment: { PATH: process.env.PATH! }, run: unreadable }),
    (error: unknown) => error instanceof TrialRunnerError && error.phase === 'install' && error.status === 128 && /unable to read tree/.test(error.outputTail) && /could not read package\.json/.test(error.outputTail));
  assert.equal(existsSync(base) ? readdirSync(base).length : 0, 0, 'the trial checkout is removed after a probe failure');
});

test('integration:shadow-trial-bounded-test-groups — the selection runs in groups of at most trialTestGroupSize files, each its own runner process over the exact trial merge tree, every file once and in order; a failing group names its files, whether a record names the failing test or the runner exited naming none; and the real pre-merge suite never fits one group', async () => {
  const repo = await fixture();
  const suite = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`tests/t${index}.test.ts`, 'x\n']));
  const files = Object.keys(suite).sort();
  // Eight passing files in groups of three: three runner processes, each in the merge's tree (the head adds the marker), together exactly the selection.
  const head = await repo.commitOnBase({ ...suite, 'tree-marker': 'merge-of-head\n' }, 'eight files');
  const base = await temporaryDirectory('trial-merge-root', tmpdir());
  const result = await runTrial({ root: repo.root, base, mergeSha: await mergeOf(repo, head), changedFiles: files, timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, groupSize: 3 });
  assert.deepEqual(result.tests, { passed: 8, failed: [], files: 8 }, result.logTail);
  assert.deepEqual(result.groups?.map(group => group.files), [files.slice(0, 3), files.slice(3, 6), files.slice(6)], 'every file runs once, in the selection\'s order, at most three to a process');
  assert.equal(result.logTail.match(/run-tests\.ts --files-from \S+tests-\d\.txt --durations \S+tests-\d\.jsonl/g)?.length, 3, 'three runner processes, each with its own list and records');
  assert.equal(result.logTail.match(/^group: \d file\(s\) in merge-of-head$/gm)?.length, 3, `every group ran the trial merge tree:\n${result.logTail}`);
  assert.deepEqual([result.runnerExit, result.groups?.every(group => group.status === 0 && group.signal === null)], [0, true]);
  assert.equal(existsSync(base) ? readdirSync(base).length : 0, 0, 'the checkout is removed');
  // GY-4254: the three heads are committed and merged one after another, then their trials run at once, each in its own scratch root.
  // A failing test in the second group: the verdict names the file, and the group record says which process failed.
  const named = await mergeOf(repo, await repo.commitOnBase({ ...suite, 'tests/t4bad.test.ts': 'x\n' }, 'one failing file'));
  const namedFiles = [...files, 'tests/t4bad.test.ts'].sort();
  // A runner exit naming no test in the second group, with a named failure in the third: the named failure is the verdict, the exit rides along in the group record.
  const mixed = await mergeOf(repo, await repo.commitOnBase({ ...suite, 'tests/t4crash.test.ts': 'x\n', 'tests/t9bad.test.ts': 'x\n' }, 'a crash and a failure'));
  const mixedFiles = [...files, 'tests/t4crash.test.ts', 'tests/t9bad.test.ts'].sort();
  // The same exit with no failing test named anywhere: a runner failure naming exactly the group's files.
  const crashOnly = await mergeOf(repo, await repo.commitOnBase({ ...suite, 'tests/crash.test.ts': 'x\n' }, 'a crash'));
  const crashFiles = [...files, 'tests/crash.test.ts'].sort();
  const root = () => temporaryDirectory('trial-merge-root', tmpdir());
  await Promise.all([
    (async () => {
      const failing = await runTrial({ root: repo.root, base: await root(), mergeSha: named, changedFiles: namedFiles, timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, groupSize: 3 });
      assert.deepEqual([failing.tests, failing.runnerExit], [{ passed: 8, failed: ['tests/t4bad.test.ts'], files: 9 }, 1]);
      assert.deepEqual(failing.groups?.map(group => [group.files.length, group.status, group.failed]), [[3, 0, []], [3, 1, ['tests/t4bad.test.ts']], [3, 0, []]], 'the failing group is the one holding the file');
    })(),
    (async () => {
      const both = await runTrial({ root: repo.root, base: await root(), mergeSha: mixed, changedFiles: mixedFiles, timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, groupSize: 3 });
      assert.deepEqual(both.tests.failed, ['tests/t9bad.test.ts'], 'a named failing test stays the verdict');
      assert.deepEqual(both.groups?.map(group => [group.status, group.failed]), [[0, []], [3, []], [0, []], [1, ['tests/t9bad.test.ts']]], both.logTail);
    })(),
    (async () => assert.rejects(runTrial({ root: repo.root, base: await root(), mergeSha: crashOnly, changedFiles: crashFiles, timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, groupSize: 3 }),
      (error: unknown) => error instanceof TrialRunnerError && error.status === 3 && error.files.length === 3 && error.files.includes('tests/crash.test.ts') && error.finished === 3))(),
  ]);
  // The bound itself: this repository's pre-merge suite, as scripts/ci-tests.mjs selects it, never runs in one process.
  const suiteFiles = listTestFiles();
  const groups = groupTestFiles(suiteFiles);
  assert.ok(suiteFiles.length > 300 && groups.length >= Math.ceil(suiteFiles.length / trialTestGroupSize) && groups.length > 1, `${suiteFiles.length} files run in ${groups.length} groups`);
  assert.ok(groups.every(group => group.length <= trialTestGroupSize && group.length > 0));
  assert.deepEqual(groups.flat(), suiteFiles, 'every selected file, once, in order');
  assert.deepEqual([groupTestFiles([]), groupTestFiles(['a'], 0)], [[], [['a']]], 'an empty selection has no group; a bound under one is one');
  assert.equal(trialTestGroupSize, 40);
});

test('unit:trial-checkout-outside-temp — with /tmp a tmpfs and the process tmpdir /var/tmp, the trial checkout root chosen is a short folder on disk in the home, made on demand, under none of /tmp, /var/tmp or the tmpdir, with no TMPDIR override; a checkout a crashed trial left there is taken back (GY-2020)', async () => {
  // The suite treats any checkout under /tmp or /var/tmp as a test fixture, so the temporary roots are never checkout roots.
  const excluded = trialExcludedRoots('/var/tmp', '/home/me');
  assert.deepEqual(excluded, ['/tmp', '/var/tmp', '/home/me/.gy/tmp']);
  assert.deepEqual(trialExcludedRoots('/tmp', '/home/me'), ['/tmp', '/var/tmp', '/home/me/.gy/tmp']);
  const memoryTmp: FilesystemProbe = async path => ({ probed: path, volatile: path === '/tmp' || path.startsWith('/tmp/') ? 'tmpfs' : null, freeBytes: 1e12 });
  assert.equal(await trialCheckoutRoot(trialTemporaryRoots('/var/tmp', '/home/me'), 2e9, memoryTmp, excluded), null, 'the durable /var/tmp and the durable suite root are passed over: no trial checkout lands in a temporary root');
  const home = await temporaryDirectory('gy-trial-home', tmpdir());
  const [trials] = trialCheckoutRoots(home);
  assert.equal(trials, join(home, '.gy', 'trials'));
  assert.equal(existsSync(trials!), false);
  // Model this host's temporary roots inside the owned home instead of writing into the caller's HOME.
  const fixtureExcluded = [join(home, 'tmp'), join(home, 'var-tmp'), durableTemporaryRoot(home)];
  const fixtureDisk: FilesystemProbe = async path => ({ probed: path, volatile: null, freeBytes: 1e12 });
  const chosen = await trialCheckoutRoot([...fixtureExcluded, trials!], 2e9, fixtureDisk, fixtureExcluded);
  const outside = (path: string) => fixtureExcluded.every(root => path !== root && !path.startsWith(`${root}/`));
  // A home with a stray package.json, .git or node_modules above it falls back to the session directory instead.
  assert.equal(chosen, lookupPoisoned(home) ? null : trials, 'the home\'s own trials folder is chosen');
  if (chosen) { assert.ok(outside(chosen), `${chosen} is under no temporary root`); assert.ok(existsSync(chosen), 'it is made on demand'); }
  const onlyMemory: FilesystemProbe = async path => ({ probed: path, volatile: 'tmpfs', freeBytes: null });
  assert.equal(await trialCheckoutRoot([trials!], 2e9, onlyMemory, excluded), null, 'a memory-backed home: the managed session directory');
  // A crashed trial's checkout, its owner marker naming a process that is gone, is taken back; a live one is kept.
  mkdirSync(trials!, { recursive: true });
  const crashed = join(trials!, `${trialCheckoutPrefix}crashed`), live = join(trials!, `${trialCheckoutPrefix}live`);
  mkdirSync(join(crashed, 'checkout'), { recursive: true }); mkdirSync(live);
  await writeTempOwner(live);
  writeFileSync(tempOwnerMarker(crashed), `${JSON.stringify({ pid: 2 ** 22 + 7, startedAt: 1, pidNamespace: processPidNamespace(), at: '' })}\n`);
  assert.deepEqual(await reclaimTrialCheckouts(trials!), [crashed]);
  assert.deepEqual([existsSync(crashed), existsSync(tempOwnerMarker(crashed)), existsSync(live)], [false, false, true]);
});

// Alone, before the concurrent suite: its 100 ms window judges a choice made on an idle host.
/**
 * A reclamation the test releases by hand, and a signal for the moment the choice awaits it. The choice is judged by
 * which comes first — its answer or its wait on the reclamation — never by a timer: under a loaded merge trial the
 * choice's own mkdir outran the 100 ms the check once raced it against (GY-3927).
 */
function gatedReclaim(trials: string) {
  let releaseReclaim = () => {}, reclaimSettled: Promise<string[]> = Promise.resolve([]), awaitedReclaim = () => {};
  const reclaimAwaited = new Promise<void>(resolve => { awaitedReclaim = resolve; });
  const gate = () => {
    const taking = new Promise<string[]>(resolve => { releaseReclaim = () => { reclaimSettled = reclaimTrialCheckouts(trials); resolve(reclaimSettled); }; });
    const then = taking.then.bind(taking);
    taking.then = ((...args: Parameters<typeof then>) => { awaitedReclaim(); return then(...args); }) as typeof taking.then;
    return taking;
  };
  return { gate, reclaimAwaited, releaseReclaim: () => releaseReclaim(), settled: () => reclaimSettled };
}
async function choiceBeforeReclaim(trials: string, probe: FilesystemProbe, { gate, reclaimAwaited }: ReturnType<typeof gatedReclaim>) {
  const gated = trialCheckoutRoot([trials], 2e9, probe, [], gate);
  const answered = await Promise.race([gated.then(value => `chosen ${value}`), reclaimAwaited.then(() => 'still waiting')]);
  return { answered, gated };
}
test('unit:trial-merge-pinned — a clean root whose choice answers only after the 100 ms the reclaim check once raced it against is still read as chosen before the reclamation, never as waiting on it (GY-3927)', async () => {
  const home = await temporaryDirectory('gy-trial-home', tmpdir());
  const [trials] = trialCheckoutRoots(home);
  mkdirSync(trials!, { recursive: true });
  const reclaim = gatedReclaim(trials!);
  // The one condition: a choice slower than the old timer, as a loaded merge trial's mkdir made it.
  const timerFired = new Promise(resolve => setTimeout(resolve, 100));
  let poisoned = false;
  const late: FilesystemProbe = async path => { await timerFired; poisoned = lookupPoisoned(trials!); return { probed: path, volatile: null, freeBytes: 1e12 }; };
  const { answered, gated } = await choiceBeforeReclaim(trials!, late, reclaim);
  assert.equal(answered, poisoned ? 'still waiting' : `chosen ${trials}`, 'the choice is judged by its answer, not by a timer');
  reclaim.releaseReclaim();
  await reclaim.settled();
  await gated;
});

test('unit:trial-merge-pinned — a child that exits without reading its stdin never crashes the runner with an unhandled write EPIPE (GY-4178)', async () => {
  // Inject the exact race deterministically: a child that closes stdin immediately while a write
  // larger than the kernel pipe buffer is in flight.
  const payload = 'x'.repeat(512 * 1024);
  assert.equal(await defaultChildRun(process.execPath, ['-e', 'process.exit(0)'], { input: payload }), '');
  await assert.rejects(
    defaultChildRun(process.execPath, ['-e', 'process.stderr.write("child failed\\n"); process.exit(1)'], { input: payload }),
    (error: unknown) => error instanceof Error && (error as { status?: number; stderr?: string }).status === 1 && /child failed/.test(String((error as { stderr?: string }).stderr)),
  );
});

nodeTest('unit:trial-checkout-reclaim-durable — a crashed checkout that left the trials folder short of space is taken back before the root is given up on, while a removal that fails keeps its owner marker and is taken back by a later pass (GY-2020, GY-2963)', async () => {
  const home = await temporaryDirectory('gy-trial-home', tmpdir());
  const [trials] = trialCheckoutRoots(home);
  mkdirSync(trials!, { recursive: true });
  // Low space while the crashed checkout stands, room once it is gone: the space is measured first,
  // the taking-back is awaited only on that failure, and the root is measured again — the checkout
  // is never delayed by the removal when there is room, and never lost when there is not.
  const crashed = join(trials!, `${trialCheckoutPrefix}full`);
  mkdirSync(join(crashed, 'checkout', 'node_modules'), { recursive: true });
  writeFileSync(tempOwnerMarker(crashed), `${JSON.stringify({ pid: 2 ** 22 + 9, startedAt: 1, pidNamespace: processPidNamespace(), at: '' })}\n`);
  // With room, the choice answers while the taking-back is still running: the removal is off the checkout's path (GY-2963).
  // A release's taking-back is awaited before the fixture is reused, so none of it races the next choice's stale
  // checkout; and each probe records whether an ancestor was lookup-poisoned at the moment it was consulted — the
  // root this file's trials share with every concurrently running file can gain and lose a stray node_modules, .git
  // or package.json between a choice and its assertion (a merge trial's suite runs many files at once), so an outcome
  // is judged by the environment its own choice read, never by a later snapshot (GY-3171's trial refusal).
  const reclaim = gatedReclaim(trials!), { gate, releaseReclaim, settled } = reclaim;
  const poisonedAtRoomy: boolean[] = [];
  const roomy: FilesystemProbe = async path => { poisonedAtRoomy.push(lookupPoisoned(trials!)); return { probed: path, volatile: null, freeBytes: 1e12 }; };
  const { answered, gated } = await choiceBeforeReclaim(trials!, roomy, reclaim);
  assert.equal(answered, poisonedAtRoomy[0] ? 'still waiting' : `chosen ${trials}`, 'a clean root is chosen immediately; a poisoned root retries after reclamation');
  releaseReclaim();
  await settled();
  assert.equal(await gated, poisonedAtRoomy.at(-1) ? null : trials, 'reclamation never makes an ancestor-poisoned root usable');
  await reclaimTrialCheckouts(trials!);
  assert.deepEqual([existsSync(crashed), existsSync(tempOwnerMarker(crashed))], [false, false], 'the stale checkout is taken back beside the choice');
  // Short of space, the taking-back is awaited and the root is measured again: the stale checkout never keeps its space (GY-2020).
  mkdirSync(join(crashed, 'checkout', 'node_modules'), { recursive: true });
  writeFileSync(tempOwnerMarker(crashed), `${JSON.stringify({ pid: 2 ** 22 + 9, startedAt: 1, pidNamespace: processPidNamespace(), at: '' })}\n`);
  const measured: boolean[] = [], poisonedAtFilling: boolean[] = [];
  const filling: FilesystemProbe = async path => { measured.push(existsSync(crashed)); poisonedAtFilling.push(lookupPoisoned(trials!)); return { probed: path, volatile: null, freeBytes: existsSync(crashed) ? 1e9 : 1e12 }; };
  const pending = trialCheckoutRoot([trials!], 2e9, filling, [], gate);
  await until(() => measured.length >= 1, 'first probe ran before reclaim', 20, 1);
  releaseReclaim();
  assert.equal(await pending, poisonedAtFilling.at(-1) ? null : trials, 'the root is chosen once the stale checkout went');
  assert.deepEqual(measured, [true, false], 'the first measure saw the stale checkout; the second, after the taking-back, did not');
  // A removal that fails keeps the directory marked as this live process's own, and the next pass takes it back.
  const stuck = join(trials!, `${trialCheckoutPrefix}stuck`), live = join(trials!, `${trialCheckoutPrefix}live`);
  mkdirSync(join(stuck, 'checkout'), { recursive: true }); mkdirSync(live);
  await writeTempOwner(stuck); await writeTempOwner(live);
  await assert.rejects(clearTrialCheckout(stuck, async () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); }), /EBUSY/);
  assert.deepEqual([existsSync(stuck), existsSync(tempOwnerMarker(stuck))], [true, true], 'the failed removal keeps its owner marker');
  assert.deepEqual(await reclaimTrialCheckouts(trials!), [stuck], 'a later pass takes the abandoned checkout back, never a live one');
  assert.deepEqual([existsSync(stuck), existsSync(tempOwnerMarker(stuck)), existsSync(live)], [false, false, true]);
  await clearTrialCheckout(live);
  assert.deepEqual([existsSync(live), existsSync(tempOwnerMarker(live))], [false, false], 'a removal that succeeds takes its marker with it');
});

/**
 * GY-2020 (review of 9c5bf7cc113d), with GY-2963: every trial takes back the short checkouts
 * crashed trials left in the on-disk trials folder, which is shared by every head and item and
 * which no tmp reclaim scans — beside its own checkout since GY-2963, so the taking-back never
 * delays the checkout, and a crashed checkout is gone by the end of the trial after its crash.
 * Over a simulated day of the merge writer's trials, each a real trial (a real detached
 * checkout, made and removed) in the trials folder, trials crash now and then, leaving a checkout
 * whose owner is gone; one checkout is held by a process that lives until midday and dies then; one
 * is this process's own and lives all day. Each crashed checkout is taken back by the next trial,
 * the midday one after its owner dies and never before, the live one never; no trial's checkout
 * outlives it; the folder never holds more than the live ones; and nothing lands under /tmp, /var/tmp
 * or the tmpdir's name for the folder.
 */
test('unit:trial-checkout-reclaim-soak — a simulated day of real trials: crashed trials\' checkouts in the shared on-disk trials folder are taken back by the next trial, a live owner\'s never, a dying owner\'s only after it dies, the folder stays bounded, and nothing lands in a temporary root', { timeout: 300_000 }, async () => {
  // A repository the merge does not make a Node package builds and selects nothing: each trial is its real checkout, made and removed.
  const repo = await temporaryDirectory('soak-trial-repo', tmpdir());
  const { head: mergeSha } = await gitRepo({ root: repo, files: { 'a.txt': 'one\n' } });
  const sessions = await temporaryDirectory('soak-trial-sessions', tmpdir()), clean = await temporaryDirectory('soak-trial-tmp', tmpdir());
  // Shared temporary roots can hold a stray .git; the real trial checkout root lives in the home.
  const home = await temporaryDirectory('soak-trial-home', homedir());
  const [trials] = trialCheckoutRoots(home);
  const durable: FilesystemProbe = async path => ({ probed: path, volatile: null, freeBytes: 1e12 });
  // The live owners: this process all day, and a child that dies at midday.
  const kept = join(trials!, `${trialCheckoutPrefix}live`), dying = join(trials!, `${trialCheckoutPrefix}dying`);
  mkdirSync(join(kept, 'checkout'), { recursive: true }); mkdirSync(join(dying, 'checkout'), { recursive: true });
  await writeTempOwner(kept);
  const child = spawn('sleep', ['3600'], { stdio: 'ignore' });
  const ticks = processStartTicks(child.pid!);
  writeFileSync(tempOwnerMarker(dying), `${JSON.stringify({ pid: child.pid, startedAt: ticks, pidNamespace: processPidNamespace(), at: new Date().toISOString() })}\n`);
  const exited = new Promise(resolve => child.once('exit', resolve));
  let crashes = 0, gone = 2 ** 22;
  const crash = () => {
    // A trial killed before its cleanup: its checkout and its marker naming a process that is gone.
    const left = join(trials!, `${trialCheckoutPrefix}crash${++crashes}`);
    mkdirSync(join(left, 'checkout', 'node_modules'), { recursive: true }); writeFileSync(join(left, 'checkout', 'a.txt'), 'x\n');
    writeFileSync(tempOwnerMarker(left), `${JSON.stringify({ pid: ++gone, startedAt: 1, pidNamespace: processPidNamespace(), at: new Date().toISOString() })}\n`);
    return left;
  };
  const checkouts: string[] = [], reclaimed: string[] = [];
  let pending: string[] = [], dyingAlive = true, most = 0, dyingGoneBy: number | null = null;
  // A trial every hour for a simulated day (24 real trials): clean trials, single-crash trials,
  // double-crash trials (32 crashes >= 30) and midday owner death at hour 12 (GY-4570).
  const trialsRun = 24;
  try {
    for (let n = 0; n < trialsRun; n++) {
      if (n % 6 !== 0) pending.push(crash());
      if (n % 6 !== 0 && (n % 2 === 0 || n % 6 === 3)) pending.push(crash());
      if (n === trialsRun / 2) { child.kill('SIGKILL'); await exited; dyingAlive = false; }
      // This trial's taking-back runs beside the checkout (GY-2963), so what earlier trials left is
      // judged gone by the time the trial ends; what it holds while it runs is the live owners' and,
      // while its owner lives, the dying one's.
      const before = pending;
      pending = [];
      await runTrial({ root: repo, base: sessions, mergeSha, changedFiles: [], timeoutMs: 120_000, key: `GY-${n}`, environment: { PATH: process.env.PATH! },
        temporaryRoots: [clean], checkoutRoots: [trials!], probe: durable, run: async (command, args, options) => {
          if (command === 'git' && args.includes('worktree') && args.includes('add')) {
            checkouts.push(args[args.indexOf('--detach') + 1]!);
            assert.ok(existsSync(kept), 'the live owner\'s checkout is never taken');
            if (dyingAlive) assert.ok(existsSync(dying), 'a checkout whose owner lives is never taken');
          }
          return defaultChildRun(command, args, options);
        } });
      for (const left of before) assert.equal(existsSync(left), false, `${left} outlived the trial that took it back`);
      reclaimed.push(...before);
      const held = readdirSync(trials!).filter(name => !name.endsWith('.owner'));
      most = Math.max(most, held.length);
      // Bounded: the two live owners' checkouts, never a trial's own after it ends.
      assert.ok(held.length <= 2, `trial ${n}: the trials folder holds ${held.join(', ')}`);
      for (const made of checkouts) assert.equal(existsSync(made), false, `trial ${n}: ${made} outlived its trial`);
      if (!dyingAlive && dyingGoneBy === null && !existsSync(dying)) dyingGoneBy = n;
    }
  } finally { if (dyingAlive) child.kill('SIGKILL'); }
  assert.equal(checkouts.length, trialsRun, 'every trial made its real checkout');
  assert.ok(crashes >= 30 && reclaimed.length === crashes, `${reclaimed.length} of ${crashes} crashed checkouts were taken back by the next trial`);
  for (const left of reclaimed) assert.equal(existsSync(tempOwnerMarker(left)), false, `${left}'s marker went with it`);
  assert.equal(dyingGoneBy, trialsRun / 2, 'the dying owner\'s checkout went with the first trial after its owner died');
  assert.ok(existsSync(kept) && existsSync(tempOwnerMarker(kept)), 'the live owner\'s checkout stands at the end of the day');
  // A poisoned ancestor forces the managed session fallback; a clean trials root gets the short checkout.
  for (const made of checkouts) {
    const expected = lookupPoisoned(trials!) ? `${sessions}/${sessionCheckoutName('trial', '', '', '').replace(/-+$/, '-')}` : `${trials}/${trialCheckoutPrefix}`;
    assert.ok(made.startsWith(expected) && made.endsWith('/checkout'), `${made} uses ${expected}`);
  }
  assert.deepEqual(trialExcludedRoots('/var/tmp', '/home/me'), ['/tmp', '/var/tmp', '/home/me/.gy/tmp'], 'every temporary root keeps the checkout out');
  assert.ok(most <= 2, `the folder never held more than ${most} entries after a trial`);
});

// GY-3008: deleting the dead base-break refresh must leave a failed trial's rework path intact —
// the merge writer grounds and requests the rework; next-action waits on it, never on a base-break hold.
test('unit:trial-merge — a failed trial grounds a rework for the candidate and next-action waits on the merge writer, never a base-break hold', async () => {
  // The proof this case carries is bound to the declared trial (AC-1): Mainworks's own graphyard.json
  // must parse to usable preMerge declarations with a test selection. Imported dynamically — the
  // declarations exist only with this change, and this case must fail as a case against a tree
  // without it, never as a module crash.
  const { declaredPreMerge } = await import('../src/merge-writer/trial.js');
  const declared = declaredPreMerge(readFileSync(new URL('../graphyard.json', import.meta.url), 'utf8'));
  if ('refusal' in declared) assert.fail(`Mainworks's own declarations are refused: ${declared.refusal}`);
  assert.ok(declared.preMerge?.some(check => check.selection), "Mainworks's own graphyard.json declares its test selection");
  const now = new Date('2026-10-31T12:00:00.000Z');
  const head = 'c'.repeat(40), base = 'a'.repeat(40);
  const reason = 'trial failed: tests tests/policy.test.ts';
  const item = workFixture({
    id: 'gy-3008', key: 'GY-3008', title: 'Delete the base-break refresh', type: 'chore', priority: 3, criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['unit:trial-merge'] }],
    stage: 'test', createdAt: now.toISOString(), updatedAt: now.toISOString(), stageEnteredAt: now.toISOString(), epoch: 1,
    workspaces: [{ host: 'machine', path: '/tmp/gy-3008', branch: 'graphyard/gy-3008-1', epoch: 1, owner: 'agent' }],
    candidate: { sha: head, baseSha: base, pr: 1, branch: 'graphyard/gy-3008-1', author: 'agent' }, submission: { epoch: 1, pr: 1 },
    evidence: [{ id: 'e', proof: 'unit:trial-merge', sha: head, baseSha: base, policyRevision: 1, producer: 'ci', trusted: true, result: 'pass', executed: 1, skipped: 0, at: now.toISOString() }],
    observation: observationFixture({ sha: head, baseSha: base, pr: 1, branch: 'graphyard/gy-3008-1', author: 'agent' }, { checks: [{ name: 'test', result: 'success', appId: 15368 }],
      reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], baseTree: 'b'.repeat(40), files: ['src/model/next-action.ts'], at: now.toISOString() }),
    gates: [], mergeLedger: { key: 'GY-3008', state: 'refused', head, baseTip: base, mergeSha: null, risk: null, intentAt: now.toISOString(),
      pushedAt: null, observedTip: null, refusal: { kind: 'merge', reason, cause: 'trial-failed' }, events: 2 },
  } as never);
  const evaluated = evaluate(item, [item], now);
  const work = { ...item, stage: evaluated.stage, gates: evaluated.gates, violations: evaluated.violations };
  assert.equal(trialFailedGround(work), `the merge writer's trial of candidate ${head.slice(0, 12)} failed (${reason})`);
  const rework = trialFailureRework(work, head, reason);
  assert.equal(rework.reason, `GY-3008: the merge writer's trial of candidate ${head.slice(0, 12)} failed: ${reason}. Reproduce with node --import tsx tests/helpers/run-tests.ts FILES (the files named above), fix the cause rather than the test, then complete GY-3008 EPOCH --head NEWSHA.`);
  assert.deepEqual(rework.input, { previousWorkerStopped: true, binding: `${head}:merge-writer-trial-failed` });
  const account = actionAccount(work, [work], now);
  assert.equal(account.action, null, 'the merge writer answers the refused trial; no executor row asks for a new head yet');
  assert.deepEqual(account.wait, { kind: 'session', on: 'merge-writer', detail: `GY-3008 is queued for the merge writer, which trials and pushes it: merge writer has not trialled ${head.slice(0, 12)} on ${base.slice(0, 12)}` });
  assert.notEqual(account.wait?.on, 'graphyard', 'no base-break wait stands in for the rework');
});

test('unit:trial-declared-policy-refusal — a head whose graphyard.json is malformed, fails the delivery schema, declares an empty selection command or a selection pattern that is no regular expression is refused naming graphyard.json, never retried as a host failure', async () => {
  // Imported here, not at the top: declaredPreMerge exists only with this change, and a static
  // import would fail the whole file against a tree without it — this case must fail as a case.
  const { declaredPreMerge } = await import('../src/merge-writer/trial.js');
  const policy = (check: Record<string, unknown>) => JSON.stringify({ delivery: { mergeGate: { preMerge: [{ check: 'test', command: 'npm test', source: 'script', reason: 'r', ...check }], perCandidate: [] } } });
  const refusal = (text: string) => { const declared = declaredPreMerge(text); return 'refusal' in declared ? declared.refusal : null; };
  assert.match(refusal('{ not json')!, /graphyard\.json is not valid JSON/);
  assert.match(refusal(policy({ source: 'elsewhere' }))!, /preMerge is invalid: 0\.source/);
  assert.match(refusal(policy({ selection: { command: '   ', pattern: '.' } }))!, /empty selection command/);
  assert.match(refusal(policy({ selection: { command: 'node select.mjs', pattern: '(' } }))!, /no regular expression/);
  assert.deepEqual(declaredPreMerge('{}'), { preMerge: null });
  assert.equal(refusal(readFileSync(new URL('../graphyard.json', import.meta.url), 'utf8')), null, "Mainworks's own declarations are valid");
  // The refusal is a failing verdict naming the policy, so the merge writer sends the head back instead of re-trialling it.
  const reason = 'graphyard.json is not valid JSON: x';
  assert.equal(trialFailureReason({ run: { build: 'pass', tests: { passed: 0, failed: ['graphyard.json'], files: 0 }, failingCase: reason } }), `trial failed: tests graphyard.json: ${reason}`);
});

test('unit:trial-merge-proc-scan-shared-mounts — every trial checkout removal scans /proc for processes naming it; processes in one mount namespace share one mountinfo, read once per scan (GY-4118)', async () => {
  const procRoot = await temporaryDirectory('trial-merge-proc', tmpdir()), mounted = join(procRoot, 'mounted');
  for (const pid of ['101', '102']) {
    mkdirSync(join(procRoot, pid, 'ns'), { recursive: true });
    writeFileSync(join(procRoot, pid, 'stat'), `${pid} (node) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0`);
    symlinkSync('mnt:[4026531841]', join(procRoot, pid, 'ns', 'mnt'));
  }
  writeFileSync(join(procRoot, '101', 'mountinfo'), `99 36 8:2 /x ${mounted} rw - ext4 /dev/root rw\n`);
  // The second process's own mountinfo is never read: it would fail, and the namespace's answer stands for it.
  mkdirSync(join(procRoot, '102', 'mountinfo'));
  assert.deepEqual(livePaths(procRoot).filter(path => path === mounted).length, 2);
});

describe('trial-merge', { concurrency: true }, () => { for (const [name, options, run] of cases) nodeTest(name, options, run); });
