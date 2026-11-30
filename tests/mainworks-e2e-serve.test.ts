import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { checkoutRepositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { defineScenario } from '../src/scenarios.js';
import { parseCase } from '../src/e2e/case.js';
import { projectCaseSuite } from '../src/release-project.js';
import { runCases, type E2eReport } from '../src/e2e/runner.js';
import { runProcess, type ProcessRunner } from '../src/e2e/steps.js';
import { trialEnvironment } from '../src/merge-writer/trial.js';
import { remoteableTestFile } from '../src/merge-writer/remote-shards.js';
import { freePort } from './helpers/http-server.js';
import { api, apiOk } from './helpers/api.js';


// GY-2969: Mainworks's own graphyard.json declares e2e.serve, so its user-facing items can carry
// e2e: proofs. AC-1: the declared command serves this head's control plane and create-work-item
// passes against it; stopping it removes its database directory. AC-2: create accepts a feature
// carrying e2e:create-work-item under this head's policy.

const checkout = process.cwd();
const policy = checkoutRepositoryPolicy(checkout);

test('unit:mainworks-repo-serves-its-head-for-e2e — the declared serve command passes core product and delivery cases, and stopping it removes its database directory', { timeout: 240_000 }, async t => {
  const serve = policy.e2e.serve;
  assert.ok(serve, 'graphyard.json declares e2e.serve');
  // stdout/stderr stay open while any descendant that inherited them still runs (the shell may exit first).
  const whenClosed = (stream: NodeJS.ReadableStream | null) =>
    !stream || (stream as NodeJS.ReadableStream & { closed?: boolean }).closed
      ? Promise.resolve()
      : new Promise<void>(accept => stream.once('close', () => accept()));
  // The trial's environment: no credential, TMPDIR the serve's own. Readiness is polled from spawn.
  // GY-3893: the bounded waits' timers are unref'd, so a stop that finishes early never holds the process open.
  // GY-4371: run-tests.ts isolates TMPDIR to a fresh per-run directory inside the host tmpdir, while
  // the warm Postgres template cluster lives in the outer tmpdir. Pass that root so both serves copy
  // the warm template instead of running cold initdb + migrations, while graphyard-e2e-serve-* still
  // lives under scratch (TMPDIR) and is removed on stop.
  const hasWarmTemplate = (dir: string) => { try { return readdirSync(dir).some(name => name.startsWith('mainworks-postgres-template-')); } catch { return false; } };
  const templateRoot = process.env.MAINWORKS_POSTGRES_TEMPLATE_ROOT
    || (hasWarmTemplate(tmpdir()) ? tmpdir() : hasWarmTemplate(dirname(tmpdir())) ? dirname(tmpdir()) : tmpdir());
  const startServe = async (label: string, token: string, port: number) => {
    const scratch = await temporaryDirectory(label);
    const url = new URL(serve.url); url.port = String(port);
    const child = spawn('sh', ['-c', serve.command], { cwd: checkout, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...trialEnvironment(process.env), TMPDIR: scratch, MAINWORKS_POSTGRES_TEMPLATE_ROOT: templateRoot, GRAPHYARD_E2E_TOKEN: token, GRAPHYARD_E2E_SERVE_PORT: String(port) } });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
    const descendantsGone = Promise.all([whenClosed(child.stdout), whenClosed(child.stderr)]);
    const answered = until(
      async () => child.exitCode !== null || await fetch(url, { signal: AbortSignal.timeout(2_000) }).then(response => response.ok, () => false),
      `${url} answers`,
      serve.readySeconds * 1000,
      50,
    ).then(() => child.exitCode === null, () => false);
    // Wait for the serving process to finish cleanup (not the shell's exit).
    const stop = async () => {
      process.kill(-child.pid!, 'SIGTERM');
      await Promise.race([descendantsGone, new Promise(accept => setTimeout(accept, 20_000).unref())]);
    };
    const kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } };
    return { scratch, url, answered, stop, kill, output: () => output };
  };
  const token = `trial-${randomUUID()}`;
  // GY-3195: the declared port is shared by every serve on the host (a merge trial, another run of
  // this file); this run serves on a free port of its own so its cases never reach another's server.
  const port = await freePort();
  let otherPort = await freePort();
  while (otherPort === port) otherPort = await freePort();
  // GY-3666 / GY-3692: another serve in this checkout (a worker's, tests/worker-serve-own-port.test.ts) starts and stops
  // beside this run; it starts alongside this run's serve so neither waits on the other's startup.
  const main = await startServe('e2e-serve', token, port);
  const other = await startServe('e2e-serve-other', `other-${randomUUID()}`, otherPort);
  const { scratch, url } = main;
  const ids = ['capacity-limit-redispatch', 'create-work-item', 'every-item-owes-e2e', 'board', 'work-item-detail', 'single-case-criterion-warned'];
  const cases = ids.map(id => {
    const file = `e2e/cases/${id}.json`;
    return { file, definition: parseCase(file, readFileSync(join(checkout, file), 'utf8')) };
  });
  // GY-4371: capacity-limit-redispatch's command step runs its own in-process store and uses nothing
  // from the served URL, so start it beside the serves instead of waiting 3 s for them to answer;
  // when already inside run-tests.ts (GRAPHYARD_TEST_DATABASE_URL set), invoke `node --test` directly
  // against the parent's shared Postgres cluster instead of nesting run-tests.ts -> bounded-tests.mjs.
  const sharedDbProcessRunner: ProcessRunner = (command, args, options) => runProcess(
    process.env.GRAPHYARD_TEST_DATABASE_URL ? command.replace(/\btests\/helpers\/run-tests\.ts\b/, '--test') : command,
    args,
    {
      ...options,
      env: process.env.GRAPHYARD_TEST_DATABASE_URL
        ? { ...options.env, GRAPHYARD_TEST_DATABASE_URL: process.env.GRAPHYARD_TEST_DATABASE_URL, ...(process.env.GRAPHYARD_TEST_PORT ? { GRAPHYARD_TEST_PORT: process.env.GRAPHYARD_TEST_PORT } : {}) }
        : options.env,
    },
  );
  const outcomes: E2eReport['cases'] = [];
  const capacity = cases[0];
  const capacityCommand = { file: capacity.file, definition: { ...capacity.definition, steps: capacity.definition.steps.filter(step => step.kind === 'command') } };
  const capacityHttp = { file: capacity.file, definition: { ...capacity.definition, steps: capacity.definition.steps.filter(step => step.kind !== 'command') } };
  const capacityCommandRun = projectCaseSuite(checkout, token, {
    cases: [capacityCommand], select: () => true, withholdSecrets: true, artifactsDirectory: join(scratch, 'artifacts', 'capacity-command'),
    signal: AbortSignal.timeout(180_000), report: value => { outcomes.push(...value.cases); }, processRunner: sharedDbProcessRunner,
  }).run(url.origin, null);
  try {
    assert.ok(await main.answered, `${url} answered within ${serve.readySeconds}s: ${main.output().slice(-2000)}`);
    // GY-3658: this file runs the delivery-pipeline case, a real nested merge trial that a remote
    // shard's missing nested confinement fails, so the shard split must keep this file local.
    const pinned = t.test('unit:graphyard-e2e-serve-pinned — the serve command answers on the port the run gives it, with the run\'s token, whatever holds the declared port, and this file never goes to a remote shard', async () => {
      assert.equal(remoteableTestFile(readFileSync(new URL(import.meta.url), 'utf8')), false, 'the delivery-pipeline case keeps this file on a local shard');
      assert.notEqual(url.port, new URL(serve.url).port);
      const listed = await api(url.origin, token, 'scenarios');
      assert.equal(listed.status, 200, 'the server on the given port is this run\'s: it accepts the run\'s token');
      // The seed this run's cases read stays this serve's own after the other serve stops.
      try {
        assert.ok(await other.answered, `${other.url} answered within ${serve.readySeconds}s`);
        await other.stop();
      } finally { other.kill(); }
      const seed = JSON.parse(readFileSync(join(checkout, '.graphyard', `e2e-serve-${port}.json`), 'utf8'));
      const own = await api(url.origin, seed.delivery.coordinatorToken, 'scenarios');
      assert.equal(own.status, 200, 'the seed names this serve\'s delivery credentials after another serve stopped');
    });
    const databases = readdirSync(scratch).filter(name => name.startsWith('graphyard-e2e-serve-'));
    assert.equal(databases.length, 1, 'the database lives in one temporary directory under TMPDIR');

    // GY-4371: create-work-item runs in a scratch root with .graphyard linked so its HTTP steps and
    // per-port seed check run against this serve without re-running the 11 checkout-local test files
    // the suite already runs (GY-4003's 9.5 s wait, GY-4008's 7.5 s among them), matching GY-4173/GY-4251.
    const caseRoot = await temporaryDirectory('e2e-serve-case-root', scratch);
    symlinkSync(join(checkout, '.graphyard'), join(caseRoot, '.graphyard'));
    const serverCases = [capacityHttp, ...cases.slice(1)];
    const core = Promise.all([capacityCommandRun, ...serverCases.map((entry, index) => projectCaseSuite(entry.definition.id === 'create-work-item' ? caseRoot : checkout, token, {
      cases: [entry], select: () => true, withholdSecrets: true, artifactsDirectory: join(scratch, 'artifacts', String(index)),
      signal: AbortSignal.timeout(180_000), report: value => { outcomes.push(...value.cases); },
    }).run(url.origin, null))]);

    // GY-3038: the same served head must actually deliver to its scratch bare origin. A push
    // failure after a passing build/test trial must fail this case, never manufacture delivery.
    const delivery = t.test('unit:delivery-pipeline — the case delivers a reviewed exact head and fails after a passing trial when the bare origin is unwritable', async () => {
      const deliveryFile = 'e2e/cases/delivery-pipeline.json';
      const definition = parseCase(deliveryFile, readFileSync(join(checkout, deliveryFile), 'utf8'));
      const deliveryOptions = { url: url.origin, token, environment: 'uat', root: checkout,
        retries: 0, withholdSecrets: true, signal: AbortSignal.timeout(180_000), artifactsDirectory: join(scratch, 'delivery-artifacts') };
      const passed = await runCases([{ file: deliveryFile, definition }], deliveryOptions);
      assert.equal(passed.cases[0]?.verdict, 'passed', JSON.stringify(passed.cases[0]?.failingStep));
      const broken = structuredClone(definition);
      assert.equal(broken.steps[0].kind, 'command');
      if (broken.steps[0].kind === 'command') broken.steps[0].run += ' --unwritable';
      const failed = await runCases([{ file: deliveryFile, definition: broken }], deliveryOptions);
      assert.equal(failed.cases[0]?.verdict, 'failed', 'the same case fails with an unwritable origin');
      assert.match(failed.cases[0]?.failingStep?.reason ?? '', /permission denied|unpacker error|unable to create/i);
      const items = await apiOk(deliveryOptions.url, token, 'work') as any[];
      const refused = items.find(item => item.title.startsWith('Scratch delivery') && item.stage !== 'done');
      assert.ok(refused, 'the failed push leaves the item undelivered');
      assert.equal(refused.delivery, undefined);
      assert.equal(refused.mergeLedger.state, 'intent');
      assert.equal(refused.mergeLedger.trial.build, 'pass', 'the fault reaches the real push after a passing build');
      assert.deepEqual(refused.mergeLedger.trial.proofs['unit:scratch-delivery'], { executed: 1, failed: 0 });
      assert.deepEqual(refused.mergeLedger.trial.proofs['e2e:scratch-delivery'], { executed: 1, failed: 0 }, 'the served scratch head passes its E2E check before the push fails');
    });
    // GY-3893: the delivery case pushes to its own scratch origin and finds its item by its own title, so it
    // runs beside the core cases and pinned check instead of after them.
    await Promise.all([pinned, core, delivery]);
    for (const id of ids) {
      const ran = outcomes.filter(entry => entry.id === id);
      assert.equal(ran.length, id === 'capacity-limit-redispatch' ? 2 : 1, `${id}: every part reported`);
      for (const outcome of ran) assert.equal(outcome.verdict, 'passed', `${id}: ${JSON.stringify(outcome.failingStep ?? outcome)}`);
    }


    await main.stop();
    assert.deepEqual(readdirSync(scratch).filter(name => name.startsWith('graphyard-e2e-serve-')), [], 'stopping the command removes its database directory');
  } finally { main.kill(); other.kill(); }
});

