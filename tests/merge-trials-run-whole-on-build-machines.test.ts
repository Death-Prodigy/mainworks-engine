import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import {
  heavyJobLimit,
  remoteTrialSlots,
  slotHolders,
  slotsDirectoryVariable,
  testMergeLabel,
  totalTrialBudget,
  trialPlacementLines,
  withTrialHeavyJob,
  writeMachines,
  type Machine,
} from '../src/master/verification-slots.js';
import { readShardHosts } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4176: Merge trials run whole on the build machines, so trials at once follow all machines,
// not the Lead machine's slots. Checkout, install, build, scan and test shards run on one ready
// build machine with a free heavy-job slot (holding that machine's slot, not the Lead machine's);
// the Lead machine runs a trial only when no build machine has room.

const image = 'mainworks-trial:whole-trial-remote';
let hosts: ShardHostsFixture;
let slots: string;
let eventsFile: string;
let gateFile: string;
const previous = { image: process.env.GRAPHYARD_TRIAL_IMAGE, slots: process.env[slotsDirectoryVariable] };

before(async () => {
  hosts = await shardHosts('whole-trial-remote', ['host-a', 'host-b'], { [image]: `sha256:${'4176'.repeat(16)}` });
  slots = join(hosts.root, 'heavy-jobs');
  eventsFile = join(hosts.root, 'events.jsonl');
  gateFile = join(hosts.root, 'release-trials');
  mkdirSync(slots, { recursive: true });
  process.env[slotsDirectoryVariable] = slots;
  process.env.GRAPHYARD_TRIAL_IMAGE = image;
});

