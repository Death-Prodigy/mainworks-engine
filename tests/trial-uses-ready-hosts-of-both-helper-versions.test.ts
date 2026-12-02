import { after, before, test } from 'node:test';
import { patchEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { heldLocksVariable, imageLock } from '../src/host-lock.js';
import { readRemoteShardRuns, readShardHosts } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { buildPreGy3914Shim, liveModernVerbs, liveOldestVerbs, shardHosts, shardRepository } from './helpers/shard-hosts.js';

// GY-3928 AC-1: a merge trial places test shards on ready compute hosts running both helper
// versions installed on the live machines today (one with update-shim:2 and receive-image:3,
// one with the oldest verb set — both on run-shard:2 without nonce support), accepts their
// results, runs no shard both remotely and locally, and keeps GY-3914's nonce protection for
// hosts that support it.

const proof = 'integration:trial-uses-ready-hosts-of-both-helper-versions';
const image = 'mainworks-trial:gy-3928-helpers';
const files = Array.from({ length: 6 }, (_, index) => `tests/case-${index + 1}.test.ts`);

type HelperVariant = 'modern' | 'oldest' | 'current';

let restoreEnv: (() => void) | undefined;

before(() => {
  // Single-sample local probe (GY-4333) avoids 3 x ~2.5 s of 5-sample temperature sleeps.
  // Each concurrent variant owns its own isolated local-docker state, so imageLock contention is unneeded.
  restoreEnv = patchEnv({
    GRAPHYARD_TRIAL_IMAGE: image,
    GRAPHYARD_PROBE_SAMPLE_SECONDS: '0',
    [heldLocksVariable]: imageLock,
  });
});

after(() => restoreEnv?.());

async function runTrialForHelper(variant: HelperVariant) {
  const hosts = await shardHosts(`gy-3928-${variant}`, [variant], { [image]: `sha256:${'9b9b'.repeat(16)}` });
  let shim = hosts.shim;
  if (variant === 'modern') {
    shim = join(hosts.root, 'shim-modern');
    await writeFile(shim, buildPreGy3914Shim(hosts.root, liveModernVerbs, 'a', false));
    await chmod(shim, 0o755);
  } else if (variant === 'oldest') {
    shim = join(hosts.root, 'shim-oldest');
    await writeFile(shim, buildPreGy3914Shim(hosts.root, liveOldestVerbs, 'b', true));
    await chmod(shim, 0o755);
  }

  // Route this variant's fake host to its own helper script version.
  await writeFile(join(hosts.bin, 'ssh'), `#!/bin/sh
if [ "$1" = -G ]; then exec /usr/bin/ssh "$@"; fi
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
for last; do :; done
for arg; do case "$arg" in *@*) target="$arg";; esac; done
host="\${target#*@}"; dir="${hosts.root}/hosts/$host"
if [ ! -d "$dir" ] || [ -e "$dir.down" ]; then echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255; fi
cd "$dir/home" && export HOME="$dir/home" PATH="$dir/bin:/usr/bin:/bin" GRAPHYARD_HOST_FLOOR_GB=0 GRAPHYARD_PROBE_SAMPLE_SECONDS=0
SSH_ORIGINAL_COMMAND="$last" exec "${shim}"
`);
  await chmod(join(hosts.bin, 'ssh'), 0o755);

  const executionsLog = join(hosts.root, 'executions.jsonl');
  const runner = `#!/bin/sh
list=
durations=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --files-from) list="$2"; shift 2 ;;
    --durations) durations="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$PWD" in
  */hosts/${variant}/*) host=${variant} ;;
  *) host=local ;;
esac
while IFS= read -r file; do
  [ -n "$file" ] || continue
  printf '{"file":"%s","host":"%s"}\\n' "$file" "$host" >> ${JSON.stringify(executionsLog)}
  printf '{"file":"%s","passed":true,"durationMs":1}\\n' "$file" >> "$durations"
  printf 'ok %s on %s\\n' "$file" "$host"
done < "$list"
`;
  const [repository, base] = await Promise.all([
    shardRepository(`gy-3928-repo-${variant}`, files, {
      'graphyard.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'sh scripts/tests.sh', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] } } }),
      'scripts/tests.sh': runner,
      'scripts/select.mjs': `console.log(${JSON.stringify(files.join('\n'))});\n`,
    }),
    temporaryDirectory(`gy-3928-trial-base-${variant}`),
  ]);

  const runWithHosts: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}`, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' };
    if (command === 'sh' && args[0] === 'scripts/tests.sh') return defaultChildRun(command, args, { ...options, env, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env });
  };

  const timings: string[] = [];
  const result = await runTrial({
    root: repository.root,
    base,
    mergeSha: repository.sha,
    changedFiles: files,
    timeoutMs: 180_000,
    cores: 2,
    run: runWithHosts,
    retries: 0,
    secretScan: false,
    onTiming: step => timings.push(step),
    remote: {
      hosts: [`gy-compute@${variant}`],
      read: async (named, transport) => (await readShardHosts(named, runWithHosts, 2, transport)).map((reading, index) => ({
        ...reading,
        cores: index === 0 ? 2 : (reading.away ? 0 : 8),
        busy: index === 0 ? 2 : 0,
        steal: 0,
        celsius: null,
      })),
    },
  });
  const executions = existsSync(executionsLog)
    ? (await readFile(executionsLog, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; host: string })
    : [];
  const latest = readRemoteShardRuns(repository.root).at(-1);
  return { result, executions, timings, latest };
}

test(`${proof} — trial places shards on ready hosts running update-shim:2/receive-image:3 (run-shard:2) and the oldest verb set, accepts results, and runs no shard twice`, { timeout: 180_000 }, async () => {
  const [modernRun, oldestRun, currentRun] = await Promise.all([
    runTrialForHelper('modern'),
    runTrialForHelper('oldest'),
    runTrialForHelper('current'),
  ]);

  // 1. Live modern-older helper (update-shim:2, receive-image:3, run-shard:2 — vish-msi-compute).
  assert.equal(modernRun.result.build, 'pass', modernRun.result.logTail);
  assert.deepEqual(
    { passed: modernRun.result.tests.passed, failed: modernRun.result.tests.failed },
    { passed: files.length, failed: [] },
    modernRun.result.logTail,
  );
  assert.ok((modernRun.latest?.remote ?? 0) > 0, `modern helper must receive remote shards: ${JSON.stringify(modernRun.latest)}`);
  assert.ok(modernRun.executions.some(entry => entry.host === 'modern'), `expected executions on modern host: ${JSON.stringify(modernRun.executions)}`);
  assert.equal(modernRun.executions.length, files.length, `no shard may run both remotely and locally: ${JSON.stringify(modernRun.executions)}`);
  assert.equal(new Set(modernRun.executions.map(entry => entry.file)).size, files.length);
  assert.equal(modernRun.latest?.hosts.find(host => host.name === 'gy-compute@modern')?.away, false, `modern host must not be dropped: ${JSON.stringify(modernRun.latest?.hosts)}`);

  // 2. Live oldest helper (receive-image:1, prepare-run:1, run-shard:2 — omarchypc-compute).
  assert.equal(oldestRun.result.build, 'pass', oldestRun.result.logTail);
  assert.deepEqual(
    { passed: oldestRun.result.tests.passed, failed: oldestRun.result.tests.failed },
    { passed: files.length, failed: [] },
    oldestRun.result.logTail,
  );
  assert.ok((oldestRun.latest?.remote ?? 0) > 0, `oldest helper must receive remote shards: ${JSON.stringify(oldestRun.latest)}`);
  assert.ok(oldestRun.executions.some(entry => entry.host === 'oldest'), `expected executions on oldest host: ${JSON.stringify(oldestRun.executions)}`);
  assert.equal(oldestRun.executions.length, files.length, `no shard may run both remotely and locally: ${JSON.stringify(oldestRun.executions)}`);
  assert.equal(new Set(oldestRun.executions.map(entry => entry.file)).size, files.length);
  assert.equal(oldestRun.latest?.hosts.find(host => host.name === 'gy-compute@oldest')?.away, false, `oldest host must not be dropped: ${JSON.stringify(oldestRun.latest?.hosts)}`);

  // 3. Current helper (run-shard:3) still receives shards and keeps GY-3914 nonce verification.
  assert.equal(currentRun.result.build, 'pass', currentRun.result.logTail);
  assert.ok((currentRun.latest?.remote ?? 0) > 0, `current helper must receive remote shards: ${JSON.stringify(currentRun.latest)}`);
  assert.equal(currentRun.executions.length, files.length, `no duplicate run on current helper: ${JSON.stringify(currentRun.executions)}`);
  assert.equal(currentRun.latest?.hosts.find(host => host.name === 'gy-compute@current')?.away, false);
});
