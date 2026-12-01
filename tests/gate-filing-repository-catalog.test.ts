import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { gateFiledItem, pinningProof } from '../src/daemon/control-plane.js';
import { controlPlaneUpgradeItem } from '../src/daemon/control-plane.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { commands } from '../src/engine/commands/schemas.js';
import { git } from './helpers/git-repo.js';
import { gateWorld } from './helpers/gate-world.js';

// GY-3568: a gate filing in a managed repository binds that repository's own E2E case, never
// Mainworks's create-work-item, so the known red it names can be accepted where it was filed.

const managed = 'hello-huck/huck';
const filing = (key: string) => gateFiledItem({ key, title: `Known red on main: ${key.slice(key.indexOf(':') + 1)}`, description: 'Red.' }, 'main', managed);

test('unit:gate-filing-repository-catalog — a filing outside Mainworks binds the gated repository\'s own case: an e2e check itself, any other check a new case named like the pinning proof; Mainworks\'s filings still bind create-work-item', async () => {
  const repaired = 'manual:batch-gate-repaired';
  // An e2e check binds the failing case itself, which the repository's catalog already holds.
  assert.deepEqual(filing('known-red:e2e:sign-in').criteria[1]!.proofs, [repaired, 'e2e:sign-in']);
  // Any other check binds a new case named like the pinning proof, which the fix adds.
  assert.deepEqual(filing('known-red:test:secret-scan').criteria[1]!.proofs, [repaired, 'e2e:test-secret-scan-pinned']);
  assert.deepEqual(filing('flake:test:tests/board-queue.test.ts').criteria[1]!.proofs, [repaired, 'e2e:board-queue-pinned']);
  assert.deepEqual(filing('diagnostic:build').criteria[1]!.proofs, [repaired, 'e2e:build-pinned']);
  assert.equal(pinningProof('known-red:test:tests/board-queue.test.ts'), 'unit:board-queue-pinned', 'the new case is named like the pinning proof');
  assert.equal(filing('known-red:test:secret-scan').criteria[1]!.text, 'The batch gate passes again and a new E2E case test-secret-scan-pinned passes', 'the criterion says what the case is');
  assert.equal(filing('known-red:e2e:sign-in').criteria[1]!.text, 'The batch gate passes again and the E2E case sign-in passes again');
  // Mainworks's own filings stay unchanged.
  const own = gateFiledItem({ key: 'known-red:test:tests/board-queue.test.ts', title: 'Known red on main: test:tests/board-queue.test.ts', description: 'Red.' }, 'main', 'cryptob1/Graphyard');
  assert.deepEqual(own.criteria[1]!.proofs, [repaired, 'e2e:create-work-item']);
  assert.equal(own.criteria[1]!.text, 'The batch gate passes again and creating a work item still works');
  // The control plane's own faults are filed to Mainworks and keep create-work-item.
  const record = { failedStep: 'health', verified: 'a'.repeat(40) } as Parameters<typeof controlPlaneUpgradeItem>[0];
  assert.deepEqual(controlPlaneUpgradeItem(record).criteria[1]!.proofs, ['manual:control-plane-current', 'e2e:create-work-item']);
  // The gate's own port passes the gated repository through.
  const filed: { criteria: { proofs: string[] }[] }[] = [];
  const reads = {
    baseBranch: 'main', now: Date.now, git: async () => '', gate: { root: '/gate', repository: managed },
    createWork: async (item: { criteria: { proofs: string[] }[] }) => { filed.push(item); return { key: 'GY-1' }; },
  } as unknown as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
  await batchGatePorts(reads, []).file({ key: 'diagnostic:build', title: 'Diagnostic failure on main: build', description: 'Red.' });
  assert.equal(filed.length, 1);
  assert.deepEqual(filed[0]!.criteria[1]!.proofs, [repaired, 'e2e:build-pinned']);
});

const repository = managed;

test('e2e:gate-filing-repository-catalog — a known red the gate files in a managed repository passes create\'s E2E rule with a case that repository can hold', async () => {
  // A managed repository whose catalog holds one case, with one merge past the verified base.
  const yard = await gateWorld('gate-filing-catalog', { repository, files: { 'README.md': 'base\n',
    'e2e/cases/fixture-red.json': JSON.stringify({ id: 'fixture-red', title: 'A fixture case', target: 'any', required: false, steps: [] }) },
  change: land => land.merge('item-1', 'src/f1.ts', 'ok\n', 'change 1', 'Merge GY-1: change 1') });
  const { coordinator, tip } = yard;

  // Both a test check and the catalog case fail on the tip and on the verified commit: known reds.
  const filings: { item: ReturnType<typeof gateFiledItem>; key: string }[] = [];
  const reads = yard.reads({
    now: () => Date.parse('2030-04-01T00:00:00Z'),
    trial: async () => ({ build: 'pass', tests: { passed: 1, failed: ['tests/slow.test.ts'], files: 1 }, durationMs: 1, logTail: '', files: [], proofs: {},
      e2e: [{ proof: 'e2e:fixture-red', executed: 1, failed: 1, missing: false, failingStep: null, output: [] }] }) as unknown as MergeTrialRun,
    createWork: async (item, key) => { filings.push({ item: item as ReturnType<typeof gateFiledItem>, key }); return { key: 'GY-101' }; },
  }) as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
  // A catalog the diagnostics measured cheap runs whole, so its catalog-only case is a check too.
  const outcome = await runGate(batchGatePorts(reads, []), { ...yard.bootstrap(), catalogMs: 60_000 });
  assert.equal(outcome.outcome, 'verified', JSON.stringify(outcome));
  assert.deepEqual(filings.map(entry => entry.key).sort(), ['known-red:e2e:fixture-red', 'known-red:test:tests/slow.test.ts'], 'each known red is filed once');

  const catalog = git(coordinator, 'ls-tree', '--name-only', `${tip}:e2e/cases`).split('\n').filter(Boolean).map(name => name.slice(0, -'.json'.length));
  assert.ok(catalog.includes('fixture-red'), 'the repository holds the failing case');

  // The test check binds a new case the repository can hold: create's own parse accepts the filing.
  const testFiling = filings.find(entry => entry.key === 'known-red:test:tests/slow.test.ts')!.item;
  assert.deepEqual(testFiling.criteria[1]!.proofs, ['manual:batch-gate-repaired', 'e2e:slow-pinned']);
  assert.ok(!catalog.includes('slow-pinned'), 'the case is new: the fix adds it to the repository');
  commands.create.parse({ ...testFiling, reason: 'Filed by the batch gate on main' });
  // The e2e check binds the failing case itself, which the repository's catalog holds.
  const redFiling = filings.find(entry => entry.key === 'known-red:e2e:fixture-red')!.item;
  assert.deepEqual(redFiling.criteria[1]!.proofs, ['manual:batch-gate-repaired', 'e2e:fixture-red']);
  commands.create.parse({ ...redFiling, reason: 'Filed by the batch gate on main' });
});