after(() => {
  for (const [name, value] of [['GRAPHYARD_TRIAL_IMAGE', previous.image], [slotsDirectoryVariable, previous.slots]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const whereScript = `const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';`;

const buildScript = (key: string) => `import { appendFileSync, writeFileSync } from 'node:fs';
${whereScript}
appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ key: ${JSON.stringify(key)}, step: 'build', where }) + '\\n');
writeFileSync('built.marker', 'built-on-' + where + '\\n');
`;

const testScript = (key: string) => `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
${whereScript}
const built = existsSync('built.marker') ? readFileSync('built.marker', 'utf8').trim() : 'missing';
if (existsSync(${JSON.stringify(`${gateFile}.wait`)})) {
  appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ key: ${JSON.stringify(key)}, step: 'in-flight', where, built }) + '\\n');
  while (!existsSync(${JSON.stringify(gateFile)})) await new Promise(done => setTimeout(done, 40));
}
for (const file of readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean)) {
  appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ key: ${JSON.stringify(key)}, step: 'test', file, where, built }) + '\\n');
  appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: 1 }) + '\\n');
  console.log('ok ' + file + ' on ' + where);
}
`;

const makeRun = (selectedFiles: string[]): ChildRun => async (command, args, options) => {
  const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` };
  if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
    return defaultChildRun('node', ['scripts/build.mjs'], { ...options, env, wrapper: undefined });
  }
  if (command === 'npm') return '';
  if (command === 'node' && args[0] === 'scripts/select.mjs') return selectedFiles.join('\n');
  if (command === 'node' && args[0] === 'scripts/tests.mjs') {
    return defaultChildRun(command, args, { ...options, env, wrapper: undefined });
  }
  return defaultChildRun(command, args, { ...options, env });
};

const machinesTwoHosts = (away = false): Machine[] => [
  { name: 'lead-box', local: true, away: false, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-a', away, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-b', away, cores: 6, busy: 0, celsius: 50 },
];

async function makeTrialRepo(label: string, key: string) {
  return shardRepository(label, [], {
    'package.json': JSON.stringify({
      name: label,
      type: 'module',
      scripts: { build: 'node scripts/build.mjs', test: 'node scripts/tests.mjs' },
    }),
    'scripts/select.mjs': 'console.log("tests/a.test.ts\\ntests/b.test.ts");\n',
    'scripts/build.mjs': buildScript(key),
    'scripts/tests.mjs': testScript(key),
    'tests/a.test.ts': `test("${key} a", () => equal(1 + 1, 2));\n`,
    'tests/b.test.ts': `test("${key} b", () => equal(2 + 2, 4));\n`,
  });
}

test('integration:merge-trials-run-whole-on-build-machines — two host fixtures and a Lead machine with one slot run three trials at once (two on hosts, one local), status shows where each runs in one line, and no free host runs locally', { timeout: 600_000 }, async () => {
  writeMachines(slots, machinesTwoHosts(false));
  assert.equal(totalTrialBudget(slots), 3, 'budget is 1 Lead slot + 1 host-a slot + 1 host-b slot = 3');

  const [repo1, repo2, repo3] = await Promise.all([
    makeTrialRepo('whole-trial-1', 'GY-1'),
    makeTrialRepo('whole-trial-2', 'GY-2'),
    makeTrialRepo('whole-trial-3', 'GY-3'),
  ]);
  const [base1, base2, base3] = await Promise.all([
    temporaryDirectory('whole-base-1'),
    temporaryDirectory('whole-base-2'),
    temporaryDirectory('whole-base-3'),
  ]);

  const files = ['tests/a.test.ts', 'tests/b.test.ts'];
  const run = makeRun(files);
  const read = async (named: readonly string[]) =>
    (await readShardHosts(named, run, 6)).map((reading, index) => ({
      ...reading,
      cores: 6,
      busy: 0,
      steal: 0,
      celsius: 50,
      away: false,
    }));

  await rm(eventsFile, { force: true });
  await writeFile(`${gateFile}.wait`, '');
  await rm(gateFile, { force: true });

  const launchOne = (key: string, repo: { root: string; sha: string }, base: string) =>
    withTrialHeavyJob(testMergeLabel(key), async trialHost => {
      const verdict = await runTrial({
        root: repo.root,
        base,
        mergeSha: repo.sha,
        changedFiles: ['src/index.ts'],
        timeoutMs: 240_000,
        key,
        run,
        cores: 6,
        ...(trialHost ? { trialHost } : {}),
        remote: { hosts: ['gy-compute@host-a', 'gy-compute@host-b'], read },
      });
      return { key, trialHost: trialHost ?? null, verdict };
    });

  // Start all three trials concurrently: two take host-a and host-b, the third takes the Lead machine's 1 slot.
  const allThree = Promise.all([
    launchOne('GY-1', repo1, base1),
    launchOne('GY-2', repo2, base2),
    launchOne('GY-3', repo3, base3),
  ]);

  let statusLines: string[] = [];
  try {
    // Wait until all three trials are simultaneously in-flight inside their test step.
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const lines = existsSync(eventsFile)
        ? (await readFile(eventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key: string; step: string; where: string; built?: string })
        : [];
      const inFlight = lines.filter(entry => entry.step === 'in-flight');
      if (inFlight.length === 3) break;
      await new Promise(done => setTimeout(done, 100));
    }

    const holders = slotHolders(slots);
    assert.equal(holders.length, 3, `all three trials hold slots simultaneously: ${JSON.stringify(holders)}`);
    const hostHolders = holders.filter(holder => holder.host && holder.host !== 'this machine');
    const localHolders = holders.filter(holder => !holder.host || holder.host === 'this machine');
    assert.equal(hostHolders.length, 2, `two trials hold host slots: ${JSON.stringify(holders)}`);
    assert.equal(localHolders.length, 1, `one trial holds the Lead machine slot: ${JSON.stringify(holders)}`);

    // Status shows where each trial runs in one line.
    statusLines = trialPlacementLines(slots);
    assert.equal(statusLines.length, 3, `status lists all three trials: ${JSON.stringify(statusLines)}`);
    assert.equal(statusLines.filter(line => / on host-[ab]$/.test(line)).length, 2, `two lines name build hosts: ${JSON.stringify(statusLines)}`);
    assert.equal(statusLines.filter(line => / on this machine$/.test(line)).length, 1, `one line names this machine: ${JSON.stringify(statusLines)}`);

    const master = masterConfigSchema.parse({
      version: 1,
      url: 'https://graphyard.example',
      cliPath: process.execPath,
      repository: 'acme/app',
      baseBranch: 'main',
      hostId: 'lead-box',
      masterAgentName: 'graphyard-master-app',
      workers: [],
      credentialFile: join(hosts.root, 'cred.json'),
      run: { intervalSeconds: 20, worktreeRoot: base1 },
    });
    const status = await masterStatusReport(repo1.root, master, async () => ({ work: [], now: new Date().toISOString() }), async () => '');
    assert.deepEqual(status.heavyJobs.trials.sort(), [...statusLines].sort(), 'master status includes the one-line trial locations');
  } finally {
    await writeFile(gateFile, '');
    await rm(`${gateFile}.wait`, { force: true });
    await allThree.catch(() => {});
  }

  const results = await allThree;
  assert.equal(results.length, 3);
  for (const entry of results) {
    assert.equal(entry.verdict.build, 'pass', `${entry.key} build passed: ${entry.verdict.logTail}`);
    assert.equal(entry.verdict.tests.failed.length, 0, `${entry.key} tests passed: ${entry.verdict.logTail}`);
    assert.equal(entry.verdict.tests.passed, 2, `${entry.key} ran both test files`);
  }
  const placedOnHosts = results.filter(entry => entry.trialHost !== null);
  const placedLocally = results.filter(entry => entry.trialHost === null);
  assert.equal(placedOnHosts.length, 2, 'two of the three trials were placed on build hosts');
  assert.equal(placedLocally.length, 1, 'one of the three trials fell back to the Lead machine');
  assert.deepEqual(new Set(placedOnHosts.map(entry => entry.trialHost)), new Set(['gy-compute@host-a', 'gy-compute@host-b']));

  const events = (await readFile(eventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key: string; step: string; where: string; built?: string });
  for (const entry of placedOnHosts) {
    const shortHost = entry.trialHost!.replace(/^.*@/, '');
    const builds = events.filter(ev => ev.key === entry.key && ev.step === 'build');
    assert.equal(builds.length, 1, `${entry.key} ran build once`);
    assert.equal(builds[0]!.where, shortHost, `${entry.key} build ran on ${shortHost}, not on Lead`);
    const tests = events.filter(ev => ev.key === entry.key && ev.step === 'test');
    assert.equal(tests.length, 2, `${entry.key} ran both tests`);
    assert.ok(tests.every(ev => ev.where === shortHost && ev.built === `built-on-${shortHost}`), `${entry.key} tests ran on ${shortHost} against the build produced there`);
  }
  assert.deepEqual(slotHolders(slots), [], 'all slots are released after trials finish');

  // Case with no free host runs locally: mark both hosts away, then run a trial.
  await rm(eventsFile, { force: true });
  writeMachines(slots, machinesTwoHosts(true));
  assert.equal(remoteTrialSlots(slots), 0, 'with both hosts away, no remote trial slots remain');
  assert.equal(totalTrialBudget(slots), heavyJobLimit(slots), 'with both hosts away, budget equals Lead slots only');

  const localRepo = await makeTrialRepo('whole-trial-local', 'GY-4');
  const localBase = await temporaryDirectory('whole-base-local');
  const localResult = await withTrialHeavyJob(testMergeLabel('GY-4'), async trialHost => {
    assert.equal(trialHost, undefined, 'with no free host, acquires Lead slot');
    return runTrial({
      root: localRepo.root,
      base: localBase,
      mergeSha: localRepo.sha,
      changedFiles: ['src/index.ts'],
      timeoutMs: 240_000,
      key: 'GY-4',
      run,
      cores: 6,
      remote: { hosts: [] },
    });
  });
  assert.equal(localResult.build, 'pass', localResult.logTail);
  assert.equal(localResult.tests.passed, 2);
  const localEvents = (await readFile(eventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { key: string; step: string; where: string });
  assert.ok(localEvents.some(ev => ev.key === 'GY-4' && ev.step === 'build' && ev.where === 'here'), 'with no free host, build runs locally');
  assert.ok(localEvents.some(ev => ev.key === 'GY-4' && ev.step === 'test' && ev.where === 'here'), 'with no free host, tests run locally');
  assert.deepEqual(slotHolders(slots), [], 'local slot released after trial');
});
