import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtEntry } from '../bin/built-entry.mjs';
import { databaseUrl } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { upSteps } from '../src/up.js';

// GY-3214: a host that holds no Mainworks checkout goes from `npx @cryptob1/graphyard up` to a working
// install. The npm registry and the image registry are local ones standing in for npm and GHCR,
// Mainworks's upstream is a local repository Git is pointed at, and docker, gh and the dependency
// install are stand-ins on PATH (a trial has no Docker daemon, GitHub or network); everything
// else — npm publish, npx, the launcher, the clone, `up` and the control plane — is the real thing,
// run as subprocesses of a fresh home that never names a Mainworks path.

const source = fileURLToPath(new URL('..', import.meta.url));
const body = async (request: IncomingMessage) => { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer); return Buffer.concat(chunks); };

/** Whether the publisher bundle is already at least as new as its source modules. */
function publisherFresh() {
  const bundle = join(source, 'scripts', 'publish-verified.mjs');
  if (!existsSync(bundle)) return false;
  const built = statSync(bundle).mtimeMs;
  return ['publish-verified.ts', 'child-runner.ts', 'release.ts', 'setting.ts']
    .every(file => statSync(join(source, 'src', file)).mtimeMs <= built);
}

/** A local npm registry: what `npm publish` puts is what `npx` gets. */
async function npmRegistry() {
  const packages = new Map<string, any>(), tarballs = new Map<string, Buffer>();
  const { url } = await listen(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://registry').pathname);
    if (request.method === 'PUT') {
      const put = JSON.parse((await body(request)).toString());
      const held = packages.get(put.name) ?? { name: put.name, 'dist-tags': {}, versions: {} };
      Object.assign(held.versions, put.versions); Object.assign(held['dist-tags'], put['dist-tags']);
      for (const [file, attachment] of Object.entries<any>(put._attachments ?? {})) tarballs.set(`/${put.name}/-/${file}`, Buffer.from(attachment.data, 'base64'));
      packages.set(put.name, held);
      return response.writeHead(201, { 'content-type': 'application/json' }).end('{}');
    }
    if (tarballs.has(path)) return response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarballs.get(path));
    const held = packages.get(path.slice(1));
    response.writeHead(held ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(held ?? {}));
  }, { after });
  return { url: `${url}/`, packages };
}

/** A local image registry + in-process docker daemon state so `docker` image commands need no Node startup per call. */
async function imageRegistry() {
  const tags = new Map<string, string>(), pulls: string[] = [], localImages: Record<string, string> = {};
  const manifestKey = (ref: string) => { const slash = ref.indexOf('/'), colon = ref.lastIndexOf(':'); return `${ref.slice(slash + 1, colon)}:${ref.slice(colon + 1)}`; };
  const { url } = await listen(async (request, response) => {
    if (request.url === '/_docker' && request.method === 'POST') {
      const rawArgs = (await body(request)).toString().split('\0').slice(0, -1);
      const words = rawArgs.join(' ');
      const args = rawArgs[0] === 'image' ? rawArgs.slice(1) : rawArgs;
      const tagged = () => args.flatMap((arg, index) => args[index - 1] === '--tag' ? [arg] : []);
      const fail = (text: string) => response.writeHead(400).end(`${text}\n`);
      if (args[0] === 'build' || words.startsWith('buildx build')) {
        const stamp = args.find(arg => arg.startsWith('GRAPHYARD_BUILD_SHA='))?.slice(20) ?? 'unstamped';
        for (const tag of tagged()) {
          localImages[tag] = stamp;
          if (args.includes('--push')) tags.set(manifestKey(tag), stamp);
        }
        return response.writeHead(200).end();
      }
      if (args[0] === 'push') {
        if (!localImages[args[1]]) return fail(`no such image ${args[1]}`);
        tags.set(manifestKey(args[1]), localImages[args[1]]);
        return response.writeHead(200).end();
      }
      if (args[0] === 'pull') {
        const key = manifestKey(args[1]);
        pulls.push(key);
        if (!tags.has(key)) return fail(`manifest unknown: ${args[1]}`);
        localImages[args[1]] = tags.get(key)!;
        return response.writeHead(200).end();
      }
      if (args[0] === 'tag') {
        if (!localImages[args[1]]) return fail(`no such image ${args[1]}`);
        localImages[args[2]] = localImages[args[1]];
        return response.writeHead(200).end();
      }
      if (args[0] === 'rm') {
        for (const image of args.slice(1)) delete localImages[image];
        return response.writeHead(200).end();
      }
      return response.writeHead(200).end();
    }
    if (request.url === '/_docker/images') return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(localImages));
    const [, name, tag] = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(request.url!) ?? [];
    if (request.method === 'PUT') tags.set(`${name}:${tag}`, (await body(request)).toString()); else pulls.push(`${name}:${tag}`);
    response.writeHead(request.method === 'PUT' || tags.has(`${name}:${tag}`) ? 200 : 404).end(tags.get(`${name}:${tag}`) ?? '');
  }, { after });
  return { url, host: new URL(url).host, tags, pulls, localImages };
}

