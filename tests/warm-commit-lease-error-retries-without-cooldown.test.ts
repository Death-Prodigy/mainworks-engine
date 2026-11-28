import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChildProcessError, defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { sessionCooldown } from '../src/hosts.js';
import { ensureWarmImage, remoteShardSession, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { runRemoteSession } from '../src/remote-session.js';
import { withEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'integration:warm-commit-lease-error-retries-without-cooldown';
const leaseErrorStderr = 'Error response from daemon: failed to apply diff: NotFound: lease does not exist: not found';

test(`${proof} — warm commit retries once under the host image lock on BuildKit lease/NotFound so the shard runs and no cooldown is recorded`, async () => {
  const directory = await temporaryDirectory('warm-commit-lease-retry');
  const locks = join(directory, 'locks');
  const hostsFile = join(directory, 'hosts.json');
  const bin = join(directory, 'bin');
  const target = 'gy-compute@vish-msi-compute';
  await mkdir(bin, { recursive: true });
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 1, addedAt: new Date().toISOString() }]));
  await writeFile(join(bin, 'ssh'), `#!/bin/sh
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
IFS= read -r request
IFS= read -r handover
printf '\\036mainworks-started {}\\n' >&2
exit 0
`);
  await chmod(join(bin, 'ssh'), 0o755);

  const { root, head: firstCommit } = await gitRepo({
    root: join(directory, 'repo'),
    files: {
      'package.json': '{"name":"fixture","version":"1.0.0"}\n',
      'package-lock.json': '{"name":"fixture","lockfileVersion":3,"packages":{}}\n',
    },
  });
  const image = 'mainworks-trial:lease-fixture';
  const digest = `sha256:${'4139'.repeat(16)}`;

  await withEnv({ MAINWORKS_LOCK_ROOT: locks, PATH: `${bin}:${process.env.PATH}` }, async () => {
    // 1. Shard run via remoteShardSession: first docker commit fails with the exact BuildKit lease error,
    //    retries once under the host image lock, succeeds, and the shard runs on the remote host.
    const images = new Set([image]);
    const commitLockHeld: boolean[] = [];
    const shardRuns: string[] = [];
    let failNextCommits = 1;

    const run: ChildRun = async (command, args, options) => {
      if (command === 'git') return defaultChildRun(command, args, options);
      if (command === 'docker') {
        if (args[0] === 'image' && args[1] === 'inspect') {
          if (!images.has(args.at(-1)!)) throw new Error('No such image');
          return args.at(-1) === image ? digest : `sha256:${'a'.repeat(64)}`;
        }
        if (args[0] === 'images') return [...images].filter(name => name.startsWith('graphyard-warm:')).join('\n');
        if (args[0] === 'commit') {
          commitLockHeld.push(existsSync(join(locks, 'graphyard-local-images.lock')));
          if (failNextCommits > 0) {
            failNextCommits--;
            throw new ChildProcessError('docker', args, {
              stdout: '', stderr: leaseErrorStderr, status: 1, signal: null, timedOut: false,
            });
          }
          images.add(args.at(-1)!);
          return '';
        }
        if (args[0] === 'tag') { images.add(args[2]!); return ''; }
        if (args[0] === 'image' && args[1] === 'rm') { images.delete(args[2]!); return ''; }
        return '';
      }
      if (command === 'ssh') {
        const verb = args.at(-1) ?? '';
        if (verb.startsWith('prepare-run ')) return 'run /tmp/run-lease-1';
        return '';
      }
      if (command === 'sh') {
        const script = args[1] ?? '';
        if (script.includes('run-shard ')) {
          shardRuns.push(script);
          const nonce = /"nonce":"([0-9a-f]+)"/.exec(script)?.[1];
          assert.ok(nonce, 'run-shard request carries a verdict nonce');
          return `mainworks-verdict:${nonce} ${JSON.stringify({ status: 0, records: '{"file":"tests/example.test.ts","ok":true}\n' })}\n`;
        }
        return '';
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    };

    const transport = {
      session: async <T>(host: string, use: (words: string[]) => T | Promise<T>) => use([host]),
      close: async () => {},
    } as unknown as ShardSshSession;

    const session = remoteShardSession({
      root, sha: firstCommit, baseTip: firstCommit, image, run, deadline: Date.now() + 30_000, transport,
    });
    try {
      const ended = await session.run(target, 0, ['tests/example.test.ts'], (list, records) => ['node', list, records], 2);
      assert.equal(ended.ok, true, 'shard runs and succeeds after the warm commit retries');
      assert.equal(ended.status, 0);
      assert.equal(shardRuns.length, 1, 'the remote shard actually ran');
      assert.deepEqual(commitLockHeld, [true, true], 'both initial commit and retry run under the host image lock');
    } finally {
      await session.close();
    }

    // 2. Remote session preparation via runRemoteSession: a fresh commit triggers a new warm image commit
    //    whose first attempt fails with the exact BuildKit lease error; the retry succeeds under the lock,
    //    the session does not fall back locally, and no cooldown is recorded.
    await writeFile(join(root, 'README.md'), 'second commit\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'second commit');
    images.clear();
    images.add(image);
    commitLockHeld.length = 0;
    failNextCommits = 1;

    let fellBackLocal = false;
    let output = '';
    const sink = { write(text: string) { output += text; return true; } } as NodeJS.WritableStream;
    const code = await runRemoteSession({
      target, worktree: root, homes: [], cli: join(directory, 'cli.mjs'),
      argv: [process.execPath, '-e', 'process.exit(0)'],
      env: {}, image, run, hostsFile,
      onLocal: () => { fellBackLocal = true; },
      output: sink, errors: sink,
    });
    assert.equal(code, 0, `remote session must succeed after commit retry: ${output}`);
    assert.equal(fellBackLocal, false, 'must not fall back locally when retry succeeds');
    assert.deepEqual(commitLockHeld, [true, true], 'session prep commit and retry both hold the host image lock');
    assert.equal(await sessionCooldown(target, hostsFile), null, 'no cooldown is recorded when commit succeeds on retry');

    // 3. Bounds: retries at most once on lease errors, and never retries unrelated errors.
    await writeFile(join(root, 'README.md'), 'third commit\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'third commit');
    const thirdCommit = git(root, 'rev-parse', 'HEAD');
    commitLockHeld.length = 0;
    failNextCommits = 5;
    await assert.rejects(
      ensureWarmImage({ root, commit: thirdCommit, image, run, deadline: Date.now() + 30_000 }),
      /NotFound: lease does not exist/,
    );
    assert.equal(commitLockHeld.length, 2, 'retries once (two total commit attempts) when the lease error persists');

    let otherCommitAttempts = 0;
    const otherRun: ChildRun = async (command, args, options) => {
      if (command === 'docker' && args[0] === 'commit') {
        otherCommitAttempts++;
        throw new ChildProcessError('docker', args, {
          stdout: '', stderr: 'Error response from daemon: no space left on device', status: 1, signal: null, timedOut: false,
        });
      }
      return run(command, args, options);
    };
    await assert.rejects(
      ensureWarmImage({ root, commit: thirdCommit, image, run: otherRun, deadline: Date.now() + 30_000 }),
      /no space left on device/,
    );
    assert.equal(otherCommitAttempts, 1, 'unrelated docker commit errors do not retry');
  });
});
