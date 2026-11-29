import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimScript, hostShimVerbs, missingHelperVerbs, missingTrialVerbs } from '../src/host-shim.js';
import { readHostReadings } from '../src/hosts.js';
import { encodeLoopHosts, loopHosts } from '../src/model/loop-presence.js';
import { outdatedShimAttention, readShardHosts } from '../src/merge-writer/remote-shards.js';
import { minimumTrialContainers } from '../src/merge-writer/trial-load.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { fixtureShim, killTrees, liveModernVerbs, liveOldestVerbs, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4150 AC-1: on a build machine, trial containers from every install that uses it (own key or
// shared key) take slots from one pool in the gy-compute user's home under one cap, while per-install
// run directories stay separate. Already-installed helpers keep working, and status says in one line
// when a machine still runs the old per-install pool.

const proof = 'integration:shared-host-one-slot-pool';
const target = 'gy-compute@box';
const warmImage = `graphyard-warm:${'a'.repeat(12)}-none-${'b'.repeat(12)}`;
const keyB = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'B'.repeat(43)} install-b`;
const keyBHash = createHash('sha256').update(keyB.split(' ').slice(0, 2).join(' ')).digest('hex').slice(0, 12);

let hosts: ShardHostsFixture, repo: { root: string; sha: string }, signalsDir: string, hostsFile: string;
const children = new Set<ReturnType<typeof spawn>>();

before(async () => {
  hosts = await shardHosts('gy-4150-hosts', ['box'], { [warmImage]: `sha256:${'4150'.repeat(16)}` });
  // Cap the host fixture at 2 trial containers so two installs holding 1 each fill the shared pool.
  const cappedShim = fixtureShim(hostShimScript, hosts.root)
    .replace(`cap = held_share['totals']['containers'] if held_share else max(2, max(${minimumTrialContainers}, cores // 2))`, 'cap = 2');
  assert.ok(cappedShim.includes('cap = 2'), 'fixture shim must have cap = 2');
  await writeFile(hosts.shim, cappedShim);

  repo = await shardRepository('gy-4150-repo', ['tests/a.test.ts']);
  signalsDir = await temporaryDirectory('gy-4150-signals');
  hostsFile = join(hosts.root, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, addedAt: '2026-11-28T00:00:00.000Z', login: 'vish@box' }]));
});

after(() => {
  for (const name of ['1', '2', '3']) try { writeFileSync(join(signalsDir, `release-${name}`), 'stop'); } catch { /* ignore */ }
  for (const child of children) child.kill('SIGKILL');
  if (hosts) killTrees((_, cwd) => cwd.startsWith(hosts.root));
});

const run: ChildRun = (command, args, options) =>
  defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });

