import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { readHostReadings, hostBench } from '../src/hosts.js';
import { benchedHostAttention, readShardHosts, remoteShardSession, runShardsOnHosts, shardSshSession, type PlacedHost } from '../src/merge-writer/remote-shards.js';
import { missingImageFault, trialContainerFault, trialFaultLine } from '../src/merge-writer/trial-load.js';
import { runTrial, runTrialAttempt, TrialHostFaultError, TrialRunnerError } from '../src/merge-writer/trial.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { HostDroppedError } from '../src/merge-writer/remote-shards.js';
import { reclaimJobLeftovers, reclaimMainworksLeftovers } from '../src/daemon/disk-headroom.js';
import { trialContainerImage, trialImage } from '../src/merge-writer/trial-container.js';
import { ensureTrialImage } from '../src/install/trial-image.js';
import { fakeTransport } from '../src/install/transport.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';

const proof = 'integration:host-missing-base-image-is-a-host-fault';

test(`${proof} — two host fixtures, one without the base image: trial passes via the other host, missing-image host is benched, status names host and image in one line, and no attempt is charged`, { timeout: 120_000 }, async t => {
  const baseImage = 'mainworks-trial:gy-4160';
  const baseDigest = `sha256:${'4160'.repeat(16)}`;
  const warmTag = 'graphyard-warm:416041604160-none';
  const warmDigest = `sha256:${'4161'.repeat(16)}`;
  const hosts = await shardHosts('gy-4160-hosts', ['broken', 'healthy'], { [baseImage]: baseDigest, [warmTag]: warmDigest });
  const configHome = await temporaryDirectory('gy-4160-config');
  patchEnv({ GRAPHYARD_CONFIG_HOME: configHome, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' }, t);
  const hostsFile = join(configHome, 'machine', 'hosts.json');
  await mkdir(join(configHome, 'machine'), { recursive: true });
  await writeFile(hostsFile, JSON.stringify([
    { target: 'gy-compute@broken', addedAt: new Date().toISOString() },
    { target: 'gy-compute@healthy', addedAt: new Date().toISOString() },
  ]));

  // Simulate broken host: its Docker lacks the base image and returns Docker's exact missing-image / pull-denied error when creating a container.
  const brokenDocker = join(hosts.root, 'hosts', 'broken', 'bin', 'docker');
  const originalDocker = await readFile(brokenDocker, 'utf8');
  await writeFile(brokenDocker, originalDocker.replace(
    "elif command == 'create':",
    `elif command == 'create':\n    sys.stderr.write("Unable to find image '${baseImage}' locally\\ndocker: Error response from daemon: pull access denied for mainworks-trial, repository does not exist or may require 'docker login'\\n")\n    sys.exit(125)\nelif False:`,
  ));
  await chmod(brokenDocker, 0o755);

  const { root, sha } = await shardRepository('gy-4160-repo', ['tests/a.test.ts', 'tests/b.test.ts']);
  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` },
  });

  // 1. Run a sharded trial across both hosts: broken fails with missing-image, is benched, and healthy finishes all shards with no failure.
  const transport = shardSshSession(run);
  const readings = await readShardHosts(['gy-compute@broken', 'gy-compute@healthy'], run, 2, transport);
  assert.equal(readings[1]!.away, false, `broken probe failed: ${readings[1]!.reason}`);
  assert.equal(readings[2]!.away, false, `healthy probe failed: ${readings[2]!.reason}`);
  const session = remoteShardSession({ root, sha, image: baseImage, run, deadline: Date.now() + 60_000, transport, hosts: readings.slice(1), hostsFile, warm: async () => warmTag });
  try {
    const placed: PlacedHost<string>[] = [
      { name: readings[0]!.name, room: 1, reading: readings[0]! },
      // Give broken more free cores so placement picks it first; room 1 lets healthy prepare the other shard in parallel.
      { name: 'gy-compute@broken', remote: 'gy-compute@broken', room: 1, reading: { ...readings[1]!, cores: 16, busy: 0 } },
      { name: 'gy-compute@healthy', remote: 'gy-compute@healthy', room: 2, reading: { ...readings[2]!, cores: 4, busy: 0 } },
    ];
    const placement = await runShardsOnHosts({
      count: 2,
      hosts: placed,
      breadth: 1,
      run: async (host, index) => {
        assert.ok(host.remote, `expected remote host, got local ${host.name}`);
        const files = index === 0 ? ['tests/a.test.ts'] : ['tests/b.test.ts'];
        const ended = await session.run(host.remote, index, files, (list, records) => ['node', 'scripts/tests.mjs', '--files-from', list, '--durations', records], 1);
        assert.equal(ended.ok, true, ended.out);
      },
    });
    assert.ok(placement.dropped.includes('gy-compute@broken'), `broken host should be dropped: ${JSON.stringify(placement)}`);
    assert.deepEqual(placement.ran, ['gy-compute@healthy', 'gy-compute@healthy'], 'every shard completed on the healthy host');
  } finally {
    await session.close();
  }

  // 2. Broken host is now benched with a one-line reason naming the missing image.
  const bench = await hostBench('gy-compute@broken', hostsFile);
  assert.ok(bench, 'broken host is benched after missing-image fault');
  assert.equal(bench.image, baseImage);
  assert.match(bench.reason, new RegExp(baseImage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(bench.reason, /\n/, 'bench reason is one line');

  // 3–7. Run the independent healthy-host receive-image flow in parallel with the benched-host status checks and the local missing-image fault.
  const missingOut = `Unable to find image '${baseImage}' locally\ndocker: Error response from daemon: pull access denied for mainworks-trial, repository does not exist or may require 'docker login'\n${trialFaultLine}missing image ${baseImage} (pull access denied)\n`;
  const fault = trialContainerFault(missingOut);
  assert.ok(fault, 'trialContainerFault recognizes missing-image / pull-denied');
  assert.match(fault, new RegExp(baseImage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  await Promise.all([
    (async () => {
      // 6. A host without the trial base image can be checked and sent the base image via receive-image before a step starts.
      const checkBefore = String(await run('ssh', ['gy-compute@healthy', `receive-image ${baseImage} ${baseDigest} check`], { timeoutMs: 30_000 })).trim();
      assert.equal(checkBefore, 'need-image', 'healthy host reports need-image before base image is sent');
      await run('sh', ['-c', `set -o pipefail 2>/dev/null; docker save '${baseImage}' | ssh gy-compute@healthy 'receive-image ${baseImage} ${baseDigest}'`], { timeoutMs: 30_000 });
      // A registry-qualified base image name (as published) is recorded on the host like a local one.
      const published = `ghcr.io/cryptob1/${baseImage}`;
      const [checkAfter, checkPublished] = await Promise.all([
        run('ssh', ['gy-compute@healthy', `receive-image ${baseImage} ${baseDigest} check`], { timeoutMs: 30_000 }),
        run('ssh', ['gy-compute@healthy', `receive-image ${published} ${baseDigest} check`], { timeoutMs: 30_000 }),
      ]);
      assert.equal(String(checkAfter).trim(), 'have', 'healthy host reports have after base image is sent');
      assert.equal(String(checkPublished).trim(), 'have', 'a registry-qualified base image is tagged and named on the host');
    })(),
    (async () => {
      // 3 & 4. Subsequent placement reads the benched host as away so no step starts there, and status names host and image in one line.
      const [nextReadings, hostReadings] = await Promise.all([
        readShardHosts(['gy-compute@broken', 'gy-compute@healthy'], run, 2),
        readHostReadings([], { file: hostsFile, run, local: 'coordinator' }),
      ]);
      const brokenNext = nextReadings.find(entry => entry.name === 'gy-compute@broken')!;
      assert.equal(brokenNext.away, true, 'benched host is skipped by subsequent placement');
      assert.match(brokenNext.reason ?? '', new RegExp(baseImage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      const attention = benchedHostAttention(hostReadings);
      assert.equal(attention.length, 1, 'one attention line for the benched host');
      assert.match(attention[0]!.text, /gy-compute@broken/);
      assert.match(attention[0]!.text, new RegExp(baseImage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.doesNotMatch(attention[0]!.text, /\n/, 'status attention text is one line');

      // 5 & 7. Local build step failing with missing-image throws TrialHostFaultError and benches the Lead machine.
      const trialWork = await temporaryDirectory('gy-4160-local-fault');
      const failingRun: ChildRun = async (command, args, options) => {
        if (command === 'npm' && (args.includes('ci') || args.includes('build'))) {
          const error = Object.assign(new Error(missingOut), { status: 125, stdout: '', stderr: missingOut });
          throw error;
        }
        return defaultChildRun(command, args, options);
      };
      let provisioned = 0;
      await assert.rejects(
        () => runTrial({
          root,
          base: trialWork,
          mergeSha: sha,
          changedFiles: ['tests/a.test.ts'],
          files: ['tests/a.test.ts'],
          run: failingRun,
          secretScan: false,
          timeoutMs: 60_000,
          ensureTrialImage: async () => { provisioned++; },
        }),
        (error: unknown) => error instanceof TrialHostFaultError && error.message.includes(baseImage),
        'local build step failing with missing-image throws TrialHostFaultError instead of failing the build/charging an attempt',
      );
      assert.equal(provisioned, 1, 'the missing image is provisioned once and the step rerun in the same trial before it is called a host fault');
      const leadAttention = benchedHostAttention(await readHostReadings([], { file: hostsFile, run, local: 'coordinator' })).filter(line => line.subject === 'host coordinator');
      assert.equal(leadAttention.length, 1, 'one attention line for the Lead machine');
      assert.match(leadAttention[0]!.text, new RegExp(`missing image ${baseImage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.doesNotMatch(leadAttention[0]!.text, /\n/);
    })(),
  ]);
});

