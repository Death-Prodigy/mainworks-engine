// GY-4332: a deploy watch logs one line when it starts (including a successor after a release
// handover), naming the release it runs, and one line per pass naming what it deployed or that
// nothing newer than the served commit is verified; lead status shows the watch's last pass time
// and outcome, and calls it stale when no pass has been seen for 10 minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join, relative, resolve } from 'node:path';
import { build as esbuild } from 'esbuild';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { controlPlaneRecordPath, deployRecordPath, readControlPlaneRecord, readDeployRecord } from '../src/deploy-watch.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';
import { until } from './helpers/until.js';
import { git, gitRepo } from './helpers/git-repo.js';

const source = fileURLToPath(new URL('../', import.meta.url));
const modules = resolve(createRequire(import.meta.url).resolve('tsx'), '../../..');
const repository = 'owner/project';
const watchIntervalMs = 200;

async function buildFixtureCli(root: string): Promise<Uint8Array> {
  const entry = join(root, 'src', 'cli.ts'), dist = join(root, 'dist'), outfile = join(dist, 'cli.mjs');
  const { outputFiles } = await esbuild({
    entryPoints: [entry], outfile, write: false, bundle: true, platform: 'node', format: 'esm',
    target: 'node24', packages: 'external', minify: false, logLevel: 'warning', absWorkingDir: root,
    banner: { js: `import { pathToFileURL as __bundleUrlOf } from 'node:url'; const __bundleUrl = process.argv[1] && process.argv[1].endsWith('/dist/cli.mjs') ? __bundleUrlOf(process.argv[1]).href : import.meta.url;` },
    define: { 'import.meta.url': '__moduleUrl' },
    plugins: [{
      name: 'source-import-meta-url',
      setup(context) {
        context.onLoad({ filter: /\.(tsx?|m?js)$/ }, async ({ path }) => {
          const text = await readFile(path, 'utf8');
          const prefix = path === entry || text.includes('import.meta.url')
            ? `const __moduleUrl = ${path === entry ? '__bundleUrl' : `new URL(${JSON.stringify(relative(dist, path).split('\\').join('/'))}, __bundleUrl).href`};\n`
            : '';
          return { contents: `${prefix}${text}`, loader: path.endsWith('x') ? 'tsx' : path.endsWith('ts') ? 'ts' : 'js' };
        });
      },
    }],
  });
  await mkdir(dist, { recursive: true });
  await writeFile(outfile, outputFiles[0].contents);
  return outputFiles[0].contents;
}

async function dependencies(root: string) {
  const target = join(root, 'node_modules');
  await mkdir(target, { recursive: true });
  await Promise.all((await readdir(modules)).map(name =>
    name === 'tsx' ? cp(join(modules, name), join(target, name), { recursive: true }) : symlink(join(modules, name), join(target, name)),
  ));
}