/** docker, gh, npm, ssh, herdr, systemctl and tailscale as a trial can have them: docker talks to the image registry; `npm ci` links this checkout's installed dependencies. */
async function standIns(directory: string, origin: string, tree: string, registryUrl: string) {
  const modules = dirname(dirname(createRequire(join(source, 'package.json')).resolve('tsx/package.json')));
  const tools = dirname(process.execPath);
  // Trivial docker probes run in shell; image ops call the in-process registry over curl (~4 ms vs ~60 ms Node startup); compose up starts the server in Node.
  await writeFile(join(directory, 'docker'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(join(directory, 'docker.log'))}
case "$1" in
  info|login) exit 0;;
  version) echo 27.0.0; exit 0;;
  compose)
    case "$2" in
      version) echo 2.29.0; exit 0;;
    esac
    case " $* " in
      *" ps "*)
        project=""
        while [ $# -gt 0 ]; do
          if [ "$1" = "--project-directory" ]; then project="$2"; break; fi
          shift
        done
        if [ -f "$project/server.pid" ] && kill -0 "$(cat "$project/server.pid")" 2>/dev/null; then
          printf '[{"Service":"db","State":"running"},{"Service":"server","State":"running"}]\\n'
        fi
        exit 0;;
      *" logs "*)
        project=""
        while [ $# -gt 0 ]; do
          if [ "$1" = "--project-directory" ]; then project="$2"; break; fi
          shift
        done
        [ -f "$project/server.log" ] && cat "$project/server.log"
        exit 0;;
      *" up "*)
        exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(directory, 'docker-up.mjs'))} "$@"
        ;;
    esac
    exit 0;;
esac
printf '%s\\0' "$@" | exec curl -sSf -X POST -H 'content-type: application/octet-stream' --data-binary @- ${JSON.stringify(`${registryUrl}/_docker`)}
`);
  await writeFile(join(directory, 'docker-up.mjs'), `import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const project = args[args.indexOf('--project-directory') + 1], pid = join(project, 'server.pid'), sig = join(project, 'server.sig');
