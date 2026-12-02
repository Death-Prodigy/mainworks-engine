import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { repairedProof } from '../src/daemon/control-plane.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Work } from '../src/model.js';
import { gateWorld } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-3443: a verified batch gate records manual:batch-gate-repaired on every open item owing it,
// citing the verified tip, so no master attestation is waited on; a reverted or held gate records nothing.

const merged = (n: number) => ({ id: `work-${n}`, key: `GY-${n}`, title: `change ${n}`, description: '', type: 'feature', stage: 'done', criteria: [{ id: 'AC-1', text: 'works', proofs: [`e2e:case-${n}`] }], mergeLedger: null }) as unknown as Work;
/** An open gate filing in acceptance: its candidate head owes the repaired proof. */
const filing = (key: string, proofs: string[], stage: Work['stage'] = 'acceptance') => workFixture({ id: `work-${key}`, key, title: `Flaky check: ${key}`, type: 'bug', stage, policyRevision: 3,
  candidate: { sha: `${key.toLowerCase()}-head`, baseSha: 'base', pr: 1, branch: 'b', author: 'w' }, criteria: [{ id: 'AC-1', text: 'pinned', proofs: ['unit:x-pinned'] }, { id: 'AC-2', text: 'The batch gate passes again', proofs }] });

test('integration:batch-gate-repaired-auto — after a batch gate verifies a tip, every open item owing manual:batch-gate-repaired gets trusted passing evidence for its candidate head citing that tip, once; a reverted or held gate records nothing', async () => {
  const yard = await gateWorld('batch-gate-repaired', {
    files: { 'e2e/cases/case-1.json': '{}', 'e2e/cases/case-2.json': '{}' },
    change: async land => {
      await land.merge('item-1', 'src/f1.ts', 'broken\n', 'change 1', 'Merge GY-1: change 1');
      await land.merge('item-2', 'src/f2.ts', 'ok\n', 'change 2', 'Merge GY-2: change 2');
    },
  });
  const attested: { key: string; proof: string; sha: string; policyRevision: number; reason: string }[] = [];
  const work = [merged(1), merged(2), filing('GY-50', [repairedProof, 'e2e:create-work-item']), filing('GY-51', ['e2e:create-work-item']), filing('GY-52', [repairedProof], 'done')];
  const run = (...args: string[]) => git(yard.coordinator, ...args);
  const reads = yard.reads({
    trial: async (commit, _files, trialItem) => {
      const proofs = trialItem.criteria.flatMap(criterion => criterion.proofs);
      const broken = run('ls-tree', '-r', '--name-only', commit, 'src').split('\n').filter(file => file && run('show', `${commit}:${file}`) === 'broken').map(file => `e2e:case-${/f(\d+)/.exec(file)![1]}`);
      return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: [], proofs: {},
        e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: broken.includes(proof) ? 1 : 0 })) } as unknown as MergeTrialRun;
    },
    push: async (sha, baseTip) => { run('push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:main`); return 'pushed'; },
    createWork: async () => ({ key: 'GY-99' }),
    attest: async (item, proof, reason) => {
      attested.push({ key: item.key, proof, sha: item.candidate!.sha, policyRevision: item.policyRevision, reason });
      // The control plane records the trusted pass on the candidate, as the next snapshot shows it.
      item.evidence.push({ id: `e-${item.key}`, proof, sha: item.candidate!.sha, baseSha: item.candidate!.baseSha, policyRevision: item.policyRevision, trusted: true, result: 'pass', producer: 'graphyard-master-operator', executed: 1, skipped: 0 } as unknown as Work['evidence'][number]);
    },
  });
  const cycle = yard.cycle(reads);
  cycle.snapshot = { work, now: new Date().toISOString() } as never;
  const step = async () => {
    const flights = await batchGateStep(cycle);
    await flights?.gate; await flights?.diagnostics;
  };

  // The first batch fails GY-1's case and reverts it: nothing is recorded, then or on the next cycle.
  await step();
  assert.equal(yard.record().lastOutcome?.outcome, 'reverted');
  await step();
  const record = yard.record();
  assert.equal(record.lastOutcome?.outcome, 'verified', 'the recut batch verifies');
  assert.equal(attested.length, 0, 'a reverted gate records nothing');

  // The cycle after the verified gate records the pass on the one open item owing it, citing the tip.
  await step();
  const tip = record.lastOutcome!.tip!;
  assert.deepEqual(attested.map(entry => [entry.key, entry.proof, entry.sha, entry.policyRevision]), [['GY-50', repairedProof, 'gy-50-head', 3]]);
  assert.match(attested[0]!.reason, new RegExp(`batch gate verified ${tip}`));

  // Recorded once per head: the next cycle finds current evidence and writes nothing.
  await step();
  assert.equal(attested.length, 1);

  // A new candidate head owes it again; a held last outcome records nothing for it.
  work[2]!.candidate = { ...work[2]!.candidate!, sha: 'gy-50-head-2' };
  await writeGateRecord(yard.file, { ...yard.record(), lastOutcome: { tip, outcome: 'held', reason: 'failing recut', finishedAt: new Date().toISOString() } });
  await step();
  assert.equal(attested.length, 1, 'a held gate records nothing');
});
