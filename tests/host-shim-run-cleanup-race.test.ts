import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultChildRun } from '../src/child-runner.js';
import { readHostReadings, sessionCooldown } from '../src/hosts.js';
import { mirrorName, remoteShardSession } from '../src/merge-writer/remote-shards.js';
import { runnerRecords } from '../src/merge-writer/trial.js';
import { encodeLoopHosts, loopHosts } from '../src/model/loop-presence.js';
import WorkersPage from '../web/pages/workers.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4145: two trials starting together on a build machine race the old-run cleanup in
// graphyard-host-shim's prepare-run verb. A run directory that vanishes between os.listdir(runs)
// and os.path.getmtime must be skipped instead of dropping the shard and cooling down the host.

const proof = 'integration:host-shim-run-cleanup-race';
const image = 'mainworks-trial:cleanup-race-fixture';
const digest = `sha256:${'cd34'.repeat(16)}`;
const files = ['tests/a.test.ts', 'tests/b.test.ts'];
const box = 'gy-compute@box';
const argv = (list: string, records: string) => ['node', 'scripts/tests.mjs', '--files-from', list, '--durations', records];

let hosts: ShardHostsFixture;
let python3Path: string;

before(async () => {
  hosts = await shardHosts('host-shim-run-cleanup-race', ['box'], { [image]: digest });
  process.env.PATH = `${hosts.bin}:${process.env.PATH}`;
  python3Path = spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim() || '/usr/bin/python3';
  // Deterministically remove `trial-vanished` right after os.listdir(runs) returns and before getmtime reads it.
  const wrapper = join(hosts.root, 'hosts', 'box', 'bin', 'python3');
  await writeFile(wrapper, `#!/bin/sh
if [ "$1" = "-I" ] && [ "$2" = "-c" ]; then
  code="$3"
  shift 3
  preamble='import os as _os, shutil as _shutil
_orig_listdir = _os.listdir
def _racy_listdir(path="."):
    entries = _orig_listdir(path)
    target = _os.path.join(path, "trial-vanished")
    if "trial-vanished" in entries and _os.path.isdir(target):
        try:
            _shutil.rmtree(target)
        except FileNotFoundError:
            pass
    return entries
_os.listdir = _racy_listdir
'
  exec ${python3Path} -I -c "\${preamble}\${code}" "$@"
fi
exec ${python3Path} "$@"
`);
  await chmod(wrapper, 0o755);
});

const shim = (command: string) => spawnSync(hosts.shim, ['--home', hosts.home('box')], {
  encoding: 'utf8',
  env: {
    PATH: `${join(hosts.root, 'hosts', 'box', 'bin')}:/usr/bin:/bin`,
    HOME: hosts.home('box'),
    SSH_ORIGINAL_COMMAND: command,
    GRAPHYARD_HOST_FLOOR_GB: '0',
  },
});

test('unit:e2e-host-shim-run-cleanup-race-pinned — the cleanup injector tolerates another remover but still reports other errors', async () => {
  const runs = await temporaryDirectory('cleanup-injector-race');
  const vanished = join(runs, 'trial-vanished');
  const wrapper = join(hosts.root, 'hosts', 'box', 'bin', 'python3');
  for (const failure of ['missing', 'permission']) {
    await mkdir(vanished);
    await writeFile(join(vanished, 'payload'), 'old run');
    const result = spawnSync(wrapper, ['-I', '-c', `
import sys
original_isdir = _os.path.isdir
def competing_remover(path):
    present = original_isdir(path)
    if present and sys.argv[2] == 'missing':
        _shutil.rmtree(path)
    return present
_os.path.isdir = competing_remover
if sys.argv[2] == 'permission':
    def denied(path):
        raise PermissionError('cleanup denied')
    _shutil.rmtree = denied
entries = _os.listdir(sys.argv[1])
assert 'trial-vanished' in entries
assert not _os.path.exists(_os.path.join(sys.argv[1], 'trial-vanished'))
`, runs, failure], { encoding: 'utf8' });
    if (failure === 'missing') {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(vanished), false);
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /PermissionError: cleanup denied/);
      assert.equal(existsSync(join(vanished, 'payload')), true);
    }
  }
});

