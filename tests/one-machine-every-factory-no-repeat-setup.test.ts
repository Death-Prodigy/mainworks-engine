import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { shellQuote } from '../src/install/transport.js';
import { hostShimDigest, hostShimScript, hostShimScriptWithSigner, hostShimVerbs } from '../src/host-shim.js';
import { addHost, helperSigner, helperSigningKeyFile, hostsFile, probeHost, readHostReadings, readHosts, removeHost, setHostSessions } from '../src/hosts.js';
import { slotsDirectoryVariable } from '../src/master/verification-slots.js';
import { readShardHosts } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { fakeHosts, ownerLogin } from './helpers/fake-hosts.js';
import { patchEnv, withEnv } from './helpers/env.js';
import { dockerCreates, fixtureShim, shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4243 AC-1: On one Lead machine, a build machine prepared by factory A (the only step that
// may ask sudo) is used by factory B for trials and Builders with no host add, share, prepare or
// sudo; host add of a listed machine adds it without contacting sudo; removing a machine removes
// it for every factory there; a helper change shipped by B reaches the machine with no sudo and A
// keeps working on the older helper until it updates.

const proof = 'integration:one-machine-every-factory-no-repeat-setup';
const image = 'mainworks-trial:gy4243';
const files = Array.from({ length: 4 }, (_, index) => `tests/plain-${index}.test.ts`);

let ownerHome: string;
let legacyConfig: string;
let mainworksConfig: string;
let restoreBaseEnv: (() => void) | undefined;
let basePath: string | undefined;

before(async () => {
  ownerHome = await temporaryDirectory('gy4243-owner-home');
  legacyConfig = join(ownerHome, '.config', 'graphyard');
  mainworksConfig = join(ownerHome, '.config', 'mainworks');
  await mkdir(legacyConfig, { recursive: true });
  await mkdir(mainworksConfig, { recursive: true });
  basePath = process.env.PATH;
  restoreBaseEnv = patchEnv({
    HOME: ownerHome,
    GRAPHYARD_CLUSTER_HOME: undefined,
    MAINWORKS_CLUSTER_HOME: undefined,
  });
});

after(() => {
  restoreBaseEnv?.();
});

const withConfig = <T>(configDir: string, fn: () => Promise<T>): Promise<T> =>
  withEnv({ MAINWORKS_CONFIG_HOME: configDir, GRAPHYARD_CONFIG_HOME: undefined }, fn);

const probeOnce = { GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' };

test(`${proof} — prepare once from factory A, then factory B runs trials, Builders, helper/signer updates, host add and remove with no sudo`, { timeout: 300_000 }, async () => {
  // 1. Factory A (legacy ~/.config/graphyard) prepares one host fixture once — the only sudo call.
  const prepared = await fakeHosts('gy4243-prepare', [{ name: 'box', owner: true }]);
  const restorePath = patchEnv({ PATH: `${prepared.bin}:${basePath}` });
  const sudoCalls = async () => ((await readFile(join(prepared.host('box'), 'log'), 'utf8').catch(() => '')).match(/^sudo sh -c /gm) ?? []).length;

  const addedByA = await withConfig(legacyConfig, async () => {
    const res = await addHost(`${ownerLogin}@box`, { terminal: true, publicKey: prepared.publicKey });
    await setHostSessions('gy-compute@box', 2);
    return res;
  });
  assert.equal(addedByA.added, true, 'factory A records gy-compute@box');
  assert.equal(await sudoCalls(), 1, 'initial prepare from factory A is the only sudo call');

  // 2. Factory B (fresh ~/.config/mainworks) finds the machine already in the owner list with NO host add, share, or prepare.
  const bHosts = await withConfig(mainworksConfig, () => readHosts());
  assert.deepEqual(bHosts.map(h => h.target), ['gy-compute@box'], 'factory B sees the machine from the owner machine list');
  assert.equal(bHosts[0]!.sessions, 2, 'factory B sees the host session capacity');

  // Factory B places a Builder session on it with NO host add.
  const idle: ChildRun = async (command, args, options) => String(await defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, ...probeOnce } }))
    .replace(/^cores \d+$/m, 'cores 8').replace(/^load \S+$/m, 'load 0.00').replace(/^temp.*$/gm, '');
  const placedBuilder = await withConfig(mainworksConfig, () => remoteSessionHost('codex', () => [], idle));
  assert.equal(placedBuilder, 'gy-compute@box', 'factory B places a Builder on the host with no host add');
  assert.equal(await sudoCalls(), 1, 'still only the initial sudo call');

  // 3. Factory B runs a merge trial on the host fixture with NO host add.
  const shards = await shardHosts('gy4243-shards', ['box'], { [image]: `sha256:${'4243'.repeat(16)}` });
  const repo = await shardRepository('gy4243-repo', files, Object.fromEntries(files.map(name => [name, 'test("ok", () => {})\n'])));
  const restoreTrial = patchEnv({ GRAPHYARD_TRIAL_IMAGE: image, [slotsDirectoryVariable]: join(shards.root, 'slots') });

  const shardRun: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, ...probeOnce, PATH: `${shards.bin}:${basePath}` }, ...(command === 'node' ? { wrapper: undefined } : {}) });
  };

  const trialResult = await withConfig(mainworksConfig, async () => {
    const clusterTargets = (await readHosts()).map(h => h.target);
    return runTrial({
      root: repo.root,
      base: await temporaryDirectory('gy4243-trial-base'),
      mergeSha: repo.sha,
      changedFiles: files,
      timeoutMs: 240_000,
      cores: 2,
      run: shardRun,
      retries: 0,
      remote: {
        hosts: clusterTargets,
        read: async named => (await readShardHosts(named, shardRun, 2)).map(r => ({ ...r, cores: r.away ? 0 : 2, busy: 0, steal: 0, celsius: null })),
      },
    });
  });
  assert.equal(trialResult.build, 'pass', trialResult.logTail);
  assert.ok((await dockerCreates(shards.state('box'))).length > 0, 'factory B ran trial shards on the host with no host add');

  // 4. Machine on an older helper keeps working for factory A until it updates; then factory B ships a helper + signer change with NO sudo.
  const olderVerbs = hostShimVerbs.filter(v => v !== 'receive-image:4').join(' ');
  const olderDigest = 'a'.repeat(64);
  const olderScript = hostShimScript.replace(hostShimDigest, olderDigest).replace(hostShimVerbs.join(' '), olderVerbs);
  await rm(join(shards.home('box'), '.graphyard', 'shims'), { recursive: true, force: true });
  await writeFile(shards.shim, fixtureShim(olderScript, shards.root));
  const ownerSigner = await withConfig(legacyConfig, () => Promise.resolve(helperSigner()));
  await writeFile(join(shards.root, 'mainworks-helper-signers'), `mainworks-helper namespaces="mainworks-helper" ${ownerSigner}\n`);

  // Both factories read the older host as ready (not away) before update.
  const aBefore = await withConfig(legacyConfig, () => readHostReadings([], { run: shardRun, local: 'here', update: false }));
  const bBefore = await withConfig(mainworksConfig, () => readHostReadings([], { run: shardRun, local: 'here', update: false }));
  assert.equal(aBefore.find(r => r.host === 'gy-compute@box')?.away, false, 'factory A keeps working on older helper');
  assert.equal(bBefore.find(r => r.host === 'gy-compute@box')?.away, false, 'factory B keeps working on older helper');

  // Factory B updates the host's helper automatically (no sudo, no terminal).
  const bAfterUpdate = await withConfig(mainworksConfig, () => readHostReadings(bBefore, { run: shardRun, local: 'here', update: true }));
  const bBox = bAfterUpdate.find(r => r.host === 'gy-compute@box')!;
  assert.equal(bBox.away, false, bBox.reason);
  assert.equal(bBox.older, undefined, 'factory B updated the helper with no sudo');

  // Factory A immediately sees the updated helper too (one shared helper copy for gy-compute) and keeps working.
  const aAfterUpdate = await withConfig(legacyConfig, () => readHostReadings(aBefore, { run: shardRun, local: 'here', update: false }));
  const aBox = aAfterUpdate.find(r => r.host === 'gy-compute@box')!;
  assert.equal(aBox.away, false, aBox.reason);
  assert.equal(aBox.older, undefined, 'factory A sees the helper updated by factory B');

  // Signer change: factory B ships a helper carrying a new signer key (signed by the existing owner signer);
  // then a subsequent update signed by the NEW signer key is accepted with no sudo.
  const rotatedKeyDir = await temporaryDirectory('gy4243-rotated-signer');
  const rotatedKey = join(rotatedKeyDir, 'key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'rotated', '-f', rotatedKey], { stdio: 'ignore' });
  const rotatedPub = execFileSync('ssh-keygen', ['-y', '-f', rotatedKey], { encoding: 'utf8' }).trim().split(/\s+/).slice(0, 2).join(' ');
  const withNewSigner = fixtureShim(hostShimScriptWithSigner(rotatedPub), shards.root);
  const sigByOwner = execFileSync('ssh-keygen', ['-Y', 'sign', '-q', '-f', helperSigningKeyFile(legacyConfig), '-n', 'mainworks-helper'], { input: withNewSigner, encoding: 'utf8' });
  const d1 = createHash('sha256').update(withNewSigner).digest('hex');
  await shardRun('sh', ['-c', `printf %s ${shellQuote(sigByOwner + withNewSigner)} | ssh gy-compute@box "update-shim ${d1}"`]);
  const nextHelper = fixtureShim(hostShimScript, shards.root);
  const sigByRotated = execFileSync('ssh-keygen', ['-Y', 'sign', '-q', '-f', rotatedKey, '-n', 'mainworks-helper'], { input: nextHelper, encoding: 'utf8' });
  const d2 = createHash('sha256').update(nextHelper).digest('hex');
  await shardRun('sh', ['-c', `printf %s ${shellQuote(sigByRotated + nextHelper)} | ssh gy-compute@box "update-shim ${d2}"`]);
  const probeAfterSigner = await probeHost('gy-compute@box', shardRun);
  assert.equal(probeAfterSigner.ok, true, 'machine still answers after signer rotation with no sudo');

  // 5. host add of a listed machine adds it without contacting sudo.
  const addExisting = await withConfig(mainworksConfig, () => addHost(`${ownerLogin}@box`, { terminal: false }));
  assert.equal(addExisting.target, 'gy-compute@box');
  assert.equal(await sudoCalls(), 1, 'host add on a machine already in the owner list never contacts sudo');
  const afterAdd = await withConfig(mainworksConfig, () => readHosts());
  assert.equal(afterAdd.length, 1, 'still one entry in the owner machine list');
  assert.ok(existsSync(hostsFile(legacyConfig)), 'owner hosts.json exists');

  // 6. Removing the machine from factory B removes it for factory A as well.
  const removed = await withConfig(mainworksConfig, () => removeHost('gy-compute@box'));
  assert.equal(removed.removed, true, 'factory B removes gy-compute@box');
  assert.deepEqual(await withConfig(mainworksConfig, () => readHosts()), [], 'factory B sees machine removed');
  assert.deepEqual(await withConfig(legacyConfig, () => readHosts()), [], 'factory A also sees machine removed');

  restoreTrial();
  restorePath();
});

