// The outer trial has a private filesystem, rather than a host Landlock domain:
// its tests can establish their own mount namespaces before applying Landlock.
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkoutGitDirectory, checkoutGitProblem } from '../master/checkout-git.js';
import { copyFile, writeFile } from 'node:fs/promises';
import type { ChildRun } from '../child-runner.js';
import { runTrialE2eCases, serveOutputName, type TrialE2eCase } from './e2e-trial.js';
import { addressPoolsSpent, composeBounds, composeProjectName, composeServiceContainer, composeStack, dockerEnvironment } from '../compose-preview.js';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { trialAdmission, trialCpuShares, trialFaultLine, type TrialLoad } from './trial-load.js';
import { appArmorEnabled, trialAppArmorProfile } from './trial-apparmor.js';
import { setting } from '../setting.js';
import { allowedCpus } from '../reserved-cpus.js';
import { stateDirectory } from '../install/layout.js';

export const trialContainerImage = 'mainworks-trial:local', legacyTrialContainerImage = 'graphyard-trial:local';
/** GY-3214: where an install names the published trial image it pulled for the release tree at `root`. */
export const pulledTrialImageFile = (root: string) => join(stateDirectory(root), 'trial-image');
/** The image trials run: GRAPHYARD_TRIAL_IMAGE, else the published image the install pulled for this release, else the one built on this host. */
export function trialImage(root = fileURLToPath(new URL('../..', import.meta.url))): string {
  if (setting('TRIAL_IMAGE')) return setting('TRIAL_IMAGE')!;
  try { return readFileSync(pulledTrialImageFile(root), 'utf8').trim() || trialContainerImage; } catch { return trialContainerImage; }
}
export const trialHarness = '/mainworks-harness';
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
/** The module tree the running code resolves its imports from (tsx among them): what a detached child of this code runs with. */
export const harnessModules = dirname(dirname(fileURLToPath(import.meta.resolve('tsx/package.json'))));

// Resolve the invocation's cwd and environment at spawn time, including the E2E
// session host's stdin. Docker never receives candidate-controlled launch flags.
export const trialLauncher = String.raw`
import fcntl, glob, json, math, os, re, select, signal, subprocess, sys, time, uuid
spec = json.loads(sys.argv[1])
container_name = 'mainworks-trial-' + uuid.uuid4().hex
if os.getuid() == 0:
    sys.exit('Mainworks trials require a nonroot launcher')
${trialAdmission}
# The slot's fd passes to the guardian, so the slot is held until the container is removed.
slot = admit() if load else None
docker = ['docker', '--host', spec.get('docker', 'unix:///var/run/docker.sock')]
# Tests start nested sandboxes, so seccomp and system paths are unconfined, here and on a remote shard (GY-3549),
# which also runs under CPU and process limits (GY-4348: no fixed per-container memory cap).
limits = spec.get('limits')
args = docker + ['create', '--name', container_name, '-i', '--init',
        *(['--cpuset-cpus=' + spec['allowedCpus']] if spec.get('allowedCpus') else []),
        '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--security-opt=seccomp=unconfined', '--security-opt=systempaths=unconfined',
        *(['--cpus=' + str(limits['cpus']), '--pids-limit=' + str(limits['pids'])] if limits else []), '--network=' + spec['network'],
        *(['--security-opt=apparmor=' + spec['apparmor']] if spec.get('apparmor') else []),
        '--cpu-shares=' + str((load and load.get('cpuShares')) or ${trialCpuShares}),
        '--ulimit', 'core=0', '--user', spec.get('user') or str(os.getuid()) + ':' + str(os.getgid()),
        '--tmpfs', '/tmp:rw,nosuid,nodev,exec,mode=1777',
        '--tmpfs', '/run:rw,nosuid,nodev,mode=1777', '--workdir', os.getcwd()]
for source, target, readonly in spec['mounts']:
    args += ['--mount', 'type=bind,src=' + source + ',dst=' + target + (',readonly' if readonly else '')]
for name, value in os.environ.items():
    args += ['--env', name + '=' + value]
command = sys.argv[2:]
# The container stops at the trial deadline on its own, even when no launcher or guardian is left to remove it.
if spec.get('deadline'):
    command = ['/usr/bin/timeout', '--kill-after=10', str(max(1, math.ceil(spec['deadline'] / 1000 - time.time())))] + command
args += ['--entrypoint', '/usr/bin/env', spec['image']] + command
# A separate session owns the container, including after SIGKILL of the launcher
# or its process group. Only the launcher holds the pipe's write end; exec'd
# Docker clients cannot keep it alive. Create before start closes the cleanup
# race where a killed docker-run client still creates a container afterwards.
reader, writer = os.pipe()
guardian = os.fork()
if guardian == 0:
    os.close(writer)
    os.setsid()
    def owner_gone():
        return bool(select.select([reader], [], [], 0)[0])
    removed = False
    try:
        created = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        if created.returncode != 0:
            if created.stderr:
                sys.stderr.write(created.stderr)
                sys.stderr.flush()
            lower = (created.stderr or '').lower()
            if 'unable to find image' in lower or 'no such image:' in lower or 'pull access denied for' in lower or 'failed to read manifest' in lower:
                found = re.search(r"Unable to find image ['\"]?([^\s'\"]+)['\"]? locally|No such image:\s*([^\s'\"]+)", created.stderr, re.I)
                missing_image = (found.group(1) or found.group(2)) if found else spec['image']
                suffix = ' (pull access denied)' if 'pull access denied' in lower else ''
                print('${trialFaultLine}missing image ' + missing_image + suffix, file=sys.stderr, flush=True)
            sys.exit(created.returncode)
        status = 137
        if not owner_gone():
            client = subprocess.Popen(docker + ['start', '--attach', '--interactive', container_name])
            pidfd = None
            try:
                if hasattr(os, 'pidfd_open'):
                    pidfd = os.pidfd_open(client.pid)
            except OSError:
                pidfd = None
            try:
                while client.poll() is None:
                    if pidfd is not None:
                        if reader in select.select([reader, pidfd], [], [])[0]:
                            break
                    elif select.select([reader], [], [], 0.05)[0]:
                        break
            finally:
                if pidfd is not None:
                    os.close(pidfd)
            # Remove first: this also ends the attached client and its output pipes.
            subprocess.run(docker + ['rm', '--force', '--volumes', container_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            removed = True
            status = client.wait()
    finally:
        if not removed:
            subprocess.run(docker + ['rm', '--force', '--volumes', container_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    os._exit(status if status >= 0 else 128 - status)
os.close(reader)
def stop(number, frame):
    raise SystemExit(128 + number)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    _, status = os.waitpid(guardian, 0)
    sys.exit(os.waitstatus_to_exitcode(status))
finally:
    os.close(writer)
    # Graceful cancellation waits for removal; SIGKILL is handled by pipe EOF.
    try:
        os.waitpid(guardian, 0)
    except ChildProcessError:
        pass
`;

