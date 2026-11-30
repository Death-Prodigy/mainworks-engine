import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { bootstrapGate, runGate, type GatePorts } from '../src/batch-gate.js';
import { fileLoopFault, gateFiledItem, type FaultItem } from '../src/daemon/control-plane.js';
import type { HostReading } from '../src/hosts.js';
import type { Work } from '../src/model.js';
import { cycleUntil, pipelineWorld, worldLoop } from './helpers/pipeline-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4436: When a trial's rerun clears three or more failed checks together, the loop files at most
// one item for that trial naming every check, the trial, and each machine's load and reachability;
// one or two cleared checks are filed per check as today.

const flakyFile = (name: string, markerFile: string) => `const { test } = require('node:test');
const fs = require('fs');
test('${name} passes on rerun', () => {
  const marker = fs.existsSync('${markerFile}') ? fs.readFileSync('${markerFile}', 'utf8').trim() : '';
  if (marker && !fs.existsSync(marker)) { fs.writeFileSync(marker, ''); throw new Error('flaked ${name}'); }
});
`;

const burstChecks = [
  'tests/burst-1.test.cjs',
  'tests/burst-2.test.cjs',
  'tests/burst-3.test.cjs',
  'tests/burst-4.test.cjs',
  'tests/burst-5.test.cjs',
] as const;

const pairChecks = [
  'tests/pair-1.test.cjs',
  'tests/pair-2.test.cjs',
] as const;

const singleCheck = 'tests/single.test.cjs';

const allTestFiles = [...burstChecks, ...pairChecks, singleCheck];

const hostReadings: HostReading[] = [
  { host: 'vishrog', local: true, away: false, cores: 24, busy: 24, celsius: 74, steal: 0, runs: 4 },
  { host: 'gy-compute@omarchypc:2222', away: true, reason: 'omarchypc is unreachable over SSH', cores: null, celsius: null, steal: null, runs: null },
];

const asWork = (item: FaultItem, key: string): Work => workFixture({
  id: `work-${key}`, key, title: item.title, description: item.description, type: item.type, priority: item.priority,
  faultKey: item.faultKey, criteria: item.criteria, stage: 'backlog', ready: false, revision: 1, epoch: 0,
  createdAt: '2026-11-30T22:07:00.000Z', updatedAt: '2026-11-30T22:07:00.000Z', stageEnteredAt: '2026-11-30T22:07:00.000Z',
} as never) as Work;

test('integration:flake-burst-files-once — five cleared checks in one trial file one burst item naming trial, all five checks, and machine load/reachability; one or two cleared checks file per check', { timeout: 280_000 }, async () => {
  const fixtures: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'pipeline-fixture',
      scripts: {
        build: 'node --eval 0',
        test: `node --test --test-reporter=tap proof.cjs ${allTestFiles.join(' ')}`,
      },
    }),
  };
  for (const [i, file] of burstChecks.entries()) fixtures[file] = flakyFile(file, `burst-${i + 1}`);
  for (const [i, file] of pairChecks.entries()) fixtures[file] = flakyFile(file, `pair-${i + 1}`);
  fixtures[singleCheck] = flakyFile(singleCheck, 'single');

  const where = await pipelineWorld('flake-burst-files-once', fixtures);
  try {
    const loop = worldLoop(where, { gate: false, attribute: true });
    loop.state.hosts = hostReadings;

    const submitAndMerge = async (title: string, files: Record<string, string>) => {
      const change = await where.submit(title, files);
      await cycleUntil(loop, `${change.key} merges`, async () => (await where.work()).find(item => item.id === change.id)?.stage === 'done');
      return change;
    };

    // 1. A trial whose rerun clears 5 failed checks files exactly one burst item, not 5 flaky items.
    const burstMarkers = Object.fromEntries(burstChecks.map((_, i) => [`burst-${i + 1}`, `${join(where.root, `burst-one-${i + 1}`)}\n`]));
    const burstChange = await submitAndMerge('A change whose trial clears five failed checks on rerun', burstMarkers);

    const afterBurst = (await where.work()).filter(item => item.id !== burstChange.id);
    assert.equal(afterBurst.length, 1, `expected 1 filed item for 5 cleared checks, got ${afterBurst.length}: ${afterBurst.map(item => item.title).join(' | ')}`);
    const burstItem = afterBurst[0]!;
    assert.ok(!burstItem.title.startsWith('Flaky check on main:'), `burst item should not be a per-check flaky item: ${burstItem.title}`);
    assert.ok(burstItem.description.includes(burstChange.key), `burst item must name the trial (${burstChange.key}): ${burstItem.description}`);
    for (const file of burstChecks) {
      assert.ok(burstItem.description.includes(file), `burst item must name cleared check ${file}: ${burstItem.description}`);
    }
    assert.match(burstItem.description, /vishrog.*24 of 24 cores busy/i, `burst item must name local machine load: ${burstItem.description}`);
    assert.match(burstItem.description, /omarchypc.*unreachable/i, `burst item must name unreachable machine: ${burstItem.description}`);

    // 2. A second burst while the first burst item is open deduplicates into it with a note (still 1 burst item).
    const burstMarkersTwo = Object.fromEntries(burstChecks.map((_, i) => [`burst-${i + 1}`, `${join(where.root, `burst-two-${i + 1}`)}\n`]));
    const burstChangeTwo = await submitAndMerge('A second change whose trial clears five failed checks on rerun', burstMarkersTwo);
    const afterSecondBurst = (await where.work()).filter(item => item.id !== burstChange.id && item.id !== burstChangeTwo.id);
    assert.equal(afterSecondBurst.length, 1, `second burst should deduplicate into the open burst item, got ${afterSecondBurst.length}`);
    const burstNotes = (afterSecondBurst[0]!.agentRequests ?? []).filter(request => request.type === 'note');
    assert.ok(burstNotes.some(request => request.reason.includes(burstChangeTwo.key)), JSON.stringify(burstNotes));

    // 3. A trial clearing 1 check files one per-check "Flaky check on main" item as today.
    const singleChange = await submitAndMerge('A change whose trial clears one failed check on rerun', { single: `${join(where.root, 'single-one')}\n` });
    const singleItems = (await where.work()).filter(item => item.title === `Flaky check on main: test:${singleCheck}`);
    assert.equal(singleItems.length, 1, 'a single cleared check files one Flaky check on main item');
    assert.equal(singleItems[0]!.faultKey, `flake:test:${singleCheck}`);
    assert.ok(singleItems[0]!.description.includes(singleChange.key));

    // 4. A trial clearing 2 checks files per-check "Flaky check on main" items as today.
    const pairMarkers = Object.fromEntries(pairChecks.map((_, i) => [`pair-${i + 1}`, `${join(where.root, `pair-one-${i + 1}`)}\n`]));
    await submitAndMerge('A change whose trial clears two failed checks on rerun', pairMarkers);
    for (const file of pairChecks) {
      const filed = (await where.work()).filter(item => item.title === `Flaky check on main: test:${file}`);
      assert.equal(filed.length, 1, `two cleared checks still file per check (${file})`);
    }
  } finally {
    await where.close();
  }
});

