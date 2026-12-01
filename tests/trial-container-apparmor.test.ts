import { test } from 'node:test';
import { withEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultChildRun } from '../src/child-runner.js';
import { runTrial, trialSandboxFault, TrialSandboxFaultError } from '../src/merge-writer/trial.js';
import { trialContainerLaunch } from '../src/merge-writer/trial-container.js';
import { trialAppArmorProfile, trialAppArmorProfilePath } from '../src/merge-writer/trial-apparmor.js';
import { provisionTrialAppArmor, trialAppArmorPlan } from '../src/install/trial-image.js';
import type { AdapterContext } from '../src/install/adapters.js';
import { setupFromZeroChecks, setupLine } from '../src/setup-from-zero.js';
import { mergeOne, type MergePorts } from '../src/merge-writer/executor.js';
import { trialRefusalHeld } from '../src/model/merge-queue.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { reportTrialSandboxFault } from '../src/daemon/control-plane.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { cycleConfig, trialFaultPorts, trialFixtureRepo } from './helpers/merge-writer-cycle.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-3339: on an AppArmor host (Ubuntu 26.04) Docker's docker-default profile denied the nested
// bubblewrap sandbox trial tests start ("Failed to make / slave"), and apparmor=unconfined is denied a
// user namespace ("setting up uid map"). Install loads a dedicated unconfined profile with userns, trial
// containers run under it, doctor says when a nested sandbox still cannot start, and a trial whose
// nested sandbox is denied is a trial-host fault, never a verdict on the head or a base failure.

const slave = 'bwrap: Failed to make / slave: Permission denied';
const uidMap = 'bwrap: setting up uid map: Permission denied';

/** A host whose AppArmor answer is `enabled`, and a docker stub on PATH: create refuses the trial profile until the stub apparmor_parser loaded it; start prints STUB_SANDBOX_ERROR. */
async function host(enabled: boolean) {
  const root = await temporaryDirectory('trial-apparmor', tmpdir());
  const bin = join(root, 'bin'), log = join(root, 'docker.log'), loaded = join(root, 'loaded');
  await mkdir(bin);
  await writeFile(join(root, 'enabled'), enabled ? 'Y\n' : 'N\n');
  await writeFile(join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${log}'
case " $* " in
  *" create "*) case " $* " in *apparmor=${trialAppArmorProfile}*) [ -f '${loaded}' ] || { echo "docker: Error response from daemon: AppArmor enabled on system but the ${trialAppArmorProfile} profile could not be loaded." >&2; exit 125; } ;; esac ;;
  *" start "*) [ -n "$STUB_SANDBOX_ERROR" ] && { echo "$STUB_SANDBOX_ERROR" >&2; exit 1; } ;;
esac
exit 0
`);
  await writeFile(join(bin, 'apparmor_parser'), `#!/bin/sh\necho "$*" >> '${log}.parser'\ntouch '${loaded}'\n`);
  await chmod(join(bin, 'docker'), 0o755); await chmod(join(bin, 'apparmor_parser'), 0o755);
  const profile = join(root, 'profile');
  process.env.GRAPHYARD_APPARMOR_ENABLED_FILE = join(root, 'enabled');
  process.env.GRAPHYARD_APPARMOR_PROFILE_FILE = profile;
  process.env.PATH = `${bin}:${process.env.PATH!.split(':').filter(entry => entry !== bin).join(':')}`;
  return { root, log, loaded, profile, createArgs: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(line => / create /.test(line)) };
}

/** A transport that runs sudo's command from PATH, recording each command and its input. */
const stubTransport = (calls: { program: string; args: string[]; input?: string }[]) => ({ transport: {
  description: 'stub', putFile: async () => {},
  exec: async (program: string, args: string[], options: { input?: string } = {}) => {
    calls.push({ program, args, input: options.input });
    const [command, ...rest] = program === 'sudo' ? args.filter(arg => arg !== '-n') : [program, ...args];
    if (command === 'tee') return { stdout: '', stderr: '', code: 0 };
    execFileSync(command!, rest, { env: process.env });
    return { stdout: '', stderr: '', code: 0 };
  },
} } as unknown as AdapterContext);

