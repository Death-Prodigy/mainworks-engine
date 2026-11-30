import { after, before, test } from 'node:test';
import { patchEnv, withEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { connectionResetAttention, readRemoteShardRuns, readShardHosts, remoteShardSummary, shardSshSession } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { writeMachines } from '../src/master/verification-slots.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { dockerCreates, shardHosts, shardRepository, sshdHost, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-3534: a trial reaches each compute host over a few multiplexed SSH connections, not one per shard.
// The host is a real OpenSSH server whose only key runs graphyard-host-shim (restrict,command=…), behind
// a proxy that, like a host's sshd under a burst, resets every new connection above 5 open at once
// (kex_exchange_identification: read: Connection reset by peer). 30 shards placed on that host keep it
// ready over at most 3 new connections; a host that resets every connection reads away with one plain line.

const proof = 'integration:ssh-reuse-per-host';
const image = 'mainworks-trial:ssh-reuse';
const files = Array.from({ length: 30 }, (_, index) => `tests/plain-${index}.test.ts`);
let hosts: ShardHostsFixture, repository: { root: string; sha: string }, server: { kill(): void }, closeProxy: (() => Promise<void>) | undefined, target: string, restoreEnv: (() => void) | undefined;
const counts = { opened: 0, open: 0, reset: 0 };
let limit = 5;

before(async () => {
  hosts = await shardHosts('ssh-reuse-per-host', ['compute'], { [image]: `sha256:${'3534'.repeat(16)}` });
  const sshd = await sshdHost(hosts.root, hosts.shim, hosts.home('compute'), join(hosts.root, 'hosts', 'compute', 'bin'), hosts.bin, { GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' });
  server = sshd;
  target = `${sshd.user}@127.0.0.1`;
  const listening = await listen(createServer(socket => {
    counts.opened++;
    if (counts.open >= limit) { counts.reset++; socket.resetAndDestroy(); return; }
    counts.open++;
    const upstream = connect(sshd.port, '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    const done = () => { socket.destroy(); upstream.destroy(); };
    socket.once('close', done); upstream.once('close', done); socket.on('error', done); upstream.on('error', done);
    socket.once('close', () => counts.open--);
  }));
  closeProxy = listening.close;
  // The fixture's ssh reaches the proxy instead of the server.
  const wrapper = join(hosts.bin, 'ssh');
  const text = execFileSync('cat', [wrapper], { encoding: 'utf8' }).replace(` -p ${sshd.port} `, ` -p ${listening.port} `);
  await writeFile(wrapper, text); await chmod(wrapper, 0o755);
  repository = await shardRepository('ssh-reuse-per-host-repo', files);
  // GY-4333: every host read samples heat once, not 5 times over ~2 s: this machine's own sh -c probe reads it here, the host's probe through the forced command above (its fixture hwmon is empty, so it takes one pass either way).
  restoreEnv = patchEnv({ GRAPHYARD_TRIAL_IMAGE: image, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' });
});
after(async () => { server?.kill(); await closeProxy?.(); restoreEnv?.(); });

const run: ChildRun = async (command, args, options) => {
  if (command === 'npm') return '';
  if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
  const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` };
  if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, env, wrapper: undefined });
  return defaultChildRun(command, args, { ...options, env });
};

/** A trial under its own verification slots directory, where the loop read the fixture host with 64 free cores. */
const ownSlots = async <T>(body: () => Promise<T>): Promise<T> => {
  // GY-3755: the machine running this test may set its own slots directory, whose loop readings omit the fixture host and so give it no room.
  const directory = await temporaryDirectory('ssh-reuse-per-host-slots');
  writeMachines(directory, [{ name: 'local', local: true, away: false, cores: 2, busy: 0, celsius: null }, { name: target, away: false, cores: 64, busy: 0, celsius: null }]);
  return withEnv({ MAINWORKS_VERIFICATION_SLOTS_DIR: directory }, body);
};

/** One trial of 30 one-file shards; this machine reads too hot to take any while the host runs, so all 30 are placed on the host at once. */
const trial = async () => ownSlots(async () => runTrial({ root: repository.root, base: await temporaryDirectory('ssh-reuse-per-host-base'), mergeSha: repository.sha, changedFiles: files, timeoutMs: 300_000, cores: 2, run, retries: 0, groupSize: 1,
  remote: { hosts: [target], read: async (named, transport) => (await readShardHosts(named, run, 2, transport)).map((reading, index) => index === 0
    ? { ...reading, celsius: 999 } : { ...reading, cores: reading.away ? 0 : 64, busy: 0, steal: 0, celsius: null }) } }));

test(`${proof} — 30 shards placed on one host open at most 3 new SSH connections to it, run through the shim, and the host stays ready under a server that resets above 5`, { timeout: 600_000 }, async () => {
  Object.assign(counts, { opened: 0, reset: 0 }); limit = 5;
  const result = await trial();
  assert.equal(result.build, 'pass', result.logTail);
  assert.deepEqual({ passed: result.tests.passed, failed: result.tests.failed }, { passed: files.length, failed: [] }, result.logTail);
  const host = remoteShardSummary(readRemoteShardRuns(repository.root))!.hosts.find(entry => entry.name === target)!;
  assert.equal(host.state, 'ready', host.reason);
  assert.equal(counts.reset, 0, 'the server reset no connection');
  assert.ok(counts.opened <= 3, `at most 3 new SSH connections for the trial, opened ${counts.opened}`);
  assert.equal((await dockerCreates(hosts.state('compute'))).length, files.length, 'every shard ran on the host');
  assert.deepEqual(connectionResetAttention(readRemoteShardRuns(repository.root)), []);

  // A session over the multiplexed connection still reaches only the shim's allow-list.
  const transport = shardSshSession(run);
  try {
    const refused = await transport.session(target, words => Promise.resolve(run('ssh', [...words, 'echo mainworks-plain-shell'])).then(out => ({ out: String(out), ok: true }), (error: unknown) => ({ out: String((error as { stderr?: unknown }).stderr ?? error), ok: false })));
    assert.equal(refused.ok, false, refused.out);
    assert.doesNotMatch(refused.out, /^mainworks-plain-shell$/m);
  } finally { await transport.close(); }
});

test(`${proof} — a host that resets every connection reads away, and master status says so in one plain line with the next step`, { timeout: 600_000 }, async () => {
  Object.assign(counts, { opened: 0, reset: 0 }); limit = 0;
  try {
    const result = await trial();
    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual({ passed: result.tests.passed, failed: result.tests.failed }, { passed: files.length, failed: [] }, result.logTail);
  } finally { limit = 5; }
  const runs = readRemoteShardRuns(repository.root);
  const host = remoteShardSummary(runs)!.hosts.find(entry => entry.name === target)!;
  assert.equal(host.state, 'away');
  assert.match(host.reason ?? '', /reset/i, 'the record keeps the SSH text in its details');
  const attention = connectionResetAttention(runs);
  assert.equal(attention.length, 1, JSON.stringify(attention));
  assert.equal(attention[0]!.text.split('\n').length, 1);
  assert.match(attention[0]!.text, new RegExp(`^${target.replace(/\./g, '\\.')} takes no trial shards: it reset the SSH connection`));
  assert.doesNotMatch(`${attention[0]!.text} ${attention[0]!.next}`, /kex_exchange_identification|by peer|ssh:/);
  assert.ok(attention[0]!.next.length > 0);
});

test(`${proof} — the 30 shards still run on the host when the machine running the test sets a slots directory whose readings omit it`, { timeout: 600_000 }, async () => {
  const loop = await temporaryDirectory('ssh-reuse-per-host-loop-slots');
  writeMachines(loop, [{ name: 'local', local: true, away: false, cores: 2, busy: 0, celsius: null }]);
  Object.assign(counts, { opened: 0, reset: 0 }); limit = 5;
  const before = (await dockerCreates(hosts.state('compute'))).length;
  await withEnv({ MAINWORKS_VERIFICATION_SLOTS_DIR: loop, GRAPHYARD_VERIFICATION_SLOTS_DIR: loop }, async () => {
    const result = await trial();
    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual({ passed: result.tests.passed, failed: result.tests.failed }, { passed: files.length, failed: [] }, result.logTail);
  });
  assert.equal((await dockerCreates(hosts.state('compute'))).length - before, files.length, 'every shard ran on the host');
});
