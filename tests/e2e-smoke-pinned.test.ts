// GY-4052: e2e:smoke's take-turns step failed on main and passed on its re-run. The test took the host's
// real image lock, so whenever another process held it — a real deploy, a trial image build, or the
// bad-blob test running beside it in the same smoke step — both fixture installs waited on that holder and
// either could build first. This test injects that one condition: another install holds the image lock
// under the lock root the test inherits, until the second fixture install reports it is waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { controlPlaneRecordPath, readControlPlaneRecord } from '../src/deploy-watch.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { imageLock, withHostLock } from '../src/host-lock.js';
import { startCluster, type LocalPaths } from '../src/install/local-runtime.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';

const file = fileURLToPath(new URL('./two-installs-deploy-builds-take-turns.test.ts', import.meta.url));

test('unit:e2e-smoke-pinned — the take-turns step passes while another install holds the host image lock', { timeout: 90_000 }, async () => {
  const [locks, scratch] = await Promise.all([temporaryDirectory('smoke-pinned-locks'), temporaryDirectory('smoke-pinned-tmp')]);
  await withEnv({ MAINWORKS_LOCK_ROOT: locks }, async () => {
    const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
    let output = '';
    let exited!: Promise<number | null>;
    await withHostLock(imageLock, async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--test', '--test-name-pattern=start one second apart', file], {
        env: { ...environment, TMPDIR: scratch }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      exited = new Promise<number | null>(resolve => child.once('exit', resolve));
      let done = false;
      void exited.then(() => { done = true; });
      const huckWaits = () => readdirSync(scratch).some(name => name.includes('take-turns-huck-') && !!readControlPlaneRecord(controlPlaneRecordPath(join(scratch, name)))?.waiting);
      while (!done && !huckWaits()) await delay(50);
    }, { holder: 'another install' });
    assert.equal(await exited, 0, output);
  });
});

// GY-4174: e2e:smoke's install-move-host step timed out at 120 s on 8fe9f13c3e56 and passed on its
// re-run. startCluster checked `text.includes('database system is ready to accept connections')` on
// each individual pipe chunk instead of the accumulated output, so whenever the readiness line was
// split across two data events, startCluster hung forever while Postgres stayed alive.
test('unit:e2e-smoke-pinned — startCluster resolves when Postgres readiness spans two stderr chunks', { timeout: 10_000 }, async () => {
  const dir = await temporaryDirectory('smoke-pinned-cluster');
  const fakePostgres = join(dir, 'fake-postgres');
  await writeFile(fakePostgres, [
    '#!/usr/bin/env node',
    "process.stderr.write('2026-11-28 19:22:00.000 UTC [1] LOG:  database system is ready ');",
    "setTimeout(() => { process.stderr.write('to accept connections\\n'); }, 50);",
    'const idle = setTimeout(() => process.exit(0), 2_000);',
    "process.on('SIGINT', () => { clearTimeout(idle); process.exit(0); });",
    '',
  ].join('\n'), { mode: 0o755 });
  const cluster = await startCluster({ data: dir } as LocalPaths, 54321, { package: 'fake-postgres', initdb: fakePostgres, postgres: fakePostgres });
  try {
    assert.equal(cluster.port, 54321);
  } finally {
    await cluster.stop();
  }
});

// GY-4480: e2e:smoke's GY-4477 step timed out at 8 s on 0ef2c0362559 and passed on its re-run.
// shardedCatalog ran one `git ls-tree` per case and read every case's JSON serially, so under
// normal git subprocess latency the 80-case adoption test alone spawned 320+ serial git calls and
// pushed tests/e2e-catalog-fits-bound.test.ts past its 8 s smoke bound. Injecting deterministic
// per-call latency through the reads.git seam reproduces the stall on every run without host load.
test('unit:e2e-smoke-pinned — shardedCatalog lists .d files in one ls-tree and reads cases concurrently under git latency', { timeout: 15_000 }, async () => {
  const count = 80;
  const ids = Array.from({ length: count }, (_, index) => `case-${index}`);
  const passing = (proofs: readonly string[]) => ({
    build: 'pass', tests: { passed: 1, failed: [], files: 0 }, durationMs: 1, logTail: '', files: [], proofs: {},
    e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })),
  }) as unknown as MergeTrialRun;
  let inFlight = 0, maxConcurrent = 0, extraLsTreeCalls = 0;
  const ran: { host: string; cases: string[] }[] = [];
  const reads = {
    baseBranch: 'main', now: Date.now, fetch: async () => 'a'.repeat(40),
    git: async (args: string[]) => {
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      try {
        await delay(15);
        if (args[0] === 'ls-tree') {
          if (args[2]?.endsWith(':e2e/cases')) return ids.map(id => `${id}.json`).join('\n');
          extraLsTreeCalls++;
          if (args.includes('-r')) return [...ids.map(id => `e2e/cases/${id}.json`), 'e2e/cases/case-0.d/local.json'].join('\n');
          return args[4] === 'e2e/cases/case-0.d/' ? 'e2e/cases/case-0.d/local.json' : '';
        }
        const spec = args[1] ?? '';
        if (spec.endsWith(':graphyard.json')) return '{}';
        if (spec.endsWith(':tests/helpers/timing-baseline.json')) return '{"files":{}}';
        if (spec.endsWith(':e2e/cases/case-0.d/local.json')) return '{"kind":"command","run":"docker run"}';
        return '{"steps":[{"kind":"command","run":"true"}]}';
      } finally {
        inFlight--;
      }
    },
    trial: async (_commit: string, _files: readonly string[], item: { criteria: { proofs: string[] }[] }) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (proofs.length) ran.push({ host: 'local', cases: proofs });
      return passing(proofs);
    },
    gate: {
      root: process.cwd(), repository: 'o/r',
      catalogHosts: async () => ({
        hosts: [{ name: 'gy-compute@remote', cores: 24, busy: 0, steal: 0, celsius: null, limit: 90, away: false }],
        close: async () => {},
        run: async (host: string, _index: number, cases: readonly string[]) => { ran.push({ host, cases: [...cases] }); return passing(cases).e2e; },
      }),
    },
  } as unknown as MergeWriterReads;

  const started = Date.now();
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  const elapsedMs = Date.now() - started;

  assert.deepEqual(result.failed, []);
  assert.equal(extraLsTreeCalls, 1, `expected one recursive ls-tree for all .d files, got ${extraLsTreeCalls}`);
  assert.ok(maxConcurrent > 1, `expected concurrent case reads, got maxConcurrent=${maxConcurrent}`);
  assert.ok(elapsedMs < 600, `expected placement to finish well under 600 ms with 15 ms git latency, took ${elapsedMs} ms`);
  const localCases = ran.filter(shard => shard.host === 'local').flatMap(shard => shard.cases);
  assert.deepEqual(localCases, ['e2e:case-0'], 'a case whose .d file requires Docker still stays on the local host');
});
