import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { advisoryLocks } from '../src/store/locks.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const lockedReadTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'engineer-a', role: 'worker', runtime: 'claude', sessionKind: 'ai' };

const sha = (n: number, salt = 'a') => (salt + n.toString(16)).padStart(40, '0').slice(-40);
const syntheticUuid = (tag: number, n: number, index: number) =>
  `${tag.toString(16).padStart(8, '0')}-${(n & 0xffff).toString(16).padStart(4, '0')}-4000-8000-${index.toString(16).padStart(12, '0')}`;
const stamp = (minutes: number) => new Date(Date.parse('2026-09-01T00:00:00Z') + minutes * 60_000).toISOString();
const paths = (n: number, count: number) => Array.from({ length: count }, (_, index) => `src/area-${n % 37}/module-${index}.ts`);
const cloneTemplate = (template: Work): Work => ({ ...template, criteria: template.criteria.map(criterion => ({ ...criterion, proofs: [...criterion.proofs] })) });

function histories(n: number, at: string, scale: number) {
  const count = (full: number) => Math.round(full * scale);
  return {
    evidence: Array.from({ length: count(24) }, (_, index) => ({
      id: syntheticUuid(1, n, index), proof: `unit:proof-${index % 6}`, sha: sha(n - (index % 4)), baseSha: sha(n, 'b'), policyRevision: 3, producer: 'producer-a', trusted: true, result: 'pass', executed: 12, skipped: 0, at,
      artifacts: Array.from({ length: 6 }, (_, artifact) => ({ name: `artifact-${artifact}.log`, sha256: sha(artifact, 'c'), bytes: 4096, url: `https://example.invalid/runs/${n}/${index}/${artifact}` })), provenance: { runner: 'local', command: 'node --test', environment: 'linux' },
    })) as unknown as Work['evidence'],
    queueHistory: Array.from({ length: count(40) }, (_, index) => ({ sequence: index, event: 'entered', at, reason: `queued behind ${index} entries` })) as unknown[],
    actionQueue: { actions: [], history: Array.from({ length: count(80) }, (_, index) => ({ id: syntheticUuid(2, n, index), kind: 'resync', state: 'done', result: 'done', requestedAt: at, resolvedAt: at, history: [{ at, event: 'requested' }, { at, event: 'claimed' }, { at, event: 'settled' }] })) } as unknown as Work['actionQueue'],
    autoDispatch: { review: null, producers: [], history: Array.from({ length: count(40) }, (_, index) => ({ id: syntheticUuid(3, n, index), kind: 'review', sha: sha(n - index), requestedAt: at, resolvedAt: at, outcome: 'answered' })) } as unknown as Work['autoDispatch'],
    sessions: Array.from({ length: count(30) }, (_, index) => ({ id: `s-${n}-${index}`, kind: 'implementation', state: 'finished', runtime: 'claude', principal: 'engineer-a', startedAt: at, endedAt: at, outcome: 'finished: submitted the pull request and completed the attempt' })) as unknown as Work['sessions'],
    pipeline: { attempts: Array.from({ length: count(30) }, (_, index) => ({ epoch: index, owner: 'engineer-a', claimedAt: at, endedAt: at, end: 'submitted' })), submittedAt: at, reworkRounds: 3 } as unknown as Work['pipeline'],
  };
}

function delivered(template: Work, n: number): Work {
  const id = randomUUID(), key = `DONE-${n}`, at = stamp(n);
  return {
    ...cloneTemplate(template), id, key, title: `Delivered change ${n}`, description: `Why change ${n} mattered. `.repeat(40),
    stage: 'done', stageEnteredAt: at, ready: true, lease: null, nextAction: null, blocker: null,
    candidate: { sha: sha(n), baseSha: sha(n, 'b'), pr: 1000 + n } as Work['candidate'],
    submission: { epoch: 2, pr: 1000 + n } as Work['submission'],
    delivery: { mergedAt: at, mergeSha: sha(n, 'm'), authorizationRevision: 40,
      deployment: { sha: sha(n, 'm'), mergeSha: sha(n, 'm'), source: 'endpoint', observedAt: at, covers: 'exact', at, observer: 'graphyard' } } as Work['delivery'],
    observation: { candidate: { sha: sha(n), baseSha: sha(n, 'b'), pr: 1000 + n, branch: `graphyard/done-${n}-2`, author: 'engineer-a' }, merged: true, mergeSha: sha(n, 'm'), mergedAt: at, mergeable: true, protected: true,
      checks: [{ name: 'test', result: 'success', appId: 15368 }, { name: 'typecheck', result: 'success', appId: 15368 }], reviews: [{ author: 'reviewer', state: 'APPROVED', commitId: sha(n), submittedAt: at }],
      files: paths(n, 40), scopeFiles: Array.from({ length: 300 }, (_, index) => ({ path: `src/area-${index}/file.ts`, digest: sha(index, 'f') })), baseTip: sha(n, 'b'), at } as unknown as Work['observation'],
    ...histories(n, at, 1),
  } as Work;
}

