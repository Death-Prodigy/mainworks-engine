import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runWorkerVerification } from '../src/merge-writer/worker-verification.js';
import type { Work } from '../src/model.js';
import { useTestStore } from './helpers/test-store.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { git as gitIn, gitRepo } from './helpers/git-repo.js';

// This is deliberately a real trial: a host without Docker cannot satisfy placement.
test('integration:worker-verification-placement — exact committed head executes in the private trial and a failing proof stays failed', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('worker-verification', process.cwd());
  const allocations = await temporaryDirectory('trials', root);
  const repository = await temporaryDirectory('repository', root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(repository, '.gitignore'), '.graphyard/\nnode_modules/\n');
  await writeFile(join(repository, 'package.json'), '{"type":"module"}');
  await mkdir(join(repository, 'tests'));
  const source = (fails: boolean) => `
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
test('integration:placed — private container and unnested namespaces', () => {
  assert.equal(existsSync('/etc/graphyard-trial'), true);
  assert.equal(existsSync('/var/run/docker.sock'), false);
  execFileSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', 'true']);
  assert.equal(${fails}, false, 'deliberate criterion failure');
});`;
  await writeFile(join(repository, 'tests/placed.test.ts'), source(false));
  git('add', '.'); git('commit', '-qm', 'passing head');
  const head = git('rev-parse', 'HEAD');
  const work = { key: 'GY-1', criteria: [{ id: 'AC-1', proofs: ['integration:placed'] }] } as Work;
  // Uncommitted candidate edits must never replace the requested head.
  await writeFile(join(repository, 'tests/placed.test.ts'), source(true));
  const passing = await runWorkerVerification(repository, work, { head, epoch: 1, mode: 'verify' }, 'main', allocations);
  assert.equal(passing.record.head, head);
  assert.equal(passing.record.ran[0].result, 'pass');
  assert.equal(passing.record.ran[0].executed, 1);
  git('add', '.'); git('commit', '-qm', 'failing head');
  const failedHead = git('rev-parse', 'HEAD');
  const failing = await runWorkerVerification(repository, work, { head: failedHead, epoch: 1, mode: 'complete' }, 'main', allocations);
  assert.equal(failing.record.head, failedHead);
  assert.equal(failing.record.ran[0].result, 'fail');
  assert.equal(failing.record.ran[0].failed, 1);
});

