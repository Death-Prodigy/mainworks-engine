import { describe } from 'node:test';
import { launchReview, launchLegacyReview, pendingHeadless } from './helpers/pending-review.js';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Work } from '../src/model.js';
import { allocateManagedCheckout } from '../src/master/worktrees.js';
import { diskExhaustion, diskExhaustionMessage, reclaimAdvice, writeFailure } from '../src/disk-space.js';
import { loadMasterConfig, saveProducerProfile, setupMaster } from '../src/master/config.js';
import { assertOutsideWorktrees } from '../src/private-file.js';
import { masterRunSchema, type MasterRun } from '../src/master/profiles.js';
import { sessionHarnessPlan } from '../src/master/harness.js';
import { sharedGitDirectory } from '../src/master/environments.js';
import { expandTypedCommand, startedAtOnce } from './helpers/launch-shell.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { acquireVerificationSlot, heavyCommand, heldSlots, hostHeavyJobsDirectory, verificationBin, verificationEnvironment, withVerificationPath } from '../src/master/verification-slots.js';
import { sessionSlotsGrant } from '../src/master/harness.js';
import { accountLaunch } from '../src/master/environments.js';
import { grantWorkerPaths, verifyWorkerSandbox } from '../src/worker-sandbox.js';
import { launchProducer, producerPrompt, readProducerLedger, reconcileProducers, producerIdleGraceMs, type ProducerBinding } from '../src/producer.js';
import { readReviewLedger, reconcileReviews, reviewIdleGraceMs, reviewPrompt, saveReviewerProfile } from '../src/reviewer.js';
import { allocateSessionCheckout, dataDirectory, defaultWorktreeRoot, probeFilesystem, removeSessionCheckout, removeUnownedCheckouts, sessionCheckout, verifyWorktreeRoot, worktreeRoot, worktreeRootMinFreeBytes, type FilesystemProbe } from '../src/install/worktree-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { gitRepo } from './helpers/git-repo.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { hostname } from 'node:os';
import { workFixture } from './helpers/work-fixture.js';
import { withEnv } from './helpers/env.js';
/** The control-plane registry each launch takes its slot from (GY-3030): a fresh one per launch. */
const fleet = (role: 'producer' | 'reviewer') => registryFixture(hostname(), ['codex'], [role]).probe;

// Each test is named for the proof it produces: integration:managed-worktree-root,
// integration:ephemeral-checkout-reclaim, integration:worktree-root-preflight and
// unit:disk-exhaustion-message. The suite's own scratch space is the system temporary directory,
// which is a tmpfs on some hosts, so the volume a launch sees is injected: a durable one unless a
// case is about refusing a volatile one.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const coordinatorToken = 'coordinator-token-'.padEnd(40, 'x');
const coordinatorStatus = (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch;
const H = 'a'.repeat(40), B = 'b'.repeat(40);
const durable: FilesystemProbe = async path => ({ probed: path, volatile: null, freeBytes: 200e9 });
const memory: FilesystemProbe = async path => ({ probed: path, volatile: 'tmpfs', freeBytes: 200e9 });
const free = (bytes: number): FilesystemProbe => async path => ({ probed: path, volatile: null, freeBytes: bytes });

function herdr(calls: string[][] = []) {
  let pane = 0;
  return (_command: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'tab') { pane++; return JSON.stringify({ result: { type: 'tab_created', root_pane: { pane_id: `pane-${pane}`, tab_id: `tab-${pane}` }, tab: { tab_id: `tab-${pane}` } } }); }
    return startedAtOnce(args) ?? JSON.stringify({ result: args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {} });
  };
}
// Since GY-93 the request is the session's own first message: the last argument of its command
// line, which since GY-121 the shell reads from the request file the typed line references.
const launchOf = (calls: string[][]) => expandTypedCommand(calls.find(args => args[0] === 'pane' && args[1] === 'run')![3]);
const promptOf = (calls: string[][]) => launchOf(calls).args.at(-1)!;

