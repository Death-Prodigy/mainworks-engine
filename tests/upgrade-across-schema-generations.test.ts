import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { verifyBackupFile } from '../src/backup.js';
import { freePort } from '../src/cli/test-isolation.js';
import { liveEffects, runUpgrade, upgradeFailure, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import { checkoutRelease, schemaVersion } from '../src/release.js';
import { Store } from '../src/store.js';
import { databaseUrl } from './helpers/postgres.js';
import { git as gitIn } from './helpers/git-repo.js';
import { cliCheckout, cliRun, localRecord, olderGenerationRevision, repositoryRoot, schemaOf, checkoutServer } from './helpers/cli-checkout.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('integration:upgrade-across-schema-generations — upgrade from an older schema generation backs up, migrates, restarts, and answers /healthz at the target generation', async () => {
  const newer = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  const older = olderGenerationRevision(repositoryRoot, newer, 4);
  assert.ok(older.schema <= schemaVersion - 2, `older generation ${older.schema} is multiple generations behind ${schemaVersion}`);

  const oldRoot = (await cliCheckout(older.revision, 'upgrade-gen-old')).root;
  // CLI checkout already holds the newer release while the database is still at the older generation
  // (the exact failure mode when an install falls behind and runs the newest CLI to upgrade).
  const cliRoot = (await cliCheckout(newer, 'upgrade-gen-cli')).root;
  const dbUrl = await databaseUrl('upgrade-across-gen');
  const directory = await temporaryDirectory('upgrade-across-gen');
  const backupFile = join(directory, 'backups', 'before.json');
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const { serve, stop } = checkoutServer(port);

  try {
    // 1. Build the database at the older generation and seed a ledger row.
    cliRun(oldRoot, dbUrl, 'db', 'migrate');
    assert.equal(await schemaOf(dbUrl), older.schema, 'database starts at the older schema generation');
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    try {
      await client.query(`INSERT INTO events(actor, kind, payload) VALUES('seed', 'test.across-gen', '{"marker":"kept"}')`);
    } finally { await client.end(); }

    await serve(oldRoot, older.revision, dbUrl);

    // 2. Plan and run the upgrade from older.schema to schemaVersion.
    const inputs: UpgradeInputs = {
      cliRoot, repoRoot: cliRoot,
      current: checkoutRelease(cliRoot),
      target: { version: `unreleased ${newer.slice(0, 12)}`, revision: newer, schema: schemaVersion },
      databaseSchema: older.schema, install: localRecord, url, backupFile, cliChanges: [], databaseUrl: dbUrl,
    };
    const plan = upgradePlan(inputs);
    const live = liveEffects(inputs, join(directory, 'upgrade.json'));

    const result = await runUpgrade(plan, {
      record: live.record,
      async run(step) {
        if (step.id === 'backup' || step.id === 'checkout') return live.run(step);
        if (step.id === 'redeploy') return serve(repositoryRoot, newer, dbUrl);
        if (step.id === 'health') return live.run(step);
      },
    });

    assert.deepEqual(result, { ok: true, steps: plan.steps.map(step => step.id) }, 'backup, migrate, restart, and healthz succeed');
    const verified = await verifyBackupFile(backupFile);
    assert.equal(verified.schemaVersion, older.schema, 'the backup recorded the database\'s older generation');
    assert.equal(JSON.parse(readFileSync(backupFile, 'utf8')).schemaVersion, older.schema);
    assert.equal(await schemaOf(dbUrl), schemaVersion, 'the redeploy migrated the database to the target generation');

    const health = await (await fetch(`${url}/healthz`)).json() as { ok?: boolean; healthy?: boolean; commit?: string; schema?: number };
    assert.equal(health.ok, true);
    assert.equal(health.healthy, true);
    assert.equal(health.commit, newer);
    assert.equal(health.schema, schemaVersion);

    const check = new pg.Client({ connectionString: dbUrl });
    await check.connect();
    try {
      const rows = (await check.query(`SELECT payload FROM events WHERE kind = 'test.across-gen'`)).rows;
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].payload, { marker: 'kept' });
    } finally { await check.end(); }
  } finally {
    await stop();
  }
});

