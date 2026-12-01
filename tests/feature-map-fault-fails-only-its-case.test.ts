import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runGate } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { runTrialE2eCases, type TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import { onboardingServe } from '../src/model/onboarding-work.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { freePort } from '../src/cli/test-isolation.js';

const commandCase = (id: string, run: string) => JSON.stringify({ id, title: id, target: 'any', required: true,
  steps: [{ kind: 'command', name: id, run }] });

async function fixture(config: object) {
  const yard = await gateWorld('feature-map-fault', { files: {
    'graphyard.json': JSON.stringify({ gate: { core: ['write', 'remove'] }, ...config }),
    'app/app.cjs': "require('http').createServer((q,r)=>r.end('ok')).listen(Number(process.env.PORT),'127.0.0.1')",
    'e2e/cases/write.json': commandCase('write', 'echo executed >> written'),
    'e2e/cases/remove.json': commandCase('remove', 'echo executed >> removed; touch temporary; rm temporary; test ! -e temporary'),
  } });
  const results: TrialE2eCase[][] = [];
  const run = async (commit: string, proofs: readonly string[]) => {
    git(yard.coordinator, 'checkout', '--detach', '-q', commit);
    const cases = await runTrialE2eCases({ worktree: yard.coordinator, mergeSha: commit, proofs,
      env: { PATH: process.env.PATH! }, scratch: yard.base, budgetMs: 30_000,
      holds: async path => existsSync(join(yard.coordinator, path)), log: () => {} });
    results.push(cases);
    return cases;
  };
  const reads = yard.reads({
    trial: async (commit, _files, item) => ({ ...passingTrial,
      e2e: await run(commit, item.criteria.flatMap(criterion => criterion.proofs)) }),
    createWork: async () => ({ key: 'GY-99' }),
  });
  const ports = batchGatePorts({ ...reads, git: reads.git! }, []);
  return { ...yard, ports, results, run };
}

test('integration:feature-map-fault-fails-only-its-case — a command repository gates without serve; placeholder onboarding still holds', async () => {
  // Like Huck: no e2e.serve, but a delivery application serves the command cases.
  const yard = await fixture({ delivery: { mode: 'local', applications: [{ id: 'app', kind: 'node', directory: 'app', start: 'node app.cjs' }], cases: { write: 'app' } } });
  const record = yard.bootstrap();
  const result = await runGate(yard.ports, record);
  assert.equal(result.outcome, 'verified', JSON.stringify(result));
  assert.equal(record.held, null);
  assert.deepEqual(yard.results.flat().map(({ case: id, executed, failed }) => ({ id, executed, failed })).sort((a, b) => a.id.localeCompare(b.id)),
    [{ id: 'remove', executed: 1, failed: 0 }, { id: 'write', executed: 1, failed: 0 }]);
  for (const name of ['written', 'removed']) assert.equal(await readFile(join(yard.coordinator, name), 'utf8'), 'executed\n');
  assert.equal(existsSync(join(yard.coordinator, 'temporary')), false);

  const placeholder = await fixture({ e2e: { serve: onboardingServe } });
  const held = placeholder.bootstrap();
  assert.equal((await runGate(placeholder.ports, held)).outcome, 'held');
  assert.ok(held.held);
  const fault = placeholder.results.flat().find(entry => entry.case === 'graphyard-feature-map');
  assert.equal(fault?.failed, 1);
  assert.match(fault?.failingStep ?? '', /Placeholder serve/);
});

test('integration:feature-map-fault-fails-only-its-case — missing feature map fails alone while real command successes and failures run', async () => {
  const port = await freePort();
  const yard = await fixture({ e2e: { serve: { command: `node app.cjs`, url: `http://127.0.0.1:${port}/`, readySeconds: 10 } } });
  await writeFile(join(yard.coordinator, 'app.cjs'), `require('http').createServer((q,r)=>r.end('ok')).listen(${port},'127.0.0.1')`);
  await writeFile(join(yard.coordinator, 'e2e/cases/remove.json'), commandCase('remove', 'echo attempted >> failed; exit 7'));
  git(yard.coordinator, 'add', '.');
  git(yard.coordinator, 'commit', '-qm', 'Serve app with a failing command and no map');
  const head = git(yard.coordinator, 'rev-parse', 'HEAD');
  const cases = await yard.run(head, ['e2e:graphyard-feature-map', 'e2e:write', 'e2e:remove', 'e2e:missing']);
  assert.deepEqual(cases.find(entry => entry.case === 'missing'), { proof: 'e2e:missing', case: 'missing', executed: 0, failed: 1, missing: true });
  assert.match(cases.find(entry => entry.case === 'graphyard-feature-map')?.failingStep ?? '', /nonempty featureMap/);
  assert.equal(cases.find(entry => entry.case === 'write')?.executed, 1);
  assert.equal(cases.find(entry => entry.case === 'write')?.failed, 0);
  assert.equal(cases.find(entry => entry.case === 'remove')?.executed, 1);
  assert.equal(cases.find(entry => entry.case === 'remove')?.failed, 1);
  assert.doesNotMatch(cases.find(entry => entry.case === 'remove')?.failingStep ?? '', /featureMap/);
  assert.equal(await readFile(join(yard.coordinator, 'written'), 'utf8'), 'executed\n');
  assert.match(await readFile(join(yard.coordinator, 'failed'), 'utf8'), /attempted/);

  // A feature map alone still opts the gate into checking onboarding.
  await writeFile(join(yard.coordinator, 'graphyard.json'), JSON.stringify({ featureMap: [] }));
  git(yard.coordinator, 'add', 'graphyard.json');
  git(yard.coordinator, 'commit', '-qm', 'Declare map without serve');
  assert.deepEqual(await yard.ports.core(git(yard.coordinator, 'rev-parse', 'HEAD')), ['graphyard-feature-map']);
});
