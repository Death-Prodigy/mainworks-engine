import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { atomicPrivateText, atomicPrivateWrite } from '../src/master/config.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { mergeWriterSettings } from '../src/master/merge-writer-settings.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { moveInstall } from '../src/install/move.js';
import { fakeTransport, shellQuote } from '../src/install/transport.js';
import { readInstallRecord } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';
import { deployUnitOf, proposedInstallUnits, recordInstallUnits } from '../src/install/units.js';
import { prepareCliRelease } from '../src/install/cli-release.js';
import { watchPorts } from '../src/cli/upgrade.js';
import { defaultChildRun } from '../src/child-runner.js';

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const execFileAsync = promisify(execFile);

test('integration:moved-install-pushes-updates-and-deploys-on-target — a moved install into a ~/.config/mainworks target pushes with its deploy key, runs its deploy unit, and builds an update release', async t => {
  const store = await withDatabase('moved_install_target');
  await store.init();
  const admin = 'move-admin-'.padEnd(40, 'a'), token = 'move-coordinator-'.padEnd(40, 'x');
  const { url, close } = await listen(server(new Engine(store, 120, 'owner/project'), [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ]));
  t.after(async () => { await close(); await store.close(); });

  const scratch = await temporaryDirectory('moved-install-target');
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const sourceHome = join(scratch, 'home');
  const sourceConfigHome = join(sourceHome, '.config', 'graphyard');
  const installId = installIdFor('owner/project');
  const sourceInstallDir = join(sourceConfigHome, installId);
  const root = join(scratch, 'checkout');
  const units = join(scratch, 'units');
  const target = join(scratch, 'target');
  const serverImage = 'mainworks-local:abcdef123456';

  // Source checkout with a bare remote so we can verify a real git push with the deploy key on the target.
  const bareRemote = join(scratch, 'remote.git');
  execFileSync('git', ['init', '--bare', '--quiet', bareRemote]);
  const { git: checkoutGit } = await gitRepo({ root, files: { 'README.md': 'owner/project\n' }, message: 'initial' });
  checkoutGit('remote', 'add', 'origin', bareRemote);
  checkoutGit('push', '--quiet', 'origin', 'HEAD:refs/heads/main');

  // Source install under ~/.config/graphyard/<installId>: compose stack, deploy key, deploy/build checkout, and NO install.json yet.
  await mkdir(join(sourceInstallDir, 'compose'), { recursive: true, mode: 0o700 });
  await mkdir(units, { recursive: true });
  const deployKeyContent = '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-deploy-key\n-----END OPENSSH PRIVATE KEY-----\n';
  await writeFile(join(sourceInstallDir, 'deploy-key'), deployKeyContent, { mode: 0o600 });
  await writeFile(join(sourceInstallDir, 'compose', 'compose.yaml'), `name: graphyard-${installId}\nservices:\n  db:\n    image: postgres:17-alpine\n  server:\n    image: ${serverImage}\n    ports: ["127.0.0.1:4100:4100"]\n`);

  // Minimal Mainworks deploy/build repository with an offline-clean package-lock.json and Dockerfile.
  const deployBuild = join(sourceInstallDir, 'deploy', 'build');
  const pkg = JSON.stringify({ name: 'mainworks', version: '0.1.0', private: true }, null, 2);
  const lock = JSON.stringify({
    name: 'mainworks',
    version: '0.1.0',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'mainworks', version: '0.1.0' } },
  }, null, 2);
  const { head: updateCommit } = await gitRepo({
    root: deployBuild,
    files: {
      'Dockerfile': 'FROM scratch AS trial\nCOPY package.json /package.json\n',
      'package.json': `${pkg}\n`,
      'package-lock.json': `${lock}\n`,
    },
    message: 'release',
  });

  // Master config, connection.json, and systemd units on the source host.
  const credentialFile = join(sourceConfigHome, 'masters', 'coordinator.token');
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(sourceConfigHome, 'masters'), { recursive: true, mode: 0o700 });
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1, url, credentialFile, repository: 'owner/project', baseBranch: 'main',
    cliPath: launcher, hostId: 'source-host', masterAgentName: 'master', workers: [],
  }));
  await atomicPrivateWrite(join(root, '.graphyard', 'connection.json'), { url, cliPath: launcher, hostId: 'source-host' });
  const recorded = await recordInstallUnits(root, proposedInstallUnits(root, 'owner/project', units));
  for (const name of [recorded.master, deployUnitOf(recorded)]) {
    await writeFile(join(units, name), `[Service]\nExecStart=${process.execPath} ${launcher} --checkout ${deployBuild}\n`);
  }
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
      models: [{ name: 'default', id: null }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'source-host', home: null } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
      reason: 'fixture',
    },
  });

  // Target already uses ~/.config/mainworks/.
  const targetHome = join(target, sourceHome);
  await mkdir(join(targetHome, '.config', 'mainworks'), { recursive: true, mode: 0o700 });

  // Move the stand-in install into the target (mocking only the source-side docker volume tar archive).
  const moved = await moveInstall(root, { to: 'target-host', into: target }, {
    configHome: sourceConfigHome,
    unitDirectory: units,
    stop: async () => {},
    run: async (program, args) => {
      if (program === 'docker' && args[0] === 'run' && args.includes('/out/graphyard-data.tar')) {
        await writeFile(join(sourceInstallDir, 'graphyard-data.tar'), 'archive');
        return;
      }
      throw new Error(`Unexpected command during stand-in move: ${program} ${args.join(' ')}`);
    },
    transport: fakeTransport(),
  });
  assert.equal(moved.applied, true);

  // 1. Written where the target's CLI looks (~/.config/mainworks/<id>), with a symlink under ~/.config/graphyard/<id>.
  const targetMainworksDir = join(targetHome, '.config', 'mainworks', installId);
  const targetGraphyardDir = join(targetHome, '.config', 'graphyard', installId);
  assert.ok(existsSync(join(targetMainworksDir, 'deploy-key')), 'install written under ~/.config/mainworks/<id>');
  assert.ok(lstatSync(targetGraphyardDir).isSymbolicLink(), '~/.config/graphyard/<id> is a symlink');
  assert.equal(realpathSync(targetGraphyardDir), realpathSync(targetMainworksDir), 'the symlink resolves to the moved install');

  // 2. Registered on the target so the deploy unit finds install.json.
  const targetRecord = await readInstallRecord(targetMainworksDir);
  assert.ok(targetRecord, 'install.json is written on the target');
  assert.equal(targetRecord.repository, 'owner/project');
  assert.equal(targetRecord.provider, 'compose');

  // 3. Start the moved install from the printed start commands and assert the control-plane image is built/loaded before compose up.
  const bin = join(scratch, 'bin'), calls = join(scratch, 'docker-calls'), serverBuilt = join(scratch, 'server-built'), trialBuilt = join(scratch, 'trial-built');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(bin, 'mainworks'), '#!/bin/sh\n[ "$*" = "master status" ]\n', { mode: 0o755 });
  await writeFile(join(bin, 'docker'), `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const serverBuilt = ${JSON.stringify(serverBuilt)}, trialBuilt = ${JSON.stringify(trialBuilt)};
if (args[0] === 'image' && args[1] === 'inspect') {
  if (args[2] === ${JSON.stringify(serverImage)}) process.exit(fs.existsSync(serverBuilt) ? 0 : 1);
  if (args[2] === 'mainworks-trial:local') process.exit(fs.existsSync(trialBuilt) ? 0 : 1);
  process.exit(1);
}
if (args[0] === 'buildx' && args[1] === 'inspect') process.exit(0);
if (args[0] === 'buildx' && args[1] === 'build') {
  const out = args[args.indexOf('--output') + 1].slice('type=docker,dest='.length);
  fs.writeFileSync(out, 'trial-image');
  process.exit(0);
}
if (args[0] === 'load') { fs.writeFileSync(trialBuilt, ''); process.exit(0); }
if (args[0] === 'build') {
  if (args.includes(${JSON.stringify(serverImage)})) fs.writeFileSync(serverBuilt, '');
  process.exit(0);
}
if (args[0] === 'compose' && args.includes('up')) {
  if (!fs.existsSync(serverBuilt)) { console.error('missing server image'); process.exit(1); }
  process.exit(0);
}
if (args[0] === 'volume' || args[0] === 'run') process.exit(0);
console.error('Unexpected docker command:', args.join(' '));
process.exit(1);
`, { mode: 0o755 });

  const startScript = moved.start
    .join(' && ')
    .replaceAll(root, join(target, root))
    .replaceAll(sourceHome, targetHome);
  await execFileAsync('sh', ['-ec', startScript], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const dockerCalls = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(dockerCalls.some(args => args[0] === 'build' && args.includes(serverImage)), 'printed start commands rebuild the control-plane image');
  assert.ok(dockerCalls.some(args => args[0] === 'compose' && args.includes('up')), 'printed start commands bring compose up after building the image');

  // 4. Push with the deploy key resolved through the unified install-directory function.
  const mw = mergeWriterSettings({}, installId, targetHome);
  assert.equal(mw.deployKeyFile, join(targetMainworksDir, 'deploy-key'));
  assert.equal((await stat(mw.deployKeyFile!)).mode & 0o777, 0o600);
  const targetCheckout = join(target, root);
  await writeFile(join(targetCheckout, 'pushed.txt'), 'moved\n');
  execFileSync('git', ['-C', targetCheckout, 'add', 'pushed.txt']);
  execFileSync('git', ['-C', targetCheckout, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'push from target']);
  const pushedHead = execFileSync('git', ['-C', targetCheckout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  // Verify git push invokes ssh with the resolved deploy key and delivers the commit to the remote.
  const sshWrapper = join(bin, 'fake-ssh');
  await writeFile(sshWrapper, `#!/bin/sh
set -e
key=""
while [ $# -gt 0 ]; do
  case "$1" in
    -i) key="$2"; shift 2;;
    -o) shift 2;;
    *) break;;
  esac
done
[ -r "$key" ] || { echo "Identity file $key not accessible" >&2; exit 255; }
shift # drop host
exec sh -c "$*"
`, { mode: 0o755 });
  execFileSync('git', ['-C', targetCheckout, 'push', '--quiet', `ssh://git@localhost${bareRemote}`, 'HEAD:refs/heads/main'], {
    env: { ...process.env, GIT_SSH_COMMAND: `${shellQuote(sshWrapper)} -i ${shellQuote(mw.deployKeyFile!)} -o IdentitiesOnly=yes` },
  });
  assert.equal(execFileSync('git', ['--git-dir', bareRemote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), pushedHead, 'push with the moved deploy key updates the remote');

  // 5. Deploy unit finds the install record on the target and runs.
  const savedEnv = { HOME: process.env.HOME, MAINWORKS_CONFIG_HOME: process.env.MAINWORKS_CONFIG_HOME, GRAPHYARD_CONFIG_HOME: process.env.GRAPHYARD_CONFIG_HOME };
  process.env.HOME = targetHome;
  delete process.env.MAINWORKS_CONFIG_HOME;
  delete process.env.GRAPHYARD_CONFIG_HOME;
  try {
    const ports = await watchPorts({
      cliRoot: join(targetMainworksDir, 'deploy', 'build'),
      repoRoot: targetCheckout,
      repository: 'owner/project',
      url,
      run: defaultChildRun,
    });
    assert.notEqual(typeof ports, 'string', typeof ports === 'string' ? `deploy unit refused to start: ${ports}` : 'deploy unit initialized');
  } finally {
    process.env.HOME = savedEnv.HOME;
    if (savedEnv.MAINWORKS_CONFIG_HOME !== undefined) process.env.MAINWORKS_CONFIG_HOME = savedEnv.MAINWORKS_CONFIG_HOME;
    if (savedEnv.GRAPHYARD_CONFIG_HOME !== undefined) process.env.GRAPHYARD_CONFIG_HOME = savedEnv.GRAPHYARD_CONFIG_HOME;
  }

  // 6. Update build succeeds even when invoked through the symlinked ~/.config/graphyard/<id> path (no npm ci lockfile package-name error).
  const builtRelease = await prepareCliRelease(targetGraphyardDir, join(targetGraphyardDir, 'deploy', 'build'), updateCommit, defaultChildRun);
  assert.equal((await readFile(join(builtRelease, '.graphyard', 'cli-ready'), 'utf8')).trim(), updateCommit, 'update release built cleanly with the real package name');

  // 7. Even without a symlink, the unified lookup finds an install under ~/.config/graphyard/<id> on a ~/.config/mainworks/ host.
  const mixedHome = join(scratch, 'mixed-home');
  await mkdir(join(mixedHome, '.config', 'mainworks'), { recursive: true, mode: 0o700 });
  await mkdir(join(mixedHome, '.config', 'graphyard', 'legacy-only'), { recursive: true, mode: 0o700 });
  assert.equal(mergeWriterSettings({}, 'legacy-only', mixedHome).deployKeyFile, join(mixedHome, '.config', 'graphyard', 'legacy-only', 'deploy-key'));
});
