import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { acquireVerificationSlot, heldSlots, type HeldSlot } from '../src/master/verification-slots.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

const stop = new AbortController();
after(() => stop.abort());

// GY-4286: acquireVerificationSlot read `holders = await running(directory)` BEFORE `liveWaiters`.
// When two slots freed together and an earlier waiter for `acme/site` took slot-0 and left the queue
// while a second `acme/site` waiter scanned `queue/`, the second waiter saw neither the new holder
// nor its ticket, computed `admitted` from stale `holders = []` and `free = 2`, and took slot-1
// ahead of `acme/app` (GY-4285's merge trial on 1744a1229777).
test('unit:heavy-slot-fairness-pinned — a waiter whose same-project predecessor takes a slot and leaves the queue mid-poll does not take the second slot ahead of a waiting project holding none', async () => {
  const directory = join(await temporaryDirectory('heavy-slot-fairness-pinned'), 'heavy-jobs');
  mkdirSync(directory);
  writeFileSync(join(directory, 'limit'), '2\n');

  const holding = [
    await acquireVerificationSlot({ directory, label: 'deploy build', project: 'acme/ops' }),
    await acquireVerificationSlot({ directory, label: 'whole suite', project: 'acme/ops' }),
  ];

  const appGate = deferred();
  const site1Gate = deferred();
  const site2SecondPoll = deferred();
  let seamHit = false;
  let site2Polls = 0;

  const startWaiter = (label: string, project: string, onBeforeQueueRead?: () => Promise<void> | void) => {
    let held: HeldSlot | null = null;
    const lines: string[] = [];
    const taken = acquireVerificationSlot({
      directory, label, project, pollMs: 5, signal: stop.signal,
      onWait: line => lines.push(line),
      onBeforeQueueRead,
    }).then(slot => { held = slot; return slot; });
    taken.catch(() => {});
    return { taken, lines, held: () => held };
  };

  // Queue acme/app first, then two acme/site waiters — matching e2e:heavy-slot-fairness.
  const app1 = startWaiter('merge trial GY-1', 'acme/app', () => appGate.promise);
  await until(() => app1.lines.length > 0, 'GY-1 waits', 10_000, 10);

  const site1 = startWaiter('merge trial GY-11', 'acme/site', () => site1Gate.promise);
  await until(() => site1.lines.length > 0, 'GY-11 waits', 10_000, 10);

  const site2 = startWaiter('merge trial GY-12', 'acme/site', async () => {
    site2Polls++;
    if (site2Polls === 1) {
      seamHit = true;
      // Inject the exact race: after site2 has read holders=[] (free=2) and before it scans queue/,
      // let site1 take slot-0 and remove its ticket from queue/.
      site1Gate.resolve();
      await site1.taken;
      return;
    }
    site2SecondPoll.resolve();
  });
  await until(() => site2.lines.length > 0, 'GY-12 waits', 10_000, 10);

  for (const held of holding) held.release();

  // Either site2 wrongly takes slot-1 on its first poll (the bug) or defers and reaches its second poll.
  const outcome = await Promise.race([
    site2.taken.then(() => 'took-slot' as const),
    site2SecondPoll.promise.then(() => 'deferred' as const),
    app1.taken.then(() => 'app1-bypassed-seam' as const),
  ]);

  assert.equal(seamHit, true, 'test seam ran before queue read');
  assert.equal(outcome, 'deferred', 'GY-12 must defer to GY-1 after GY-11 already took an acme/site slot');
  assert.equal(site2.held(), null, 'acme/site must not hold both slots while acme/app holds none');

  // Let acme/app take the second slot; both projects now hold one slot each.
  appGate.resolve();
  const heldApp1 = await app1.taken;
  const heldSite1 = await site1.taken;
  assert.deepEqual(
    heldSlots(directory).map(entry => entry.owner?.project).sort(),
    ['acme/app', 'acme/site'],
    'one slot goes to each install',
  );

  // Releasing site1 frees a slot for site2.
  heldSite1.release();
  const heldSite2 = await site2.taken;
  heldApp1.release();
  heldSite2.release();
  assert.deepEqual(heldSlots(directory), []);
});