test(`${proof} — image and build-cache reclaim never removes the current trial base image or warm images named by running or queued trials`, async t => {
  const warmInUse = await temporaryDirectory('gy-4160-reclaim-in-use');
  const currentDigest = 'f47775432f94';
  const currentId = `sha256:${currentDigest}${'0'.repeat(52)}`;
  const queuedWarm = `graphyard-warm:${currentDigest}-111111111111-aaaaaaaaaaaa`;
  const runningWarm = `graphyard-warm:999999999999-222222222222-bbbbbbbbbbbb`;
  const staleWarm = 'graphyard-warm:111111111111-333333333333-cccccccccccc';
  const staleTrial = 'graphyard-trial:old-tag';
  await writeFile(join(warmInUse, `${runningWarm.slice('graphyard-warm:'.length)}.${process.pid}.run1`), '');

  patchEnv({ GRAPHYARD_TRIAL_IMAGE: 'ghcr.io/cryptob1/mainworks-trial:v2026' }, t);
  const current = trialImage();
  const images = new Map<string, string>([
    [current, currentId],
    [trialContainerImage, currentId],
    [queuedWarm, `sha256:${'a'.repeat(64)}`],
    [runningWarm, `sha256:${'b'.repeat(64)}`],
    [staleWarm, `sha256:${'c'.repeat(64)}`],
    [staleTrial, `sha256:${'d'.repeat(64)}`],
  ]);

  const run: ChildRun = async (command, args) => {
    assert.equal(command, 'docker');
    if (args[0] === 'ps') return '';
    if (args[0] === 'image' && args[1] === 'inspect') return images.get(args.at(-1)!) ?? '';
    if (args[0] === 'images') {
      const repo = args[1]!;
      return [...images.keys()]
        .filter(name => name.startsWith(`${repo}:`))
        .map(name => args.at(-1)?.includes('CreatedAt') ? `2026-11-28\t${name}` : name)
        .join('\n');
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      images.delete(args[2]!);
      return '';
    }
    if (args[0] === 'buildx') return 'Total: 0B';
    return '';
  };

  await reclaimJobLeftovers(run, { temporary: [], checkouts: [], verification: [], warmInUse });
  await reclaimMainworksLeftovers(run, { temporary: [], checkouts: [], verification: [], warmInUse });

  assert.ok(images.has(current), 'current trialImage() remains after reclaim');
  assert.ok(images.has(trialContainerImage), 'mainworks-trial:local remains after reclaim even when GRAPHYARD_TRIAL_IMAGE is set');
  assert.ok(images.has(queuedWarm), 'warm image for the current trial base image remains after reclaim');
  assert.ok(images.has(runningWarm), 'warm image named by a running trial remains after reclaim');
  assert.equal(images.has(staleWarm), false, 'stale warm image is still reclaimed');
  assert.equal(images.has(staleTrial), false, 'stale trial image is still reclaimed');
});

