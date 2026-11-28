import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { ensureWarmImage, warmCommitOnHosts } from '../src/merge-writer/remote-shards.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4164 AC-2: The warm build runs as uid 1000 on a trial image whose / is read-only to uid 1000
// (no pre-created /deps or /warm owned by node, as on 2026-11-28 after ensureTrialImage re-tagged
// the pre-GY-3914 graphyard-trial:local image as mainworks-trial:local) and only /home/node is
// writable by uid 1000. Both v2 (ensureWarmImage) and v1 (ensureWarmImageV1) builds must finish
// without 'Permission denied' on /deps or /warm.

const readonlyRoots: string[] = [];
after(() => {
  for (const dir of readonlyRoots) {
    try { chmodSync(dir, 0o755); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

/**
 * Stand-in docker whose trial image root is read-only (mode 0555) with only /home/node writable,
 * reproducing the uid 1000 permission boundary of a trial image that did not pre-create /deps or /warm.
 */
const fakeDocker = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const state = process.env.FAKE_DOCKER_STATE, args = process.argv.slice(2);
fs.appendFileSync(path.join(state, 'calls.jsonl'), JSON.stringify(args) + '\n');
const tagsFile = path.join(state, 'tags.json'), tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {};
const save = () => fs.writeFileSync(tagsFile, JSON.stringify(tags));
const container = name => path.join(state, 'containers', name);
const unlock = dir => {
  if (!fs.existsSync(dir)) return;
  try { fs.chmodSync(dir, 0o755); } catch {}
};
if (args[0] === 'image' && args[1] === 'inspect') {
  const name = args.at(-1);
  if (name === process.env.FAKE_DOCKER_BASE) { console.log('sha256:' + '4164'.repeat(16)); process.exit(0); }
  if (tags[name]) { console.log(tags[name]); process.exit(0); }
  console.error('Error: No such image: ' + name); process.exit(1);
}
if (args[0] === 'images') {
  for (const name of Object.keys(tags)) if (name.split(':')[0] === args[1]) console.log(name);
  process.exit(0);
}
if (args[0] === 'commit') {
  const [name, tag] = args.slice(-2), id = 'sha256:' + require('crypto').randomBytes(32).toString('hex');
  const src = container(name), dst = path.join(state, 'images', id.slice(7));
  unlock(src);
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  fs.chmodSync(src, 0o555);
  tags[tag] = id; save(); process.exit(0);
}
if (args[0] === 'tag') { tags[args[2]] = tags[args[1]]; save(); process.exit(0); }
if (args[0] === 'image' && args[1] === 'rm') { delete tags[args[2]]; save(); process.exit(0); }
if (args[0] === 'rm') {
  const target = container(args.at(-1));
  unlock(target);
  fs.rmSync(target, { recursive: true, force: true });
  process.exit(0);
}
if (args[0] === 'save') { process.exit(0); }
if (args[0] === 'run') {
  const userIdx = args.indexOf('--user');
  if (userIdx === -1 || args[userIdx + 1] !== '1000:1000') {
    console.error('fake docker: expected --user 1000:1000, got ' + args.join(' '));
    process.exit(2);
  }
  const name = args[args.indexOf('--name') + 1], image = args[args.indexOf('--entrypoint') + 2], root = container(name);
  unlock(root);
  fs.rmSync(root, { recursive: true, force: true });
  if (tags[image]) {
    fs.cpSync(path.join(state, 'images', tags[image].slice(7)), root, { recursive: true, verbatimSymlinks: true });
  } else {
    // Trial image without pre-created /deps or /warm: / is non-writable by uid 1000, /home/node is writable.
    fs.mkdirSync(path.join(root, 'home', 'node'), { recursive: true });
  }
  // Keep / read-only to uid 1000 while /home/node stays writable.
  fs.chmodSync(root, 0o555);
  const script = args.at(-1).replace(/(^|[\s"'(=:])\/(home\/node|deps|warm)\b/g, (_, before, dir) => before + root + '/' + dir);
  const ran = spawnSync('/bin/sh', ['-c', script], { stdio: 'inherit' });
  if (args.includes('--rm')) {
    unlock(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.exit(ran.status ?? 1);
}
console.error('fake docker: unexpected ' + args.join(' ')); process.exit(2);
`;

const fakeNpm = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path');
if (process.argv[2] !== 'ci' || !process.argv.includes('--ignore-scripts')) {
  console.error('fake npm: unexpected ' + process.argv.slice(2).join(' '));
  process.exit(2);
}
fs.mkdirSync(path.join(process.cwd(), 'node_modules', 'fixture-pkg'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), 'node_modules', 'fixture-pkg', 'index.js'), 'module.exports = 1;\n');
`;

const fakeSsh = String.raw`#!/usr/bin/env node
if (process.argv.includes('-G')) { console.log('hostname 127.0.0.1\nuser gy-compute'); process.exit(0); }
process.exit(0);
`;

test('integration:warm-image-builds-as-trial-user — warm image build finishes as uid 1000 on a trial image without pre-created /deps or /warm', { timeout: 120_000 }, async () => {
  const base = await temporaryDirectory('warm-trial-user');
  const bin = join(base, 'bin'), state = join(base, 'docker');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(state, 'containers'), { recursive: true });
  readonlyRoots.push(join(state, 'containers'));

  await writeFile(join(bin, 'docker'), fakeDocker);
  await writeFile(join(bin, 'npm'), fakeNpm);
  await writeFile(join(bin, 'ssh'), fakeSsh);
  await chmod(join(bin, 'docker'), 0o755);
  await chmod(join(bin, 'npm'), 0o755);
  await chmod(join(bin, 'ssh'), 0o755);

  const manifest = { name: 'fixture', version: '1.0.0' };
  const { root, head: commit } = await gitRepo({
    root: join(base, 'repo'),
    message: 'trial-user',
    files: {
      'package.json': `${JSON.stringify(manifest)}\n`,
      'package-lock.json': `${JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: { '': manifest } })}\n`,
      'bin/built-entry.mjs': "import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('dist', { recursive: true }); writeFileSync('dist/cli.mjs', 'console.log(\"cli\");\\n'); writeFileSync('dist/server.mjs', 'console.log(\"server\");\\n');\n",
      'bin/graphyard.mjs': "process.exit(0);\n",
    },
  });

  const image = 'mainworks-trial:local';
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, FAKE_DOCKER_BASE: image };
  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, env: { ...env, ...options?.env } });

  const { tag, built } = await ensureWarmImage({ root, commit, image, run, deadline: Date.now() + 60_000 });
  assert.equal(built, true);

  const tags = JSON.parse(await readFile(join(state, 'tags.json'), 'utf8')) as Record<string, string>;
  const imageDir = join(state, 'images', tags[tag]!.slice(7));
  assert.equal(existsSync(join(imageDir, 'home', 'node', 'deps', 'node_modules', 'fixture-pkg', 'index.js')), true, 'dependencies installed under /home/node/deps');
  assert.equal(existsSync(join(imageDir, 'home', 'node', 'warm', 'dist', 'cli.mjs')), true, 'built CLI stored under /home/node/warm/dist');
  assert.equal((await readFile(join(imageDir, 'home', 'node', 'warm', 'commit'), 'utf8')).trim(), commit, 'commit marker written under /home/node/warm/commit');

  const calls = (await readFile(join(state, 'calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  const commitCall = calls.find(call => call[0] === 'commit');
  assert.ok(commitCall, 'warm container was committed');
  const commitText = commitCall.join(' ');
  assert.match(commitText, /ENV GRAPHYARD_WARM_DIR=\/home\/node\/warm/);
  assert.match(commitText, /ENV GRAPHYARD_DEPS_DIR=\/home\/node\/deps/);
  assert.match(commitText, /ENV NODE_COMPILE_CACHE=\/home\/node\/warm\/compile-cache/);

  // v1 warm build (older host helper without prepare-run:2) also finishes as uid 1000 without /deps.
  const warmed = await warmCommitOnHosts({
    root,
    commit,
    image,
    hosts: ['gy-compute@v1box'],
    read: async () => [
      { name: 'local', cores: 4, busy: 0, steal: 0, celsius: null, limit: 85, away: false },
      { name: 'gy-compute@v1box', cores: 4, busy: 0, steal: 0, celsius: null, limit: 85, away: false, verbs: ['probe:1', 'receive-pack:1', 'receive-image:1', 'prepare-run:1', 'run-shard:2', 'fetch-records:1', 'clean:1'] },
    ],
    run,
    deadline: Date.now() + 60_000,
  });
  assert.deepEqual(warmed.failed, [], 'v1 warm build must not fail on a trial image without /deps');
  assert.deepEqual(warmed.pushed, ['gy-compute@v1box']);
});
