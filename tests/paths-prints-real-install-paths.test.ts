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

const runPaths = (args: string[], options: { cwd: string; home: string }) =>
  exec(process.execPath, [cli, 'paths', ...args], { cwd: options.cwd, env: cleanEnv(options.home) })
    .then(result => ({ code: 0, stdout: result.stdout, stderr: result.stderr }),
      (error: any) => ({ code: Number(error.code ?? 1), stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

test('integration:paths-prints-real-install-paths — prints every real path for a ~/.config/mainworks install and a ~/.config/graphyard install, and guides and caretaker point to it', async () => {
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

  // Install guides and caretaker advice point to `mainworks paths`.
  assert.match(guideText('infra'), /mainworks paths/, 'guide infra points to mainworks paths');
  assert.match(guideText('setup'), /mainworks paths/, 'guide setup points to mainworks paths');
  assert.match(guideText('lead'), /mainworks paths/, 'guide lead points to mainworks paths');
  assert.match(readFileSync(join(repository, 'docs', 'shared-server.md'), 'utf8'), /mainworks paths/, 'shared-server guide points to mainworks paths');
  assert.match(caretakerPrompt('mainworks'), /mainworks paths/, 'caretaker advice points to mainworks paths');
});
