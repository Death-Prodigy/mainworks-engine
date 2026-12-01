import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { gitleaksSha256, gitleaksVersion, runSecretScan, secretScanCacheDirectory } from '../src/merge-writer/secret-scan.js';
import {
  acquireVerificationSlot,
  gateSlot,
  heavyJobLimit,
  heldSlots,
  hostShardRoom,
  readyTrialHosts,
  remoteTrialSlots,
  slotHolders,
  slotsDirectoryVariable,
  takeHostSlot,
  testMergeLabel,
  totalTrialBudget,
  trialPlacementLines,
  tryTakeHostTrialSlot,
  withTrialHeavyJob,
  writeMachines,
  type Machine,
} from '../src/master/verification-slots.js';
import { heavyTrial } from '../src/daemon/cycle-merge-writer.js';
import { hostableTrialCase, readShardHosts, warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { countByRunner, type RunnerCount } from '../src/proof-runner.js';
import { testResultKeys, testResultKeysFromGit } from '../src/merge-writer/trial-caches.js';
import { until } from './helpers/until.js';
import { trialContainerWords } from '../src/merge-writer/trial-container.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { patchEnv } from './helpers/env.js';

// GY-4176: Merge trials run whole on the build machines, so trials at once follow all machines,
// not the Lead machine's slots. Checkout, install, build, scan and test shards run on one ready
// build machine with a free heavy-job slot (holding that machine's slot, not the Lead machine's);
// the Lead machine runs a trial only when no build machine has room.

const image = 'mainworks-trial:whole-trial-remote';
const imageDigest = `sha256:${'4176'.repeat(16)}`;
const defaultLockText = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
const cacheLockText = JSON.stringify({ name: 'whole-trial-cache', lockfileVersion: 3, packages: {} });
const preseededWarmImages = (lockText = defaultLockText): Record<string, string> => {
  const tag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
  return { [image]: imageDigest, [tag]: `sha256:${'5176'.repeat(16)}` };
};
let hosts: ShardHostsFixture;
let slots: string;
let eventsFile: string;
let gateFile: string;
let sharedRead: ReturnType<typeof makeCachedRead>;
let restoreEnv: (() => void) | undefined;

const fakeGitleaksScript = (where: string, logFile = eventsFile) => `#!/bin/sh
printf '{"step":"scan","where":%s}\\n' ${JSON.stringify(JSON.stringify(where))} >> ${JSON.stringify(logFile)}
exit 0
`;

const fakeNpmScript = () => `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "build" ]; then
  exec sh scripts/build.mjs
fi
exit 0
`;

const fakeNpxScript = (where: string, logFile = eventsFile) => `#!/bin/sh
printf '{"step":"proof-runner","where":%s}\\n' ${JSON.stringify(JSON.stringify(where))} >> ${JSON.stringify(logFile)}
for arg in "$@"; do
  case "$arg" in
    --outputFile=*)
      printf '<testsuite name="vitest"><testcase name="unit:remote-proof passes on host"/></testsuite>\\n' > "\${arg#--outputFile=}"
      ;;
  esac
done
exit 0
`;

async function seedHostBins(fixture: ShardHostsFixture, names: readonly string[], logFile: string, images: Record<string, string> = preseededWarmImages()) {
  const imagesTsv = Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join('');
  const imageIds = [...new Set(Object.values(images))].map(v => `${v}\n`).join('');
  for (const name of names) {
    const dockerDir = join(fixture.root, 'hosts', name, 'docker');
    await mkdir(dockerDir, { recursive: true });
    await writeFile(join(dockerDir, 'state.json'), JSON.stringify({ images, containers: {} }));
    await writeFile(join(dockerDir, 'images.tsv'), imagesTsv);
    await writeFile(join(dockerDir, 'image_ids.txt'), imageIds);
    for (const [file, body] of [
      ['gitleaks', fakeGitleaksScript(name, logFile)],
      ['npm', fakeNpmScript()],
      ['npx', fakeNpxScript(name, logFile)],
    ] as const) {
      const bin = join(fixture.root, 'hosts', name, 'bin', file);
      await writeFile(bin, body, { mode: 0o755 });
      await chmod(bin, 0o755);
    }
  }
}

async function seedLocalGitleaks(base: string) {
  const dir = secretScanCacheDirectory(base);
  await mkdir(dir, { recursive: true });
  const bin = join(dir, 'gitleaks');
  await writeFile(bin, fakeGitleaksScript('here'), { mode: 0o700 });
  await chmod(bin, 0o700);
}

before(async () => {
  hosts = await shardHosts('whole-trial-remote', ['host-a', 'host-b'], preseededWarmImages());
  slots = join(hosts.root, 'heavy-jobs');
  eventsFile = join(hosts.root, 'events.jsonl');
  gateFile = join(hosts.root, 'release-trials');
  mkdirSync(slots, { recursive: true });
  await seedHostBins(hosts, ['host-a', 'host-b'], eventsFile);
  sharedRead = makeCachedRead(makeRun([], hosts));
  restoreEnv = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_TRIAL_IMAGE: image, GRAPHYARD_VERIFICATION_POLL_MS: '15' });
});

