import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { readShardHosts, warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { patchEnv } from './helpers/env.js';

// GY-4507: Merge trials whose e2e step ran past SSH ControlPersist (15m) hit a dead ControlMaster
// socket on the next remote step, dropped the build host, fell back to Lead, and re-ran e2e a
// second time. Both causes are covered here:
// 1. A remote host drop after e2e completes must not re-run e2e on the Lead fallback.
// 2. An expired ControlPersist socket must reopen a fresh ControlMaster rather than dropping the host.

const image = 'mainworks-trial:e2e-runs-once';
const imageDigest = `sha256:${'4507'.repeat(16)}`;
const lockText = JSON.stringify({ name: 'e2e-runs-once', lockfileVersion: 3, packages: {} });
const preseededWarmImages = (): Record<string, string> => {
  const tag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
  return { [image]: imageDigest, [tag]: `sha256:${'5507'.repeat(16)}` };
};

let hosts: ShardHostsFixture;
let restoreEnv: (() => void) | undefined;

const whereShell = `case "$PWD" in */hosts/*/home/*) where="\${PWD#*/hosts/}"; where="\${where%%/home/*}" ;; *) where="here" ;; esac`;

async function seedHostBins(fixture: ShardHostsFixture, names: readonly string[], images: Record<string, string>) {
  const imagesTsv = Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join('');
  const imageIds = [...new Set(Object.values(images))].map(v => `${v}\n`).join('');
  for (const name of names) {
    const dockerDir = join(fixture.root, 'hosts', name, 'docker');
    await mkdir(dockerDir, { recursive: true });
    await writeFile(join(dockerDir, 'state.json'), JSON.stringify({ images, containers: {} }));
    await writeFile(join(dockerDir, 'images.tsv'), imagesTsv);
    await writeFile(join(dockerDir, 'image_ids.txt'), imageIds);
    const npmBin = join(fixture.root, 'hosts', name, 'bin', 'npm');
    await writeFile(npmBin, '#!/bin/sh\nif [ "$1" = "run" ] && [ "$2" = "build" ]; then exec sh scripts/build.mjs; fi\nexit 0\n', { mode: 0o755 });
    await chmod(npmBin, 0o755);
  }
}

async function makeFixtureRepo(label: string, eventsFile: string) {
  return shardRepository(label, [], {
    'package.json': JSON.stringify({
      name: label,
      type: 'module',
      scripts: { build: 'sh scripts/build.mjs', test: 'sh scripts/tests.mjs' },
    }),
    'package-lock.json': lockText,
    'graphyard.json': JSON.stringify({
      e2e: { serve: { command: 'node -e "setInterval(() => {}, 1e6)"', url: 'http://127.0.0.1:1', readySeconds: 5 } },
      delivery: {
        mergeGate: {
          perCandidate: [],
          preMerge: [
            { check: 'browser-tests/', command: 'sh scripts/browser.mjs', source: 'script', reason: 'fixture' },
            { check: 'test', command: 'sh scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'sh scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } },
          ],
        },
      },
    }),
    'e2e/cases/smoke.json': JSON.stringify({
      id: 'smoke',
      title: 'Local-only smoke',
      description: 'Local-only e2e case (like the real smoke.json)',
      tags: ['sandbox'],
      target: 'any',
      required: false,
      steps: [
        {
          kind: 'command',
          name: 'record e2e run',
          run: 'sh scripts/e2e.mjs',
          timeoutSeconds: 30,
        },
      ],
    }),
    'scripts/e2e.mjs': `#!/bin/sh\n${whereShell}\nprintf '{"step":"e2e","where":"%s"}\\n' "$where" >> ${JSON.stringify(eventsFile)}\n`,
    'scripts/build.mjs': `#!/bin/sh\n${whereShell}\nprintf '{"step":"build","where":"%s"}\\n' "$where" >> ${JSON.stringify(eventsFile)}\n`,
    'scripts/browser.mjs': `#!/bin/sh\n${whereShell}\nprintf '{"step":"browser","where":"%s"}\\n' "$where" >> ${JSON.stringify(eventsFile)}\n`,
    'scripts/select.mjs': 'printf "tests/a.test.ts\\n"\n',
    'scripts/tests.mjs': `#!/bin/sh
files_from=; durations=
while [ $# -gt 0 ]; do
  case "$1" in
    --files-from) files_from="$2"; shift 2 ;;
    --durations) durations="$2"; shift 2 ;;
    *) shift ;;
  esac
done
${whereShell}
while IFS= read -r file; do
  [ -n "$file" ] || continue
  printf '{"step":"test","file":"%s","where":"%s"}\\n' "$file" "$where" >> ${JSON.stringify(eventsFile)}
  printf '{"file":"%s","passed":true,"durationMs":1}\\n' "$file" >> "$durations"
  printf 'ok %s on %s\\n' "$file" "$where"
done < "$files_from"
`,
    'tests/a.test.ts': 'test("a", () => equal(1 + 1, 2));\n',
  });
}

