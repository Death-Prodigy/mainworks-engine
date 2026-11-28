import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildRun } from '../src/child-runner.js';
import { sweepComposePreviews } from '../src/compose-preview.js';
import { pruneWarmImages, reclaimJobLeftovers } from '../src/daemon/disk-headroom.js';
import { controlPlaneRecordPath, deployOnce, deployRecordPath, readControlPlaneRecord, readDeployRecord } from '../src/deploy-watch.js';
import { composeAdapter, type AdapterContext } from '../src/install/adapters.js';
import { provisionTrialImage } from '../src/install/trial-image.js';
import type { Transport } from '../src/install/transport.js';
import { slotsDirectoryVariable } from '../src/master/verification-slots.js';
import { repositoryTrialImage } from '../src/merge-writer/repository-trial-image.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const previous = 'a'.repeat(40);
const next = 'b'.repeat(40);

test('integration:compose-deploy-survives-concurrent-image-work — concurrent preview prune, warm-image reclaim, trial-image provision, and repo trial build serialize under the host image lock so compose deploy serves the new tip; other Docker errors still fail with Docker\'s sentence', { timeout: 30_000 }, async () => {
  const [root, locks, slots, warmInUse, scratch] = await Promise.all([
    temporaryDirectory('gy4151-root'),
    temporaryDirectory('gy4151-locks'),
    temporaryDirectory('gy4151-slots'),
    temporaryDirectory('gy4151-warm'),
    temporaryDirectory('gy4151-scratch'),
  ]);
  const lockFile = join(locks, 'graphyard-local-images.lock');

  await withEnv({
    MAINWORKS_LOCK_ROOT: locks,
    [slotsDirectoryVariable]: slots,
    GRAPHYARD_VERSION: '2026.11.28',
    GRAPHYARD_BUILD_REVISION: next,
  }, async () => {
    const images = new Set<string>([
      'mainworks-trial:latest',
      'graphyard-warm:111111111111-aaa',
      'graphyard-warm:222222222222-bbb',
      'graphyard-warm:333333333333-ccc',
    ]);
    const overlaps: string[] = [];
    const unlocked: string[] = [];
    let activeDeployOp: string | null = null;
    let damagedDuringDeploy: string | null = null;
    let deployStarted!: () => void;
    const onDeployStarted = new Promise<void>(resolve => { deployStarted = resolve; });

    const noteMutation = (label: string, isDeploy = false) => {
      if (!existsSync(lockFile)) unlocked.push(label);
      if (!isDeploy && activeDeployOp) {
        overlaps.push(`${label} during ${activeDeployOp}`);
        damagedDuringDeploy = label.includes('prune') || label.includes('rm')
          ? `NotFound: content digest sha256:${'e'.repeat(64)}: not found`
          : `failed to ingest blobs/sha256/${'9'.repeat(64)}: failed to open writer: lease does not exist: not found`;
      }
    };

    const transport: Transport = {
      description: 'shared stand-in docker',
      async exec(program, args) {
        if (program === 'mktemp') return { stdout: await temporaryDirectory('gy4151-archive'), stderr: '', code: 0 };
        if (program === 'rm') return { stdout: '', stderr: '', code: 0 };
        if (program === 'docker') {
          if (args[0] === 'image' && args[1] === 'inspect') {
            return { stdout: '', stderr: '', code: images.has(args[2]!) ? 0 : 1 };
          }
          if (args[0] === 'buildx' && args[1] === 'inspect') return { stdout: '', stderr: '', code: 0 };
          if (args[0] === 'buildx' && args[1] === 'build') {
            noteMutation('docker buildx build', false);
            await delay(80);
            return { stdout: '', stderr: '', code: 0 };
          }
          if (args[0] === 'load') {
            noteMutation('docker load', false);
            await delay(80);
            images.add('mainworks-trial:latest');
            return { stdout: '', stderr: '', code: 0 };
          }
          if (args[0] === 'build') {
            const tag = args[args.indexOf('--tag') + 1]!;
            activeDeployOp = `deploy build ${tag}`;
            damagedDuringDeploy = null;
            noteMutation(`deploy build ${tag}`, true);
            deployStarted();
            await delay(300);
            activeDeployOp = null;
            if (damagedDuringDeploy) throw new Error(damagedDuringDeploy);
            images.add(tag);
            return { stdout: '', stderr: '', code: 0 };
          }
        }
        return { stdout: '', stderr: '', code: 0 };
      },
      async putFile() {},
    };

    const dockerRun: ChildRun = async (command, args) => {
      if (command === 'git') {
        if (args.includes('cat-file')) return '';
        if (args.includes('show')) return 'ARG GRAPHYARD_TRIAL_IMAGE\nFROM ${GRAPHYARD_TRIAL_IMAGE}\nRUN true\n';
        return '';
      }
      if (command === 'docker') {
        if (args[0] === 'image' && args[1] === 'prune') {
          noteMutation('docker image prune (sweepComposePreviews)');
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const target = args.at(-1)!;
          if (!images.has(target)) throw new Error(`No such image: ${target}`);
          return `sha256:${'f'.repeat(64)}`;
        }
        if (args[0] === 'images' && args[1] === 'graphyard-warm') {
          const repo = args[1];
          return [
            `2026-11-28 03:00:00 +0000 UTC\t${repo}:333333333333-ccc`,
            `2026-11-28 02:00:00 +0000 UTC\t${repo}:222222222222-bbb`,
            `2026-11-28 01:00:00 +0000 UTC\t${repo}:111111111111-aaa`,
          ].join('\n');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          noteMutation(`docker image rm ${args[2]}`);
          images.delete(args[2]!);
          return '';
        }
        if (args[0] === 'buildx' && args[1] === 'prune') {
          noteMutation('docker buildx prune');
          return 'Total: 1MB';
        }
        if (args[0] === 'build') {
          noteMutation('docker build (repositoryTrialImage)');
          images.add(args[args.indexOf('--tag') + 1]!);
          return '';
        }
        return '';
      }
      return '';
    };

    let serving = previous;
    const log: string[] = [];
    const ports = deployPorts(next, previous, {
      install: 'core',
      lockFile: join(root, 'deploy.lock'),
      restart: async commit => {
        const image = `mainworks-local:${commit.slice(0, 12)}`;
        await composeAdapter.provision({ sourceRoot: root, image, transport } as AdapterContext, {} as never);
        serving = commit;
      },
      health: async commit => { assert.equal(serving, commit); },
    });

    const deploy = deployOnce(deployRecordPath(root), ports, line => log.push(line), null);
    await onDeployStarted;

    // Launch every concurrent trial/warm-image/reclaim Docker operation while the compose deploy builds.
    const concurrent = Promise.all([
      sweepComposePreviews({ docker: async args => String(await dockerRun('docker', args)), env: {} }),
      pruneWarmImages(dockerRun, warmInUse),
      reclaimJobLeftovers(dockerRun, { temporary: [], checkouts: [], verification: [], warmInUse, slots }),
      provisionTrialImage({ sourceRoot: root, transport }, null),
      repositoryTrialImage({ root, tip: next, scratch, env: {}, run: dockerRun, timeoutMs: 20_000 }),
    ]);

    const outcome = await deploy;
    await concurrent;

    assert.equal(outcome, 'deployed', `deploy must succeed without content-digest or lease errors:\n${log.join('\n')}`);
    assert.deepEqual(overlaps, [], 'no trial, warm-image, or prune Docker operation may overlap a compose deploy');
    assert.deepEqual(unlocked, [], 'every mutating Docker image operation must hold the host image lock');
    assert.equal(serving, next);
    assert.equal(readDeployRecord(deployRecordPath(root))?.tip, next);
    assert.equal(readControlPlaneRecord(controlPlaneRecordPath(root))?.commit, next);
    assert.equal(readControlPlaneRecord(controlPlaneRecordPath(root))?.retried ?? null, null, 'no retry needed once serialized');

    // Any other Docker error still fails the deploy through composeAdapter.provision with Docker's own sentence.
    const next2 = 'c'.repeat(40);
    const otherRoot = await temporaryDirectory('gy4151-other-error');
    const dockerError = 'Dockerfile:18: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code 2';
    let otherServing = next;
    let failingBuildCalls = 0;
    const failingTransport: Transport = {
      description: 'failing stand-in docker',
      async exec(program, args) {
        if (program === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
          return { stdout: '', stderr: '', code: 1 };
        }
        if (program === 'docker' && args[0] === 'build') {
          failingBuildCalls += 1;
          throw new Error(dockerError);
        }
        return { stdout: '', stderr: '', code: 0 };
      },
      async putFile() {},
    };
    const failingPorts = deployPorts(next2, next, {
      install: 'core',
      lockFile: join(otherRoot, 'deploy.lock'),
      restart: async commit => {
        if (commit === next2) {
          await composeAdapter.provision({ sourceRoot: otherRoot, image: `mainworks-local:${commit.slice(0, 12)}`, transport: failingTransport } as AdapterContext, {} as never);
        }
        otherServing = commit;
      },
      health: async commit => { assert.equal(otherServing, commit); },
    });
    const failedOutcome = await deployOnce(deployRecordPath(otherRoot), failingPorts, () => {}, null);
    assert.equal(failedOutcome, 'rolled-back');
    assert.equal(failingBuildCalls, 1, 'non-pipe Docker build errors must not be retried');
    assert.equal(otherServing, next);
    assert.ok(readDeployRecord(deployRecordPath(otherRoot))?.reason?.includes(dockerError), 'non-lock Docker errors keep Docker\'s own sentence');
  });
});
