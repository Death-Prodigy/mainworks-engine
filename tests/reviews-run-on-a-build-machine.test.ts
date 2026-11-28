import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { listen } from './helpers/http-server.js';
import { until } from './helpers/until.js';
import { dockerCreates, git, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { Store } from '../src/store.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { coolSessionHost, setHostSessions } from '../src/hosts.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { Principal, Work } from '../src/model.js';
import { launchReview, readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { headlessArgv } from '../src/headless-argv.js';
import { liveSessionHosts, runningReviewPlaces, spawnHeadless } from '../src/headless-session.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { trialImage } from '../src/merge-writer/trial-container.js';
import { clearRuns, liveRun } from '../src/runner/registry.js';
import { freePort } from '../src/serve-app.js';

// GY-4131 AC-1: reviews run on the build machines too. A fixture host (the real graphyard-host-shim, Docker's
// read-only-root stand-in, where --tmpfs is memory) is opened to sessions; a code review and a product review
// launch as the loop launches them and the builders' placement picks the host for both. Each session runs
// there in a container through the same hand-over a builder's does; the product review's head is built and
// served there, and the reviewer reaches it there. Master status names where each review runs while it runs,
// and both verdicts are recorded through review post's own route. With no session room on the host, both run
// on this machine. A remote shard's /tmp and HOME are tmpfs, which setupMaster refuses as a managed worktree
// root, so this file names a local-only word and the trial keeps it on this machine.

const proof = 'integration:reviews-run-on-a-build-machine';
/** The session's image is the CLI's own trial image, as the loop's `host session` child reads it. */
const image = trialImage();
const target = 'gy-compute@reviewhost';
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const now = () => new Date().toISOString();
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
let store: Store, close: (() => Promise<void>) | undefined, url: string;
let hosts: ShardHostsFixture, hostsFile: string, root: string, base: string, head: string, depHead: string, gate: string;
const previous = { PATH: process.env.PATH, HOME: process.env.HOME };

/** The stand-in reviewer: it waits for the test's go, walks the served head when its request names one, and answers with one verdict. */
const reviewer = (gateDirectory: string) => `#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
const last = process.argv[process.argv.length - 1] ?? '';
const request = /GY-\\d+/.test(last) ? last : readFileSync(0, 'utf8');
const served = /served for this review at (http:\\/\\/[^\\s]+?) /.exec(request)?.[1];
const key = /GY-\\d+/.exec(request)[0];
(async () => {
  while (!existsSync(${JSON.stringify(gateDirectory)} + '/' + key)) await new Promise(done => setTimeout(done, 100));
  const page = served ? await fetch(served).then(response => response.text(), error => 'unreachable: ' + error.message) : 'no app';
  console.log(JSON.stringify({ verdict: 'APPROVE', body: 'Reviewed in ' + process.cwd() + ': ' + page + '\\nAC-1 met — the head does what it says.', findings: [] }));
})();
`;
/** The fixture host's probe reads this machine's own cores, load and sensors; placement here is judged by session room, so it reads an idle, cool host. */
const idle: ChildRun = async (command, args, options) => String(await defaultChildRun(command, args, options)).replace(/^cores \d+$/m, 'cores 8').replace(/^load \S+$/m, 'load 0.00').replace(/^temp.*$/gm, '');
const placement = (kind: string) => remoteSessionHost(kind, () => liveSessionHosts(root), idle, hostsFile);

before(async () => {
  store = await withDatabase('reviews-run-on-a-build-machine'); await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  ({ url, close } = await listen(server(engine, [{ ...coordinator, token: coordinatorToken }])));
  hosts = await shardHosts('reviews-on-host', ['reviewhost'], { [image]: `sha256:${'4131'.repeat(16)}` });
  await mkdir(hosts.state('reviewhost'), { recursive: true });
  await writeFile(join(hosts.state('reviewhost'), 'read-only-root'), '');
  hostsFile = join(hosts.root, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, addedAt: new Date().toISOString() }]));
  const serveIt = (marker: string) => `import { createServer } from 'node:http';
createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>candidate-marker: ${marker}</h1>'); }).listen(Number(process.env.PORT), '127.0.0.1');
`;
  // A merge trial running this case holds 4391 itself, so the fixture's declared serve address uses a free port.
  const declaredPort = await freePort();
  const repository = await shardRepository('reviews-on-host-root', [], {
    'graphyard.json': JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: `http://127.0.0.1:${declaredPort}/`, readySeconds: 30 } } }),
    'serve-it.mjs': serveIt('base'),
  });
  root = repository.root; base = repository.sha;
  git(root, 'config', 'user.name', 'Worker'); git(root, 'config', 'user.email', 'worker@example.com');
  await writeFile(join(root, 'serve-it.mjs'), serveIt('the head'));
  git(root, 'commit', '-qam', 'the head');
  head = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', base);
  await writeFile(join(root, 'serve-it.mjs'), `import { createServer } from 'node:http';
import { label } from 'dep-marker';
createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>candidate-marker: ' + label + '</h1>'); }).listen(Number(process.env.PORT), '127.0.0.1');
`);
  git(root, 'commit', '-qam', 'the head with dependency');
  depHead = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', base);
  await mkdir(join(root, 'node_modules', 'dep-marker'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'dep-marker', 'package.json'), JSON.stringify({ name: 'dep-marker', type: 'module', exports: './index.mjs' }));
  await writeFile(join(root, 'node_modules', 'dep-marker', 'index.mjs'), "export const label = 'from-node-modules';\n");
  git(root, 'remote', 'add', 'origin', 'https://github.com/owner/project.git');
  git(root, 'update-ref', 'refs/remotes/origin/main', base);
  const tools = await temporaryDirectory('reviews-on-host-tools');
  gate = await temporaryDirectory('reviews-on-host-gate');
  await writeFile(join(tools, 'claude'), reviewer(gate), { mode: 0o755 });
  await writeFile(join(tools, 'agent-browser'), '#!/bin/sh\necho browser\n', { mode: 0o755 });
  // The worker image holds the runtime and Node on the build machine: the host's own programs, as its container sees them.
  const hostBin = join(hosts.root, 'hosts', 'reviewhost', 'bin');
  await writeFile(join(hostBin, 'claude'), reviewer(gate), { mode: 0o755 });
  for (const program of ['node', 'npm']) await symlink(join(process.execPath, '..', program), join(hostBin, program)).catch(() => {});
  process.env.PATH = `${hosts.bin}:${tools}:${join(process.execPath, '..')}:${previous.PATH}`;
  // The loop's `host session` child keeps its session pauses under its own home: this one, never the user's.
  process.env.HOME = await temporaryDirectory('reviews-on-host-home');
  await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: await temporaryDirectory('reviews-on-host-credentials'), herdrWorkspace: 'w',
    run: { worktreeRoot: await temporaryDirectory('reviews-on-host-checkouts'), reviewerProfile: 'review-claude' } });
  const config = await loadMasterConfig(root);
  await new AgentRegistry(store).mutate(coordinator, 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'opus', id: 'opus' }],
    accounts: [{ name: 'review-claude-account', runtime: 'claude', model: 'opus', credential: { host: config.hostId, home: null } }],
    roles: [{ name: 'reviewer', accounts: ['review-claude-account'], concurrency: 8, policy: {} }], reason: 'fixture' }, randomUUID());
  await saveReviewerProfile(root, { name: 'review-claude', agentName: 'review-claude-1', kind: 'claude', agentArgs: [], accounts: ['review-claude-account'] });
});
after(async () => {
  clearRuns();
  Object.assign(process.env, previous);
  await close?.();
  if (store) await store.close();
});