test('e2e:trial-container-apparmor — on an AppArmor host install plans and loads the dedicated trial profile and trial containers run under it; without AppArmor neither happens', async () => {
  const apparmor = await host(true);
  const [action] = trialAppArmorPlan();
  assert.equal(action?.id, 'provider.trial-apparmor');
  assert.match(action!.command!, new RegExp(`profile ${trialAppArmorProfile} flags=\\(unconfined\\) \\{\\s+userns,\\s+\\}`));
  assert.match(action!.command!, new RegExp(`sudo apparmor_parser -r -W ${trialAppArmorProfilePath}`));
  const calls: { program: string; args: string[]; input?: string }[] = [];
  await provisionTrialAppArmor(stubTransport(calls));
  assert.deepEqual(calls.map(call => [call.program, ...call.args].join(' ')), [`sudo -n tee ${trialAppArmorProfilePath}`, `sudo -n apparmor_parser -r -W ${trialAppArmorProfilePath}`]);
  assert.match(calls[0]!.input!, /flags=\(unconfined\)/); assert.match(calls[0]!.input!, /^\s+userns,$/m);
  assert.ok(existsSync(apparmor.loaded), 'the stub apparmor_parser loaded the profile');

  // GY-4521: once the profile is already in place with the same content, install plans no sudo
  // action and provision skips sudo; when changed, install plans and reloads it again.
  const written = calls[0]!.input!;
  await writeFile(apparmor.profile, written);
  assert.deepEqual(trialAppArmorPlan(), [], 'no sudo action planned when the profile already matches');
  const untouched: typeof calls = [];
  await provisionTrialAppArmor({ transport: {
    description: 'no-sudo', putFile: async () => {},
    exec: async (program: string, args: string[]) => { untouched.push({ program, args }); throw new Error('sudo not available'); },
  } } as unknown as AdapterContext);
  assert.deepEqual(untouched, [], 'an installed matching profile needs no sudo');

  await writeFile(apparmor.profile, written.replace('userns,', '# stale'));
  const [changedAction] = trialAppArmorPlan();
  assert.equal(changedAction?.id, 'provider.trial-apparmor', 'a changed profile is planned again');
  const reloadCalls: typeof calls = [];
  await provisionTrialAppArmor(stubTransport(reloadCalls));
  assert.deepEqual(reloadCalls.map(call => [call.program, ...call.args].join(' ')), [`sudo -n tee ${trialAppArmorProfilePath}`, `sudo -n apparmor_parser -r -W ${trialAppArmorProfilePath}`], 'a changed profile is reloaded');

  const [command, ...args] = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [], network: 'none' });
  execFileSync(command!, [...args, 'true'], { cwd: '/', env: process.env });
  const [created] = await apparmor.createArgs();
  assert.match(created!, new RegExp(`--security-opt=apparmor=${trialAppArmorProfile} `));
  assert.doesNotMatch(created!, /apparmor=unconfined/);

  const plain = await host(false);
  assert.deepEqual(trialAppArmorPlan(), []);
  calls.length = 0;
  await provisionTrialAppArmor(stubTransport(calls));
  assert.deepEqual(calls, [], 'nothing is loaded without AppArmor');
  const [again, ...rest] = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [], network: 'none' });
  execFileSync(again!, [...rest, 'true'], { cwd: '/', env: process.env });
  const [createdPlain] = await plain.createArgs();
  assert.ok(createdPlain, 'the trial container was created');
  assert.doesNotMatch(createdPlain!, /--security-opt=apparmor/);
});

const doctorLines = async (root: string) => (await setupFromZeroChecks({ root, status: null, environments: root, sandbox: () => null, loopCode: null, systemctl: () => '', platform: 'darwin' }))
  .filter(check => check.id === 'trial-apparmor').map(setupLine);

