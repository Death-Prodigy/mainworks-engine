import { test } from 'node:test';
import { patchEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { credentialMaskFor, readOnlyMountWrapper } from '../src/master/confinement.js';
import { createRequire } from 'node:module';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { watchPorts, deployHealth } from '../src/cli/upgrade.js';
import { deployOnce, deployRecordPath, readDeployRecord } from '../src/deploy-watch.js';
import { defaultChildRun } from '../src/child-runner.js';
import { restartCause } from '../src/daemon/run.js';
import { listen } from './helpers/http-server.js';
import { buildEntries, builtEntry } from '../bin/built-entry.mjs';

const cliReleasePath = (directory: string, commit: string) => join(directory, 'deploy', 'build', '.graphyard', 'cli-releases', commit);
const activeCliRoot = (root: string) => realpath(join(root, '.graphyard', 'cli-current'));
const source = fileURLToPath(new URL('../', import.meta.url));
const modules = resolve(createRequire(import.meta.url).resolve('tsx'), '../../..');

// Each fixture owns its tsx tree. Other unchanged dependencies may be shared, just as worker
// worktrees share dependencies; the failing installer removes only the candidate's own tree.
async function dependencies(root: string) {
  const target = join(root, 'node_modules');
  await mkdir(target, { recursive: true });
  await Promise.all((await readdir(modules)).map(name =>
    name === 'tsx' ? cp(join(modules, name), join(target, name), { recursive: true }) : symlink(join(modules, name), join(target, name)),
  ));
}

async function maskedSession(root: string, checkout: string, config: string, credential: string, legacy = false) {
  const mask = credentialMaskFor({ cliPath: join(root, 'bin/graphyard.mjs') }, {}, config);
  // Reproduce a session launched by the predecessor: it exposes only its original checkout.
  if (legacy) mask.cli = [root];
  const wrapper = readOnlyMountWrapper({ coordinatorRoot: checkout, sessionDirectory: checkout, credentialMask: mask, secretsBus: null });
  const driver = `
    const fs = require('node:fs'), { execFile } = require('node:child_process');
    try { fs.readFileSync(process.argv[1]); console.log('CREDENTIAL-EXPOSED'); } catch { console.log('CREDENTIAL-HIDDEN'); }
    try { fs.writeFileSync(process.argv[2] + '/write-probe', 'bad'); console.log('CLI-WRITABLE'); } catch { console.log('CLI-READ-ONLY'); }
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, url } = JSON.parse(line);
      execFile(process.execPath, [process.argv[2] + '/bin/graphyard.mjs', 'status'], { env: { ...process.env, GRAPHYARD_URL: url, GRAPHYARD_TOKEN: 'fixture-token' } },
        (error, out, err) => console.log(JSON.stringify({ id, code: error ? error.code : 0, out, err })));
    });`;
  const child = spawn(wrapper[0]!, [...wrapper.slice(1), process.execPath, '-e', driver, credential, root], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, 'CREDENTIAL-HIDDEN', stderr);
  assert.equal((await lines.next()).value, 'CLI-READ-ONLY', stderr);
  let nextId = 0;
  const inflight = new Map<number, { accept: (value: { code: number; out: string; err: string }) => void; reject: (error: Error) => void }>();
  void (async () => {
    for (let next = await lines.next(); !next.done; next = await lines.next()) {
      const { id, ...result } = JSON.parse(next.value) as { id: number; code: number; out: string; err: string };
      const entry = inflight.get(id);
      if (entry) { inflight.delete(id); entry.accept(result); }
    }
    for (const entry of inflight.values()) entry.reject(new Error(stderr || 'masked session exited'));
    inflight.clear();
  })();
  return {
    invoke(url: string) {
      const id = ++nextId;
      return new Promise<{ code: number; out: string; err: string }>((accept, reject) => {
        inflight.set(id, { accept, reject });
        child.stdin.write(JSON.stringify({ id, url }) + '\n');
      });
    },
    async close() { child.stdin.end(); await new Promise<void>(done => child.once('exit', () => done())); },
  };
}

function invoke(root: string, url: string) {
  const child = spawn(process.execPath, [join(root, 'bin/graphyard.mjs'), 'status'], {
    cwd: root, env: { ...process.env, GRAPHYARD_URL: url, GRAPHYARD_TOKEN: 'fixture-token' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
  return new Promise<{ code: number | null; out: string; err: string }>((accept, reject) => {
    child.once('error', reject); child.once('exit', code => accept({ code, out, err }));
  });
}

test('integration:deploy-stable-cli — real CLI loading survives delayed install, failed install, healthy handover and rollback; mismatches remain bounded refusals', async () => {
  // Reuse the repo's already-built CLI bundle instead of copying/committing ~550 src files,
  // recompiling them 7 times through tsx on legacy @ A, and running esbuild 3 times in prepareCliRelease.
  let builtCli = builtEntry(source, 'cli');
  if (!builtCli) { await buildEntries(source); builtCli = builtEntry(source, 'cli')!; }
  const installBuiltCli = async (root: string) => {
    await mkdir(join(root, 'dist'), { recursive: true });
    await copyFile(builtCli!, join(root, 'dist', 'cli.mjs'));
  };
  const base = await temporaryDirectory('deploy-stable-cli');
  const configHome = join(base, "operator's config");
  const checkout = join(base, 'checkout'), directory = join(configHome, 'owner-project');
  await mkdir(checkout); await mkdir(directory, { recursive: true });
  await cp(join(source, 'bin'), join(checkout, 'bin'), { recursive: true });
  for (const file of ['src/cli.ts', 'src/cli/context.ts', 'src/store/schema-lineage.ts']) {
    await mkdir(dirname(join(checkout, file)), { recursive: true });
    await copyFile(join(source, file), join(checkout, file));
  }
  for (const name of ['package.json', 'package-lock.json']) await cp(join(source, name), join(checkout, name));
  const { head: a } = await gitRepo({ root: checkout, message: 'A', files: { '.gitignore': 'node_modules/\n.graphyard/\ndist/\n' } });
  const origin = join(base, 'origin.git'); git(base, 'clone', '-q', '--bare', checkout, origin); git(checkout, 'remote', 'add', 'origin', origin);
  await dependencies(checkout);
  await installBuiltCli(checkout);
  // Also retain a legacy deploy/build CLI, the path workers used before this change.
  const legacy = join(directory, 'deploy', 'build');
  git(checkout, 'worktree', 'add', '--detach', '-q', legacy, a); await dependencies(legacy);
  await installBuiltCli(legacy);
  const pusher = join(base, 'pusher'); git(base, 'clone', '-q', origin, pusher);
  const commit = async (name: string) => {
    await writeFile(join(pusher, 'release.txt'), name); git(pusher, 'add', 'release.txt'); git(pusher, 'commit', '-qm', name);
    const sha = git(pusher, 'rev-parse', 'HEAD'); git(pusher, 'push', '-q', 'origin', 'HEAD:main'); return sha;
  };
  // The fixture's source checkout stays on A even while origin advances.
  let served = a, healthy = true, apiCalls = 0;
  const { url, close } = await listen((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url?.startsWith('/healthz')) response.end(JSON.stringify({ ok: true, healthy, version: `unreleased ${served.slice(0, 12)}`, commit: served, schema: 0 }));
    else { apiCalls++; response.end(JSON.stringify({ fixture: true, commit: served })); }
  });
  await writeFile(join(directory, 'install.json'), JSON.stringify({ version: 1, installId: 'owner-project', repository: 'owner/project', provider: 'compose', baseBranch: 'main', createdAt: 'now', updatedAt: 'now' }));
  // GY-4003: the handover window is a minute; three seconds keeps the true-mismatch case short.
  const restoreEnv = patchEnv({
    GRAPHYARD_CONFIG_HOME: configHome,
    GRAPHYARD_RELEASE_HANDOVER_MS: '3000',
    NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? join(tmpdir(), 'node-compile-cache'),
  });
  let releaseInstall!: () => void, started!: () => void, releaseBuild!: () => void, buildStarted!: () => void;
  let waitForInstall = Promise.resolve(), installStarted = Promise.resolve(), failInstall = false, unhealthy: string | null = null;
  let waitForBuild = Promise.resolve();
  const installs: string[] = [], restarts: string[] = [], previews: string[] = [];
  let pending: Promise<unknown> | undefined;
  const secret = join(directory, 'coordinator.token'); await writeFile(secret, 'must-stay-hidden');
  const sessions = new Map<string, Awaited<ReturnType<typeof maskedSession>>>();
  const load = (root: string) => sessions.get(root)?.invoke(url) ?? invoke(root, url);
  try {
    sessions.set(legacy, await maskedSession(legacy, checkout, configHome, secret, true));
    const ports = await watchPorts({ cliRoot: checkout, repoRoot: checkout, repository: 'owner/project', url, run: async (command, args, options) => {
      // Recognize the predecessor's shell invocation too, so exercising the base fails
      // on its mutation of the active tree, without installing dependencies over the network.
      const oldInstall = command === 'sh' && /^npm ci --prefix "([^"]+)"$/.exec(args[1] ?? '');
      if (command === 'npm' || oldInstall) {
        const root = oldInstall ? oldInstall[1]! : args[args.indexOf('--prefix') + 1]!; installs.push(root); started?.();
        await waitForInstall;
        if (failInstall) {
          await mkdir(join(root, 'node_modules'), { recursive: true });
          await writeFile(join(root, 'node_modules', 'partial'), 'incomplete');
          // Real npm rejects a corrupt candidate lockfile, with no network or shared-tree writes.
          await writeFile(join(root, 'package-lock.json'), '{invalid');
          return defaultChildRun(command, [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], options);
        }
        await dependencies(root); return '';
      }
      if (command === process.execPath && basename(args[0] ?? '') === 'built-entry.mjs') {
        await installBuiltCli(resolve(dirname(args[0]!), '..'));
        return '';
      }
      if (command === process.execPath && args.includes('install')) {
        const root = resolve(args[2]!, '../..'), sha = git(root, 'rev-parse', 'HEAD');
        assert.equal(args[args.indexOf('--source-root') + 1], root, 'plan/apply receives the literal isolated source path, including spaces and apostrophes');
        if (args.includes('--plan')) previews.push(sha);
        else { buildStarted?.(); await waitForBuild; restarts.push(sha); served = sha; healthy = sha !== unhealthy; }
        return '';
      }
      if (command === 'docker') return '';
      return defaultChildRun(command, args, options);
    } });
    assert.notEqual(typeof ports, 'string'); if (typeof ports === 'string') throw new Error(ports);
    ports.health = deployHealth(checkout, url, 1, 0);
    const file = deployRecordPath(checkout);
    const check = async (root = legacy) => { const result = await load(root); assert.equal(result.code, 0, result.err); assert.equal(JSON.parse(result.out).commit, served); return result; };
    const oldLoader = await readFile(join(legacy, 'node_modules/tsx/dist/loader.mjs'));
    const oldSource = await readFile(join(legacy, 'src/cli/context.ts'));
    await check();
    const b = await commit('B');
    waitForInstall = new Promise(done => { releaseInstall = done; }); installStarted = new Promise(done => { started = done; });
    waitForBuild = new Promise(done => { releaseBuild = done; });
    const building = new Promise<void>(done => { buildStarted = done; });
    pending = deployOnce(file, ports, () => {}); await installStarted;
    assert.equal(git(legacy, 'rev-parse', 'HEAD'), a, 'the active legacy CLI source stays unchanged throughout install');
    await Promise.all([check(), check(), check()]);
    assert.equal(git(legacy, 'rev-parse', 'HEAD'), a); assert.equal(git(checkout, 'rev-parse', 'HEAD'), a);
    assert.deepEqual(await readFile(join(legacy, 'node_modules/tsx/dist/loader.mjs')), oldLoader);
    assert.deepEqual(await readFile(join(legacy, 'src/cli/context.ts')), oldSource);
    releaseInstall(); await building;
    await Promise.all([check(), check(), check()]);
    assert.deepEqual(await readFile(join(legacy, 'node_modules/tsx/dist/loader.mjs')), oldLoader);
    assert.deepEqual(await readFile(join(legacy, 'src/cli/context.ts')), oldSource);
    releaseBuild(); assert.equal(await pending, 'deployed');
    assert.equal(await activeCliRoot(legacy), cliReleasePath(directory, b)); await Promise.all([check(), check(checkout)]);
    assert.match(restartCause({ credentialFile: join(base, 'token'), cliPath: join(legacy, 'bin/graphyard.mjs') }, checkout, a) ?? '', /deploy unit serves/);
    assert.equal(await ports.head(), b); assert.deepEqual(previews, [b]);

    const release = cliReleasePath(directory, b);
    sessions.set(release, await maskedSession(release, checkout, configHome, secret));
    await check(release);

    const c = await commit('C'); failInstall = true;
    const restartsBefore = restarts.length;
    assert.equal(await deployOnce(file, ports, () => {}), 'rolled-back');
    assert.equal(restarts.length, restartsBefore, 'failed dependency install never restarts the healthy server');
    assert.equal(readDeployRecord(file)?.tip, b); assert.equal(readDeployRecord(file)?.failed, c);
    assert.match(readDeployRecord(file)?.reason ?? '', /build failed:.*npm/);
    await Promise.all([check(), check(), check()]);
    assert.equal(await activeCliRoot(legacy), cliReleasePath(directory, b));

    failInstall = false; const d = await commit('D'); unhealthy = d;
    assert.equal(await deployOnce(file, ports, () => {}), 'rolled-back');
    assert.equal(served, b); assert.equal(await activeCliRoot(legacy), cliReleasePath(directory, b)); await check();
    assert.equal(installs.filter(path => path === cliReleasePath(directory, b)).length, 1, 'rollback reuses retained dependencies');
    assert.deepEqual(await readFile(join(legacy, 'node_modules/tsx/dist/loader.mjs')), oldLoader);
    assert.deepEqual(await readFile(join(legacy, 'src/cli/context.ts')), oldSource);

    // During server/CLI publication skew, only retries occur. They reload the pointer.
    const e = await commit('E'); await ports.fetch(); await ports.build(e); served = e; healthy = true;
    const during = load(legacy);
    await new Promise(done => setTimeout(done, 900)); await ports.checkout(e);
    await check(release);
    const handedOver = await during; assert.equal(handedOver.code, 0, handedOver.err); assert.match(handedOver.err, /release handover: retry/);
    const callsBefore = apiCalls; served = 'f'.repeat(40);
    const mismatch = await load(legacy);
    assert.equal(mismatch.code, 1); assert.match(mismatch.err, /CLI commit .* and server commit .* differ/);
    assert.ok((mismatch.err.match(/release handover: retry/g) ?? []).length >= 1);
    assert.match(mismatch.err, /still serves another commit after 3s; giving up/);
    assert.equal(apiCalls, callsBefore, 'true mismatch never reaches the API');
  } finally {
    releaseInstall?.(); releaseBuild?.();
    await pending?.catch(() => {});
    for (const session of sessions.values()) await session.close();
    await close();
    restoreEnv();
  }
});
