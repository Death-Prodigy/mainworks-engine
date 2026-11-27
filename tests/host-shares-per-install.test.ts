import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { probeHost, shareHost } from '../src/hosts.js';
import { HostBusyError, remoteShardSession } from '../src/merge-writer/remote-shards.js';
import { machineSlots } from '../src/master/verification-slots.js';
import { minimumTrialContainers } from '../src/merge-writer/trial-load.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4010 AC-1, AC-2, AC-3: a shares file on a compute machine, enforced by its helper, gives each
// install key a share of shard slots, containers and builder sessions; an install may borrow unused
// share when others are idle, and gives way when another install queues work within its own share;
// with no shares file the machine behaves as today. Shipped shares files for omarchypc-compute and
// vish-msi-compute give Huck Engineer at least what its main gate uses today.

const proof = 'integration:host-shares-per-install';
const keyA = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK8q6YQk2xPpQ0n3Wl1m8VbR0bNfH2s7x9uJtLqXw5aZ install-a';
const keyB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHTV6f52ARa/vlYRkS8yKc4Chbk2xf06bI6Tny1m2lZq install-b';
const image = 'mainworks-trial:shares-fixture';
const target = 'gy-compute@box';
const plainTarget = 'gy-compute@plain';

let hosts: ShardHostsFixture;
const saved = { PATH: process.env.PATH, FAKE_SSH_KEY: process.env.FAKE_SSH_KEY };

before(async () => {
  hosts = await shardHosts('host-shares-per-install', ['box', 'plain'], { [image]: `sha256:${'4010'.repeat(16)}` });
  process.env.PATH = `${hosts.bin}:${saved.PATH}`;
  // Record keyA as the owner key on both hosts, and share both with keyB.
  for (const name of ['box', 'plain']) {
    await mkdir(join(hosts.home(name), '.ssh'), { recursive: true });
    await writeFile(join(hosts.home(name), '.ssh', 'authorized_keys'), `restrict,command="graphyard-host-shim" ${keyA}\n`);
  }
  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  await shareHost(target, keyB, { run });
  await shareHost(plainTarget, keyB, { run });
  // Write shares.json on `box` only; `plain` has no shares file.
  await mkdir(join(hosts.home('box'), '.graphyard'), { recursive: true });
  await writeFile(join(hosts.home('box'), '.graphyard', 'shares.json'), JSON.stringify({
    host: 'box',
    totals: { shards: 2, containers: 2, sessions: 2 },
    installs: {
      'install-a': { shards: 1, containers: 1, sessions: 1 },
      'install-b': { shards: 1, containers: 1, sessions: 1 },
    },
  }, null, 2));
});