test('integration:upgrade-across-schema-generations — restoring the backup with the rollback command restores the recorded older schema generation', async () => {
  const newer = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  const older = olderGenerationRevision(repositoryRoot, newer, 4);
  const oldRoot = (await cliCheckout(older.revision, 'upgrade-gen-rollback-old')).root;
  const sourceUrl = await databaseUrl('upgrade-gen-rollback-src');
  const restoredUrl = await databaseUrl('upgrade-gen-rollback-dst');
  const directory = await temporaryDirectory('upgrade-gen-rollback');
  const backupFile = join(directory, 'backups', 'before.json');

  // Build an older-generation database, seed a row, and back it up through the newer CLI's upgrade backup step.
  cliRun(oldRoot, sourceUrl, 'db', 'migrate');
  assert.equal(await schemaOf(sourceUrl), older.schema);
  const seed = new pg.Client({ connectionString: sourceUrl });
  await seed.connect();
  try {
    await seed.query(`INSERT INTO events(actor, kind, payload) VALUES('seed', 'test.rollback-gen', '{"marker":"restored"}')`);
  } finally { await seed.end(); }

  const current = checkoutRelease(repositoryRoot);
  const inputs: UpgradeInputs = {
    cliRoot: repositoryRoot, repoRoot: repositoryRoot,
    current,
    target: { version: `unreleased ${newer.slice(0, 12)}`, revision: newer, schema: schemaVersion },
    databaseSchema: older.schema, install: localRecord, url: 'http://127.0.0.1:4999',
    backupFile, cliChanges: [], databaseUrl: sourceUrl,
  };
  const plan = upgradePlan(inputs);
  const match = /migrated by ([^\s]+(?: [0-9a-f]{7,40})?) before rolling back/.exec(plan.rollforward ?? '');
  assert.ok(match, `rollforward names the restore release: ${plan.rollforward}`);
  const namedRelease = match[1];
  assert.notEqual(namedRelease, current.version, 'rollforward must not name the newer CLI checkout release when the database is behind');
  assert.ok(!plan.rollback.includes(current.revision), 'rollback must not return to the newer CLI checkout release when the database is behind');

  const namedRevision = namedRelease.startsWith('unreleased ')
    ? gitIn(repositoryRoot, 'rev-parse', `${namedRelease.slice('unreleased '.length)}^{commit}`)
    : gitIn(repositoryRoot, 'rev-parse', `refs/tags/${namedRelease}^{commit}`);
  const restoreRoot = (await cliCheckout(namedRevision, 'upgrade-gen-rollback-named')).root;

  await liveEffects(inputs, join(directory, 'upgrade.json')).run(plan.steps.find(step => step.id === 'backup')!);
  assert.equal((await verifyBackupFile(backupFile)).schemaVersion, older.schema);

  // Restore into an empty database using the release named by the rollback/rollforward instruction.
  const restored = JSON.parse(cliRun(restoreRoot, restoredUrl, 'db', 'restore', backupFile));
  assert.equal(restored.fromSchema, older.schema);
  assert.equal(restored.toSchema, older.schema);
  assert.equal(await schemaOf(restoredUrl), older.schema, 'restored database is at the older schema generation recorded in the backup');

  const check = new pg.Client({ connectionString: restoredUrl });
  await check.connect();
  try {
    const rows = (await check.query(`SELECT payload FROM events WHERE kind = 'test.rollback-gen'`)).rows;
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].payload, { marker: 'restored' });
  } finally { await check.end(); }
});

test('integration:upgrade-across-schema-generations — upgrade refuses a database whose schema generation is newer than the target, in one line', async () => {
  const newer = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  const directory = await temporaryDirectory('upgrade-gen-newer');
  const futureSchema = schemaVersion + 1;

  // 1. upgradePlan refuses a database newer than the target in one line.
  const planInputs: UpgradeInputs = {
    cliRoot: repositoryRoot, repoRoot: repositoryRoot,
    current: checkoutRelease(repositoryRoot),
    target: { version: `unreleased ${newer.slice(0, 12)}`, revision: newer, schema: schemaVersion },
    databaseSchema: futureSchema, install: localRecord, url: 'http://127.0.0.1:4999',
    backupFile: join(directory, 'backups', 'never.json'), cliChanges: [],
  };
  assert.throws(
    () => upgradePlan(planInputs),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes('\n'), `expected one line, got: ${error.message}`);
      assert.match(error.message, new RegExp(`older than the database's \\(${futureSchema}\\)`));
      return true;
    },
  );

  // 2. Even if target.schema is unknown, the backup step refuses a database newer than this release in one line.
  const dbUrl = await databaseUrl('upgrade-gen-future');
  const store = new Store(dbUrl);
  try {
    await store.init();
    await store.pool.query("INSERT INTO graphyard_schema(version, graphyard_version) VALUES($1, '9.9.9')", [futureSchema]);
  } finally { await store.close(); }

  const backupInputs: UpgradeInputs = {
    ...planInputs,
    target: { version: `unreleased ${newer.slice(0, 12)}`, revision: newer, schema: null },
    databaseUrl: dbUrl,
  };
  const live = liveEffects(backupInputs, join(directory, 'upgrade.json'));
  const result = await runUpgrade(upgradePlan(backupInputs), {
    record: live.record,
    run: step => step.id === 'backup' ? live.run(step) : Promise.resolve(),
  });
  assert.equal(result.ok, false);
  const message = upgradeFailure(result);
  assert.ok(!message.includes('\n'), `expected one line, got: ${message}`);
  assert.match(message, /newer than this release supports/);
  assert.ok(!existsSync(backupInputs.backupFile), 'nothing was written when backup refused');
});
