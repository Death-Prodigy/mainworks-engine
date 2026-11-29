import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { databaseUrl } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { Validation } from '../src/validation.js';
import { Delivery } from '../src/delivery.js';
import { defineScenario } from '../src/scenarios.js';
import { recordIntake, recordLeadRuling } from '../src/delegation.js';
import type { Principal } from '../src/model.js';
import { backupDigest, backupSchema, ledgerCounts, restoreBackup, verifyBackup } from '../src/backup.js';
import { createBackup } from './helpers/backup-document.js';
import { ledgerSeeded } from '../src/store.js';
import { schemaVersion } from '../src/release.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

// GY-2965: the fixtures create items carrying e2e: proofs, so this process declares the serve the trial would use.
setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const run = promisify(execFile);
const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const runner: Principal = { id: 'runner', role: 'worker' };
const collector: Principal = { id: 'collector', role: 'producer', proofs: ['e2e:booking'] };
const builder: Principal = { id: 'builder', role: 'producer' };
const auditor: Principal = { id: 'auditor', role: 'producer', proofs: ['manual:audit'] };
const observer: Principal = { id: 'observer', role: 'producer' };
const promoter: Principal = { id: 'promoter', role: 'producer' };
const lead: Principal = { id: 'product-lead', role: 'slice-lead', slice: 'product', sessionKind: 'ai' };
const principals = [operator, worker, runner, collector, builder, auditor, observer, promoter, lead];
const sha = 'a'.repeat(40), base = 'b'.repeat(40), digest = `sha256:${'c'.repeat(64)}`, inputs = `sha256:${'d'.repeat(64)}`;
let scratch: string;
const id = () => randomUUID();
const urls = new Map<string, string>();
const url = (database: string) => urls.get(database)!;

before(async () => {
  scratch = await temporaryDirectory('backup');
  for (const name of ['source', 'restored', 'occupied', 'cli_restored', 'newer', 'authority', 'seeded', 'fenced', 'retired']) urls.set(name, await databaseUrl('backup-restore' + '-' + name));
});

/**
 * A ledger holding everything the roadmap says an upgrade and restore must preserve: an
 * assignment under a live lease with its registered workspace, a submitted candidate whose
 * lease the submission released, the append-only history behind them, two revisions of one
 * scenario. Plus the tables an installation accumulates around them. And the
 * delivery side of the same environment: an attested release build, the release selected
 * from it under an approval, the observer's lease and the observation that verified it,
 * then a second release selected over it and a rollback requested back to the first.
 * And the delegation ledger: a slice lead's standing ruling over an item in its slice and
 * an intake item citing it, both immutable rows a restore has to carry as history.
 */
