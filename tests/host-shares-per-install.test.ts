import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { probeHost, shareHost } from '../src/hosts.js';
import { shippedShares } from '../src/host-shim.js';
import { HostBusyError, mirrorName, remoteShardSession, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { machineSlots } from '../src/master/verification-slots.js';
import { minimumTrialContainers } from '../src/merge-writer/trial-load.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { git, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { until } from './helpers/until.js';
import { patchEnv } from './helpers/env.js';

// GY-4010 AC-1, AC-2, AC-3: a shares file on a compute machine, enforced by its helper, gives each
// install key a share of shard slots, containers and builder sessions; an install may borrow unused
// share when others are idle, and gives way when another install queues work within its own share;
// with no shares file the machine behaves as today. Shipped shares files for omarchypc-compute and
// vish-msi-compute give Huck Engineer at least what its main gate uses today.

const proof = 'integration:host-shares-per-install';
const keyA = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK8q6YQk2xPpQ0n3Wl1m8VbR0bNfH2s7x9uJtLqXw5aZ install-a';
const keyB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHTV6f52ARa/vlYRkS8yKc4Chbk2xf06bI6Tny1m2lZq install-b';
// A shared key is named in a shares file by its state folder: the first 12 hex of its key's SHA-256.
const keyHash = (line: string) => createHash('sha256').update(line.split(' ').slice(0, 2).join(' ')).digest('hex').slice(0, 12);
const image = 'mainworks-trial:shares-fixture';
const warmImage = 'graphyard-warm:401040104010-none';
const imageDigest = `sha256:${'4010'.repeat(16)}`;
const target = 'gy-compute@box';
const borrowTarget = 'gy-compute@box-borrow';
const sessionsTarget = 'gy-compute@box-sessions';
const plainTarget = 'gy-compute@plain';

let hosts: ShardHostsFixture, repo: { root: string; sha: string }, restoreEnv: (() => void) | undefined;

const runAs = (key?: string): ChildRun => (command, args, options) =>
  defaultChildRun(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}`, ...(key ? { FAKE_SSH_KEY: key } : { FAKE_SSH_KEY: '' }) },
  });

const waitForFile = (path: string, timeoutMs = 15_000) => until(() => existsSync(path), `${path} exists`, timeoutMs, 10);
// The fixture `ssh` script treats -fNM/-O as no-ops and execs real `ssh -G`; invoke `ssh <target> <verb>` directly.
const directTransport: ShardSshSession = { session: async (host, use) => use([host]), close: async () => {} };

describe(proof, { concurrency: true }, () => {
  before(async () => {
    const shareHosts = ['box', 'box-borrow', 'box-sessions'] as const;
    const allHosts = [...shareHosts, 'plain'] as const;
    const [fixture, createdRepo] = await Promise.all([
      shardHosts('host-shares-per-install', [...allHosts], { [image]: imageDigest, [warmImage]: imageDigest }),
      shardRepository('host-shares-shards-repo', ['tests/a.test.ts', 'tests/b.test.ts']),
    ]);
    hosts = fixture;
    repo = createdRepo;
    restoreEnv = patchEnv({ PATH: `${hosts.bin}:${process.env.PATH}` });
    const bareMirror = join(hosts.root, 'bare-mirror.git');
    git(hosts.root, 'clone', '--bare', '-q', repo.root, bareMirror);
    const mirrorFile = `${mirrorName(repo.root)}.git`;
    const keyBHash = keyHash(keyB);
    // Record keyA as the owner key on all hosts, and share each with keyB in parallel.
    await Promise.all(allHosts.map(async name => {
      await mkdir(join(hosts.home(name), '.ssh'), { recursive: true });
      await writeFile(join(hosts.home(name), '.ssh', 'authorized_keys'), `restrict,command="graphyard-host-shim" ${keyA}\n`);
    }));
    const run: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
    await Promise.all([
      ...allHosts.map(name => shareHost(`gy-compute@${name}`, keyB, { run })),
      // Write shares.json and pre-seed the warm image and bare mirror on the shared hosts only; `plain` has no shares file.
      ...shareHosts.map(async name => {
        const ownerMirrors = join(hosts.home(name), '.graphyard', 'mirrors');
        const keyBMirrors = join(hosts.home(name), '.graphyard', 'installs', keyBHash, '.graphyard', 'mirrors');
        await Promise.all([
          mkdir(ownerMirrors, { recursive: true }),
          mkdir(keyBMirrors, { recursive: true }),
          mkdir(hosts.state(name), { recursive: true }),
        ]);
        await Promise.all([
          writeFile(join(hosts.home(name), '.graphyard', 'shares.json'), JSON.stringify({
            host: name,
            totals: { shards: 2, containers: 2, sessions: 2 },
            owner: { shards: 1, containers: 1, sessions: 1 },
            installs: { [keyBHash]: { shards: 1, containers: 1, sessions: 1 } },
          }, null, 2)),
          writeFile(join(hosts.state(name), 'state.json'), JSON.stringify({ images: { [warmImage]: imageDigest }, image_ids: [imageDigest], containers: {} })),
          writeFile(join(hosts.state(name), 'images.tsv'), `${warmImage}\t${imageDigest}\n`),
          writeFile(join(hosts.state(name), 'image_ids.txt'), `${imageDigest}\n`),
          cp(bareMirror, join(ownerMirrors, mirrorFile), { recursive: true }),
          cp(bareMirror, join(keyBMirrors, mirrorFile), { recursive: true }),
        ]);
      }),
    ]);
  });

  after(() => restoreEnv?.());

  test(`${proof} — probe reports per-install shares when shares.json exists and none without it`, async () => {
    const [a, b, plainA, plainB] = await Promise.all([
      probeHost(target, runAs()),
      probeHost(target, runAs(keyB)),
      probeHost(plainTarget, runAs()),
      probeHost(plainTarget, runAs(keyB)),
    ]);
    assert.ok(a.ok && b.ok, `both probes ok: ${JSON.stringify({ a, b })}`);
    assert.ok(a.share, 'owner probe reports share when shares.json exists');
    assert.ok(b.share, 'shared key probe reports share when shares.json exists');
    assert.equal(a.share.install, 'owner');
    assert.equal(a.share.shards, 1);
    assert.equal(a.share.containers, 1);
    assert.equal(a.share.sessions, 1);
    assert.equal(a.share.shardsTotal, 2);
    assert.equal(b.share.install, keyHash(keyB), 'a shared key is matched by its key hash, not the default');
    assert.equal(b.share.shards, 1);
    assert.equal(b.share.containers, 1);
    assert.equal(b.share.sessions, 1);

    assert.ok(plainA.ok && plainB.ok);
    assert.equal(plainA.share ?? null, null, 'no shares file: behaves as today (no share reported)');
    assert.equal(plainB.share ?? null, null, 'no shares file: behaves as today (no share reported)');
  });

  test(`${proof} — install A borrows idle share when B is idle, and gives way so B gets its shard/container share when A fills the machine`, { timeout: 60_000 }, async () => {
    const { root, sha } = repo;
    const warm = async () => warmImage;
    const sessionA = remoteShardSession({ root, sha, image, warm, transport: directTransport, run: runAs(), deadline: Date.now() + 50_000 });
    const sessionB = remoteShardSession({ root, sha, image, warm, transport: directTransport, run: runAs(keyB), deadline: Date.now() + 50_000 });
    const syncDir = join(hosts.root, 'sync');
    await mkdir(syncDir, { recursive: true });

    try {
      // 1. Borrowing (on box-borrow) and 2. Contention (on box) run in parallel; each host has identical shares.json.
      const borrow0 = join(syncDir, 'borrow-0');
      const borrow1 = join(syncDir, 'borrow-1');
      const borrowCmd = ': > "$1"; i=0; while [ $i -lt 1000 ] && { [ ! -f "$2" ] || [ ! -f "$3" ]; }; do sleep 0.01; i=$((i + 1)); done; [ -f "$2" ] && [ -f "$3" ] && both=true || both=false; printf \'{"file":"tests/a.test.ts","passed":%s,"durationMs":1}\\n\' "$both" > "$4"; [ "$both" = true ]';
      const borrowDone = Promise.all([
        sessionA.run(borrowTarget, 0, ['tests/a.test.ts'], (_list, records) => ['/bin/sh', '-c', borrowCmd, '_', borrow0, borrow0, borrow1, records], 1),
        sessionA.run(borrowTarget, 1, ['tests/a.test.ts'], (_list, records) => ['/bin/sh', '-c', borrowCmd, '_', borrow1, borrow0, borrow1, records], 1),
      ]);

      // 2. Contention: install A fills both slots (1 own + 1 borrowed) and holds them; install B arrives and must get its share.
      const bReady = sessionB.ready(target);
      const releaseA = join(syncDir, 'release-a');
      const hold0 = join(syncDir, 'hold-0');
      const hold1 = join(syncDir, 'hold-1');
      const holdCmd = ': > "$1"; i=0; while [ $i -lt 2000 ] && [ ! -f "$2" ]; do sleep 0.01; i=$((i + 1)); done; printf \'{"file":"tests/a.test.ts","passed":true,"durationMs":1}\\n\' > "$3"';
      const a0 = sessionA.run(target, 2, ['tests/a.test.ts'], (_list, records) => ['/bin/sh', '-c', holdCmd, '_', hold0, releaseA, records], 1)
        .then(end => ({ kind: 'end' as const, end }), error => ({ kind: 'error' as const, error }));
      const a1 = sessionA.run(target, 3, ['tests/a.test.ts'], (_list, records) => ['/bin/sh', '-c', holdCmd, '_', hold1, releaseA, records], 1)
        .then(end => ({ kind: 'end' as const, end }), error => ({ kind: 'error' as const, error }));
      await Promise.all([waitForFile(hold0), waitForFile(hold1), bReady]);

      // Now install A is filling all 2 slots (1 own + 1 borrowed). Install B submits its shard.
      const bDone = await sessionB.run(target, 0, ['tests/b.test.ts'], (_list, records) => [
        '/bin/sh', '-c', 'printf \'{"file":"tests/b.test.ts","passed":true,"durationMs":1}\\n\' > "$1"', '_', records,
      ], 1);
      assert.equal(bDone.ok, true, `install B gets its share even while install A filled the machine: ${bDone.out}`);

      // Release install A's own shard; the borrowed shard must have yielded as HostBusyError (not a failure), while the own shard finishes cleanly.
      await writeFile(releaseA, '1');
      const [[b0, b1], res0, res1] = await Promise.all([borrowDone, a0, a1]);
      assert.equal(b0.ok && b1.ok, true, `install A borrows B's unused share when B is idle: ${JSON.stringify({ b0, b1 })}`);
      const ended = [res0, res1].filter(r => r.kind === 'end' && r.end.ok);
      const yielded = [res0, res1].filter(r => r.kind === 'error' && r.error instanceof HostBusyError);
      assert.equal(ended.length, 1, `install A keeps its own share running: ${JSON.stringify({ res0, res1 })}`);
      assert.equal(yielded.length, 1, `install A's borrowed shard yields as HostBusyError: ${JSON.stringify({ res0, res1 })}`);
    } finally {
      await Promise.all([sessionA.close(), sessionB.close()]);
    }
  });

  test(`${proof} — builder sessions obey per-install shares, borrow when idle, and yield borrowed sessions to their owner`, { timeout: 60_000 }, async () => {
    const { root, sha } = repo;
    const warm = async () => warmImage;
    const sessionA1 = remoteShardSession({ root, sha, image, warm, transport: directTransport, run: runAs(), deadline: Date.now() + 50_000 });
    const sessionA2 = remoteShardSession({ root, sha, image, warm, transport: directTransport, run: runAs(), deadline: Date.now() + 50_000 });
    const sessionB = remoteShardSession({ root, sha, image, warm, transport: directTransport, run: runAs(keyB), deadline: Date.now() + 50_000 });
    const syncDir = join(hosts.root, 'sync-sessions');
    await mkdir(syncDir, { recursive: true });

    const startSession = (runName: string, argv: string[], key?: string) => {
      const child = spawn(join(hosts.bin, 'ssh'), [sessionsTarget, `run-session ${runName}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PATH: `${hosts.bin}:${process.env.PATH}`, ...(key ? { FAKE_SSH_KEY: key } : { FAKE_SSH_KEY: '' }) },
      });
      const req = { argv, env: {}, cwd: '/tmp', homes: [] };
      child.stdin.write(`${JSON.stringify(req)}\n`);
      child.stdin.end();
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      const done = new Promise<{ code: number | null; out: string; err: string }>(resolve => child.on('close', code => resolve({ code, out, err })));
      return { child, done };
    };

    try {
      const [runA1, runA2, runB1] = await Promise.all([
        sessionA1.ready(sessionsTarget),
        sessionA2.ready(sessionsTarget),
        sessionB.ready(sessionsTarget),
      ]);
      const releaseSess = join(syncDir, 'release-sess');
      const holdSess = (marker: string) => [
        '/bin/sh', '-c', ': > "$1"; i=0; while [ $i -lt 2000 ] && [ ! -f "$2" ]; do sleep 0.01; i=$((i + 1)); done', '_', marker, releaseSess,
      ];

      // Install A fills both session slots (1 own + 1 borrowed).
      const sessA1Marker = join(syncDir, 'sess-a1');
      const sessA2Marker = join(syncDir, 'sess-a2');
      const sA1 = startSession(runA1, holdSess(sessA1Marker));
      const sA2 = startSession(runA2, holdSess(sessA2Marker));
      await Promise.all([waitForFile(sessA1Marker), waitForFile(sessA2Marker)]);

      // While A holds both sessions, remoteSessionHost for A sees no room, while B still sees its own share.
      // Normalize host cores/load/temp as every-worker-runtime-runs-on-a-host does so this machine's load never hides share placement.
      const idleAs = (key?: string): ChildRun => async (command, args, options) =>
        String(await runAs(key)(command, args, options)).replace(/^cores \d+$/m, 'cores 8').replace(/^load \S+$/m, 'load 0.00').replace(/^temp.*$/gm, '');
      const hostsJson = join(hosts.root, 'session-hosts.json');
      await writeFile(hostsJson, JSON.stringify([{ target: sessionsTarget, addedAt: new Date().toISOString(), sessions: 4 }]));
      const [hostForA, hostForB] = await Promise.all([
        remoteSessionHost('codex', () => [sessionsTarget, sessionsTarget], idleAs(), hostsJson),
        remoteSessionHost('codex', () => [], idleAs(keyB), hostsJson),
      ]);
      assert.equal(hostForA, null, 'A sees no room above machine total');
      assert.equal(hostForB, sessionsTarget, 'B still sees its own session share on the host');

      // Install B starts its session and gets its share while A's borrowed session yields.
      const sB = startSession(runB1, ['/bin/sh', '-c', 'echo b-session-ok'], keyB);
      const resB = await sB.done;
      assert.equal(resB.code, 0, `B's session succeeds: ${resB.err}`);
      assert.match(resB.out, /b-session-ok/);

      await writeFile(releaseSess, '1');
      const [resA1, resA2] = await Promise.all([sA1.done, sA2.done]);
      assert.equal([resA1, resA2].filter(r => r.code === 0).length, 1, `A keeps its own session: ${JSON.stringify({ resA1, resA2 })}`);
      assert.equal([resA1, resA2].filter(r => r.code !== 0).length, 1, `A's borrowed session yielded: ${JSON.stringify({ resA1, resA2 })}`);
    } finally {
      await Promise.all([sessionA1.close(), sessionA2.close(), sessionB.close()]);
    }
  });

  test(`${proof} — shipped shares files fit omarchypc-compute and vish-msi-compute and give owner and unnamed (default) keys at least a third and what Huck Engineer's main gate uses today`, async () => {
    const machines = [
      { file: 'deploy/shares/omarchypc-compute.json', host: 'omarchypc-compute', hostname: 'omarchypc', cores: 32 },
      { file: 'deploy/shares/vish-msi-compute.json', host: 'vish-msi-compute', hostname: 'vish-msi', cores: 24 },
    ];
    // Real-style keys with user@host comments; two unnamed installs joined by `host share` each get the file's `default` share.
    const ownerKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM0n1o2p3q4r5s6t7u8v9w0x1y2z3A4B5C6D7E8F9G0H vish@vishrog';
    const cortexKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN1o2p3q4r5s6t7u8v9w0x1y2z3A4B5C6D7E8F9G0H1I vish@omarchypc';
    const hwdKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP2q3r4s5t6u7v8w9x0y1z2A3B4C5D6E7F8G9H0I1J2K root@hwd-server';
    const shippedHosts = await shardHosts('host-shares-shipped', machines.map(m => m.host), { [image]: imageDigest });
    const runOnShipped = (key?: string): ChildRun => (command, args, options) =>
      defaultChildRun(command, args, {
        ...options,
        env: { ...process.env, ...options?.env, PATH: `${shippedHosts.bin}:${process.env.PATH}`, FAKE_SSH_KEY: key ?? '' },
      });

    await Promise.all(machines.map(async ({ file, host, hostname, cores }) => {
      const raw = await readFile(file, 'utf8');
      const config = JSON.parse(raw);
      assert.equal(config.host, host);
      // The helper this release sends to every host carries the file: gy-compute on that machine enforces it with no shares.json there.
      assert.deepEqual(shippedShares[hostname], config, `${file} ships inside the helper for ${hostname}`);
      const gateShards = Math.max(4, machineSlots(cores));

      await mkdir(join(shippedHosts.home(host), '.ssh'), { recursive: true });
      await writeFile(join(shippedHosts.home(host), '.ssh', 'authorized_keys'), `restrict,command="graphyard-host-shim" ${ownerKey}\n`);
      await shareHost(`gy-compute@${host}`, cortexKey, { run: runOnShipped() });
      await shareHost(`gy-compute@${host}`, hwdKey, { run: runOnShipped() });
      await mkdir(join(shippedHosts.home(host), '.graphyard'), { recursive: true });
      await writeFile(join(shippedHosts.home(host), '.graphyard', 'shares.json'), raw);

      const probes = await Promise.all([undefined, cortexKey, hwdKey].map(key => probeHost(`gy-compute@${host}`, runOnShipped(key))));
      const shares = probes.map(probe => { assert.ok(probe.ok && probe.share, `${host}: probe reports a share`); return probe.share; });
      const [owner, ...unnamed] = shares;
      assert.equal(owner!.install, 'owner', `${host}: host's own key resolves as owner`);
      assert.deepEqual(unnamed.map(share => share!.install), [keyHash(cortexKey), keyHash(hwdKey)]);
      for (const share of [owner!, ...unnamed]) {
        assert.ok(share.shards >= gateShards, `${host}: ${share.install} gets >= ${gateShards} shards (got ${share.shards})`);
        assert.ok(share.containers >= minimumTrialContainers, `${host}: ${share.install} gets >= ${minimumTrialContainers} containers (got ${share.containers})`);
        assert.ok(share.sessions >= 1, `${host}: ${share.install} gets a session`);
      }
      for (const kind of ['shards', 'containers', 'sessions'] as const) {
        assert.ok(config.owner[kind] + config.default[kind] <= config.totals[kind], `${host}: owner + default ${kind} fits totals`);
        assert.ok(config.default[kind] * 3 >= config.totals[kind], `${host}: default ${kind} (${config.default[kind]}) is at least a third of ${config.totals[kind]}`);
        for (const share of unnamed) {
          assert.equal(share![kind], config.default[kind], `${host}: unnamed install ${share!.install} gets default ${kind} share`);
        }
      }
      assert.ok(config.totals.shards <= cores - 2 && config.totals.containers <= Math.floor(cores / 2), `${host}: totals fit the machine's cores`);
    }));
  });
});