/** The Docker launcher's words: commands run after them in a fresh `mainworks-trial-` container, stopped at `deadline` (epoch ms) when one is given, started once `load` admits it (GY-3189), under the trial AppArmor profile on an AppArmor host (GY-3339). */
export const trialContainerLaunch = (spec: { image: string; mounts: [string, string, boolean][]; network: string; deadline?: number; load?: TrialLoad }) =>
  ['/usr/bin/python3', '-I', '-S', '-c', trialLauncher, JSON.stringify({ ...spec, allowedCpus: allowedCpus(), apparmor: appArmorEnabled() ? trialAppArmorProfile : null })];

/** The first writable directory is the disposable allocation that owns boundary scratch; `deadline` (epoch ms) is when the trial's container stops. */
export function trialContainerWords(writable: readonly (string | null)[], dependencies: readonly string[] = [], image = trialImage(), network = 'bridge', deadline?: number, load?: TrialLoad, overlays: readonly [string, string][] = []): string[] {
  // The managed allocation is durable. Give this boundary its own empty, sticky
  // /var/tmp, reclaimed with that allocation; never mount the host's /var/tmp.
  const allocation = writable.find((path): path is string => !!path)!;
  const scratch = mkdtempSync(join(allocation, 'var-tmp-'));
  chmodSync(scratch, 0o1777);
  const mounts: [string, string, boolean][] = [];
  const add = (path: string, readonly: boolean, target = path) => {
    // Linked installs and harness dependencies can name the same target. Docker
    // rejects duplicate destinations; keep the writable allocation added first.
    if (existsSync(path) && !mounts.some(mount => mount[1] === target)) mounts.push([realpathSync(path), target, readonly]);
  };
  add(scratch, false, '/var/tmp');
  for (const directory of writable) if (directory) add(directory, false);
  for (const [source, target] of overlays) add(source, false, target);
  for (const directory of dependencies) {
    add(directory, true);
    if (existsSync(directory)) {
      // Mount every intermediate symlink hop (e.g. checkout/node_modules -> /deps/node_modules -> /home/node/deps/node_modules)
      // so a nested bwrap root does not leave a chained dependency symlink dangling.
      let hop = directory;
      const seen = new Set<string>([hop]);
      while (lstatSync(hop, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const next = resolve(dirname(hop), readlinkSync(hop));
        if (seen.has(next)) break;
        seen.add(next);
        add(directory, true, next);
        hop = next;
      }
      const real = realpathSync(directory);
      if (real !== directory) add(directory, true, real);
    }
  }
  // Only trusted source and dependencies, never the install's home or credentials.
  add(join(sourceRoot, 'src'), true, join(trialHarness, 'src'));
  // src/install/cli-release.ts imports bin/cli-release.mjs, which the npm launcher shares.
  add(join(sourceRoot, 'bin'), true, join(trialHarness, 'bin'));
  add(harnessModules, true, join(trialHarness, 'node_modules'));
  add(join(sourceRoot, 'package.json'), true, join(trialHarness, 'package.json'));
  if (existsSync('/etc/graphyard-trial')) {
    // Nested trial tests have no Docker socket. Reconstruct a private root from
    // the container's toolchain and explicit allocations. No host-root bind or
    // filesystem Landlock domain is inherited, so further sandbox mounts work.
    // A checkout bind already exposes its dependency symlink. Bubblewrap cannot
    // bind onto that link; mount only its real tree. Aliases outside bound
    // directories (including the harness) still need their explicit mounts.
    const nestedMounts = mounts.filter(([source, target, readonly], index) => !readonly || source === target ||
      !mounts.slice(0, index).some(([parentSource, parentTarget]) =>
        target.startsWith(parentTarget + '/') &&
        lstatSync(join(parentSource, target.slice(parentTarget.length)), { throwIfNoEntry: false })?.isSymbolicLink() &&
        realpathSync(join(parentSource, target.slice(parentTarget.length))) === source));
    return ['bwrap', '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
      '--tmpfs', '/', '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
      '--ro-bind', '/opt/graphyard-browsers', '/opt/graphyard-browsers',
      ...(existsSync('/opt/graphyard-hard-math-oracle') ? ['--ro-bind', '/opt/graphyard-hard-math-oracle', '/opt/graphyard-hard-math-oracle'] : []),
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run',
      ...nestedMounts.flatMap(([source, target, readonly]) => [readonly ? '--ro-bind' : '--bind', source, target]),
      '--remount-ro', '/', '--'];
  }
  return trialContainerLaunch({ image, mounts, network, deadline, load });
}

/** One trial's container words for any network: every container of the trial stops at `deadline` and counts under `load` (GY-3189), a compose-network group's too, unless it starts unqueued (GY-3787). `image` is the image the trial runs in — the repository's own (GY-3275) — else the standard one. */
export const trialContainerBoundary = (writable: readonly (string | null)[], dependencies: readonly string[], deadline: number, load: TrialLoad, image?: string, overlays: readonly [string, string][] = []) =>
  (network?: string, queued = true) => trialContainerWords(writable, dependencies, image, network, deadline, queued ? load : undefined, overlays);

/** Dependencies referenced by a linked checkout and its shared install: the checkout's Git directory when it resolves — a root that names none contributes nothing. */
export function trialContainerDependencies(root: string): string[] {
  const checkout = checkoutGitProblem(root) === null ? checkoutGitDirectory(root) : null;
  return [...new Set([checkout, join(root, 'node_modules'), harnessModules].filter((path): path is string => !!path && existsSync(path)))];
}

/** GY-3914: per-run nonce framing for harness verdicts reported on the harness's own output stream. */
const trialVerdictPrefix = 'mainworks-verdict:';
export const trialVerdictMissingNonce = 'trial verdict missing valid run nonce';
export const generateTrialVerdictNonce = () => randomBytes(16).toString('hex');
export function parseTrialVerdict<T>(output: string, nonce: string): { ok: true; value: T; stripped: string } | { ok: false; reason: string; stripped: string } {
  const marker = `${trialVerdictPrefix}${nonce} `;
  let matched: string | null = null;
  const kept: string[] = [];
  for (const line of output.split('\n')) {
    if (line.startsWith(marker)) { matched = line.slice(marker.length); continue; }
    if (line.startsWith(trialVerdictPrefix)) continue;
    kept.push(line);
  }
  const stripped = kept.join('\n');
  if (matched === null) return { ok: false, reason: trialVerdictMissingNonce, stripped };
  try { return { ok: true, value: JSON.parse(matched) as T, stripped }; }
  catch { return { ok: false, reason: trialVerdictMissingNonce, stripped }; }
}

/** Only trusted orchestration receives Docker access; candidate commands receive a private root. */
export async function containerTrialE2e(input: {
  worktree: string; mergeSha: string; proofs: readonly string[]; env: Record<string, string>;
  scratch: string; budgetMs: number; wrapper: readonly string[]; run: ChildRun; log: (line: string) => void;
  networkWrapper: (network: string) => readonly string[];
  origins?: Record<string, string>;
  /** GY-3343: the trial run's directory, where a serve command's whole output is kept. */
  runDirectory?: string;
}): Promise<TrialE2eCase[]> {
  const holds = async (path: string) => {
    try { execFileSync('git', ['-C', input.worktree, 'cat-file', '-e', input.mergeSha + ':' + path], { stdio: 'ignore' }); return true; }
    catch { return false; }
  };
  return runTrialE2eCases({ ...input, holds, runGroup: async (target, proofs, group, given) => {
    const deadline = Date.now() + group.budgetMs;
    const left = () => Math.max(1, deadline - Date.now());
    let stack: ReturnType<typeof composeStack> | undefined;
    let origin: string | undefined = given;
    let wrapper = input.wrapper;
    try {
      if (!origin && 'kind' in target && target.kind === 'compose') {
        const environment = dockerEnvironment(input.env, { DOCKER_HOST: 'unix:///var/run/docker.sock' });
        // Unpredictable project identities prevent collisions between parallel trials of a head.
        const project = composeProjectName('trial-e2e-' + target.id, randomUUID());
        stack = composeStack({ checkout: input.worktree, file: target.file, service: target.service, port: target.port,
          project, environment, variables: {}, bounds: composeBounds(), isolatedTrial: true,
          scratch: await mkdtemp(join(input.scratch, 'compose-')) });
        await stack.start(AbortSignal.timeout(left()), left());
        wrapper = input.networkWrapper('container:' + await composeServiceContainer(project, target.service, { env: environment, timeoutMs: left() }));
        origin = 'http://127.0.0.1:' + target.port;
      }
      const directory = await mkdtemp(join(input.scratch, 'e2e-'));
      const script = join(directory, 'run.mjs');
      const nonce = generateTrialVerdictNonce();
      const data = { worktree: input.worktree, mergeSha: input.mergeSha, env: input.env, scratch: directory, budgetMs: left() };
      // GY-3914: the nonce travels on stdin only (never in candidate env or files) and the harness reports its verdict on stdout; any result file the candidate writes is ignored.
      await writeFile(script, `
import { readFileSync } from 'node:fs';
import { runTrialE2eGroup } from '${trialHarness}/src/merge-writer/e2e-trial.ts';
const nonce = readFileSync(0, 'utf8').trim();
const cases = await runTrialE2eGroup(${JSON.stringify(target)}, ${JSON.stringify(proofs)},
  { ...${JSON.stringify(data)}, proofs: [], holds: async () => true, log: console.log }, ${JSON.stringify(origin)});
process.stdout.write('\\n' + ${JSON.stringify(trialVerdictPrefix)} + nonce + ' ' + JSON.stringify(cases) + '\\n');
`);
      // GY-3180: the group answers for every case the head fails, so a runner that ended with no answer never judged the head; one out of budget stays the merge's.
      let output: string;
      try {
        output = String(await input.run('node', ['--import', `${trialHarness}/node_modules/tsx/dist/loader.mjs`, script], {
          cwd: input.worktree, env: input.env, timeoutMs: left(), wrapper, input: `${nonce}\n`,
        }));
      } catch (error) {
        if ((error as { timedOut?: boolean }).timedOut) throw error;
        return proofs.map(proof => ({ proof, case: proof.slice(4), executed: 0, failed: 1, hostFailure: true,
          failingStep: `the E2E runner could not start: ${error instanceof Error ? error.message : String(error)}` }));
      } finally {
        const log = serveOutputName(target.id, input.mergeSha);
        if (input.runDirectory) await copyFile(join(directory, log), join(input.runDirectory, log)).catch(() => {});
      }
      const parsed = parseTrialVerdict<TrialE2eCase[]>(output, nonce);
      input.log(parsed.stripped);
      if (!parsed.ok || !Array.isArray(parsed.value)) {
        return proofs.map(proof => ({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: trialVerdictMissingNonce }));
      }
      return parsed.value;
    } catch (error) {
      // GY-3316: a network Docker refused for spent address pools is the trial host's fault, not a failed case.
      if (error instanceof Error && error.message.includes(addressPoolsSpent)) throw error;
      return proofs.map(proof => ({ proof, case: proof.slice(4), executed: 0, failed: 1,
        failingStep: error instanceof Error ? error.message : String(error) }));
    } finally { await stack?.close(); }
  } });
}