async function item(key: string, options: { sha?: string; criteriaText?: string } = {}): Promise<Work> {
  const sha = options.sha ?? head;
  const candidate = { sha, baseSha: base, pr: 7, branch: `graphyard/${key.toLowerCase()}-1`, author: 'graphyard-claude-1' };
  const work = workFixture({ id: randomUUID(), key, title: `Item ${key}`, priority: 1, stage: 'review', revision: 3, epoch: 1,
    criteria: [{ id: 'AC-1', text: options.criteriaText ?? 'The feature works for the person using it', proofs: [proof] }], createdAt: now(), updatedAt: now(), stageEnteredAt: now(),
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }], candidate, submission: { epoch: 1, pr: 7 },
    gates: [], implementers: ['graphyard-claude-1'], pipeline: { attempts: [], submittedAt: null, resubmittedAt: null, reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } },
    observation: { source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['serve-it.mjs'], scopeFiles: [{ path: 'serve-it.mjs', status: 'modified', sha, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true } as never });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  return work;
}
/** The body of the verdict the control plane recorded for `key`. */
const postedBody = async (key: string) => String((await store.pool.query<{ payload: { body: string } }>("SELECT payload FROM events WHERE payload->>'key' = $1 AND payload ? 'body' ORDER BY seq DESC LIMIT 1", [key])).rows[0]?.payload.body);
/** Commands run as the loop runs them; the contained dependency install is the shared fixture's, so it installs nothing. */
const run: ChildRun = async (command, args, options) => command.endsWith('bwrap') ? '' : execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env });