test(`${proof} — a base image tag whose content is gone is untagged and rebuilt by ensureTrialImage before the trial's build step reruns and passes`, async t => {
  patchEnv({ GRAPHYARD_TRIAL_IMAGE: undefined, GRAPHYARD_CONFIG_HOME: await temporaryDirectory('gy-4160-broken-tag-config') }, t);
  const root = await temporaryDirectory('gy-4160-broken-tag');
  // Docker as on 2026-11-28: inspect passes for the tag, every create fails, until it is untagged and loaded again.
  let usable = false, untagged = false, builds = 0;
  const transport = fakeTransport({ responses: [
    { match: 'mktemp', result: `${root}/image-export\n` },
    { match: 'docker image inspect', result: '[{}]' },
    { match: 'docker run --rm', result: () => usable ? '' : { code: 1, stdout: '', stderr: 'Error response from daemon: failed to read manifest sha256:f47775: NotFound' } },
    { match: 'docker image rm -f', result: () => { untagged = true; return ''; } },
    { match: 'docker buildx build', result: () => { builds++; return ''; } },
    { match: 'docker load', result: () => { usable = untagged; return ''; } },
  ] });
  const missing = `Unable to find image '${trialContainerImage}' locally\nError response from daemon: pull access denied for mainworks-trial, repository does not exist or may require 'docker login'\n${trialFaultLine}missing image ${trialContainerImage} (pull access denied)\n`;
  let buildSteps = 0;
  const { root: repo, sha } = await shardRepository('gy-4160-broken-tag-repo', ['tests/a.test.ts']);
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm' && args[0] === 'ci') return '';
    if (command === 'npm' && args.includes('build')) {
      buildSteps++;
      if (!usable) throw Object.assign(new Error(missing), { status: 125, stdout: '', stderr: missing });
      return '';
    }
    return defaultChildRun(command, args, options);
  };
  const trial = await runTrialAttempt({
    root: repo, base: await temporaryDirectory('gy-4160-broken-tag-trial'), mergeSha: sha, changedFiles: ['tests/a.test.ts'], files: ['tests/a.test.ts'],
    run, secretScan: false, timeoutMs: 60_000, ensureTrialImage: () => ensureTrialImage(root, transport),
  }).catch(error => ({ error }));
  assert.equal(untagged, true, `the broken tag is untagged (build steps ${buildSteps}; ${'error' in trial ? String(trial.error).slice(0, 600) : trial.build})`);
  assert.equal(builds, 1, 'the image is rebuilt once');
  assert.equal(buildSteps, 2, `the build step ran again after the image was rebuilt (${'error' in trial ? String(trial.error).slice(0, 600) : trial.build})`);
  // The build step passes on the rebuilt image: the trial reaches its tests (the fixture's runner is not this proof's concern).
  if ('error' in trial) assert.ok(trial.error instanceof TrialRunnerError && trial.error.phase === 'tests', `the trial stopped before its tests: ${String(trial.error)}`);
  else assert.equal(trial.build, 'pass', 'the build step passes on the rebuilt image');
});

