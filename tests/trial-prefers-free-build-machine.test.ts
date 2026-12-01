import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { heavyTrial } from '../src/daemon/cycle-merge-writer.js';
import { heldSlots, slotsDirectoryVariable, takeHostSlot, testMergeLabel, tryTakeHostTrialSlot, writeMachines, type Machine } from '../src/master/verification-slots.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4536: GY-4524 (14:50:08), GY-4520 (14:51:51) and GY-4529 (15:48:28) on 2026-12-01 ran whole on the Lead machine
// (vishrog, load 39-46 on 24 cores) while vish-msi-compute had 22 of 24 cores free. Each was placed seconds after a
// Lead-run trial's test shards (GY-4508's from 14:48:13) took vish-msi-compute's shard slots, and omarchypc-compute was
// full of whole trials. Placement counted those held shard slots against the host's whole-trial slots and on top of its
// measured load, so the host read full and the trial kept the Lead slot for its whole run.

const msi = 'gy-compute@vish-msi-compute', omarchy = 'gy-compute@omarchypc-compute';
const machines = (msiReading: Partial<Machine> = {}): Machine[] => [
  { name: 'vishrog', local: true, away: false, cores: 24, busy: 44, celsius: 70 },
  { name: msi, away: false, cores: 24, busy: 2, celsius: 55, share: { shards: 22, shardsTotal: 22, shardsOthers: 0 }, ...msiReading },
  { name: omarchy, away: false, cores: 24, busy: 20, celsius: 60 },
];

let slots: string;
let restore: () => void;
const held: { release: () => void }[] = [];

before(async () => {
  slots = join(await temporaryDirectory('trial-prefers-free-build-machine'), 'heavy-jobs');
  mkdirSync(slots, { recursive: true });
  restore = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_VERIFICATION_POLL_MS: '15' });
  // omarchypc-compute is full: four whole trials (its 24 cores' four slots) while vish-msi-compute reads away.
  writeMachines(slots, machines({ away: true }));
  for (const key of ['GY-4514', 'GY-4515', 'GY-4518', 'GY-4519']) {
    const trial = await tryTakeHostTrialSlot(slots, testMergeLabel(key));
    assert.equal(trial?.host, omarchy);
    held.push(trial!);
  }
  // A Lead-run trial's 22 test shards hold vish-msi-compute's shard slots; its load still reads 2.
  writeMachines(slots, machines());
  for (let shard = 1; shard <= 22; shard++) {
    const taken = await takeHostSlot(slots, msi, `${testMergeLabel('GY-4508')} shard ${shard}`);
    assert.ok(taken, `shard ${shard} took a slot on vish-msi-compute`);
    held.push(taken);
  }
});

after(() => { for (const slot of held) slot.release(); restore(); });

const placed = (key: string) => heavyTrial(key, undefined, undefined, async host => host ?? 'this machine');

test('integration:trial-prefers-free-build-machine — with a free Lead slot, a build machine whose cores are free under its heat and load limits takes the whole trial though shards hold its shard slots', async () => {
  assert.equal(await placed('GY-4524'), msi, 'the trial runs whole on vish-msi-compute, not on the Lead machine');
  assert.ok(heldSlots(slots).every(entry => entry.owner?.label !== testMergeLabel('GY-4524')), 'its slot is released after the trial');
});

test('integration:trial-prefers-free-build-machine — the host heat and load limits still keep a trial on the Lead machine', async () => {
  try {
    writeMachines(slots, machines({ celsius: 95, limit: 90 }));
    assert.equal(await placed('GY-4520'), 'this machine', 'a build machine over its heat limit takes no whole trial');
    writeMachines(slots, machines({ busy: 30 }));
    assert.equal(await placed('GY-4529'), 'this machine', 'a build machine over its load limit takes no whole trial');
  } finally { writeMachines(slots, machines()); }
});
