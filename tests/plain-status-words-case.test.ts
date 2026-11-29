import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { parseCase } from '../src/e2e/case.js';
import { projectCaseSuite } from '../src/release-project.js';
import type { E2eReport } from '../src/e2e/runner.js';
import { listen } from './helpers/http-server.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-2988 AC-2 on this head: the Work page shows an item in review as 'In review' and a merged,
// served, verified item as 'Live and verified'. The case itself is e2e/cases/plain-status-words.json,
// run here the way the merge trial runs it: its command step seeds the two items and the verified
// serve record into the control plane it runs against. Cases before it in the catalog merge items of
// their own on the same control plane (delivery-pipeline does), so such a merge lands before each run.


// The case signs in to the served dashboard: a fresh checkout (a worker's private verification) has none built yet.
before(() => { if (!existsSync('dist/index.html')) execFileSync(process.execPath, [join(dirname(createRequire(import.meta.url).resolve('vite/package.json')), 'bin', 'vite.js'), 'build', '--configLoader', 'runner'], { stdio: 'ignore' }); });

/** An earlier case's delivery: merged moments ago, of another commit than the one served. */
function earlierMerge(n: number) {
  const at = new Date().toISOString(), other = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
  const candidate = { sha: other, baseSha: other, pr: n, branch: `graphyard/gy-earlier-${n}`, author: 'w', createdAt: at };
  return workFixture({ id: randomUUID(), key: `GY-EARLIER-${n}`, title: 'An earlier case merged this', description: 'Merged by an earlier case.', type: 'chore',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }], systemDriven: undefined, stageEnteredAt: at, createdAt: at, updatedAt: at, epoch: 1, stage: 'done', candidate, submission: { epoch: 1, pr: n },
    observation: { candidate, checks: [], reviews: [], protected: true, mergeable: true, merged: true, mergeSha: other, mergedAt: at, files: [], scopeFiles: [], at },
    delivery: { mergeSha: other, mergedAt: at, authorizationRevision: 1, pr: n },
    gates: ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({ name, passed: true, reasons: [] })),
  } as never);
}

/** Runs the case `runs` times in a row on one control plane, an earlier case's merge landing before each run; each run's verdict, up to the first failure. */
async function runCase(runs: number) {
  const operator: Principal = { id: 'e2e-operator', role: 'admin' }, token = `trial-${randomUUID()}`;
  const { root } = await gitRepo({ label: 'plain-status-words-root', message: 'fixture', files: { 'README.md': 'plain status words\n' } });
  let close: (() => Promise<void>) | undefined, store: Store | null = null;
  const restoreEnv = patchEnv({ GRAPHYARD_REPOSITORY_ROOT: root });
  try {
    // One database, migrated by the store the case's seed step then writes to, as the trial's
    // e2e-serve runtime hands the case a clone of the migrated template.
    const connection = await databaseUrl('plain-status-words-case');
    store = new Store(connection); await store.init();
    const engine = new Engine(store, 120, '');
    const { url: origin, close: stop } = await listen(server(engine, [{ ...operator, token }], {})); close = stop;

    // The case seeds its own items through the database URL scripts/e2e-serve.mjs records, as in the trial.
    await mkdir(join(root, '.graphyard'), { recursive: true });
    await writeFile(join(root, '.graphyard', `e2e-serve-${new URL(origin).port}.json`), JSON.stringify({ databaseUrl: connection }));
    await symlink(join(process.cwd(), 'scripts'), join(root, 'scripts'));

    const file = 'e2e/cases/plain-status-words.json';
    const definition = parseCase(file, await readFile(join(process.cwd(), file), 'utf8'));
    const verdicts: string[] = [];
    for (let n = 1; n <= runs; n++) {
      const pool = new pg.Pool({ connectionString: connection }), earlier = earlierMerge(n);
      try { await pool.query('INSERT INTO work_items(id, document) VALUES($1, $2)', [earlier.id, JSON.stringify(earlier)]); } finally { await pool.end(); }
      let report: E2eReport | null = null;
      await projectCaseSuite(root, token, {
        cases: [{ file, definition }], select: () => true, withholdSecrets: true,
        artifactsDirectory: await temporaryDirectory('plain-status-words-artifacts'),
        signal: AbortSignal.timeout(240_000), report: value => { report = value; },
      }).run(origin, null);
      const outcome = (report as E2eReport | null)?.cases.find(entry => entry.id === 'plain-status-words');
      verdicts.push(outcome?.verdict === 'passed' ? 'passed' : `run ${n}: ${JSON.stringify(outcome?.failingStep ?? outcome)}`);
      if (outcome?.verdict !== 'passed') break;
    }
    return verdicts;
  } finally { restoreEnv(); await close?.(); if (store) await store.close(); } }

test('unit:plain-status-words-case — the Work page shows In review and Live and verified for the seeded items', { timeout: 300_000 }, async () => {
  assert.deepEqual(await runCase(1), ['passed']);
});

test('integration:plain-status-words-stable — the case passes 5 runs in a row, other merges landing between them', { timeout: 900_000 }, async () => {
  assert.deepEqual(await runCase(5), Array(5).fill('passed'));
});