async function populate(store: Store) {
  const engine = new Engine(store, 120, 'test/repository');
  const validation = new Validation(engine, principals, 'test/repository');
  const first = await defineScenario(store, operator, { id: 'booking', title: 'Booking', purpose: 'Prove booking', steps: ['Book'], expected: ['Booked'], environment: 'preview', runner: 'playwright', testPath: 'tests/booking.spec.ts' }, id());
  const second = await defineScenario(store, operator, { id: 'booking', title: 'Booking', purpose: 'Prove booking and cancellation', steps: ['Book', 'Cancel'], expected: ['Booked', 'Cancelled'], environment: 'preview', runner: 'playwright', testPath: 'tests/booking.spec.ts', expectedRevision: first.revision }, id());
  assert.equal(second.revision, first.revision + 1);
  await validation.define(operator, { kind: 'environment', id: 'preview', expectedRevision: 0, repository: 'test/repository', url: 'https://preview.example.test', instance: 'preview-1', immutable: true, services: ['api'], resources: ['test-account-1'] }, id());
  const environment = { id: 'preview', revision: 1 };
  await validation.define(operator, { kind: 'registration', id: 'builder-1', expectedRevision: 0, principalId: builder.id, role: 'builder', environment, adapterVersion: 'test-v1', proofs: [], enabled: true }, id());
  // A submitted item (submission releases its lease), a second item still in backlog, and a
  // third item under a live lease with its registered workspace.
  let w = await engine.execute(operator, 'create', null, { title: 'Booking flow', criteria: [{ id: 'AC-1', text: 'Booking is proven', proofs: ['e2e:booking'] }] }, id());
  const later = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Later work', slice: 'product', criteria: [{ id: 'AC-1', text: 'Later', proofs: ['unit:later', 'e2e:fixture'] }] }, id());
  await recordLeadRuling(store, lead, later.id, { action: 'send-back', ruleId: 'rules/plan-v1#coverage', reason: 'Negative coverage is missing' }, id());
  await recordIntake(store, operator, { origin: 'verification-finding', title: 'Cancellation is unproven', description: 'Found while reviewing the plan', sourceWorkId: later.id }, id());
  w = await engine.execute(operator, 'ready', w.id, {}, id()); w = await engine.execute(worker, 'claim', w.id, {}, id());
  w = await engine.execute(worker, 'workspace', w.id, { epoch: 1, host: 'worker-host', path: '/srv/worktrees/booking', branch: 'graphyard/booking-1' }, id());
  w = await engine.execute(worker, 'submit', w.id, { epoch: 1, pr: 7 }, id());
  let leased = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Cancellation flow', criteria: [{ id: 'AC-1', text: 'Cancellation is proven', proofs: ['unit:cancellation', 'e2e:fixture'] }] }, id());
  leased = await engine.execute(operator, 'ready', leased.id, {}, id()); leased = await engine.execute(worker, 'claim', leased.id, {}, id());
  await engine.execute(worker, 'workspace', leased.id, { epoch: 1, host: 'worker-host', path: '/srv/worktrees/cancellation', branch: 'graphyard/cancellation-1' }, id());
  w = await engine.observe(w.id, w.revision, { candidate: { sha, baseSha: base, pr: 7, branch: 'graphyard/booking-1', author: 'implementer' }, checks: [{ name: 'test', appId: 15368, result: 'success' }, { name: 'typecheck', appId: 15368, result: 'success' }], reviews: [{ reviewer: 'other', sha, state: 'APPROVED' }], merged: false, mergeSha: null, protected: true, mergeable: true, files: [], at: new Date().toISOString() });
  const delivery = new Delivery(validation);
  await validation.define(operator, { kind: 'registration', id: 'observer-1', expectedRevision: 0, principalId: observer.id, role: 'observer', environment, adapterVersion: 'test-v1', proofs: [], enabled: true, services: ['api'] }, id());
  await validation.define(operator, { kind: 'registration', id: 'promoter-1', expectedRevision: 0, principalId: promoter.id, role: 'promoter', environment, adapterVersion: 'test-v1', proofs: [], enabled: true, services: ['api'] }, id());
  const releaseBuild: any = await delivery.attestBuild(builder, { registration: { id: 'builder-1', revision: 1 }, sourceSha: sha, buildInputsDigest: inputs, artifacts: [{ service: 'api', digest }], provenanceUrl: 'https://ci.example.test/build/2' }, id());
  const release: any = await delivery.createRelease(operator, { id: 'release-1', expectedRevision: 0, environment, sourceSha: sha, buildId: releaseBuild.id, manifest: releaseBuild.artifacts, members: [] }, id());
  const approval: any = await delivery.approve(operator, { release: { id: release.id, revision: release.revision }, environment }, id());
  await delivery.select(operator, { environment, release: { id: release.id, revision: release.revision }, expectedGeneration: 0, approvalId: approval.id }, id());
  const lease: any = await delivery.lease(observer, { registration: { id: 'observer-1', revision: 1 } });
  const now = Date.now(), at = (offsetSeconds: number) => new Date(now + offsetSeconds * 1000).toISOString();
  await delivery.observe(observer, { registration: { id: 'observer-1', revision: 1 }, epoch: lease.epoch, environment, expectedGeneration: 1, snapshotId: 'snapshot-1', observedAt: at(0), validFrom: at(-60), validTo: at(0),
    services: [{ service: 'api', complete: true, instances: [{ instance: 'api-1', digest, measurement: 'provider', healthy: true }], deployment: { id: 'dep-api', status: 'success', deployedAt: at(-120) } }] }, id());
  await delivery.sweep();
  // Recovery: a second release supersedes the verified one, and the operator asks for a
  // rollback to the release that was verified, so the restored ledger still carries the
  // open rollback and the history it was judged against.
  const secondBuild: any = await delivery.attestBuild(builder, { registration: { id: 'builder-1', revision: 1 }, sourceSha: base, buildInputsDigest: inputs, artifacts: [{ service: 'api', digest: inputs }], provenanceUrl: 'https://ci.example.test/build/3' }, id());
  const secondRelease: any = await delivery.createRelease(operator, { id: 'release-2', expectedRevision: 0, environment, sourceSha: base, buildId: secondBuild.id, manifest: secondBuild.artifacts, members: [] }, id());
  const secondApproval: any = await delivery.approve(operator, { release: { id: secondRelease.id, revision: secondRelease.revision }, environment }, id());
  await delivery.select(operator, { environment, release: { id: secondRelease.id, revision: secondRelease.revision }, expectedGeneration: 1, approvalId: secondApproval.id }, id());
  await delivery.requestRollback(operator, { environment, target: { id: release.id, revision: release.revision }, expectedGeneration: 2, reason: 'Release two degraded' }, id());
  return { engine, validation, workId: w.id, leasedId: leased.id, scenario: { revision: second.revision, hash: second.hash } };
}

