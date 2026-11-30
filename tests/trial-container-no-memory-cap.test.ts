import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimScript, hostShimVerbs, missingHelperVerbs, missingTrialVerbs } from '../src/host-shim.js';
import { readHostReadings } from '../src/hosts.js';
import { encodeLoopHosts, loopHosts } from '../src/model/loop-presence.js';
import { outdatedShimAttention, readShardHosts } from '../src/merge-writer/remote-shards.js';
import { trialContainerLaunch, trialLauncher } from '../src/merge-writer/trial-container.js';
import { trialMemoryAttention, trialStartOrder, type TrialLoad } from '../src/merge-writer/trial-load.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { dockerCreates, fixtureShim, killTrees, liveModernVerbs, liveOldestVerbs, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4348 AC-1:
// 1. Trial containers started through the build-machine helper and on the Lead machine carry no
//    --memory limit; cpus and pids limits stay.
// 2. When the machine's memory pressure is high, new trials wait (the existing guard), and status
//    says so in one line.
// 3. Per the helper-version rule, a machine on an older helper keeps its behaviour until it
//    updates, and status names that machine as still capped.

const unitProof = 'unit:trial-container-no-memory-flag';
const integrationProof = 'integration:trial-uses-machine-memory-without-cap';
const target = 'gy-compute@box';
const warmImage = `graphyard-warm:${'c'.repeat(12)}-none-${'d'.repeat(12)}`;

let hosts: ShardHostsFixture, repo: { root: string; sha: string }, hostsFile: string;
const children = new Set<ReturnType<typeof spawn>>();

before(async () => {
  hosts = await shardHosts('gy-4348-hosts', ['box'], { [warmImage]: `sha256:${'4348'.repeat(16)}` });
  await writeFile(hosts.shim, fixtureShim(hostShimScript, hosts.root));
  repo = await shardRepository('gy-4348-repo', ['tests/a.test.ts']);
  hostsFile = join(hosts.root, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, addedAt: '2026-11-30T00:00:00.000Z', login: 'vish@box' }]));
});

after(() => {
  for (const child of children) child.kill('SIGKILL');
  if (hosts) killTrees((_, cwd) => cwd.startsWith(hosts.root));
});

const run: ChildRun = (command, args, options) =>
  defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });

const sshExec = (verb: string, options: { input?: string } = {}) =>
  run('sh', ['-c', `ssh ${target} ${JSON.stringify(verb)}`], {
    timeoutMs: 30_000,
    ...(options.input !== undefined ? { input: options.input } : {}),
  });

const fakeDocker = (log: string) => `#!/usr/bin/python3 -S
import json, sys
args = sys.argv[1:]
if args[:2] == ['--host', 'unix:///var/run/docker.sock']:
    args = args[2:]
if args and args[0] == 'create':
    open(${JSON.stringify(log)}, 'a').write(json.dumps(args) + '\\n')
sys.exit(0)
`;