test('e2e:trial-container-apparmor — doctor prints a FAIL line naming AppArmor and the fix when the profile is not loaded or the nested sandbox is denied, PASS when it starts', async () => {
  const apparmor = await host(true);
  const [notLoaded] = await doctorLines(apparmor.root);
  assert.match(notLoaded!, new RegExp(`^FAIL trial-apparmor: AppArmor .*${trialAppArmorProfile} profile could not be loaded.*\\(fix: rerun mainworks up, which writes the ${trialAppArmorProfile} AppArmor profile .*apparmor_parser -r -W`));
  await writeFile(apparmor.loaded, '');
  for (const denied of [slave, uidMap]) {
    await withEnv({ STUB_SANDBOX_ERROR: denied }, async () => {
      const [line] = await doctorLines(apparmor.root);
      assert.ok(line!.startsWith('FAIL trial-apparmor: AppArmor denies a nested sandbox'), line);
      assert.ok(line!.includes(denied), line);
      assert.match(line!, /\(fix: rerun mainworks up/);
    });
  }
  assert.deepEqual(await doctorLines(apparmor.root), [`PASS trial-apparmor: merge-trial containers start nested sandboxes under the ${trialAppArmorProfile} AppArmor profile`]);
  const plain = await host(false);
  assert.deepEqual(await doctorLines(plain.root), [], 'no AppArmor, no line');
});

const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'worker', role: 'worker' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const token = 'fixture-coordinator-' + 'x'.repeat(32);
let store: Store, engine: Engine, url = '';
useTestStore('trial-apparmor-fault', { repository: 'owner/proofs', credentials: [{ ...coordinator, token }] }, ctx => { ({ store, engine, url } = ctx); });
const config = (repository: string) => cycleConfig({ repository, masterAgentName: 'graphyard-master-game', upstream: { url: 'https://upstream.example', credentialFile: '/outside/upstream.token' } });

test('e2e:trial-container-apparmor — a trial whose nested sandbox AppArmor denies is a trial-host fault: no verdict on the head, no base failure, reported upstream once', { timeout: 300_000 }, async () => {
  const root = await temporaryDirectory('trial-apparmor-fault', tmpdir());
  // The head's build starts a nested sandbox, which the trial host's AppArmor denies.
  const { base, head } = await trialFixtureRepo('trial-apparmor-fault', { 'build.mjs': `console.error(${JSON.stringify(slave)});\nprocess.exit(1);\n` }, { root, message: 'sandbox' });
  let attempts = 0;
  const trials: Parameters<MergePorts['record']>[1][] = [];
  engine.gitRunner = gitRunnerFor(root); engine.baseBranch = 'main';
  let work = await lifecycle(engine, operator, { type: 'chore', title: 'sandbox', criteria: [{ id: 'AC-1', text: 'Builds', proofs: ['unit:builds', 'e2e:fixture'] }] }, { claim: worker, workspace: { host: 'fixture', path: root, branch: 'graphyard/gy-1-1' }, submit: { head } });
  const ports = trialFaultPorts({
    root, base, files: ['build.mjs'], url, token, trials,
    // The trial's children run here directly, not in the trial container.
    trial: async mergeSha => runTrial({ root, base: await temporaryDirectory('trial-apparmor-root', tmpdir()), mergeSha, baseTip: base, changedFiles: ['build.mjs'],
      timeoutMs: 120_000, environment: { PATH: process.env.PATH! }, run: (command, args, { wrapper: _wrapper, ...options } = {}) => defaultChildRun(command, args, options), onAttempt: () => { attempts++; } }) as never,
  });
  const failed = await mergeOne(ports, work).then(() => null, (error: unknown) => error);
  assert.ok(failed instanceof TrialSandboxFaultError, `a trial-host fault, not a red verdict: ${String(failed)}`);
  assert.ok(trialSandboxFault(new Error(failed.message)), 'the fault survives the detached run\'s process boundary as its message');
  assert.match(failed.message, /AppArmor.*rerun mainworks up/);
  assert.equal(attempts, 1, 'the trial is not retried');
  const recorded = trials.at(-1) as { outcome?: string; reason?: string } | undefined;
  assert.equal(recorded?.outcome, 'host-failure', 'the trial records no verdict on the head');
  assert.match(recorded?.reason ?? '', /^Trial-host fault: a nested sandbox could not start/);
  assert.ok(!trials.some(event => JSON.stringify(event).includes('base failure')), 'no base failure');
  const current: Work = (await store.workDocument(work.id))!;
  assert.equal(current.reworkRequested, false);
  assert.equal(trialRefusalHeld(current.candidate, current.mergeLedger), null, 'the head is not refused');
  assert.notEqual(current.mergeLedger?.state, 'refused');

  const filed: string[] = [];
  const cycle = { state: emptyDaemonState(config('owner/game')), effects: { fileUpstream: async (_input: unknown, key: string) => { filed.push(key); return { key: 'GY-900' }; } } as unknown as DaemonEffects, clock: Date.now(), log: () => {}, config: config('owner/game') };
  for (let round = 0; round < 3; round++) await reportTrialSandboxFault(cycle);
  assert.deepEqual(filed, ['trial-sandbox-fault:owner/game'], 'filed upstream once');
});
