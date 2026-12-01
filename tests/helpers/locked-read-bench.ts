import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { templateDatabase } from '../../src/e2e/warm-postgres.js';
import type { Store } from '../../src/store.js';
import { advisoryLocks } from '../../src/store/locks.js';
import type { Work } from '../../src/model.js';

export type HoldEntry = { label: string; ms: number; keys: string[]; locked: boolean; built: number };

export const sha = (n: number, salt = 'a') => (salt + n.toString(16)).padStart(40, '0').slice(-40);
const syntheticUuid = (tag: number, n: number, index: number) =>
  `${tag.toString(16).padStart(8, '0')}-${(n & 0xffff).toString(16).padStart(4, '0')}-4000-8000-${index.toString(16).padStart(12, '0')}`;
export const stamp = (minutes: number) => new Date(Date.parse('2026-09-01T00:00:00Z') + minutes * 60_000).toISOString();
const paths = (n: number, count: number) => Array.from({ length: count }, (_, index) => `src/area-${n % 37}/module-${index}.ts`);
const sharedScopeFiles = Array.from({ length: 300 }, (_, index) => ({ path: `src/area-${index}/file.ts`, digest: sha(index, 'f') }));
const cloneTemplate = (template: Work): Work => ({ ...template, criteria: template.criteria.map(criterion => ({ ...criterion, proofs: [...criterion.proofs] })) });

/**
 * The histories the live ledger's items carry: the pipeline timeline, evidence records with
 * artifacts, long queue, dispatch and action histories and finished sessions. `scale` 1 is a
 * delivered item's (about 60 KB with its observation); an open item in flight carries about half.
 */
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

/** A delivered item as the live ledger holds one: its candidate merged and delivered, its serving release recorded (GY-1824: an unrecorded one owes that record), the observation's per-file scope and every history — nothing owed, so settled. */
export function delivered(template: Work, n: number): Work {
  const id = randomUUID(), key = `DONE-${n}`;
  const at = stamp(n);
  return {
    ...cloneTemplate(template), id, key, title: `Delivered change ${n}`, description: `Why change ${n} mattered. `.repeat(40),
    stage: 'done', stageEnteredAt: at, ready: true, lease: null, nextAction: null, blocker: null,
    candidate: { sha: sha(n), baseSha: sha(n, 'b'), pr: 1000 + n } as Work['candidate'],
    submission: { epoch: 2, pr: 1000 + n } as Work['submission'],
    delivery: { mergedAt: at, mergeSha: sha(n, 'm'), authorizationRevision: 40,
      deployment: { sha: sha(n, 'm'), mergeSha: sha(n, 'm'), source: 'endpoint', observedAt: at, covers: 'exact', at, observer: 'graphyard' } } as Work['delivery'],
    observation: { candidate: { sha: sha(n), baseSha: sha(n, 'b'), pr: 1000 + n, branch: `graphyard/done-${n}-2`, author: 'engineer-a' }, merged: true, mergeSha: sha(n, 'm'), mergedAt: at, mergeable: true, protected: true,
      checks: [{ name: 'test', result: 'success', appId: 15368 }, { name: 'typecheck', result: 'success', appId: 15368 }], reviews: [{ author: 'reviewer', state: 'APPROVED', commitId: sha(n), submittedAt: at }],
      files: paths(n, 40), scopeFiles: sharedScopeFiles, baseTip: sha(n, 'b'), at } as unknown as Work['observation'],
    ...histories(n, at, 1),
  } as Work;
}

/** An open item: unassigned, with the histories of earlier attempts (reworked, re-dispatched). */
export function open(template: Work, n: number, exclusiveResources: string[] = []): Work {
  return { ...cloneTemplate(template), id: randomUUID(), key: `OPEN-${n}`, title: `Open change ${n}`, description: `What open change ${n} must do. `.repeat(30), exclusiveResources, ready: n % 2 === 0, stage: 'backlog',
    ...histories(n, stamp(n), 0.5) } as Work;
}

export async function insertJsonChunks(target: Store, chunks: string[]) {
  await Promise.all(chunks.map(json =>
    target.pool.query('INSERT INTO work_items(id, document) SELECT (d->>\'id\')::uuid, d FROM jsonb_array_elements($1::jsonb) AS d', [json]),
  ));
}

export async function insertInto(target: Store, documents: Work[]) {
  const chunks: string[] = [];
  for (let from = 0; from < documents.length; from += 100) chunks.push(JSON.stringify(documents.slice(from, from + 100)));
  await insertJsonChunks(target, chunks);
}

/** Create a fresh database on an explicit Postgres cluster URL. */
export async function createDatabaseOnCluster(clusterUrl: string, label: string, { migrated = false }: { migrated?: boolean } = {}): Promise<string> {
  const url = new URL(clusterUrl);
  const name = `${label.replace(/[^a-z0-9_]/gi, '_').slice(0, 24)}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    if (migrated) {
      try { await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${templateDatabase}"`); }
      catch { await admin.query(`CREATE DATABASE "${name}"`); }
    } else {
      await admin.query(`CREATE DATABASE "${name}"`);
    }
  } finally { await admin.end(); }
  url.pathname = `/${name}`;
  return url.href;
}

/**
 * Wrap `store.transaction` to record how long each transaction held the coordination lock, which
 * documents its queries returned whole, and how many stand-ins its queries built.
 */
export function instrumentLockHolds(
  store: Store,
  holds: HoldEntry[],
  getLabel: () => string,
  isMeasuring: () => boolean = () => true,
) {
  const original = store.transaction.bind(store);
  store.transaction = (async (fn: any, options: any) => original(async (db, now) => {
    if (!isMeasuring()) return fn(db, now);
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
      holds.push({ label: getLabel(), ms: started === null ? 0 : performance.now() - started, keys: [...keys], locked: started !== null, built });
    }
  }, options)) as typeof store.transaction;
}