/** A managed repository with one commit, a bound reviewer, a reviewer profile and two producer profiles, its worktree root under `managed`. */
async function installation(run: Partial<MasterRun> = {}) {
  const scratch = await realpath(await temporaryDirectory('managed-root'));
  const root = join(scratch, 'repository'), credentialDirectory = join(scratch, 'credentials'), managed = join(scratch, 'data', 'worktrees');
  await mkdir(credentialDirectory, { mode: 0o700 });
  const { git } = await gitRepo({ root, files: { 'README.md': 'managed worktree root\n' }, message: 'initial' });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await setupMaster(root, { url: 'https://graphyard.example', token: coordinatorToken, cliPath: launcher, credentialDirectory, herdrWorkspace: 'workspace', run: { worktreeRoot: managed, ...run } }, coordinatorStatus, { probe: durable });
  await saveReviewerProfile(root, { name: 'reviewer-a', agentName: 'review-a', kind: 'codex' });
  const credential = join(credentialDirectory, 'producer.token'); await writeFile(credential, 'producer-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const verify = (id: string) => async () => ({ actor: { id, role: 'producer', proofs: ['unit:*', 'integration:*'] } });
  await saveProducerProfile(root, { name: 'producer-a', principal: 'proof-runner', agentName: 'produce-a', kind: 'codex', credentialFile: credential, concurrency: 1 }, verify('proof-runner'));
  return { scratch, root, managed, git };
}

let serial = 0;
function request(proofs = ['integration:managed-worktree-root']) {
  return { id: `request-${++serial}`, kind: 'producer', sha: H, baseSha: B, policyRevision: 2, pr: 88, group: 'integration', proofs, state: 'requested', requestedAt: new Date().toISOString(), reason: 'r' } as any;
}
function work(key: string, overrides: Partial<Work> = {}): Work {
  const candidate = { sha: H, baseSha: B, pr: 88, branch: `graphyard/${key.toLowerCase()}-1`, author: 'implementer' };
  return workFixture({ key, title: 'Managed worktree root', type: 'bug', priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:managed-worktree-root'] }], stage: 'review', revision: 3, policyRevision: 2,
    epoch: 1, candidate, submission: { epoch: 1, pr: 88 }, gates: [], implementers: ['implementer'],
    observation: { at: new Date().toISOString(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true, files: [], scopeFiles: [] },
    ...overrides });
}
const producing = (key: string, asked: any) => work(key, { autoDispatch: { review: null, producers: [asked], history: [] } } as any);

/** What a session does with the directory it was given: a registered detached worktree, an install inside it, an evidence file beside it. */
async function occupy(git: (...args: string[]) => string, directory: string) {
  git('worktree', 'add', '--detach', join(directory, 'checkout'), 'HEAD');
  await mkdir(join(directory, 'checkout', 'node_modules', 'left-pad'), { recursive: true });
  await writeFile(join(directory, 'checkout', 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
  await writeFile(join(directory, 'proof.evidence.json'), '{}\n');
}
const registered = (git: (...args: string[]) => string) => git('worktree', 'list', '--porcelain');

test('integration:managed-worktree-root — producer and reviewer checkouts are allocated under the one configured root, outside every worktree, and nothing names the temporary directory', async () => {
  const { root, managed, scratch, git } = await installation();
  const config = await loadMasterConfig(root);
  assert.equal(worktreeRoot(root, config), managed, 'the configured root is the root');

  // A producer session: its directory sits directly under the root, exists before the session
  // starts, is the only path beside the Git directory a sandboxed runtime may write, and is the
  // path its prompt names for the worktree and for every evidence file.
  const asked = request(), produceCalls: string[][] = [];
  const produced = await launchProducer(root, producing('GY-88', asked), asked, config.producers[0], [], new Date().toISOString(), { run: herdr(produceCalls), filesystem: durable, probe: fleet('producer') });
  assert.equal(dirname(produced.checkout), managed);
  assert.match(produced.checkout, /\/graphyard-proof-gy-88-aaaaaaa-[0-9a-f]{8}$/);
  assert.ok(existsSync(produced.checkout));
  assert.equal((await readProducerLedger(root)).producers[0].checkout, produced.checkout, 'the session record owns the checkout');
  const produceStart = launchOf(produceCalls).args;
  assert.deepEqual(produceStart.slice(produceStart.indexOf('--add-dir'), -1), ['--add-dir', produced.checkout, '--add-dir', await sharedGitDirectory(root) ?? '', '--add-dir', join(await sharedGitDirectory(root) ?? '', 'objects'), '--add-dir', join(await sharedGitDirectory(root) ?? '', 'worktrees'), '--add-dir', hostHeavyJobsDirectory()], 'the common Git directory (GY-2977: packed-refs lock) and the narrow paths beside it');
  assert.equal(launchOf(produceCalls).stem, join(produced.checkout, `.graphyard/launch/${produced.agentName}`), 'the request file lives in the session\'s own checkout');
  const producerText = promptOf(produceCalls);
  assert.ok(producerText.includes(`git worktree add --detach ${join(produced.checkout, 'checkout')} ${H}`));
  assert.ok(producerText.includes(join(produced.checkout, 'integration-managed-worktree-root.evidence.json')));
  assert.match(producerText, /never under a temporary directory/);

  // A reviewer session: the same root, the same rule, and a harness that lets it check the head
  // out at that one path only.
  const reviewCalls: string[][] = []; let reviewStart: string[] = [];
  const reviewed = await launchReview(root, work('GY-89'), 'reviewer-a', [], new Date().toISOString(), { headless: (command, args, options) => { reviewStart = args; return pendingHeadless(command, args, options); }, headlessStartupMs: 0, run: herdr(reviewCalls), registerLaunch: async () => ({ launch: 'fixture-launch' }), filesystem: durable, probe: fleet('reviewer') });
  assert.equal(dirname(reviewed.checkout), managed);
  assert.match(reviewed.checkout, /\/graphyard-review-gy-89-aaaaaaa-[0-9a-f]{8}$/);
  assert.equal((await readReviewLedger(root)).reviews[0].checkout, reviewed.checkout);
  assert.deepEqual(reviewStart.slice(reviewStart.indexOf('--add-dir'), reviewStart.indexOf('--skip-git-repo-check')), ['--add-dir', reviewed.checkout, '--add-dir', await sharedGitDirectory(root) ?? '', '--add-dir', join(await sharedGitDirectory(root) ?? '', 'objects'), '--add-dir', join(await sharedGitDirectory(root) ?? '', 'worktrees'), '--add-dir', hostHeavyJobsDirectory()], 'the common Git directory (GY-2977: packed-refs lock) and the narrow paths beside it');
  assert.ok(reviewStart.at(-1)!.includes(`git worktree add --detach ${join(reviewed.checkout, 'checkout')} ${H}`));
  const plan = sessionHarnessPlan({ role: 'reviewer', kind: 'claude', cliPath: launcher, repository: 'owner/project', baseBranch: 'main', credentialHome: scratch, credentialDirectories: [], pr: 88, checkout: join(reviewed.checkout, 'checkout') });
  assert.ok(plan.allow.some(entry => entry.rule === `Bash(git worktree add --detach ${join(reviewed.checkout, 'checkout')}:*)`), 'a reviewer may add a worktree at its allocated path and nowhere else');
  assert.ok(!plan.allow.some(entry => entry.rule === 'Bash(git worktree add:*)'));

  // Still outside every worktree, and still enforced by assertOutsideWorktrees: both allocated
  // directories pass it, and a root placed inside the repository, inside an assignment worktree
  // or inside a session's own registered checkout is refused before anything is created there.
  // GY-866: each session directory points at the repository's Git directory so the git fetch
  // and git worktree add its request runs from where it starts reach the repository; it is still
  // outside every worktree, the coordinator checkout included, with nothing checked out (a codex session's own empty .agents and .codex aside, GY-1717).
  for (const own of [produced.checkout, reviewed.checkout]) {
    await assertOutsideWorktrees(root, own, 'An ephemeral checkout');
    assert.deepEqual(await readdir(own).then(entries => entries.filter(entry => !['.git', '.graphyard', '.agents', '.codex'].includes(entry))), [], `${own} has nothing checked out`);
  }
  const assignment = join(root, '.graphyard/worktrees/GY-88-1');
  git('worktree', 'add', '-q', '-b', 'graphyard/gy-88-1', assignment, 'HEAD');
  await occupy(git, produced.checkout);
  for (const inside of [join(root, 'proofs'), join(assignment, 'proofs'), join(produced.checkout, 'checkout', 'nested')]) {
    const misplaced = { ...config, run: { ...config.run, worktreeRoot: inside } };
    await assert.rejects(allocateManagedCheckout(root, misplaced, 'proof', 'GY-88', H, randomUUID(), durable), /The managed worktree root must be outside every worktree of the repository/);
    assert.equal(existsSync(inside), false, 'a refused root is never created');
  }
  await assert.rejects(setupMaster(root, { url: 'https://graphyard.example', token: coordinatorToken, cliPath: launcher, credentialDirectory: join(scratch, 'credentials'), run: { worktreeRoot: join(root, 'proofs') } }, coordinatorStatus, { probe: durable }), /outside every worktree/);
  assert.throws(() => masterRunSchema.parse({ worktreeRoot: 'relative/root' }), /absolute path/);

  // The default: inside the installation's data directory, one root per installation, never
  // derived from the temporary directory or from a variable a session runtime repoints.
  assert.equal(dataDirectory({}), resolve(homedir(), '.local/share/graphyard'));
  assert.equal(dataDirectory({ GRAPHYARD_DATA_HOME: '/srv/graphyard', XDG_DATA_HOME: '/elsewhere', TMPDIR: '/elsewhere' }), '/srv/graphyard');
  assert.equal(dataDirectory({ XDG_DATA_HOME: '/account/home', TMPDIR: '/scratch' }), resolve(homedir(), '.local/share/graphyard'));
  assert.throws(() => dataDirectory({ GRAPHYARD_DATA_HOME: 'relative' }), /absolute path/);
  const fallback = defaultWorktreeRoot(root, 'owner/project', { GRAPHYARD_DATA_HOME: '/srv/graphyard' });
  assert.match(fallback, /^\/srv\/graphyard\/worktrees\/project-[0-9a-f]{12}$/);
  assert.notEqual(fallback, defaultWorktreeRoot(join(scratch, 'second-clone'), 'owner/project', { GRAPHYARD_DATA_HOME: '/srv/graphyard' }), 'two clones never reclaim each other\'s checkouts');
  assert.equal(worktreeRoot(root, { repository: 'owner/project', run: {} }, { GRAPHYARD_DATA_HOME: '/srv/graphyard' }), fallback);

  // Only exact input paths may contain /tmp: the source checkout, the configured
  // managed root and the environment's data directory (including a private HOME).
  // Check the expected allocation first, then exclude it from the hardcoded-path check.
  const checkoutRoot = dirname(dirname(launcher));
  const binding: ProducerBinding = { key: 'GY-88', id: 'id', pr: 88, sha: H, baseSha: B, policyRevision: 2, group: 'integration', proofs: ['integration:managed-worktree-root'], requestId: 'request-1', branch: 'graphyard/gy-88-1' };
  const elsewhere = sessionCheckout('/srv/graphyard/worktrees/project-0123456789ab', 'proof', 'GY-88', H, randomUUID());
  const configured = sessionCheckout(managed, 'proof', 'GY-88', H, binding.requestId!);
  const defaultCheckout = sessionCheckout(defaultWorktreeRoot(process.cwd(), config.repository), 'proof', 'GY-88', H, binding.requestId!);
  const previews = [
    { name: 'producer explicit checkout', text: producerPrompt(config, binding, { principal: 'proof-runner' }, elsewhere), checkout: elsewhere, producer: true },
    { name: 'producer configured root', text: producerPrompt(config, binding, { principal: 'proof-runner' }), checkout: configured, producer: true },
    { name: 'producer default root', text: producerPrompt({ repository: 'owner/project', cliPath: launcher }, binding, { principal: 'proof-runner' }), checkout: defaultCheckout, producer: true },
    { name: 'review explicit checkout', text: reviewPrompt(config, binding, elsewhere), checkout: elsewhere },
    { name: 'review without checkout', text: reviewPrompt(config, binding) },
  ];
  for (const { name, text, checkout, producer } of previews) {
    if (checkout) assert.ok(text.includes(`git worktree add --detach ${checkout.worktree} ${H}`), `${name} uses the exact allocated checkout`);
    if (producer) assert.ok(text.includes(join(checkout!.directory, 'integration-managed-worktree-root.evidence.json')), `${name} keeps evidence in its allocation`);
    const generated = text.split(checkoutRoot).join('<checkout>').split(checkout?.directory ?? '<no-allocation>').join('<allocation>');
    assert.equal(generated.includes('/tmp'), false, `${name}: a generated prompt never names /tmp: ${generated.match(/\S*\/tmp\S*/g)?.join(', ') ?? ''}`);
  }
  assert.ok(previews[2].text.includes(join(dataDirectory(process.env), 'worktrees')), 'a previewed prompt names the default root the environment configures');
  const sources = fileURLToPath(new URL('../src/', import.meta.url));
  // Include every owning module under master/ and daemon/.
  const split = async (directory: string) => (await readdir(join(sources, directory))).filter(name => name.endsWith('.ts')).map(name => `${directory}/${name}`);
  for (const file of ['producer.ts', 'reviewer.ts', ...await split('master'), ...await split('daemon'), ...await split('dispatch'), 'harness.ts', 'install/worktree-root.ts']) {
    const code = (await readFile(join(sources, file), 'utf8')).split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /tmpdir\(\)/, `${file} never allocates from the host temporary directory`);
    if (!['master/confinement.ts', 'master/socket-confinement.ts'].includes(file))
      assert.doesNotMatch(code, /['"`]\/tmp\b/, `${file} places nothing under the temporary directory`);
  }
  for (const own of [produced.checkout, reviewed.checkout]) {
    const wrapper = (await import('../src/master/confinement.js')).readOnlyMountWrapper({ coordinatorRoot: root, sessionDirectory: own });
    for (const alias of ['/tmp', '/var/tmp']) {
      assert.ok(wrapper.some((word, index) => word === '--bind' && wrapper[index + 1] === join(own, '.graphyard', 'scratch') && wrapper[index + 2] === alias), 'temporary aliases bind only the allocated session scratch');
    }
  }
});

test('integration:ephemeral-checkout-reclaim — every checkout is removed when its session resolves, dependency directory included', async () => {
  const { root, managed, git } = await installation();
  const config = await loadMasterConfig(root);
  const gone = (directory: string) => { assert.equal(existsSync(directory), false, `${directory} is removed`); assert.equal(registered(git).includes(directory), false, `${directory} is no longer a registered worktree`); };

  // Producer sessions, one per way a session resolves.
  const launchedAt = Date.now();
  const produce = async (key: string) => {
    const asked = request();
    const launched = await launchProducer(root, producing(key, asked), asked, { ...config.producers[0], agentName: `produce-${key.toLowerCase()}` }, [], new Date().toISOString(), { run: herdr(), filesystem: durable, probe: fleet('producer') });
    await occupy(git, launched.checkout);
    assert.ok(registered(git).includes(join(launched.checkout, 'checkout')) && existsSync(join(launched.checkout, 'checkout/node_modules/left-pad/index.js')));
    return { asked, checkout: launched.checkout };
  };
  const passing = { id: 'ev', proof: 'integration:managed-worktree-root', sha: H, baseSha: B, policyRevision: 2, producer: 'proof-runner', trusted: true, result: 'pass', executed: 3, skipped: 0, at: new Date().toISOString() };
  const settle = (item: Work, options: { agents?: any[] | null; now?: number } = {}) => reconcileProducers(root, config, [item], options.agents === undefined ? [{ name: 'someone-else', agent_status: 'working' }] as any : options.agents, { run: herdr(), now: () => new Date(options.now ?? launchedAt + 1000) });
  const stateOf = async (checkout: string) => (await readProducerLedger(root)).producers.find(record => record.checkout === checkout)!.state;

  const completed = await produce('GY-101');
  await settle(producing('GY-101', completed.asked), { agents: [{ name: 'produce-gy-101', agent_status: 'working' }] as any });
  assert.equal(await stateOf(completed.checkout), 'pending', 'a live session keeps its checkout');
  assert.ok(existsSync(completed.checkout));
  await settle({ ...producing('GY-101', completed.asked), evidence: [passing] } as any);
  assert.equal(await stateOf(completed.checkout), 'completed'); gone(completed.checkout);

  const cancelled = await produce('GY-102');
  await settle(producing('GY-102', { ...cancelled.asked, state: 'cancelled', resolution: 'withdrawn' }));
  assert.equal(await stateOf(cancelled.checkout), 'cancelled'); gone(cancelled.checkout);

  const failed = await produce('GY-103');
  await settle(producing('GY-103', failed.asked), { agents: [] }); await settle(producing('GY-103', failed.asked), { agents: [], now: launchedAt + 1000 + producerIdleGraceMs });
  assert.equal(await stateOf(failed.checkout), 'failed'); gone(failed.checkout);

  const expired = await produce('GY-104');
  await settle(producing('GY-104', expired.asked), { now: launchedAt + (config.run.producerTimeoutMinutes + 1) * 60_000 });
  assert.equal(await stateOf(expired.checkout), 'expired'); gone(expired.checkout);

  // Reviewer sessions, the same four ways.
  const registerLaunch = async () => ({ launch: 'fixture-launch' });
  const review = async (key: string) => {
    const launched = await launchLegacyReview(root, work(key), 'reviewer-a', [], new Date().toISOString(), { headlessStartupMs: 0, run: herdr(), registerLaunch, filesystem: durable, probe: fleet('reviewer') });
    await occupy(git, launched.checkout);
    return launched.checkout;
  };
  const reviewState = async (checkout: string) => (await readReviewLedger(root)).reviews.find(record => record.checkout === checkout)!.state;
  const verdict = { state: 'APPROVED', reviewer: 'graphyard-reviewer[bot]', reviewId: 7, submittedAt: new Date().toISOString() };
  const reconcile = (item: Work, options: { observe?: () => any; now?: number; agents?: any[] } = {}) => reconcileReviews(root, config, { run: herdr(), observe: options.observe ?? (() => null), work: [item], agents: options.agents ?? [{ name: 'review-a', agent_status: 'working' }] as any, now: () => new Date(options.now ?? Date.now()) });

  const approved = await review('GY-105');
  await reconcile(work('GY-105')); assert.equal(await reviewState(approved), 'pending'); assert.ok(existsSync(approved), 'a live review keeps its checkout');
  await reconcile(work('GY-105'), { observe: () => verdict }); assert.equal(await reviewState(approved), 'completed'); gone(approved);
  const stale = await review('GY-106');
  await reconcile(work('GY-106', { candidate: { sha: 'c'.repeat(40), baseSha: B, pr: 88, branch: 'graphyard/gy-106-1', author: 'implementer' } } as any)); assert.equal(await reviewState(stale), 'cancelled'); gone(stale);
  const silent = await review('GY-107');
  await reconcile(work('GY-107'), { agents: [] }); await reconcile(work('GY-107'), { agents: [], now: Date.now() + reviewIdleGraceMs + 1000 }); assert.equal(await reviewState(silent), 'failed'); gone(silent);
  const lapsed = await review('GY-108');
  await reconcile(work('GY-108'), { now: Date.now() + 3_600_000 }); assert.equal(await reviewState(lapsed), 'expired'); gone(lapsed);

  // A launch that never became a session leaves nothing behind either.
  const broken = (_command: string, args: string[]) => { if (args[0] === 'pane' && args[1] === 'run') throw new Error('herdr pane run failed'); return herdr()(_command, args); };
  const unlucky = request();
  await assert.rejects(launchProducer(root, producing('GY-109', unlucky), unlucky, { ...config.producers[0], agentName: 'produce-gy-109' }, [], new Date().toISOString(), { run: broken, filesystem: durable, probe: fleet('producer') }), /herdr pane run failed/);
  const refused = await launchReview(root, work('GY-110'), 'reviewer-a', [], new Date().toISOString(), { headless: async () => { throw new Error('model spawn failed'); }, run: herdr(), registerLaunch, filesystem: durable, probe: fleet('reviewer') });
  await failedReview(root, refused.review);

  assert.deepEqual(await readdir(managed).catch(() => []), [], 'every resolved or failed launch is gone from the root');

  // A pending session keeps its checkout, and only a Mainworks session directory is ever removed.
  const live = await produce('GY-111');
  await assert.rejects(removeSessionCheckout(root, managed, join(managed, 'operator-notes')), /Refusing to remove/);
  await assert.rejects(removeSessionCheckout(root, managed, dirname(managed)), /Refusing to remove/);

  // No checkout outlives its session record: every record that is not pending has no directory,
  // and every directory under the root belongs to a record that is.
  const records = [...(await readProducerLedger(root)).producers, ...(await readReviewLedger(root)).reviews];
  assert.equal(records.length, 10); assert.ok(records.every(record => record.checkout));
  for (const record of records.filter(entry => entry.state !== 'pending')) gone(record.checkout!);
  const pending = records.filter(record => record.state === 'pending').map(record => record.checkout!);
  assert.deepEqual((await readdir(managed)).filter(name => name.startsWith('graphyard-')).map(name => join(managed, name)), pending);
  assert.deepEqual(pending, [live.checkout]);
  assert.doesNotMatch(registered(git), /graphyard-(proof|review)-gy-1(0\d|1[0234])-(?!.*gy-111)/);
  // And the last one goes when its session does, taking the emptied root with it.
  await settle({ ...producing('GY-111', live.asked), evidence: [passing] } as any);
  gone(live.checkout);
  const last = await allocateSessionCheckout(managed, 'proof', 'GY-115', H, randomUUID());
  await removeSessionCheckout(root, managed, last.directory);
  assert.deepEqual(await readdir(managed).catch(() => []), [], 'an installation with no session leaves nothing behind: the host lock directory lives outside the root (GY-3290)');

  // A short trial checkout removed outside the managed session directory still has its stale
  // worktree registration pruned when the session directory is removed (trial.ts short-checkout path);
  // when no checkout and no stale registration exist, git is not spawned at all.
  const external = join(dirname(root), 'short-trial', 'checkout');
  await mkdir(dirname(external), { recursive: true });
  git('worktree', 'add', '--detach', external, 'HEAD');
  assert.equal(git('worktree', 'list').split('\n').length, 2);
  await rm(dirname(external), { recursive: true, force: true });
  const shortSession = await allocateSessionCheckout(managed, 'trial', 'GY-116', H, randomUUID());
  await removeSessionCheckout(root, managed, shortSession.directory);
  assert.equal(git('worktree', 'list').split('\n').length, 1, 'stale registration from deleted external checkout is pruned');
  const cleanSession = await allocateSessionCheckout(managed, 'review', 'GY-117', H, randomUUID());
  const gitCalls: string[][] = [];
  await removeSessionCheckout(root, managed, cleanSession.directory, async (_cmd, args) => { gitCalls.push(args); return ''; });
  assert.deepEqual(gitCalls, [], 'no git worktree remove/prune when checkout never existed and no registration is stale');
});

test('integration:ephemeral-checkout-reclaim — a managed checkout no live session owns is removed past its grace: one a dead session or a failed settlement left', async () => {
  const base = await temporaryDirectory('mainworks-unowned-');
  const orphan = await allocateSessionCheckout(base, 'trial', 'GY-1', H, randomUUID());
  const owned = await allocateSessionCheckout(base, 'proof', 'GY-2', H, randomUUID());
  const young = await allocateSessionCheckout(base, 'review', 'GY-3', H, randomUUID());
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  for (const checkout of [orphan, owned]) await utimes(checkout.directory, old, old);
  const swept = await removeUnownedCheckouts(base, base, [owned.directory], { graceMs: 60 * 60_000, run: async () => '' });
  assert.deepEqual(swept, { removed: [orphan.directory], errors: [] });
  assert.equal(existsSync(orphan.directory), false);
  assert.equal(existsSync(owned.directory), true);
  assert.equal(existsSync(young.directory), true);
});

test('integration:worktree-root-preflight — setup refuses a tmpfs or a volume without the configured room', async () => {
  const scratch = await realpath(await temporaryDirectory('root-preflight'));
  const root = join(scratch, 'repository'), credentialDirectory = join(scratch, 'credentials'), managed = join(scratch, 'data/worktrees');
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const setup = (run: Partial<MasterRun>, probe: FilesystemProbe) => setupMaster(root, { url: 'https://graphyard.example', token: coordinatorToken, cliPath: launcher, credentialDirectory, run: { worktreeRoot: managed, ...run } }, coordinatorStatus, { probe });

  // A tmpfs is refused with the reason and the remedy, before setup writes anything.
  await assert.rejects(setup({}, memory), (error: Error) => {
    assert.match(error.message, new RegExp(`The managed worktree root ${managed} is on a tmpfs`));
    assert.match(error.message, /held in memory and lost at the next boot/);
    assert.match(error.message, /Set run\.worktreeRoot in \.graphyard\/master\.json \(or GRAPHYARD_DATA_HOME\) to a directory on durable storage/);
    return true;
  });
  assert.equal(existsSync(join(root, '.graphyard/master.json')), false, 'a refused setup made no changes');
  assert.equal(existsSync(credentialDirectory), false);

  // Durable storage must also have the configured minimum free, and the minimum is configurable.
  assert.equal(worktreeRootMinFreeBytes({ run: {} }), 2e9); assert.equal(worktreeRootMinFreeBytes({ run: { worktreeRootMinFreeGb: 40 } }), 40e9);
  await assert.rejects(setup({}, free(1.2e9)), /has 1\.2 GB free, below the required 2\.0 GB\. Free space on that volume, point run\.worktreeRoot at a larger one, or lower run\.worktreeRootMinFreeGb/);
  await assert.rejects(setup({ worktreeRootMinFreeGb: 40 }, free(30e9)), /has 30\.0 GB free, below the required 40\.0 GB/);
  assert.equal(existsSync(join(root, '.graphyard/master.json')), false);
  const accepted = await setup({ worktreeRootMinFreeGb: 1 }, free(1.2e9));
  assert.deepEqual(accepted.worktreeRoot, { path: managed, freeBytes: 1.2e9, minFreeBytes: 1e9, configured: true });
  assert.equal(existsSync(managed), false, 'setup verifies the root without creating it');
  const config = await loadMasterConfig(root);
  assert.deepEqual([config.run.worktreeRoot, config.run.worktreeRootMinFreeGb], [managed, 1]);

  // The kernel's own answer: a root that does not exist yet is judged by its nearest existing
  // ancestor, and a memory-backed volume is recognised as one.
  const measured = await probeFilesystem(join(scratch, 'not/created/yet'));
  assert.equal(measured.probed, scratch); assert.equal(typeof measured.freeBytes, 'number');
  assert.equal(existsSync(join(scratch, 'not')), false);
  if (process.platform === 'linux' && existsSync('/dev/shm')) {
    const shared = await probeFilesystem('/dev/shm/mainworks-worktrees');
    if (shared.volatile) await assert.rejects(verifyWorktreeRoot('/dev/shm/mainworks-worktrees', { minFreeBytes: 1 }), /is on a (tmpfs|ramfs) \(\/dev\/shm\)/);
  }
  await assert.rejects(verifyWorktreeRoot('relative/root', { minFreeBytes: 1, probe: durable }), /absolute path/);
  assert.deepEqual(await verifyWorktreeRoot(managed, { minFreeBytes: 2e9, probe: free(null as any) }), { path: managed, probed: managed, freeBytes: null, minFreeBytes: 2e9 }, 'a volume that cannot be measured is not refused for it');

  // Every launch repeats the preflight: a volume fills, and a configuration is edited.
  await assert.rejects(allocateManagedCheckout(root, config, 'proof', 'GY-88', H, randomUUID(), memory), /is on a tmpfs/);
  await assert.rejects(allocateManagedCheckout(root, config, 'review', 'GY-88', H, randomUUID(), free(0.5e9)), /has 0\.5 GB free, below the required 1\.0 GB/);
  assert.equal(existsSync(managed), false);
});

test('unit:disk-exhaustion-message — a write that failed for want of room is reported as disk exhaustion naming the path and the remedy, wherever in the loop it failed', async () => {
  const quota = Object.assign(new Error("EDQUOT: disk quota exceeded, mkdir '/data/worktrees/graphyard-proof-gy-88-aaaaaaa-0123abcd'"), { code: 'EDQUOT', path: '/data/worktrees/graphyard-proof-gy-88-aaaaaaa-0123abcd' });
  const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const child = Object.assign(new Error('Command failed: git worktree add'), { stderr: 'pwd: write error: Disk quota exceeded\n' });
  const unrelated = new Error('connect ECONNREFUSED 127.0.0.1:5432');

  // The message: the condition, the path, the remedy.
  assert.match(reclaimAdvice, /^free space on the volume, then retry/);
  assert.equal(diskExhaustionMessage(quota), `the host's disk quota is exhausted (EDQUOT) at /data/worktrees/graphyard-proof-gy-88-aaaaaaa-0123abcd: ${reclaimAdvice}`);
  assert.equal(diskExhaustionMessage(full, '/data/worktrees'), `the volume is full (ENOSPC) at /data/worktrees: ${reclaimAdvice}`, 'a caller that knows the path names it');
  assert.equal(diskExhaustionMessage(child, '/repo/.graphyard/worktrees/GY-88-1'), `the host's disk quota is exhausted (EDQUOT) at /repo/.graphyard/worktrees/GY-88-1: ${reclaimAdvice}`, 'a child command\'s output is the same condition');
  assert.equal(diskExhaustionMessage(Object.assign(new Error('rename failed'), { code: 'ENOSPC', dest: '/data/ledger.json' })), `the volume is full (ENOSPC) at /data/ledger.json: ${reclaimAdvice}`);
  assert.equal(diskExhaustionMessage(full), `the volume is full (ENOSPC): ${reclaimAdvice}`);
  assert.equal(diskExhaustionMessage(unrelated), null); assert.equal(diskExhaustion(unrelated), null);

  // writeFailure: the action, then that message; the code and the cause survive, and any other failure is left exactly as it is.
  const wrapped = writeFailure(quota, 'Allocating a proof checkout under the managed worktree root', '/data/worktrees') as Error & { code?: string; cause?: unknown };
  assert.equal(wrapped.message, `Allocating a proof checkout under the managed worktree root failed because the host's disk quota is exhausted (EDQUOT) at /data/worktrees: ${reclaimAdvice}`);
  assert.equal(wrapped.code, 'EDQUOT'); assert.equal(wrapped.cause, quota);
  assert.match(writeFailure(quota, 'Removing the ephemeral checkout').message, /\(EDQUOT\) at \/data\/worktrees\/graphyard-proof-gy-88-aaaaaaa-0123abcd: /, 'the path the system call reported is named when the caller gives none');
  assert.equal(writeFailure(unrelated, 'Writing the cursor'), unrelated);

  // A session launch that runs out of room — Herdr's own output says so, nothing else does — is
  // reported as that, names the checkout it was launching into, and leaves no checkout behind.
  const { root, managed } = await installation();
  const config = await loadMasterConfig(root), asked = request();
  const exhausted = (_command: string, args: string[]) => { if (args[0] === 'pane' && args[1] === 'run') throw Object.assign(new Error('Command failed: herdr pane run'), { stderr: 'write error: No space left on device\n' }); return herdr()(_command, args); };
  await assert.rejects(launchProducer(root, producing('GY-88', asked), asked, config.producers[0], [], new Date().toISOString(), { run: exhausted, filesystem: durable, probe: fleet('producer') }), (error: Error) => {
    assert.match(error.message, new RegExp(`^Launching the GY-88 producer session \\(Command failed: herdr pane run; its Herdr pane pane-1 was closed\\) failed because the volume is full \\(ENOSPC\\) at ${managed}/graphyard-proof-gy-88-aaaaaaa-[0-9a-f]{8}: `));
    assert.ok(error.message.endsWith(reclaimAdvice)); return true;
  });
  const refused = await launchReview(root, work('GY-88'), 'reviewer-a', [], new Date().toISOString(), { headless: async () => { throw new Error('write error: No space left on device'); }, run: herdr(), registerLaunch: async () => ({ launch: 'fixture-launch' }), filesystem: durable, probe: fleet('reviewer') });
  const failed = await failedReview(root, refused.review);
  assert.match(failed.resolution!, /No space left on device/);

  assert.deepEqual(await readdir(managed).catch(() => []), [], 'no checkout is left behind');

  // And the loop records it that way: an action that failed for want of room carries its own
  // output, the condition, the path and the remedy — once.
  const credentials = await realpath(await temporaryDirectory('exhaustion-loop'));
  {
    const token = join(credentials, 'coordinator.token'); await writeFile(token, coordinatorToken, { mode: 0o600 });
    const config = { version: 1, url: 'https://graphyard.example', credentialFile: token, cliPath: launcher, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'host', masterAgentName: 'master', autoMerge: true, mergeMethod: 'merge',
      workers: [{ name: 'launch', principal: 'worker-a', agentName: 'eng-a', mode: 'launch', kind: 'codex', credentialFile: token, agentArgs: [], approvals: 'auto', environment: {} }], reviewers: [], producers: [], run: masterRunSchema.parse({}) } as any;
    const ready = work('GY-88', { ready: true, stage: 'ready', epoch: 0, candidate: null, submission: null, observation: null, gates: [{ name: 'ready', passed: true, reasons: [] }] } as any);
    const base = { snapshot: async () => ({ work: [ready], now: new Date().toISOString() }), agents: () => [], credentials: async () => ({ launch: { available: true, reason: null } }), closePane: () => {}, observeDeployment: async () => null,
      recordDeployment: async () => ({}), merge: async () => ({}), persist: async () => {} };
    const once = (detail: string) => assert.equal(detail.split(reclaimAdvice).length, 2, 'the explanation is given exactly once');
    const direct = await runCycle(config, emptyDaemonState(config), { ...base, dispatch: async () => { throw quota; } } as unknown as DaemonEffects);
    const failed = direct.actions.find(action => action.kind === 'dispatch' && action.state === 'failed')!;
    assert.match(failed.detail, /Dispatch of GY-88 to launch failed/);
    assert.ok(failed.detail.includes(`the host's disk quota is exhausted (EDQUOT) at /data/worktrees/graphyard-proof-gy-88-aaaaaaa-0123abcd: ${reclaimAdvice}`)); once(failed.detail);
    const already = await runCycle(config, emptyDaemonState(config), { ...base, dispatch: async () => { throw wrapped; } } as unknown as DaemonEffects);
    const reported = already.actions.find(action => action.kind === 'dispatch' && action.state === 'failed')!;
    assert.ok(reported.detail.includes('at /data/worktrees: ')); once(reported.detail);
  }
});

/**
 * GY-612: concurrent agent test runs exhausted host memory. On a 62 GB host fourteen full suites
 * and five `tsc --noEmit` runs were live at once and available memory fell to one or two gigabytes.
 * unit:host-verification-slots bounds heavy verification runs per host.
 */


// ---- AC-1 --------------------------------------------------------------------------------------

// Each slot workload owns its lock directory and child processes, so none waits for another fixture.
describe('independent host-slot workloads', { concurrency: true }, () => {
test('unit:host-verification-slots — heavy verification runs started by a session take a host-wide slot: more runs than slots never exceed the bound at once, the rest wait saying on what, and all complete', async () => {
  const scratch = await temporaryDirectory('slots');
  // GY-3447: a whole suite is a heavy job; a type check, a build and selected tests are not.
  assert.equal(heavyCommand('npm', ['test'], scratch), true);
  assert.equal(heavyCommand('npm', ['test', '--', 'tests/a.test.ts'], scratch), false);
  assert.equal(heavyCommand('tsc', ['--noEmit'], scratch), false);
  assert.equal(heavyCommand('npm', ['run', 'build'], scratch), false);

  // The session harness's environment: the host's lock directory (two jobs at once unless its limit file
  // says otherwise), the project, and the wrapper directory first on PATH. A fake `npm` stands in for the real one after it.
  const managedRoot = join(scratch, 'managed'), fakeBin = join(scratch, 'fake-bin'), log = join(scratch, 'runs.log');
  await mkdir(fakeBin, { recursive: true });
  // It holds its slot until the test opens the gate, so how many runs wait never depends on how fast five wrappers start.
  await writeFile(join(fakeBin, 'npm'), `#!/bin/sh\necho "start $$" >> "$RUN_LOG"\nwhile [ ! -e "$RUN_GATE" ]; do sleep 0.05; done\necho "end $$" >> "$RUN_LOG"\n`);
  await chmod(join(fakeBin, 'npm'), 0o755);
  const environment = verificationEnvironment('owner/project', { PATH: [fakeBin, process.env.PATH].join(delimiter), GRAPHYARD_DATA_HOME: managedRoot });
  const directory = hostHeavyJobsDirectory({ GRAPHYARD_DATA_HOME: managedRoot });
  assert.equal(environment.GRAPHYARD_VERIFICATION_SLOTS_DIR, directory);
  assert.equal(environment.GRAPHYARD_HEAVY_JOB_PROJECT, 'owner/project');
  assert.equal(environment.PATH.split(delimiter)[0], verificationBin);
  assert.ok(existsSync(join(verificationBin, 'npm')) && existsSync(join(verificationBin, 'pnpm')));
  assert.ok(!existsSync(managedRoot), 'nothing is written until a run takes a slot');

  // Five runs, two slots: `npm test` as a session types it, through the wrapper on its PATH.
  const runs = 5, { heldWhileWaiting, outcomes, events, waitPattern } = await fiveRunsTwoSlots(scratch, environment, log);
  assert.equal(heldWhileWaiting, 2, 'the bound is held while the others wait');
  assert.deepEqual(outcomes.map(outcome => outcome.code), Array(runs).fill(0), 'every run completes');
  assert.equal(events.filter(event => event === 'start').length, runs);
  assert.equal(events.filter(event => event === 'end').length, runs);
  assert.equal(peakOf(events), 2, 'no more than the bound ran at once, and the bound was used');
  const waited = outcomes.filter(outcome => waitPattern.test(outcome.stderr));
  assert.equal(waited.length, runs - 2, 'each run that waited said it waits, on what, and who holds the slots');
  assert.deepEqual(heldSlots(directory), [], 'every slot is given back');

  // A slot whose owner died is taken back by the next run rather than held forever.
  await mkdir(join(directory, 'slot-0'));
  await writeFile(join(directory, 'slot-0', 'owner.json'), JSON.stringify({ locked: true, pid: 999_999_999, label: 'npm test', cwd: '/gone', at: new Date().toISOString() }));
  const taken = await acquireVerificationSlot({ directory, slots: 1, label: 'npm test', pollMs: 10 });
  assert.equal(taken.slot, 0);
  assert.equal(heldSlots(directory)[0].owner?.pid, process.pid);
  taken.release();

  // In one process too: more acquisitions than slots, never more than the bound held at once. A
  // holder keeps its slot until both slots were held together and both waiters said they wait, so
  // the overlap and the waiting are observed rather than left to a sleep a slow host outlasts (GY-3354).
  let held = 0, most = 0; const lines: string[] = [];
  await Promise.all(Array.from({ length: 4 }, async (_, index) => {
    const slot = await acquireVerificationSlot({ directory, slots: 2, label: `run ${index}`, pollMs: 5, onWait: line => lines.push(line) });
    held++; most = Math.max(most, held);
    await until(() => most >= 2 && lines.filter(line => line.includes('waits for')).length >= 2, 'both slots are held and both waiters report waiting', 20_000, 5);
    held--; slot.release();
  }));
  assert.equal(most, 2);
  assert.ok(lines.some(line => line.includes('waits for a host heavy-job slot')));
});

/**
 * Five `npm test` runs through the session wrapper, two slots. The fake `npm` holds its slot
 * until the gate opens, and the gate opens only once three runs say they wait and both holders'
 * runs have started: a held slot is not yet a started run, and a gate opened between the two let
 * the first holder finish before the second began (GY-3354).
 */
async function fiveRunsTwoSlots(scratch: string, environment: Record<string, string>, log: string, options: { extraEnv?: Record<string, string>; onWaitersReady?: () => Promise<void> | void } = {}) {
  const runs = 5, gate = join(scratch, 'gate'), stderrs: string[] = Array(runs).fill('');
  const waitPattern = /waits for a host heavy-job slot: every Mainworks project on this host shares 2 at once, held by npm test \(owner\/project\) \[pid \d+/;
  const finished = Promise.all(Array.from({ length: runs }, (_, index) => new Promise<{ code: number | null; stderr: string }>(done => {
    const child = spawn('npm', ['test'], { cwd: scratch, env: { ...process.env, ...environment, GRAPHYARD_VERIFICATION_POLL_MS: '20', ...options.extraEnv, RUN_LOG: log, RUN_GATE: gate }, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', chunk => { stderrs[index] += chunk; });
    child.on('close', code => done({ code, stderr: stderrs[index] }));
  })));
  const events = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => line.split(' ')[0]);
  let waitersNotified = false;
  await until(async () => {
    const waiting = stderrs.filter(stderr => waitPattern.test(stderr)).length >= runs - 2;
    if (waiting && !waitersNotified && options.onWaitersReady) { waitersNotified = true; await options.onWaitersReady(); }
    return waiting && (await events()).length >= 2;
  }, 'three runs report waiting and both holders start', 30_000, 20);
  const heldWhileWaiting = heldSlots(environment.GRAPHYARD_VERIFICATION_SLOTS_DIR).length;
  await writeFile(gate, '');
  return { heldWhileWaiting, outcomes: await finished, events: await events(), waitPattern };
}

function peakOf(events: string[]) {
  let running = 0, peak = 0;
  for (const event of events) { running += event === 'start' ? 1 : -1; peak = Math.max(peak, running); }
  return peak;
}

test('unit:managed-worktree-root-pinned — a holder whose run starts late still runs alongside the other: the five-run gate waits for both holders to start (GY-3354)', async () => {
  const scratch = await temporaryDirectory('slots-straggler');
  // The second holder's run starts only after all three waiters have reported waiting, as a starved host delays it.
  // Opened on the waiters' lines alone, the gate let the first holder finish before it began.
  const fakeBin = join(scratch, 'fake-bin'), log = join(scratch, 'runs.log'), straggler = join(scratch, 'straggler');
  await mkdir(fakeBin, { recursive: true });
  await writeFile(join(fakeBin, 'npm'), `#!/bin/sh\nif mkdir "$RUN_LOG.1" 2>/dev/null; then :; elif mkdir "$RUN_LOG.2" 2>/dev/null; then while [ ! -e "$RUN_STRAGGLER" ]; do sleep 0.02; done; fi\necho "start $$" >> "$RUN_LOG"\nwhile [ ! -e "$RUN_GATE" ]; do sleep 0.02; done\necho "end $$" >> "$RUN_LOG"\n`);
  await chmod(join(fakeBin, 'npm'), 0o755);
  const environment = verificationEnvironment('owner/project', { PATH: [fakeBin, process.env.PATH].join(delimiter), GRAPHYARD_DATA_HOME: join(scratch, 'managed') });
  const { heldWhileWaiting, outcomes, events } = await fiveRunsTwoSlots(scratch, environment, log, {
    extraEnv: { RUN_STRAGGLER: straggler },
    onWaitersReady: async () => { await new Promise(done => setTimeout(done, 50)); await writeFile(straggler, ''); },
  });
  assert.equal(heldWhileWaiting, 2);
  assert.deepEqual(outcomes.map(outcome => outcome.code), Array(5).fill(0), 'every run completes');
  assert.equal(peakOf(events), 2, 'both holders ran at once: the bound was used');
});

test('unit:managed-worktree-root-pinned — a waiter queued behind a holder still claiming its slot waits to emit its wait line until a holder is in place (GY-3773)', async () => {
  const scratch = await temporaryDirectory('slots-wait-holder');
  const stop = new AbortController();
  let locker: ReturnType<typeof spawn> | undefined;
  let holder: Awaited<ReturnType<typeof acquireVerificationSlot>> | undefined;
  try {
    const directory = join(scratch, 'heavy-jobs'), queue = join(directory, 'queue'), ticket = join(queue, '1-000000000000001-claiming');
    await mkdir(queue, { recursive: true });
    await writeFile(ticket, 'owner/project');
    // Hold an older locked ticket in queue/ before any slot-N exists, as an admitted waiter does while flock runs inside tryTake.
    locker = spawn('flock', ['--exclusive', ticket, 'sh', '-c', 'echo locked; read _'], { stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise<void>((ready, fail) => {
      locker!.stdout!.once('data', () => ready());
      locker!.once('error', fail);
      locker!.once('exit', code => fail(new Error(`flock exited early (${code})`)));
    });

    const lines: string[] = [];
    const waiting = acquireVerificationSlot({ directory, slots: 1, label: 'npm test', project: 'owner/project', pollMs: 10, signal: stop.signal, onWait: line => lines.push(line) });
    waiting.catch(() => {});
    // Let the waiter poll while the older ticket is still claiming its slot and no slot-0 exists yet.
    await new Promise(done => setTimeout(done, 80));
    holder = await acquireVerificationSlot({ directory, slots: 1, firstSlot: 0, label: 'npm test', project: 'owner/project' });
    locker.stdin!.end();
    await rm(ticket, { force: true });

    await until(() => lines.length > 0, 'the waiter emits its wait line', 5_000, 10);
    assert.equal(lines.length, 1, 'the waiter reports its wait once');
    assert.match(lines[0], /waits for a host heavy-job slot: every Mainworks project on this host shares 1 at once, held by npm test \(owner\/project\) \[pid \d+/, 'the wait line names who holds the slot');

    holder.release();
    holder = undefined;
    const taken = await waiting;
    taken.release();
  } finally {
    stop.abort();
    holder?.release();
    locker?.stdin?.end();
    locker?.kill();
  }
});

test('unit:managed-worktree-root-pinned — a second holder takes the free slot without waiting while the first holder still has its ticket in queue/ (GY-3868)', async () => {
  const scratch = await temporaryDirectory('slots-holder-ticket');
  const stop = new AbortController();
  const lockers: ReturnType<typeof spawn>[] = [];
  const lockFile = async (path: string) => {
    const child = spawn('flock', ['--exclusive', path, 'sh', '-c', 'echo locked; read _'], { stdio: ['pipe', 'pipe', 'ignore'] });
    lockers.push(child);
    await new Promise<void>((ready, fail) => {
      child.stdout!.once('data', () => ready());
      child.once('error', fail);
      child.once('exit', code => fail(new Error(`flock exited early (${code})`)));
    });
  };
  try {
    const directory = join(scratch, 'heavy-jobs'), queue = join(directory, 'queue'), slot0 = join(directory, 'slot-0');
    const ticketName = '1-000000000000001-holding', ticketPath = join(queue, ticketName), ownerPath = join(slot0, 'owner.json');
    await mkdir(queue, { recursive: true });
    await mkdir(slot0, { recursive: true });
    await writeFile(ticketPath, 'owner/project');
    await writeFile(ownerPath, JSON.stringify({ locked: true, ticket: ticketName, pid: process.pid, label: 'npm test', project: 'owner/project', cwd: scratch, at: new Date().toISOString() }));
    // Hold both slot-0 and its older queue ticket, as a holder does between tryTake's renameSync and finally { ticket.leave() }.
    await lockFile(ownerPath);
    await lockFile(ticketPath);

    const lines: string[] = [];
    const timer = setTimeout(() => stop.abort(new Error('second holder blocked behind first holder\'s ticket')), 2_000);
    let taken: Awaited<ReturnType<typeof acquireVerificationSlot>> | undefined;
    try {
      taken = await acquireVerificationSlot({
        directory, slots: 2, label: 'npm test', project: 'owner/project', pollMs: 10, signal: stop.signal,
        onWait: line => { lines.push(line); stop.abort(new Error(`second holder emitted wait line while slot-1 was free: ${line}`)); },
      });
    } finally { clearTimeout(timer); }

    assert.equal(lines.length, 0, 'the second holder takes the free slot without emitting a wait line');
    assert.equal(taken.slot, 1, 'the second holder takes slot-1 alongside slot-0');
    const secondOwner = heldSlots(directory).find(entry => entry.slot === taken.slot)?.owner;
    assert.match(secondOwner?.ticket ?? '', /^1-\d{15}-/, 'a taken slot records its queue ticket so later waiters do not double-count it');
    taken.release();
  } finally {
    stop.abort();
    for (const child of lockers) { child.stdin?.end(); child.kill(); }
  }
});

test('unit:host-verification-slots — a sandboxed session is granted the lock directory, and an account PATH keeps the wrappers first', async () => {
  const scratch = await temporaryDirectory('slots-grant');
  // Codex under workspace-write refuses `mkdir slot-N` outside its grants, and the run would go
  // ahead unbounded: every session role grants the lock directory, created before launch.
  const worktree = join(scratch, 'worktree'), directory = join(scratch, 'heavy-jobs');
  const grant = withEnv({ GRAPHYARD_VERIFICATION_SLOTS_DIR: directory }, () => sessionSlotsGrant());
  assert.deepEqual(grant, [directory], 'the host lock directory is the only path the budget grants');
  assert.ok(existsSync(directory), 'the lock directory exists before the sandbox is asked to grant it');

  // Reviewer and producer: the reach accountLaunch adds to the Codex sandbox.
  const launch = accountLaunch({ kind: 'codex', approvals: 'auto', agentArgs: [], environment: {} }, null, { writable: ['/checkout', ...grant] });
  assert.equal(launch.args[launch.args.indexOf('--sandbox') + 1], 'workspace-write');
  assert.ok(launch.args.some((arg, index) => arg === '--add-dir' && launch.args[index + 1] === directory), `reviewer/producer launch grants ${directory}: ${launch.args.join(' ')}`);

  // Worker: its writable paths are granted and proved by the sandbox probe before it starts.
  const args = grantWorkerPaths('codex', ['--sandbox', 'workspace-write'], [worktree, ...grant], worktree);
  const probed: string[][] = [];
  verifyWorkerSandbox({ kind: 'codex', args }, worktree, [worktree, ...grant], (command, probeArgs) => { probed.push(probeArgs); return 'writable\n'; });
  assert.ok(probed[0].some(arg => arg.includes(`${JSON.stringify(directory)}="write"`)), 'the probe checks the lock directory is writable inside the sandbox');
  assert.ok(probed[0].includes(directory), 'and writes into it');

  // An account environment's own PATH never drops the wrappers.
  const harness = verificationEnvironment('owner/project', { PATH: '/usr/bin' });
  const tab = withVerificationPath(harness, { PATH: '/account/bin:/usr/bin', OTHER: 'x' });
  assert.deepEqual(tab.PATH.split(delimiter), [verificationBin, '/account/bin', '/usr/bin']);
  assert.equal(tab.OTHER, 'x');
  assert.equal(withVerificationPath(harness, {}).PATH, harness.PATH);
  assert.equal(withVerificationPath({}, { PATH: '/account/bin' }).PATH, '/account/bin', 'no slots, no wrappers');
});

});

const failedReview = (root: string, id: string) =>
  // Settlement runs in the background after the launch returns; a loaded host can take seconds.
  until(async () => {
    const record = (await readReviewLedger(root)).reviews.find(entry => entry.id === id)!;
    return record.state === 'failed' ? record : null;
  }, `headless review ${id} settles as failed`, 30_000, 10);
