import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { masterStatus } from '../src/cli/master-status.js';
import { emptyDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { hostKnownHostsFile, hostsFile, readHostReadings } from '../src/hosts.js';
import { recordRemoteShardRun } from '../src/merge-writer/remote-shards.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { fakeHosts } from './helpers/fake-hosts.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4324 AC-1 & AC-2:
// - lead status reports each build machine from the loop's latest recorded probe, with its time,
//   and never probes hosts from the calling session.
// - A reading older than 10 minutes is marked stale.
// - The loop logs one line per host when the host refuses its key.

const proof = 'integration:status-shows-loop-host-readings';

test(`${proof} — lead status reports loop host readings without probing from the caller, marks readings >10 min stale, and loop logs key refusal once per host`, { timeout: 120_000 }, async t => {
  const root = await temporaryDirectory('status-loop-hosts');
  const repo = join(root, 'repo');
  const configDir = join(root, 'config');
  const emptyHome = join(root, 'no-ssh-home');
  await mkdir(repo, { recursive: true });
  await mkdir(join(configDir, 'masters'), { recursive: true });
  await mkdir(emptyHome, { recursive: true });

  // Minimal git repo so servingReport / git commands in masterStatus succeed cleanly.
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  await writeFile(join(repo, 'README.md'), '# test\n');
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const credFile = join(configDir, 'masters', 'master.token');
  await writeFile(credFile, 't'.repeat(40), { mode: 0o600 });

  const nowMs = Date.parse('2026-11-30T05:15:00.000Z');
  const nowIso = new Date(nowMs).toISOString();
  const freshAt = new Date(nowMs - 2 * 60_000).toISOString();   // 2 minutes old -> ready
  const staleAt = new Date(nowMs - 15 * 60_000).toISOString();  // 15 minutes old -> stale (>10 min)

  const master: MasterConfig = {
    version: 1,
    url: 'http://127.0.0.1:4399',
    repository: 'owner/repo',
    baseBranch: 'main',
    hostId: 'vishrog',
    credentialFile: credFile,
    cliPath: 'mainworks',
    masterAgentName: 'master',
    workers: [],
    reviewers: [],
    producers: [],
    run: { intervalSeconds: 30 } as MasterConfig['run'],
  };

  // Persist the loop's latest recorded host probes in master.daemon.json.
  const state = emptyDaemonState(master);
  state.hosts = [
    { host: 'vishrog', local: true, at: freshAt, away: false, cores: 24, celsius: 60, steal: 0, runs: 0, busy: 2 },
    { host: 'gy-compute@vish-msi-compute', at: freshAt, away: false, cores: 24, celsius: 48, limit: 85, steal: 0, runs: 0, busy: 1 },
    { host: 'gy-compute@omarchypc-compute', at: staleAt, away: false, cores: 28, celsius: 65, limit: 85, steal: 0, runs: 0, busy: 2 },
  ];
  await writeDaemonState(master, state);

  // Calling session has NO SSH key and NO SSH_AUTH_SOCK.
  patchEnv({
    HOME: emptyHome,
    GRAPHYARD_CONFIG_HOME: configDir,
    SSH_AUTH_SOCK: undefined,
    GRAPHYARD_CONFINEMENT: 'master',
  }, t);

  let sshCalls = 0;
  const run: ChildRun = (command, args, options) => {
    if (command === 'ssh') {
      sshCalls++;
      throw new Error('lead status must never invoke ssh from the calling session');
    }
    return defaultChildRun(command, args, options);
  };

  const masterApi = async (path: string): Promise<any> => {
    if (path === 'work-snapshot') return { work: [], now: nowIso, workerVerifications: [] };
    if (path === 'flow') return { '6h': {}, '24h': {}, '7d': {}, onboarding: {} };
    if (path === 'not-moving') return { notMoving: [], held: [] };
    if (path.startsWith('agent-registry')) return { accounts: [], roles: [], runtimes: [] };
    if (path === 'master/messages') return { messages: [] };
    if (path === 'team-access/host') return { publicLinkOff: null };
    if (path === 'owner') return { owner: { name: 'Vishrut' } };
    if (path === 'slowest-query') return { slowest: null, lockHold: null };
    if (path === 'database-bound') return { warning: null };
    return {};
  };

  // 1. Even before any trial has written remote-shards.json, lead status reports the loop's recorded host probes.
  const firstStatus = await masterStatus(repo, master, masterApi, run) as any;
  assert.equal(sshCalls, 0, 'lead status never probes hosts over SSH');
  assert.ok(firstStatus.remoteShards, 'remoteShards is present when loop has recorded host probes');
  const firstMsi = firstStatus.remoteShards.hosts.find((h: any) => h.name === 'gy-compute@vish-msi-compute');
  const firstOmarchy = firstStatus.remoteShards.hosts.find((h: any) => h.name === 'gy-compute@omarchypc-compute');
  assert.ok(firstMsi, 'vish-msi-compute is reported from loop state');
  assert.equal(firstMsi.state, 'ready', 'fresh loop reading is reported ready');
  assert.equal(firstMsi.away, false);
  assert.equal(firstMsi.readAt, freshAt, 'readAt matches the loop probe time');
  assert.ok(firstOmarchy, 'omarchypc-compute is reported from loop state');
  assert.equal(firstOmarchy.readAt, staleAt, 'stale host readAt matches the loop probe time');
  assert.equal(firstOmarchy.stale, true, 'reading older than 10 minutes is marked stale');
  assert.equal(firstOmarchy.state, 'stale', 'stale reading state is stale');

  // 2. With a remote-shards.json run whose snapshot had hosts away, lead status still reports the loop's ready reading and its time.
  await recordRemoteShardRun(repo, {
    at: new Date(nowMs - 30 * 60_000).toISOString(),
    wallMs: 60_000,
    shards: 10,
    remote: 0,
    queuedWhileIdle: 0,
    host: 'vishrog',
    celsius: 60,
    hosts: [
      { name: 'vishrog', away: false, celsius: 60, freeCores: 12 },
      { name: 'gy-compute@vish-msi-compute', away: true, reason: 'old away', celsius: null, freeCores: 0 },
    ],
  });
  const secondStatus = await masterStatus(repo, master, masterApi, run) as any;
  assert.equal(sshCalls, 0, 'lead status still never probes hosts over SSH');
  const secondMsi = secondStatus.remoteShards.hosts.find((h: any) => h.name === 'gy-compute@vish-msi-compute');
  assert.equal(secondMsi.state, 'ready', 'loop recorded ready reading takes precedence over old trial snapshot');
  assert.equal(secondMsi.readAt, freshAt);
  const secondOmarchy = secondStatus.remoteShards.hosts.find((h: any) => h.name === 'gy-compute@omarchypc-compute');
  assert.equal(secondOmarchy.stale, true, 'reading older than 10 minutes stays marked stale');
  assert.equal(secondOmarchy.state, 'stale');

  // 3. When a host refuses the loop's SSH key, the loop logs one line per host (not repeated every cycle).
  const fake = await fakeHosts('status-refuse-log', [
    { name: 'refusebox', owner: true, authorizedKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINotMatchingKeyForRefusalTestOnly0000000000' },
  ]);
  const hFile = hostsFile(configDir);
  const khFile = hostKnownHostsFile(configDir);
  await mkdir(join(configDir, 'machine'), { recursive: true });
  await writeFile(hFile, JSON.stringify([{ target: 'gy-compute@refusebox', addedAt: nowIso }], null, 2));

  const fakeEnv: NodeJS.ProcessEnv = { ...process.env, PATH: `${fake.bin}:${process.env.PATH}`, HOME: emptyHome, FAKE_CHECK_KEY: '1' };
  delete fakeEnv.SSH_AUTH_SOCK;
  const fakeRun: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, env: { ...fakeEnv, ...options?.env } });

  const logs: string[] = [];
  const firstReadings = await readHostReadings([], { file: hFile, knownHosts: khFile, run: fakeRun, local: 'vishrog', log: line => logs.push(line) });
  const refused = firstReadings.find(entry => entry.host === 'gy-compute@refusebox');
  assert.ok(refused?.away, 'refusebox is away when key is refused');
  assert.match(refused.reason ?? '', /refused this session's SSH key \(Permission denied\)/i);
  assert.equal(logs.length, 1, `expected 1 refusal log line on first probe, got ${logs.length}: ${JSON.stringify(logs)}`);
  assert.ok(logs[0]!.includes('gy-compute@refusebox'), `log line names host: ${logs[0]}`);

  // Second probe with the same refusal does not log a duplicate line.
  await readHostReadings(firstReadings, { file: hFile, knownHosts: khFile, run: fakeRun, local: 'vishrog', log: line => logs.push(line) });
  assert.equal(logs.length, 1, `refusal is logged once per host, not repeated: ${JSON.stringify(logs)}`);
});
