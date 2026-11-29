import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { connectionResetAttention, readShardHosts, type RemoteShardRun } from '../src/merge-writer/remote-shards.js';
import { resetConnectionProxyCommand, shardHosts, sshdHost } from './helpers/shard-hosts.js';

// GY-4155: sshdHost's ssh wrapper passed `-o LogLevel=ERROR` to hide known-hosts warnings.
// When a peer resets the TCP connection after connect() and before ssh writes its SSH-2.0 banner,
// OpenSSH logs `Connection reset by ...` at INFO level only — so `-o LogLevel=ERROR` silences it
// and ssh exits 255 with empty stderr, causing tests/ssh-reuse-per-host.test.ts to fail intermittently.
// Inject the exact race condition via ProxyUseFdpass: hand ssh a TCP socket that has already received
// the peer's RST before ssh writes its banner (resetConnectionProxyCommand, GY-4205).

let bin: string, target: string, server: { kill(): void };

before(async () => {
  const hosts = await shardHosts('ssh-reset-loglevel-pinned', ['compute']);
  const sshd = await sshdHost(hosts.root, hosts.shim, hosts.home('compute'), join(hosts.root, 'hosts', 'compute', 'bin'), hosts.bin);
  server = sshd;
  bin = hosts.bin;
  target = `${sshd.user}@127.0.0.1`;
});
after(() => { server?.kill(); });

test('unit:ssh-reuse-per-host-pinned — a TCP reset arriving before ssh writes its banner still reports reset on stderr through sshdHost', { timeout: 60_000 }, async () => {
  // Inject the race's one condition: hand ssh a connected TCP socket that has already received RST.
  const proxyCommand = resetConnectionProxyCommand();
  const run: ChildRun = (command, args, options) => {
    const injected = command === 'ssh' && args.includes('-fNM')
      ? ['-o', 'ProxyUseFdpass=yes', '-o', `ProxyCommand=${proxyCommand}`, ...args]
      : args;
    return defaultChildRun(command, injected, { ...options, env: { ...process.env, ...options?.env, PATH: `${bin}:${process.env.PATH}` } });
  };

  const readings = await readShardHosts([target], run, 2);
  const host = readings.find(entry => entry.name === target)!;
  assert.equal(host.away, true);
  assert.match(host.reason ?? '', /reset/i, `expected reset in host.reason, got: ${host.reason}`);
  const syntheticRun: RemoteShardRun = {
    at: new Date().toISOString(), wallMs: 1, shards: 1, remote: 0, queuedWhileIdle: 0, host: readings[0]!.name, celsius: null,
    hosts: readings.map(entry => ({ name: entry.name, away: entry.away, reason: entry.reason, celsius: entry.celsius, freeCores: entry.cores })),
  };
  assert.equal(connectionResetAttention([syntheticRun]).length, 1);
});
