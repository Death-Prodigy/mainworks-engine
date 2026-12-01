import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { deployEnvFile, deployProject } from '../src/deploy-commands.js';
import { setting } from '../src/setting.js';
import { listen } from './helpers/http-server.js';
import type { ChildRun } from '../src/child-runner.js';
import { readHostReadings, readTailnetPeers, tailnetPeersFile } from '../src/hosts.js';
import { templateCluster } from '../src/e2e/warm-postgres.js';
import { reserveTestPorts } from '../src/cli/test-isolation.js';
import { writeUserLauncher } from '../src/install/cli-release.js';
import { changedDeclarations, changedExports, dependencyMap, listTestFiles, selectAffected } from '../scripts/ci-tests.mjs';
import { git, gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';

// GY-3573: every setting reads MAINWORKS_X before GRAPHYARD_X through one helper.

const exec = promisify(execFile);
const repository = fileURLToPath(new URL('..', import.meta.url));
const cli = join(repository, 'bin', 'graphyard.mjs');
const token = (tag: string) => tag.repeat(40);

test('e2e:mainworks-settings-fallback — only MAINWORKS_URL and only GRAPHYARD_URL reach the same control plane, the new name winning when both are set', async () => {
  const seen: string[] = [];
  const { url, close } = await listen((request, response) => {
    seen.push(String(request.headers.authorization));
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/healthz') return response.end(JSON.stringify({ ok: true }));
    if (request.url === '/api/work/GY-1') return response.end(JSON.stringify({ id: 'work-1', key: 'GY-1', epoch: 1, stage: 'build' }));
    response.statusCode = 404; response.end(JSON.stringify({ error: 'Not found' }));
  });
  const base = await temporaryDirectory('mainworks-settings');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GRAPHYARD_|MAINWORKS_)/.test(name)));
  const outside = join(base, 'outside'), home = join(base, 'home');
  await mkdir(outside); await mkdir(home);
  const status = (cwd: string, env: Record<string, string>) =>
    exec(process.execPath, [cli, 'status', 'GY-1', '--json'], { cwd, env: { ...clean, HOME: home, ...env } })
      .then(r => ({ code: 0, ...r }), (error: any) => ({ code: error.code as number, stdout: String(error.stdout), stderr: String(error.stderr) }));
  try {
    const byNew = await status(outside, { MAINWORKS_URL: url, MAINWORKS_TOKEN: token('m') });
    assert.equal(byNew.code, 0, `status with only MAINWORKS_URL succeeds: ${byNew.stderr}`);
    const byOld = await status(outside, { GRAPHYARD_URL: url, GRAPHYARD_TOKEN: token('g') });
    assert.equal(byOld.code, 0, `status with only GRAPHYARD_URL succeeds: ${byOld.stderr}`);
    assert.deepEqual(JSON.parse(byNew.stdout), JSON.parse(byOld.stdout));
    assert.ok(seen.includes(`Bearer ${token('m')}`) && seen.includes(`Bearer ${token('g')}`), 'both runs reached the same control plane');

    const both = await status(outside, { MAINWORKS_URL: url, GRAPHYARD_URL: 'http://127.0.0.1:9', MAINWORKS_TOKEN: token('b'), GRAPHYARD_TOKEN: token('x') });
    assert.equal(both.code, 0, `the MAINWORKS_ names win when both are set: ${both.stderr}`);
    assert.ok(seen.includes(`Bearer ${token('b')}`) && !seen.includes(`Bearer ${token('x')}`));

    // MAINWORKS_* settings that arrive through the checkout's .env are honoured too.
    const dotenv = join(base, 'dotenv'); await mkdir(dotenv);
    await writeFile(join(dotenv, '.env'), `MAINWORKS_URL=${url}\nMAINWORKS_TOKEN=${token('e')}\n`);
    const byEnvFile = await status(dotenv, {});
    assert.equal(byEnvFile.code, 0, `status with MAINWORKS_URL only in .env succeeds: ${byEnvFile.stderr}`);
    assert.ok(seen.includes(`Bearer ${token('e')}`), 'the .env MAINWORKS_TOKEN reached the control plane');

    // The one helper: the new name first, either prefix accepted, the environment only read.
    const env = { MAINWORKS_PROBE: 'new', GRAPHYARD_PROBE: 'old', GRAPHYARD_ONLY: 'old' };
    assert.equal(setting('PROBE', env), 'new');
    assert.equal(setting('GRAPHYARD_PROBE', env), 'new');
    assert.equal(setting('ONLY', env), 'old');
    assert.deepEqual(env, { MAINWORKS_PROBE: 'new', GRAPHYARD_PROBE: 'old', GRAPHYARD_ONLY: 'old' });

    // Every GRAPHYARD_* read in the CLI, loop and server goes through that helper: no direct read is left in src/.
    const direct = /(?:\benv|environment|variables|process\.env)\??\.(?:\[['"])?GRAPHYARD_[A-Z0-9_]+/;
    const sources = (await readdir(join(repository, 'src'), { recursive: true })).filter(file => /\.tsx?$/.test(file) && file !== 'setting.ts');
    const reads: string[] = [];
    for (const file of sources) (await readFile(join(repository, 'src', file), 'utf8')).split('\n').forEach((line, index) => {
      if (direct.test(line) && !/^\s*(\*|\/\/)/.test(line) && !/GRAPHYARD_[A-Z0-9_]+\s*=[^=]|delete\s/.test(line)) reads.push(`src/${file}:${index + 1}`);
    });
    assert.deepEqual(reads, [], 'every GRAPHYARD_* setting is read through setting()');
  } finally { await close(); } });

test('unit:mainworks-settings-fallback-pinned — deployProject reads UAT_URL and UAT_TOKEN through setting() so MAINWORKS_* works and wins over GRAPHYARD_*', async () => {
  const seen: string[] = [];
  const { url, close } = await listen((request, response) => {
    seen.push(String(request.headers.authorization));
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true }));
  });
  const sha = 'a'.repeat(40);
  const setup = async (envLines: string) => {
    const root = await temporaryDirectory('deploy-settings-root'), install = await temporaryDirectory('deploy-settings-install');
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ delivery: { deploy: { adapter: 'command', uat: 'exit 0', production: 'exit 0' } } }));
    await mkdir(join(root, 'e2e', 'cases'), { recursive: true });
    await writeFile(join(root, 'e2e', 'cases', 'uat-ping.json'), JSON.stringify({
      id: 'uat-ping', title: 'Ping UAT', description: 'Checks UAT health.', tags: ['api'], target: 'uat', required: true,
      steps: [{ kind: 'http', name: 'ping', method: 'GET', path: '/healthz', status: 200 }],
    }));
    await writeFile(deployEnvFile(install), envLines);
    await chmod(deployEnvFile(install), 0o600);
    return { root, install };
  };
  try {
    const onlyMainworks = await setup(`MAINWORKS_UAT_URL=${url}\nMAINWORKS_UAT_TOKEN=${token('m')}\n`);
    const attemptNew = await deployProject(onlyMainworks.root, onlyMainworks.install, sha);
    assert.equal(attemptNew.problem, null, `MAINWORKS_UAT_URL succeeds: ${attemptNew.problem}`);
    assert.deepEqual(attemptNew.runs.map(run => [run.stage, run.exitCode]), [['uat', 0], ['production', 0]]);
    assert.ok(seen.includes(`Bearer ${token('m')}`), 'MAINWORKS_UAT_TOKEN reached UAT');

    const both = await setup(`MAINWORKS_UAT_URL=${url}\nGRAPHYARD_UAT_URL=http://127.0.0.1:9\nMAINWORKS_UAT_TOKEN=${token('b')}\nGRAPHYARD_UAT_TOKEN=${token('x')}\n`);
    const attemptBoth = await deployProject(both.root, both.install, sha);
    assert.equal(attemptBoth.problem, null, `MAINWORKS_* wins when both are set: ${attemptBoth.problem}`);
    assert.ok(seen.includes(`Bearer ${token('b')}`) && !seen.includes(`Bearer ${token('x')}`));

    const onlyLegacy = await setup(`GRAPHYARD_UAT_URL=${url}\nGRAPHYARD_UAT_TOKEN=${token('g')}\n`);
    const attemptOld = await deployProject(onlyLegacy.root, onlyLegacy.install, sha);
    assert.equal(attemptOld.problem, null, `GRAPHYARD_UAT_URL fallback succeeds: ${attemptOld.problem}`);
    assert.ok(seen.includes(`Bearer ${token('g')}`), 'GRAPHYARD_UAT_TOKEN fallback reached UAT');
  } finally { await close(); }
});