/** Launch a code review and a product review, see where status says each runs, let them answer, and return both recorded verdicts. */
async function reviewBoth(codeKey: string, productKey: string) {
  const [code, product] = [await item(codeKey), await item(productKey)];
  const codeLaunch = await launchReview(root, code, 'review-claude', [], now(), { run, headless: spawnHeadless, sessionHost: placement });
  const productLaunch = await launchReview(root, product, 'review-claude', [], now(), { run, headless: spawnHeadless, sessionHost: placement, product: true });
  await until(async () => runningReviewPlaces(root).length === 2, 'both review runs to start', 120_000, 50);
  const places = runningReviewPlaces(root).sort((a, b) => a.work.localeCompare(b.work));
  await Promise.all([codeKey, productKey].map(key => writeFile(join(gate, key), '')));
  const verdicts = async () => {
    const ledger = await readReviewLedger(root);
    return [codeLaunch, productLaunch].map(launch => ledger.reviews.find(record => record.id === launch.review)!);
  };
  await until(async () => (await verdicts()).every(record => !!record.verdict && !liveRun(record.agentName)), 'both verdicts to be recorded', 240_000, 50);
  return { places, records: await verdicts() };
}

test(`${proof} — a code review and a product review run on a build machine with room, the product review's head served there; status names the host; both verdicts recorded`, { timeout: 400_000 }, async () => {
  await setHostSessions(target, 2, { file: hostsFile });
  const created = (await dockerCreates(hosts.state('reviewhost'))).length;
  const { places, records } = await reviewBoth('GY-9501', 'GY-9502');
  assert.deepEqual(places, [{ work: 'GY-9501', host: target }, { work: 'GY-9502', host: target }], 'master status names the build machine each review runs on');
  const sessions = (await dockerCreates(hosts.state('reviewhost'))).slice(created).filter(words => words.some(word => word.startsWith('mainworks-session-')));
  assert.equal(sessions.length, 2, 'each review ran in a session container on the build machine');
  for (const record of records) assert.equal(record.verdict!.state, 'APPROVED', `${record.key}'s verdict is recorded`);
  for (const record of records) assert.equal(record.sha, head, `${record.key}'s verdict binds the head`);
  const [code, product] = [await postedBody('GY-9501'), await postedBody('GY-9502')];
  assert.match(code, new RegExp(`Reviewed in ${records[0]!.checkout}/checkout: no app`), 'the code review ran in the checkout of the head');
  assert.match(product, /candidate-marker: the head/, 'the product reviewer walked the head served on the build machine');
});

test(`${proof} — with no session room on the build machine, the code review and the product review run on this machine`, { timeout: 400_000 }, async () => {
  await setHostSessions(target, 0, { file: hostsFile });
  const created = (await dockerCreates(hosts.state('reviewhost'))).length;
  const { places, records } = await reviewBoth('GY-9503', 'GY-9504');
  assert.deepEqual(places, [{ work: 'GY-9503', host: null }, { work: 'GY-9504', host: null }], 'master status says both run on this machine');
  assert.equal((await dockerCreates(hosts.state('reviewhost'))).slice(created).filter(words => words.some(word => word.startsWith('mainworks-session-'))).length, 0, 'no session went to the build machine');
  for (const record of records) assert.equal(record.verdict!.state, 'APPROVED', `${record.key}'s verdict is recorded`);
  assert.match(await postedBody('GY-9504'), /candidate-marker: the head/, 'the product reviewer walked the head served here');
});