after(() => restoreEnv?.());

const whereShell = `case "$PWD" in */hosts/*/home/*) where="\${PWD#*/hosts/}"; where="\${where%%/home/*}" ;; *) where="here" ;; esac`;

const buildScript = (key: string, logFile = eventsFile) => `#!/bin/sh
${whereShell}
printf '{"key":%s,"step":"build","where":"%s"}\\n' ${JSON.stringify(JSON.stringify(key))} "$where" >> ${JSON.stringify(logFile)}
printf 'built-on-%s\\n' "$where" > built.marker
`;

const testScript = (key: string, logFile = eventsFile, gate: string | null = gateFile) => `#!/bin/sh
files_from=; durations=
while [ $# -gt 0 ]; do
  case "$1" in
    --files-from) files_from="$2"; shift 2 ;;
    --durations) durations="$2"; shift 2 ;;
    *) shift ;;
  esac
done
${whereShell}
built="missing"
[ -f built.marker ] && IFS= read -r built < built.marker
${gate ? `if [ -e ${JSON.stringify(`${gate}.wait`)} ]; then
  printf '{"key":%s,"step":"in-flight","where":"%s","built":"%s"}\\n' ${JSON.stringify(JSON.stringify(key))} "$where" "$built" >> ${JSON.stringify(logFile)}
  while [ ! -e ${JSON.stringify(gate)} ]; do sleep 0.015; done
fi` : ''}
while IFS= read -r file; do
  [ -n "$file" ] || continue
  printf '{"key":%s,"step":"test","file":"%s","where":"%s","built":"%s"}\\n' ${JSON.stringify(JSON.stringify(key))} "$file" "$where" "$built" >> ${JSON.stringify(logFile)}
  printf '{"file":"%s","passed":true,"durationMs":1}\\n' "$file" >> "$durations"
  printf 'ok %s on %s\\n' "$file" "$where"
done < "$files_from"
`;

const makeCachedRead = (run: ChildRun, knownHosts: readonly string[] = ['gy-compute@host-a', 'gy-compute@host-b']) => {
  type Reading = Awaited<ReturnType<typeof readShardHosts>>[number];
  const normalize = (reading: Reading): Reading => ({
    ...reading,
    cores: 6,
    busy: 0,
    steal: 0,
    celsius: 50,
    away: false,
  });
  let baseProbe: Promise<Reading[]> | null = null;
  return async (named: readonly string[]) => {
    if (!baseProbe) baseProbe = readShardHosts([...new Set([...knownHosts, ...named])], run, 6);
    const probed = await baseProbe;
    const byName = new Map(probed.slice(1).map(reading => [reading.name, reading]));
    const missing = named.filter(name => !byName.has(name));
    if (missing.length) {
      const extra = await readShardHosts(missing, run, 6);
      for (const reading of extra.slice(1)) byName.set(reading.name, reading);
    }
    return [normalize(probed[0]!), ...named.map(name => normalize(byName.get(name)!))];
  };
};

const makeRun = (selectedFiles: string[], fixture: ShardHostsFixture = hosts): ChildRun => async (command, args, options) => {
  const env = { ...process.env, ...options?.env, PATH: `${fixture.bin}:${process.env.PATH}`, ...(command === 'sh' ? { GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' } : {}) };
  if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
    return defaultChildRun('sh', ['scripts/build.mjs'], { ...options, env, wrapper: undefined });
  }
  if (command === 'npm') return '';
  if ((command === 'node' || command === 'sh') && args[0] === 'scripts/select.mjs') return selectedFiles.join('\n');
  if ((command === 'node' || command === 'sh') && args[0] === 'scripts/tests.mjs') {
    return defaultChildRun('sh', args, { ...options, env, wrapper: undefined });
  }
  return defaultChildRun(command, args, { ...options, env });
};

const shellConfigJson = JSON.stringify({
  delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'sh scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'sh scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] } },
});

const machinesTwoHosts = (away = false): Machine[] => [
  { name: 'lead-box', local: true, away: false, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-a', away, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-b', away, cores: 6, busy: 0, celsius: 50 },
];

async function makeTrialRepo(label: string, key: string) {
  return shardRepository(label, [], {
    'package.json': JSON.stringify({
      name: label,
      type: 'module',
      scripts: { build: 'sh scripts/build.mjs', test: 'sh scripts/tests.mjs' },
    }),
    'graphyard.json': shellConfigJson,
    'scripts/select.mjs': 'printf "tests/a.test.ts\\ntests/b.test.ts\\n"\n',
    'scripts/build.mjs': buildScript(key),
    'scripts/tests.mjs': testScript(key),
    'tests/a.test.ts': `test("${key} a", () => equal(1 + 1, 2));\n`,
    'tests/b.test.ts': `test("${key} b", () => equal(2 + 2, 4));\n`,
  });
}

