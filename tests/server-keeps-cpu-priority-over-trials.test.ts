import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimScript, hostShimVerbs, missingHelperVerbs, missingTrialVerbs } from '../src/host-shim.js';
import { readHostReadings } from '../src/hosts.js';
import { composeBundle, type AdapterContext } from '../src/install/adapters.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { readShardHosts } from '../src/merge-writer/remote-shards.js';
import { trialContainerLaunch } from '../src/merge-writer/trial-container.js';
import { gateCpuShares, trialLoad } from '../src/merge-writer/trial-load.js';
import { sessionLaunch } from '../src/runner/pi.js';
import { main } from '../src/server/main.js';
import { systemdContainment } from '../src/session-watch.js';
import { api } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { databaseUrl as createDatabaseUrl } from './helpers/postgres.js';
import { dockerCreates, fixtureShim, killTrees, liveModernVerbs, liveOldestVerbs, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-4490 AC-1:
// 1. Trial containers (local and through the build-machine helper) start with a low CPU weight
//    (--cpu-shares well below the default 1024) and builder sessions at a higher nice value;
//    the compose services for the server and database keep the default or a higher weight.
// 2. Status shows the server's last reconciliation time in one line and flags it when it exceeds 10 seconds.
// 3. Per the helper-version rule, older helpers keep working.
// An integration case saturates a host fixture's CPU with a trial container and asserts a server
// request and a reconciliation tick on the same host stay within their bounds, and that the trial
// container's CPU weight is the low value.

const proof = 'integration:server-keeps-cpu-priority-over-trials';
const target = 'gy-compute@box';
const warmImage = `graphyard-warm:${'e'.repeat(12)}-none-${'f'.repeat(12)}`;
const defaultDockerCpuShares = 1024;
const lowCpuSharesMax = 256;

let hosts: ShardHostsFixture, repo: { root: string; sha: string }, hostsFile: string;
const children = new Set<ReturnType<typeof spawn>>();

before(async () => {
  hosts = await shardHosts('gy-4490-hosts', ['box'], { [warmImage]: `sha256:${'4490'.repeat(16)}` });
  await writeFile(hosts.shim, fixtureShim(hostShimScript, hosts.root));
  repo = await shardRepository('gy-4490-repo', ['tests/a.test.ts']);
  hostsFile = join(hosts.root, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, addedAt: '2026-12-01T00:00:00.000Z', login: 'vish@box' }]));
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

const parseCpuShares = (argv: readonly string[]): number | null => {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--cpu-shares=')) return Number(arg.slice('--cpu-shares='.length));
    if (arg === '--cpu-shares' && argv[i + 1]) return Number(argv[i + 1]);
  }
  return null;
};

