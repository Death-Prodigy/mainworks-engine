import { test } from 'node:test';
import { patchEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { keptBaseBuild, runTrialAttempt } from '../src/merge-writer/trial.js';
// @ts-expect-error the scripts are plain ESM without declarations
import { deliveryFixture, scratchTrial } from '../scripts/e2e-delivery-fixture.mjs';
// @ts-expect-error the scripts are plain ESM without declarations
import { startE2eServe } from '../scripts/e2e-serve.mjs';

// GY-3196: the scheduled diagnostics run e2e:delivery-pipeline inside a trial whose network is
// unshared. The case's own scratch trial then ran the secret scan, whose binary is a download, and
// failed before its build. The case's trial must deliver with no network, as the e2e command runs it.
test('unit:e2e-delivery-pipeline-pinned — the delivery case\'s scratch trial passes with no network outside the test runner', { timeout: 180_000 }, async () => {
  const directory = await temporaryDirectory('e2e-delivery-pinned');
  const { root } = await deliveryFixture(directory);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const baseTip = git('rev-parse', 'HEAD');
  await writeFile(join(root, 'src/store/change.mjs'), 'export const delivered = true;\n');
  git('commit', '-qam', 'Deliver');
  // The children run directly: the scan is the subject here, not the trial's container.
  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, wrapper: undefined });
  const trials = join(directory, 'trials');
  await mkdir(trials);
  // The e2e command is no test-runner child, so the trial runs its scan; and it has no network.
  const restoreEnv = patchEnv({ NODE_TEST_CONTEXT: undefined, npm_lifecycle_event: undefined }), savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('no network in a diagnostics trial'); };
  try {
    const trial = await scratchTrial(trials)({ root, base: join(directory, 'managed'), mergeSha: git('rev-parse', 'HEAD'), baseTip, changedFiles: ['src/store/change.mjs'],
      proofs: ['unit:scratch-delivery'], proofFiles: [], timeoutMs: 120_000, key: 'GY-1', attribute: false, environment: { PATH: process.env.PATH! }, run, remove: async () => {} });
    assert.equal(trial.build, 'pass', trial.logTail);
    assert.deepEqual(trial.proofs['unit:scratch-delivery'], { executed: 1, failed: 0 }, trial.logTail);
  } finally {
    globalThis.fetch = savedFetch;
    restoreEnv();
  }
});

// GY-4109: scripts/e2e-serve.mjs used to write .graphyard/e2e-serve-PORT.json only after
// startLocalRuntime returned. Once /healthz?ready answered 200, e2e:delivery-pipeline could run
// before that file existed and fail with ENOENT. The seed file must be on disk before the control
// plane starts serving.
test('unit:e2e-delivery-pipeline-pinned — e2e-serve writes its port seed file before the control plane starts serving', async () => {
  const cwd = await temporaryDirectory('e2e-serve-seed-before-listen');
  const port = 4391;
  const seedPath = join(cwd, '.graphyard', `e2e-serve-${port}.json`);
  const databaseUrl = 'postgres://graphyard:warm@127.0.0.1:5432/graphyard';
  type Seed = { databaseUrl?: string; delivery?: { root?: string; origin?: string; workerToken?: string; coordinatorToken?: string } };
  const observed: { seed: Seed | null } = { seed: null };
  const started = await startE2eServe({
    port, cwd, token: 'e2e-test-token',
    copyCluster: async () => {},
    startPreviews: () => ({ stop: async () => {} }),
    serve: async () => {
      observed.seed = JSON.parse(await readFile(seedPath, 'utf8')) as Seed;
      return { close: async () => {} };
    },
    startRuntime: async (_directory: string, options: { serve: (env: Record<string, string>) => Promise<{ close(): Promise<void> }> }) => {
      const served = await options.serve({ PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: databaseUrl });
      return { url: `http://127.0.0.1:${port}`, databaseUrl, cluster: { port: 5432, process: null, stop: async () => {} }, stop: () => served.close() };
    },
  });
  try {
    assert.ok(observed.seed, 'seed file must already exist when the control plane starts serving');
    assert.equal(observed.seed.databaseUrl, databaseUrl);
    assert.ok(observed.seed.delivery?.root && observed.seed.delivery?.origin && observed.seed.delivery?.workerToken && observed.seed.delivery?.coordinatorToken);
  } finally {
    await started.stop();
  }
  assert.equal(existsSync(seedPath), false, 'stopping e2e-serve removes its seed file');
});

/** Writable `[source, target]` bind mounts from a trial container wrapper (Docker launcher or nested bwrap). */
function writableBindMounts(wrapper: readonly string[]): [string, string][] {
  if (wrapper[0] === 'bwrap') {
    const mounts: [string, string][] = [];
    for (let index = 1; index < wrapper.length - 2; index++) {
      if (wrapper[index] === '--bind') { mounts.push([wrapper[index + 1]!, wrapper[index + 2]!]); index += 2; }
    }
    return mounts;
  }
  const spec = JSON.parse(wrapper[5]!) as { mounts: [string, string, boolean][] };
  return spec.mounts.filter(([, , readonly]) => !readonly).map(([source, target]) => [source, target]);
}