describe('merge-trials-run-whole-on-build-machines', { concurrency: true }, () => {
describe('slot-bound whole-trial scenarios', () => {
test('integration:merge-trials-run-whole-on-build-machines — two host fixtures and a Lead machine with one slot run three trials at once (two on hosts, one local), status shows where each runs in one line, and no free host runs locally', { timeout: 600_000 }, async () => {
  writeMachines(slots, machinesTwoHosts(false));
  assert.equal(totalTrialBudget(slots), 3, 'budget is 1 Lead slot + 1 host-a slot + 1 host-b slot = 3');

  const [repo1, repo2, repo3, localRepo, base1, base2, base3, localBase] = await Promise.all([
    makeTrialRepo('whole-trial-1', 'GY-1'),
    makeTrialRepo('whole-trial-2', 'GY-2'),
    makeTrialRepo('whole-trial-3', 'GY-3'),
    makeTrialRepo('whole-trial-local', 'GY-4'),
    temporaryDirectory('whole-base-1'),
    temporaryDirectory('whole-base-2'),
    temporaryDirectory('whole-base-3'),
    temporaryDirectory('whole-base-local'),
  ]);
  await Promise.all([seedLocalGitleaks(base1), seedLocalGitleaks(base2), seedLocalGitleaks(base3), seedLocalGitleaks(localBase)]);

  const files = ['tests/a.test.ts', 'tests/b.test.ts'];
  const run = makeRun(files);
  const read = sharedRead;

  // A trial that runs whole on a build machine with no Lead checkout counts uncounted proofs
  // against the merge commit's tree on the build machine that ran it. Runs in parallel with
  // the slot-bound scenarios above using its own isolated host fixture and slot directory.
  const vitestCheck = (async () => {
    const vitestHosts = await shardHosts('whole-trial-vitest-hosts', ['host-a', 'host-b'], preseededWarmImages());
    const vitestEvents = join(vitestHosts.root, 'events.jsonl');
    const vitestSlots = join(vitestHosts.root, 'heavy-jobs');
    mkdirSync(vitestSlots, { recursive: true });
    writeMachines(vitestSlots, machinesTwoHosts(false));
    await seedHostBins(vitestHosts, ['host-a', 'host-b'], vitestEvents);
    const vitestRepo = await shardRepository('whole-trial-vitest', [], {
      'package.json': JSON.stringify({
        name: 'whole-trial-vitest',
        type: 'module',
        devDependencies: { vitest: '^3.0.0' },
        scripts: { build: 'sh scripts/build.mjs', test: 'sh scripts/tests.mjs' },
      }),
      'graphyard.json': shellConfigJson,
      'scripts/select.mjs': 'printf "tests/proof.test.ts\\n"\n',
      'scripts/build.mjs': buildScript('GY-PROOF', vitestEvents),
      'scripts/tests.mjs': testScript('GY-PROOF', vitestEvents, null),
      'tests/proof.test.ts': 'test("unit:remote-proof passes on host", () => equal(1, 1));\n',
    });
    const vitestBase = await temporaryDirectory('whole-base-vitest');
    const vitestRun = makeRun(['tests/proof.test.ts'], vitestHosts);
    const vitestRead = sharedRead;
    let countedProofs: Record<string, RunnerCount> = {};
    const taken = await tryTakeHostTrialSlot(vitestSlots, testMergeLabel('GY-PROOF'));
    assert.ok(taken?.host, 'vitest trial is placed on a build host');
    let verdict;
    try {
      verdict = await runTrial({
        root: vitestRepo.root,
        base: vitestBase,
        mergeSha: vitestRepo.sha,
        changedFiles: ['src/index.ts'],
        timeoutMs: 240_000,
        key: 'GY-PROOF',
        run: vitestRun,
        cores: 6,
        trialHost: taken.host,
        countProofs: async checkout => { countedProofs = await countByRunner({ ...checkout, proofs: ['unit:remote-proof'] }); },
        remote: { hosts: ['gy-compute@host-a', 'gy-compute@host-b'], read: vitestRead },
      });
    } finally {
      taken.release();
    }
    assert.equal(verdict.build, 'pass', verdict.logTail);
    assert.deepEqual(countedProofs['unit:remote-proof'], { executed: 1, failed: 0, skipped: 0, files: ['tests/proof.test.ts'] });
    const proofEvents = (await readFile(vitestEvents, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { step: string; where: string });
    const vitestHost = taken.host.replace(/^.*@/, '');
    assert.ok(proofEvents.some(ev => ev.step === 'proof-runner' && ev.where === vitestHost), `proof runner ran on ${vitestHost}: ${JSON.stringify(proofEvents)}`);
  })();
  vitestCheck.catch(() => {});

  await rm(eventsFile, { force: true });
  await writeFile(`${gateFile}.wait`, '');
  await rm(gateFile, { force: true });

  const launchOne = (key: string, repo: { root: string; sha: string }, base: string) =>
    withTrialHeavyJob(testMergeLabel(key), async trialHost => {
      const verdict = await runTrial({
        root: repo.root,
        base,
        mergeSha: repo.sha,
        changedFiles: ['src/index.ts'],
        timeoutMs: 240_000,
        key,
        run,
        cores: 6,
        secretScan: runSecretScan,
        countProofs: async checkout => { await countByRunner({ ...checkout, proofs: [`unit:${key.toLowerCase()}`] }); },
        ...(trialHost ? { trialHost } : {}),
        remote: { hosts: ['gy-compute@host-a', 'gy-compute@host-b'], read },
      });
      return { key, trialHost: trialHost ?? null, verdict };
    });

  // Start all three trials concurrently: two take host-a and host-b, the third takes the Lead machine's 1 slot.
  const allThree = Promise.all([
    launchOne('GY-1', repo1, base1),
    launchOne('GY-2', repo2, base2),
    launchOne('GY-3', repo3, base3),
  ]);

  let statusLines: string[] = [];
  try {
    // Wait until all three trials are simultaneously in-flight inside their test step.
    await until(async () => {
      const lines = existsSync(eventsFile)
        ? (await readFile(eventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key: string; step: string; where: string; built?: string })
        : [];
      return new Set(lines.filter(entry => entry.step === 'in-flight').map(entry => entry.key)).size === 3;
    }, 'all three trials are simultaneously in flight', 120_000, 25);

    const holders = slotHolders(slots);
    assert.equal(holders.length, 3, `all three trials hold slots simultaneously: ${JSON.stringify(holders)}`);
    const hostHolders = holders.filter(holder => holder.host && holder.host !== 'this machine');
    const localHolders = holders.filter(holder => !holder.host || holder.host === 'this machine');
    assert.equal(hostHolders.length, 2, `two trials hold host slots: ${JSON.stringify(holders)}`);
    assert.equal(localHolders.length, 1, `one trial holds the Lead machine slot: ${JSON.stringify(holders)}`);

    // Status shows where each trial runs in one line.
    statusLines = trialPlacementLines(slots);
    assert.equal(statusLines.length, 3, `status lists all three trials: ${JSON.stringify(statusLines)}`);
    assert.equal(statusLines.filter(line => / on host-[ab]$/.test(line)).length, 2, `two lines name build hosts: ${JSON.stringify(statusLines)}`);
    assert.equal(statusLines.filter(line => / on this machine$/.test(line)).length, 1, `one line names this machine: ${JSON.stringify(statusLines)}`);

    const master = masterConfigSchema.parse({
      version: 1,
      url: 'https://graphyard.example',
      cliPath: process.execPath,
      repository: 'acme/app',
      baseBranch: 'main',
      hostId: 'lead-box',
      masterAgentName: 'graphyard-master-app',
      workers: [],
      credentialFile: join(hosts.root, 'cred.json'),
      run: { intervalSeconds: 20, worktreeRoot: base1 },
    });
    const status = await masterStatusReport(repo1.root, master, async () => ({ work: [], now: new Date().toISOString() }), async () => '');
    assert.deepEqual(status.heavyJobs.trials.sort(), [...statusLines].sort(), 'master status includes the one-line trial locations');
  } finally {
    await writeFile(gateFile, '');
    await rm(`${gateFile}.wait`, { force: true });
    await allThree.catch(() => {});
  }

  const results = await allThree;
  assert.equal(results.length, 3);
  for (const entry of results) {
    assert.equal(entry.verdict.build, 'pass', `${entry.key} build passed: ${entry.verdict.logTail}`);
    assert.equal(entry.verdict.tests.failed.length, 0, `${entry.key} tests passed: ${entry.verdict.logTail}`);
    assert.equal(entry.verdict.tests.passed, 2, `${entry.key} ran both test files`);
  }
  const placedOnHosts = results.filter(entry => entry.trialHost !== null);
  const placedLocally = results.filter(entry => entry.trialHost === null);
  assert.equal(placedOnHosts.length, 2, 'two of the three trials were placed on build hosts');
  assert.equal(placedLocally.length, 1, 'one of the three trials fell back to the Lead machine');
  assert.deepEqual(new Set(placedOnHosts.map(entry => entry.trialHost)), new Set(['gy-compute@host-a', 'gy-compute@host-b']));

  const events = (await readFile(eventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key?: string; step: string; where: string; built?: string });
  for (const entry of placedOnHosts) {
    const shortHost = entry.trialHost!.replace(/^.*@/, '');
    const builds = events.filter(ev => ev.key === entry.key && ev.step === 'build');
    assert.equal(builds.length, 1, `${entry.key} ran build once`);
    assert.equal(builds[0]!.where, shortHost, `${entry.key} build ran on ${shortHost}, not on Lead`);
    const tests = events.filter(ev => ev.key === entry.key && ev.step === 'test');
    assert.equal(tests.length, 2, `${entry.key} ran both tests`);
    assert.ok(tests.every(ev => ev.where === shortHost && ev.built === `built-on-${shortHost}`), `${entry.key} tests ran on ${shortHost} against the build produced there`);
  }
  const scans = events.filter(ev => ev.step === 'scan');
  assert.equal(scans.filter(ev => ev.where === 'host-a').length, 1, `host-a ran its trial's secret scan: ${JSON.stringify(scans)}`);
  assert.equal(scans.filter(ev => ev.where === 'host-b').length, 1, `host-b ran its trial's secret scan: ${JSON.stringify(scans)}`);
  assert.equal(scans.filter(ev => ev.where === 'here').length, 1, `only the Lead trial ran its secret scan locally: ${JSON.stringify(scans)}`);
  const trialStage = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8').split(/^FROM /m).find(stage => / AS trial\n/.test(stage)) ?? '';
  assert.ok(trialStage.includes(`gitleaks_${gitleaksVersion}_linux_x64.tar.gz`) && trialStage.includes(gitleaksSha256), 'Dockerfile trial stage installs the pinned gitleaks binary');
  assert.deepEqual(slotHolders(slots), [], 'all slots are released after trials finish');

  // Case with no free host runs locally: mark both hosts away, then run a trial.
  await rm(eventsFile, { force: true });
  writeMachines(slots, machinesTwoHosts(true));
  assert.equal(remoteTrialSlots(slots), 0, 'with both hosts away, no remote trial slots remain');
  assert.equal(totalTrialBudget(slots), heavyJobLimit(slots), 'with both hosts away, budget equals Lead slots only');

  const localResult = await withTrialHeavyJob(testMergeLabel('GY-4'), async trialHost => {
    assert.equal(trialHost, undefined, 'with no free host, acquires Lead slot');
    return runTrial({
      root: localRepo.root,
      base: localBase,
      mergeSha: localRepo.sha,
      changedFiles: ['src/index.ts'],
      timeoutMs: 240_000,
      key: 'GY-4',
      run,
      cores: 6,
      secretScan: runSecretScan,
      remote: { hosts: [] },
    });
  });
  assert.equal(localResult.build, 'pass', localResult.logTail);
  assert.equal(localResult.tests.passed, 2);
  const localEvents = (await readFile(eventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key?: string; step: string; where: string });
  assert.ok(localEvents.some(ev => ev.key === 'GY-4' && ev.step === 'build' && ev.where === 'here'), 'with no free host, build runs locally');
  assert.ok(localEvents.some(ev => ev.step === 'scan' && ev.where === 'here'), 'with no free host, scan runs locally');
  assert.ok(localEvents.some(ev => ev.key === 'GY-4' && ev.step === 'test' && ev.where === 'here'), 'with no free host, tests run locally');
  assert.deepEqual(slotHolders(slots), [], 'local slot released after trial');

  // Verify build and selection steps on hosts ran with bridge network (same as local trial) while test shards ran with --network=none.
  const hostCreates = ['host-a', 'host-b'].flatMap(name => {
    const file = join(hosts.root, 'hosts', name, 'docker', 'creates.jsonl');
    return existsSync(file)
      ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
      : [];
  });
  const buildCreates = hostCreates.filter(argv => argv.some(word => word === 'build' || word.includes('scripts/build.mjs')));
  const selectCreates = hostCreates.filter(argv => argv.some(word => word.includes('scripts/select.mjs')));
  const testCreates = hostCreates.filter(argv => argv.some(word => word.includes('scripts/tests.mjs')));
  assert.ok(buildCreates.length >= 2, `host build steps recorded: ${buildCreates.length}`);
  assert.ok(buildCreates.every(argv => argv.includes('--network=bridge')), 'remote build steps use --network=bridge, matching local trials');
  assert.ok(selectCreates.length >= 2, `host selection steps recorded: ${selectCreates.length}`);
  assert.ok(selectCreates.every(argv => argv.includes('--network=bridge')), 'remote selection steps use --network=bridge, matching local trials');
  assert.ok(testCreates.length >= 2, `host test shards recorded: ${testCreates.length}`);
  assert.ok(testCreates.every(argv => argv.includes('--network=none')), 'remote test shards keep --network=none');

  await vitestCheck;
});

test('GY-4176: batch gate keeps reserved local slot and host slot accounting includes shards', async () => {
  writeMachines(slots, machinesTwoHosts(false));

  // Batch gate (gate = true) takes the reserved local gateSlot and never takes a build machine's trial slot.
  await heavyTrial('batch-gate', undefined, undefined, async trialHost => {
    assert.equal(trialHost, undefined, 'batch gate runs locally and never claims a build host');
    const held = heldSlots(slots);
    assert.ok(held.some(entry => entry.slot === gateSlot), `batch gate holds reserved gateSlot (${gateSlot}): ${JSON.stringify(held)}`);
    assert.equal(readyTrialHosts(slots).reduce((sum, host) => sum + host.freeSlots, 0), 2, 'both build hosts keep their trial slots free');
  }, undefined, true);
  assert.deepEqual(slotHolders(slots), [], 'gate slot released');

  // Nested withTrialHeavyJob (GY-4170's withTrialSlot -> trial) keeps the outer build machine host without taking a second slot.
  await withTrialHeavyJob(testMergeLabel('GY-NESTED'), async outerHost => {
    assert.ok(outerHost, 'outer slot claims a build host');
    await withTrialHeavyJob(testMergeLabel('GY-NESTED'), async innerHost => {
      assert.equal(innerHost, outerHost, 'nested withTrialHeavyJob preserves the acquired build host');
      assert.equal(slotHolders(slots).length, 1, 'nested withTrialHeavyJob holds only the outer slot');
    });
  });
  assert.deepEqual(slotHolders(slots), [], 'nested trial slot released');

  // Shards placed on a 6-core host reduce its free trial slots so whole trials cannot exceed the host's limit.
  const shardHeld = await takeHostSlot(slots, 'gy-compute@host-a', 'test merge GY-9 shard 1');
  assert.ok(shardHeld, 'took shard slot on host-a');
  try {
    const ready = readyTrialHosts(slots);
    const hostA = ready.find(host => host.name === 'gy-compute@host-a');
    const hostB = ready.find(host => host.name === 'gy-compute@host-b');
    assert.equal(hostA?.freeSlots, 0, 'host-a with an active shard has 0 free whole-trial slots on 6 cores');
    assert.equal(hostB?.freeSlots, 1, 'host-b remains free');
    const taken = await tryTakeHostTrialSlot(slots, testMergeLabel('GY-10'));
    assert.equal(taken?.host, 'gy-compute@host-b', 'whole trial skips host-a and takes host-b');
    assert.equal(hostShardRoom(slots, 'gy-compute@host-b'), 0, 'host-b with a whole trial leaves 0 shard room on 6 cores');
    taken?.release();
  } finally {
    shardHeld.release();
  }
});
});

test('GY-4176: host-placed mixed trial runs remoteable tests on host, local-only test on Lead without second build, and releases Lead slot early', { timeout: 300_000 }, async () => {
  const mixedHosts = await shardHosts('whole-trial-mixed-hosts', ['host-a', 'host-b'], preseededWarmImages());
  const mixedEventsFile = join(mixedHosts.root, 'events.jsonl');
  const mixedSlots = join(mixedHosts.root, 'heavy-jobs');
  mkdirSync(mixedSlots, { recursive: true });
  writeMachines(mixedSlots, machinesTwoHosts(false));
  await seedHostBins(mixedHosts, ['host-a', 'host-b'], mixedEventsFile);
  const mixedFiles = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/local-docker.test.ts'];
  const mixedGate = join(mixedHosts.root, 'release-mixed-remote');
  const mixedRepo = await shardRepository('whole-trial-mixed', [], {
    'package.json': JSON.stringify({
      name: 'whole-trial-mixed',
      type: 'module',
      scripts: { build: 'sh scripts/build.mjs', test: 'sh scripts/tests.mjs' },
    }),
    'graphyard.json': shellConfigJson,
    'scripts/select.mjs': `printf ${JSON.stringify(`${mixedFiles.join('\\n')}\\n`)}\n`,
    'scripts/build.mjs': buildScript('GY-MIXED', mixedEventsFile),
    'scripts/tests.mjs': `#!/bin/sh
files_from=; durations=
while [ $# -gt 0 ]; do
  case "$1" in
    --files-from) files_from="$2"; shift 2 ;;
    --durations) durations="$2"; shift 2 ;;
    *) shift ;;
  esac
done
${whereShell}
if [ "$where" != "here" ] && [ -e ${JSON.stringify(`${mixedGate}.wait`)} ]; then
  printf '{"key":"GY-MIXED","step":"remote-in-flight","where":"%s"}\\n' "$where" >> ${JSON.stringify(mixedEventsFile)}
  while [ ! -e ${JSON.stringify(mixedGate)} ]; do sleep 0.015; done
fi
while IFS= read -r file; do
  [ -n "$file" ] || continue
  printf '{"key":"GY-MIXED","step":"test","file":"%s","where":"%s"}\\n' "$file" "$where" >> ${JSON.stringify(mixedEventsFile)}
  printf '{"file":"%s","passed":true,"durationMs":1}\\n' "$file" >> "$durations"
done < "$files_from"
`,
    'tests/a.test.ts': 'test("mixed a", () => equal(1 + 1, 2));\n',
    'tests/b.test.ts': 'test("mixed b", () => equal(2 + 2, 4));\n',
    'tests/local-docker.test.ts': '// docker: matches localOnlyTestPattern\ntest("mixed local", () => equal(3 + 3, 6));\n',
  });
  const mixedBase = await temporaryDirectory('whole-base-mixed');
  await seedLocalGitleaks(mixedBase);
  await writeFile(`${mixedGate}.wait`, '');
  await rm(mixedGate, { force: true });
  const mixedRun = makeRun(mixedFiles, mixedHosts);
  const mixedRead = sharedRead;
  const mixedSteps: string[] = [];
  const mixedTimings: string[] = [];
  const leadBlocker = await acquireVerificationSlot({ directory: mixedSlots, label: 'test merge GY-OTHER' });
  let leadReleased = false;
  const mixedPromise = withTrialHeavyJob(testMergeLabel('GY-MIXED'), async trialHost => {
    assert.ok(trialHost, 'mixed trial is placed on a build host');
    return {
      trialHost,
      verdict: await runTrial({
        root: mixedRepo.root,
        base: mixedBase,
        mergeSha: mixedRepo.sha,
        changedFiles: ['src/index.ts'],
        timeoutMs: 240_000,
        key: 'GY-MIXED',
        run: mixedRun,
        cores: 6,
        secretScan: runSecretScan,
        onStep: label => mixedSteps.push(label),
        onTiming: label => mixedTimings.push(label),
        trialHost,
        slotsDirectory: mixedSlots,
        remote: { hosts: ['gy-compute@host-a', 'gy-compute@host-b'], read: mixedRead },
      }),
    };
  }, { directory: mixedSlots });
  try {
    await until(async () => {
      const lines = existsSync(mixedEventsFile)
        ? (await readFile(mixedEventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key?: string; step: string; file?: string; where: string })
        : [];
      const remoteInFlight = lines.some(ev => ev.key === 'GY-MIXED' && ev.step === 'remote-in-flight');
      if (remoteInFlight && !leadReleased) {
        await new Promise(done => setTimeout(done, 30));
        leadBlocker.release();
        leadReleased = true;
      }
      const localDone = lines.some(ev => ev.key === 'GY-MIXED' && ev.step === 'test' && ev.file === 'tests/local-docker.test.ts' && ev.where === 'here');
      return remoteInFlight && localDone && slotHolders(mixedSlots).every(holder => holder.host && holder.host !== 'this machine');
    }, 'GY-MIXED finishes its local test and releases the Lead slot while remote shards stay in flight', 60_000, 25);
    const holdersMidTrial = slotHolders(mixedSlots);
    assert.equal(holdersMidTrial.filter(holder => !holder.host || holder.host === 'this machine').length, 0,
      `Lead slot is released once the local-only test finishes even while remote shards are still in-flight: ${JSON.stringify(holdersMidTrial)}`);
    assert.equal(holdersMidTrial.filter(holder => holder.host && holder.host !== 'this machine').length, 1,
      `host slot stays held while remote shards are in-flight: ${JSON.stringify(holdersMidTrial)}`);
  } finally {
    if (!leadReleased) leadBlocker.release();
    await writeFile(mixedGate, '');
    await rm(`${mixedGate}.wait`, { force: true });
    await mixedPromise.catch(() => {});
  }
  const mixed = await mixedPromise;
  assert.equal(mixed.verdict.build, 'pass', mixed.verdict.logTail);
  assert.equal(mixed.verdict.tests.failed.length, 0, mixed.verdict.logTail);
  assert.equal(mixed.verdict.tests.passed, 3, 'all three tests (two remoteable + one local-only) passed');
  const mixedEvents = (await readFile(mixedEventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key?: string; step: string; file?: string; where: string });
  const mixedHost = mixed.trialHost.replace(/^.*@/, '');
  const mixedBuilds = mixedEvents.filter(ev => ev.key === 'GY-MIXED' && ev.step === 'build');
  assert.equal(mixedBuilds.length, 1, `mixed trial ran build once (no second build on Lead): ${JSON.stringify(mixedBuilds)}`);
  assert.equal(mixedBuilds[0]!.where, mixedHost, 'mixed trial build ran only on the build host');
  assert.ok(mixedEvents.some(ev => ev.step === 'scan' && ev.where === mixedHost), 'mixed trial scan ran on the build host');
  assert.ok(mixedEvents.some(ev => ev.key === 'GY-MIXED' && ev.step === 'test' && ev.file === 'tests/local-docker.test.ts' && ev.where === 'here'), 'local-only test ran on Lead');
  assert.ok(mixedEvents.some(ev => ev.key === 'GY-MIXED' && ev.step === 'test' && ev.file === 'tests/a.test.ts' && ev.where === mixedHost), 'remoteable test a ran on host');
  assert.ok(mixedEvents.some(ev => ev.key === 'GY-MIXED' && ev.step === 'test' && ev.file === 'tests/b.test.ts' && ev.where === mixedHost), 'remoteable test b ran on host');
  const testsStepIndex = mixedSteps.indexOf(`tests on ${mixedHost}`);
  assert.ok(testsStepIndex >= 0, `mixed trial entered tests on ${mixedHost}: ${JSON.stringify(mixedSteps)}`);
  assert.deepEqual(
    mixedSteps.slice(testsStepIndex).filter(step => step !== `tests on ${mixedHost}`),
    [],
    `mixed trial's Lead part never overwrote tests on ${mixedHost}: ${JSON.stringify(mixedSteps)}`,
  );
  assert.ok(mixedTimings.includes(`tests on ${mixedHost}`), `mixed trial timed tests on ${mixedHost}: ${JSON.stringify(mixedTimings)}`);
  assert.ok(!mixedTimings.includes('install') && !mixedTimings.includes('build') && !mixedTimings.some(label => label.startsWith('waiting for ')),
    `mixed trial timings never billed the test phase to Lead install/build/wait: ${JSON.stringify(mixedTimings)}`);
  assert.deepEqual(slotHolders(mixedSlots), [], 'all slots released after mixed trial');
});

test('GY-4176: remote trials use the same test-result cache and check E2E hostability from git without local checkout', { timeout: 300_000 }, async () => {
  const cacheImages = preseededWarmImages(cacheLockText);
  const cacheHosts = await shardHosts('whole-trial-cache-hosts', ['host-a'], cacheImages);
  const cacheEvents = join(cacheHosts.root, 'events.jsonl');
  await seedHostBins(cacheHosts, ['host-a'], cacheEvents, cacheImages);
  const repo = await shardRepository('whole-trial-cache', [], {
    'package.json': JSON.stringify({
      name: 'whole-trial-cache',
      type: 'module',
      scripts: { test: 'sh scripts/tests.mjs' },
    }),
    'package-lock.json': cacheLockText,
    'graphyard.json': JSON.stringify({
      e2e: { serve: { command: 'node scripts/serve.mjs', url: 'http://127.0.0.1:4176', readySeconds: 5 } },
      delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'sh scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'sh scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] } },
    }),
    'e2e/cases/smoke.json': JSON.stringify({ id: 'smoke', title: 'Smoke', description: 'Smoke check', tags: ['api'], target: 'any', required: false, steps: [{ kind: 'command', name: 'ok', run: 'node -e "process.exit(0)"' }] }),
    'scripts/select.mjs': 'printf "tests/a.test.ts\\ntests/b.test.ts\\n"\n',
    'scripts/tests.mjs': testScript('GY-CACHE', cacheEvents, null),
    'tests/a.test.ts': 'test("cache a", () => equal(1 + 1, 2));\n',
    'tests/b.test.ts': 'test("cache b", () => equal(2 + 2, 4));\n',
  });

  // testResultKeysFromGit matches testResultKeys byte-for-byte.
  const files = ['tests/a.test.ts', 'tests/b.test.ts'];
  const deps = 'dep-key-gy4176';
  assert.deepEqual(
    [...testResultKeysFromGit(repo.root, repo.sha, files, deps).entries()],
    [...testResultKeys(repo.root, files, deps).entries()],
    'git-backed test result keys match worktree keys identically',
  );

  // hostableTrialCase works from git without a local worktree.
  const run = makeRun(files, cacheHosts);
  const gitShow = (path: string) => Promise.resolve().then(() => run('git', ['-C', repo.root, 'show', `${repo.sha}:${path}`])).then(String);
  assert.equal(await hostableTrialCase('', 'smoke', gitShow), true, 'hostableTrialCase reads from git without local worktree');

  // First remote trial populates the test-result cache; second remote trial skips both cached files.
  const base = await temporaryDirectory('whole-cache-base');
  const read = sharedRead;
  const first = await runTrial({
    root: repo.root,
    base,
    caches: true,
    mergeSha: repo.sha,
    changedFiles: ['src/index.ts'],
    timeoutMs: 240_000,
    key: 'GY-CACHE-1',
    run,
    cores: 6,
    trialHost: 'gy-compute@host-a',
    remote: { hosts: ['gy-compute@host-a'], read },
  });
  assert.equal(first.build, 'pass', first.logTail);
  assert.equal(first.tests.passed, 2);
  assert.deepEqual(first.testCache, { cached: 0, ran: 2 }, 'first remote trial runs both files and records passes');

  const second = await runTrial({
    root: repo.root,
    base,
    caches: true,
    mergeSha: repo.sha,
    changedFiles: ['src/index.ts'],
    timeoutMs: 240_000,
    key: 'GY-CACHE-2',
    run,
    cores: 6,
    trialHost: 'gy-compute@host-a',
    remote: { hosts: ['gy-compute@host-a'], read },
  });
  assert.equal(second.build, 'pass', second.logTail);
  assert.equal(second.tests.passed, 2);
  assert.deepEqual(second.testCache, { cached: 2, ran: 0 }, 'second remote trial reuses cached passes from the first');
});