test(`${proof} — removeHost and lowering setHostSessions persist when both legacy and mainworks hosts.json exist`, async () => {
  const home = await temporaryDirectory('gy4243-sibling-hosts');
  const legacyDir = join(home, '.config', 'graphyard');
  const mainworksDir = join(home, '.config', 'mainworks');
  const legacyFile = join(legacyDir, 'machine', 'hosts.json');
  const mainworksFile = join(mainworksDir, 'machine', 'hosts.json');
  await mkdir(join(legacyDir, 'machine'), { recursive: true });
  await mkdir(join(mainworksDir, 'machine'), { recursive: true });

  const initial = [
    { target: 'gy-compute@box', addedAt: '2026-11-28T00:00:00.000Z', sessions: 3 },
    { target: 'gy-compute@keep', addedAt: '2026-11-28T00:00:00.000Z', sessions: 2 },
  ];
  await writeFile(legacyFile, JSON.stringify(initial, null, 2) + '\n');
  await writeFile(mainworksFile, JSON.stringify([
    { target: 'gy-compute@box', addedAt: '2026-11-28T00:00:00.000Z', sessions: 3 },
  ], null, 2) + '\n');

  const sessionReadyRun: ChildRun = async (command, args) => {
    if (command === 'ssh' && args.includes('-G')) return 'user gy-compute\nhostname box\nport 22\n';
    return [`shim ${hostShimDigest}`, `verbs ${hostShimVerbs.join(' ')}`, 'user 1001 gy-compute', 'compose 5.6.1', 'cores 8', 'load 0.10', 'cpu 100 0 100 800 0 0 0 0 0 0', 'runs 0'].join('\n');
  };

  // Lowering sessions from 3 to 1 persists across both config homes.
  await withEnv({ HOME: home, MAINWORKS_CONFIG_HOME: mainworksDir, GRAPHYARD_CONFIG_HOME: undefined, MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined }, async () => {
    await setHostSessions('gy-compute@box', 1, { run: sessionReadyRun });
    assert.equal((await readHosts()).find(h => h.target === 'gy-compute@box')?.sessions, 1, 'lowering sessions to 1 persists');
  });
  await withEnv({ HOME: home, MAINWORKS_CONFIG_HOME: legacyDir, GRAPHYARD_CONFIG_HOME: undefined, MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined }, async () => {
    assert.equal((await readHosts()).find(h => h.target === 'gy-compute@box')?.sessions, 1, 'legacy config sees lowered sessions');
  });

  // Closing a host to sessions (0) persists even when sibling previously held a higher value.
  await withEnv({ HOME: home, MAINWORKS_CONFIG_HOME: mainworksDir, GRAPHYARD_CONFIG_HOME: undefined, MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined }, async () => {
    await setHostSessions('gy-compute@box', 0);
    assert.equal((await readHosts()).find(h => h.target === 'gy-compute@box')?.sessions, 0, 'closing host to sessions (0) persists');
  });

  // Even without rewriting sibling, primary's explicit 0 is not undone by sibling's higher value.
  await writeFile(mainworksFile, JSON.stringify([
    { target: 'gy-compute@box', addedAt: '2026-11-28T00:00:00.000Z', sessions: 5 },
  ], null, 2) + '\n');
  await withEnv({ HOME: home, MAINWORKS_CONFIG_HOME: legacyDir, GRAPHYARD_CONFIG_HOME: undefined, MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined }, async () => {
    assert.equal((await readHosts()).find(h => h.target === 'gy-compute@box')?.sessions, 0, 'primary sessions=0 is not overridden by sibling sessions=5');
  });

  // Removing a host removes it from the merged list so it does not reappear from the sibling file.
  await withEnv({ HOME: home, MAINWORKS_CONFIG_HOME: mainworksDir, GRAPHYARD_CONFIG_HOME: undefined, MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined }, async () => {
    const res = await removeHost('gy-compute@box');
    assert.equal(res.removed, true);
    assert.deepEqual((await readHosts()).map(h => h.target), ['gy-compute@keep'], 'removed host does not reappear from sibling hosts.json');
  });
  await withEnv({ HOME: home, MAINWORKS_CONFIG_HOME: legacyDir, GRAPHYARD_CONFIG_HOME: undefined, MAINWORKS_CLUSTER_HOME: undefined, GRAPHYARD_CLUSTER_HOME: undefined }, async () => {
    assert.deepEqual((await readHosts()).map(h => h.target), ['gy-compute@keep'], 'legacy config also sees host removed');
  });
});