after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const runAs = (key?: string): ChildRun => (command, args, options) =>
  defaultChildRun(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}`, ...(key ? { FAKE_SSH_KEY: key } : { FAKE_SSH_KEY: '' }) },
  });

const waitForFile = async (path: string, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise(done => setTimeout(done, 50));
  }
  throw new Error(`Timed out waiting for ${path}`);
};

test(`${proof} — probe reports per-install shares when shares.json exists and none without it`, async () => {
  const a = await probeHost(target, runAs());
  const b = await probeHost(target, runAs(keyB));
  assert.ok(a.ok && b.ok, `both probes ok: ${JSON.stringify({ a, b })}`);
  assert.ok(a.share, 'owner probe reports share when shares.json exists');
  assert.ok(b.share, 'shared key probe reports share when shares.json exists');
  assert.equal(a.share.install, 'install-a');
  assert.equal(a.share.shards, 1);
  assert.equal(a.share.containers, 1);
  assert.equal(a.share.sessions, 1);
  assert.equal(a.share.shardsTotal, 2);
  assert.equal(b.share.install, 'install-b');
  assert.equal(b.share.shards, 1);
  assert.equal(b.share.containers, 1);
  assert.equal(b.share.sessions, 1);

  const plainA = await probeHost(plainTarget, runAs());
  const plainB = await probeHost(plainTarget, runAs(keyB));
  assert.ok(plainA.ok && plainB.ok);
  assert.equal(plainA.share ?? null, null, 'no shares file: behaves as today (no share reported)');
  assert.equal(plainB.share ?? null, null, 'no shares file: behaves as today (no share reported)');
});

test(`${proof} — install A borrows idle share when B is idle, and gives way so B gets its shard/container share when A fills the machine`, { timeout: 60_000 }, async () => {
  const { root, sha } = await shardRepository('host-shares-shards-repo', ['tests/a.test.ts', 'tests/b.test.ts']);
  const sessionA = remoteShardSession({ root, sha, image, run: runAs(), deadline: Date.now() + 50_000 });
  const sessionB = remoteShardSession({ root, sha, image, run: runAs(keyB), deadline: Date.now() + 50_000 });
  const syncDir = join(hosts.root, 'sync');
  await mkdir(syncDir, { recursive: true });

  try {
    // 1. Borrowing: install A runs 2 shards concurrently while B is idle. Both touch a marker and wait for both markers.
    const borrowScript = (idx: number) => `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(join(syncDir, `borrow-${idx}`))}, '1');
      const end = Date.now() + 10000;
      while (Date.now() < end && !(fs.existsSync(${JSON.stringify(join(syncDir, 'borrow-0'))}) && fs.existsSync(${JSON.stringify(join(syncDir, 'borrow-1'))}))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      const both = fs.existsSync(${JSON.stringify(join(syncDir, 'borrow-0'))}) && fs.existsSync(${JSON.stringify(join(syncDir, 'borrow-1'))});
      fs.writeFileSync(process.argv[1], JSON.stringify({ file: 'tests/a.test.ts', passed: both, durationMs: 1 }) + '\\n');
      process.exit(both ? 0 : 1);
    `;
    const [b0, b1] = await Promise.all([
      sessionA.run(target, 0, ['tests/a.test.ts'], (_list, records) => ['node', '-e', borrowScript(0), records], 1),
      sessionA.run(target, 1, ['tests/a.test.ts'], (_list, records) => ['node', '-e', borrowScript(1), records], 1),
    ]);
    assert.equal(b0.ok && b1.ok, true, `install A borrows B's unused share when B is idle: ${JSON.stringify({ b0, b1 })}`);

    // 2. Contention: install A fills both slots (1 own + 1 borrowed) and holds them; install B arrives and must get its share.
    const releaseA = join(syncDir, 'release-a');
    const holdScript = (idx: number) => `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(join(syncDir, `hold-${idx}`))}, '1');
      const end = Date.now() + 20000;
      while (Date.now() < end && !fs.existsSync(${JSON.stringify(releaseA)})) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      fs.writeFileSync(process.argv[1], JSON.stringify({ file: 'tests/a.test.ts', passed: true, durationMs: 1 }) + '\\n');
    `;
    const a0 = sessionA.run(target, 2, ['tests/a.test.ts'], (_list, records) => ['node', '-e', holdScript(0), records], 1)
      .then(end => ({ kind: 'end' as const, end }), error => ({ kind: 'error' as const, error }));
    await waitForFile(join(syncDir, 'hold-0'));
    const a1 = sessionA.run(target, 3, ['tests/a.test.ts'], (_list, records) => ['node', '-e', holdScript(1), records], 1)
      .then(end => ({ kind: 'end' as const, end }), error => ({ kind: 'error' as const, error }));
    await waitForFile(join(syncDir, 'hold-1'));

    // Now install A is filling all 2 slots (1 own + 1 borrowed). Install B submits its shard.
    const bDone = await sessionB.run(target, 0, ['tests/b.test.ts'], (_list, records) => [
      'node', '-e', `require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ file: 'tests/b.test.ts', passed: true, durationMs: 1 }) + '\\n')`, records,
    ], 1);
    assert.equal(bDone.ok, true, `install B gets its share even while install A filled the machine: ${bDone.out}`);

    // Release install A's own shard; the borrowed shard must have yielded as HostBusyError (not a failure), while the own shard finishes cleanly.
    await writeFile(releaseA, '1');
    const [res0, res1] = await Promise.all([a0, a1]);
    const ended = [res0, res1].filter(r => r.kind === 'end' && r.end.ok);
    const yielded = [res0, res1].filter(r => r.kind === 'error' && r.error instanceof HostBusyError);
    assert.equal(ended.length, 1, `install A keeps its own share running: ${JSON.stringify({ res0, res1 })}`);
    assert.equal(yielded.length, 1, `install A's borrowed shard yields as HostBusyError: ${JSON.stringify({ res0, res1 })}`);
  } finally {
    await Promise.all([sessionA.close(), sessionB.close()]);
  }
});

