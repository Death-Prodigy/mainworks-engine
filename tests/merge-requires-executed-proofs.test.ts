import { freePort } from '../src/cli/test-isolation.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { mergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { mergeOne, runMergeTrial, type MergeRecordEvent } from '../src/merge-writer/executor.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { Principal, Work } from '../src/model.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { apiOk } from './helpers/api.js';

const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'worker', role: 'worker' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const token = 'fixture-coordinator-' + 'x'.repeat(32);
let store: Store, engine: Engine, url = '';
useTestStore('merge-requires-executed-proofs', { repository: 'owner/proofs', credentials: [{ ...coordinator, token }] }, ctx => { ({ store, engine, url } = ctx); });

// The bound command case runs this same real regression inside the native private-root trial.
test('unit:tests/merge-requires-executed-proofs.test.ts integration:merge-requires-executed-proofs — the writer refuses absent, zero-count and failing proofs before pushing; explicit TAP lands through the ordinary control plane', { timeout: 600_000 }, async () => {
  const root = await temporaryDirectory('required-proofs');
  const modes = ['spec', 'missing', 'failed', 'tap'] as const;
  setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

  // Prepare all four isolated repositories and serve ports in parallel so the four merge trials can run concurrently.
  const prepared = await Promise.all(modes.map(async (mode, index) => {
    const directory = join(root, mode);
    const [repo, servePort] = await Promise.all([
      gitRepo({ root: join(directory, 'checkout'), label: `executed-proofs-${mode}`, origin: true }),
      freePort(),
    ]);
    const checkout = repo.root, origin = repo.origin;
    const write = async (path: string, value: string) => { await mkdir(join(checkout, path, '..'), { recursive: true }); await writeFile(join(checkout, path), value); };
    const reporter = mode === 'spec' ? 'spec' : 'tap';
    // Even a command that exits successfully cannot turn a failing TAP case into accepted proof.
    await Promise.all([
      write('package.json', JSON.stringify({ scripts: { test: `node --test --test-reporter=${reporter} proof.cjs${mode === 'failed' ? '; true' : ''}` } })),
      write('proof.cjs', `const { test } = require('node:test');\nconst assert = require('node:assert/strict');\ntest('unit:declared', () => { assert.equal(${mode === 'failed' ? '1, 2' : '1, 1'}); });\n`),
      // The trial serves the real head before running its bound command case.
      write('serve.cjs', `require('node:http').createServer((q,s)=>s.end('ok')).listen(${servePort}, '127.0.0.1');\n`),
      write('graphyard.json', JSON.stringify({
        delivery: { mergeGate: { perCandidate: [], preMerge: [
          { check: 'build', command: 'true', source: 'script', reason: 'fixture' },
          { check: 'test', command: 'npm test', source: 'script', reason: 'fixture' },
        ] } },
        e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.cjs', url: `http://127.0.0.1:${servePort}`, readySeconds: 1 } },
      })),
      write('e2e/cases/fixture.json', JSON.stringify({ id: 'fixture', title: 'Fixture', target: 'any', required: false, steps: [{ kind: 'command', name: 'served head command', run: 'true' }] })),
    ]);
    const gitAsync = (...args: string[]) => defaultChildRun('git', ['-C', checkout, ...args]).then(out => String(out).trim());
    await gitAsync('add', '.');
    await gitAsync('commit', '-qm', 'base');
    await gitAsync('push', '-q', 'origin', 'main');
    const baseTip = String(await defaultChildRun('git', ['-C', origin, 'rev-parse', 'main'])).trim();
    const branch = `graphyard/gy-${index + 1}-1`;
    await gitAsync('checkout', '-qb', branch, baseTip);
    await write('change-0.txt', 'change');
    await gitAsync('add', '.');
    await gitAsync('commit', '-qm', 'change');
    const head = await gitAsync('rev-parse', 'HEAD');
    await gitAsync('checkout', '-q', 'main');
    return { mode, directory, checkout, origin, baseTip, branch, head };
  }));

  // Observe and approve each item sequentially (engine.gitRunner points at each checkout in turn; 'tap' runs last so it remains active for the only pushed merge record).
  const items: Array<(typeof prepared)[number] & { work: Work }> = [];
  engine.baseBranch = 'main';
  for (const entry of prepared) {
    engine.gitRunner = gitRunnerFor(entry.checkout);
    const proof = entry.mode === 'missing' ? 'integration:absent' : 'unit:declared';
    const work = await lifecycle(engine, operator, { type: 'chore', title: `${entry.mode}-0`, criteria: [{ id: 'AC-1', text: 'Works', proofs: [proof, 'e2e:fixture'] }, { id: 'AC-2', text: 'Observe after deployment', proofs: ['manual:post-deploy/observed'] }] }, { claim: worker, workspace: { host: 'fixture', path: join(entry.directory, entry.branch), branch: entry.branch }, submit: { head: entry.head } });
    assert.equal(work.gates.find(gate => gate.name === 'build')?.passed, true);
    assert.equal(work.gates.find(gate => gate.name === 'review')?.passed, true);
    items.push({ ...entry, work });
  }

  await Promise.all(items.map(async ({ mode, directory, checkout, origin, baseTip, work: initialWork }) => {
    let pushes = 0;
    const records: { key: string; event: MergeRecordEvent }[] = [];
    // The bound E2E runs in the normal private root, including nested trial wrappers.
    // A worker has no Docker socket and already inherits confinement: fixture commands run
    // directly there, with the same real output and the trusted harness resolved locally.
    const fixtureRun: ChildRun = async (command, args, options) => {
      if (command === 'git' && args.includes('push')) pushes++;
      // This tiny E2E child must exit after its server stops, without waiting out the
      // 20-second shutdown grace timer on every trial.
      if (args.includes('/mainworks-harness/node_modules/tsx/dist/loader.mjs')) options = { ...options, timeoutMs: 15_000 };
      if (!existsSync('/etc/graphyard-trial') && options?.wrapper?.length) {
        if (args.includes('/mainworks-harness/node_modules/tsx/dist/loader.mjs')) {
          const script = args.at(-1)!;
          const harness = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
          await writeFile(script, (await readFile(script, 'utf8')).replaceAll('/mainworks-harness', harness));
          args = args.map(arg => arg === '/mainworks-harness/node_modules/tsx/dist/loader.mjs' ? fileURLToPath(new URL(import.meta.resolve('tsx'))) : arg);
        }
        return defaultChildRun(command, args, { ...options, wrapper: [] });
      }
      return defaultChildRun(command, args, options);
    };
    const reads = mergeWriterReads(masterConfigSchema.parse({ version: 1, repository: 'owner/proofs', baseBranch: 'main', url, credentialFile: '/unused', cliPath: '/unused', githubAppId: 1, hostId: 'fixture', masterAgentName: 'fixture', workers: [], run: { mergeWriter: { deployKeyFile: join(directory, 'unused-key') } } }), checkout,
      fixtureRun, {
        base: join(directory, 'managed'),
        trial: input => runMergeTrial({ ...input, retries: 0, attribute: false }),
        record: async (work, event) => {
          records.push({ key: work.key, event });
          await apiOk(url, token, `work/${work.id}/merge-record`, { body: event });
        },
      });
    const result = { work: initialWork, outcome: await mergeOne(reads, initialWork) };
    assert.ok('outcome' in result, JSON.stringify(result));
    assert.equal(result.outcome.outcome, mode === 'tap' ? 'merged' : 'refused', `${mode}: ${JSON.stringify(result)}`);
    const work: Work = (await store.workDocument(result.work.id))!;
    assert.equal(!!work.delivery, mode === 'tap');
    const trials = records.filter(entry => entry.key === work.key && entry.event.kind === 'trial').map(entry => entry.event);
    assert.ok(trials.length >= 1, 'the trial history is retained');
    for (const trial of trials) {
      assert.ok(trial.kind === 'trial' && trial.outcome === 'verdict');
      assert.equal(trial.build, 'pass', JSON.stringify(result.outcome)); assert.deepEqual(trial.tests.failed, []);
      assert.deepEqual(trial.proofs[mode === 'missing' ? 'integration:absent' : 'unit:declared'], { executed: mode === 'spec' || mode === 'missing' ? 0 : 1, failed: mode === 'failed' ? 1 : 0 });
    }
    if (mode !== 'tap') assert.match(work.mergeLedger!.refusal!.reason, new RegExp(`${mode === 'missing' ? 'integration:absent' : 'unit:declared'}.*executed > 0.*failed = 0`));
    assert.equal(pushes, mode === 'tap' ? 1 : 0, 'no refused trial invokes the leased push');
    assert.equal(git(origin, 'rev-parse', 'main') === baseTip, mode !== 'tap', 'remote main changes only for positive passing counts');
  }));
});