test('unit:e2e-mainworks-settings-fallback-pinned — deployProject reads UAT_URL and UAT_TOKEN through setting() so MAINWORKS_* works and wins over GRAPHYARD_*', async () => {
  const seen: string[] = [];
  const { url, close } = await listen((request, response) => {
    seen.push(String(request.headers.authorization));
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true }));
  });
  const sha = 'b'.repeat(40);
  const setup = async (envContent: string) => {
    const root = await temporaryDirectory('deploy-settings-root'), install = await temporaryDirectory('deploy-settings-install');
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ delivery: { deploy: { adapter: 'command', uat: 'true', production: 'true' } } }));
    await mkdir(join(root, 'e2e', 'cases'), { recursive: true });
    await writeFile(join(root, 'e2e', 'cases', 'uat-smoke.json'), JSON.stringify({
      id: 'uat-smoke', title: 'UAT smoke', description: 'Checks UAT health', tags: ['api'], target: 'uat', required: true,
      steps: [{ kind: 'http', name: 'check uat', method: 'GET', path: '/healthz', status: 200 }],
    }));
    await writeFile(deployEnvFile(install), envContent);
    await chmod(deployEnvFile(install), 0o600);
    return { root, install };
  };
  try {
    // Only MAINWORKS_* set: UAT case runs against MAINWORKS_UAT_URL with MAINWORKS_UAT_TOKEN and production deploys.
    const byNew = await setup(`MAINWORKS_UAT_URL=${url}\nMAINWORKS_UAT_TOKEN=${token('m')}\n`);
    const newAttempt = await deployProject(byNew.root, byNew.install, sha);
    assert.equal(newAttempt.problem, null, `MAINWORKS_UAT_URL succeeds: ${newAttempt.problem}`);
    assert.deepEqual(newAttempt.runs.map(run => [run.stage, run.exitCode]), [['uat', 0], ['production', 0]]);
    assert.ok(seen.includes(`Bearer ${token('m')}`), 'MAINWORKS_UAT_TOKEN reached UAT');

    // Only GRAPHYARD_* set: legacy fallback still works.
    const byOld = await setup(`GRAPHYARD_UAT_URL=${url}\nGRAPHYARD_UAT_TOKEN=${token('g')}\n`);
    const oldAttempt = await deployProject(byOld.root, byOld.install, sha);
    assert.equal(oldAttempt.problem, null, `GRAPHYARD_UAT_URL fallback succeeds: ${oldAttempt.problem}`);
    assert.deepEqual(oldAttempt.runs.map(run => [run.stage, run.exitCode]), [['uat', 0], ['production', 0]]);
    assert.ok(seen.includes(`Bearer ${token('g')}`), 'GRAPHYARD_UAT_TOKEN reached UAT');

    // Both set: MAINWORKS_* wins over GRAPHYARD_*.
    const both = await setup(`MAINWORKS_UAT_URL=${url}\nGRAPHYARD_UAT_URL=http://127.0.0.1:9\nMAINWORKS_UAT_TOKEN=${token('b')}\nGRAPHYARD_UAT_TOKEN=${token('x')}\n`);
    const bothAttempt = await deployProject(both.root, both.install, sha);
    assert.equal(bothAttempt.problem, null, `MAINWORKS_UAT_URL wins when both are set: ${bothAttempt.problem}`);
    assert.deepEqual(bothAttempt.runs.map(run => [run.stage, run.exitCode]), [['uat', 0], ['production', 0]]);
    assert.ok(seen.includes(`Bearer ${token('b')}`) && !seen.includes(`Bearer ${token('x')}`), 'MAINWORKS_UAT_TOKEN won over GRAPHYARD_UAT_TOKEN');

    // Neither set: the problem line names the preferred MAINWORKS_UAT_URL setting.
    const missing = await setup('');
    const missingAttempt = await deployProject(missing.root, missing.install, sha);
    assert.match(missingAttempt.problem ?? '', /\bMAINWORKS_UAT_URL\b/, `missing URL names MAINWORKS_UAT_URL: ${missingAttempt.problem}`);
  } finally { await close(); }
});