let store: Store, engine: Engine;
const operator: Principal = { id: 'operator', role: 'admin' };

useTestStore('graphyard-e2e-serve', { repository: 'cryptob1/graphyard' }, ctx => {
  ({ store, engine } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});
after(() => { setRepositoryPolicy(defaultRepositoryPolicy); });

test('unit:mainworks-feature-with-e2e-proof-accepted — create accepts a feature for cryptob1/graphyard whose criterion carries e2e:create-work-item under this head’s policy', async () => {
  setRepositoryPolicy(policy);
  await defineScenario(store, operator, { id: 'create-work-item', title: 'An operator creates a work item and finds it in the work list', purpose: 'An operator creates a work item',
    steps: ['POST /api/work', 'GET /api/work'], expected: ['the item is listed'], environment: 'any', runner: 'graphyard-e2e', testPath: 'e2e/cases/create-work-item.json' }, randomUUID());
  const work = await engine.execute(operator, 'create', null, { title: 'A user-visible change', type: 'feature',
    criteria: [{ id: 'AC-1', text: 'An operator creates a work item', proofs: ['e2e:create-work-item'] }] }, randomUUID());
  assert.equal(work.type, 'feature');
  assert.deepEqual(work.criteria[0].proofs, ['e2e:create-work-item']);
});
