// GY-4388: the deploy watch releases the host image lock as soon as its image build finishes, so
// merge trials never wait on compose provisioning or health checks; compose provisioning logs each
// sub-step; a hung compose provisioning fails within its bound with its last output, keeps the
// previous build serving, and retries on the next pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildRun } from '../src/child-runner.js';
import { controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, watchMain } from '../src/deploy-watch.js';
import { composeAdapter, type AdapterContext, type AdapterObservation } from '../src/install/adapters.js';
import { Vault } from '../src/install/secrets.js';
import { remoteShardSession, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), sha = 'c'.repeat(40);
const observation: AdapterObservation = {
  installed: true, database: true, app: true, compute: false,
  url: 'http://127.0.0.1:4311', variables: {}, variablesObserved: true, detail: [],
};

test('integration:deploy-restart-bounded-frees-trials — after the image build finishes, a waiting trial gets the image lock at once even when compose provisioning hangs, and the restart fails within its bound keeping the old build', { timeout: 25_000 }, async () => {
  await withEnv({ MAINWORKS_LOCK_ROOT: await temporaryDirectory('restart-bound-locks') }, async () => {
    const root = await temporaryDirectory('restart-bound-deploy');
    const sourceRoot = await temporaryDirectory('restart-bound-source');
    const file = deployRecordPath(root), controlFile = controlPlaneRecordPath(root);
    let running = a;
    let restartCalls = 0;
    let hungSignal: AbortSignal | undefined;
    let imageStartedResolve!: () => void;
    let releaseImageBuild!: () => void;
    let enteredHungProvision!: () => void;
    const imageStarted = new Promise<void>(resolve => { imageStartedResolve = resolve; });
    const imageGate = new Promise<void>(resolve => { releaseImageBuild = resolve; });
    const hungProvisionStarted = new Promise<void>(resolve => { enteredHungProvision = resolve; });
    const logs: string[] = [];
    const substeps: string[] = [];

    const ports = deployPorts(b, a, {
      managesImageLock: true,
      restart: async (commit, options) => {
        restartCalls++;
        if (restartCalls === 1) {
          hungSignal = options?.signal;
          const ctx: AdapterContext = {
            provider: 'compose', repository: 'cryptob1/graphyard', installId: 'test', service: 'svc',
            domain: null, image: `mainworks-local:${commit.slice(0, 12)}`, workdir: sourceRoot, sourceRoot,
            databasePassword: 'pw', port: 4311, wait: async () => {}, fetch, vault: new Vault(),
            log: line => { substeps.push(line); options?.onOutput?.(`${line}\n`); },
            transport: {
              description: 'fake',
              async exec(program, args) {
                if (program === 'docker' && args[0] === 'image' && args[1] === 'inspect') return { stdout: '', stderr: '', code: 1 };
                if (program === 'mktemp') return { stdout: `${sourceRoot}/tmp-img\n`, stderr: '', code: 0 };
                if (program === 'docker' && args[0] === 'build') {
                  imageStartedResolve();
                  await imageGate;
                  return { stdout: '', stderr: '', code: 0 };
                }
                return { stdout: '', stderr: '', code: 0 };
              },
              async putFile() {},
            },
          };
          // Real composeAdapter.provision acquires imageLock around provisionComposeImage and releases it on return.
          await composeAdapter.provision(ctx, observation);
          options?.onOutput?.('Writing environment and starting compose for cryptob1/graphyard\nWaiting for health at http://127.0.0.1:4311\n');
          enteredHungProvision();
          // Stand-in compose provisioning / health wait that never returns after the image build.
          return new Promise<void>(() => {});
        }
        running = commit;
      },
      health: async commit => { if (running !== commit) throw new Error(`serves ${running.slice(0, 12)}`); },
      lockFile: `${root}/deploy.lock`,
      install: 'cryptob1/graphyard',
      retryBackoffMs: [200],
      restartTimeoutMs: 2_000,
    });

    const controller = new AbortController();
    const watch = watchMain(file, ports, { intervalMs: 50, signal: controller.signal, log: line => logs.push(line) });
    try {
      await imageStarted;

      // Start a real trial warm-image send while the deploy's image build holds the host image lock.
      let sent = false;
      const run: ChildRun = async (command, args) => {
        const line = args.join(' ');
        if (command === 'sh' && line.includes('docker save')) { sent = true; return ''; }
        if (command === 'ssh' && line.includes('prepare-run')) return sent ? 'run /runs/1' : 'need-image';
        throw new Error(`unexpected ${command} ${line}`);
      };
      const transport = { session: async (_target: string, use: (words: string[]) => unknown) => use(['gy-compute@vish-msi-compute']), close: async () => {} } as unknown as ShardSshSession;
      const waits: string[] = [];
      const session = remoteShardSession({
        root, sha, image: 'trial', run, deadline: Date.now() + 20_000, transport,
        warm: async () => 'graphyard-warm:x',
        onWait: reason => { waits.push(String(reason)); },
      });
      const trialReady = session.ready('gy-compute@vish-msi-compute');

      // Confirm the trial waits while the image build is running.
      await until(() => waits.some(w => w.includes("waits for cryptob1/graphyard's image build to finish")), 'the trial waits on the deploy image build', 3_000, 25);

      // Finish the image build and enter the hung compose provisioning step.
      releaseImageBuild();
      await hungProvisionStarted;

      // The waiting trial must get the image lock AT ONCE — while compose provisioning is still hung,
      // well before restartTimeoutMs (2_000ms) expires!
      const trialResult = await Promise.race([
        trialReady,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('waiting trial did not get the image lock as soon as the image build finished')), 1_200)),
      ]);
      assert.equal(trialResult, '/runs/1', 'the waiting trial completes its image send and prepares its run');
      assert.deepEqual(waits, ["Sending the warm image to gy-compute@vish-msi-compute waits for cryptob1/graphyard's image build to finish", 'null']);
      assert.equal(readControlPlaneRecord(controlFile)?.failedStep ?? null, null, 'the trial proceeded while compose provisioning was still running, before the restart timeout fired');

      // Verify composeAdapter.provision logged each sub-step as it started.
      assert.ok(substeps.some(line => /AppArmor/i.test(line)), 'logs AppArmor provisioning sub-step');
      assert.ok(substeps.some(line => line.includes(`Checking image mainworks-local:${b.slice(0, 12)}`)), 'logs image check sub-step');
      assert.ok(substeps.some(line => /Provisioning trial image/i.test(line)), 'logs trial image sub-step');
      assert.ok(substeps.some(line => line.includes(`Building image mainworks-local:${b.slice(0, 12)}`)), 'logs image build sub-step');

      // The hung compose provisioning must then fail within its bound with its last output and keep the old build.
      const failedAt = await until(() => readControlPlaneRecord(controlFile)?.failedStep === 'restart' ? readControlPlaneRecord(controlFile) : null, 'the watch fails the hung restart within its bound', 4_000, 25);
      assert.equal(hungSignal?.aborted, true, 'the restart signal is aborted when the bound expires');
      assert.equal(failedAt.failedStep, 'restart');
      const reason = failedAt.failedReason ?? '';
      assert.ok(!reason.includes('\n'), `failure reason must be one line, got: ${JSON.stringify(reason)}`);
      assert.match(reason, /\brestart\b/i, 'failure reason names the restart step');
      assert.match(reason, /Waiting for health at http:\/\/127\.0\.0\.1:4311/, 'failure reason names the last output');
      const failureLog = logs.find(line => line.includes('Waiting for health at http://127.0.0.1:4311'));
      assert.ok(failureLog && !failureLog.includes('\n'), `watch logs one line naming the step and its last output, got: ${JSON.stringify(failureLog)}`);

      // The previous build stayed serving.
      assert.equal(running, a, 'the previous build keeps serving');
      assert.equal(readDeployRecord(file)?.tip, a, 'deploy.json keeps the previous build as tip');
      assert.equal(readDeployRecord(file)?.failed, b, 'deploy.json records the failed target commit');

      // On the next pass, the watch retries and serves the new build.
      await until(() => readDeployRecord(file)?.tip === b, `the watch retries and serves ${b.slice(0, 12)}`, 5_000, 25);
      assert.equal(running, b, 'the retry serves the new build');
      const finalControl = readControlPlaneRecord(controlFile)!;
      assert.deepEqual([finalControl.commit, finalControl.failedStep, readDeployRecord(file)?.failed], [b, null, null], 'the retry clears the failure');
      assert.ok(restartCalls >= 2, 'restart was retried on the next pass');
    } finally {
      controller.abort();
      await Promise.race([watch, delay(1_000)]);
    }
  });
});