const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [ { ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' } ];
let store: Store, engine: Engine, url = '';
useTestStore('worker-verification-placement', { leaseSeconds: 600, principals: [operator, ...credentials], credentials }, ctx => { ({ store, engine, url } = ctx); engine.gitRunner = null; });

// Exercise the shipped route and host-loop wiring, with the client under the
// ordinary worker mount/socket boundary. The HTTP server has no usable repo path.
test('integration:worker-verification-placement — confined verify crosses HTTP to the host runner', { timeout: 180_000 }, async t => {
  const [{ daemonEffects }, { readOnlyMountWrapper }, { defaultChildRun }, { randomUUID }] = await Promise.all([
    import('../src/daemon/effects-production.js'), import('../src/master/confinement.js'), import('../src/child-runner.js'), import('node:crypto'),
  ]);
  const root = await temporaryDirectory('verification-http', process.cwd());
  const coordinator = await temporaryDirectory('coordinator', root);
  const repository = await temporaryDirectory('worker', root);
  (await gitRepo({ root: coordinator, files: {} })).git('worktree', 'add', '-qb', 'graphyard/verification', repository);
  const git = (...args: string[]) => gitIn(repository, ...args);
  await writeFile(join(repository, '.gitignore'), '.graphyard/\nnode_modules/\n');
  await writeFile(join(repository, 'package.json'), '{"type":"module"}');
  await mkdir(join(repository, 'tests'));
  const source = (fail: boolean) => `import { test } from 'node:test';
import assert from 'node:assert/strict'; import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
test('integration:placed-http', () => {
  assert.ok(existsSync('/etc/graphyard-trial'));
  assert.equal(existsSync('/var/run/docker.sock'), false);
  execFileSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', 'true']);
  assert.equal(${fail}, false, 'deliberate failure');
});`;
  await writeFile(join(repository, 'tests/placed.test.ts'), source(false));
  git('add', '.'); git('commit', '-qm', 'passing');
  let pump: NodeJS.Timeout | undefined;
  t.after(() => { clearInterval(pump); });
  let work = await lifecycle(engine, operator, { type: 'chore', title: 'Host verification', criteria: [{ id: 'AC-1', text: 'Runs privately', proofs: ['integration:placed-http', 'e2e:fixture'] }] }, { claim: worker, workspace: { host: 'test', path: repository, branch: 'graphyard/verification' } });
  const api = async (path: string, data: unknown, token = 'host-test-token') => {
    const response = await fetch(`${url}/api/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const result = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(result));
    return result;
  };
  await assert.rejects(api('worker-verifications/take', { host: 'test' }, 'worker-test-token'), /Only the host coordinator/);
  await assert.rejects(api('worker-verifications/finish', { id: randomUUID(), error: 'forged' }, 'worker-test-token'), /Only the host coordinator/);
  // The pump reads the host drain beside the managed worktree root's slots (GY-3304), so the
  // config it is handed must resolve one — a stub without run.worktreeRoot makes every take throw.
  const effects = daemonEffects(coordinator, { hostId: 'test', run: { worktreeRoot: coordinator } } as any, { snapshot: async () => ({ work: [], now: new Date().toISOString() }), mutate: api });
  pump = setInterval(() => { void effects.snapshot().catch(() => {}); }, 50);
  const previous = process.env.GRAPHYARD_REPOSITORY_ROOT;
  process.env.GRAPHYARD_REPOSITORY_ROOT = '/server-private/repo-does-not-exist-on-host';
  t.after(() => { if (previous === undefined) delete process.env.GRAPHYARD_REPOSITORY_ROOT; else process.env.GRAPHYARD_REPOSITORY_ROOT = previous; });
  const script = join(root, 'client.mjs');
  await writeFile(script, `
import assert from 'node:assert/strict'; import { createConnection } from 'node:net';
import { requestWorkerVerification } from ${JSON.stringify(new URL('../src/cli/worker-verification.ts', import.meta.url).href)};
await new Promise((resolve, reject) => {
  const socket = createConnection('/var/run/docker.sock');
  socket.on('connect', () => { socket.destroy(); reject(new Error('worker reached Docker')); });
  socket.on('error', resolve);
});
const api = async (path, data) => {
  const response = await fetch(${JSON.stringify(url)} + '/api/' + path, { method: 'POST', headers: { Authorization: 'Bearer worker-test-token', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const result = await response.json(); if (!response.ok) throw new Error(JSON.stringify(result)); return result;
};
try {
  const result = await requestWorkerVerification({ repositoryRoot: () => ${JSON.stringify(repository)}, api }, ${JSON.stringify(work)}, { mode: process.argv[2] });
  console.log(JSON.stringify(result));
} catch (error) { console.log(JSON.stringify({ error: error.message })); }
`);
  // Match a real launch: the host owns the coordinator checkout; the worker can
  // write its separate assigned worktree, including the returned local record.
  const wrapper = readOnlyMountWrapper({ coordinatorRoot: coordinator, sessionDirectory: repository, secretsBus: null });
  const invoke = async (mode: string) => JSON.parse(await defaultChildRun(process.execPath, ['--import', import.meta.resolve('tsx'), script, mode], { cwd: repository, wrapper, timeoutMs: 120_000 }));
  const passing = await invoke('verify');
  assert.equal(passing.record?.head, git('rev-parse', 'HEAD'), JSON.stringify(passing));
  assert.equal(passing.record.ran[0].result, 'pass');
  assert.equal(passing.record.ran[0].executed, 1);
  assert.deepEqual(JSON.parse(await readFile(join(repository, '.graphyard', 'verify', `${work.key}.json`), 'utf8')), passing.record);
  await writeFile(join(repository, 'tests/placed.test.ts'), source(true)); git('add', '.'); git('commit', '-qm', 'failing');
  const failing = await invoke('verify');
  assert.equal(failing.record.ran[0].result, 'fail');
  const records = (await store.events(work.id)).filter(event => event.kind === 'work.self-verified');
  assert.equal(records.length, 2);
  // Events read newest first: pick the failing head's record by its head, not position.
  const failed = records.find(event => event.payload.details.record.head === git('rev-parse', 'HEAD'));
  assert.equal(failed?.payload.details.record.ran[0].failed, 1, JSON.stringify(records.map(event => event.payload.details.record)));
});