const running = () => { try { process.kill(Number(readFileSync(pid, 'utf8')), 0); return true; } catch { return false; } };
const bundle = readFileSync(join(project, 'compose.yaml'), 'utf8');
const image = /image: (mainworks-local\\S*)/.exec(bundle)[1];
const images = await (await fetch(${JSON.stringify(`${registryUrl}/_docker/images`)})).json();
if (!images[image]) { console.error('pull access denied for ' + image); process.exit(1); }
const rawEnv = readFileSync(join(project, 'server.env'), 'utf8');
const desired = images[image] + '\\0' + bundle + '\\0' + rawEnv;
if (running() && existsSync(sig) && readFileSync(sig, 'utf8') === desired) process.exit(0);
if (running()) { process.kill(Number(readFileSync(pid, 'utf8'))); while (running()) await new Promise(accept => setTimeout(accept, 10)); }
const env = Object.fromEntries(rawEnv.split('\\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
const log = openSync(join(project, 'server.log'), 'a');
const port = /127\\.0\\.0\\.1:(\\d+):4310/.exec(bundle)[1];
const server = spawn(process.execPath, ['dist/server.mjs'], { cwd: ${JSON.stringify(tree)}, detached: true, stdio: ['ignore', log, log],
  env: { PATH: process.env.PATH, ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), ...env, HOST: '127.0.0.1', PORT: port, DATABASE_URL: readFileSync(${JSON.stringify(join(directory, 'database-url'))}, 'utf8').trim(), GRAPHYARD_REPOSITORY_ROOT: /"([^"]+):\\/repo"/.exec(bundle)[1], GRAPHYARD_BUILD_SHA: images[image] } });
writeFileSync(pid, String(server.pid));
writeFileSync(sig, desired);
server.unref();
// Ready on return where it can be within one of setup's own 3 s health polls, which setup then need not sit out.
const health = 'http://127.0.0.1:' + port + '/healthz';
for (const until = Date.now() + 3000; Date.now() < until && running() && !(await fetch(health, { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok;) await new Promise(accept => setTimeout(accept, 10));
`);
  await writeFile(join(directory, 'gh'), `#!/bin/sh
echo "$*" >> ${JSON.stringify(join(directory, 'gh.log'))}
keys=${JSON.stringify(join(directory, 'deploy-key'))}
case "$*" in
  "repo view"*) echo '{"name":"scratch"}';;
  "repo deploy-key list"*) if [ -f "$keys" ]; then printf '[{"id":1,"title":"merge writer","key":"%s"}]\\n' "$(cat "$keys")"; else echo '[]'; fi;;
  "repo deploy-key add"*) cp "$4" "$keys";;
  "config get user"*) echo fresh;;
  "auth status"*) echo 'Logged in to github.com account fresh';;
esac
`);
  await writeFile(join(directory, 'npm'), `#!/bin/sh
if [ "$1" = "ci" ]; then
  prefix=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "--prefix" ]; then prefix="$2"; break; fi
    shift
  done
  mkdir -p "$prefix/node_modules"
  ln -s ${JSON.stringify(modules)}/* ${JSON.stringify(modules)}/.bin "$prefix/node_modules/"
  exit 0
fi
exec ${JSON.stringify(join(tools, 'npm'))} "$@"
`);
  // GitHub over SSH: the scratch repository's bare origin, whatever key is presented.
  await writeFile(join(directory, 'ssh'), `#!/bin/sh\nfor last; do :; done\nexec \${last%% *} ${JSON.stringify(origin)}\n`);
  // A trial has no systemd user manager, so Herdr's server cannot be kept running: setup leaves Herdr out and says so.
  await writeFile(join(directory, 'herdr'), '#!/bin/sh\n[ "$1" = --version ] && echo herdr 0.0.0 && exit 0\necho "no Herdr server on this host" >&2; exit 1\n');
  await writeFile(join(directory, 'systemctl'), '#!/bin/sh\necho "no systemd user manager on this host" >&2; exit 1\n');
  // The host's own tailscale takes 2 s to say its daemon is unreachable from a trial.
  await writeFile(join(directory, 'tailscale'), '#!/bin/sh\necho "no tailscaled on this host" >&2; exit 1\n');
  for (const name of ['docker', 'gh', 'npm', 'ssh', 'herdr', 'systemctl', 'tailscale']) chmodSync(join(directory, name), 0o755);
  return { path: `${directory}:${tools}:/usr/bin:/bin`, log: (name: string) => existsSync(join(directory, `${name}.log`)) ? readFileSync(join(directory, `${name}.log`), 'utf8').split('\n').filter(Boolean) : [] };
}

/** A child as the fresh account runs it: its output, and its exit code. */
function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(accept => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => accept({ code: code ?? 1, stdout, stderr }));
  });
}

