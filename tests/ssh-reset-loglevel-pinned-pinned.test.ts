import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resetConnectionProxyCommand } from './helpers/shard-hosts.js';

// GY-4205: tests/ssh-reset-loglevel-pinned.test.ts's dialer connected to a server that reset each connection on its
// own schedule. When the RST landed before the dialer's connect() returned, connect() raised ECONNRESET, the dialer
// passed nothing back and ssh reported "proxy dialer did not pass back a connection" instead of the reset.
// The dialer now resets its own peer only after connect() has returned, so ssh always receives the reset socket.
test('unit:ssh-reset-loglevel-pinned-pinned — the reset dialer always hands ssh a socket that already received the RST', () => {
  const ssh = spawnSync('ssh', ['-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'ProxyUseFdpass=yes', '-o', `ProxyCommand=${resetConnectionProxyCommand()}`, 'nobody@127.0.0.1', 'true'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(ssh.status, 255);
  assert.doesNotMatch(ssh.stderr, /proxy dialer did not pass back a connection|Traceback/);
  assert.match(ssh.stderr, /Connection reset/);
});
