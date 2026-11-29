import { pendingHeadless } from './helpers/pending-review.js';
// GY-866: no session Mainworks launches starts where the master starts. Every role's launch is
// built here the way the loop builds it — the real launch functions against a stubbed Herdr — and
// the pane's `--cwd`, the launch files' checkout and the runtime's recorded working folder must be
// the session's own managed checkout (or its assigned worktree, or the loop's scratch checkout for
// the sessions that have none), never the coordinator checkout.
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Work } from '../src/model.js';
import { bwrapOnPath, readOnlyMountWrapper } from '../src/master/confinement.js';
import { dataDirectory, worktreeRoot } from '../src/install/worktree-root.js';
import { atomicPrivateWrite, loadMasterConfig, saveProducerProfile, setupMaster } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { type WorkerProfile } from '../src/master/profiles.js';
import { launchProducer, readProducerLedger } from '../src/producer.js';
import { launchReview, saveReviewerProfile } from '../src/reviewer.js';
import { expandTypedCommand, startedAtOnce } from './helpers/launch-shell.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { recordedRuns } from './helpers/headless-runs.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';

const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const H = sha40('a1'), B = sha40('b1');
const at = '2026-09-24T10:00:00.000Z';
const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
const registerLaunch = async () => ({ launch: 'fixture-launch' });

function work(overrides: Partial<Work> = {}): Work {
  const candidate = { sha: H, baseSha: B, pr: 866, branch: 'graphyard/gy-866-7', author: 'implementer' };
  return workFixture({ id: 'work-866', key: 'GY-866', title: 'Sessions start in their own checkout', priority: 0,
    criteria: [{ id: 'AC-1', text: 'Own checkout', proofs: ['unit:session-cwd-own-checkout'] }],
    stage: 'review', revision: 7, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
    workspaces: [{ host: 'h', path: '/w/gy-866', branch: 'graphyard/gy-866-7', epoch: 1, owner: 'implementer' }], candidate, submission: { epoch: 1, pr: 866 },
    observation: observationFixture(candidate), gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }], ...overrides });
}
const ready = () => work({ stage: 'ready', submission: null, candidate: null, observation: null, gates: [{ name: 'ready', passed: true, reasons: [] }] });
/**
 * A master installed in a throwaway repository — the coordinator checkout of these tests — with
 * its credentials beside it, an approver and an operator-agent, and the managed worktree root
 * pointed at its own temporary directory. The repository holds one commit.
 */
async function installed() {
  const { root: directory, git } = await gitRepo({ label: 'session-cwd' });
  const credentials = await temporaryDirectory('session-cwd-credentials');
  await writeFile(join(directory, '.gitignore'), '.graphyard/\n');
  await mkdir(join(directory, 'src'), { recursive: true });
  await mkdir(join(directory, 'tests'), { recursive: true });
  await mkdir(join(directory, 'bin'), { recursive: true });
  await writeFile(join(directory, 'src', 'loop.ts'), 'export const loop = 1;\n');
  await writeFile(join(directory, 'bin', 'graphyard.mjs'), '#!/usr/bin/env node\n');
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await setupMaster(directory, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: join(directory, 'bin', 'graphyard.mjs'), credentialDirectory: credentials, herdrWorkspace: 'wC' }, coordinatorStatus as typeof fetch);
  const token = async (name: string) => { const file = join(credentials, `${name}.token`); await writeFile(file, `${name}-token-`.padEnd(40, 'x'), { mode: 0o600 }); return file; };
  const config = await loadMasterConfig(directory);
  // Session checkouts go to a durable root of the fixture's own, outside the data directory's shared
  // worktrees/, so a reclaim pass never sweeps the neighbouring roots every other run left there.
  await mkdir(join(dataDirectory(), 'session-cwd'), { recursive: true });
  const managed = await temporaryDirectory('root', join(dataDirectory(), 'session-cwd'));
  await atomicPrivateWrite(join(directory, '.graphyard/master.json'), { ...config, approver: { id: 'graphyard-approver-project', credentialFile: await token('approver') }, operatorAgent: { id: 'graphyard-operator-project', credentialFile: await token('operator') }, run: { ...config.run, worktreeRoot: managed } });
  git('add', '.'); git('commit', '-q', '-m', 'base');
  const head = git('rev-parse', 'HEAD');
  const fullConfig = await loadMasterConfig(directory);
  return { root: directory, head, token, config: fullConfig, cleanup: async () => {
  } };
}