test('integration:flake-burst-files-once — batch gate rerun clearing five checks files one burst item naming trial, checks, and machine load/reachability; two checks file per check', async () => {
  const now = Date.parse('2026-11-30T22:07:00.000Z');
  const tip = '82daa74e1d510000000000000000000000000000';
  const verified = '71caa74e1d510000000000000000000000000000';

  const runGateCase = async (failingChecks: readonly string[]) => {
    const record = bootstrapGate('cryptob1/graphyard', verified);
    const created: FaultItem[] = [];
    const work: Work[] = [];
    let runs = 0;
    const file: GatePorts['file'] = async ({ refile, ...input }) => {
      const result = await fileLoopFault(
        {
          work, now,
          createWork: async item => {
            const key = `GY-${500 + created.length}`;
            created.push(item);
            work.push(asWork(item, key));
            return { key };
          },
          note: async () => {},
        },
        gateFiledItem(input, 'main', 'cryptob1/graphyard'),
        input.description,
        refile ? `${input.key}:${refile}` : input.key,
        !!refile,
      );
      return { item: result.action === 'unwired' ? null : result.item };
    };

    const ports: GatePorts & { machines?: () => readonly HostReading[] } = {
      now: () => now,
      fetch: async () => tip,
      landings: async () => [],
      files: async () => ['src/foo.ts'],
      catalog: async () => [],
      core: async () => [],
      run: async () => (++runs === 1 ? [...failingChecks] : []),
      revert: async () => ({ held: 'unexpected' }),
      file,
      faultDedup: key => work.some(item => item.faultKey === key),
      open: key => work.some(item => item.key === key && item.stage !== 'done'),
      machines: () => hostReadings,
    };

    const outcome = await runGate(ports, record);
    return { outcome, created };
  };

  // Five checks fail on first run and pass on rerun -> 1 burst item.
  const fiveChecks = burstChecks.map(file => `test:${file}`);
  const burst = await runGateCase(fiveChecks);
  assert.equal(burst.outcome.outcome, 'verified');
  assert.equal(burst.created.length, 1, `batch gate clearing 5 checks must file 1 burst item, got ${burst.created.length}`);
  assert.ok(burst.created[0]!.description.includes(tip.slice(0, 12)), 'burst item must name the gate trial commit');
  for (const check of fiveChecks) assert.ok(burst.created[0]!.description.includes(check), `burst item must name ${check}`);
  assert.match(burst.created[0]!.description, /vishrog.*24 of 24 cores busy/i);
  assert.match(burst.created[0]!.description, /omarchypc.*unreachable/i);

  // Two checks fail on first run and pass on rerun -> 2 per-check flaky items.
  const twoChecks = pairChecks.map(file => `test:${file}`);
  const pair = await runGateCase(twoChecks);
  assert.equal(pair.outcome.outcome, 'verified');
  assert.equal(pair.created.length, 2, 'batch gate clearing 2 checks files one flaky item per check');
  assert.deepEqual(pair.created.map(item => item.title), twoChecks.map(check => `Flaky check on main: ${check}`));
});
