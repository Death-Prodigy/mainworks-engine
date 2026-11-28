import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { installLoopSupervisor } from '../src/install/loop-unit.js';
import { cliReleasePath, currentCliPath } from '../src/install/cli-release.js';
import { guideText } from '../src/guide.js';
import { caretakerPrompt } from '../src/master/caretaker-prompt.js';
import { readFileSync } from 'node:fs';

// GY-4125: mainworks paths [--install NAME] prints every real path for an install, read from where
// the code uses it, whether the install lives under ~/.config/mainworks or ~/.config/graphyard.

const exec = promisify(execFile);
const repository = fileURLToPath(new URL('..', import.meta.url));
const cli = join(repository, 'bin', 'mainworks.mjs');

const cleanEnv = (home: string) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GRAPHYARD|MAINWORKS)_/.test(name))),
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
});

const runPaths = (args: string[], options: { cwd: string; home: string; env?: Record<string, string> }) =>
  exec(process.execPath, [cli, 'paths', ...args], { cwd: options.cwd, env: { ...cleanEnv(options.home), ...options.env } })
    .then(result => ({ code: 0, stdout: result.stdout, stderr: result.stderr }),
      (error: any) => ({ code: Number(error.code ?? 1), stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

test('integration:paths-prints-real-install-paths — prints every real path for a ~/.config/mainworks install and a ~/.config/graphyard install, guides point to it, and handles scratch HOME from a checkout', async () => {
  const base = await temporaryDirectory('paths-real-install');
  const home = join(base, 'home');
  const outside = join(base, 'outside');
  await mkdir(home, { recursive: true });
  await mkdir(outside, { recursive: true });

  const host = { home, temporaryDirectories: [join(base, 'volatile')], run: () => '' };
  const at = '2030-05-01T00:00:00.000Z';

  // 1. Fresh-layout install under ~/.config/mainworks (compose provider, .mainworks checkout, mainworks-* units).
  const freshInstall = 'acme-fresh';
  const freshRepo = 'acme/fresh';
  const freshConfig = join(home, '.config', 'mainworks', freshInstall);
  const freshCheckout = join(home, 'code', 'fresh');
  const freshCred = join(freshConfig, 'tokens', `${freshInstall}-master.token`);
  const freshDeployEnv = join(freshConfig, 'compose', 'server.env');
  const freshRelease = cliReleasePath(freshConfig, '1111111111111111111111111111111111111111');
  await mkdir(join(freshConfig, 'tokens'), { recursive: true, mode: 0o700 });
  await mkdir(join(freshConfig, 'compose'), { recursive: true, mode: 0o700 });
  await mkdir(join(freshRelease, 'bin'), { recursive: true });
  await writeFile(join(freshRelease, 'bin', 'graphyard.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await symlink(freshRelease, currentCliPath(freshConfig));
  await writeFile(freshCred, `${'a'.repeat(43)}\n`, { mode: 0o600 });
  await writeFile(freshDeployEnv, 'DATABASE_URL=postgres://graphyard:secret@db:5432/graphyard\n', { mode: 0o600 });
  await writeFile(join(freshConfig, 'install.json'), JSON.stringify({
    version: 1, installId: freshInstall, repository: freshRepo, provider: 'compose', baseBranch: 'main',
    principals: [{ id: `${freshInstall}-master`, role: 'coordinator', sessionKind: 'ai', fingerprint: '1234567890ab' }],
    createdAt: at, updatedAt: at,
  }, null, 2), { mode: 0o600 });
  await mkdir(join(freshCheckout, '.mainworks'), { recursive: true });
  await writeFile(join(freshCheckout, '.mainworks', 'master.json'), JSON.stringify({
    version: 1, repository: freshRepo, url: 'http://127.0.0.1:4310', credentialFile: freshCred, cliPath: join(freshRelease, 'bin', 'graphyard.mjs'),
  }, null, 2), { mode: 0o600 });
  const freshUnits = await installLoopSupervisor({
    root: freshCheckout, cliPath: join(freshRelease, 'bin', 'graphyard.mjs'), repository: freshRepo,
    intervalSeconds: 20, execPath: process.execPath, installDir: freshConfig,
  }, host);
  assert.equal(freshUnits.refused, null, `fresh units install: ${freshUnits.reason}`);

  // 2. Legacy-layout install under ~/.config/graphyard (local provider, .graphyard checkout, graphyard-* units).
  const legacyInstall = 'acme-legacy';
  const legacyRepo = 'acme/legacy';
  const legacyConfig = join(home, '.config', 'graphyard', legacyInstall);
  const legacyCheckout = join(home, 'code', 'legacy');
  const legacyCred = join(legacyConfig, 'tokens', `${legacyInstall}-master.token`);
  const legacyDeployEnv = join(legacyConfig, 'local-server.json');
  const legacyRelease = cliReleasePath(legacyConfig, '2222222222222222222222222222222222222222');
  await mkdir(join(legacyConfig, 'tokens'), { recursive: true, mode: 0o700 });
  await mkdir(join(legacyRelease, 'bin'), { recursive: true });
  await writeFile(join(legacyRelease, 'bin', 'graphyard.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await symlink(legacyRelease, currentCliPath(legacyConfig));
  await writeFile(legacyCred, `${'b'.repeat(43)}\n`, { mode: 0o600 });
  await writeFile(legacyDeployEnv, JSON.stringify({ PORT: '4311' }), { mode: 0o600 });
  await writeFile(join(legacyConfig, 'install.json'), JSON.stringify({
    version: 1, installId: legacyInstall, repository: legacyRepo, provider: 'local', baseBranch: 'main',
    principals: [{ id: `${legacyInstall}-master`, role: 'coordinator', sessionKind: 'ai', fingerprint: 'abcdef123456' }],
    createdAt: at, updatedAt: at,
  }, null, 2), { mode: 0o600 });
  await mkdir(join(legacyCheckout, '.graphyard'), { recursive: true });
  await writeFile(join(legacyCheckout, '.graphyard', 'master.json'), JSON.stringify({
    version: 1, repository: legacyRepo, url: 'http://127.0.0.1:4311', credentialFile: legacyCred, cliPath: join(legacyRelease, 'bin', 'graphyard.mjs'),
  }, null, 2), { mode: 0o600 });
  const legacyUnits = await installLoopSupervisor({
    root: legacyCheckout, cliPath: join(legacyRelease, 'bin', 'graphyard.mjs'), repository: legacyRepo,
    intervalSeconds: 20, execPath: process.execPath, installDir: legacyConfig,
  }, host);
  assert.equal(legacyUnits.refused, null, `legacy units install: ${legacyUnits.reason}`);

  // Run `mainworks paths --install NAME` from outside either checkout for both installs.
  const freshJson = await runPaths(['--install', freshInstall, '--json'], { cwd: outside, home });
  assert.equal(freshJson.code, 0, `fresh paths --json failed: ${freshJson.stderr}`);
  assert.deepEqual(JSON.parse(freshJson.stdout), {
    install: freshInstall,
    configDir: freshConfig,
    credentialsFile: freshCred,
    deployEnvFile: freshDeployEnv,
    loopUnit: `mainworks-master-${freshInstall}.service`,
    deployUnit: `mainworks-deploy-${freshInstall}.service`,
    cliRelease: freshRelease,
    checkout: freshCheckout,
    inbox: join(freshCheckout, '.mainworks', 'master-inbox'),
  });

  const legacyJson = await runPaths(['--install', legacyInstall, '--json'], { cwd: outside, home });
  assert.equal(legacyJson.code, 0, `legacy paths --json failed: ${legacyJson.stderr}`);
  assert.deepEqual(JSON.parse(legacyJson.stdout), {
    install: legacyInstall,
    configDir: legacyConfig,
    credentialsFile: legacyCred,
    deployEnvFile: legacyDeployEnv,
    loopUnit: `graphyard-master-${legacyInstall}.service`,
    deployUnit: `graphyard-deploy-${legacyInstall}.service`,
    cliRelease: legacyRelease,
    checkout: legacyCheckout,
    inbox: join(legacyCheckout, '.graphyard', 'master-inbox'),
  });

  // Plain-text output carries every real path, and omitting --install inside a checkout resolves that checkout's install.
  const freshText = await runPaths([], { cwd: freshCheckout, home });
  assert.equal(freshText.code, 0, `fresh paths failed: ${freshText.stderr}`);
  for (const expected of [
    freshConfig, freshCred, freshDeployEnv,
    `mainworks-master-${freshInstall}.service`, `mainworks-deploy-${freshInstall}.service`,
    freshRelease, freshCheckout, join(freshCheckout, '.mainworks', 'master-inbox'),
  ]) assert.ok(freshText.stdout.includes(expected), `fresh text output includes ${expected}:\n${freshText.stdout}`);

  const legacyText = await runPaths([], { cwd: legacyCheckout, home });
  assert.equal(legacyText.code, 0, `legacy paths failed: ${legacyText.stderr}`);
  for (const expected of [
    legacyConfig, legacyCred, legacyDeployEnv,
    `graphyard-master-${legacyInstall}.service`, `graphyard-deploy-${legacyInstall}.service`,
    legacyRelease, legacyCheckout, join(legacyCheckout, '.graphyard', 'master-inbox'),
  ]) assert.ok(legacyText.stdout.includes(expected), `legacy text output includes ${expected}:\n${legacyText.stdout}`);

  // Install guides point to `mainworks paths`, and the confined caretaker prompt does not send it there.
  assert.match(guideText('infra'), /mainworks paths/, 'guide infra points to mainworks paths');
  assert.match(guideText('setup'), /mainworks paths/, 'guide setup points to mainworks paths');
  assert.match(guideText('lead'), /mainworks paths/, 'guide lead points to mainworks paths');
  assert.match(readFileSync(join(repository, 'docs', 'shared-server.md'), 'utf8'), /mainworks paths/, 'shared-server guide points to mainworks paths');
  assert.doesNotMatch(caretakerPrompt('mainworks'), /\bpaths\b/, 'caretaker prompt does not send confined caretaker to paths');

  // Scratch HOME (as in a confined session where operator config home is masked):
  // 1) Inside a checkout with master.json and units.json, `paths` answers from the checkout instead of falsely claiming no install exists.
  const scratchHome = join(base, 'scratch-home');
  await mkdir(scratchHome, { recursive: true });
  const confinedCheckout = await runPaths(['--json'], { cwd: freshCheckout, home: scratchHome });
  assert.equal(confinedCheckout.code, 0, `paths from checkout with scratch HOME failed: ${confinedCheckout.stderr}`);
  assert.deepEqual(JSON.parse(confinedCheckout.stdout), {
    install: freshInstall,
    configDir: freshConfig,
    credentialsFile: freshCred,
    deployEnvFile: freshDeployEnv,
    loopUnit: `mainworks-master-${freshInstall}.service`,
    deployUnit: `mainworks-deploy-${freshInstall}.service`,
    cliRelease: freshRelease,
    checkout: freshCheckout,
    inbox: join(freshCheckout, '.mainworks', 'master-inbox'),
  });

  // 2) Inside a checkout whose config dir itself is hidden (e.g. tmpfs-masked), deployEnvFile is null and master.json/units.json still answer.
  const maskedCheckout = join(base, 'masked-checkout');
  const maskedConfig = join(base, 'nonexistent-config', 'acme-masked');
  const maskedCred = join(maskedConfig, 'tokens', 'acme-masked-master.token');
  await mkdir(join(maskedCheckout, '.mainworks'), { recursive: true });
  await writeFile(join(maskedCheckout, '.mainworks', 'master.json'), JSON.stringify({
    version: 1, repository: 'acme/masked', url: 'http://127.0.0.1:4312', credentialFile: maskedCred, cliPath: join(freshRelease, 'bin', 'graphyard.mjs'),
  }, null, 2), { mode: 0o600 });
  await writeFile(join(maskedCheckout, '.mainworks', 'units.json'), JSON.stringify({
    version: 1, slug: 'acme-masked', master: 'mainworks-master-acme-masked.service', alias: false,
  }, null, 2));
  const maskedJson = await runPaths(['--json'], { cwd: maskedCheckout, home: scratchHome });
  assert.equal(maskedJson.code, 0, `paths from masked checkout with scratch HOME failed: ${maskedJson.stderr}`);
  assert.deepEqual(JSON.parse(maskedJson.stdout), {
    install: 'acme-masked',
    configDir: maskedConfig,
    credentialsFile: maskedCred,
    deployEnvFile: null,
    loopUnit: 'mainworks-master-acme-masked.service',
    deployUnit: 'mainworks-deploy-acme-masked.service',
    cliRelease: join(freshRelease, 'bin', 'graphyard.mjs'),
    checkout: maskedCheckout,
    inbox: join(maskedCheckout, '.mainworks', 'master-inbox'),
  });

  // 3) Inside an unrelated git repo (no .mainworks/.graphyard state, unconfined host) with no installs, `paths` says no install was found and to run `mainworks up --repo OWNER/NAME`.
  const unrelatedRepo = join(base, 'unrelated-repo');
  await mkdir(unrelatedRepo, { recursive: true });
  await exec('git', ['init', '-q'], { cwd: unrelatedRepo });
  const noInstallResult = await runPaths([], { cwd: unrelatedRepo, home: scratchHome });
  assert.notEqual(noInstallResult.code, 0, 'paths in unrelated git repo with no installs exits non-zero');
  assert.match(noInstallResult.stderr, /No install found under .*mainworks up --repo OWNER\/NAME/, `expected no-install message, got: ${noInstallResult.stderr}`);
  assert.doesNotMatch(noInstallResult.stderr, /hidden from this session/i, `must not falsely say hidden on unconfined host: ${noInstallResult.stderr}`);

  const noNamedInstall = await runPaths(['--install', 'acme-missing'], { cwd: unrelatedRepo, home: scratchHome });
  assert.notEqual(noNamedInstall.code, 0, 'paths --install NAME in unrelated git repo with no installs exits non-zero');
  assert.match(noNamedInstall.stderr, /No install named acme-missing found under .*mainworks up --repo OWNER\/NAME/, `expected no-named-install message, got: ${noNamedInstall.stderr}`);
  assert.doesNotMatch(noNamedInstall.stderr, /hidden from this session/i, `must not falsely say hidden for --install on unconfined host: ${noNamedInstall.stderr}`);

  // 4) Inside a checkout holding .mainworks/.graphyard state (e.g. connection.json, no master.json/units.json) or a known confined session with a scratch HOME, `paths` says the install record is hidden.
  const stateCheckout = join(base, 'state-checkout');
  await mkdir(join(stateCheckout, '.graphyard'), { recursive: true });
  await writeFile(join(stateCheckout, '.graphyard', 'connection.json'), JSON.stringify({ url: 'http://127.0.0.1:4310' }));
  const hiddenByState = await runPaths([], { cwd: stateCheckout, home: scratchHome });
  assert.notEqual(hiddenByState.code, 0, 'paths in checkout with .graphyard state and scratch HOME exits non-zero');
  assert.match(hiddenByState.stderr, /install record is hidden from this session/i, `expected hidden-session message, got: ${hiddenByState.stderr}`);
  assert.doesNotMatch(hiddenByState.stderr, /No install found/i, `must not falsely say No install found: ${hiddenByState.stderr}`);

  const hiddenByEnv = await runPaths([], { cwd: unrelatedRepo, home: scratchHome, env: { GRAPHYARD_CONFINEMENT: 'master' } });
  assert.notEqual(hiddenByEnv.code, 0, 'paths in confined session with scratch HOME exits non-zero');
  assert.match(hiddenByEnv.stderr, /install record is hidden from this session/i, `expected hidden-session message for confined env, got: ${hiddenByEnv.stderr}`);
  assert.doesNotMatch(hiddenByEnv.stderr, /No install found/i, `must not falsely say No install found for confined env: ${hiddenByEnv.stderr}`);

  // 5) A bare install with only install.json and no unit files prints null (none) for units instead of inventing one.
  const bareInstall = 'acme-bare';
  const bareConfig = join(home, '.config', 'mainworks', bareInstall);
  await mkdir(bareConfig, { recursive: true, mode: 0o700 });
  await writeFile(join(bareConfig, 'install.json'), JSON.stringify({
    version: 1, installId: bareInstall, repository: 'acme/bare', provider: 'compose', baseBranch: 'main',
    principals: [], createdAt: at, updatedAt: at,
  }, null, 2), { mode: 0o600 });
  const bareJson = await runPaths(['--install', bareInstall, '--json'], { cwd: outside, home });
  assert.equal(bareJson.code, 0, `bare install paths failed: ${bareJson.stderr}`);
  const bareParsed = JSON.parse(bareJson.stdout);
  assert.equal(bareParsed.loopUnit, null, 'bare install prints null loopUnit when no unit exists');
  assert.equal(bareParsed.deployUnit, null, 'bare install prints null deployUnit when no unit exists');
});