test(`unit:mainworks-settings-fallback-pinned — readHostReadings reads CONFINEMENT through setting(): MAINWORKS_CONFINEMENT, like GRAPHYARD_CONFINEMENT, keeps the loop's tailnet refresh out of a confined session`, async () => {
  const config = await temporaryDirectory('settings-confinement'), file = join(config, 'machine', 'hosts.json');
  const peers = { loopbox: '100.64.0.1' }, commands: string[] = [];
  const run: ChildRun = (command, args) => {
    commands.push(`${command} ${args.join(' ')}`);
    if (command === 'tailscale') return JSON.stringify({ Self: { HostName: 'loopbox', TailscaleIPs: [peers.loopbox] } });
    throw new Error(`${command} is not part of this read`);
  };
  const read = () => readHostReadings([], { file, run, local: 'here', update: true });
  const refreshes = () => commands.filter(command => command.startsWith('tailscale'));

  // The unconfined loop: its update read runs `tailscale status --json` and writes the peer map confined Lead sessions read.
  await withEnv({ MAINWORKS_CONFIG_HOME: config }, read);
  assert.deepEqual(refreshes(), ['tailscale status --json']);
  assert.deepEqual(await readTailnetPeers(config), peers, 'the refresh wrote tailnet-peers.json');

  // Inside a confinement, whichever name marks it, the same read never reaches tailscale and writes nothing.
  for (const env of [{ MAINWORKS_CONFINEMENT: 'master' }, { GRAPHYARD_CONFINEMENT: 'master' }, { MAINWORKS_CONFINEMENT: 'master', GRAPHYARD_CONFINEMENT: 'master' }]) {
    await rm(tailnetPeersFile(config), { force: true });
    commands.length = 0;
    await withEnv({ MAINWORKS_CONFIG_HOME: config, ...env }, read);
    assert.deepEqual(refreshes(), [], `a session marked ${Object.keys(env).join(' and ')} does not refresh tailnet-peers.json`);
    assert.equal(existsSync(tailnetPeersFile(config)), false, 'nothing was written');
  }
});