test('integration:deploy-watch-says-when-idle — a handed-over watch logs its startup release and each idle pass when nothing newer is verified, and lead status shows its last pass time, outcome, and 10-minute staleness', { timeout: 300_000 }, async () => {
  const base = await temporaryDirectory('deploy-watch-says-when-idle');
  const configHome = join(base, 'config'), shim = join(base, 'shim'), state = join(base, 'state');
  const checkout = join(base, 'checkout'), install = join(configHome, 'owner-project');
  const launcherRoot = join(install, 'deploy', 'build'), deploySrc = join(install, 'deploy', 'src');
  await mkdir(state, { recursive: true });

  await gitRepo({ root: checkout });
  await Promise.all([
    ...['src', 'bin', 'scripts', 'docs', 'e2e', 'fixtures'].map(name => cp(join(source, name), join(checkout, name), { recursive: true })),
    ...['package.json', 'package-lock.json', 'graphyard.json', 'README.md'].map(name => cp(join(source, name), join(checkout, name))),
  ]);
  const upgradeSource = await readFile(join(checkout, 'src', 'cli', 'upgrade.ts'), 'utf8');
  const fastWatch = upgradeSource
    .replace('const intervalMs = master.run.intervalSeconds * 1000', `const intervalMs = ${watchIntervalMs}`)
    .replace(
      `const invoke = (flags: string[]) => run(process.execPath, ['--import', loader, join(build, 'src', 'cli.ts'), 'install', ...flags]`,
      `const invoke = (flags: string[]) => run(process.execPath, [existsSync(join(build, 'dist', 'cli.mjs')) ? join(build, 'dist', 'cli.mjs') : '--import', ...(existsSync(join(build, 'dist', 'cli.mjs')) ? [] : [loader, join(build, 'src', 'cli.ts')]), 'install', ...flags]`,
    );
  assert.notEqual(fastWatch, upgradeSource, 'the fixture sets a fast watch interval');
  await writeFile(join(checkout, 'src', 'cli', 'upgrade.ts'), fastWatch);
  await writeFile(join(checkout, '.gitignore'), 'node_modules/\n.graphyard/\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'A');
  const a = git(checkout, 'rev-parse', 'HEAD');
  const origin = join(base, 'origin.git'); git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  git(checkout, 'remote', 'add', 'origin', origin);
  git(checkout, 'config', `url.${origin}.insteadOf`, `https://github.com/${repository}`);
  git(checkout, 'remote', 'set-url', 'origin', `https://github.com/${repository}`);
  git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  await dependencies(checkout);

  const { port, close } = await listen((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url?.startsWith('/healthz')) {
      let served = 'f'.repeat(40);
      try { served = (readFileSync(join(state, 'deployed'), 'utf8').trim() || served).padEnd(40, '0'); } catch { /* nothing deployed yet */ }
      response.end(JSON.stringify({ ok: true, healthy: true, version: `unreleased ${served.slice(0, 12)}`, commit: served, schema: 0 }));
    } else response.end(JSON.stringify({ actor: { id: 'operator', role: 'admin' }, repository }));
  });
  const url = `http://127.0.0.1:${port}`;

  await mkdir(shim, { recursive: true });
  await writeFile(join(shim, 'docker'), `#!/bin/sh
echo "docker \$*" >> ${JSON.stringify(join(state, 'docker.log'))}
[ "\$1 \$2" = "image pull" ] && exit 1
[ "\$1 \$2" = "image inspect" ] && exit 1
for arg in "$@"; do
  if [ "$prev" = "--tag" ]; then
    tag=\$(echo "\$arg" | sed 's|.*:||')
    case "\$tag" in [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) printf %s "\$tag" > ${JSON.stringify(join(state, 'deployed'))};; esac
  fi
  prev="\$arg"
done
case " \$* " in *" ps --format json"*) echo '{"Service":"db","State":"running"}'; echo '{"Service":"server","State":"running"}';; esac
exit 0\n`, { mode: 0o755 });
  await writeFile(join(shim, 'gh'), `#!/bin/sh\nexit 0\n`, { mode: 0o755 });

  await mkdir(join(install, 'compose'), { recursive: true });
  await writeFile(join(install, 'compose', 'compose.yaml'), `name: graphyard-owner-project\nservices:\n  server:\n    ports: ["127.0.0.1:${port}:4310"]\n`);
  await writeFile(join(install, 'install.json'), `${JSON.stringify({ version: 1, installId: 'owner-project', repository, provider: 'compose', baseBranch: 'main', url,
    deployment: { local: false, port, image: 'mainworks-local:owner-project' }, createdAt: '2026-11-05T00:00:00.000Z', updatedAt: '2026-11-05T00:00:00.000Z' }, null, 2)}\n`);
  await writeFile(join(base, 'master.token'), 'fixture-master-token-0123456789abcdef\n', { mode: 0o600 });
  const masterConfig = { version: 1, url, credentialFile: join(base, 'master.token'), cliPath: join(launcherRoot, 'bin', 'graphyard.mjs'),
    repository, baseBranch: 'main', hostId: 'fixture-host', masterAgentName: 'graphyard-master', workers: [], run: { intervalSeconds: 5 } };
  await mkdir(join(checkout, '.graphyard'), { recursive: true });
  await writeFile(join(checkout, '.graphyard', 'master.json'), `${JSON.stringify(masterConfig, null, 2)}\n`, { mode: 0o600 });
  await writeFile(daemonStatePath(masterConfig as unknown as MasterConfig), JSON.stringify(emptyDaemonState(masterConfig as unknown as MasterConfig)));
  await writeGateRecord(gateRecordPath(checkout), bootstrapGate(repository, a));

  git(checkout, 'worktree', 'add', '--detach', '--quiet', launcherRoot, a);
  await dependencies(launcherRoot);
  const aBundle = await buildFixtureCli(launcherRoot);

  const watch = { out: '', err: '' };
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith('GRAPHYARD_') && !name.startsWith('HERDR_') && value !== undefined) clean[name] = value;
  const child = spawn(process.execPath, [join(launcherRoot, 'bin', 'graphyard.mjs'), 'upgrade', '--watch', '--checkout', deploySrc], {
    cwd: checkout, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...clean, PATH: `${shim}:${clean.PATH}`, GRAPHYARD_CONFIG_HOME: configHome, GRAPHYARD_REPOSITORY_ROOT: checkout, GRAPHYARD_VERIFICATION_SLOTS_DIR: join(base, 'heavy-jobs'), XDG_DATA_HOME: join(base, 'data'), NODE_TEST_CONTEXT: '1' },
  });
  child.stdout!.on('data', data => { watch.out += data; });
  child.stderr!.on('data', data => { watch.err += data; });

  const record = deployRecordPath(checkout);
  const controlRecord = controlPlaneRecordPath(checkout);
  const servedTip = () => readDeployRecord(record)?.tip ?? null;

  const seedRelease = async (sha: string, reuseBundle: Uint8Array) => {
    const release = join(launcherRoot, '.graphyard', 'cli-releases', sha);
    git(checkout, 'worktree', 'add', '--detach', '--quiet', release, sha);
    await dependencies(release);
    await mkdir(join(release, 'dist'), { recursive: true });
    await writeFile(join(release, 'dist', 'cli.mjs'), reuseBundle);
    await mkdir(join(release, '.graphyard'), { recursive: true });
    await writeFile(join(release, '.graphyard', 'cli-ready'), sha);
  };

  try {
    await until(() => existsSync(join(deploySrc, '.git')), 'the watch created its deploy checkout', 150_000, 50);
    // Initial watch logs startup naming release A and an idle pass on A.
    const initialStartupRe = new RegExp(`deploy watch started.*${a.slice(0, 12)}`, 'i');
    const initialIdleRe = new RegExp(`nothing newer than ${a.slice(0, 12)} is verified`, 'i');
    await until(() => initialStartupRe.test(watch.err) && initialIdleRe.test(watch.err),
      `initial watch logged startup and idle pass for ${a.slice(0, 12)}; got:\n${watch.err}`, 10_000, 50);
    assert.match(watch.err, initialStartupRe, `initial watch logs startup naming ${a.slice(0, 12)}`);
    assert.match(watch.err, initialIdleRe, `initial idle pass logs nothing newer than ${a.slice(0, 12)}`);

    // Commit B, verify it, and let the watch deploy B and hand over to release B (with no newer verified commit).
    await writeFile(join(checkout, 'README.md'), `${await readFile(join(checkout, 'README.md'), 'utf8')}\nRelease B.\n`);
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'B: release handover target');
    const b = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    await seedRelease(b, aBundle);
    await writeGateRecord(gateRecordPath(checkout), bootstrapGate(repository, b));

    await until(() => servedTip() === b, 'B is served', 150_000, 50);
    await until(() => /release handover: retry/i.test(watch.err), 'the watch handed itself over to B', 60_000, 50);

    // Wait for the successor process on B to complete at least one idle pass after handover.
    const afterHandover = () => {
      const marker = 'release handover: retry';
      const idx = watch.err.lastIndexOf(marker);
      return idx >= 0 ? watch.err.slice(idx + marker.length) : '';
    };
    const startupRe = new RegExp(`deploy watch started.*${b.slice(0, 12)}`, 'i');
    const idleRe = new RegExp(`nothing newer than ${b.slice(0, 12)} is verified`, 'i');
    await until(() => startupRe.test(afterHandover()) && idleRe.test(afterHandover()) && idleRe.test(readControlPlaneRecord(controlRecord)?.lastPassOutcome ?? ''),
      `successor logged startup for ${b.slice(0, 12)} and idle pass; stderr after handover:\n${afterHandover()}`, 30_000, 50);

    assert.match(watch.err, new RegExp(`serving ${b.slice(0, 12)}`, 'i'), 'deploy pass named what it deployed');
    assert.match(afterHandover(), startupRe, 'successor logs one startup line naming release B');
    assert.match(afterHandover(), idleRe, 'successor logs an idle-pass line naming nothing newer than B');

    // Lead status shows the watch's last pass time and outcome, fresh now and stale after 10 minutes.
    const control = readControlPlaneRecord(controlRecord);
    const passAt = control?.lastPassAt ?? control?.checkedAt;
    assert.ok(passAt, 'control-plane record has a last pass timestamp');
    const passMs = Date.parse(passAt);
    assert.ok(Number.isFinite(passMs), 'last pass timestamp is valid ISO');

    const statusAt = async (atMs: number) => masterStatusReport(
      checkout,
      masterConfig as unknown as MasterConfig,
      async () => ({ work: [], now: new Date(atMs).toISOString() }),
      async () => `${b}\n`,
    );

    const fresh = await statusAt(passMs + 30_000) as Record<string, unknown>;
    assert.equal(typeof fresh.deployWatch, 'string', `lead status includes deployWatch status line; got: ${JSON.stringify(fresh.deployWatch)}`);
    assert.ok((fresh.deployWatch as string).includes(passAt), `fresh status line includes pass time ${passAt}; got: ${fresh.deployWatch}`);
    assert.match(fresh.deployWatch as string, idleRe, `fresh status line includes idle outcome; got: ${fresh.deployWatch}`);
    assert.doesNotMatch(fresh.deployWatch as string, /\bstale\b/i, `fresh status line is not stale at 30s; got: ${fresh.deployWatch}`);

    const almostStale = await statusAt(passMs + 9 * 60_000) as Record<string, unknown>;
    assert.doesNotMatch(almostStale.deployWatch as string, /\bstale\b/i, `status line is not stale at 9m; got: ${almostStale.deployWatch}`);

    const stale = await statusAt(passMs + 10 * 60_000) as Record<string, unknown>;
    assert.match(stale.deployWatch as string, /\bstale\b/i, `status line calls watch stale at 10m; got: ${stale.deployWatch}`);
    assert.ok((stale.deployWatch as string).includes(passAt), `stale status line still includes pass time ${passAt}; got: ${stale.deployWatch}`);
    assert.match(stale.deployWatch as string, idleRe, `stale status line still includes last outcome; got: ${stale.deployWatch}`);
  } finally {
    await close();
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* already gone */ }
    await Promise.race([exited, new Promise(done => setTimeout(done, 1_000))]);
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    await exited;
  }
});
