import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startPostgres } from './helpers/postgres.js';
import { createDatabaseOnCluster, delivered, insertInto, instrumentLockHolds, open, type HoldEntry } from './helpers/locked-read-bench.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const lockedReadTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'engineer-a', role: 'worker', runtime: 'claude', sessionKind: 'ai' };

/**
 * GY-4289 / GY-4309: verify that reconciliation holds the coordination lock under 250 ms per
 * locked batch beside a bounded 2-connection concurrent writer on the same Postgres cluster, and
 * that `tests/locked-read.test.ts` keeps its sequential suite (`concurrency: false`).
 *
 * Cold seeding and the initial cold reconciliation pass over the ledger finish before the
 * concurrent writer starts and before the measured lock-hold window begins, so this test guards
 * the 250 ms lock-hold budget rather than a 20 s cold pass under concurrent DB load.
 */
test('integration:locked-read-holds-under-db-load — reconciliation holds every locked batch under 250 ms beside a bounded concurrent writer on the same Postgres cluster', { timeout: 60_000 }, async () => {
  // GY-4289 guard: keep `describe('locked-read', { concurrency: false })` so sibling tests in
  // `tests/locked-read.test.ts` cannot run concurrently in-process while lock holds are measured.
  const lockedReadSource = readFileSync(lockedReadTest, 'utf8');
  assert.match(lockedReadSource, /describe\(\s*'locked-read'\s*,\s*\{\s*concurrency:\s*false\s*\}/, 'tests/locked-read.test.ts keeps describe(\'locked-read\', { concurrency: false })');

  const cluster = await startPostgres();
  let benchStore: Store | null = null;
  let writerStore: Store | null = null;
  let stop = false;
  let writerOps = 0;
  let writers: Promise<void>[] = [];

  try {
    const benchUrl = await createDatabaseOnCluster(cluster.url, 'locked_read_load');
    benchStore = new Store(benchUrl);
    writerStore = new Store(cluster.url, { max: 4 });
    await Promise.all([benchStore.init(), writerStore.init()]);

    const engine = new Engine(benchStore, 120, 'owner/locked');
    engine.principals = [operator, coordinator, worker];

    const holds: HoldEntry[] = [];
    let measuring = false;
    instrumentLockHolds(benchStore, holds, () => 'reconcile', () => measuring);

    // Cold setup & warm reconciliation pass before the measured lock-hold window.
    const template = await engine.execute(operator, 'create', null, { type: 'chore', title: 'Template', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:bench', 'e2e:fixture'] }] }, randomUUID());
    await insertInto(benchStore, [
      ...Array.from({ length: 50 }, (_, i) => open(template, i)),
      ...Array.from({ length: 600 }, (_, i) => delivered(template, i)),
    ]);
    await engine.reconcile();

    // Seed a bounded fresh batch of unreconciled open items so the measured window exercises both
    // the opening locked read across the full ledger and real locked commit batches under DB load.
    await insertInto(benchStore, Array.from({ length: 25 }, (_, i) => open(template, 100 + i)));

    const doc = {
      key: 'LOAD-1',
      stage: 'backlog',
      description: 'x'.repeat(20_000),
      pipeline: { attempts: Array.from({ length: 10 }, (_, i) => ({ epoch: i, owner: 'a', claimedAt: '2026-09-01T00:00:00Z', endedAt: '2026-09-01T00:01:00Z', end: 'submitted' })) },
    };
    const batch = JSON.stringify(Array.from({ length: 10 }, () => doc));
    let markWriterActive!: () => void;
    const writerActive = new Promise<void>(resolve => { markWriterActive = resolve; });
    const activeWriter = writerStore;
    writers = Array.from({ length: 2 }, async () => {
      while (!stop) {
        await activeWriter.pool.query("INSERT INTO work_items(id, document) SELECT gen_random_uuid(), d FROM jsonb_array_elements($1::jsonb) AS d", [batch]);
        await activeWriter.pool.query('DELETE FROM work_items');
        writerOps++;
        markWriterActive();
        await new Promise(resolve => setImmediate(resolve));
      }
    });
    await Promise.race([writerActive, Promise.all(writers)]);

    // Measured lock-hold window: pass 1 writes the 25 newly seeded open items across ~25 locked
    // commit batches; pass 2 runs a warm steady-state pass across the full ledger.
    measuring = true;
    const pass1Start = holds.length;
    await engine.reconcile();
    const pass1 = holds.slice(pass1Start);

    const pass2Start = holds.length;
    await engine.reconcile();
    const pass2 = holds.slice(pass2Start);
    measuring = false;

    const deliveredRead = (entries: HoldEntry[]) =>
      entries.reduce((sum, entry) => sum + entry.keys.filter(key => key.startsWith('DONE-')).length, 0);

    const pass1Locked = pass1.filter(entry => entry.locked);
    const pass2Locked = pass2.filter(entry => entry.locked);
    assert.ok(pass1[0]?.locked, 'the opening read holds the coordination lock');
    assert.deepEqual(pass1[0].keys, [], 'the opening read reads no document whole');
    assert.equal(pass1[0].built, 0, `the opening read built ${pass1[0].built} stand-ins under the lock`);
    assert.ok(pass1Locked.length > 3, `expected multiple locked batches in pass 1, got ${pass1Locked.length}`);
    assert.equal(deliveredRead(pass1), 0, 'pass 1 reads no delivered document whole');
    assert.equal(deliveredRead(pass2), 0, 'pass 2 reads no delivered document whole');
    assert.ok(pass2Locked.length >= 1, 'pass 2 ran the opening locked read');
    assert.deepEqual(
      [...pass1Locked, ...pass2Locked]
        .filter(entry => entry.built > 0 || entry.keys.length > 0)
        .map(entry => `${entry.built} built, ${entry.keys.length} whole`),
      [],
      'no locked batch builds stand-ins or reads whole documents under the lock',
    );

    const longest = [
      Math.ceil(Math.max(...pass1Locked.map(entry => entry.ms))),
      Math.ceil(Math.max(...pass2Locked.map(entry => entry.ms))),
    ];
    assert.equal(longest.length, 2, `expected both reconcile passes to report longest lock hold, got ${JSON.stringify(longest)}`);
    for (const ms of longest) {
      assert.ok(ms < 250, `reconcile pass longest lock hold was ${ms} ms under concurrent DB load (budget 250 ms)`);
    }
    assert.ok(writerOps > 0, 'the bounded concurrent writer executed writes against the same Postgres cluster');
  } finally {
    stop = true;
    await Promise.all(writers);
    await benchStore?.close();
    await writerStore?.close();
    await cluster.stop();
  }
});