test(`${proof} — prepare-run skips a listed trial entry removed before its age is read, creates the new run and exits 0`, { timeout: 60_000 }, async () => {
  const { root, sha } = await shardRepository('cleanup-race-prepare', files);
  const setup = remoteShardSession({ root, sha, image, run: defaultChildRun, deadline: Date.now() + 50_000 });
  const warm = await setup.run(box, 0, [files[0]!], argv, 1);
  assert.equal(warm.ok, true, warm.out);
  await setup.close();

  const mirror = mirrorName(root);
  const runs = join(hosts.home('box'), '.graphyard', 'runs');
  const vanished = join(runs, 'trial-vanished');
  const stale = join(runs, 'trial-stale01');
  const fresh = join(runs, 'trial-fresh01');
  await mkdir(vanished, { recursive: true });
  await mkdir(stale, { recursive: true });
  await mkdir(fresh, { recursive: true });
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  await utimes(stale, twoDaysAgo, twoDaysAgo);

  const warmTag = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(join(hosts.state('box'), 'state.json'), 'utf8'))).images;
  const tag = Object.keys(warmTag).find(name => name.startsWith('graphyard-warm:'))!;
  assert.ok(tag, 'warm image is loaded on the host');

  const result = shim(`prepare-run ${mirror} ${sha} ${tag}`);
  assert.equal(result.status, 0, `prepare-run failed: ${result.stderr}`);
  const match = /^run (trial-[A-Za-z0-9_]+)$/m.exec(result.stdout);
  assert.ok(match, `expected run id in stdout, got: ${result.stdout}`);
  const created = join(runs, match[1]!);
  assert.equal(existsSync(join(created, 'repo')), true, 'new run checkout was created');
  assert.equal(existsSync(vanished), false, 'vanished entry is gone');
  assert.equal(existsSync(stale), false, 'stale entry older than 24h was still cleaned up');
  assert.equal(existsSync(fresh), true, 'fresh entry was kept');
  await rm(created, { recursive: true, force: true });
  await rm(fresh, { recursive: true, force: true });
});

test(`${proof} — two trials started together on one build machine both run and the host list shows the machine ready with no cooldown line`, { timeout: 90_000 }, async () => {
  const { root, sha } = await shardRepository('cleanup-race-concurrent', files);
  const runs = join(hosts.home('box'), '.graphyard', 'runs');
  await mkdir(join(runs, 'trial-vanished'), { recursive: true });

  const one = remoteShardSession({ root, sha, image, run: defaultChildRun, deadline: Date.now() + 60_000 });
  const two = remoteShardSession({ root, sha, image, run: defaultChildRun, deadline: Date.now() + 60_000 });
  try {
    const [first, second] = await Promise.all([
      one.run(box, 0, [files[0]!], argv, 1),
      two.run(box, 1, [files[1]!], argv, 1),
    ]);
    assert.equal(first.ok, true, `first trial failed: ${first.out}`);
    assert.equal(second.ok, true, `second trial failed: ${second.out}`);
    assert.deepEqual(runnerRecords(first.records), [{ file: files[0], passed: true }]);
    assert.deepEqual(runnerRecords(second.records), [{ file: files[1], passed: true }]);
  } finally {
    await Promise.all([one.close(), two.close()]);
  }

  const stateDir = await temporaryDirectory('cleanup-race-hosts');
  const hostsFile = join(stateDir, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target: box, sessions: 1, addedAt: new Date().toISOString() }]));
  assert.equal(await sessionCooldown(box, hostsFile), null, 'no host cooldown is recorded');

  const readings = await readHostReadings([], { file: hostsFile, run: defaultChildRun, local: 'here' });
  const reading = readings.find(entry => entry.host === box);
  assert.ok(reading, 'box appears in host readings');
  assert.equal(reading.away, false, 'box is ready');
  assert.equal(reading.sessionCooldown, undefined, 'box has no sessionCooldown');

  const sent = loopHosts(encodeLoopHosts(readings))!;
  const page = renderToStaticMarkup(createElement(WorkersPage, {
    work: [], observedAt: Date.now(), setSelected: () => {}, setView: () => {}, token: 'fixture',
    status: { hosts: sent },
  } as never));
  assert.match(page, /data-host="gy-compute@box"/, 'host list includes the build machine');
  assert.doesNotMatch(page, /data-host="gy-compute@box"[^>]*data-away/, 'build machine is shown ready, not away');
  assert.doesNotMatch(page, /data-session-cooldown|Sessions paused/, 'host list has no cooldown line');
});
