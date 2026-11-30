import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hosts from '../src/hosts.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repo = fileURLToPath(new URL('..', import.meta.url));

test('unit:remote-session-hosts-helpers — src/remote-session.ts delegates SSH spawn, env and cleanup to src/hosts.ts and stays shrunk', async () => {
  const source = await readFile(join(repo, 'src/remote-session.ts'), 'utf8');
  const lines = source.trimEnd().split('\n').length;
  assert.ok(!source.includes("spawn('ssh'"), 'src/remote-session.ts must not spawn ssh directly');
  assert.match(source, /import\s*\{[^}]*spawnSshSession[^}]*\}\s*from\s*'\.\/hosts\.js'/, 'src/remote-session.ts must import spawnSshSession from ./hosts.js');
  assert.match(source, /import\s*\{[^}]*sshSessionEnv[^}]*\}\s*from\s*'\.\/hosts\.js'/, 'src/remote-session.ts must import sshSessionEnv from ./hosts.js');
  assert.match(source, /import\s*\{[^}]*cleanupSshSession[^}]*\}\s*from\s*'\.\/hosts\.js'/, 'src/remote-session.ts must import cleanupSshSession from ./hosts.js');
  assert.ok(lines <= 410, `expected src/remote-session.ts to be <= 410 lines (at least 120 shorter than 530), got ${lines}`);
});

test('unit:remote-session-hosts-helpers — sshSessionEnv sets git identity, safe.directory, HOME and GRAPHYARD_CLI', () => {
  const sshSessionEnv = (hosts as Record<string, unknown>).sshSessionEnv as (
    env: Record<string, string>,
    options: { cli: string; gitName?: string; gitEmail?: string },
  ) => Record<string, string>;
  assert.equal(typeof sshSessionEnv, 'function');

  const withIdentity = sshSessionEnv({ FOO: 'bar' }, { cli: '/cli/mainworks.mjs', gitName: 'Alice', gitEmail: 'alice@example.com' });
  assert.deepEqual(withIdentity, {
    GIT_AUTHOR_NAME: 'Alice',
    GIT_COMMITTER_NAME: 'Alice',
    GIT_AUTHOR_EMAIL: 'alice@example.com',
    GIT_COMMITTER_EMAIL: 'alice@example.com',
    FOO: 'bar',
    HOME: '/tmp/mainworks-home',
    GRAPHYARD_CLI: '/cli/mainworks.mjs',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
  });

  const withoutIdentity = sshSessionEnv({ GIT_AUTHOR_NAME: 'Caller' }, { cli: '/cli/mainworks.mjs' });
  assert.equal(withoutIdentity.GIT_AUTHOR_NAME, 'Caller');
  assert.equal(withoutIdentity.GIT_COMMITTER_NAME, undefined);
  assert.equal(withoutIdentity.GIT_AUTHOR_EMAIL, undefined);
});

test('unit:remote-session-hosts-helpers — spawnSshSession streams stdio, handles write-back, cleans up signal listeners and handles errors', async () => {
  const spawnSshSession = (hosts as Record<string, unknown>).spawnSshSession as (
    words: readonly string[],
    command: string,
    handlers: {
      stdin?: string;
      onStdout?: (chunk: Buffer) => void;
      onStderrLine?: (line: string, write: (text: string) => void) => void;
      onError?: (error: Error) => void;
      beforeClose?: () => Promise<void>;
    },
  ) => Promise<number>;
  assert.equal(typeof spawnSshSession, 'function');

  const bin = await temporaryDirectory('ssh-session-helper-bin');
  const fakeSsh = join(bin, 'ssh');
  await writeFile(fakeSsh, `#!/bin/sh
read -r first
printf 'args:%s\\n' "$*"
printf 'in:%s\\n' "$first"
printf 'ping\\n' >&2
read -r reply
printf 'reply:%s\\n' "$reply"
exit 0
`);
  await chmod(fakeSsh, 0o755);

  const restore = patchEnv({ PATH: `${bin}:${process.env.PATH}` });
  const beforeSigterm = process.listenerCount('SIGTERM');
  const beforeSigint = process.listenerCount('SIGINT');
  try {
    let stdout = '';
    const stderrLines: string[] = [];
    let flushed = false;
    const code = await spawnSshSession(['-F', '/dev/null', 'gy-compute@host'], 'run-session test-1', {
      stdin: 'hello\n',
      onStdout: chunk => { stdout += String(chunk); },
      onStderrLine: (line, write) => {
        stderrLines.push(line);
        if (line === 'ping') write('pong\n');
      },
      beforeClose: async () => { flushed = true; },
    });
    assert.equal(code, 0);
    assert.equal(flushed, true);
    assert.deepEqual(stderrLines, ['ping']);
    assert.match(stdout, /args:-F \/dev\/null gy-compute@host run-session test-1/);
    assert.match(stdout, /in:hello/);
    assert.match(stdout, /reply:pong/);
    assert.equal(process.listenerCount('SIGTERM'), beforeSigterm, 'SIGTERM listener cleaned up after close');
    assert.equal(process.listenerCount('SIGINT'), beforeSigint, 'SIGINT listener cleaned up after close');
  } finally {
    restore();
  }
});

test('unit:remote-session-hosts-helpers — cleanupSshSession clears timer, runs hooks despite failures, and removes scratch directory', async () => {
  const cleanupSshSession = (hosts as Record<string, unknown>).cleanupSshSession as (options: {
    timer?: ReturnType<typeof setInterval> | null;
    tasks?: readonly (() => unknown | Promise<unknown>)[];
    scratch?: string;
  }) => Promise<void>;
  assert.equal(typeof cleanupSshSession, 'function');

  const scratch = await temporaryDirectory('ssh-session-cleanup');
  assert.equal(existsSync(scratch), true);
  let ranSecond = false;
  const timer = setInterval(() => {}, 60_000);
  timer.unref();
  await cleanupSshSession({
    timer,
    tasks: [
      async () => { throw new Error('first failed'); },
      async () => { ranSecond = true; },
    ],
    scratch,
  });
  assert.equal(ranSecond, true, 'subsequent cleanup task runs even when an earlier task fails');
  assert.equal(existsSync(scratch), false, 'scratch directory removed');
});