test(`${proof} — builder sessions obey per-install shares, borrow when idle, and yield borrowed sessions to their owner`, { timeout: 60_000 }, async () => {
  const { root, sha } = await shardRepository('host-shares-sessions-repo', ['tests/a.test.ts']);
  const sessionA1 = remoteShardSession({ root, sha, image, run: runAs(), deadline: Date.now() + 50_000 });
  const sessionA2 = remoteShardSession({ root, sha, image, run: runAs(), deadline: Date.now() + 50_000 });
  const sessionB = remoteShardSession({ root, sha, image, run: runAs(keyB), deadline: Date.now() + 50_000 });
  const syncDir = join(hosts.root, 'sync-sessions');
  await mkdir(syncDir, { recursive: true });

  const startSession = (runName: string, argv: string[], key?: string) => {
    const child = spawn(join(hosts.bin, 'ssh'), [target, `run-session ${runName}`], {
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
    const runA1 = await sessionA1.ready(target);
    const runA2 = await sessionA2.ready(target);
    const runB1 = await sessionB.ready(target);
    const releaseSess = join(syncDir, 'release-sess');
    const holdSess = (marker: string) => [
      'node', '-e', `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, '1'); const end = Date.now() + 20000; while (Date.now() < end && !fs.existsSync(${JSON.stringify(releaseSess)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);`,
    ];

    // Install A fills both session slots (1 own + 1 borrowed).
    const sA1 = startSession(runA1, holdSess(join(syncDir, 'sess-a1')));
    await waitForFile(join(syncDir, 'sess-a1'));
    const sA2 = startSession(runA2, holdSess(join(syncDir, 'sess-a2')));
    await waitForFile(join(syncDir, 'sess-a2'));

    // While A holds both sessions, remoteSessionHost for A sees no room, while B still sees its own share.
    const hostsJson = join(hosts.root, 'session-hosts.json');
    await writeFile(hostsJson, JSON.stringify([{ target, addedAt: new Date().toISOString(), sessions: 4 }]));
    assert.equal(await remoteSessionHost('codex', () => [target, target], runAs(), hostsJson), null, 'A sees no room above machine total');
    assert.equal(await remoteSessionHost('codex', () => [], runAs(keyB), hostsJson), target, 'B still sees its own session share on the host');

    // Install B starts its session and gets its share while A's borrowed session yields.
    const sB = startSession(runB1, ['node', '-e', `console.log('b-session-ok')`], keyB);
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

test(`${proof} — shipped shares files for omarchypc-compute and vish-msi-compute give Huck Engineer's unchanged SSH key at least what its main gate uses today`, async () => {
  const machines = [
    { file: 'deploy/shares/omarchypc-compute.json', host: 'omarchypc-compute', cores: 32 },
    { file: 'deploy/shares/vish-msi-compute.json', host: 'vish-msi-compute', cores: 24 },
  ];
  // Realistic unchanged SSH keys with user@host comments (not matching any invented alias).
  const huckOwnerKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM0n1o2p3q4r5s6t7u8v9w0x1y2z3A4B5C6D7E8F9G0H vish@workstation';
  const huckSharedKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN1o2p3q4r5s6t7u8v9w0x1y2z3A4B5C6D7E8F9G0H1I deploy@huck-box';
  const shippedHosts = await shardHosts('host-shares-shipped', machines.map(m => m.host), { [image]: `sha256:${'4010'.repeat(16)}` });
  const runOnShipped = (key?: string): ChildRun => (command, args, options) =>
    defaultChildRun(command, args, {
      ...options,
      env: { ...process.env, ...options?.env, PATH: `${shippedHosts.bin}:${process.env.PATH}`, ...(key ? { FAKE_SSH_KEY: key } : { FAKE_SSH_KEY: '' }) },
    });

  for (const { file, host, cores } of machines) {
    const raw = await readFile(file, 'utf8');
    const config = JSON.parse(raw) as {
      host: string;
      totals: { shards: number; containers: number; sessions: number };
      default?: { shards: number; containers: number; sessions: number };
      installs: Record<string, { shards: number; containers: number; sessions: number; keys?: string[] }>;
    };
    assert.equal(config.host, host);
    for (const install of ['huck-engineer', 'core', 'cortex', 'hwd-backend']) {
      assert.ok(config.installs[install], `${file} defines share for ${install}`);
    }
    const huck = config.installs['huck-engineer']!;
    // Today's main gate uses up to 4 shards per compute host (cycle-batch-gate hostLanes), machineSlots(cores), and minimumTrialContainers (6).
    const gateShards = Math.max(4, machineSlots(cores));
    assert.ok(huck.shards >= gateShards, `${host}: Huck shards (${huck.shards}) >= gate shards (${gateShards})`);
    assert.ok(huck.containers >= minimumTrialContainers, `${host}: Huck containers (${huck.containers}) >= minimumTrialContainers (${minimumTrialContainers})`);
    assert.ok(huck.sessions >= 1, `${host}: Huck sessions (${huck.sessions}) >= 1`);

    const sum = (field: 'shards' | 'containers' | 'sessions') =>
      Object.values(config.installs).reduce((total, entry) => total + entry[field], 0);
    assert.ok(sum('shards') <= config.totals.shards, `${host}: shard shares sum <= total`);
    assert.ok(sum('containers') <= config.totals.containers, `${host}: container shares sum <= total`);
    assert.ok(sum('sessions') <= config.totals.sessions, `${host}: session shares sum <= total`);
    assert.ok(config.totals.shards <= cores - 2, `${host}: total shards <= cores - 2`);
    assert.ok(config.totals.containers <= Math.floor(cores / 2), `${host}: total containers <= cores / 2`);

    // Install the actual shipped shares file on the fixture host and verify the helper resolves an unchanged SSH key (both owner and shared) to Huck's full share.
    await mkdir(join(shippedHosts.home(host), '.ssh'), { recursive: true });
    await writeFile(join(shippedHosts.home(host), '.ssh', 'authorized_keys'), `restrict,command="graphyard-host-shim" ${huckOwnerKey}\n`);
    await shareHost(`gy-compute@${host}`, huckSharedKey, { run: runOnShipped() });
    await mkdir(join(shippedHosts.home(host), '.graphyard'), { recursive: true });
    await writeFile(join(shippedHosts.home(host), '.graphyard', 'shares.json'), raw);

    const ownerProbe = await probeHost(`gy-compute@${host}`, runOnShipped());
    assert.ok(ownerProbe.ok && ownerProbe.share, `${host}: owner probe reports share`);
    assert.ok(ownerProbe.share.shards >= gateShards, `${host}: unchanged owner key gets >= ${gateShards} shards (got ${ownerProbe.share.shards})`);
    assert.ok(ownerProbe.share.containers >= minimumTrialContainers, `${host}: unchanged owner key gets >= ${minimumTrialContainers} containers (got ${ownerProbe.share.containers})`);
    assert.ok(ownerProbe.share.sessions >= 1, `${host}: unchanged owner key gets >= 1 session (got ${ownerProbe.share.sessions})`);

    const sharedProbe = await probeHost(`gy-compute@${host}`, runOnShipped(huckSharedKey));
    assert.ok(sharedProbe.ok && sharedProbe.share, `${host}: shared key probe reports share`);
    assert.ok(sharedProbe.share.shards >= gateShards, `${host}: unchanged shared key gets >= ${gateShards} shards (got ${sharedProbe.share.shards})`);
    assert.ok(sharedProbe.share.containers >= minimumTrialContainers, `${host}: unchanged shared key gets >= ${minimumTrialContainers} containers (got ${sharedProbe.share.containers})`);
    assert.ok(sharedProbe.share.sessions >= 1, `${host}: unchanged shared key gets >= 1 session (got ${sharedProbe.share.sessions})`);
  }
});