test('unit:mainworks-settings-fallback-pinned — templateCluster reads POSTGRES_TEMPLATE_ROOT through setting(): MAINWORKS_* works, wins over GRAPHYARD_*, and GRAPHYARD_* falls back', async () => {
  const mainworksRoot = await temporaryDirectory('template-root-mainworks');
  const legacyRoot = await temporaryDirectory('template-root-legacy');
  const fallbackRoot = await temporaryDirectory('template-root-fallback');
  const reservation = await reserveTestPorts();
  try {
    // Only MAINWORKS_POSTGRES_TEMPLATE_ROOT set: builds the template cluster under mainworksRoot.
    const byNew = await withEnv(
      { MAINWORKS_POSTGRES_TEMPLATE_ROOT: mainworksRoot, GRAPHYARD_POSTGRES_TEMPLATE_ROOT: undefined },
      () => templateCluster(reservation.base),
    );
    assert.equal(dirname(byNew), mainworksRoot, 'MAINWORKS_POSTGRES_TEMPLATE_ROOT selects the template root');
    assert.equal(existsSync(join(byNew, 'PG_VERSION')), true, 'template cluster was initialized');

    // Seed the same built template into legacyRoot and fallbackRoot so subsequent lookups hit the warm path.
    const templateName = basename(byNew);
    await cp(byNew, join(legacyRoot, templateName), { recursive: true });
    await cp(byNew, join(fallbackRoot, templateName), { recursive: true });

    // Only GRAPHYARD_POSTGRES_TEMPLATE_ROOT set: legacy fallback still works.
    const byOld = await withEnv(
      { MAINWORKS_POSTGRES_TEMPLATE_ROOT: undefined, GRAPHYARD_POSTGRES_TEMPLATE_ROOT: legacyRoot },
      () => templateCluster(reservation.base),
    );
    assert.equal(byOld, join(legacyRoot, templateName), 'GRAPHYARD_POSTGRES_TEMPLATE_ROOT fallback works');

    // Both set: MAINWORKS_POSTGRES_TEMPLATE_ROOT wins over GRAPHYARD_POSTGRES_TEMPLATE_ROOT.
    const byBoth = await withEnv(
      { MAINWORKS_POSTGRES_TEMPLATE_ROOT: mainworksRoot, GRAPHYARD_POSTGRES_TEMPLATE_ROOT: legacyRoot },
      () => templateCluster(reservation.base),
    );
    assert.equal(byBoth, byNew, 'MAINWORKS_POSTGRES_TEMPLATE_ROOT wins when both are set');

    // Explicit empty MAINWORKS_POSTGRES_TEMPLATE_ROOT shadows GRAPHYARD_POSTGRES_TEMPLATE_ROOT via setting() (??) and falls back to tmpdir().
    const byEmptyOverride = await withEnv(
      { TMPDIR: fallbackRoot, MAINWORKS_POSTGRES_TEMPLATE_ROOT: '', GRAPHYARD_POSTGRES_TEMPLATE_ROOT: legacyRoot },
      () => templateCluster(reservation.base),
    );
    assert.equal(byEmptyOverride, join(fallbackRoot, templateName), 'empty MAINWORKS_POSTGRES_TEMPLATE_ROOT shadows GRAPHYARD_POSTGRES_TEMPLATE_ROOT through setting()');
  } finally { reservation.release(); }
});

