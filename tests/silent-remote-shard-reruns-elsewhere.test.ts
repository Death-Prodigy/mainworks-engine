import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { readShardHosts } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4198: a remote shard whose host shows no CPU use and no new output for the silence bound
// is dropped and re-run on another ready machine (the Lead last), its host benched with the
// reason, and one loop line names the host, shard and how long it was silent; a shard that is
// busy or printing is never dropped however long it runs.

const image = 'mainworks-trial:silent-shard';
let hosts: ShardHostsFixture, answers: string, files: string[] = [];
const previousImage = process.env.GRAPHYARD_TRIAL_IMAGE;

before(async () => {
  hosts = await shardHosts('silent-remote-shard', ['host-a', 'host-b'], { [image]: `sha256:${'4198'.repeat(16)}` });
  answers = join(hosts.root, 'answers.jsonl');
  process.env.GRAPHYARD_TRIAL_IMAGE = image;
});

after(() => {
  if (previousImage === undefined) delete process.env.GRAPHYARD_TRIAL_IMAGE;
  else process.env.GRAPHYARD_TRIAL_IMAGE = previousImage;
});

const run: ChildRun = async (command, args, options) => {
  if (command === 'npm') return '';
  if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
  const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` };
  if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, env, wrapper: undefined });
  return defaultChildRun(command, args, { ...options, env });
};

test('integration:silent-remote-shard-reruns-elsewhere — a silent idle remote shard is dropped, re-run on another ready host within the silence bound, benches its host, and logs one loop line', { timeout: 60_000 }, async () => {
  files = ['tests/only.test.ts'];
  await rm(answers, { force: true });
  const hostsFile = join(hosts.root, 'hosts.json');
  const silenceMs = 1_500;
  // On host-a the shard never prints or uses CPU; on host-b it runs and finishes quickly.
  const runner = `import { readFileSync, appendFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
const listed = readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean);
if (where === 'host-a') {
  await new Promise(done => setTimeout(done, 600_000));
}
for (const file of listed) {
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ file, where }) + '\\n');
  appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: 10 }) + '\\n');
  console.log('ok ' + file + ' on ' + where);
}
`;
  const repository = await shardRepository('silent-shard-drop', [], {
    'scripts/tests.mjs': runner,
    'tests/only.test.ts': 'test("ok", () => {})\n',
  });
  const base = await temporaryDirectory('silent-shard-drop-base');
  const loopLines: string[] = [];
  const started = Date.now();
  const trialOptions = {
    root: repository.root,
    base,
    mergeSha: repository.sha,
    changedFiles: ['tests/only.test.ts'],
    proofs: [],
    proofFiles: [],
    run,
    cores: 2,
    timeoutMs: 20_000,
    retries: 0,
    onLog: (line: string) => loopLines.push(line),
    remote: {
      hosts: ['gy-compute@host-a', 'gy-compute@host-b'],
      silenceMs,
      silencePollMs: 250,
      hostsFile,
      read: async (named: readonly string[]) => (await readShardHosts(named, run, 2)).map(reading => {
        if (reading.name === 'gy-compute@host-a') return { ...reading, cores: 16, busy: 0, steal: 0, celsius: null, away: false };
        if (reading.name === 'gy-compute@host-b') return { ...reading, cores: 8, busy: 0, steal: 0, celsius: null, away: false };
        return { ...reading, cores: 2, busy: 2, steal: 0, celsius: null, away: false };
      }),
    },
  };
  const result = await runTrial(trialOptions as Parameters<typeof runTrial>[0]);
  const elapsedMs = Date.now() - started;

  assert.equal(result.build, 'pass', result.logTail);
  assert.deepEqual(result.tests.failed, [], result.logTail);
  const ran = existsSync(answers)
    ? (await readFile(answers, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string })
    : [];
  assert.deepEqual(ran, [{ file: 'tests/only.test.ts', where: 'host-b' }], `shard should finish on host-b, not Lead: ${JSON.stringify(ran)}`);
  const testsMs = result.phases?.tests ?? elapsedMs;
  assert.ok(testsMs < silenceMs + 12_000, `tests phase should finish within silence bound (${silenceMs}ms) plus shard time, took ${testsMs}ms (total ${elapsedMs}ms)`);

  // One loop line names the host, shard, and how long it was silent.
  assert.equal(loopLines.length, 1, `expected one loop line, got: ${JSON.stringify(loopLines)}`);
  assert.match(loopLines[0]!, /gy-compute@host-a/, loopLines[0]);
  assert.match(loopLines[0]!, /shard 1/i, loopLines[0]);
  assert.match(loopLines[0]!, /\d+(?:\.\d+)?\s*(?:s|min)/i, loopLines[0]);

  // host-a is benched for a cooldown with the reason, and readShardHosts reports it away.
  const hostsMod = await import('../src/hosts.js') as { shardCooldown?: (target: string, file?: string) => Promise<{ reason: string; until: string } | null> };
  assert.equal(typeof hostsMod.shardCooldown, 'function', 'hosts.ts must export shardCooldown');
  const benched = await hostsMod.shardCooldown!('gy-compute@host-a', hostsFile);
  assert.ok(benched, 'host-a should be benched after dropping a silent shard');
  assert.match(benched.reason, /silent|no CPU|output/i, benched.reason);
  assert.equal(await hostsMod.shardCooldown!('gy-compute@host-b', hostsFile), null, 'healthy host-b should not be benched');
  const readingsAfter = await (readShardHosts as (t: readonly string[], r: ChildRun, c: number, tr?: undefined, f?: string) => Promise<Awaited<ReturnType<typeof readShardHosts>>>)(['gy-compute@host-a', 'gy-compute@host-b'], run, 2, undefined, hostsFile);
  assert.equal(readingsAfter[1]?.away, true, 'benched host-a should read away during cooldown');
  assert.match(readingsAfter[1]?.reason ?? '', /silent/i, readingsAfter[1]?.reason);
  assert.equal(readingsAfter[2]?.away, false, 'healthy host-b should remain ready');
});

test('integration:silent-remote-shard-reruns-elsewhere — a shard that is busy or printing is never dropped however long it runs', { timeout: 60_000 }, async () => {
  files = ['tests/healthy.test.ts'];
  const hostsFile = join(hosts.root, 'hosts-healthy.json');
  const silenceMs = 800;

  // Case 1: busy host (CPU active), shard prints nothing for > 2x silenceMs.
  {
    await rm(answers, { force: true });
    const runner = `import { readFileSync, appendFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
const listed = readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean);
await new Promise(done => setTimeout(done, 1800));
for (const file of listed) {
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ file, where }) + '\\n');
  appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: 1800 }) + '\\n');
}
`;
    const repository = await shardRepository('silent-shard-busy', [], {
      'scripts/tests.mjs': runner,
      'tests/healthy.test.ts': 'test("busy", () => {})\n',
    });
    const loopLines: string[] = [];
    const result = await runTrial({
      root: repository.root,
      base: await temporaryDirectory('silent-shard-busy-base'),
      mergeSha: repository.sha,
      changedFiles: ['tests/healthy.test.ts'],
      proofs: [],
      proofFiles: [],
      run,
      cores: 2,
      timeoutMs: 30_000,
      onLog: (line: string) => loopLines.push(line),
      remote: {
        hosts: ['gy-compute@host-a', 'gy-compute@host-b'],
        silenceMs,
        silencePollMs: 200,
        hostsFile,
        read: async (named: readonly string[]) => (await readShardHosts(named, run, 2)).map(reading => {
          if (reading.name === 'gy-compute@host-a') return { ...reading, cores: 16, busy: 2, steal: 0, celsius: null, away: false };
          if (reading.name === 'gy-compute@host-b') return { ...reading, cores: 8, busy: 0, steal: 0, celsius: null, away: false };
          return { ...reading, cores: 2, busy: 2, steal: 0, celsius: null, away: false };
        }),
      },
    } as Parameters<typeof runTrial>[0]);
    assert.equal(result.build, 'pass', result.logTail);
  assert.deepEqual(result.tests.failed, [], result.logTail);
    const ran = (await readFile(answers, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string });
    assert.deepEqual(ran, [{ file: 'tests/healthy.test.ts', where: 'host-a' }], 'busy shard must finish on host-a without being dropped');
    assert.deepEqual(loopLines, [], 'no drop line for a busy shard');
  }

  // Case 2: 0 CPU reported, but shard prints output periodically for > 2x silenceMs.
  {
    await rm(answers, { force: true });
    const runner = `import { readFileSync, appendFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
const listed = readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean);
for (let i = 0; i < 6; i++) {
  console.log('progress ' + i);
  await new Promise(done => setTimeout(done, 300));
}
for (const file of listed) {
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ file, where }) + '\\n');
  appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: 1800 }) + '\\n');
}
`;
    const repository = await shardRepository('silent-shard-printing', [], {
      'scripts/tests.mjs': runner,
      'tests/healthy.test.ts': 'test("printing", () => {})\n',
    });
    const loopLines: string[] = [];
    const result = await runTrial({
      root: repository.root,
      base: await temporaryDirectory('silent-shard-printing-base'),
      mergeSha: repository.sha,
      changedFiles: ['tests/healthy.test.ts'],
      proofs: [],
      proofFiles: [],
      run,
      cores: 2,
      timeoutMs: 30_000,
      onLog: (line: string) => loopLines.push(line),
      remote: {
        hosts: ['gy-compute@host-a', 'gy-compute@host-b'],
        silenceMs,
        silencePollMs: 200,
        hostsFile,
        read: async (named: readonly string[]) => (await readShardHosts(named, run, 2)).map(reading => {
          if (reading.name === 'gy-compute@host-a') return { ...reading, cores: 16, busy: 0, steal: 0, celsius: null, away: false };
          if (reading.name === 'gy-compute@host-b') return { ...reading, cores: 8, busy: 0, steal: 0, celsius: null, away: false };
          return { ...reading, cores: 2, busy: 2, steal: 0, celsius: null, away: false };
        }),
      },
    } as Parameters<typeof runTrial>[0]);
    assert.equal(result.build, 'pass', result.logTail);
  assert.deepEqual(result.tests.failed, [], result.logTail);
    const ran = (await readFile(answers, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string });
    assert.deepEqual(ran, [{ file: 'tests/healthy.test.ts', where: 'host-a' }], 'printing shard must finish on host-a without being dropped');
    assert.deepEqual(loopLines, [], 'no drop line for a printing shard');
  }
});