async function snapshot(store: Store) {
  const work = await store.list();
  const events = (await store.pool.query('SELECT seq, work_id, actor, kind, payload FROM events ORDER BY seq')).rows;
  const scenarios = (await store.pool.query('SELECT id, revision, document FROM scenarios ORDER BY id, revision')).rows;
  const definitions = (await store.pool.query('SELECT kind, id, revision, document FROM validation_definitions ORDER BY kind, id, revision')).rows;
  const releases = (await store.pool.query('SELECT id, revision, document FROM releases ORDER BY id, revision')).rows;
  const approvals = (await store.pool.query('SELECT id, document FROM release_approvals ORDER BY id')).rows;
  const environments = (await store.pool.query('SELECT environment_id, document FROM delivery_environments ORDER BY environment_id')).rows;
  const observations = (await store.pool.query('SELECT seq, id, environment_id, registration_id, snapshot_id, document, received_at FROM delivery_observations ORDER BY seq')).rows;
  const leases = (await store.pool.query('SELECT registration_id, principal, epoch, expires_at FROM delivery_leases ORDER BY registration_id')).rows;
  const rulings = (await store.pool.query('SELECT id, work_id, lead_id, slice_id, action, rule_id, reason, created_at FROM lead_rulings ORDER BY created_at, id')).rows;
  const intake = (await store.pool.query('SELECT id, origin, title, description, source_work_id, submitted_by, created_at FROM intake_items ORDER BY created_at, id')).rows;
  const rollbacks = (await store.pool.query('SELECT id, environment_id, generation, document, created_at FROM delivery_rollbacks ORDER BY created_at, id')).rows;
  return { work, events, scenarios, definitions, releases, approvals, environments, observations, leases, rulings, intake, rollbacks };
}