test(`${proof} — under CPU saturation from a trial container on the same host fixture, a server request and reconciliation tick stay within bounds and the trial container runs at low CPU weight`, { timeout: 90_000 }, async t => {
  // Boot the real control plane (HTTP server + reconciliation loop) on this host.
  const admin = 'b'.repeat(32);
  process.env.DATABASE_URL = await createDatabaseUrl('gy-4490-cpu-priority');
  process.env.GRAPHYARD_PRINCIPALS = JSON.stringify([{ id: 'admin', role: 'admin', token: admin }]);
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.GITHUB_CI_APP_IDS = '15368';

  const instance = await main({ port: 0 });
  t.after(() => instance.close());
  const url = `http://127.0.0.1:${(instance.http.address() as any).port}`;

  // Prepare a run on the host fixture.
  await run('sh', ['-c', `docker save '${warmImage}' | ssh ${target} 'receive-image ${warmImage}'`], { timeoutMs: 30_000 });
  await run('sh', ['-c', `git -C '${repo.root}' pack-objects --stdout --revs <<EOF | ssh ${target} 'receive-pack repo ${repo.sha}'\n${repo.sha}\nEOF`], { timeoutMs: 30_000 });
  const runId = String(await sshExec(`prepare-run repo ${repo.sha} ${warmImage}`)).trim().replace(/^run /, '');

  // Start a trial container through the build-machine helper that saturates CPU across workers.
  const workers = Math.max(2, Math.min(8, availableParallelism()));
  const startedMarker = join(hosts.root, 'cpu-burn-started');
  const burnScript = `
    const { Worker } = require('node:worker_threads');
    const fs = require('node:fs');
    const end = Date.now() + 3500;
    const body = 'const end = ' + end + '; let x = 0; while (Date.now() < end) { x = (x + 1) | 0; }';
    const list = Array.from({ length: ${workers} }, () => new Worker(body, { eval: true }));
    fs.writeFileSync(${JSON.stringify(startedMarker)}, 'burning');
    Promise.all(list.map(w => new Promise(r => w.on('exit', r)))).then(() => console.log('burn-done'));
  `;
  const payload = JSON.stringify({
    files: ['tests/a.test.ts'],
    argv: ['node', '-e', burnScript],
    cpus: workers,
    deadline: Date.now() + 60_000,
  });

  const trialChild = spawn('sh', ['-c', `ssh ${target} ${JSON.stringify(`run-shard ${runId} 1`)}`], {
    env: { ...process.env, PATH: `${hosts.bin}:${process.env.PATH}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(trialChild);
  let trialStdout = '', trialStderr = '';
  trialChild.stdout!.on('data', chunk => { trialStdout += String(chunk); });
  trialChild.stderr!.on('data', chunk => { trialStderr += String(chunk); });
  trialChild.stdin!.end(payload);
  const trialDone = new Promise<number | null>(resolve => {
    trialChild.on('close', code => { children.delete(trialChild); resolve(code); });
  });

  await until(async () => (await readFile(startedMarker, 'utf8').catch(() => '')) === 'burning', 'trial container started saturating CPU', 20_000, 50);

  // While the trial container saturates CPU, issue a server request and check reconciliation timing.
  const reqStarted = performance.now();
  const statusResp = await api(url, admin, 'status');
  const reqElapsedMs = performance.now() - reqStarted;
  assert.equal(statusResp.status, 200, 'server answers /api/status while trial saturates CPU');
  assert.ok(reqElapsedMs < 5_000, `server request stayed within 5 s bound under CPU saturation (took ${Math.round(reqElapsedMs)} ms)`);

  // Wait for a reconciliation tick while/after CPU load and verify it stays well within its 10 s bound.
  let lastReconcile: { at: string; ms: number } | null = null;
  await until(async () => {
    const resp = await api(url, admin, 'slowest-query');
    if (resp.status === 200 && resp.body?.lastReconcile && typeof resp.body.lastReconcile.ms === 'number') {
      lastReconcile = resp.body.lastReconcile;
      return true;
    }
    return false;
  }, 'server reports its last reconciliation time', 15_000, 100);
  assert.ok(lastReconcile!.ms < 10_000, `reconciliation tick stayed within 10 s bound (took ${lastReconcile!.ms} ms)`);

  // Lead status shows the server's last reconciliation time in one line and does not flag it when under 10 s.
  const directory = await temporaryDirectory('gy-4490-status');
  const { root } = await gitRepo({ root: join(directory, 'checkout') });
  const config = masterConfigSchema.parse({
    version: 1, url, repository: 'owner/project', credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/graphyard', hostId: 'test-host', baseBranch: 'main', githubAppId: 1234, masterAgentName: 'master', workers: [],
  });
  const masterApi = async (path: string) => {
    const { status, body } = await api(url, admin, path);
    if (status >= 400) throw Object.assign(new Error(body?.error ?? `HTTP ${status}`), { status });
    return body;
  };
  const report = await masterStatusReport(root, config, masterApi, async () => '') as any;
  assert.equal(typeof report.reconciliation, 'string', `status includes one-line reconciliation time: ${JSON.stringify(report.reconciliation)}`);
  assert.ok(!report.reconciliation.includes('\n'), `reconciliation line is a single line: ${report.reconciliation}`);
  assert.ok(!report.attention.some((entry: any) => entry.subject === 'reconciliation'), `under 10 s reconciliation is not flagged in attention: ${JSON.stringify(report.attention)}`);

  assert.equal(await trialDone, 0, `trial finished cleanly: ${trialStderr}`);
  assert.match(trialStdout, /burn-done/, 'trial container completed CPU saturation workload');

  // Verify the host-helper trial container's docker create used low --cpu-shares.
  const creates = await dockerCreates(hosts.state('box'));
  assert.ok(creates.length > 0, 'host fixture recorded docker create');
  const trialCreate = creates.at(-1)!;
  const shares = parseCpuShares(trialCreate);
  assert.ok(shares !== null && shares > 0 && shares <= lowCpuSharesMax,
    `host trial container must start with low --cpu-shares (<= ${lowCpuSharesMax}, well below ${defaultDockerCpuShares}), got ${shares} in ${JSON.stringify(trialCreate)}`);
});

test(`${proof} — local trial containers use low --cpu-shares, builder sessions run at higher nice value, and compose server/db keep default or higher weight`, async () => {
  const dir = await temporaryDirectory('gy-4490-local');
  const bin = join(dir, 'bin');
  const log = join(dir, 'creates.jsonl');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'docker'), `#!/usr/bin/python3 -S
import json, sys
args = sys.argv[1:]
if args[:2] == ['--host', 'unix:///var/run/docker.sock']:
    args = args[2:]
if args and args[0] == 'create':
    open(${JSON.stringify(log)}, 'a').write(json.dumps(args) + '\\n')
sys.exit(0)
`);
  await chmod(join(bin, 'docker'), 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin` };

  // 1. Local trial container without load, with merge load, and with gate load.
  const unqueued = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [[dir, dir, false]], network: 'none' });
  await defaultChildRun(unqueued[0]!, [...unqueued.slice(1), 'true'], { cwd: dir, env, timeoutMs: 15_000 });
  const mergeLoad = { ...await trialLoad(dir, 'merge'), slots: join(dir, 'slots'), hwmon: join(dir, 'hwmon'), hotCelsius: 95, floorBytes: 1 };
  const mergeLaunch = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [[dir, dir, false]], network: 'none', load: mergeLoad });
  await defaultChildRun(mergeLaunch[0]!, [...mergeLaunch.slice(1), 'true'], { cwd: dir, env, timeoutMs: 15_000 });
  const gateLoad = { ...await trialLoad(dir, 'gate'), slots: join(dir, 'slots'), hwmon: join(dir, 'hwmon'), hotCelsius: 95, floorBytes: 1 };
  const gateLaunch = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [[dir, dir, false]], network: 'none', load: gateLoad });
  await defaultChildRun(gateLaunch[0]!, [...gateLaunch.slice(1), 'true'], { cwd: dir, env, timeoutMs: 15_000 });

  const creates = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.equal(creates.length, 3);
  const unqueuedShares = parseCpuShares(creates[0]!);
  const mergeShares = parseCpuShares(creates[1]!);
  const gateShares = parseCpuShares(creates[2]!);
  assert.ok(unqueuedShares !== null && unqueuedShares > 0 && unqueuedShares <= lowCpuSharesMax, `unqueued local trial has low --cpu-shares, got ${unqueuedShares}`);
  assert.ok(mergeShares !== null && mergeShares > 0 && mergeShares <= lowCpuSharesMax, `merge trial has low --cpu-shares, got ${mergeShares}`);
  assert.equal(gateShares, gateCpuShares, 'gate keeps its higher cpuShares');

  // 2. Builder sessions start at a higher nice value (verified via systemdContainment AND live setsid child /proc/self/stat).
  const watched = systemdContainment('codex', ['exec'], (() => '') as unknown as typeof execFileSync);
  const niceIndex = watched.args.indexOf('nice');
  assert.ok(niceIndex > watched.args.indexOf('--') && watched.args[niceIndex + 1] === '-n' && Number(watched.args[niceIndex + 2]) > 0,
    `watched builder session runs under nice -n >0: ${JSON.stringify(watched.args)}`);

  const runDir = join(dir, 'session-run');
  await mkdir(runDir, { recursive: true });
  const launch = sessionLaunch(runDir, 'nice-check', '/bin/sh', ['-c', 'awk "{print \\$19}" /proc/self/stat'], 'setsid');
  await defaultChildRun(launch.file, launch.args, { cwd: dir, timeoutMs: 15_000 });
  const niceValue = Number((await readFile(join(runDir, 'stdout.jsonl'), 'utf8')).trim());
  assert.ok(Number.isInteger(niceValue) && niceValue > 0, `builder session child actually ran at nice > 0, got ${niceValue}`);

  // 3. Compose services for server and database keep default (1024) or higher CPU weight.
  const generatedCompose = composeBundle({ workdir: '/fixture', installId: 'test', image: 'mainworks:test', port: 4310 } as AdapterContext, [])
    .find(file => file.path.endsWith('compose.yaml'))!.content;
  const composeShares = [...generatedCompose.matchAll(/^ {4}cpu_shares: (\d+)$/gm)].map(match => Number(match[1]));
  assert.equal(composeShares.length, 2, 'compose bundle sets cpu_shares on both db and server');
  for (const value of composeShares) {
    assert.ok(value >= defaultDockerCpuShares, `compose service cpu_shares (${value}) >= default ${defaultDockerCpuShares}`);
    assert.ok(value > mergeShares!, `compose service cpu_shares (${value}) > trial cpu_shares (${mergeShares})`);
  }
});

