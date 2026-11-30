import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimScript, hostShimVerbs } from '../src/host-shim.js';
import { addHost, helperSigningKeyFile, hostKnownHostsFile, hostsFile, ownerMachineDirectory, readHostReadings, readHosts, setHostSessions } from '../src/hosts.js';
import { moveInstall } from '../src/install/move.js';
import { installDirectory } from '../src/install/secrets.js';
import { fakeTransport } from '../src/install/transport.js';
import { installIdFor } from '../src/install/types.js';
import { atomicPrivateText, atomicPrivateWrite } from '../src/master/config.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { slotsDirectoryVariable } from '../src/master/verification-slots.js';
import { readShardHosts } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { withEnv } from './helpers/env.js';
import { fakeHosts, ownerLogin } from './helpers/fake-hosts.js';
import { gitRepo } from './helpers/git-repo.js';
import { dockerCreates, shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-4290: mainworks install move carries the owner machine directory (hosts.json, known_hosts,
// helper-signing-key, mode 0600) to the target, merging into an existing target machine directory.

const proof = 'integration:install-move-keeps-build-machines';
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const token = 'move-hosts-coordinator-'.padEnd(40, 'x');
const image = 'mainworks-trial:gy4290';
const trialFiles = Array.from({ length: 4 }, (_, index) => `tests/plain-${index}.test.ts`);
const probeOnce = { GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' };

let url = '';
useTestStore('install_move_keeps_build_machines', { credentials: [{ id: 'coordinator', role: 'coordinator', token }] }, ctx => { url = ctx.url; });

test(`${proof} — install move carries hosts.json, known_hosts and helper-signing-key (0600) so trials, Builders and helper updates work on target, and merges into an existing target machine directory`, { timeout: 300_000 }, async () => {
  const scratch = await temporaryDirectory('gy4290-move-hosts');
  const sourceHome = join(scratch, 'home');
  const sourceConfigHome = join(sourceHome, '.config', 'graphyard');
  const root = join(scratch, 'checkout');
  const units = join(scratch, 'units');
  const installId = installIdFor('owner/project');
  const sourceInstallDir = installDirectory(installId, sourceConfigHome);

  await gitRepo({ root, files: { 'README.md': 'owner/project\n' }, message: 'initial' });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(sourceInstallDir, 'postgres'), { recursive: true, mode: 0o700 });
  await mkdir(join(sourceConfigHome, 'masters'), { recursive: true, mode: 0o700 });
  await mkdir(units, { recursive: true });

  const credentialFile = join(sourceConfigHome, 'masters', 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1, url, credentialFile, repository: 'owner/project', baseBranch: 'main',
    cliPath: launcher, hostId: 'source-host', masterAgentName: 'master', workers: [],
  }));
  await atomicPrivateWrite(join(root, '.graphyard', 'connection.json'), { url, cliPath: launcher, hostId: 'source-host' });

  // Prepare one build machine on the source install so hosts.json, known_hosts and helper-signing-key exist.
  const prepared = await fakeHosts('gy4290-prepare', [{ name: 'box', owner: true }]);
  const basePath = process.env.PATH ?? '';
  const withSource = <T>(fn: () => Promise<T>) => withEnv({
    HOME: sourceHome,
    MAINWORKS_CONFIG_HOME: sourceConfigHome,
    GRAPHYARD_CONFIG_HOME: undefined,
    MAINWORKS_CLUSTER_HOME: undefined,
    GRAPHYARD_CLUSTER_HOME: undefined,
    PATH: `${prepared.bin}:${basePath}`,
  }, fn);

  const added = await withSource(async () => {
    const res = await addHost(`${ownerLogin}@box`, { terminal: true, publicKey: prepared.publicKey });
    await setHostSessions('gy-compute@box', 2);
    return res;
  });
  assert.equal(added.added, true, 'source install records gy-compute@box');

  const sourceMachineDir = ownerMachineDirectory(sourceConfigHome);
  const sourceHostsPath = hostsFile(sourceConfigHome);
  const sourceKnownPath = hostKnownHostsFile(sourceConfigHome);
  const sourceKeyPath = helperSigningKeyFile(sourceConfigHome);
  // Real OpenSSH writes the host key to known_hosts via UserKnownHostsFile; fakeHosts's stub ssh skips it.
  if (!existsSync(sourceKnownPath)) {
    await writeFile(sourceKnownPath, 'box ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBoxFixtureHostKey\n', { mode: 0o600 });
  }
  assert.ok(existsSync(sourceHostsPath), 'source hosts.json exists');
  assert.ok(existsSync(sourceKnownPath), 'source known_hosts exists');
  assert.ok(existsSync(sourceKeyPath), 'source helper-signing-key exists');
  // Set distinct modes on hosts.json (0644) and known_hosts (0600) to verify modes are preserved.
  await chmod(sourceHostsPath, 0o644);
  await chmod(sourceKnownPath, 0o600);
  assert.equal((await stat(sourceKeyPath)).mode & 0o777, 0o600, 'source signing key is mode 0600');
  const sourceKeyText = await readFile(sourceKeyPath, 'utf8');
  const sourceKnownText = await readFile(sourceKnownPath, 'utf8');

  // 1. Move to a fresh scratch target.
  const freshTarget = join(scratch, 'target-fresh');
  const plan = await moveInstall(root, { to: 'target-host', into: freshTarget, plan: true }, {
    configHome: sourceConfigHome, unitDirectory: units, stop: async () => {}, transport: fakeTransport(),
  });
  assert.ok(plan.files.includes(sourceMachineDir), 'plan lists the owner machine directory');

  const moved = await moveInstall(root, { to: 'target-host', into: freshTarget }, {
    configHome: sourceConfigHome, unitDirectory: units, stop: async () => {}, transport: fakeTransport(),
  });
  assert.equal(moved.applied, true);

  const movedHome = join(freshTarget, sourceHome);
  const movedConfigHome = join(freshTarget, sourceConfigHome);
  const movedMachineDir = ownerMachineDirectory(movedConfigHome);
  const movedHostsPath = hostsFile(movedConfigHome);
  const movedKnownPath = hostKnownHostsFile(movedConfigHome);
  const movedKeyPath = helperSigningKeyFile(movedConfigHome);

  assert.ok(existsSync(movedHostsPath), 'moved hosts.json exists on target');
  assert.ok(existsSync(movedKnownPath), 'moved known_hosts exists on target');
  assert.ok(existsSync(movedKeyPath), 'moved helper-signing-key exists on target');
  assert.equal((await stat(movedKeyPath)).mode & 0o777, 0o600, 'moved helper-signing-key has mode 0600');
  assert.equal((await stat(movedHostsPath)).mode & 0o777, 0o644, 'moved hosts.json keeps mode 0644');
  assert.equal((await stat(movedKnownPath)).mode & 0o777, 0o600, 'moved known_hosts keeps mode 0600');
  assert.equal(await readFile(movedKeyPath, 'utf8'), sourceKeyText, 'moved signing key matches source');
  assert.equal(await readFile(movedKnownPath, 'utf8'), sourceKnownText, 'moved known_hosts matches source');

  const withMoved = <T>(fn: () => Promise<T>, extraEnv: Record<string, string | undefined> = {}) => withEnv({
    HOME: movedHome,
    MAINWORKS_CONFIG_HOME: movedConfigHome,
    GRAPHYARD_CONFIG_HOME: undefined,
    MAINWORKS_CLUSTER_HOME: undefined,
    GRAPHYARD_CLUSTER_HOME: undefined,
    PATH: `${prepared.bin}:${basePath}`,
    ...extraEnv,
  }, fn);

  // Moved install lists the same build machine without host add.
  const movedHosts = await withMoved(() => readHosts());
  assert.deepEqual(movedHosts.map(h => h.target), ['gy-compute@box'], 'moved install lists gy-compute@box');
  assert.equal(movedHosts[0]!.sessions, 2, 'moved install keeps host session capacity');

  // Moved install places a Builder session on the host without host add.
  const idleRun: ChildRun = async (command, args, options) => String(await defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, ...probeOnce } }))
    .replace(/^cores \d+$/m, 'cores 8').replace(/^load \S+$/m, 'load 0.00').replace(/^temp.*$/gm, '');
  const placedBuilder = await withMoved(() => remoteSessionHost('codex', () => [], idleRun));
  assert.equal(placedBuilder, 'gy-compute@box', 'moved install places a Builder on the host without host add');

  // Moved install runs a merge trial on the host without host add.
  const shards = await shardHosts('gy4290-shards', ['box'], { [image]: `sha256:${'4290'.repeat(16)}` });
  const repo = await shardRepository('gy4290-repo', trialFiles, Object.fromEntries(trialFiles.map(name => [name, 'test("ok", () => {})\n'])));
  const shardRun: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return trialFiles.join('\n');
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, ...probeOnce, PATH: `${shards.bin}:${basePath}` }, ...(command === 'node' ? { wrapper: undefined } : {}) });
  };
  const trialResult = await withMoved(async () => {
    const targets = (await readHosts()).map(h => h.target);
    return runTrial({
      root: repo.root,
      base: await temporaryDirectory('gy4290-trial-base'),
      mergeSha: repo.sha,
      changedFiles: trialFiles,
      timeoutMs: 240_000,
      cores: 2,
      run: shardRun,
      retries: 0,
      remote: {
        hosts: targets,
        read: async named => (await readShardHosts(named, shardRun, 2)).map(r => ({ ...r, cores: r.away ? 0 : 2, busy: 0, steal: 0, celsius: null })),
      },
    });
  }, { GRAPHYARD_TRIAL_IMAGE: image, [slotsDirectoryVariable]: join(shards.root, 'slots') });
  assert.equal(trialResult.build, 'pass', trialResult.logTail);
  assert.ok((await dockerCreates(shards.state('box'))).length > 0, 'moved install ran trial shards on the host without host add');

  // Helper update signed by the moved install's signing key is accepted by the prepared host.
  const olderVerbs = hostShimVerbs.filter(v => v !== 'receive-image:4').join(' ');
  const olderDigest = 'b'.repeat(64);
  await prepared.prepare('box', {
    shim: { script: hostShimScript.replace(hostShimDigest, olderDigest).replace(hostShimVerbs.join(' '), olderVerbs), digest: olderDigest },
  });
  const hostRun: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, ...probeOnce, PATH: `${prepared.bin}:${basePath}` } });
  const beforeUpdate = await withMoved(() => readHostReadings([], { run: hostRun, local: 'here', update: false }));
  assert.equal(beforeUpdate.find(r => r.host === 'gy-compute@box')?.older, true, 'host starts on the older helper');
  const afterUpdate = await withMoved(() => readHostReadings([], { run: hostRun, local: 'here', update: true }));
  const updatedReading = afterUpdate.find(r => r.host === 'gy-compute@box')!;
  assert.equal(updatedReading.away, false, updatedReading.reason);
  assert.equal(updatedReading.older, undefined, 'helper update signed by the moved install is accepted');
  assert.equal(updatedReading.updateError, undefined, 'no update error from moved signing key');
  assert.ok(movedMachineDir.startsWith(freshTarget), 'moved machine directory lives under target');

  // 2. Move to a target that ALREADY has a machine directory (under ~/.config/mainworks): keeps its entries and gains the moved ones.
  const existingTarget = join(scratch, 'target-existing');
  const existingMainworks = join(existingTarget, sourceHome, '.config', 'mainworks');
  const existingMachineDir = join(existingMainworks, 'machine');
  await mkdir(existingMachineDir, { recursive: true, mode: 0o700 });
  const existingHostEntry = { target: 'gy-compute@existing-box', addedAt: '2026-11-28T00:00:00.000Z', sessions: 1 };
  const existingKnownLine = 'existing-box ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExistingFixtureKey';
  await writeFile(join(existingMachineDir, 'hosts.json'), `${JSON.stringify([existingHostEntry], null, 2)}\n`, { mode: 0o644 });
  await writeFile(join(existingMachineDir, 'known_hosts'), `${existingKnownLine}\n`, { mode: 0o600 });
  await writeFile(join(existingMachineDir, 'existing-note.txt'), 'keep me\n', { mode: 0o644 });

  const movedIntoExisting = await moveInstall(root, { to: 'target-host', into: existingTarget }, {
    configHome: sourceConfigHome, unitDirectory: units, stop: async () => {}, transport: fakeTransport(),
  });
  assert.equal(movedIntoExisting.applied, true);

  const mergedHosts = await readHosts(join(existingMachineDir, 'hosts.json'));
  assert.deepEqual(
    mergedHosts.map(h => h.target).sort(),
    ['gy-compute@box', 'gy-compute@existing-box'],
    'target machine directory keeps its existing host and gains the moved host',
  );
  const mergedKnown = await readFile(join(existingMachineDir, 'known_hosts'), 'utf8');
  assert.ok(mergedKnown.includes(existingKnownLine), 'target known_hosts keeps its existing host key');
  assert.ok(mergedKnown.includes(sourceKnownText.trim()), 'target known_hosts gains the moved host key');
  assert.equal(await readFile(join(existingMachineDir, 'existing-note.txt'), 'utf8'), 'keep me\n', 'existing files in target machine directory are untouched');
  assert.equal(await readFile(join(existingMachineDir, 'helper-signing-key'), 'utf8'), sourceKeyText, 'signing key is copied into existing target machine directory');
  assert.equal((await stat(join(existingMachineDir, 'helper-signing-key'))).mode & 0o777, 0o600, 'signing key keeps mode 0600 in existing target machine directory');

  // 3. SSH (non---into) move path: merges existing target hosts.json and known_hosts and sends helper-signing-key with --chmod=F600.
  const sshTargetRoot = join(scratch, 'target-ssh');
  const sshTargetMainworks = join(sshTargetRoot, sourceHome, '.config', 'mainworks');
  const sshTargetMachine = join(sshTargetMainworks, 'machine');
  await mkdir(sshTargetMachine, { recursive: true, mode: 0o700 });
  await writeFile(join(sshTargetMachine, 'hosts.json'), `${JSON.stringify([existingHostEntry], null, 2)}\n`, { mode: 0o644 });
  await writeFile(join(sshTargetMachine, 'known_hosts'), `${existingKnownLine}\n`, { mode: 0o600 });
  const rsyncCalls: string[][] = [];
  const sshTransport = fakeTransport({
    responses: [
      { match: `test -d ${join(sourceHome, '.config', 'mainworks')}`, result: { code: 0, stdout: '', stderr: '' } },
      { match: 'node -v', result: { code: 0, stdout: 'v24.0.0\n', stderr: '' } },
      { match: 'loginctl show-user', result: { code: 0, stdout: 'Linger=yes\n', stderr: '' } },
      { match: 'sh -c test -f', result: { code: 1, stdout: '', stderr: '' } },
      {
        match: 'cat ',
        result: (line) => {
          const remotePath = line.slice('cat '.length);
          const localPath = join(sshTargetRoot, remotePath);
          return existsSync(localPath)
            ? { code: 0, stdout: readFileSync(localPath, 'utf8'), stderr: '' }
            : { code: 1, stdout: '', stderr: 'No such file' };
        },
      },
    ],
  });
  const movedSsh = await moveInstall(root, { to: 'target-host' }, {
    configHome: sourceConfigHome,
    unitDirectory: units,
    stop: async () => {},
    transport: sshTransport,
    run: async (program, args) => {
      if (program === 'rsync') {
        rsyncCalls.push(args);
        const src = args.at(-2)!;
        const dst = args.at(-1)!.replace(/^target-host:/, '');
        if (!src.endsWith('/')) {
          const destPath = join(sshTargetRoot, dst);
          await mkdir(join(destPath, '..'), { recursive: true });
          await writeFile(destPath, await readFile(src));
        }
      }
    },
  });
  assert.equal(movedSsh.applied, true);
  assert.ok(
    rsyncCalls.some(args => args.includes('--chmod=F600') && args.at(-2) === sourceKeyPath && args.at(-1) === `target-host:${join(sourceHome, '.config', 'mainworks', 'machine', 'helper-signing-key')}`),
    'SSH move copies helper-signing-key with --chmod=F600',
  );
  const sshMergedHosts = await readHosts(join(sshTargetMachine, 'hosts.json'));
  assert.deepEqual(sshMergedHosts.map(h => h.target).sort(), ['gy-compute@box', 'gy-compute@existing-box'], 'SSH move merges hosts.json on target');
  const sshMergedKnown = await readFile(join(sshTargetMachine, 'known_hosts'), 'utf8');
  assert.ok(sshMergedKnown.includes(existingKnownLine) && sshMergedKnown.includes(sourceKnownText.trim()), 'SSH move merges known_hosts on target');

  // 4. Target already has a DIFFERENT helper-signing-key: plan refuses and move rejects without overwriting it (--into and SSH).
  const conflictTarget = join(scratch, 'target-key-conflict');
  const conflictMachineDir = join(conflictTarget, sourceHome, '.config', 'mainworks', 'machine');
  await mkdir(conflictMachineDir, { recursive: true, mode: 0o700 });
  const targetOwnKey = 'different-target-signing-key-fixture\n';
  await writeFile(join(conflictMachineDir, 'helper-signing-key'), targetOwnKey, { mode: 0o600 });
  await writeFile(join(conflictMachineDir, 'hosts.json'), `${JSON.stringify([existingHostEntry], null, 2)}\n`, { mode: 0o644 });

  let stoppedOnConflict = false;
  const conflictPlan = await moveInstall(root, { to: 'target-host', into: conflictTarget, plan: true }, {
    configHome: sourceConfigHome, unitDirectory: units, stop: async () => { stoppedOnConflict = true; }, transport: fakeTransport(),
  });
  assert.equal(conflictPlan.applied, false);
  assert.ok(conflictPlan.refusals.some(r => r.includes('helper-signing-key')), `expected helper-signing-key refusal in plan, got: ${JSON.stringify(conflictPlan.refusals)}`);

  await assert.rejects(
    moveInstall(root, { to: 'target-host', into: conflictTarget }, {
      configHome: sourceConfigHome, unitDirectory: units, stop: async () => { stoppedOnConflict = true; }, transport: fakeTransport(),
    }),
    /helper-signing-key/,
  );
  assert.equal(stoppedOnConflict, false, 'move refused before stopping anything');
  assert.equal(await readFile(join(conflictMachineDir, 'helper-signing-key'), 'utf8'), targetOwnKey, 'target helper-signing-key is not overwritten');
  assert.deepEqual((await readHosts(join(conflictMachineDir, 'hosts.json'))).map(h => h.target), ['gy-compute@existing-box'], 'target hosts.json is untouched after refusal');

  // Same refusal on the SSH move path when the remote target already holds a different helper-signing-key.
  const sshConflictRoot = join(scratch, 'target-ssh-key-conflict');
  const sshConflictMachine = join(sshConflictRoot, sourceHome, '.config', 'mainworks', 'machine');
  await mkdir(sshConflictMachine, { recursive: true, mode: 0o700 });
  await writeFile(join(sshConflictMachine, 'helper-signing-key'), targetOwnKey, { mode: 0o600 });
  let sshRanRsync = false;
  const sshConflictTransport = fakeTransport({
    responses: [
      { match: `test -d ${join(sourceHome, '.config', 'mainworks')}`, result: { code: 0, stdout: '', stderr: '' } },
      { match: 'node -v', result: { code: 0, stdout: 'v24.0.0\n', stderr: '' } },
      { match: 'loginctl show-user', result: { code: 0, stdout: 'Linger=yes\n', stderr: '' } },
      { match: 'sh -c test -f', result: { code: 1, stdout: '', stderr: '' } },
      {
        match: 'cat ',
        result: (line) => {
          const remotePath = line.slice('cat '.length);
          const localPath = join(sshConflictRoot, remotePath);
          return existsSync(localPath)
            ? { code: 0, stdout: readFileSync(localPath, 'utf8'), stderr: '' }
            : { code: 1, stdout: '', stderr: 'No such file' };
        },
      },
    ],
  });
  await assert.rejects(
    moveInstall(root, { to: 'target-host' }, {
      configHome: sourceConfigHome,
      unitDirectory: units,
      stop: async () => { stoppedOnConflict = true; },
      transport: sshConflictTransport,
      run: async () => { sshRanRsync = true; },
    }),
    /helper-signing-key/,
  );
  assert.equal(stoppedOnConflict, false, 'SSH move refused before stopping anything');
  assert.equal(sshRanRsync, false, 'SSH move refused before running rsync');
  assert.equal(await readFile(join(sshConflictMachine, 'helper-signing-key'), 'utf8'), targetOwnKey, 'SSH target helper-signing-key is untouched');

  // 5. Target already has the SAME helper-signing-key (e.g. second install moved from the same laptop): succeeds and keeps it.
  const sameKeyTarget = join(scratch, 'target-same-key');
  const sameKeyMachineDir = join(sameKeyTarget, sourceHome, '.config', 'mainworks', 'machine');
  await mkdir(sameKeyMachineDir, { recursive: true, mode: 0o700 });
  await writeFile(join(sameKeyMachineDir, 'helper-signing-key'), sourceKeyText, { mode: 0o600 });
  await writeFile(join(sameKeyMachineDir, 'hosts.json'), `${JSON.stringify([existingHostEntry], null, 2)}\n`, { mode: 0o644 });

  const movedSameKey = await moveInstall(root, { to: 'target-host', into: sameKeyTarget }, {
    configHome: sourceConfigHome, unitDirectory: units, stop: async () => {}, transport: fakeTransport(),
  });
  assert.equal(movedSameKey.applied, true);
  assert.equal(await readFile(join(sameKeyMachineDir, 'helper-signing-key'), 'utf8'), sourceKeyText, 'matching helper-signing-key is kept');
  assert.equal((await stat(join(sameKeyMachineDir, 'helper-signing-key'))).mode & 0o777, 0o600, 'matching helper-signing-key keeps mode 0600');
  assert.deepEqual(
    (await readHosts(join(sameKeyMachineDir, 'hosts.json'))).map(h => h.target).sort(),
    ['gy-compute@box', 'gy-compute@existing-box'],
    'same-key move still merges hosts.json',
  );
});