/** A Herdr stub whose runtimes start at once; it records every `tab create` line and every expanded launch. */
function herdr() {
  const typed: ReturnType<typeof expandTypedCommand>[] = [], tabs: string[][] = [], pasted: string[] = [];
  let panes = 0;
  const run = (_command: string, args: string[]) => {
    if (args[0] === 'tab' && args[1] === 'create') { panes++; tabs.push(args); return JSON.stringify({ result: { root_pane: { pane_id: `pane-${panes}`, tab_id: `tab-${panes}` } } }); }
    if (args[0] === 'pane' && args[1] === 'run') typed.push(expandTypedCommand(args[3]));
    if (args[0] === 'agent' && args[1] === 'prompt') pasted.push(args[3]);
    return startedAtOnce(args) ?? JSON.stringify({ result: {} });
  };
  return { run, typed, tabs, pasted };
}
const paneCwd = (tab: string[]) => { const index = tab.indexOf('--cwd'); return index >= 0 ? tab[index + 1] : null; };
/** The checkout the launch files were written in: the stem's path before its `.graphyard/launch/` segment. */
const checkoutOfStem = (stem: string | null) => stem && stem.includes(`${sep}.graphyard${sep}launch${sep}`) ? stem.slice(0, stem.indexOf(`${sep}.graphyard${sep}launch${sep}`)) : null;
/** Outside the coordinator checkout: another tree altogether, or Mainworks's own managed area under `.graphyard/`. */
const outsideCoordinator = (path: string, coordinatorRoot: string) => {
  const directory = resolve(path), base = resolve(coordinatorRoot);
  return directory !== base && (!directory.startsWith(`${base}${sep}`) || directory.startsWith(`${base}${sep}.graphyard${sep}`));
};

/**
 * What the session's request does first, from where it starts: reach the repository and add the
 * detached worktree of the head it judges at the path it was allocated. The fixture's origin is
 * not reachable, so the head is the commit the repository already holds.
 */
const obtainsCode = (start: string, worktree: string, commit: string, coordinatorRoot?: string) => {
  const wrapper = (coordinatorRoot && process.platform === 'linux' && bwrapOnPath()) ? readOnlyMountWrapper({ coordinatorRoot, sessionDirectory: start }) : [];
  const cmd = [...wrapper, 'git', 'worktree', 'add', '--detach', '--quiet', worktree, commit];
  execFileSync(cmd[0], cmd.slice(1), { cwd: start, stdio: 'ignore' });
  return existsSync(join(worktree, 'src', 'loop.ts'));
};

test('unit:session-cwd-own-checkout — a reviewer session starts its headless runtime in its own managed checkout, never in the coordinator checkout', async () => {
  const fixture = await installed();
  try {
    const { root, head, cleanup } = fixture;
    const home = await temporaryDirectory('session-cwd-claude-home');
    const stub = herdr();
    await saveReviewerProfile(root, { name: 'reviewer-claude', agentName: 'review-claude-1', kind: 'claude', agentArgs: ['--setting-sources', 'user'], environment: { CLAUDE_CONFIG_DIR: home } });
    let runtimeDirectory = '';
    const launched = await launchReview(root, work(), 'reviewer-claude', [], new Date().toISOString(), { headless: (command, args, options) => { runtimeDirectory = options.cwd; return pendingHeadless(command, args, options); }, run: stub.run, registerLaunch, requestId: 'review-request', probe: registryFixture((await loadMasterConfig(root)).hostId!, ['claude'], ['reviewer'], 4, home).probe });
    const pane = runtimeDirectory;
    assert.ok(pane, 'the headless reviewer has an explicit cwd');
    assert.deepEqual(stub.tabs, [], 'no pane is opened');
    assert.ok(outsideCoordinator(pane!, root), `the reviewer pane opens outside the coordinator checkout, not ${pane}`);
    const sessionCheckout = launched.checkout;
    assert.ok(sessionCheckout, 'the launch files are written in a checkout of their own');
    assert.ok(outsideCoordinator(sessionCheckout!, root), 'the launch files live outside the coordinator checkout');
    assert.equal(resolve(pane!), resolve(sessionCheckout!), 'the pane opens exactly where the session checkout is');
    assert.ok(obtainsCode(pane!, join(pane!, 'checkout'), head, root), 'the git fetch and git worktree add its request runs from where it starts reach the repository');
    // The process-level folder the runtime starts in is the session checkout too: the launch's
    // cwd is what the folder-trust step records, and it records the checkout and only it.
    const projects = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).projects as Record<string, { hasTrustDialogAccepted?: boolean }>;
    assert.equal(projects[realpathSync(resolve(sessionCheckout!))]?.hasTrustDialogAccepted, true, 'the runtime starts in the session checkout');
    assert.equal(projects[realpathSync(resolve(root))], undefined, 'the coordinator checkout is never recorded as the folder the runtime starts in');
    await cleanup();
  } finally { await fixture.cleanup(); }
});

