import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimScript, hostShimVerbs, trialVerbs } from '../src/host-shim.js';
import { addHost, helperSigner, helperSigningKeyFile, probeHost, readHosts, removeHost, setHostSessions, syncClusterHosts } from '../src/hosts.js';
import { createLoginHomeClient, ensureLoginHomeTokenFile, startLoginHomeServer } from '../src/login-home.js';
import { readShardHosts } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { slotsDirectoryVariable } from '../src/master/verification-slots.js';
import { remoteSessionHost, runRemoteSession } from '../src/remote-session.js';
import { patchEnv, withEnv } from './helpers/env.js';
import { fakeHosts } from './helpers/fake-hosts.js';
import { dockerCreates, fixtureShim, git, shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4244 AC-1: a factory on a second Lead machine of the same owner sees the build machines
// another factory prepared, and its trials and Builders run there after one signed request from
// an already-trusted factory adds its key; no sudo or terminal step is asked of the owner.

const proof = 'integration:second-lead-machine-joins-cluster';
const keyA = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK8q6YQk2xPpQ0n3Wl1m8VbR0bNfH2s7x9uJtLqXw5aZ lead-a';
const keyB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHTV6f52ARa/vlYRkS8yKc4Chbk2xf06bI6Tny1m2lZq lead-b';
const blobB = keyB.split(' ')[1]!;

const basePath = process.env.PATH;

let dir: string;
let configA1: string;
let hosts1: Awaited<ReturnType<typeof fakeHosts>>;
before(async () => {
  dir = await temporaryDirectory('second-lead-joins');
  // Prepare Test 1's fake host before both tests run concurrently so neither mutates GRAPHYARD_CONFIG_HOME during the other.
  configA1 = join(dir, 'lead-a-config');
  const restore = patchEnv({ GRAPHYARD_CONFIG_HOME: configA1, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' });
  try {
    helperSigner(configA1);
    hosts1 = await fakeHosts('second-lead-fake', [{ name: 'box', hwmon: false }]);
  } finally {
    restore();
  }
});

const asKey = <T>(key: string | undefined, act: () => Promise<T>) => withEnv({ FAKE_SSH_KEY: key }, act);

const signWith = (text: string, keyFile: string) =>
  execFileSync('ssh-keygen', ['-Y', 'sign', '-q', '-f', keyFile, '-n', 'mainworks-helper'], { input: text, encoding: 'utf8' });

describe(proof, { concurrency: true }, () => {
test(`${proof} — second Lead machine discovers prepared build machines and adds its key via one signed helper request with no sudo`, async () => {
  const configA = configA1;
  const configB = join(dir, 'lead-b-config');
  const hostsFileA = join(configA, 'machine', 'hosts.json');
  const knownHostsA = join(configA, 'machine', 'known_hosts');
  const hostsFileB = join(configB, 'machine', 'hosts.json');
  const knownHostsB = join(configB, 'machine', 'known_hosts');
  const loginHomeDir = join(dir, 'lead-a-logins');
  await mkdir(loginHomeDir, { recursive: true, mode: 0o700 });

  const hosts = hosts1;
  const runA: ChildRun = (command, args, options) => defaultChildRun(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${basePath}`, GRAPHYARD_CONFIG_HOME: configA, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0', FAKE_SSH_KEY: undefined },
  });
  const runB: ChildRun = (command, args, options) => defaultChildRun(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${basePath}`, GRAPHYARD_CONFIG_HOME: configB, FAKE_SSH_KEY: keyB, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' },
  });

  // Lead A records box and opens it to 2 sessions.
  const addedA = await addHost('gy-compute@box', { file: hostsFileA, knownHosts: knownHostsA, run: runA });
  assert.equal(addedA.added, true);
  await setHostSessions('gy-compute@box', 2, { file: hostsFileA, run: runA });
  const sudoCountAfterPrepare = (await readFile(join(hosts.host('box'), 'log'), 'utf8').catch(() => ''))
    .split('\n').filter(line => line.startsWith('sudo ')).length;

  // Before joining, Lead B sees an empty list and is refused by box.
  assert.deepEqual(await readHosts(hostsFileB), []);
  assert.equal((await probeHost('gy-compute@box', runB, knownHostsB)).ok, false, 'Lead B has no SSH access before join');

  // Direct unsigned or wrongly-signed share-key requests to box are refused.
  const callBox = (verb: string, input: string, key?: string) => spawnSync(join(hosts.bin, 'ssh'), ['gy-compute@box', verb], {
    input,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${hosts.bin}:${basePath}`, FAKE_SSH_KEY: key },
  });
  const unsigned = callBox('share-key', `${keyB}\n`);
  assert.equal(unsigned.status, 1, 'unsigned share-key is refused');
  assert.match(unsigned.stderr, /no key this host was prepared with signed it/);

  helperSigner(configB);
  const wrongSigner = callBox('share-key', signWith(`${keyB}\n`, helperSigningKeyFile(configB)) + `${keyB}\n`);
  assert.equal(wrongSigner.status, 1, 'share-key signed by untrusted Lead B key is refused');
  assert.match(wrongSigner.stderr, /no key this host was prepared with signed it/);

  // Lead A serves its login-home / cluster endpoint.
  const tokenFile = join(dir, 'login-home.token');
  const { token } = ensureLoginHomeTokenFile(tokenFile);
  let shareKeyCalls = 0;
  const countingRunA: ChildRun = (command, args, options) => {
    if (command === 'sh' && args[1]?.includes('share-key')) shareKeyCalls += 1;
    return runA(command, args, options);
  };
  const server = await startLoginHomeServer({
    host: 'lead-a',
    token,
    allowedHomes: [loginHomeDir],
    hostsFile: hostsFileA,
    knownHosts: knownHostsA,
    configHome: configA,
    run: countingRunA,
  });

  try {
    // Unauthenticated /hosts/join is refused.
    const unauth = await fetch(`${server.url}/hosts/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: keyB }),
    });
    assert.equal(unauth.status, 401);

    // Malformed key is refused with 400.
    const malformed = await fetch(`${server.url}/hosts/join`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ bad' }),
    });
    assert.equal(malformed.status, 400);

    // Lead B joins the cluster automatically: no sudo, no terminal.
    const joined = await syncClusterHosts({
      url: server.url,
      host: 'lead-a',
      token,
      publicKey: keyB,
      file: hostsFileB,
      knownHosts: knownHostsB,
      localHost: 'lead-b',
      factory: 'owner/project-b',
    });
    assert.equal(shareKeyCalls, 1, 'Lead A sent exactly one signed share-key request to box');
    assert.equal(joined.joined.length, 1);
    assert.deepEqual(joined.joined[0], { target: 'gy-compute@box', added: true });

    // Lead B's hosts.json now lists box with its sessions count.
    const listB = await readHosts(hostsFileB);
    assert.equal(listB.length, 1);
    assert.equal(listB[0]!.target, 'gy-compute@box');
    assert.equal(listB[0]!.sessions, 2);

    // gy-compute's authorized_keys on box now binds Lead B's key to the restricted shim with its own state dir.
    const keysText = await readFile(join(hosts.home('box'), '.ssh', 'authorized_keys'), 'utf8');
    const lineB = keysText.split('\n').find(entry => entry.includes(blobB)) ?? '';
    assert.match(lineB, new RegExp(`^restrict,command="graphyard-host-shim-${hostShimDigest} --home ${join(hosts.home('box'), '.graphyard', 'installs')}/[0-9a-f]{12}" ssh-ed25519 ${blobB.replace(/[+/]/g, '\\$&')} lead-b$`));

    // Zero new sudo calls on box.
    const sudoCountAfterJoin = (await readFile(join(hosts.host('box'), 'log'), 'utf8').catch(() => ''))
      .split('\n').filter(line => line.startsWith('sudo ')).length;
    assert.equal(sudoCountAfterJoin, sudoCountAfterPrepare, 'no sudo ran to join Lead B');

    // Lead B can now probe box directly and host add needs no terminal or sudo.
    const probeB = await probeHost('gy-compute@box', runB, knownHostsB);
    assert.equal(probeB.ok, true);
    const addB = await addHost('vish@box', { file: hostsFileB, knownHosts: knownHostsB, run: runB, terminal: false });
    assert.equal('prepared' in addB && addB.prepared, true);

    // Lead B's shared key cannot call share-key itself.
    const sharedEscalate = callBox('share-key', signWith(`${keyB}\n`, helperSigningKeyFile(configA)) + `${keyB}\n`, keyB);
    assert.equal(sharedEscalate.status, 1);
    assert.equal(sharedEscalate.stderr, 'graphyard-host-shim refuses: share-key\n');

    // A second sync when already joined sends no extra share-key requests.
    const secondSync = await syncClusterHosts({
      url: server.url,
      host: 'lead-a',
      token,
      publicKey: keyB,
      file: hostsFileB,
      knownHosts: knownHostsB,
      localHost: 'lead-b',
      factory: 'owner/project-b',
    });
    assert.equal(secondSync.joined.length, 0);
    assert.equal(shareKeyCalls, 1);

    // Removing a joined host on Lead B sticks across subsequent cluster syncs (neither re-added nor re-shared).
    const removed = await removeHost('gy-compute@box', { file: hostsFileB });
    assert.equal(removed.removed, true);
    assert.deepEqual(await readHosts(hostsFileB), []);
    const afterRemoveSync = await syncClusterHosts({
      url: server.url,
      host: 'lead-a',
      token,
      publicKey: keyB,
      file: hostsFileB,
      knownHosts: knownHostsB,
      localHost: 'lead-b',
      factory: 'owner/project-b',
    });
    assert.equal(afterRemoveSync.joined.length, 0, 'removed host is not re-shared on next sync');
    assert.equal(shareKeyCalls, 1, 'no extra share-key request sent for removed host');
    assert.deepEqual(await readHosts(hostsFileB), [], 'removed host stays out of hosts.json after next sync');

    // Explicit host add clears the removal tombstone and re-registers the host without sudo.
    const readded = await addHost('gy-compute@box', { file: hostsFileB, knownHosts: knownHostsB, run: runB, terminal: false });
    assert.equal(readded.added, true);
    assert.equal((await readHosts(hostsFileB)).length, 1);

    // share:2 is advertised and not a trial verb so older helpers keep taking shards.
    assert.ok(hostShimVerbs.includes('share:2'));
    assert.ok(!trialVerbs.includes('share:2'));
  } finally {
    await server.close();
  }
});