const sshExec = (verb: string, options: { key?: string; input?: string } = {}) =>
  run('sh', ['-c', `ssh ${target} ${JSON.stringify(verb)}`], {
    timeoutMs: 30_000,
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.key ? { env: { FAKE_SSH_KEY: options.key } } : {}),
  });

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function startShard(runId: string, index: number, signalName: string, key?: string) {
  const started = join(signalsDir, `started-${signalName}`);
  const release = join(signalsDir, `release-${signalName}`);
  const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(started)}, process.cwd()); while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);`;
  const payload = JSON.stringify({
    files: ['tests/a.test.ts'],
    argv: ['node', '-e', script],
    cpus: 1,
    deadline: Date.now() + 60_000,
  });
  const child = spawn('ssh', [target, `run-shard ${runId} ${index}`], {
    env: { ...process.env, PATH: `${hosts.bin}:${process.env.PATH}`, ...(key ? { FAKE_SSH_KEY: key } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { output += String(chunk); });
  child.stdin.end(payload);
  const done = new Promise<{ code: number | null; output: string }>(resolve => {
    child.on('close', code => { children.delete(child); resolve({ code, output }); });
  });
  return { started, release, done };
}

test(`${proof} — two installs (own key and shared key) share one trial-slots pool in gy-compute home under cap 2, with separate run directories`, { timeout: 60_000 }, async () => {
  // Share the host with install B and seed the warm image + git pack for both installs.
  await run('sh', ['-c', `printf '%s\\n' '${keyB}' | ssh ${target} share`], { timeoutMs: 30_000 });
  await run('sh', ['-c', `docker save '${warmImage}' | ssh ${target} 'receive-image ${warmImage}'`], { timeoutMs: 30_000 });
  for (const key of [undefined, keyB]) {
    await run('sh', ['-c', `git -C '${repo.root}' pack-objects --stdout --revs <<EOF | ssh ${target} 'receive-pack repo ${repo.sha}'\n${repo.sha}\nEOF`], {
      timeoutMs: 30_000,
      ...(key ? { env: { FAKE_SSH_KEY: key } } : {}),
    });
  }

  const runA = String(await sshExec(`prepare-run repo ${repo.sha} ${warmImage}`)).trim().replace(/^run /, '');
  const runB = String(await sshExec(`prepare-run repo ${repo.sha} ${warmImage}`, { key: keyB })).trim().replace(/^run /, '');
  const home = hosts.home('box');
  const installBHome = join(home, '.graphyard', 'installs', keyBHash);
  assert.ok(existsSync(join(home, '.graphyard', 'runs', runA)), 'install A run directory is in gy-compute home');
  assert.ok(existsSync(join(installBHome, '.graphyard', 'runs', runB)), 'install B run directory is in its own per-install home');
  assert.ok(!existsSync(join(home, '.graphyard', 'runs', runB)), 'install B run directory stays separate from install A');

  // Start 1 container from install A and 1 container from install B -> fills cap of 2 across installs.
  const first = startShard(runA, 1, '1');
  const second = startShard(runB, 1, '2', keyB);
  await Promise.all([waitForFile(first.started), waitForFile(second.started)]);

  assert.ok(existsSync(join(home, '.gy', 'trial-slots')), 'shared slot pool lives in gy-compute home');
  assert.ok(!existsSync(join(installBHome, '.gy', 'trial-slots')), 'shared-key install does not create its own per-install trial-slots pool');

  // A third container from install B must wait until one of the first two finishes.
  const third = startShard(runB, 2, '3', keyB);
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(existsSync(third.started), false, 'third container must wait while cap of 2 is held across both installs');

  // Release install A's container; install B's waiting container now acquires the freed slot.
  await writeFile(first.release, 'go');
  const firstEnd = await first.done;
  assert.equal(firstEnd.code, 0, firstEnd.output);

  await waitForFile(third.started);
  await writeFile(second.release, 'go');
  await writeFile(third.release, 'go');
  const [secondEnd, thirdEnd] = await Promise.all([second.done, third.done]);
  assert.equal(secondEnd.code, 0, secondEnd.output);
  assert.equal(thirdEnd.code, 0, thirdEnd.output);
});

test(`${proof} — helpers already installed keep working, and status says in one line when a machine still runs the old per-install pool`, async () => {
  const preGy4150Verbs = hostShimVerbs.filter(verb => verb !== 'run-shard:4');
  for (const verbs of [preGy4150Verbs, liveModernVerbs.split(' '), liveOldestVerbs.split(' ')]) {
    assert.deepEqual(missingTrialVerbs({ shim: null, verbs }), [], `already-installed helper (${verbs.join(' ')}) stays ready`);
    assert.ok(missingHelperVerbs({ shim: null, verbs }).includes('run-shard:4'), 'missingHelperVerbs flags helpers lacking the shared-pool revision');
  }

  const oldProbe = (verbs: string) => [
    `shim ${'a'.repeat(64)}`,
    `verbs ${verbs}`,
    'user 1001 gy-compute',
    'compose 2.fixture',
    'cores 8',
    'load 0.5',
    'cpu 100 0 100 800 0 0 0 0 0 0',
    'runs 0',
  ].join('\n');

  const oldRun: ChildRun = async (command, args) => {
    if (command === 'sh') return oldProbe(hostShimVerbs.join(' '));
    if (command === 'ssh') return oldProbe(preGy4150Verbs.join(' '));
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };

  // Host stays ready for shards and reports one status line about the old per-install pool.
  const readings = await readHostReadings([], { file: hostsFile, run: oldRun, local: 'here' });
  const remote = readings.find(entry => entry.host === target)!;
  assert.equal(remote.away, false, 'host on pre-GY-4150 helper stays ready');
  assert.equal((await readShardHosts([target], oldRun, 2)).find(entry => entry.name === target)?.away, false);

  const lines = outdatedShimAttention([remote]);
  assert.equal(lines.length, 1, 'status reports one line for the host');
  assert.match(lines[0]!.text, /per-install/i, `status line names the old per-install pool: ${lines[0]!.text}`);

  // Crossing the loop header preserves the per-install pool flag for status.
  const decoded = loopHosts(encodeLoopHosts(readings))!;
  const decodedLines = outdatedShimAttention(decoded);
  assert.equal(decodedLines.length, 1);
  assert.match(decodedLines[0]!.text, /per-install/i);
});
