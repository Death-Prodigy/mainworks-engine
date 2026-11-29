import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { verifyBackupFile } from '../src/backup.js';
import { freePort } from '../src/cli/test-isolation.js';
import { liveEffects, runUpgrade, schemaAt, upgradeFailure, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import type { InstallRecord } from '../src/install/secrets.js';
import { checkoutRelease, schemaVersion } from '../src/release.js';
import { Store } from '../src/store.js';
import { databaseUrl } from './helpers/postgres.js';
import { git as gitIn, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repositoryRoot = new URL('..', import.meta.url).pathname;
const lineage = 'src/store/schema-lineage.ts';
const now = new Date(0).toISOString();
const localRecord = {
  version: 1, installId: 'acme-app', repository: 'acme/app', provider: 'local', baseBranch: 'main',
  reviewPolicy: 'agent', principals: [], noGithubApp: true,
  deployment: { local: true, port: 4999, image: null }, createdAt: now, updatedAt: now,
} as unknown as InstallRecord;

/** Find a revision at least `generationsBehind` schema generations behind `newer` (falling back to any older generation). */
function olderGenerationRevision(repo: string, newer: string, generationsBehind: number): { revision: string; schema: number } {
  const generation = (revision: string) => {
    try { return schemaAt(gitIn(repo, 'show', `${revision}:${lineage}`)); } catch { return null; }
  };
  const newest = generation(newer);
  if (newest === null) throw new Error(`${newer} has no ${lineage}`);
  const target = Math.max(1, newest - generationsBehind);
  let fallback: { revision: string; schema: number } | null = null;
  for (const commit of gitIn(repo, 'log', '--format=%H', newer, '--', lineage).split('\n').filter(Boolean)) {
    const parentSchema = generation(`${commit}^`);
    if (parentSchema === null || parentSchema >= newest) continue;
    const revision = gitIn(repo, 'rev-parse', `${commit}^`);
    if (parentSchema <= target) return { revision, schema: parentSchema };
    if (!fallback || parentSchema < fallback.schema) fallback = { revision, schema: parentSchema };
  }
  if (fallback) return fallback;
  throw new Error(`no revision before ${newer} holds a generation older than ${newest}`);
}

async function checkoutAt(commit: string, label: string) {
  const { root, git } = await gitRepo({ label });
  const objects = gitIn(repositoryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  await writeFile(join(root, '.git/objects/info/alternates'), `${join(objects, 'objects')}\n`);
  git('checkout', '--quiet', '--detach', commit);
  let modules = repositoryRoot;
  while (!existsSync(join(modules, 'node_modules'))) modules = dirname(modules);
  await symlink(join(modules, 'node_modules'), join(root, 'node_modules'));
  await writeFile(join(root, '.git/info/exclude'), 'node_modules\n');
  return root;
}

const cliRun = (root: string, dbUrl: string, ...args: string[]) =>
  execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 64_000_000,
    env: { ...process.env, DATABASE_URL: dbUrl },
  });

const schemaOf = async (dbUrl: string) => {
  const store = new Store(dbUrl);
  try { return await store.schema(); } finally { await store.close(); }
};

test('integration:upgrade-across-schema-generations — upgrade from an older schema generation backs up, migrates, restarts, and answers /healthz at the target generation', async () => {
  const newer = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  const older = olderGenerationRevision(repositoryRoot, newer, 4);
  assert.ok(older.schema <= schemaVersion - 2, `older generation ${older.schema} is multiple generations behind ${schemaVersion}`);

  const oldRoot = await checkoutAt(older.revision, 'upgrade-gen-old');
  // CLI checkout already holds the newer release while the database is still at the older generation
  // (the exact failure mode when an install falls behind and runs the newest CLI to upgrade).
  const cliRoot = await checkoutAt(newer, 'upgrade-gen-cli');
  const dbUrl = await databaseUrl('upgrade-across-gen');
  const directory = await temporaryDirectory('upgrade-across-gen');
  const backupFile = join(directory, 'backups', 'before.json');
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;

  const serve = async (root: string, commit: string) => {
    if (server && server.exitCode === null) await new Promise(resolve => { server!.once('exit', resolve); server!.kill(); });
    const { DATABASE_URL: _d, GRAPHYARD_VERSION: _v, GRAPHYARD_BUILD_REVISION: _r, GRAPHYARD_BUILD_SHA: _s, ...host } = process.env;
    server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: root, stdio: 'ignore',
      env: {
        ...host, DATABASE_URL: dbUrl, HOST: '127.0.0.1', PORT: String(port),
        GRAPHYARD_VERSION: `unreleased ${commit.slice(0, 12)}`, GRAPHYARD_BUILD_REVISION: commit,
        GRAPHYARD_PRINCIPALS: JSON.stringify([{ id: 'admin', role: 'admin', token: 'a'.repeat(32) }]),
      },
    });
    for (let attempt = 0; attempt < 600; attempt++) {
      try {
        const body = await (await fetch(`${url}/healthz`)).json() as { commit?: string };
        if (body.commit === commit) return;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`the server never answered /healthz at ${commit}`);
  };

  try {
    // 1. Build the database at the older generation and seed a ledger row.
    cliRun(oldRoot, dbUrl, 'db', 'migrate');
    assert.equal(await schemaOf(dbUrl), older.schema, 'database starts at the older schema generation');
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    try {
      await client.query(`INSERT INTO events(actor, kind, payload) VALUES('seed', 'test.across-gen', '{"marker":"kept"}')`);
    } finally { await client.end(); }

    await serve(oldRoot, older.revision);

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
        if (step.id === 'redeploy') return serve(repositoryRoot, newer);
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
    const running = server as ChildProcess | null;
    if (running && running.exitCode === null) await new Promise(resolve => { running.once('exit', resolve); running.kill(); });
  }
});

test('integration:upgrade-across-schema-generations — restoring the backup with the rollback command restores the recorded older schema generation', async () => {
  const newer = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  const older = olderGenerationRevision(repositoryRoot, newer, 4);
  const oldRoot = await checkoutAt(older.revision, 'upgrade-gen-rollback-old');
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
  const restoreRoot = await checkoutAt(namedRevision, 'upgrade-gen-rollback-named');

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