test('e2e:clean-host-npx-up — a fresh account runs npx @cryptob1/graphyard up against a published commit and gets a served control plane from a Git release tree and pulled images', { timeout: 900_000 }, async () => {
  // Start Postgres database creation immediately so it overlaps upstream git setup and npm/image publish.
  const dbReady = databaseUrl('npx_up');
  // Beside the checkout, not under the temporary directory: setup refuses a repository checked out where a reboot removes it.
  const [base, npm, images] = await Promise.all([
    temporaryDirectory('.npx-up', source).then(dir => realpathSync(dir)),
    npmRegistry(),
    imageRegistry(),
  ]);
  const upstream = join(base, 'upstream'), home = join(base, 'home'), stubs = join(base, 'bin'), repository = join(base, 'scratch'), origin = join(base, 'origin.git');
  for (const directory of [home, stubs]) await mkdir(directory);

  // Mainworks's upstream: one root commit on `main` holding this checkout's runtime files.
  // When tracked runtime files are clean (always true in trials), build the tree directly from HEAD's
  // object store via mktree + commit-tree (~20 ms, zero file copies, omits ~2,600 test/doc/media files
  // so git archive, git clone, git checkout and teardown stay fast).
  const runtimePaths = ['bin', 'src', 'scripts', 'package.json', '.gitignore', 'compose.yaml', 'Dockerfile', 'tsconfig.json'];
  const clean = (() => { try { execFileSync('git', ['-C', source, 'diff-index', '--quiet', 'HEAD', '--', ...runtimePaths], { stdio: 'ignore' }); return true; } catch { return false; } })();
  let commit: string;
  if (clean) {
    git(base, 'init', '-q', '-b', 'main', upstream);
    const commonDir = git(source, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    await writeFile(join(upstream, '.git', 'objects', 'info', 'alternates'), `${join(commonDir, 'objects')}\n`);
    const entries = execFileSync('git', ['-C', source, 'ls-tree', 'HEAD', '--', ...runtimePaths], { encoding: 'utf8' });
    const tree = execFileSync('git', ['-C', upstream, 'mktree'], { input: entries, encoding: 'utf8' }).trim();
    commit = execFileSync('git', ['-C', upstream, 'commit-tree', tree, '-m', 'verified'], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    }).trim();
    git(upstream, 'update-ref', 'refs/heads/main', commit);
  } else {
    await gitRepo({ root: upstream });
    const files = execFileSync('git', ['-C', source, 'ls-files', '-z', '--', ...runtimePaths], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(file => file && existsSync(join(source, file)));
    execFileSync('cp', ['-P', '--parents', '--', ...files, upstream], { cwd: source });
    git(upstream, 'add', '-A'); git(upstream, 'commit', '-q', '-m', 'verified');
    commit = git(upstream, 'rev-parse', 'HEAD');
  }

  // What the image build adds to that tree: the built dashboard and server (ignored by Git, so the tree stays the commit's).
  // Reuse the checkout's already-built server entry (run-tests.ts builds it once per run) and dashboard HTML instead of running a fresh vite+esbuild pass per test.
  const serverBundle = builtEntry(source, 'server');
  const built = (async () => {
    const dist = join(upstream, 'dist');
    mkdirSync(dist, { recursive: true });
    if (existsSync(join(source, 'dist', 'index.html'))) {
      symlinkSync(join(source, 'dist', 'index.html'), join(dist, 'index.html'));
      if (existsSync(join(source, 'dist', 'assets'))) symlinkSync(join(source, 'dist', 'assets'), join(dist, 'assets'));
    } else {
      const vite = join(dirname(createRequire(join(source, 'package.json')).resolve('vite/package.json')), 'bin', 'vite.js');
      assert.equal((await run(process.execPath, [vite, 'build', '--configLoader', 'runner'], { cwd: clean ? source : upstream, env: process.env })).code, 0, vite);
      if (clean) {
        symlinkSync(join(source, 'dist', 'index.html'), join(dist, 'index.html'));
        if (existsSync(join(source, 'dist', 'assets'))) symlinkSync(join(source, 'dist', 'assets'), join(dist, 'assets'));
      }
    }
    if (serverBundle) {
      symlinkSync(serverBundle, join(dist, 'server.mjs'));
    } else {
      assert.equal((await run(process.execPath, [join(source, 'bin/built-entry.mjs')], { cwd: clean ? source : upstream, env: process.env })).code, 0, 'bin/built-entry.mjs');
      if (clean) symlinkSync(join(source, 'dist', 'server.mjs'), join(dist, 'server.mjs'));
    }
  })();

  // Actions and this offline proof build and invoke the exact same publisher entry point.
  const tools = await standIns(stubs, origin, upstream, images.url);
  const published = { npm_config_registry: npm.url, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false', GRAPHYARD_IMAGE_REGISTRY: `${images.host}/cryptob1` };
  if (!publisherFresh()) execFileSync(process.execPath, ['scripts/build-publisher.mjs'], { cwd: source });
  const publishing = run(process.execPath, [join(source, 'scripts/publish-verified.mjs')], { cwd: upstream,
    env: { ...process.env, ...published, GRAPHYARD_PUBLISH_COMMIT: commit, NPM_TOKEN: 'stand-in', GITHUB_TOKEN: 'stand-in', PATH: tools.path } });

  // A fresh account: an empty home, Git pointed at the local upstream, and a scratch repository. Prepare while publish runs.
  const clock = join(base, 'up-clock.cjs');
  const accountReady = (async () => {
    await writeFile(join(home, '.gitconfig'), `[url "${upstream}"]\n\tinsteadOf = https://github.com/cryptob1/graphyard\n[user]\n\tname = Fresh\n\temail = fresh@example.com\n`);
    git(base, 'init', '-q', '--bare', '-b', 'main', origin);
    await gitRepo({ root: repository, message: 'first', files: { 'package.json': JSON.stringify({ name: 'scratch', scripts: { test: 'node --eval 0' } }) } });
    git(repository, 'push', '-q', origin, 'main'); git(repository, 'remote', 'add', 'origin', 'git@github.com:owner/scratch.git');
    // GY-3857: nobody signs in here, so `up` need not sit out its minute. In its process alone a poll sleep is
    // short, and once it has asked for the sign-in its clock reads past the wait it was given.
    await writeFile(clock, `if (process.argv[2] === 'up') {
  const timer = setTimeout, now = Date.now, error = console.error;
  const resolver = String(Promise.withResolvers().resolve);
  let ahead = 0;
  globalThis.setTimeout = (callback, ms, ...rest) => timer(callback, ms === 5000 && String(callback) === resolver ? 1 : ms, ...rest);
  Date.now = () => now() + ahead;
  console.error = (...words) => { if (String(words[0]).includes('"kind":"handoff","step":"accounts"')) ahead = 60_000; error(...words); };
}
`);
  })();

  const [publication] = await Promise.all([publishing, built, accountReady, dbReady.then(url => writeFile(join(stubs, 'database-url'), url))]);
  assert.equal(publication.code, 0, publication.stderr);
  const outcome = JSON.parse(publication.stdout.trim());
  assert.deepEqual([...images.tags.keys()].sort(), [`cryptob1/graphyard-trial:${commit}`, 'cryptob1/graphyard-trial:verified', `cryptob1/graphyard:${commit}`, 'cryptob1/graphyard:verified']);
  assert.equal(npm.packages.get('@cryptob1/graphyard')['dist-tags'].latest, outcome.version);

  const tmpDir = process.env.TMPDIR ?? '/tmp';
  const env = { HOME: home, PATH: tools.path, LANG: 'C.UTF-8', TMPDIR: tmpDir, NODE_COMPILE_CACHE: join(base, 'compile-cache'), NODE_OPTIONS: `--require=${JSON.stringify(clock)}`, ...published };

  const mainworks = (...args: string[]) => run('npx', ['--yes', '@cryptob1/graphyard', ...args], { cwd: repository, env });
  after(() => { for (const pid of [join(home, '.config', 'mainworks', 'owner-scratch', 'compose', 'server.pid')]) { try { process.kill(Number(readFileSync(pid, 'utf8'))); } catch { /* never started */ } } });

  // The README's one command, with the agent flags a session without a terminal passes.
  const up = await mainworks('up', '--repo', 'owner/scratch', '--agent', '--wait', '1');
  const result = JSON.parse(up.stdout.slice(up.stdout.indexOf('{')));
  const events = up.stderr.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.deepEqual(result.completed, upSteps.slice(0, upSteps.indexOf('accounts')), `${up.stderr.slice(-4000)}\n${result.next}`);
  // A fresh account has signed in to no AI coding account yet: that is the one step left to its person, at the Setup link.
  assert.equal(up.code, 3, result.next);
  assert.match(result.next, /Still waiting on Connect an AI coding account/);

  // The code it runs is a Git clone of the upstream at the published commit, under the install — so the loop, upgrade and the deploy watch move it with Git.
  const release = join(home, '.config', 'mainworks', 'owner-scratch', 'deploy', 'build', '.graphyard', 'cli-releases', commit);
  assert.deepEqual(readdirSync(dirname(release)), [commit]);
  assert.equal(git(release, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(release, 'config', '--get', 'remote.origin.url'), 'https://github.com/cryptob1/graphyard');
  assert.equal(JSON.parse(readFileSync(join(repository, '.mainworks', 'master.json'), 'utf8')).cliPath, join(release, 'bin', 'graphyard.mjs'), 'the loop is recorded to run from the release tree, not from the npm cache');

  // Both images were pulled by that commit from the registry; nothing was built on this host.
  assert.ok(images.pulls.includes(`cryptob1/graphyard:${commit}`) && images.pulls.includes(`cryptob1/graphyard-trial:${commit}`), images.pulls.join(', '));
  const installing = tools.log('docker').slice(tools.log('docker').findIndex(line => line.startsWith('image pull ')));
  assert.deepEqual(installing.filter(line => /^(build|buildx) /.test(line)), [], 'the install builds no image');
  assert.equal(images.localImages['mainworks-local:owner-scratch'], commit, 'the control plane runs the pulled image');
  assert.equal(readFileSync(join(release, '.graphyard', 'trial-image'), 'utf8').trim(), `${images.host}/cryptob1/graphyard-trial:${commit}`, 'merge trials run the pulled trial image');

  // The dashboard is served by the published commit, and the README's next commands work the same way. None writes, so they run together.
  const server = new URL(result.setupUrl).origin;
  const [healthRes, dashboard, status, master, plan] = await Promise.all([
    fetch(`${server}/healthz`),
    fetch(server),
    mainworks('status', 'GY-1'),
    mainworks('master', 'status'),
    mainworks('upgrade', '--plan'),
  ]);
  const health = await healthRes.json() as { ok: boolean; commit: string };
  assert.deepEqual([health.ok, health.commit], [true, commit]);
  assert.equal(dashboard.status, 200);
  const page = await dashboard.text();
  assert.match(page, /<title>[^<]*Mainworks/);
  assert.doesNotMatch(page, /<title>[^<]*Graphyard/i);

  // Setup filed the onboarding change as the install's first work item, and a later `npx @cryptob1/graphyard` runs the installed release.
  const onboarding = events.find(event => event.step === 'onboarding' && event.state === 'done');
  assert.match(onboarding.detail, /filed as GY-1 for the loop to review and merge/);

  assert.equal(status.code, 0, status.stderr);
  const item = JSON.parse(status.stdout);
  assert.deepEqual([item.key, item.stage !== 'done', !!item.submission], ['GY-1', true, true], 'the onboarding change is submitted and waits for review');
  assert.ok(!status.stderr.includes('Fetching Mainworks'), 'the release is fetched once');
  assert.equal(JSON.parse(master.stdout).controlPlane.reachable, true, master.stderr);
  assert.equal(plan.code, 0, plan.stderr);
  assert.ok(plan.stdout.includes(`git -C "${release}/" checkout --detach`), plan.stdout);
});