test('unit:session-cwd-own-checkout — a producer session opens its pane and starts its runtime in its own managed checkout, never in the coordinator checkout', async () => {
  const fixture = await installed();
  try {
    const { root, head, config, cleanup } = fixture;
    const home = await temporaryDirectory('session-cwd-producer-home');
    const stub = herdr();
    const proof = 'integration:session-cwd-producer';
    await saveProducerProfile(root, { name: 'producer-claude', principal: 'proof-runner', agentName: 'produce-claude', kind: 'claude', agentArgs: ['--setting-sources', 'user'], credentialFile: await fixture.token('producer'), environment: { CLAUDE_CONFIG_DIR: home } },
      async () => ({ actor: { id: 'proof-runner', role: 'producer', proofs: ['unit:*', 'integration:*'] } }));
    const request = { id: 'produce-request', kind: 'producer', sha: H, baseSha: B, policyRevision: 1, pr: 866, group: 'integration', proofs: [proof], state: 'requested', requestedAt: new Date().toISOString(), reason: 'r' } as any;
    const item = work({ criteria: [{ id: 'AC-1', text: 'Own checkout', proofs: [proof] }], implementers: ['implementer'], autoDispatch: { review: null, producers: [request], history: [] } } as Partial<Work>);
    const profile = (await loadMasterConfig(root)).producers.find(entry => entry.name === 'producer-claude')!;
    const launched = await launchProducer(root, item, request, profile, [], new Date().toISOString(), { run: stub.run, probe: registryFixture((await loadMasterConfig(root)).hostId!, ['claude'], ['producer'], 4, home).probe });
    assert.equal(stub.tabs.length, 1, 'one Herdr tab is created for the producer');
    const pane = paneCwd(stub.tabs[0]);
    assert.ok(pane, 'the producer pane is created with an explicit --cwd');
    assert.ok(outsideCoordinator(pane!, root), `the producer pane opens outside the coordinator checkout, not ${pane}`);
    assert.equal(dirname(resolve(launched.checkout)), resolve(worktreeRoot(root, config)), 'the producer checkout sits under the managed worktree root');
    assert.equal((await readProducerLedger(root)).producers[0].checkout, launched.checkout, 'the session record owns that checkout');
    assert.equal(resolve(pane!), resolve(launched.checkout), 'the pane opens exactly in the producer\'s managed checkout');
    assert.equal(resolve(checkoutOfStem(stub.typed[0].stem)!), resolve(launched.checkout), 'the launch files are written in that checkout');
    // The runtime's own working folder is the checkout too: the folder-trust step records it and only it.
    const projects = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).projects as Record<string, { hasTrustDialogAccepted?: boolean }>;
    assert.equal(projects[realpathSync(resolve(launched.checkout))]?.hasTrustDialogAccepted, true, 'the runtime starts in the producer checkout');
    assert.equal(projects[realpathSync(resolve(root))], undefined, 'the coordinator checkout is never recorded as the folder the runtime starts in');
    assert.ok(obtainsCode(pane!, join(launched.checkout, 'checkout'), head, root), 'the git fetch and git worktree add its request runs from where it starts reach the repository');
    await cleanup();
  } finally { await fixture.cleanup(); }
});

test('unit:session-cwd-own-checkout — a worker run starts in its assigned worktree, never in the coordinator checkout', async () => {
  const fixture = await installed();
  try {
    const { root, cleanup } = fixture;
    const worker = recordedRuns();
    const profile: WorkerProfile = { name: 'worker-oc', principal: 'worker-a', agentName: 'eng-oc', mode: 'launch', kind: 'opencode', credentialFile: await fixture.token('worker'), agentArgs: [], approvals: 'auto', environment: {} };
    const assigned = await temporaryDirectory('session-cwd-worktree');
    await dispatchWork(root, ready(), profile, { allWork: [ready()], prepare: async () => ({ epoch: 4, path: assigned, base: 'c'.repeat(40) }), release: async () => {}, headless: worker.exec, probe: registryFixture((await loadMasterConfig(root)).hostId!, ['opencode']).probe });
    assert.equal(worker.runs.length, 1, 'one headless run is started for the worker');
    assert.equal(resolve(worker.runs[0]!.cwd), resolve(assigned), 'the worker runs in its assigned worktree');
    assert.ok(outsideCoordinator(worker.runs[0]!.cwd, root), 'the assigned worktree is outside the coordinator checkout');
    await cleanup();
  } finally { await fixture.cleanup(); }
});