test(`${unitProof} — trial container commands on Lead and with host-helper limits carry no --memory flag while keeping --cpus and --pids-limit`, async () => {
  const dir = await temporaryDirectory('gy-4348-unit');
  const bin = join(dir, 'bin');
  const log = join(dir, 'creates.jsonl');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'docker'), fakeDocker(log));
  await chmod(join(bin, 'docker'), 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin` };

  // 1. Lead machine launch (no limits object).
  const [leadBin, ...leadArgs] = trialContainerLaunch({
    image: 'mainworks-trial:local',
    mounts: [[dir, dir, false]],
    network: 'none',
  });
  await defaultChildRun(leadBin!, [...leadArgs, 'true'], { cwd: dir, env, timeoutMs: 15_000 });

  // 2. Build-machine helper launch (limits with cpus and pids, and even if a caller passes a legacy memory field).
  const helperSpec = {
    image: 'mainworks-trial:local',
    mounts: [[dir, dir, false]],
    network: 'none',
    limits: { cpus: 4, memory: '512m', pids: 4096 },
  };
  await defaultChildRun('/usr/bin/python3', ['-I', '-S', '-c', trialLauncher, JSON.stringify(helperSpec), 'true'], {
    cwd: dir,
    env,
    timeoutMs: 15_000,
  });

  const creates = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.equal(creates.length, 2, 'both docker create calls were recorded');

  for (const argv of creates) {
    assert.ok(!argv.some(arg => arg === '--memory' || arg.startsWith('--memory=')), `no --memory flag in docker create: ${JSON.stringify(argv)}`);
  }
  const helperArgv = creates[1]!;
  assert.ok(helperArgv.includes('--cpus=4'), `helper container keeps --cpus: ${JSON.stringify(helperArgv)}`);
  assert.ok(helperArgv.includes('--pids-limit=4096'), `helper container keeps --pids-limit: ${JSON.stringify(helperArgv)}`);
});

test(`${integrationProof} — a trial step on a host fixture allocates 2 GiB and passes with no --memory flag`, { timeout: 60_000 }, async () => {
  await run('sh', ['-c', `docker save '${warmImage}' | ssh ${target} 'receive-image ${warmImage}'`], { timeoutMs: 30_000 });
  await run('sh', ['-c', `git -C '${repo.root}' pack-objects --stdout --revs <<EOF | ssh ${target} 'receive-pack repo ${repo.sha}'\n${repo.sha}\nEOF`], { timeoutMs: 30_000 });

  const runId = String(await sshExec(`prepare-run repo ${repo.sha} ${warmImage}`)).trim().replace(/^run /, '');
  const allocScript = `
    const gib = 1024 * 1024 * 1024;
    const chunks = [Buffer.alloc(gib, 1), Buffer.alloc(gib, 2)];
    if (chunks[0][0] !== 1 || chunks[1][gib - 1] !== 2) process.exit(2);
    console.log('allocated', chunks.reduce((n, b) => n + b.byteLength, 0));
  `;
  const payload = JSON.stringify({
    files: ['tests/a.test.ts'],
    argv: ['node', '-e', allocScript],
    cpus: 2,
    deadline: Date.now() + 60_000,
  });
  const output = String(await sshExec(`run-shard ${runId} 1`, { input: payload }));
  assert.match(output, /allocated 2147483648/, `2 GiB allocation step must pass: ${output}`);

  const creates = await dockerCreates(hosts.state('box'));
  assert.ok(creates.length > 0, 'host fixture recorded docker create');
  const trialCreate = creates.at(-1)!;
  assert.ok(!trialCreate.some(arg => arg === '--memory' || arg.startsWith('--memory=')), `host trial container must have no --memory flag: ${JSON.stringify(trialCreate)}`);
  assert.ok(trialCreate.some(arg => arg.startsWith('--cpus=')), `host trial container keeps --cpus: ${JSON.stringify(trialCreate)}`);
  assert.ok(trialCreate.includes('--pids-limit=4096'), `host trial container keeps --pids-limit: ${JSON.stringify(trialCreate)}`);
});

test(`${integrationProof} — when memory pressure is high, new trials wait and status says so in one line, then start when pressure drops`, { timeout: 30_000 }, async () => {
  const dir = await temporaryDirectory('gy-4348-pressure');
  const bin = join(dir, 'bin');
  const slots = join(dir, 'slots');
  const hwmon = join(dir, 'hwmon');
  const memPressure = join(dir, 'memory-pressure');
  const meminfo = join(dir, 'meminfo');
  const log = join(dir, 'creates.jsonl');
  await mkdir(bin, { recursive: true });
  await mkdir(hwmon, { recursive: true });
  await writeFile(join(bin, 'docker'), fakeDocker(log));
  await chmod(join(bin, 'docker'), 0o755);
  await writeFile(meminfo, 'MemTotal:       32768000 kB\nMemAvailable:   24576000 kB\n');
  await writeFile(memPressure, 'some avg10=80.00 avg60=75.00 avg300=40.00 total=1000000\nfull avg10=40.00 avg60=35.00 avg300=20.00 total=500000\n');

  const load: TrialLoad = {
    slots,
    cap: 4,
    order: trialStartOrder.merge,
    hotCelsius: 95,
    floorBytes: 1,
    hwmon,
    meminfo,
    memoryPressure: memPressure,
    pressureBoundSeconds: 600,
    pollSeconds: 0.05,
  };
  const [program, ...rest] = trialContainerLaunch({
    image: 'mainworks-trial:local',
    mounts: [[dir, dir, false]],
    network: 'none',
    load,
  });
  const child = spawn(program!, [...rest, 'true'], {
    cwd: dir,
    env: { PATH: `${bin}:/usr/bin:/bin` },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.add(child);
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += String(chunk); });
  const done = new Promise<number | null>(resolve => {
    child.on('close', code => { children.delete(child); resolve(code); });
  });

  await until(() => stderr.includes('waiting:'), 'trial waits on high memory pressure', 10_000, 50);
  assert.match(stderr, /memory/i, `wait message names memory pressure: ${stderr}`);
  assert.equal(existsSync(log), false, 'container has not started while memory pressure is high');

  const attention = trialMemoryAttention(slots);
  assert.equal(attention.length, 1, 'status reports one attention line for memory pressure');
  assert.match(attention[0]!.text, /memory/i, `attention line names memory pressure: ${attention[0]!.text}`);

  // Drop memory pressure -> trial starts and completes, status clears.
  await writeFile(memPressure, 'some avg10=0.00 avg60=0.00 avg300=0.00 total=1000000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=500000\n');
  assert.equal(await done, 0, `trial finishes after memory pressure drops: ${stderr}`);
  assert.equal(existsSync(log), true, 'container started once memory pressure dropped');
  assert.deepEqual(trialMemoryAttention(slots), [], 'status attention line clears once trial starts');
});

test(`${integrationProof} — a machine on an older helper stays ready and status names it as still capped`, async () => {
  const preGy4348Verbs = hostShimVerbs.filter(verb => verb !== 'run-shard:5');
  for (const verbs of [preGy4348Verbs, liveModernVerbs.split(' '), liveOldestVerbs.split(' ')]) {
    assert.deepEqual(missingTrialVerbs({ shim: null, verbs }), [], `older helper (${verbs.join(' ')}) stays ready`);
    assert.ok(missingHelperVerbs({ shim: null, verbs }).includes('run-shard:5'), 'missingHelperVerbs flags helpers lacking run-shard:5');
  }

  const probeText = (verbs: string) => [
    `shim ${'b'.repeat(64)}`,
    `verbs ${verbs}`,
    'user 1001 gy-compute',
    'compose 2.fixture',
    'cores 8',
    'load 0.5',
    'cpu 100 0 100 800 0 0 0 0 0 0',
    'runs 0',
  ].join('\n');

  const oldRun: ChildRun = async (command, args) => {
    if (command === 'sh') return probeText(hostShimVerbs.join(' '));
    if (command === 'ssh') return probeText(preGy4348Verbs.join(' '));
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };

  const readings = await readHostReadings([], { file: hostsFile, run: oldRun, local: 'here' });
  const remote = readings.find(entry => entry.host === target)!;
  assert.equal(remote.away, false, 'host on pre-GY-4348 helper stays ready');
  assert.equal((await readShardHosts([target], oldRun, 2)).find(entry => entry.name === target)?.away, false);

  const lines = outdatedShimAttention([remote]);
  assert.equal(lines.length, 1, 'status reports one line for the older helper');
  assert.match(lines[0]!.text, /memory-capped|capped/i, `status names the machine as still capped: ${lines[0]!.text}`);

  const decoded = loopHosts(encodeLoopHosts(readings))!;
  const decodedLines = outdatedShimAttention(decoded);
  assert.equal(decodedLines.length, 1);
  assert.match(decodedLines[0]!.text, /memory-capped|capped/i);
});