test('integration:merge-trials-run-whole-on-build-machines — nested trial containers mount every hop of a chained dependency symlink', async () => {
  const base = await temporaryDirectory('symlink-chain');
  const allocation = join(base, 'alloc'), checkout = join(allocation, 'repo');
  const real = join(base, 'home-node-deps', 'node_modules');
  const hop = join(base, 'deps', 'node_modules');
  await mkdir(checkout, { recursive: true });
  await mkdir(real, { recursive: true });
  await mkdir(join(base, 'deps'), { recursive: true });
  await symlink(real, hop);
  const linked = join(checkout, 'node_modules');
  await symlink(hop, linked);
  const words = trialContainerWords([allocation, checkout], [linked]);
  if (existsSync('/etc/graphyard-trial')) {
    const binds: [string, string][] = [];
    for (let i = 0; i < words.length; i++) {
      if (words[i] === '--ro-bind' || words[i] === '--bind') binds.push([words[i + 1]!, words[i + 2]!]);
    }
    assert.ok(binds.some(([, target]) => target === hop), `expected intermediate symlink target ${hop} to be bound in bwrap`);
    assert.ok(binds.some(([, target]) => target === real), `expected real target ${real} to be bound in bwrap`);
    assert.ok(!binds.some(([, target]) => target === linked), `must not bind onto symlink ${linked} inside checkout`);
  } else {
    const spec = JSON.parse(words[5]!) as { mounts: [string, string, boolean][] };
    assert.ok(spec.mounts.some(([source, target]) => source === real && target === hop), `expected intermediate symlink target ${hop} in container mounts`);
    assert.ok(spec.mounts.some(([source, target]) => source === real && target === real), `expected real target ${real} in container mounts`);
  }
});
});