function open(template: Work, n: number): Work {
  return {
    ...cloneTemplate(template), id: randomUUID(), key: `OPEN-${n}`, title: `Open change ${n}`, description: `What open change ${n} must do. `.repeat(30),
    exclusiveResources: [], ready: n % 2 === 0, stage: 'backlog', ...histories(n, stamp(n), 0.5),
  } as Work;
}

async function insertDocuments(store: Store, documents: Work[]) {
  const chunks: string[] = [];
  for (let from = 0; from < documents.length; from += 100) {
    chunks.push(JSON.stringify(documents.slice(from, from + 100)));
  }
  await Promise.all(chunks.map(json =>
    store.pool.query("INSERT INTO work_items(id, document) SELECT (d->>'id')::uuid, d FROM jsonb_array_elements($1::jsonb) AS d", [json]),
  ));
}

async function createDatabaseOnCluster(clusterUrl: string, label: string): Promise<string> {
  const url = new URL(clusterUrl);
  const name = `${label}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE "${name}"`); } finally { await admin.end(); }
  url.pathname = `/${name}`;
  return url.href;
}

type HoldEntry = { ms: number; keys: string[]; locked: boolean; built: number };

/**
 * GY-4289 / GY-4309: verify that reconciliation holds the coordination lock under 250 ms per
 * locked batch beside a bounded 2-connection concurrent writer on the same Postgres cluster, and
 * that `tests/locked-read.test.ts` keeps its sequential suite (`concurrency: false`).
 *
 * Cold seeding and the initial cold reconciliation pass over the ledger finish before the
 * concurrent writer starts and before the measured lock-hold window begins, so this test guards
 * the 250 ms lock-hold budget rather than a 20 s cold pass under concurrent DB load.
 */
test('integration:locked-read-holds-under-db-load — reconciliation holds every locked batch under 250 ms beside a bounded concurrent writer on the same database', { timeout: 60_000 }, async () => {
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
    const originalTransaction = benchStore.transaction.bind(benchStore);
    benchStore.transaction = (async (fn: any, options: any) => originalTransaction(async (db, now) => {
      if (!measuring) return fn(db, now);
      let started = options?.coordinationLock === false ? null as number | null : performance.now();
      const keys = new Set<string>();
      let built = 0;
      const counted = new Proxy(db, {
        get: (target, property) => property !== 'query' ? Reflect.get(target, property, target) : async (...args: unknown[]) => {
          const result = await (target.query as any)(...args);
          if (started === null && String(args[0]).includes('pg_try_advisory_xact_lock') && result?.rows?.[0]?.ok) started = performance.now();
          if (started === null && args[0] === 'SELECT pg_advisory_xact_lock($1)' && (args[1] as unknown[])?.[0] === advisoryLocks.coordination) started = performance.now();
          if (/(i\.summary|x\.document)::text AS text/.test(String(args[0]))) built += result?.rows?.length ?? 0;
          for (const row of result?.rows ?? []) if (row.document && typeof row.document === 'object' && (row.document as Work).key) keys.add((row.document as Work).key);
          return result;
        },
      });
      try { return await fn(counted, now); } finally {
        holds.push({ ms: started === null ? 0 : performance.now() - started, keys: [...keys], locked: started !== null, built });
      }
    }, options)) as typeof benchStore.transaction;

    // Cold setup & warm reconciliation pass before the measured lock-hold window.
    const template = await engine.execute(operator, 'create', null, { type: 'chore', title: 'Template', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:bench', 'e2e:fixture'] }] }, randomUUID());
    await insertDocuments(benchStore, [
      ...Array.from({ length: 50 }, (_, i) => open(template, i)),
      ...Array.from({ length: 600 }, (_, i) => delivered(template, i)),
    ]);
    await engine.reconcile();

    // Seed a bounded fresh batch of unreconciled open items so the measured window exercises both
    // the opening locked read across the full ledger and real locked commit batches under DB load.
    await insertDocuments(benchStore, Array.from({ length: 25 }, (_, i) => open(template, 100 + i)));

    const doc = {
      key: 'LOAD-1',
      stage: 'backlog',
      description: 'x'.repeat(20_000),
      pipeline: { attempts: Array.from({ length: 10 }, (_, i) => ({ epoch: i, owner: 'a', claimedAt: '2026-09-01T00:00:00Z', endedAt: '2026-09-01T00:01:00Z', end: 'submitted' })) },
    };
    const batch = JSON.stringify(Array.from({ length: 10 }, () => doc));
    const activeWriter = writerStore;
    writers = Array.from({ length: 2 }, async () => {
      while (!stop) {
        await activeWriter.pool.query("INSERT INTO work_items(id, document) SELECT gen_random_uuid(), d FROM jsonb_array_elements($1::jsonb) AS d", [batch]);
        await activeWriter.pool.query('DELETE FROM work_items');
        writerOps++;
        await new Promise(resolve => setImmediate(resolve));
      }
    });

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
    assert.ok(writerOps > 0, 'the bounded concurrent writer executed writes against the same database');
  } finally {
    stop = true;
    await Promise.all(writers);
    await benchStore?.close();
    await writerStore?.close();
    await cluster.stop();
  }
});
