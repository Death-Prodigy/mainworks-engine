// GY-4388: a hung deploy restart fails within its bound with one line naming the step and its last
// output, keeps the previous build serving, releases the image-build lock so waiting merge trials
// proceed, and retries on the next watch pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildRun } from '../src/child-runner.js';
import { controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord, watchMain } from '../src/deploy-watch.js';
import { remoteShardSession, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), sha = 'c'.repeat(40);

test('integration:deploy-restart-bounded-frees-trials — a hung restart fails within its bound with its last output, keeps the old build, frees a waiting trial, and retries on the next pass', { timeout: 20_000 }, async () => {
  await withEnv({ MAINWORKS_LOCK_ROOT: await temporaryDirectory('restart-bound-locks') }, async () => {
    const root = await temporaryDirectory('restart-bound-deploy');
    const file = deployRecordPath(root), controlFile = controlPlaneRecordPath(root);
    let running = a;
    let restartCalls = 0;
    let hungSignal: AbortSignal | undefined;
    let enteredHungRestart!: () => void;
    const hungStarted = new Promise<void>(resolve => { enteredHungRestart = resolve; });
    const logs: string[] = [];

    const ports = deployPorts(b, a, {
      restart: async (commit, options) => {
        restartCalls++;
        if (restartCalls === 1) {
          hungSignal = options?.signal;
          options?.onOutput?.('Planning compose for cryptob1/graphyard\nProvisioning compose for cryptob1/graphyard\n');
          enteredHungRestart();
          // Stand-in restart that never returns.
          return new Promise<void>(() => {});
        }
        running = commit;
      },
      health: async commit => { if (running !== commit) throw new Error(`serves ${running.slice(0, 12)}`); },
      lockFile: `${root}/deploy.lock`,
      install: 'cryptob1/graphyard',
      retryBackoffMs: [300],
      restartTimeoutMs: 400,
    });

    const controller = new AbortController();
    const watch = watchMain(file, ports, { intervalMs: 50, signal: controller.signal, log: line => logs.push(line) });
    try {
      await hungStarted;

      // Start a real trial warm-image send while the hung restart holds the image lock.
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
        root, sha, image: 'trial', run, deadline: Date.now() + 15_000, transport,
        warm: async () => 'graphyard-warm:x',
        onWait: reason => { waits.push(String(reason)); },
      });
      const trialReady = session.ready('gy-compute@vish-msi-compute');

      // Confirm the trial is actually waiting on the deploy watch's image-build hold.
      await until(() => waits.some(w => w.includes("waits for cryptob1/graphyard's image build to finish")), 'the trial waits on the deploy image-build hold', 3_000, 25);

      // The hung restart must fail within its bound, keep the old build serving, and release the hold.
      const failedAt = await until(() => readControlPlaneRecord(controlFile)?.failedStep === 'restart' ? readControlPlaneRecord(controlFile) : null, 'the watch fails the hung restart within its bound', 4_000, 25);
      assert.equal(hungSignal?.aborted, true, 'the restart signal is aborted when the bound expires');
      assert.equal(failedAt.failedStep, 'restart');
      const reason = failedAt.failedReason ?? '';
      assert.ok(!reason.includes('\n'), `failure reason must be one line, got: ${JSON.stringify(reason)}`);
      assert.match(reason, /\brestart\b/i, 'failure reason names the restart step');
      assert.match(reason, /Provisioning compose for cryptob1\/graphyard/, 'failure reason names the last output');
      const failureLog = logs.find(line => line.includes('Provisioning compose for cryptob1/graphyard'));
      assert.ok(failureLog && !failureLog.includes('\n'), `watch logs one line naming the step and its last output, got: ${JSON.stringify(failureLog)}`);

      // The previous build stayed serving.
      assert.equal(running, a, 'the previous build keeps serving');
      assert.equal(readDeployRecord(file)?.tip, a, 'deploy.json keeps the previous build as tip');
      assert.equal(readDeployRecord(file)?.failed, b, 'deploy.json records the failed target commit');

      // The waiting trial proceeds as soon as the pass ends.
      const trialResult = await Promise.race([
        trialReady,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('waiting trial did not proceed after deploy pass ended')), 4_000)),
      ]);
      assert.equal(trialResult, '/runs/1', 'the waiting trial completes its image send and prepares its run');
      assert.deepEqual(waits, ["Sending the warm image to gy-compute@vish-msi-compute waits for cryptob1/graphyard's image build to finish", 'null']);

      // The watch retries on its next pass and serves the new build.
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