test(`${proof} — after joining, Lead B runs both trial shards and a Builder session on the build machine`, { timeout: 300_000 }, async t => {
  const image = 'mainworks-trial:second-lead-join';
  const target = 'gy-compute@box';
  const files = ['tests/plain-0.test.ts', 'tests/plain-1.test.ts'];
  const configA = join(dir, 'run-a-config');
  const configB = join(dir, 'run-b-config');
  const hostsFileA = join(configA, 'machine', 'hosts.json');
  const knownHostsA = join(configA, 'machine', 'known_hosts');
  const hostsFileB = join(configB, 'machine', 'hosts.json');
  const knownHostsB = join(configB, 'machine', 'known_hosts');

  patchEnv({ GRAPHYARD_CONFIG_HOME: configA }, t);
  helperSigner(configA);
  const shards = await shardHosts('second-lead-run', ['box'], { [image]: `sha256:${'4244'.repeat(16)}` });
  await mkdir(join(shards.home('box'), '.ssh'), { recursive: true });
  await writeFile(join(shards.home('box'), '.ssh', 'authorized_keys'), `restrict,command="graphyard-host-shim-${hostShimDigest}" ${keyA}\n`);
  await writeFile(shards.shim, fixtureShim(hostShimScript, shards.root));
  await mkdir(join(configA, 'machine'), { recursive: true });
  await writeFile(hostsFileA, JSON.stringify([{ target, addedAt: new Date().toISOString(), sessions: 2 }]));

  const loginHomeDir = join(dir, 'run-a-logins');
  await mkdir(loginHomeDir, { recursive: true, mode: 0o700 });
  await writeFile(join(loginHomeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'secret-lead-a', refreshToken: 'refresh-lead-a' } }), { mode: 0o600 });

  const runA: ChildRun = (command, args, options) => defaultChildRun(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${shards.bin}:${basePath}`, GRAPHYARD_CONFIG_HOME: configA },
  });
  const tokenFile = join(dir, 'run-login-home.token');
  const { token } = ensureLoginHomeTokenFile(tokenFile);
  const server = await startLoginHomeServer({
    host: 'lead-a',
    token,
    allowedHomes: [loginHomeDir],
    hostsFile: hostsFileA,
    knownHosts: knownHostsA,
    configHome: configA,
    run: runA,
  });

  let restoreEnv: (() => void) | undefined;
  try {
    // Lead B joins the cluster through Lead A.
    const joined = await syncClusterHosts({
      url: server.url,
      host: 'lead-a',
      token,
      publicKey: keyB,
      file: hostsFileB,
      knownHosts: knownHostsB,
      localHost: 'lead-b',
      factory: 'owner/project-b',
    });
    assert.deepEqual(joined.joined, [{ target, added: true }]);

    // Prepare the repository and Builder worktree, then run Lead B's trial shards and Builder
    // session on the discovered build machine concurrently.
    const runtime = `#!/bin/sh
set -e
test -s "$CLAUDE_CONFIG_DIR/.credentials.json"
echo "built from lead B" > work.txt
git add work.txt && git commit -qm "lead B builder work"
`;
    const repository = await shardRepository('second-lead-repo', files, {
      ...Object.fromEntries(files.map(name => [name, 'test("passes", () => {})\n'])),
      'bin/claude': runtime,
    });
    git(repository.root, 'update-index', '--chmod=+x', 'bin/claude');
    git(repository.root, 'commit', '-qm', 'add runtime');
    const headSha = git(repository.root, 'rev-parse', 'HEAD');

    restoreEnv = patchEnv({
      PATH: `${shards.bin}:${basePath}`,
      GRAPHYARD_CONFIG_HOME: configB,
      GRAPHYARD_TRIAL_IMAGE: image,
      GRAPHYARD_PROBE_SAMPLE_SECONDS: '0',
      [slotsDirectoryVariable]: join(shards.root, 'slots'),
    });
    const runB: ChildRun = async (command, args, options) => {
      if (command === 'npm') return '';
      if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
      const effectiveArgs = command === 'sh' && args[0] === '-c' && args[1]?.includes('/sys/class/hwmon')
        ? ['-c', args[1].replaceAll('/sys/class/hwmon', join(shards.root, 'hwmon')), ...args.slice(2)]
        : args;
      return defaultChildRun(command, effectiveArgs, {
        ...options,
        env: { ...process.env, ...options?.env, PATH: `${shards.bin}:${basePath}`, GRAPHYARD_CONFIG_HOME: configB, FAKE_SSH_KEY: keyB, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' },
        ...(command === 'node' ? { wrapper: undefined } : {}),
      });
    };

    const discoveredTargets = (await readHosts(hostsFileB)).map(entry => entry.target);
    assert.deepEqual(discoveredTargets, [target]);
    const [base, worktreeRoot, cliDir] = await Promise.all([
      temporaryDirectory('second-lead-trial-base'),
      temporaryDirectory('second-lead-worktrees'),
      temporaryDirectory('second-lead-cli'),
    ]);
    const worktree = join(worktreeRoot, 'GY-4244-builder');
    git(repository.root, 'worktree', 'add', '-q', '-b', 'graphyard/builder-b', worktree);
    const fakeCli = join(cliDir, 'graphyard.mjs');
    await writeFile(fakeCli, 'console.log("ok");\n');

    const idleRunB: ChildRun = async (command, args, options) =>
      String(await runB(command, args, options)).replace(/^cores \d+$/m, 'cores 8').replace(/^load \S+$/m, 'load 0.00').replace(/^temp.*$/gm, '');
    const lhClient = createLoginHomeClient({ url: server.url, host: 'lead-a', token });
    let fellBackLocally = false;

    const [trial, { chosenHost, exitCode }] = await asKey(keyB, () => Promise.all([
      runTrial({
        root: repository.root,
        base,
        mergeSha: headSha,
        changedFiles: files,
        timeoutMs: 240_000,
        cores: 2,
        run: runB,
        retries: 0,
        remote: {
          hosts: discoveredTargets,
          read: async (named, transport) => (await readShardHosts(named, runB, 2, transport)).map(reading => ({ ...reading, cores: reading.away ? 0 : 2, busy: 0, steal: 0, celsius: null })),
        },
      }),
      (async () => {
        const chosenHost = await remoteSessionHost('claude', () => [], idleRunB, hostsFileB);
        assert.equal(chosenHost, target, 'Lead B places Builder session on box');
        const exitCode = await runRemoteSession({
          target: chosenHost!,
          worktree,
          hostsFile: hostsFileB,
          homes: [],
          onLocal: () => { fellBackLocally = true; },
          loginHome: {
            client: lhClient,
            account: 'claude-a',
            home: loginHomeDir,
            sessionId: 'lead-b-session-1',
            holder: 'lead-b',
            factory: 'owner/project-b',
            homeVariable: 'CLAUDE_CONFIG_DIR',
          },
          cli: fakeCli,
          argv: ['claude'],
          env: {
            PATH: `${worktree}/bin:/usr/bin:/bin`,
            CLAUDE_CONFIG_DIR: loginHomeDir,
            GIT_AUTHOR_NAME: 'Builder',
            GIT_AUTHOR_EMAIL: 'builder@example.com',
            GIT_COMMITTER_NAME: 'Builder',
            GIT_COMMITTER_EMAIL: 'builder@example.com',
          },
          run: runB,
          image,
        });
        return { chosenHost, exitCode };
      })(),
    ]));

    assert.equal(trial.build, 'pass', trial.logTail);
    const creates = await dockerCreates(shards.state('box'));
    assert.ok(creates.some(argv => argv.some(arg => arg.startsWith('mainworks-trial-'))), 'Lead B trial shards ran on box');
    const installsDir = join(shards.home('box'), '.graphyard', 'installs');
    const [ownInstall] = existsSync(installsDir) ? await readdir(installsDir) : [];
    assert.ok(ownInstall && existsSync(join(installsDir, ownInstall, '.graphyard', 'mirrors')), 'Lead B state lives in its own install dir');

    assert.equal(chosenHost, target, 'Lead B places Builder session on box');
    assert.equal(fellBackLocally, false, 'Builder session ran on box and did not fall back locally');
    assert.equal(exitCode, 0, 'Lead B Builder session exited 0 on box');
    assert.ok(creates.some(argv => argv.some(arg => arg.startsWith('mainworks-session-'))), 'Builder container ran on box');
    assert.equal(git(worktree, 'log', '-1', '--format=%s'), 'lead B builder work', 'Builder commit from box landed in Lead B worktree');
  } finally {
    restoreEnv?.();
    await server.close();
  }
});
});