test('unit:mainworks-settings-fallback-pinned — userLauncherScript avoids direct process.env.GRAPHYARD_* reads while honouring MAINWORKS_CONFIG_HOME before GRAPHYARD_CONFIG_HOME', async () => {
  const base = await temporaryDirectory('launcher-settings-fallback');
  const home = join(base, 'home'), outside = join(base, 'outside');
  const mainworksConfig = join(base, 'mainworks-config'), legacyConfig = join(base, 'legacy-config');
  const defaultConfig = join(home, '.config', 'mainworks');
  await mkdir(home, { recursive: true });
  await mkdir(outside, { recursive: true });

  const writeInstall = async (configRoot: string, label: string) => {
    const cliFile = join(configRoot, 'owner-project', 'bin', 'graphyard.mjs');
    await mkdir(dirname(cliFile), { recursive: true });
    await writeFile(cliFile, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(label)});\n`);
    await chmod(cliFile, 0o755);
  };
  await writeInstall(mainworksConfig, 'from-mainworks');
  await writeInstall(legacyConfig, 'from-legacy');
  await writeInstall(defaultConfig, 'from-default');

  const launcher = await writeUserLauncher({ home });
  const script = await readFile(launcher, 'utf8');
  assert.doesNotMatch(
    script,
    /(?:\benv|environment|variables|process\.env)\??\.(?:\[['"])?GRAPHYARD_[A-Z0-9_]+/,
    'standalone user launcher avoids direct process.env.GRAPHYARD_* reads',
  );

  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GRAPHYARD_|MAINWORKS_)/.test(name)));
  const runLauncher = (env: Record<string, string>) =>
    exec(process.execPath, [launcher, 'version'], { cwd: outside, env: { ...clean, HOME: home, ...env } })
      .then(r => r.stdout.trim());

  assert.equal(await runLauncher({ MAINWORKS_CONFIG_HOME: mainworksConfig }), 'from-mainworks', 'MAINWORKS_CONFIG_HOME selects the install');
  assert.equal(await runLauncher({ GRAPHYARD_CONFIG_HOME: legacyConfig }), 'from-legacy', 'GRAPHYARD_CONFIG_HOME fallback selects the install');
  assert.equal(
    await runLauncher({ MAINWORKS_CONFIG_HOME: mainworksConfig, GRAPHYARD_CONFIG_HOME: legacyConfig }),
    'from-mainworks',
    'MAINWORKS_CONFIG_HOME wins when both are set',
  );
  assert.equal(
    await runLauncher({ MAINWORKS_CONFIG_HOME: '', GRAPHYARD_CONFIG_HOME: legacyConfig }),
    'from-default',
    'empty MAINWORKS_CONFIG_HOME shadows GRAPHYARD_CONFIG_HOME and falls back to default config home',
  );

  // GY-4461: prevent repeat known-red regressions (GY-4346, GY-4400, GY-4461) by ensuring narrowed
  // item trials and release checks always select tests/mainworks-settings-fallback.test.ts for any src/ edit.
  const { root: repoRoot, head: repoBase } = await gitRepo({
    label: 'settings-fallback-selection',
    files: {
      'package.json': '{"type":"module"}\n',
      'src/unrelated.ts': 'export const value = () => 1;\n',
      'tests/mainworks-settings-fallback.test.ts': '// static rule test\n',
      'tests/unrelated.test.ts': '// unrelated test so affected mode stays narrow\n',
    },
  });
  await writeFile(join(repoRoot, 'src/unrelated.ts'), 'export const value = () => 2;\n');
  git(repoRoot, 'commit', '-qam', 'unrelated src edit');
  const changed = ['src/unrelated.ts'];
  const tests = listTestFiles(repoRoot);
  const map = dependencyMap(repoRoot, tests);
  const declarations = changedDeclarations(changed, repoBase, repoRoot, 'HEAD');
  const exports = changedExports(changed, repoBase, repoRoot, 'HEAD');
  for (const [label, selection] of [
    ['item trial', selectAffected(changed, map, tests, declarations, exports)],
    ['release check (with base)', selectAffected(changed, map, tests, declarations)],
    ['release check (no base)', selectAffected(changed, map, tests)],
  ] as const) {
    assert.equal(selection.mode, 'affected', `${label}: ${selection.reason}`);
    assert.ok(
      selection.files.includes('tests/mainworks-settings-fallback.test.ts'),
      `${label} must always select tests/mainworks-settings-fallback.test.ts: ${selection.files.join(', ')}`,
    );
  }
});