test(`${proof} — a batch gate whose every test machine drops its shard for a missing base image runs the shard here and passes`, async () => {
  const image = 'mainworks-trial:gy-4160';
  const local: string[] = [];
  const reading = (name: string) => ({ name, cores: 8, busy: 0, steal: 0, celsius: null, limit: 90, away: false });
  const reads = {
    baseBranch: 'main', now: Date.now, fetch: async () => 'a'.repeat(40),
    git: async (args: string[]) => args[0] === 'ls-tree' ? ['one', 'two', 'three', 'four'].map(id => `${id}.json`).join('\n') : '',
    trial: async (_commit: string, files: readonly string[], item: { criteria: { proofs: string[] }[] }) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      local.push(...proofs);
      return { build: 'pass', tests: { passed: 1, failed: [], files: files.length }, durationMs: 1, logTail: '', files: [], proofs: {},
        e2e: proofs.map(entry => ({ proof: entry, case: entry.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun;
    },
    gate: {
      root: '/nowhere', repository: 'o/r',
      catalogHosts: async () => ({ hosts: [reading('host-a'), reading('host-b')], close: async () => {},
        run: async (host: string) => {
          await new Promise(resolve => setTimeout(resolve, host === 'host-a' ? 20 : 0));
          // The session's normalized reasons: a bench read before the step, and a fault the step hit.
          throw new HostDroppedError(host, host === 'host-a' ? `${host}: missing image ${image}` : `Trial-host fault: missing image ${image} (pull access denied)`);
        } }),
    },
  } as unknown as MergeWriterReads;
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  assert.deepEqual(result.failed, [], `the gate's verdict is unchanged by the host fault: ${JSON.stringify(result.details)}`);
  assert.deepEqual([...local].sort(), ['e2e:four', 'e2e:one', 'e2e:three', 'e2e:two'], 'every dropped shard reruns on this machine');
});

test(`${proof} — failing test output containing missing-image or pull-denied strings is never classified as a host fault`, async () => {
  const failingTestOutputs = [
    `▶ warm image test\n  ✖ fails\n    AssertionError: Unable to find image 'mainworks-trial:local' locally\nℹ tests 1\nℹ fail 1\n`,
    `Error: No such image: mainworks-trial:local\n`,
    `Error response from daemon: pull access denied for mainworks-trial, repository does not exist\n`,
  ];
  for (const out of failingTestOutputs) {
    assert.equal(trialContainerFault(out), null, `test output must not trigger trialContainerFault: ${out}`);
    assert.equal(missingImageFault(out), null, `test output must not trigger missingImageFault: ${out}`);
  }
  const launcherFault = `Unable to find image 'mainworks-trial:local' locally\n${trialFaultLine}missing image mainworks-trial:local (pull access denied)\n`;
  assert.equal(trialContainerFault(launcherFault), 'Trial-host fault: missing image mainworks-trial:local (pull access denied)');
  assert.deepEqual(missingImageFault(launcherFault), {
    image: 'mainworks-trial:local',
    reason: 'missing image mainworks-trial:local (pull access denied)',
  });
});