// GY-4226: concurrent local trials sharing a commit's kept built tree (such as the daily catalog's
// local lanes) each run e2e-serve on 127.0.0.1:4391 inside their own container network namespace.
// Without a per-trial private .graphyard mount over the shared kept tree, one lane's e2e-serve
// overwrites the other's .graphyard/e2e-serve-4391.json, causing e2e:delivery-pipeline's
// assignments/claim call to fail with 401 session_expired.
test('unit:e2e-delivery-pipeline-pinned — concurrent trials reusing a kept built tree each isolate .graphyard in their container', async () => {
  const { root, head } = await gitRepo({
    label: 'kept-tree-state-isolation',
    files: {
      'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true' } }),
      'graphyard.json': JSON.stringify({
        e2e: { serve: { command: 'node --import tsx scripts/e2e-serve.mjs', url: 'http://127.0.0.1:4391/healthz?ready', readySeconds: 30 } },
        delivery: { mode: 'local', mergeGate: { preMerge: [], perCandidate: [] }, candidateSchedule: null, deploy: { adapter: 'command', project: null, uat: null, production: null } },
      }),
      'e2e/cases/delivery-pipeline.json': JSON.stringify({ id: 'delivery-pipeline', title: 'Delivery', steps: [{ kind: 'command', name: 'deliver', run: 'true' }] }),
    },
  });
  const base = await temporaryDirectory('kept-tree-base');
  const checkoutRoot = await temporaryDirectory('kept-tree-checkouts');
  const seen: { cwd: string; wrapper: readonly string[]; source: string | null }[] = [];
  let releaseBoth!: () => void;
  const bothEntered = new Promise<void>(resolve => { releaseBoth = resolve; });
  let inFlight = 0;

  const run: ChildRun = async (command, args, options) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    if (command === 'node' && options?.wrapper?.length) {
      const target = join(options.cwd!, '.graphyard');
      const mount = writableBindMounts(options.wrapper).find(([, dst]) => dst === target);
      seen.push({ cwd: options.cwd!, wrapper: options.wrapper, source: mount?.[0] ?? null });
      // Hold both concurrent trials in flight together so they overlap on the kept tree.
      if (++inFlight === 2) releaseBoth();
      if (inFlight <= 2) {
        let timer: ReturnType<typeof setTimeout>;
        try { await Promise.race([bothEntered, new Promise(resolve => { timer = setTimeout(resolve, 5_000); })]); }
        finally { clearTimeout(timer!); }
      }
      const nonce = String(options.input ?? '').trim();
      return `\nmainworks-verdict:${nonce} ${JSON.stringify([{ proof: 'e2e:delivery-pipeline', case: 'delivery-pipeline', executed: 1, failed: 0 }])}\n`;
    }
    return '';
  };

  const trial = (key: string) => runTrialAttempt({
    root, base, mergeSha: head, baseTip: head, changedFiles: [],
    e2eProofs: ['e2e:delivery-pipeline'], caches: true, timeoutMs: 30_000, key,
    environment: { PATH: process.env.PATH! }, run, checkoutRoots: [checkoutRoot],
    remote: { hosts: [] },
  });

  // Prime the kept built tree once, then run two local catalog lanes concurrently against it.
  const prime = await runTrialAttempt({
    root, base, mergeSha: head, baseTip: head, changedFiles: [],
    caches: true, timeoutMs: 30_000, key: 'GY-4226-prime',
    environment: { PATH: process.env.PATH! }, run, checkoutRoots: [checkoutRoot],
    remote: { hosts: [] },
  });
  assert.equal(prime.build, 'pass');
  const kept = realpathSync(keptBaseBuild(base, head));

  const [first, second] = await Promise.all([trial('GY-4226-lane-1'), trial('GY-4226-lane-2')]);
  assert.equal(first.build, 'pass');
  assert.equal(second.build, 'pass');
  assert.equal(seen.length, 2, 'both concurrent lanes ran their E2E container');
  assert.equal(seen[0]!.cwd, kept, 'lane 1 reused the kept built tree');
  assert.equal(seen[1]!.cwd, kept, 'lane 2 reused the kept built tree');
  assert.ok(seen[0]!.source, 'lane 1 container must bind-mount a private .graphyard over the shared kept tree');
  assert.ok(seen[1]!.source, 'lane 2 container must bind-mount a private .graphyard over the shared kept tree');
  assert.notEqual(seen[0]!.source, join(kept, '.graphyard'), 'lane 1 must not share the kept tree .graphyard');
  assert.notEqual(seen[1]!.source, join(kept, '.graphyard'), 'lane 2 must not share the kept tree .graphyard');
  assert.notEqual(seen[0]!.source, seen[1]!.source, 'concurrent lanes must get distinct private .graphyard directories');
});
