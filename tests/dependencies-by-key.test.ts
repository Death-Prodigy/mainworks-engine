import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priorityServer } from './helpers/priority-server.js';
import { masterGuide } from '../src/master/guide.js';

const baseFields = {
  type: 'chore',
  priority: 2,
  why: 'Ordered stages let plans chain items cleanly.',
  simplest: 'Resolve GY-N dependency keys to ids at create and requirements.',
  criteria: [{ id: 'AC-1', text: 'Stage completes and passes its smoke check', proofs: ['e2e:smoke'] }],
};

test('integration:dependencies-by-key — create and requirements accept keys and ids, refuse unknown keys by name, enforce readiness and claims, and the lead guide documents it', async () => {
  const f = await priorityServer();
  try {
    const first = await f.ok('work', { ...baseFields, title: 'Stage 1' });
    const second = await f.ok('work', { ...baseFields, title: 'Stage 2' });

    // Unknown key on create is refused naming it and creates nothing.
    const unknownCreate = await f.call('work', { ...baseFields, title: 'Bad dep', dependencies: ['GY-999'] });
    assert.equal(unknownCreate.status, 409);
    assert.match(unknownCreate.body.error, /GY-999/, 'create refusal names the unknown key');
    assert.equal((await f.store.list()).length, 2, 'refused create leaves no item');

    // Duplicate across key and id on create is refused.
    const dupCreate = await f.call('work', { ...baseFields, title: 'Dup dep', dependencies: [first.key, first.id] });
    assert.equal(dupCreate.status, 409);
    assert.equal((await f.store.list()).length, 2);

    // Create with a dependency named by key resolves to its id.
    const byKey = await f.ok('work', { ...baseFields, title: 'Stage 3 by key', dependencies: [first.key] });
    assert.deepEqual(byKey.dependencies, [first.id]);

    // Create with a mix of key and id resolves both to ids.
    const mixed = await f.ok('work', { ...baseFields, title: 'Stage 4 mixed', dependencies: [first.key, second.id] });
    assert.deepEqual(mixed.dependencies, [first.id, second.id]);

    // An item whose dependency is not done is not ready and cannot be claimed.
    const released = await f.ok(`work/${byKey.id}/ready`, { reason: 'Release stage 3' });
    const readyGate = released.gates.find((g: { name: string }) => g.name === 'ready');
    assert.equal(readyGate?.passed, false, 'ready gate fails while dependency is unfinished');
    assert.ok(readyGate?.reasons.some((r: string) => r.includes(first.key)), 'ready gate names the unfinished dependency key');

    const refusedClaim = await f.call(`work/${byKey.id}/claim`, {}, f.tokens.worker);
    assert.equal(refusedClaim.status, 409);
    assert.match(refusedClaim.body.error, /Unfinished dependencies/);

    // Requirements accepts dependencies by key and by id.
    const revisedByKey = await f.ok(`work/${second.id}/requirements`, {
      expectedPolicyRevision: second.policyRevision,
      reason: 'Depend on stage 1 by key',
      criteria: baseFields.criteria,
      dependencies: [first.key],
      exclusiveResources: [],
    });
    assert.deepEqual(revisedByKey.dependencies, [first.id]);

    // Requirements refuses an unknown key naming it.
    const unknownReq = await f.call(`work/${second.id}/requirements`, {
      expectedPolicyRevision: revisedByKey.policyRevision,
      reason: 'Depend on unknown key',
      criteria: baseFields.criteria,
      dependencies: ['GY-999'],
      exclusiveResources: [],
    });
    assert.equal(unknownReq.status, 409);
    assert.match(unknownReq.body.error, /GY-999/, 'requirements refusal names the unknown key');

    // Requirements refuses a cycle named by key (both self-cycle and 2-node cycle).
    const selfCycle = await f.call(`work/${second.id}/requirements`, {
      expectedPolicyRevision: revisedByKey.policyRevision,
      reason: 'Self cycle by key',
      criteria: baseFields.criteria,
      dependencies: [second.key],
      exclusiveResources: [],
    });
    assert.equal(selfCycle.status, 409);
    assert.match(selfCycle.body.error, /cycle/i);

    const twoCycle = await f.call(`work/${first.id}/requirements`, {
      expectedPolicyRevision: first.policyRevision,
      reason: 'Two-node cycle by key',
      criteria: baseFields.criteria,
      dependencies: [second.key],
      exclusiveResources: [],
    });
    assert.equal(twoCycle.status, 409);
    assert.match(twoCycle.body.error, /cycle/i);

    // Requirements accepts dependency by id as well.
    const revisedById = await f.ok(`work/${second.id}/requirements`, {
      expectedPolicyRevision: revisedByKey.policyRevision,
      reason: 'Depend on stage 1 by id',
      criteria: baseFields.criteria,
      dependencies: [first.id],
      exclusiveResources: [],
    });
    assert.deepEqual(revisedById.dependencies, [first.id]);

    // Inverse: clearing the dependency makes the released item ready and claimable.
    const cleared = await f.ok(`work/${byKey.id}/requirements`, {
      expectedPolicyRevision: released.policyRevision,
      reason: 'Drop dependency',
      criteria: baseFields.criteria,
      dependencies: [],
      exclusiveResources: [],
    });
    assert.deepEqual(cleared.dependencies, []);
    assert.equal(cleared.gates.find((g: { name: string }) => g.name === 'ready')?.passed, true);
    const claimed = await f.ok(`work/${byKey.id}/claim`, {}, f.tokens.worker);
    assert.equal(claimed.lease?.owner, 'worker');

    // AC-2: The lead guide says to order a plan's stages with dependencies by key.
    assert.match(masterGuide, /plan'?s stages.*dependencies.*key|dependencies.*key.*plan'?s stages/i, 'lead guide tells the Lead to order a plan\'s stages with dependencies by key');
  } finally {
    await f.close();
  }
});