function makeRead(run: ChildRun) {
  return async (named: readonly string[]) => {
    const probed = await readShardHosts(named, run, 6);
    return probed.map(reading => ({ ...reading, cores: 6, busy: 0, steal: 0, celsius: 50, away: false }));
  };
}

const readEvents = async (eventsFile: string) =>
  (await readFile(eventsFile, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { step: string; where?: string; file?: string });

before(async () => {
  hosts = await shardHosts('trial-e2e-runs-once', ['host-a'], preseededWarmImages());
  await seedHostBins(hosts, ['host-a'], preseededWarmImages());
  restoreEnv = patchEnv({ GRAPHYARD_TRIAL_IMAGE: image, GRAPHYARD_VERIFICATION_POLL_MS: '15' });
});

after(() => restoreEnv?.());

describe('trial-e2e-runs-once', () => {
  test('integration:trial-e2e-runs-once — host drop after e2e falls back to Lead without re-running e2e proofs', { timeout: 180_000 }, async () => {
    const eventsFile = join(await temporaryDirectory('e2e-once-drop-events'), 'events.jsonl');
    const repo = await makeFixtureRepo('e2e-once-drop', eventsFile);
    const base = await temporaryDirectory('e2e-once-drop-base');

    let e2eCompleted = false;
    let droppedOnce = false;
    const steps: string[] = [];

    const run: ChildRun = async (command, args, options) => {
      const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}`, ...(command === 'sh' ? { GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' } : {}) };
      // Simulate the build host dropping right after e2e finishes (on the next remote step).
      if (e2eCompleted && !droppedOnce && command === 'sh' && args[0] === '-c' && /run-e2e /.test(args[1] ?? '')) {
        droppedOnce = true;
        const err = Object.assign(new Error('ssh exited 255'), { status: 255, stdout: '', stderr: 'Connection to host-a closed by remote host.\n' });
        throw err;
      }
      if (command === 'node' && args.at(-1)?.endsWith('/run.mjs')) {
        await appendFile(eventsFile, `${JSON.stringify({ step: 'e2e', where: 'here' })}\n`);
        const nonce = ((options as { input?: string } | undefined)?.input ?? '').trim();
        return `mainworks-verdict:${nonce} ${JSON.stringify([{ proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 0 }])}\n`;
      }
      if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
        return defaultChildRun('sh', ['scripts/build.mjs'], { ...options, env, wrapper: undefined });
      }
      if (command === 'npm') return '';
      if (command === 'sh' && (args[0] === 'scripts/browser.mjs' || args[0] === 'scripts/select.mjs' || args[0] === 'scripts/tests.mjs')) {
        return defaultChildRun('sh', args, { ...options, env, wrapper: undefined });
      }
      // Run local e2e command steps uncontained in this stub-host unit environment.
      return defaultChildRun(command, args, { ...options, env, ...(options?.wrapper ? { wrapper: undefined } : {}) });
    };

    const verdict = await runTrial({
      root: repo.root,
      base,
      mergeSha: repo.sha,
      changedFiles: ['src/index.ts'],
      e2eProofs: ['e2e:smoke'],
      e2eOrigins: { default: 'http://127.0.0.1:1' },
      timeoutMs: 120_000,
      key: 'GY-4507-DROP',
      run,
      cores: 4,
      secretScan: false,
      trialHost: 'gy-compute@host-a',
      onStep: label => {
        steps.push(label);
        if (label.startsWith('tests: browser-tests/ on ')) e2eCompleted = true;
      },
      remote: { hosts: ['gy-compute@host-a'], read: makeRead(run) },
    });

    assert.equal(verdict.build, 'pass', verdict.logTail);
    assert.equal(verdict.tests.failed.length, 0, verdict.logTail);
    assert.ok(droppedOnce, `expected host-a to drop after e2e; steps=${JSON.stringify(steps)}`);

    const events = await readEvents(eventsFile);
    const e2eRuns = events.filter(ev => ev.step === 'e2e');
    assert.equal(e2eRuns.length, 1, `e2e must run exactly once across host-drop fallback, ran ${e2eRuns.length} times; steps=${JSON.stringify(steps)}`);
    assert.equal(verdict.e2e?.length, 1, `verdict.e2e must record one entry per proof, got ${JSON.stringify(verdict.e2e)}`);
    assert.deepEqual(verdict.e2e?.[0], { proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 0 });
    assert.ok(events.some(ev => ev.step === 'browser' && ev.where === 'here'), 'fallback still runs browser-tests/ on Lead');
    assert.ok(events.some(ev => ev.step === 'test' && ev.file === 'tests/a.test.ts'), 'fallback still runs selected tests');
  });

  test('integration:trial-e2e-runs-once — expired SSH ControlPersist socket after long e2e reopens ControlMaster instead of dropping the build host', { timeout: 180_000 }, async () => {
    const eventsFile = join(await temporaryDirectory('e2e-once-socket-events'), 'events.jsonl');
    const repo = await makeFixtureRepo('e2e-once-socket', eventsFile);
    const base = await temporaryDirectory('e2e-once-socket-base');

    let e2eCompleted = false;
    let masterOpens = 0;
    let staleSocketHits = 0;
    const steps: string[] = [];

    const run: ChildRun = async (command, args, options) => {
      const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}`, ...(command === 'sh' ? { GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' } : {}) };
      if (command === 'ssh' && args.includes('-fNM')) {
        masterOpens++;
        return defaultChildRun(command, args, { ...options, env });
      }
      // Simulate ControlPersist 15m expiring 0.sock while e2e ran: any ssh call referencing 0.sock
      // after e2e completes fails immediately with OpenSSH's missing control socket error.
      if (e2eCompleted && command === 'sh' && args[0] === '-c' && /0\.sock/.test(args[1] ?? '') && /ProxyCommand=false/.test(args[1] ?? '')) {
        staleSocketHits++;
        const err = Object.assign(new Error('ssh exited 255'), {
          status: 255,
          stdout: '',
          stderr: 'Control socket connect(/tmp/mainworks-shard-ssh/0.sock): No such file or directory\n',
        });
        throw err;
      }
      if (command === 'node' && args.at(-1)?.endsWith('/run.mjs')) {
        await appendFile(eventsFile, `${JSON.stringify({ step: 'e2e', where: 'here' })}\n`);
        const nonce = ((options as { input?: string } | undefined)?.input ?? '').trim();
        return `mainworks-verdict:${nonce} ${JSON.stringify([{ proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 0 }])}\n`;
      }
      if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
        return defaultChildRun('sh', ['scripts/build.mjs'], { ...options, env, wrapper: undefined });
      }
      if (command === 'npm') return '';
      if (command === 'sh' && (args[0] === 'scripts/browser.mjs' || args[0] === 'scripts/select.mjs' || args[0] === 'scripts/tests.mjs')) {
        return defaultChildRun('sh', args, { ...options, env, wrapper: undefined });
      }
      return defaultChildRun(command, args, { ...options, env, ...(options?.wrapper ? { wrapper: undefined } : {}) });
    };

    const verdict = await runTrial({
      root: repo.root,
      base,
      mergeSha: repo.sha,
      changedFiles: ['src/index.ts'],
      e2eProofs: ['e2e:smoke'],
      e2eOrigins: { default: 'http://127.0.0.1:1' },
      timeoutMs: 120_000,
      key: 'GY-4507-SOCKET',
      run,
      cores: 4,
      secretScan: false,
      trialHost: 'gy-compute@host-a',
      onStep: label => {
        steps.push(label);
        if (label.startsWith('tests: browser-tests/ on ')) e2eCompleted = true;
      },
      remote: { hosts: ['gy-compute@host-a'], read: makeRead(run) },
    });

    assert.equal(verdict.build, 'pass', verdict.logTail);
    assert.equal(verdict.tests.failed.length, 0, verdict.logTail);
    assert.ok(staleSocketHits >= 1, 'simulated stale 0.sock was hit after e2e');
    assert.ok(masterOpens >= 2, `shardSshSession reopened a fresh ControlMaster after stale socket (opens=${masterOpens})`);

    const events = await readEvents(eventsFile);
    const e2eRuns = events.filter(ev => ev.step === 'e2e');
    assert.equal(e2eRuns.length, 1, `e2e must run exactly once, ran ${e2eRuns.length} times; steps=${JSON.stringify(steps)}`);
    assert.equal(verdict.e2e?.length, 1, `verdict.e2e must record one entry per proof, got ${JSON.stringify(verdict.e2e)}`);
    assert.ok(events.some(ev => ev.step === 'browser' && ev.where === 'host-a'), `browser-tests/ stayed on host-a instead of falling back; events=${JSON.stringify(events)}`);
    assert.ok(events.some(ev => ev.step === 'test' && ev.file === 'tests/a.test.ts' && ev.where === 'host-a'), `tests stayed on host-a instead of falling back; events=${JSON.stringify(events)}`);
  });
});