test('the documented backup and restore exercise preserves assignments, history, scenario revisions and delivery state, and the restored ledger keeps ordering', async () => {
  const source = new Store(url('source')); await source.init();
  const seeded = await populate(source);
  const before = await snapshot(source);
  assert.ok(before.work.find(w => w.id === seeded.leasedId)!.lease, 'the fixture holds a live assignment');
  assert.equal(before.work.find(w => w.id === seeded.workId)!.lease, null, 'the submitted item released its lease at submission');
  assert.equal(before.scenarios.length, 2);
  assert.equal(before.approvals.length, 2); assert.equal(before.observations.length, 1); assert.equal(before.leases.length, 1);
  assert.equal(before.environments[0].document.verification?.status, 'unobserved', 'the fixture holds a newly selected second release');
  assert.deepEqual(before.environments[0].document.history.map((h: any) => [h.releaseId, h.outcome]).filter((h: any) => h[1] === 'verified'), [['release-1', 'verified']], 'the first release was verified before it was superseded');
  assert.deepEqual(before.rulings.map(r => [r.lead_id, r.action]), [[lead.id, 'send-back']], 'the fixture holds a standing slice-lead ruling');
  assert.deepEqual(before.intake.map(i => [i.origin, i.submitted_by]), [['verification-finding', operator.id]], 'the fixture holds an intake item citing sliced work');
  assert.equal(before.work.find(w => w.slice === 'product')!.leadHold?.action, 'send-back');
  assert.deepEqual(before.rollbacks.map(r => [r.environment_id, r.generation, r.document.state]), [['preview', 3, 'requested']], 'the fixture holds an open rollback, its own generation, back to the verified release');
  assert.equal(before.releases.length, 2, 'two releases, the second superseding the verified first');

  const backup = await createBackup(source.pool);
  assert.ok(backup.sequences.some(s => s.name.endsWith('delivery_observations_seq_seq') && s.value === 1), 'the observation sequence travels with the backup');
  assert.equal(backup.schemaVersion, schemaVersion); assert.equal(verifyBackup(backup).format, 'graphyard-backup-v1');
  assert.deepEqual(Object.fromEntries(backup.tables.map(t => [t.name, t.rows.length])), await ledgerCounts(source.pool));

  // A restore needs a migrated, empty target; nothing else is accepted.
  const restored = new Store(url('restored'));
  await assert.rejects(restoreBackup(restored.pool, backup), /relation "graphyard_schema" does not exist|migrated/);
  await restored.init();
  // A migrated target is empty except at the checkpoints the migration seeds; those are
  // replaced by the backup's rows rather than refused as occupied state.
  assert.deepEqual(ledgerSeeded, []);
  const result = await restoreBackup(restored.pool, backup);
  assert.equal(result.fromSchema, schemaVersion); assert.deepEqual(result.tablesLeftEmpty, []);
  assert.deepEqual(await ledgerCounts(restored.pool), await ledgerCounts(source.pool));
  assert.deepEqual(await snapshot(restored), before);
  await assert.rejects(restoreBackup(restored.pool, backup), /Restore requires an empty database/);

  // The upgrade step after a restore: the release's migration runs again over restored
  // state, changes nothing it already knows, and the ledger keeps serving.
  await restored.init();
  assert.deepEqual(await snapshot(restored), before);
  const engine = new Engine(restored.pool ? restored : source, 120, 'test/repository');
  const item = (await restored.list()).find(w => w.id === seeded.workId)!;
  assert.equal(item.lease, null); assert.equal(item.workspaces[0].path, '/srv/worktrees/booking'); assert.equal(item.submission?.pr, 7);
  const live = (await restored.list()).find(w => w.id === seeded.leasedId)!;
  assert.equal(live.lease?.owner, worker.id); assert.equal(live.lease?.epoch, 1); assert.equal(live.workspaces[0].path, '/srv/worktrees/cancellation');
  // Sequences continue after the restored rows rather than colliding with them.
  const created = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'After restore', criteria: [{ id: 'AC-1', text: 'Continues', proofs: ['unit:after', 'e2e:fixture'] }] }, id());
  const numbers = (await restored.pool.query('SELECT number FROM work_items ORDER BY number')).rows.map(r => Number(r.number));
  assert.deepEqual(numbers, [1, 2, 3, 4]); assert.equal(created.key, 'GY-4');
  const seqs = (await restored.pool.query('SELECT seq FROM events ORDER BY seq')).rows.map(r => Number(r.seq));
  assert.deepEqual(seqs.slice(0, before.events.length), before.events.map(e => Number(e.seq)));
  assert.ok(seqs.length > before.events.length && seqs.every((seq, i) => i === 0 || seq > seqs[i - 1]), 'new history appends after the restored history');
  await source.close(); await restored.close();
});