test('unit:reviews-run-on-a-build-machine-pinned — this file never goes to a remote shard, whose tmpfs refuses the review checkouts', async () => {
  const { remoteableTestFile } = await import('../src/merge-writer/remote-shards.js');
  assert.equal(remoteableTestFile(await readFile(new URL(import.meta.url), 'utf8')), false);
});

test(`${proof} — remote headlessArgv keeps the bare runtime name even when the Lead uses a mise shim`, async () => {
  const miseRoot = await temporaryDirectory('reviews-mise-shim');
  const shims = join(miseRoot, 'shims');
  const installBin = join(miseRoot, 'installs', 'claude', '1.0.0', 'bin');
  await mkdir(shims, { recursive: true });
  await mkdir(installBin, { recursive: true });
  await writeFile(join(shims, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(installBin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${shims}:${process.env.PATH}` };
  const remoteArgv = await headlessArgv({ kind: 'claude', args: [], remote: true }, 'REQUEST', env);
  assert.equal(remoteArgv[0], 'claude', 'remote launch keeps the bare program name for the container PATH');
  const localArgv = await headlessArgv({ kind: 'claude', args: [] }, 'REQUEST', env);
  assert.equal(localArgv[0], join(installBin, 'claude'), 'local launch still resolves the mise shim');
});

test(`${proof} — product review fallback to Lead machine prepares dependencies and serves the head locally`, { timeout: 400_000 }, async () => {
  await setHostSessions(target, 2, { file: hostsFile });
  // Case 1: prompt exceeds 64 KiB, so startHeadlessSession keeps the product review local even when a host was chosen.
  const large = await item('GY-9505', { sha: depHead, criteriaText: `The feature works ${'x'.repeat(70 * 1024)}` });
  const largeLaunch = await launchReview(root, large, 'review-claude', [], now(), { run, headless: spawnHeadless, sessionHost: async () => target, product: true });
  await writeFile(join(gate, 'GY-9505'), '');
  await until(async () => {
    const record = (await readReviewLedger(root)).reviews.find(entry => entry.id === largeLaunch.review);
    return !!record && (!!record.verdict || record.state !== 'pending') && !liveRun(record.agentName);
  }, 'large-prompt fallback review to settle', 120_000, 50);
  const largeRecord = (await readReviewLedger(root)).reviews.find(entry => entry.id === largeLaunch.review)!;
  assert.equal(largeRecord.verdict?.state, 'APPROVED', `large-prompt local fallback approves (${largeRecord.resolution ?? 'no resolution'})`);
  assert.ok(largeRecord.serve, 'large-prompt local fallback serves the head via serveReviewHead');
  assert.match(await postedBody('GY-9505'), /candidate-marker: from-node-modules/, 'large-prompt local fallback served the head with shared node_modules');

  // Case 2: host is cooled down when runRemoteSession runs, so host session falls back to this machine.
  await coolSessionHost(target, 'host busy');
  const cooled = await item('GY-9506', { sha: depHead });
  const cooledLaunch = await launchReview(root, cooled, 'review-claude', [], now(), { run, headless: spawnHeadless, sessionHost: async () => target, product: true });
  await writeFile(join(gate, 'GY-9506'), '');
  await until(async () => {
    const record = (await readReviewLedger(root)).reviews.find(entry => entry.id === cooledLaunch.review);
    return !!record && (!!record.verdict || record.state !== 'pending') && !liveRun(record.agentName);
  }, 'host-cooldown fallback review to settle', 120_000, 50);
  const cooledRecord = (await readReviewLedger(root)).reviews.find(entry => entry.id === cooledLaunch.review)!;
  assert.equal(cooledRecord.verdict?.state, 'APPROVED', `host-cooldown local fallback approves (${cooledRecord.resolution ?? 'no resolution'})`);
  assert.ok(cooledRecord.serve, 'host-cooldown local fallback serves the head via serveReviewHead');
  assert.match(await postedBody('GY-9506'), /candidate-marker: from-node-modules/, 'host-cooldown local fallback served the head with shared node_modules');
});
