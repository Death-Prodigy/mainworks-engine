import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { verifyBackupFile } from '../src/backup.js';
import { freePort } from '../src/cli/test-isolation.js';
import { liveEffects, renderPlan, runUpgrade, schemaAt, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import type { InstallRecord } from '../src/install/secrets.js';
import { until } from './helpers/until.js';
import { checkoutRelease, imageRepository, schemaVersion } from '../src/release.js';
import { Store } from '../src/store.js';
import { databaseUrl } from './helpers/postgres.js';
import { withEnv } from './helpers/env.js';
import { git as gitIn, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repositoryRoot = new URL('..', import.meta.url).pathname;
const lineage = 'src/store/schema-lineage.ts';
const now = new Date(0).toISOString();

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
  return { root, git };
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

function stopPid(pid: number) {
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

test('integration:upgrade-unreleased-local-install-end-to-end — upgrade from an older unreleased commit to a newer unreleased commit passes every step and serves the target commit', async () => {
  const head = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  const older = olderGenerationRevision(repositoryRoot, head, 4);
  assert.ok(older.schema <= schemaVersion - 2, `older generation ${older.schema} is multiple generations behind ${schemaVersion}`);

  const oldRoot = (await checkoutAt(older.revision, 'upgrade-unrel-old')).root;
  const { root: cliRoot, git: cliGit } = await checkoutAt(head, 'upgrade-unrel-cli');
  const directory = await temporaryDirectory('upgrade-unrel-state');
  const dbUrl = await databaseUrl('upgrade-unrel-e2e');
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const pidFile = join(directory, 'server.pid');
  const stepLog = join(directory, 'steps.jsonl');
  const shimScript = join(directory, 'standin-cli.mts');
  const tsxLoader = createRequire(join(repositoryRoot, 'package.json')).resolve('tsx');

  // Stand-in local install CLI: parses redeploy flags through the real installRequestFromArgs,
  // verifies the local image name, restarts the real server on --apply, and handles restart/refresh.
  await writeFile(shimScript, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const { installRequestFromArgs } = await import(pathToFileURL(${JSON.stringify(join(repositoryRoot, 'src/install/index.ts'))}).href);
const args = process.argv.slice(2);
const command = args[0];
const log = (entry: Record<string, unknown>) => appendFileSync(${JSON.stringify(stepLog)}, JSON.stringify(entry) + '\\n');

if (command === 'install') {
  const { values, request } = installRequestFromArgs(args.slice(1));
  log({ command: 'install', mode: values.plan ? 'plan' : values.apply ? 'apply' : 'other', image: request.image, sourceRoot: values['source-root'] });
  if (!request.image || !/^mainworks-local:[0-9a-f]{12}$/.test(request.image)) {
    throw new Error(\`Expected local per-commit image mainworks-local:<sha12>, got \${String(request.image)}\`);
  }
  if (values['source-root'] !== ${JSON.stringify(cliRoot)}) {
    throw new Error(\`Expected --source-root \${${JSON.stringify(cliRoot)}}, got \${String(values['source-root'])}\`);
  }
  if (values.apply) {
    if (existsSync(${JSON.stringify(pidFile)})) {
      const oldPid = Number(readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim());
      if (oldPid) {
        try { process.kill(oldPid, 'SIGTERM'); } catch {}
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          try { process.kill(oldPid, 0); } catch { break; }
          await new Promise(r => setTimeout(r, 50));
        }
      }
    }
    const targetCommit = process.env.UPGRADE_TARGET_COMMIT!;
    const { GRAPHYARD_VERSION: _v, GRAPHYARD_BUILD_REVISION: _r, GRAPHYARD_BUILD_SHA: _s, ...host } = process.env;
    const child = spawn(process.execPath, ['--import', ${JSON.stringify(tsxLoader)}, 'src/server.ts'], {
      cwd: ${JSON.stringify(repositoryRoot)},
      detached: true,
      stdio: 'ignore',
      env: {
        ...host,
        DATABASE_URL: ${JSON.stringify(dbUrl)},
        HOST: '127.0.0.1',
        PORT: ${JSON.stringify(String(port))},
        GRAPHYARD_VERSION: \`unreleased \${targetCommit.slice(0, 12)}\`,
        GRAPHYARD_BUILD_REVISION: targetCommit,
        GRAPHYARD_PRINCIPALS: JSON.stringify([{ id: 'admin', role: 'admin', token: 'a'.repeat(32) }]),
      },
    });
    child.unref();
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    for (let attempt = 0; attempt < 600; attempt++) {
      try {
        const body = await (await fetch(${JSON.stringify(`${url}/healthz`)})).json() as { commit?: string };
        if (body.commit === targetCommit) process.exit(0);
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(\`stand-in server never answered /healthz at \${targetCommit}\`);
  }
} else if (command === 'master' && args[1] === 'restart') {
  log({ command: 'master restart' });
} else if (command === 'init') {
  log({ command: 'init', args: args.slice(1) });
} else {
  throw new Error(\`Unexpected stand-in CLI command: \${args.join(' ')}\`);
}
`);

  // Create an unreleased commit on top of HEAD in cliRoot whose bin/graphyard.mjs runs the stand-in CLI.
  await writeFile(join(cliRoot, 'bin/graphyard.mjs'), `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const run = spawnSync(process.execPath, ['--import', ${JSON.stringify(tsxLoader)}, ${JSON.stringify(shimScript)}, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(run.status ?? 1);
`);
  cliGit('add', 'bin/graphyard.mjs');
  cliGit('commit', '--quiet', '-m', 'stand-in local install target');
  const newer = cliGit('rev-parse', 'HEAD');
  // Move cliRoot back to the older unreleased commit so upgrade performs the real checkout.
  cliGit('checkout', '--quiet', '--detach', older.revision);

  // Stand-in npm on PATH so the real npm-ci step command runs through the shell without network access.
  const binDir = join(directory, 'bin');
  await mkdir(binDir, { recursive: true });
  const npmShim = join(binDir, 'npm');
  await writeFile(npmShim, `#!/bin/sh
echo '{"command":"npm-ci","args":['"$(printf '"%s",' "$@" | sed 's/,$//')"']}' >> ${JSON.stringify(stepLog)}
exit 0
`);
  await chmod(npmShim, 0o755);

  const installRecord = {
    version: 1, installId: 'acme-app', repository: 'acme/app', provider: 'local', baseBranch: 'main',
    service: 'graphyard-acme-app', domain: null, reviewPolicy: 'agent', principals: [
      { id: 'acme-app-worker-1', role: 'worker', fingerprint: 'f'.repeat(12) },
    ],
    noGithubApp: true, deployment: { local: true, port, image: null }, createdAt: now, updatedAt: now,
  } as unknown as InstallRecord;

  const targetVersion = `unreleased ${newer.slice(0, 12)}`;
  const backupFile = join(directory, 'backups', `before-${targetVersion}-${Date.now()}.json`);

  // 1. Check plan for released vs unreleased target and quoting of arguments with spaces.
  const releasedPlan = upgradePlan({
    cliRoot, repoRoot: cliRoot,
    current: checkoutRelease(cliRoot),
    target: { version: '2026.10.17', revision: newer, schema: schemaVersion },
    databaseSchema: older.schema, install: installRecord, url, backupFile, cliChanges: [],
  });
  const releasedRedeploy = releasedPlan.steps.find(step => step.id === 'redeploy')!.command;
  assert.ok(releasedRedeploy.includes(`--image ${imageRepository}:2026.10.17`), `released target uses ghcr tag: ${releasedRedeploy}`);

  const spacedPlan = upgradePlan({
    cliRoot: '/tmp/dir with spaces', repoRoot: cliRoot,
    current: checkoutRelease(cliRoot),
    target: { version: targetVersion, revision: newer, schema: schemaVersion },
    databaseSchema: older.schema,
    install: { ...installRecord, service: 'server with space' } as unknown as InstallRecord,
    url, backupFile, cliChanges: [],
    image: 'custom label with space',
  });
  const spacedRendered = renderPlan(spacedPlan);
  assert.ok(spacedRendered.includes("'custom label with space'"), `spaced image argument is quoted: ${spacedRendered}`);
  assert.ok(spacedRendered.includes("'server with space'"), `spaced server-name argument is quoted: ${spacedRendered}`);
  assert.ok(spacedRendered.includes("'/tmp/dir with spaces'"), `spaced source-root argument is quoted: ${spacedRendered}`);
  assert.ok(spacedRendered.includes(`'${backupFile}'`), `spaced backupFile argument is quoted: ${spacedRendered}`);

  // 2. Seed older-generation database and start the server at the older unreleased commit.
  let initialServer: ChildProcess | null = null;
  try {
    cliRun(oldRoot, dbUrl, 'db', 'migrate');
    assert.equal(await schemaOf(dbUrl), older.schema, 'database starts at the older schema generation');
    const seed = new pg.Client({ connectionString: dbUrl });
    await seed.connect();
    try {
      await seed.query(`INSERT INTO events(actor, kind, payload) VALUES('seed', 'test.unreleased-e2e', '{"marker":"kept"}')`);
    } finally { await seed.end(); }

    const { DATABASE_URL: _d, GRAPHYARD_VERSION: _v, GRAPHYARD_BUILD_REVISION: _r, GRAPHYARD_BUILD_SHA: _s, ...host } = process.env;
    initialServer = spawn(process.execPath, ['--import', tsxLoader, 'src/server.ts'], {
      cwd: oldRoot, stdio: 'ignore',
      env: {
        ...host, DATABASE_URL: dbUrl, HOST: '127.0.0.1', PORT: String(port),
        GRAPHYARD_VERSION: `unreleased ${older.revision.slice(0, 12)}`, GRAPHYARD_BUILD_REVISION: older.revision,
        GRAPHYARD_PRINCIPALS: JSON.stringify([{ id: 'admin', role: 'admin', token: 'a'.repeat(32) }]),
      },
    });
    await writeFile(pidFile, String(initialServer.pid));
    await until(async () => {
      try {
        const body = await (await fetch(`${url}/healthz`, { headers: { connection: 'close' } })).json() as { commit?: string };
        return body.commit === older.revision;
      } catch { return false; }
    }, `the server answers /healthz at ${older.revision}`, 60_000, 100);

    // 3. Plan and run the full upgrade through liveEffects with no stubbed steps.
    const inputs: UpgradeInputs = {
      cliRoot, repoRoot: cliRoot,
      current: checkoutRelease(cliRoot),
      target: { version: targetVersion, revision: newer, schema: schemaVersion },
      databaseSchema: older.schema, install: installRecord, url, backupFile, cliChanges: [], databaseUrl: dbUrl,
    };
    const plan = upgradePlan(inputs);
    const redeployCommand = plan.steps.find(step => step.id === 'redeploy')!.command;
    assert.ok(redeployCommand.includes(`--image mainworks-local:${newer.slice(0, 12)}`), `unreleased target uses local per-commit image: ${redeployCommand}`);
    assert.ok(!redeployCommand.includes(`${imageRepository}:unreleased`), `unreleased target never uses ghcr tag with version label: ${redeployCommand}`);

    const result = await withEnv({ PATH: `${binDir}:${process.env.PATH ?? ''}`, UPGRADE_TARGET_COMMIT: newer }, () =>
      runUpgrade(plan, liveEffects(inputs, join(directory, 'upgrade.json'))));
    assert.deepEqual(result, { ok: true, steps: ['backup', 'checkout', 'npm-ci', 'redeploy', 'restart', 'refresh', 'health'] });

    // 4. Verify every step executed, backup captured the older generation, DB migrated, and healthz serves the target commit.
    const logged = (await readFile(stepLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(logged.some(entry => entry.command === 'npm-ci'), 'npm-ci ran');
    assert.ok(logged.some(entry => entry.command === 'install' && entry.mode === 'plan' && entry.image === `mainworks-local:${newer.slice(0, 12)}`), 'redeploy --plan ran with local image');
    assert.ok(logged.some(entry => entry.command === 'install' && entry.mode === 'apply' && entry.image === `mainworks-local:${newer.slice(0, 12)}`), 'redeploy --apply ran with local image');
    assert.ok(logged.some(entry => entry.command === 'master restart'), 'restart ran');
    assert.ok(logged.some(entry => entry.command === 'init' && Array.isArray(entry.args) && entry.args.includes('--scan') && !entry.args.includes('--apply')), 'refresh --scan ran');
    assert.ok(logged.some(entry => entry.command === 'init' && Array.isArray(entry.args) && entry.args.includes('--apply')), 'refresh --apply ran');

    assert.equal(cliGit('rev-parse', 'HEAD'), newer, 'checkout moved to target commit');
    assert.equal((await verifyBackupFile(backupFile)).schemaVersion, older.schema, 'backup recorded the older schema generation');
    assert.equal(await schemaOf(dbUrl), schemaVersion, 'database migrated to the target schema generation');

    const health = await (await fetch(`${url}/healthz?strict`)).json() as { ok?: boolean; healthy?: boolean; version?: string; commit?: string; schema?: number };
    assert.equal(health.ok, true);
    assert.equal(health.healthy, true);
    assert.equal(health.version, targetVersion);
    assert.equal(health.commit, newer);
    assert.equal(health.schema, schemaVersion);

    const check = new pg.Client({ connectionString: dbUrl });
    await check.connect();
    try {
      const rows = (await check.query(`SELECT payload FROM events WHERE kind = 'test.unreleased-e2e'`)).rows;
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].payload, { marker: 'kept' });
    } finally { await check.end(); }
  } finally {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (pid) stopPid(pid);
    }
    if (initialServer?.pid && initialServer.exitCode === null) stopPid(initialServer.pid);
  }
});