test('a tampered, truncated or newer-schema backup refuses, and a newer-schema database refuses this release', async () => {
  const source = new Store(url('occupied')); await source.init();
  await populate(source);
  const backup = await createBackup(source.pool);
  const edited = { ...backup, tables: backup.tables.map(t => t.name === 'events' ? { ...t, rows: t.rows.slice(1) } : t) };
  assert.throws(() => verifyBackup(edited), /digest does not match/);
  const resigned = { ...edited, digest: backupDigest(edited) };
  assert.equal(verifyBackup(resigned).tables.find(t => t.name === 'events')!.rows.length, backup.tables.find(t => t.name === 'events')!.rows.length - 1, 'a consistently re-signed edit is a different, still well-formed backup');
  const future = { ...backup, schemaVersion: schemaVersion + 1 };
  assert.throws(() => verifyBackup({ ...future, digest: backupDigest(future) }), /newer than this release supports/);
  assert.throws(() => verifyBackup({ ...backup, format: 'graphyard-backup-v0' }));
  assert.throws(() => backupSchema.parse({ ...backup, tables: [...backup.tables, { name: 'pg_authid', rows: [] }] }));
  await assert.rejects(restoreBackup(source.pool, backup), /Restore requires an empty database/);
  const newer = new Store(url('newer')); await newer.init();
  await newer.pool.query("INSERT INTO graphyard_schema(version, graphyard_version) VALUES($1, '9.9.9')", [schemaVersion + 1]);
  await assert.rejects(newer.init(), /newer than this release supports/);
  await assert.rejects(createBackup(newer.pool), /newer than this release supports/);
  await source.close(); await newer.close();
});

test('the shipped db backup, verify and restore commands perform the exercise end to end', async () => {
  const source = new Store(url('source'));
  const launcher = resolve('bin/graphyard.mjs');
  const env = { ...process.env, DATABASE_URL: url('source'), GRAPHYARD_URL: undefined, GRAPHYARD_TOKEN: undefined } as Record<string, string | undefined>;
  const file = join(scratch, 'ledger.json');
  const taken = JSON.parse((await run(process.execPath, [launcher, 'db', 'backup', file], { env, cwd: scratch })).stdout);
  assert.equal(taken.schema, schemaVersion); assert.ok(taken.rows.work_items >= 2);
  const verified = JSON.parse((await run(process.execPath, [launcher, 'db', 'verify', file], { env, cwd: scratch })).stdout);
  assert.equal(verified.valid, true);
  const corrupted = join(scratch, 'corrupted.json');
  await writeFile(corrupted, (await readFile(file, 'utf8')).replace('"actor":"operator"', '"actor":"someone-else"'));
  await assert.rejects(run(process.execPath, [launcher, 'db', 'verify', corrupted], { env, cwd: scratch }), /digest does not match/);
  const target = { ...env, DATABASE_URL: url('cli_restored') };
  const restored = JSON.parse((await run(process.execPath, [launcher, 'db', 'restore', file], { env: target, cwd: scratch })).stdout);
  assert.deepEqual(restored.counts, await ledgerCounts(source.pool));
  const status = JSON.parse((await run(process.execPath, [launcher, 'db', 'status'], { env: target, cwd: scratch })).stdout);
  assert.equal(status.schema, schemaVersion); assert.deepEqual(status.counts, restored.counts);
  await assert.rejects(run(process.execPath, [launcher, 'db', 'restore', file], { env: target, cwd: scratch }), /Restore requires an empty database/);
  await assert.rejects(run(process.execPath, [launcher, 'db', 'status'], { env: { ...env, DATABASE_URL: undefined }, cwd: scratch }), /Set DATABASE_URL/);
  await source.close();
});

