import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { bootstrapGate, gateChecks } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { loadCases } from '../src/e2e/case.js';
import { gitRepo } from './helpers/git-repo.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const e2eCase = (id: string, secrets?: string[]) => JSON.stringify({
  id,
  title: `${id} case`,
  target: 'uat',
  ...(secrets ? { secrets } : {}),
  steps: [{ kind: 'command', run: 'true' }],
});

test('unit:batch-gate-skips-secret-cases — batch gate catalog omits secret-declaring cases and keeps plain and empty-secrets cases, while release loading keeps all', async () => {
  const root = await temporaryDirectory('batch-gate-skips-secret-cases');
  const { head } = await gitRepo({
    root,
    files: {
      'e2e/cases/secret-case.json': e2eCase('secret-case', ['API_KEY']),
      'e2e/cases/plain-case.json': e2eCase('plain-case'),
      'e2e/cases/empty-secrets.json': e2eCase('empty-secrets', []),
    },
  });
  const reads = mergeWriterReadsFixture({ fetch: async () => head, holds: async () => true, git: async args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }) });

  const ports = batchGatePorts(reads, []);
  const catalog = await ports.catalog(head);
  assert.deepEqual([...catalog].sort(), ['empty-secrets', 'plain-case']);

  const checks = await gateChecks(ports, bootstrapGate('owner/project', head), head, [], true);
  assert.ok(checks.includes('e2e:plain-case'), 'gate includes the plain case');
  assert.ok(checks.includes('e2e:empty-secrets'), 'gate includes the empty-secrets case');
  assert.ok(!checks.includes('e2e:secret-case'), 'gate leaves out the secret-declaring case');

  // Release and post-deploy runs load cases from the checkout directly and still include secret-declaring cases.
  const loaded = (await loadCases(root)).map(entry => entry.definition.id).sort();
  assert.deepEqual(loaded, ['empty-secrets', 'plain-case', 'secret-case']);
});
