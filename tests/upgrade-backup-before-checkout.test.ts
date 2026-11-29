import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { writeBackupFile } from '../src/backup.js';
import { freePort } from '../src/cli/test-isolation.js';
import { liveEffects, runUpgrade, upgradeFailure, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import type { InstallRecord } from '../src/install/secrets.js';
import { checkoutRelease, schemaVersion } from '../src/release.js';
import { Store, advisoryLocks } from '../src/store.js';
import { databaseUrl } from './helpers/postgres.js';
import { releaseBeforeNewestGeneration } from './helpers/release-before-newest-generation.js';
import { git as gitIn, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';

// GY-3538: `mainworks upgrade` backs up the database with the running release's CLI before it moves
// the checkout, so a target at a newer schema generation never runs the backup against the older database.
const repositoryRoot = new URL('..', import.meta.url).pathname;
const now = new Date(0).toISOString();
const localRecord = { version: 1, installId: 'acme-app', repository: 'acme/app', provider: 'local', baseBranch: 'main', reviewPolicy: 'agent', principals: [], noGithubApp: true,
  deployment: { local: true, port: 4999, image: null }, createdAt: now, updatedAt: now } as unknown as InstallRecord;

/** One release-lineage lookup, reused across both concurrent tests on the shared Postgres cluster. */
let newer: string, previous: string, objectsDir: string, nodeModules: string;
const execFileAsync = promisify(execFile);

async function cliCheckout(label: string) {
  const { root } = await gitRepo({ label });
  await writeFile(join(root, '.git/objects/info/alternates'), `${objectsDir}\n`);
  await execFileAsync('git', ['-C', root, 'checkout', '--quiet', '--detach', previous]);
  await symlink(nodeModules, join(root, 'node_modules'));
  await writeFile(join(root, '.git/info/exclude'), 'node_modules\n');
  return root;
}

before(() => {
  process.env.NODE_COMPILE_CACHE ??= join(tmpdir(), 'node-compile-cache');
  objectsDir = join(gitIn(repositoryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'objects');
  newer = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  let modules = repositoryRoot;
  while (!existsSync(join(modules, 'node_modules'))) modules = dirname(modules);
  nodeModules = join(modules, 'node_modules');
  previous = releaseBeforeNewestGeneration(repositoryRoot, newer);
});

const cliRun = async (root: string, dbUrl: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
  (await execFileAsync(process.execPath, root === repositoryRoot ? [join(root, 'bin/graphyard.mjs'), ...args] : ['--import', 'tsx', 'src/cli.ts', ...args],
    { cwd: root, encoding: 'utf8', maxBuffer: 64_000_000, env: { ...process.env, DATABASE_URL: dbUrl, ...extraEnv } })).stdout;
const schemaOf = async (url: string) => { const store = new Store(url); try { return await store.schema(); } finally { await store.close(); } };

const inputsFor = (cliRoot: string, target: string, dbUrl: string, backupFile: string, schema: number, url = 'http://127.0.0.1:4999'): UpgradeInputs => ({
  cliRoot, repoRoot: cliRoot, current: checkoutRelease(cliRoot), target: { version: `unreleased ${target.slice(0, 12)}`, revision: target, schema: schema + 1 },
  databaseSchema: schema, install: localRecord, url, backupFile, cliChanges: [], databaseUrl: dbUrl });

describe('upgrade-backup-before-checkout', { concurrency: 2 }, () => {
  // Test 1 mutates NODE_OPTIONS around its 64 MB heap-capped backup; wait until test 2's tsx backup has finished so it never inherits the 64 MB cap.
  let markE2eBackupDone!: () => void;
  const e2eBackupDone = new Promise<void>(resolve => { markE2eBackupDone = resolve; });

  test('integration:upgrade-backup-before-checkout — the backup runs first, on the running release\'s code against its own schema generation; it streams a ledger larger than its heap with no statement timeout and db verify and restore accept it; a failed backup changes nothing and names its cause in one line', async () => {
    const directory = await temporaryDirectory('upgrade-backup');
    const largeRows = 700;
    // Run the previous->newer upgrade checks alongside preparing, lock-checking and seeding the current-generation large ledger.
    const [[, schema], [current, restored]] = await Promise.all([
      (async () => {
        const [url, root] = await Promise.all([databaseUrl('upgrade-backup'), cliCheckout('upgrade-backup-cli')]);
        await cliRun(root, url, ['db', 'migrate']);
        const currentSchema = await schemaOf(url);
        const inputs = inputsFor(root, newer, url, join(directory, 'backups', 'before.json'), currentSchema);
        const plan = upgradePlan(inputs);
        assert.deepEqual(plan.steps.map(step => step.id), ['backup', 'checkout', 'npm-ci', 'redeploy', 'restart', 'refresh', 'health'], 'the backup precedes the checkout move');

        const live = liveEffects(inputs, join(directory, 'upgrade.json'));
        const seen: string[] = [];
        const result = await runUpgrade(plan, { record: live.record, async run(step) {
          seen.push(`${step.id}@${checkoutRelease(root).revision}`);
          if (step.id === 'backup' || step.id === 'checkout') await live.run(step);
        } });
        assert.deepEqual(result, { ok: true, steps: plan.steps.map(step => step.id) }, 'an upgrade from generation N to N+1 completes every step');
        assert.equal(seen[0], `backup@${previous}`, 'the backup ran while the checkout still held the running release');
        assert.equal(JSON.parse(readFileSync(inputs.backupFile, 'utf8')).schemaVersion, currentSchema, 'the backup carries the database\'s own generation');
        assert.equal(checkoutRelease(root).revision, newer, 'the checkout moved after the backup');

        // A failed backup: nothing after it runs, the checkout stays put, and the message is one line naming the cause.
        await execFileAsync('git', ['-C', root, 'checkout', '--quiet', '--detach', previous]);
        const dead = inputsFor(root, newer, 'postgres://graphyard:testing-only@127.0.0.1:1/graphyard', join(directory, 'backups', 'never.json'), currentSchema);
        const deadLive = liveEffects(dead, join(directory, 'upgrade.json'));
        const ran: string[] = [];
        const failed = await runUpgrade(upgradePlan(dead), { record: deadLive.record, async run(step) { ran.push(step.id); if (step.id === 'backup' || step.id === 'checkout') await deadLive.run(step); } });
        assert.deepEqual(ran, ['backup'], 'nothing runs after the failed backup');
        assert.equal(checkoutRelease(root).revision, previous, 'the CLI checkout is untouched');
        assert.ok(!existsSync(dead.backupFile));
        assert.ok(!failed.ok);
        const message = upgradeFailure(failed);
        assert.ok(!message.includes('\n'), `one line: ${message}`);
        assert.match(message, /^upgrade stopped at backup: \S.*; nothing was changed$/);
        return [url, currentSchema] as const;
      })(),
      (async () => {
        // The release under test, on a ledger with a large events table: the upgrade's backup streams it to
        // disk in a heap far smaller than the table, and db verify and db restore read the file back in the same heap.
        const [cur, res] = await Promise.all([databaseUrl('upgrade-current'), databaseUrl('upgrade-restored')]);
        const migrated = new Store(cur);
        try { await migrated.init(); } finally { await migrated.close(); }
        // The backup's queries run with no statement timeout, whatever the connection's: it waits past 200 ms for a restore's lock.
        const holder = new pg.Client({ connectionString: cur }), short = new pg.Pool({ connectionString: cur, statement_timeout: 200 });
        await holder.connect();
        try {
          await holder.query('SELECT pg_advisory_lock($1)', [advisoryLocks.backup]);
          const released = holder.query('SELECT pg_sleep(0.35), pg_advisory_unlock($1)', [advisoryLocks.backup]);
          assert.equal((await writeBackupFile(short, join(directory, 'waited.json'))).schema, schemaVersion);
          await released;
        } finally { await holder.end(); await short.end(); }
        const seeding = new pg.Client({ connectionString: cur });
        await seeding.connect();
        try { await seeding.query(`INSERT INTO events(actor,kind,payload) SELECT 'seed','test.large',jsonb_build_object('blob',repeat(md5(i::text),3200)) FROM generate_series(1,${largeRows}) i`); }
        finally { await seeding.end(); }
        return [cur, res] as const;
      })(),
    ]);
    assert.equal(schema + 1, schemaVersion);
    const large = { ...inputsFor(repositoryRoot, newer, current, join(directory, 'backups', 'large.json'), schema + 1), current: checkoutRelease(repositoryRoot) };
    // 64 MB heap bound (4x tighter than 256 MB) on a >70 MB ledger: still larger than the heap so buffering OOMs, in a fifth of the I/O.
    const heapCap = `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=64`.trim();
    await e2eBackupDone;
    await withEnv({ NODE_OPTIONS: heapCap }, async () => {
      await liveEffects(large, join(directory, 'upgrade.json')).run(upgradePlan(large).steps.find(step => step.id === 'backup')!);
    });
    assert.ok(statSync(large.backupFile).size > 70_000_000, 'the ledger is larger than the backup\'s heap');
    const [verifiedText, backText] = await Promise.all([
      cliRun(repositoryRoot, current, ['db', 'verify', large.backupFile], { NODE_OPTIONS: heapCap }),
      cliRun(repositoryRoot, restored, ['db', 'restore', large.backupFile], { NODE_OPTIONS: heapCap }),
    ]);
    const verified = JSON.parse(verifiedText), back = JSON.parse(backText);
    assert.equal(verified.valid, true); assert.equal(verified.rows.events, largeRows);
    assert.equal(back.counts.events, largeRows, 'the restore read the file back');
  });

  test('e2e:upgrade-backup-before-checkout — an install on schema N upgrades to a commit with schema N+1 and /healthz reports the new commit', async () => {
    const [dbUrl, root, port] = await Promise.all([databaseUrl('upgrade-e2e'), cliCheckout('upgrade-backup-e2e-cli'), freePort()]);
    const url = `http://127.0.0.1:${port}`;
    let server: ChildProcess | null = null;
    // The install's server, as its runtime starts it: the checkout's code on the install's database, which it migrates.
    const serve = async (commit: string) => {
      if (server && server.exitCode === null) await new Promise(resolve => { server!.once('exit', resolve); server!.kill(); });
      const { DATABASE_URL: _d, GRAPHYARD_VERSION: _v, GRAPHYARD_BUILD_REVISION: _r, GRAPHYARD_BUILD_SHA: _s, NODE_OPTIONS: _n, ...host } = process.env;
      const builtServer = join(repositoryRoot, 'dist/server.mjs');
      const serverArgs = commit === newer && existsSync(builtServer) ? [builtServer] : ['--import', 'tsx', 'src/server.ts'];
      server = spawn(process.execPath, serverArgs, { cwd: root, stdio: 'ignore',
        env: { ...host, DATABASE_URL: dbUrl, HOST: '127.0.0.1', PORT: String(port), GRAPHYARD_VERSION: `unreleased ${commit.slice(0, 12)}`, GRAPHYARD_BUILD_REVISION: commit,
          GRAPHYARD_PRINCIPALS: JSON.stringify([{ id: 'admin', role: 'admin', token: 'a'.repeat(32) }]) } });
      for (let attempt = 0; attempt < 600; attempt++) {
        try { const body = await (await fetch(`${url}/healthz`)).json() as { commit?: string }; if (body.commit === commit) return; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`the server never answered /healthz at ${commit}`);
    };
    try {
      await serve(previous);
      const schema = await schemaOf(dbUrl);
      const directory = await temporaryDirectory('upgrade-backup-e2e');
      const inputs = inputsFor(root, newer, dbUrl, join(directory, 'backups', 'before.json'), schema, url);
      const plan = upgradePlan(inputs);
      const live = liveEffects(inputs, join(directory, 'upgrade.json'));
      // The backup and checkout run as mainworks upgrade runs them; the redeploy restarts the server on the
      // checked-out code, which migrates the database. npm ci, the loop restart and the refresh need a
      // network or a host supervisor and change nothing /healthz serves.
      const result = await runUpgrade(plan, { record: live.record, async run(step) {
        if (step.id === 'backup') { try { return await live.run(step); } finally { markE2eBackupDone(); } }
        if (step.id === 'checkout') return live.run(step);
        if (step.id === 'redeploy') return serve(newer);
        if (step.id === 'health') assert.equal(((await (await fetch(`${url}/healthz`)).json()) as { commit?: string }).commit, newer, '/healthz reports the new commit');
      } });
      assert.deepEqual(result, { ok: true, steps: plan.steps.map(step => step.id) });
      assert.equal(JSON.parse(readFileSync(inputs.backupFile, 'utf8')).schemaVersion, schema, 'the backup was taken at generation N');
      assert.equal(await schemaOf(dbUrl), schema + 1, 'the new server migrated the database to generation N+1');
    } finally {
      markE2eBackupDone();
      const running = server as ChildProcess | null;
      if (running && running.exitCode === null) await new Promise(resolve => { running.once('exit', resolve); running.kill(); });
    }
  });
});