test('db fence ends every open writer and leaves the database read-only for new sessions, still backed up, until --release', async () => {
  const store = new Store(url('fenced')); await store.init();
  await populate(store);
  await store.close();
  const { default: pgModule } = await import('pg');
  const write = (pool: import('pg').Pool) => pool.query(`INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,'old-server','test.fence','{}')`);
  // The old server: a session that is open when the migration fences the database.
  const writer = new pgModule.Client({ connectionString: url('fenced') });
  writer.on('error', () => {});
  await writer.connect();
  await writer.query(`INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,'old-server','test.fence','{}')`);
  const launcher = resolve('bin/graphyard.mjs');
  const env = { ...process.env, DATABASE_URL: url('fenced'), GRAPHYARD_URL: undefined, GRAPHYARD_TOKEN: undefined } as Record<string, string | undefined>;
  const fenced = JSON.parse((await run(process.execPath, [launcher, 'db', 'fence'], { env, cwd: scratch })).stdout);
  assert.deepEqual({ fenced: fenced.fenced, readOnly: fenced.readOnlyForNewSessions }, { fenced: true, readOnly: true });
  assert.ok(fenced.ended >= 1, 'the open writer session was ended');
  await assert.rejects(writer.query('SELECT 1'), 'the old writer lost its session');
  await writer.end().catch(() => {});
  // A reconnecting writer is read-only: its write fails instead of landing after the backup.
  const reconnected = new Store(url('fenced'));
  await assert.rejects(write(reconnected.pool), /read-only transaction/);
  const before = (await ledgerCounts(reconnected.pool)).events;
  await reconnected.close();
  // The backup still runs (a read-only snapshot) and a second fence is harmless.
  const file = join(scratch, 'fenced.json');
  assert.equal(JSON.parse((await run(process.execPath, [launcher, 'db', 'backup', file], { env, cwd: scratch })).stdout).rows.events, before);
  assert.equal(JSON.parse((await run(process.execPath, [launcher, 'db', 'fence'], { env, cwd: scratch })).stdout).fenced, true);
  // An abandoned migration lifts the fence.
  const released = JSON.parse((await run(process.execPath, [launcher, 'db', 'fence', '--release'], { env, cwd: scratch })).stdout);
  assert.deepEqual({ fenced: released.fenced, readOnly: released.readOnlyForNewSessions }, { fenced: false, readOnly: false });
  const writable = new Store(url('fenced'));
  await write(writable.pool);
  await writable.close();
});

test('previous-generation backups verify and restore while retired tables stay absent', async () => {
  const source = new Store(url('source'));
  const target = new Store(url('retired')); await target.init();
  try {
    const current = await createBackup(source.pool);
    const observationId = id();
    const retired = [
      { name: 'merger_default_pin', rows: [{ id: true, pinned: false, at: current.takenAt }] },
      { name: 'production_observations', rows: [{ id: observationId, provider: 'test', deployment_id: 'old-deploy', status: 'succeeded', kind: 'deployment', deployed_at: current.takenAt, observed_at: current.takenAt, deployed_at_repository: current.takenAt, deployed_at_repository_max: current.takenAt, clock_offset_min_ms: 0, clock_offset_max_ms: 0, commit_sha: sha, artifact_digest: null, source_url: 'https://example.test/deploy', producer: 'observer', document: {} }] },
      { name: 'production_observation_merges', rows: [{ observation_id: observationId, merge_sha: sha, deployed_at: current.takenAt, status: 'succeeded', kind: 'deployment', deployed_at_repository: current.takenAt, deployed_at_repository_max: current.takenAt }] },
    ];
    const body = { ...current, schemaVersion: schemaVersion - 1, tables: [...current.tables, ...retired] };
    const previous = { ...body, digest: backupDigest(body) };
    assert.equal(verifyBackup(previous).schemaVersion, schemaVersion - 1);
    const tampered = structuredClone(verifyBackup(previous));
    tampered.tables.at(-1)!.rows[0].merge_sha = base;
    assert.throws(() => verifyBackup(tampered), /digest does not match/);
    assert.throws(() => verifyBackup({ ...previous, tables: [...previous.tables, { name: 'unknown_table', rows: [] }] }));
    const result = await restoreBackup(target.pool, previous);
    assert.deepEqual(result.tablesRetired, retired.map(table => table.name));
    assert.deepEqual(await snapshot(target), await snapshot(source));
    assert.deepEqual(await ledgerCounts(target.pool), await ledgerCounts(source.pool));
    for (const table of retired) {
      assert.equal((await target.pool.query('SELECT to_regclass($1) AS name', [table.name])).rows[0].name, null);
    }
    const exported = await createBackup(target.pool);
    assert.ok(exported.tables.every(table => !result.tablesRetired.includes(table.name)));
  } finally { await source.close(); await target.close(); }
});