test(`${proof} — status flags reconciliation when it exceeds 10 seconds and clears when within 10 seconds`, async () => {
  const dir = await temporaryDirectory('gy-4490-slow-reconcile');
  const { root } = await gitRepo({ root: join(dir, 'checkout') });
  const config = masterConfigSchema.parse({
    version: 1, url: 'http://127.0.0.1:4310', repository: 'owner/project', credentialFile: join(dir, 'coordinator.token'),
    cliPath: '/bin/graphyard', hostId: 'test-host', baseBranch: 'main', githubAppId: 1234, masterAgentName: 'master', workers: [],
  });
  const nowIso = new Date().toISOString();
  const statusWith = (ms: number) => masterStatusReport(root, config, async (path: string) => {
    if (path === 'slowest-query') return { slowest: null, lockHold: null, lastReconcile: { at: nowIso, ms } };
    if (path === 'database-bound') return { warning: null };
    return { work: [], now: nowIso };
  }, async () => '') as Promise<any>;

  const fast = await statusWith(180);
  assert.equal(typeof fast.reconciliation, 'string');
  assert.match(fast.reconciliation, /180 ms/);
  assert.ok(!fast.attention.some((entry: any) => entry.subject === 'reconciliation'), '180 ms reconciliation is not flagged');

  const slow = await statusWith(12_400);
  assert.equal(typeof slow.reconciliation, 'string');
  assert.match(slow.reconciliation, /12\.4 s/);
  assert.match(slow.reconciliation, /slow|over 10 s/i, `slow reconciliation line flags exceeding 10 s: ${slow.reconciliation}`);
  const flag = slow.attention.find((entry: any) => entry.subject === 'reconciliation');
  assert.ok(flag, `slow reconciliation (>10 s) raises an attention flag: ${JSON.stringify(slow.attention)}`);
  assert.match(flag.text, /12\.4 s/);
});

test(`${proof} — per the helper-version rule, older helpers stay ready and keep working`, async () => {
  const preGy4490Verbs = hostShimVerbs.filter(verb => verb !== 'run-shard:6');
  for (const verbs of [preGy4490Verbs, liveModernVerbs.split(' '), liveOldestVerbs.split(' ')]) {
    assert.deepEqual(missingTrialVerbs({ shim: null, verbs }), [], `older helper (${verbs.join(' ')}) stays ready`);
    assert.ok(missingHelperVerbs({ shim: null, verbs }).includes('run-shard:6'), 'missingHelperVerbs flags helpers lacking run-shard:6 for auto-update');
  }

  const probeText = (verbs: string) => [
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
    if (command === 'sh') return probeText(hostShimVerbs.join(' '));
    if (command === 'ssh') return probeText(preGy4490Verbs.join(' '));
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };

  const readings = await readHostReadings([], { file: hostsFile, run: oldRun, local: 'here' });
  const remote = readings.find(entry => entry.host === target)!;
  assert.equal(remote.away, false, 'host on pre-GY-4490 helper stays ready');
  assert.equal((await readShardHosts([target], oldRun, 2)).find(entry => entry.name === target)?.away, false);
});
