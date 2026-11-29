// Concern: GY-3412 — graphyard-host-shim, the only command this machine's SSH key may run on a host
// (authorized_keys restrict,command=…, written by `mainworks host prepare`). It runs as the host's
// unprivileged gy-compute user with rootless Docker and answers fixed verbs with validated arguments:
//   probe                          the shim's own digest and verbs (GY-3517), then cores, load, CPU steal, sensors and running trial containers
//   receive-pack REPO SHA          a git pack on stdin into the per-repo mirror ~/.graphyard/mirrors/REPO.git
//   receive-image IMAGE            `docker save` output on stdin, loaded once per warm image; GY-3952: an older one of its family goes
//                                  only when this install alone loaded it and no run named it for an hour
//   receive-image RUN FILE IMAGE ID [check]  GY-3825: check or load a Compose service image named by RUN's committed FILE
//   prepare-run REPO SHA IMAGE     a checkout of SHA cloned from the mirror under ~/.graphyard/runs,
//                                  or `need-pack LAST` / `need-image` when the host lacks either
//   run-shard RUN INDEX            JSON {files, argv, cpus, deadline} on stdin, nothing else; the trial launcher runs argv
//                                  in IMAGE with --network=none, CPU, memory and process limits, only RUN mounted
//   run-e2e RUN INDEX              GY-4140: as run-shard, for a shard of e2e cases, on Docker's bridge network (outbound allowed) as a local trial's e2e cases run
//   fetch-records RUN INDEX        the shard's per-file records
//   run-check RUN                  JSON {file, services, argv, cpus, deadline} on stdin (GY-3645): the commit's own Compose file
//                                  started as one project, argv run by the trial launcher on its first service's network
//                                  with the services' variables, the project and its volumes removed whatever argv answered
//   clean RUN                      remove a run directory
//   update-shim DIGEST             GY-3780: an SSH signature then this release's shim on stdin, kept as gy-compute's own copy, which the
//                                  installed shim runs from then on, only when its SHA-256 is DIGEST and (GY-3879) a coordinator key in the
//                                  root-owned /etc/ssh/graphyard_helper_signers signed it
//   share / unshare                GY-3834: one ssh-ed25519 public key line on stdin, bound to this same helper (restrict: no shell,
//                                  pty or forwarding) with its own state directory under ~/.graphyard/installs, or that key's shared line removed
// GY-3879: a shared key (the helper started with --home) is refused update-shim, share and unshare, and never re-tags an image another install loaded.
//   run-session RUN                GY-3405: one agent session in IMAGE with RUN's checkout mounted at the session's own
//                                  working directory; the first stdin line is JSON {argv, env, cwd, homes}, nothing else,
//                                  each home an in-memory tmpfs; the rest of stdin (the login) goes straight into the container;
//                                  no Docker log, a memory limit, a deadline, and a guardian that removes the container
// Anything else is refused. As in a local trial, containers may start nested sandboxes (seccomp and system
// paths unconfined, the mainworks-trial AppArmor profile where Docker uses AppArmor; GY-3549), and never
// get the Docker socket, so a shard, which has no network either, reaches no private address, the tailnet or the host.
// A check's Compose project may reach no host path outside its run directory, nor any host namespace, device or capability.
import { createHash } from 'node:crypto';
import { trialLauncher } from './merge-writer/trial-container.js';
import { trialAppArmorProfile } from './merge-writer/trial-apparmor.js';
import { cpuSensorNames, defaultDiskFloorGb, k10tempTctlHotCelsius, minimumTrialContainers, trialFaultLine, trialHotCelsius, trialPressureBoundSeconds, trialStartOrder } from './merge-writer/trial-load.js';

/** GY-4008: the CPU's sysfs directory; the fixture points it elsewhere. */
export const cpuSysfs = '${GRAPHYARD_CPU_SYSFS:-/sys/devices/system/cpu}';
const turboProbeLine = `_c=${cpuSysfs}; if [ -r "$_c/intel_pstate/no_turbo" ]; then echo "turbo-off $(cat "$_c/intel_pstate/no_turbo")"; elif [ -r "$_c/cpufreq/boost" ]; then [ "$(cat "$_c/cpufreq/boost")" = 0 ] && echo "turbo-off 1" || echo "turbo-off 0"; fi`;
/** Read-only: Docker's answer, cores, load, the /proc/stat cpu line, CPU sensors (with GY-3948 5-sample median over ~2s) and the trial containers running now. */
export const hostProbeScript = [
  // GY-3697: without Docker, one line says whether its user unit is enabled and active.
  'docker info --format "{{.ID}}" >/dev/null 2>&1 || { echo "docker-unit $(systemctl --user is-enabled docker.service 2>/dev/null) $(systemctl --user is-active docker.service 2>/dev/null)"; echo graphyard-no-docker; exit 0; }',
  'echo "cores $(nproc)"',
  'echo "load $(cut -d " " -f 1 /proc/loadavg)"',
  'head -n 1 /proc/stat',
  `_s=; _sn=; _sl=; _i=0; while [ $_i -lt 5 ]; do _m=; for d in /sys/class/hwmon/hwmon*; do n=$(cat "$d/name" 2>/dev/null); for t in "$d"/temp*_input; do [ -r "$t" ] || continue; v=$(cat "$t" 2>/dev/null); [ $_i -eq 0 ] && echo "temp $n $v"; case "$n" in ${cpuSensorNames.join('|')}) case "$v" in ''|*[!0-9]*) ;; *) v=$((v / 1000)); if [ -z "$_m" ] || [ "$v" -gt "$_m" ]; then _m=$v; l=$(cat "\${t%_input}_label" 2>/dev/null); _lim=${trialHotCelsius}; [ "$n" = k10temp ] && [ "$l" = Tctl ] && _lim=${k10tempTctlHotCelsius}; for _k in _crit _max; do _cv=$(cat "\${t%_input}$_k" 2>/dev/null); case "$_cv" in ''|*[!0-9]*) ;; *) if [ "$_cv" -gt 0 ]; then _c=$((_cv / 1000 - 3)); [ "$_c" -lt "$_lim" ] && _lim=$_c; break; fi ;; esac; done; _sl=$_lim; _sn="\${l:+$n $l}"; _sn="\${_sn:-$n}"; fi ;; esac ;; esac; done; done; [ -n "$_m" ] || break; _s="$_s$_m\\n"; _i=$((_i + 1)); [ $_i -lt 5 ] && sleep "\${GRAPHYARD_PROBE_SAMPLE_SECONDS:-0.5}"; done; if [ -n "$_s" ]; then echo "temp-median $(printf "$_s" | sort -n | sed -n "$(((_i + 1) / 2))p")"; echo "temp-limit $_sl $_sn"; fi`,
  'echo "runs $(docker ps -q --filter name=^mainworks-trial- | wc -l)"',
  // GY-4111: whether this user may make the user and mount namespaces the confined runtime sandbox (bwrap) needs.
  'unshare -Urm true >/dev/null 2>&1 && echo "sandbox 1"',
  // GY-4008: whether turbo (intel_pstate) or boost (cpufreq) is off now; no line on a CPU with neither.
  turboProbeLine,
].join('\n');

/** The warm image a host runs shards in: the trial image's digest, the lockfile's hash (`none` without one), and the commit it was built from (optional for older tags). */
const warmImagePattern = /^graphyard-warm:[0-9a-f]{12}-(?:[0-9a-f]{12}|none)(?:-[0-9a-f]{12})?$/;

/** GY-3405: no agent session runs longer on a host; Mainworks ends every session well before. */
const sessionHours = 8;
/**
 * GY-3517: the verbs this shim speaks, each with a revision. Bump a verb's revision when a release
 * changes what it does in a way a trial relies on, and add a new verb here; any other change to the
 * shim (its launcher, limits, wording) leaves this list alone, so hosts on the older shim keep taking shards.
 */
export const hostShimVerbs = ['probe:1', 'probe:2', 'receive-pack:1', 'receive-image:3', 'receive-image:4', 'prepare-run:2', 'run-shard:3', 'run-shard:4', 'run-e2e:1', 'fetch-records:1', 'clean:1', 'run-session:1', 'update-shim:2', 'share:1', 'share:2', 'shares:1'];
/** GY-4010: `shares:1` marks a helper carrying this release's shipped shares, so the loop sends it to every host. */
/** GY-3645: `run-check` is no trial verb: a host takes a whole check once its probe names a Compose plugin, which only a shim with the verb prints. */
/** The verbs a merge trial uses: a host whose shim lacks any of them (and every older form the coordinator still speaks) takes no shards until prepare runs again there. */
export const trialVerbs = hostShimVerbs.filter(verb => !/^(?:run-session|update-shim|shares?|run-e2e):/.test(verb));
/**
 * GY-3804: older verb revisions the coordinator still speaks beside the current one in `hostShimVerbs`.
 * A host speaking any listed revision for a trial verb stays ready; one lacking every supported revision
 * waits for prepare. When a verb's revision is bumped in `hostShimVerbs`, add its previous revision here
 * and keep a coordinator branch for it until every host has moved on.
 */
const olderTrialVerbs: Readonly<Record<string, readonly string[]>> = {
  'probe:2': ['probe:1'],
  'receive-image:3': ['receive-image:2', 'receive-image:1'],
  'receive-image:4': ['receive-image:3', 'receive-image:2', 'receive-image:1'],
  'prepare-run:2': ['prepare-run:1'],
  'run-shard:3': ['run-shard:2'],
  'run-shard:4': ['run-shard:3', 'run-shard:2'],
};
/** Shims released before the probe listed its verbs, by digest: the verbs each speaks (GY-3549's shim). */
export const legacyShimVerbs: Record<string, readonly string[]> = {
  '90b5bdaa66f84f53f7dbc87ef089f17051c1e230900a4248ffb76ecb8d2315d6': ['probe:1', 'receive-pack:1', 'receive-image:1', 'prepare-run:1', 'run-shard:2', 'fetch-records:1', 'clean:1'],
};
/** The verbs a probed shim speaks: its probe's verbs line, else what its digest is known to speak. */
export const probeShimVerbs = (probe: { shim: string | null; verbs: string[] | null }): readonly string[] =>
  probe.verbs ?? (probe.shim === hostShimDigest ? hostShimVerbs : probe.shim ? legacyShimVerbs[probe.shim] : undefined) ?? [];
/** GY-3804: whether a host's probed verbs accept the commit-keyed v2 warm image tag (absent verbs default to v2). */
export const supportsWarmImageV2 = (verbs?: readonly string[] | null) =>
  !verbs || ((verbs.includes('receive-image:2') || verbs.includes('receive-image:3')) && verbs.includes('prepare-run:2'));
/** GY-3825: whether a host's probed verbs accept check service images over receive-image:3 (absent verbs default to current). */
export const supportsCheckImages = (verbs?: readonly string[] | null) =>
  !verbs || verbs.includes('receive-image:3');
/** GY-3928: whether a host's probed verbs accept the GY-3914 per-run nonce on run-shard and return its nonce-authenticated verdict (absent verbs default to current). */
export const supportsRunShardNonce = (verbs?: readonly string[] | null) =>
  !verbs || verbs.includes('run-shard:3');
/** GY-4150: whether a probed helper counts trial slots in gy-compute's shared pool rather than per install. */
export const hasSharedTrialSlots = (probe: { shim: string | null; verbs: string[] | null }) =>
  probeShimVerbs(probe).includes('run-shard:4');
/** GY-4140: whether a host's probed verbs run e2e cases on the bridge network (absent verbs default to current); a host without it runs none, and readiness never depends on it. */
export const supportsNetworkedE2e = (verbs?: readonly string[] | null) =>
  !verbs || verbs.includes('run-e2e:1');
/** GY-4255: whether a host's probed verbs report per-CPU heat limits and accept per-host hotCelsius overrides (absent verbs default to current). */
export const supportsHeatLimit = (verbs?: readonly string[] | null) =>
  !verbs || verbs.includes('probe:2');
/** GY-3952: the verbs this release speaks that a probed helper lacks; a coordinator updates a helper only for one of these, never for its digest alone. */
export const missingHelperVerbs = (probe: { shim: string | null; verbs: string[] | null }) => {
  const speaks = probeShimVerbs(probe);
  return hostShimVerbs.filter(verb => !speaks.includes(verb));
};
/** The trial verbs a shim lacks, by what its probe printed: its verbs line, else what its digest is known to speak. */
export const missingTrialVerbs = (probe: { shim: string | null; verbs: string[] | null }, required: readonly string[] = trialVerbs) => {
  const speaks = probeShimVerbs(probe);
  return required.filter(verb => !speaks.includes(verb) && !(olderTrialVerbs[verb] ?? []).some(older => speaks.includes(older)));
};

/** GY-4010: the shares files this release ships (deploy/shares/*.json, which the owner copies to a host), by machine hostname;
 * built in, so the bundled server and image, which carry no deploy/ folder, load without reading them. */
export const shippedShares: Record<string, object> = {
  omarchypc: { host: 'omarchypc-compute', hostname: 'omarchypc', totals: { shards: 30, containers: 16, sessions: 4 }, owner: { shards: 16, containers: 8, sessions: 2 }, default: { shards: 14, containers: 8, sessions: 2 }, installs: {} },
  'vish-msi': { host: 'vish-msi-compute', hostname: 'vish-msi', totals: { shards: 22, containers: 12, sessions: 4 }, owner: { shards: 12, containers: 6, sessions: 2 }, default: { shards: 10, containers: 6, sessions: 2 }, installs: {} },
};
const shimDigestSlot = '@GRAPHYARD_SHIM_DIGEST@';
const shimSignerSlot = '@GRAPHYARD_FALLBACK_SIGNER@';
const shimTemplate = `#!/bin/sh
# graphyard-host-shim: the only command Mainworks's SSH key may run here (mainworks host prepare).
refuse() { echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2; exit 1; }
[ $# -eq 0 ] || { [ $# -eq 2 ] && [ "$1" = --home ]; } || refuse
# GY-3780: run this user's own updated copy when there is one, one per installed helper and coordinator address: another install's update is not this one's.
if [ -z "$MAINWORKS_SHIM" ]; then
  export MAINWORKS_SHIM="\${2:-$HOME}/.graphyard/shims/\${0##*/}-\${SSH_CLIENT%% *}" MAINWORKS_SIGNERS=/etc/ssh/graphyard_helper_signers
  [ ! -f "$MAINWORKS_SHIM" ] || exec sh "$MAINWORKS_SHIM" "$@"
fi
# GY-3896: a copy migrated without sudo stores the coordinator's signer beside itself when it first runs; later signed updates verify against it.
signer=${shimSignerSlot}
[ -n "$MAINWORKS_SIGNERS" ] || [ -z "$signer" ] || [ -s "$MAINWORKS_SHIM.signers" ] || printf 'mainworks-helper namespaces="mainworks-helper" %s\\n' "$signer" > "$MAINWORKS_SHIM.signers"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
run_verbs() {
  exec python3 -I -c "$(cat <<'GRAPHYARD_VERBS'
import fcntl, glob, hashlib, json, os, re, shutil, signal, subprocess, sys, tempfile, time
LAUNCHER = ${JSON.stringify(trialLauncher)}
asked = os.environ.get('SSH_ORIGINAL_COMMAND', '')
def refuse():
    sys.stderr.write('graphyard-host-shim refuses: ' + asked + '\\n')
    sys.exit(1)
shared = len(sys.argv) == 3
base_home = os.path.expanduser('~')
home = sys.argv[2] if shared else base_home
# GY-4010: each install key's share of this machine: ~/.graphyard/shares.json, else the shipped file for this machine
# (deploy/shares, when gy-compute runs it). The host's own key is 'owner' (falling back to 'default'); a shared key is
# its state folder's name (its key's hash) under 'installs', else 'default'. Without either file, nothing changes.
SHARES_FILE = os.path.join(base_home, '.graphyard', 'shares.json')
SHARES_STATE = os.path.join(base_home, '.graphyard', 'shares-state')
SHIPPED_SHARES = json.loads(${JSON.stringify(JSON.stringify(shippedShares))})
def load_shares():
    import pwd, socket
    try:
        data = json.load(open(SHARES_FILE)) if os.path.isfile(SHARES_FILE) else SHIPPED_SHARES.get(socket.gethostname().split('.')[0]) if pwd.getpwuid(os.getuid()).pw_name == 'gy-compute' else None
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get('totals'), dict):
        return None
    totals = {kind: int(data['totals'].get(kind, 0)) for kind in ('shards', 'containers', 'sessions')}
    named = data.get('installs') or {}
    me = os.path.basename(os.path.normpath(home)) if shared else 'owner'
    def share_of(inst, kind):
        entry = named.get(inst) if inst in named else (data.get('owner') if inst == 'owner' and isinstance(data.get('owner'), dict) else data.get('default'))
        return max(0, int((entry or {}).get(kind, 0)))
    return me, totals, share_of
def _read_locked_json(path):
    try:
        fd = os.open(path, os.O_RDWR)
    except OSError:
        return None
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        try:
            raw = os.pread(fd, 4096, 0).decode('utf-8', 'replace')
            return json.loads(raw)
        except (OSError, ValueError):
            return None
        finally:
            os.close(fd)
    # Lock succeeded: owner is dead, reap it.
    try:
        os.unlink(path)
    except OSError:
        pass
    os.close(fd)
    return None
def scan_shares(kind):
    running, run_by, wait_by = [], {}, {}
    for prefix, is_run in (('run-' + kind + '-', True), ('wait-' + kind + '-', False)):
        for path in sorted(glob.glob(os.path.join(SHARES_STATE, prefix + '*'))):
            info = _read_locked_json(path)
            if not isinstance(info, dict) or not info.get('install'):
                continue
            inst = info['install']
            if is_run:
                info['path'] = path
                running.append(info)
                run_by[inst] = run_by.get(inst, 0) + 1
            else:
                wait_by[inst] = wait_by.get(inst, 0) + 1
    return running, run_by, wait_by
def _lock_file(path, payload):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    os.write(fd, json.dumps(payload).encode())
    return fd
def acquire_shares(needs):
    loaded = load_shares()
    if loaded is None:
        return None
    me, totals, share_of = loaded
    os.makedirs(SHARES_STATE, exist_ok=True)
    pid = os.getpid()
    waits = []
    init_lock = os.open(os.path.join(SHARES_STATE, 'lock'), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(init_lock, fcntl.LOCK_EX)
        for idx, kind in enumerate(needs):
            wpath = os.path.join(SHARES_STATE, 'wait-' + kind + '-' + str(pid) + '-' + str(idx))
            waits.append((wpath, _lock_file(wpath, {'install': me, 'pid': pid})))
    finally:
        os.close(init_lock)
    signaled = set()
    try:
        while True:
            lock_fd = os.open(os.path.join(SHARES_STATE, 'lock'), os.O_RDWR | os.O_CREAT, 0o600)
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                admit = {}
                can_admit = True
                for kind in needs:
                    if totals[kind] <= 0:
                        sys.exit('graphyard-host-shim refuses: no ' + kind + ' share on this host')
                    entries, run_by, wait_by = scan_shares(kind)
                    run_total = sum(run_by.values())
                    my_run = run_by.get(me, 0)
                    my_share = share_of(me, kind)
                    owner_waiting = any(other != me and wait_by.get(other, 0) > 0 and run_by.get(other, 0) < share_of(other, kind) for other in wait_by)
                    if run_total < totals[kind]:
                        if my_run < my_share:
                            admit[kind] = False
                        elif not owner_waiting:
                            admit[kind] = True
                        else:
                            can_admit = False
                    else:
                        can_admit = False
                        if my_run < my_share:
                            over = [e for e in entries if e.get('borrowed') and e['install'] != me and run_by.get(e['install'], 0) > share_of(e['install'], kind)]
                            if over and (kind, over[0]['path']) not in signaled:
                                signaled.add((kind, over[0]['path']))
                                try:
                                    os.kill(int(over[0]['pid']), signal.SIGTERM)
                                except OSError:
                                    pass
                if can_admit:
                    held = []
                    for idx, kind in enumerate(needs):
                        rpath = os.path.join(SHARES_STATE, 'run-' + kind + '-' + str(pid) + '-' + str(idx))
                        held.append((rpath, _lock_file(rpath, {'install': me, 'pid': pid, 'borrowed': admit[kind]})))
                    return {'held': held, 'borrowed': any(admit.values()), 'totals': totals}
            finally:
                os.close(lock_fd)
            time.sleep(0.05)
    finally:
        for wpath, wfd in waits:
            try:
                os.unlink(wpath)
            except OSError:
                pass
            os.close(wfd)
def release_shares(slot):
    if not slot:
        return
    for rpath, rfd in slot['held']:
        try:
            os.unlink(rpath)
        except OSError:
            pass
        try:
            os.close(rfd)
        except OSError:
            pass
    slot['held'] = []
if asked == 'probe':
    loaded = load_shares()
    if loaded is not None:
        me, totals, share_of = loaded
        os.makedirs(SHARES_STATE, exist_ok=True)
        lock_fd = os.open(os.path.join(SHARES_STATE, 'lock'), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            _, s_run, _ = scan_shares('shards')
            _, c_run, _ = scan_shares('containers')
            _, ss_run, _ = scan_shares('sessions')
        finally:
            os.close(lock_fd)
        s_used, c_used, ss_used = sum(s_run.values()), sum(c_run.values()), sum(ss_run.values())
        print('share install=%s shards=%d shards-total=%d shards-used=%d shards-others=%d containers=%d containers-total=%d containers-used=%d sessions=%d sessions-total=%d sessions-used=%d sessions-others=%d' % (
            me, share_of(me, 'shards'), totals['shards'], s_used, s_used - s_run.get(me, 0),
            share_of(me, 'containers'), totals['containers'], c_used,
            share_of(me, 'sessions'), totals['sessions'], ss_used, ss_used - ss_run.get(me, 0)))
    sys.exit(0)
words = asked.split(' ')
verb, args = words[0], words[1:]
NAME = r'[A-Za-z0-9][A-Za-z0-9._-]{0,99}'
SHA = r'[0-9a-f]{40}(?:[0-9a-f]{24})?'
RUN = r'trial-[A-Za-z0-9_]{6,40}'
IMAGE = ${JSON.stringify(warmImagePattern.source.slice(1, -1))}
BASE_IMAGE = r'(?:[a-z0-9.-]+(?::\\d+)?/)?(?:[a-z0-9._-]+/)*(?:mainworks-trial|mainworks-trial-repo):[A-Za-z0-9._-]{1,128}'
CHECK_FILE = r'[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}'
CHECK_IMAGE = r'[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}'
IMAGE_ID = r'sha256:[0-9a-f]{64}'
INDEX = r'[1-9][0-9]{0,3}'
SHAPES = {'receive-pack': [NAME, SHA], 'receive-image': [IMAGE], 'prepare-run': [NAME, SHA, r'(?:' + IMAGE + r'|' + BASE_IMAGE + r')'],
          'run-shard': [RUN, INDEX], 'run-e2e': [RUN, INDEX], 'run-check': [RUN], 'fetch-records': [RUN, INDEX], 'clean': [RUN], 'run-session': [RUN], 'update-shim': [r'[0-9a-f]{64}'], 'share': [], 'unshare': [], 'share-key': []}
def matches_shape(shape, values):
    return len(values) == len(shape) and all(re.fullmatch(pattern, value) for pattern, value in zip(shape, values))
check_image_receive = verb == 'receive-image' and (matches_shape([RUN, CHECK_FILE, CHECK_IMAGE, IMAGE_ID], args) or matches_shape([RUN, CHECK_FILE, CHECK_IMAGE, IMAGE_ID, r'check'], args))
base_image_receive = verb == 'receive-image' and (matches_shape([BASE_IMAGE], args) or matches_shape([BASE_IMAGE, IMAGE_ID], args) or matches_shape([BASE_IMAGE, IMAGE_ID, r'check'], args))
if shared and verb in ('update-shim', 'share', 'unshare', 'share-key') or not check_image_receive and not base_image_receive and (verb not in SHAPES or not matches_shape(SHAPES[verb], args)):
    refuse()
mirrors, runs, check_images = os.path.join(home, '.graphyard', 'mirrors'), os.path.join(home, '.graphyard', 'runs'), os.path.join(home, '.graphyard', 'check-images')
def quiet(*command, **options):
    return subprocess.call(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options) == 0
def has_image(image):
    return quiet('docker', 'image', 'inspect', image)
# GY-3952: when a run of this install last named each warm image; no upload on this host removes one any install named within the hour.
named = os.path.join(home, '.graphyard', 'warm-named')
def name_image(image):
    os.makedirs(named, exist_ok=True)
    open(os.path.join(named, image.replace(':', '_').replace('/', '_')), 'w').close()
def image_id(image):
    result = subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image], capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else ''
def record_check_image(img_id, name):
    os.makedirs(check_images, exist_ok=True)
    marker = os.path.join(check_images, img_id.replace(':', '_') + '.json')
    names = []
    if os.path.isfile(marker):
        try:
            names = list(json.load(open(marker)).get('names') or [])
        except (OSError, ValueError):
            names = []
    if name not in names:
        names.append(name)
    with open(marker, 'w') as fh:
        json.dump({'id': img_id, 'names': names}, fh)
    os.utime(marker, None)
def load_compose_config(run_dir, project_name, file_path):
    if not isinstance(file_path, str) or not file_path or file_path.startswith('/') or '..' in file_path.split('/') or '\\0' in file_path:
        refuse()
    repo = os.path.realpath(os.path.join(run_dir, 'repo'))
    compose = os.path.realpath(os.path.join(repo, file_path))
    committed = subprocess.run(['git', '-C', repo, 'cat-file', 'blob', 'HEAD:' + file_path], capture_output=True)
    if not compose.startswith(repo + os.sep) or committed.returncode != 0 or not os.path.isfile(compose) or open(compose, 'rb').read() != committed.stdout:
        refuse()
    base = ['docker', 'compose', '-p', project_name, '--project-directory', os.path.dirname(compose), '--env-file', os.devnull, '-f', compose]
    # Compose reads include, extends and label files from anywhere before any configuration can be checked; an escape could spell those words.
    if re.search(r'\\b(?:include|extends|label_file)\\b|\\\\[xuU]', open(compose, errors='replace').read()):
        sys.exit('graphyard-host-shim refuses: ' + file_path + ' includes or extends other files, or writes a character by an escape')
    try:
        config = json.loads(subprocess.run(base + ['config', '--format', 'json'], capture_output=True, text=True).stdout)
    except ValueError:
        sys.exit('graphyard-host-shim: docker compose cannot read ' + file_path)
    # The host lends this run directory and nothing else: no host path outside it, no host namespace, device or
    # capability, and no volume, network, secret or config shared or driven from outside (compose-preview.ts holds a local check alike).
    within = lambda path: isinstance(path, str) and (os.path.realpath(os.path.join(os.path.dirname(compose), path)) + os.sep).startswith(os.path.realpath(run_dir) + os.sep)
    problems = []
    for name, entry in (config.get('services') or {}).items():
        for volume in entry.get('volumes') or []:
            if volume.get('type') == 'bind' and not within(volume.get('source')):
                problems.append('binds ' + str(volume.get('source')) + ', outside the run directory')
            elif volume.get('type') not in ('bind', 'volume', 'tmpfs'):
                problems.append('service ' + name + ' mounts a ' + str(volume.get('type')) + ' volume')
        for env in entry.get('env_file') or []:
            if not within(env.get('path') if isinstance(env, dict) else env):
                problems.append('service ' + name + ' reads an env file outside the run directory')
        for key in ('build', 'privileged', 'cap_add', 'devices', 'device_cgroup_rules', 'use_api_socket', 'volumes_from', 'external_links', 'security_opt', 'post_start', 'pre_stop', 'provider', 'runtime', 'storage_opt', 'credential_spec'):
            if entry.get(key):
                problems.append('service ' + name + ' sets ' + key)
        for key in ('network_mode', 'pid', 'ipc', 'userns_mode', 'uts', 'cgroup'):
            if re.match('host|container:|service:', str(entry.get(key) or '')):
                problems.append('service ' + name + ' shares the ' + key + ' ' + entry[key])
    for kind, default in (('volumes', 'local'), ('networks', 'bridge')):
        for name, entry in (config.get(kind) or {}).items():
            if entry and (entry.get('external') or entry.get('driver_opts') or entry.get('driver', default) != default):
                problems.append(kind[:-1] + ' ' + name + ' is external or set by driver options')
    for kind in ('secrets', 'configs'):
        for name, entry in (config.get(kind) or {}).items():
            if entry and (entry.get('external') or entry.get('environment') or ('file' in entry and not within(entry['file']))):
                problems.append(kind[:-1] + ' ' + name + ' reads from outside the run directory')
    if problems:
        sys.exit('graphyard-host-shim refuses: ' + file_path + ' ' + '; '.join(problems))
    return base, config
if verb in ('receive-pack', 'prepare-run'):
    mirror = os.path.join(mirrors, args[0] + '.git')
    if not os.path.isfile(os.path.join(mirror, 'HEAD')):
        os.makedirs(mirrors, exist_ok=True)
        with open(mirror + '.lock', 'a') as init_lock:
            fcntl.flock(init_lock, fcntl.LOCK_EX)
            if not os.path.isfile(os.path.join(mirror, 'HEAD')):
                subprocess.check_call(['git', 'init', '-q', '--bare', mirror])
    def has_commit(sha):
        return quiet('git', '--git-dir=' + mirror, 'cat-file', '-e', sha + '^{commit}')
if verb == 'receive-pack':
    subprocess.check_call(['git', '--git-dir=' + mirror, 'index-pack', '--stdin'], stdout=subprocess.DEVNULL)
    if not has_commit(args[1]):
        sys.exit('graphyard-host-shim: the pack does not hold ' + args[1])
    with open(mirror + '.lock', 'a') as ref_lock:
        fcntl.flock(ref_lock, fcntl.LOCK_EX)
        subprocess.check_call(['git', '--git-dir=' + mirror, 'update-ref', 'refs/graphyard/last', args[1]])
    quiet('git', '--git-dir=' + mirror, 'gc', '--auto', '-q')
elif verb == 'receive-image' and check_image_receive:
    run_dir = os.path.join(runs, args[0])
    if not os.path.isdir(run_dir):
        refuse()
    _, config = load_compose_config(run_dir, 'mainworks-check-' + args[0][6:].lower(), args[1])
    declared_images = {entry.get('image') for entry in (config.get('services') or {}).values() if isinstance(entry, dict) and isinstance(entry.get('image'), str)}
    if args[2] not in declared_images:
        refuse()
    expected_id = args[3]
    if shared and image_id(args[2]) not in ('', expected_id):
        refuse()
    if len(args) == 5:
        if has_image(expected_id):
            if image_id(args[2]) != expected_id:
                subprocess.check_call(['docker', 'tag', expected_id, args[2]], stdout=subprocess.DEVNULL)
            record_check_image(expected_id, args[2])
            print('have')
        else:
            print('need-image')
        sys.exit(0)
    subprocess.check_call(['docker', 'load', '-q'], stdout=subprocess.DEVNULL)
    if not has_image(expected_id):
        sys.exit('graphyard-host-shim: the image stream does not hold ' + args[2])
    if image_id(args[2]) != expected_id:
        subprocess.check_call(['docker', 'tag', expected_id, args[2]], stdout=subprocess.DEVNULL)
    record_check_image(expected_id, args[2])
elif verb == 'receive-image' and base_image_receive:
    before = image_id(args[0])
    expected_id = args[1] if len(args) >= 2 else None
    if shared and expected_id and before not in ('', expected_id):
        refuse()
    if len(args) == 3:
        if has_image(expected_id):
            if before != expected_id:
                subprocess.check_call(['docker', 'tag', expected_id, args[0]], stdout=subprocess.DEVNULL)
            name_image(args[0])
            print('have')
        else:
            print('need-image')
        sys.exit(0)
    subprocess.check_call(['docker', 'load', '-q'], stdout=subprocess.DEVNULL)
    if expected_id:
        if not has_image(expected_id):
            sys.exit('graphyard-host-shim: the image stream does not hold ' + args[0])
        if image_id(args[0]) != expected_id:
            subprocess.check_call(['docker', 'tag', expected_id, args[0]], stdout=subprocess.DEVNULL)
    else:
        if not has_image(args[0]):
            sys.exit('graphyard-host-shim: the image stream does not hold ' + args[0])
        if shared and before and image_id(args[0]) != before:
            quiet('docker', 'tag', before, args[0])
            refuse()
    name_image(args[0])
elif verb == 'receive-image':
    before = image_id(args[0])
    subprocess.check_call(['docker', 'load', '-q'], stdout=subprocess.DEVNULL)
    if not has_image(args[0]):
        sys.exit('graphyard-host-shim: the image stream does not hold ' + args[0])
    if shared and before and image_id(args[0]) != before:
        quiet('docker', 'tag', before, args[0])
        refuse()
    owned = os.path.join(home, '.graphyard', 'images')
    os.makedirs(owned, exist_ok=True)
    open(os.path.join(owned, args[0].replace(':', '_')), 'w').close()
    name_image(args[0])
    # GY-3952, GY-4160: an older warm image of this trial image and lockfile goes only when this install alone loaded it, no active run names it, and no run named it for an hour.
    family = args[0].rsplit('-', 1)[0] + '-'
    states = {os.path.realpath(state) for state in [os.path.join(home, '.graphyard'), os.path.join(os.path.expanduser('~'), '.graphyard')] + glob.glob(os.path.join(os.path.expanduser('~'), '.graphyard', 'installs', '*', '.graphyard'))}
    others = [os.path.join(state, 'images') for state in states if state != os.path.realpath(os.path.join(home, '.graphyard'))]
    active_run_images = set()
    for state in states:
        rdir = os.path.join(state, 'runs')
        if os.path.isdir(rdir):
            for entry in os.listdir(rdir):
                img_file = os.path.join(rdir, entry, 'image')
                if os.path.isfile(img_file):
                    try:
                        active_run_images.add(open(img_file).read().strip())
                    except OSError:
                        pass
    for image in subprocess.run(['docker', 'images', 'graphyard-warm', '--format', '{{.Repository}}:{{.Tag}}'], capture_output=True, text=True).stdout.split():
        marker = image.replace(':', '_')
        if image == args[0] or image in active_run_images or not image.startswith(family) or not os.path.exists(os.path.join(owned, marker)) or any(os.path.exists(os.path.join(store, marker)) for store in others):
            continue
        if time.time() - max(os.path.getmtime(path) for path in [os.path.join(owned, marker)] + [os.path.join(state, 'warm-named', marker) for state in states] if os.path.exists(path)) < 3600:
            continue
        if quiet('docker', 'image', 'rm', image):
            os.remove(os.path.join(owned, marker))
elif verb == 'prepare-run':
    if not has_commit(args[1]):
        last = subprocess.run(['git', '--git-dir=' + mirror, 'rev-parse', '-q', '--verify', 'refs/graphyard/last'], capture_output=True, text=True).stdout.strip()
        print('need-pack ' + (last or '-'))
        sys.exit(0)
    if not has_image(args[2]):
        print('need-image')
        sys.exit(0)
    name_image(args[2])
    os.makedirs(runs, exist_ok=True)
    # Run directories a killed trial left behind over a day ago go first.
    for name in os.listdir(runs):
        if not re.fullmatch(RUN, name):
            continue
        path = os.path.join(runs, name)
        try:
            age = time.time() - os.path.getmtime(path)
        except FileNotFoundError:
            continue
        if age > 86400:
            shutil.rmtree(path, ignore_errors=True)
    run = tempfile.mkdtemp(prefix='trial-', dir=runs)
    checkout = os.path.join(run, 'repo')
    # Keep history, but copy objects: per-run permissions must never change the mirror.
    subprocess.check_call(['git', 'clone', '-q', '--local', '--no-hardlinks', '--no-checkout', mirror, checkout])
    subprocess.check_call(['git', '-C', checkout, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', args[1]])
    parts = args[2].split(':', 1)[1].split('-')
    if args[2].startswith('graphyard-warm:') and len(parts) > 1 and parts[1] != 'none' and not os.path.lexists(os.path.join(checkout, 'node_modules')):
        os.symlink('/home/node/deps/node_modules', os.path.join(checkout, 'node_modules'))
    with open(os.path.join(run, 'image'), 'w') as file:
        file.write(args[2])
    # Container GID 0 maps to the host user's group under rootless Docker. Only this
    # run is writable by that group; UID 1000 can start Postgres without being root.
    for directory, dirs, files in os.walk(run):
        os.chmod(directory, os.stat(directory).st_mode | 0o2070)
        for name in files:
            path = os.path.join(directory, name)
            if not os.path.islink(path):
                os.chmod(path, os.stat(path).st_mode | 0o060)
    print('run ' + os.path.basename(run))
elif verb == 'update-shim':
    signature, signed, content = sys.stdin.buffer.read(1 << 20).partition(b'-----END SSH SIGNATURE-----\\n')
    if not signed:
        signature, content = b'', signature
    own = os.environ['MAINWORKS_SHIM']
    if hashlib.sha256(content).hexdigest() != args[0]:
        sys.exit('graphyard-host-shim refuses the update: its content does not match ' + args[0])
    if not signed:
        sys.exit('graphyard-host-shim refuses the update: no key this host was prepared with signed it')
    extra_signers = os.path.join(base_home, '.graphyard', 'helper-signers')
    signer_sources = []
    for candidate in (os.environ.get('MAINWORKS_SIGNERS'), '/etc/ssh/graphyard_helper_signers', extra_signers, own + '.signers'):
        if candidate and candidate not in signer_sources and os.path.isfile(candidate):
            signer_sources.append(candidate)
    if not signer_sources:
        sys.exit('this helper has no trusted signer: run mainworks host add USER@HOST once')
    signer_lines = []
    for path in signer_sources:
        try:
            for line in open(path).read().splitlines():
                s = line.strip()
                if s and s not in signer_lines:
                    signer_lines.append(s)
        except OSError:
            pass
    if not signer_lines:
        sys.exit('this helper has no trusted signer: run mainworks host add USER@HOST once')
    with tempfile.NamedTemporaryFile('w') as combined, tempfile.NamedTemporaryFile() as sig_file:
        combined.write('\\n'.join(signer_lines) + '\\n')
        combined.flush()
        sig_file.write(signature + signed)
        sig_file.flush()
        verified = subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', combined.name, '-I', 'mainworks-helper', '-n', 'mainworks-helper', '-s', sig_file.name],
                                  input=content, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if verified.returncode != 0 or b'Good "mainworks-helper" signature' not in verified.stdout:
        sys.exit('graphyard-host-shim refuses the update: no key this host was prepared with signed it')
    # GY-4243: a verified signed helper carrying a new signer adds it to gy-compute's helper-signers with no sudo.
    embedded = re.search(rb'^signer="((?:ssh|ecdsa|sk)-[A-Za-z0-9@._-]+ [A-Za-z0-9+/=]+)"$', content, re.M)
    if embedded:
        new_line = 'mainworks-helper namespaces="mainworks-helper" ' + embedded.group(1).decode('ascii')
        if new_line not in signer_lines:
            os.makedirs(os.path.dirname(extra_signers), exist_ok=True)
            existing_extra = open(extra_signers).read().splitlines() if os.path.isfile(extra_signers) else []
            if new_line not in existing_extra:
                with tempfile.NamedTemporaryFile('w', dir=os.path.dirname(extra_signers), delete=False) as sf:
                    sf.write('\\n'.join([l for l in existing_extra if l.strip()] + [new_line]) + '\\n')
                os.chmod(sf.name, 0o600)
                os.replace(sf.name, extra_signers)
    os.makedirs(os.path.dirname(own), exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=os.path.dirname(own), delete=False) as file:
        file.write(content)
    os.replace(file.name, own)
elif verb == 'share-key':
    signature, signed, content = sys.stdin.buffer.read(8192).partition(b'-----END SSH SIGNATURE-----\\n')
    if not signed:
        sys.exit('graphyard-host-shim refuses the key: no key this host was prepared with signed it')
    own = os.environ['MAINWORKS_SHIM']
    signers = os.environ.get('MAINWORKS_SIGNERS') or own + '.signers'
    if not os.path.isfile(signers) and os.path.isfile('/etc/ssh/graphyard_helper_signers'):
        signers = '/etc/ssh/graphyard_helper_signers'
    if not os.path.isfile(signers):
        sys.exit('this helper has no trusted signer: run mainworks host add USER@HOST once')
    with tempfile.NamedTemporaryFile() as sig_file:
        sig_file.write(signature + signed)
        sig_file.flush()
        verified = subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', signers, '-I', 'mainworks-helper', '-n', 'mainworks-helper', '-s', sig_file.name],
                                  input=content, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if verified.returncode != 0 or b'Good "mainworks-helper" signature' not in verified.stdout:
        sys.exit('graphyard-host-shim refuses the key: no key this host was prepared with signed it')
    try:
        key_text = content.decode('utf8')
    except UnicodeDecodeError:
        sys.exit('graphyard-host-shim refuses: not one ssh-ed25519 public key line')
    found = re.fullmatch(r'(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})( [A-Za-z0-9@._+-]{1,100})?\\n?', key_text)
    if not found:
        sys.exit('graphyard-host-shim refuses: not one ssh-ed25519 public key line')
    key, ssh = found.group(1), os.path.join(os.path.expanduser('~'), '.ssh')
    keys = os.path.join(ssh, 'authorized_keys')
    lines = open(keys).read().splitlines() if os.path.exists(keys) else []
    holds = lambda line: (' ' + key + ' ') in (line + ' ')
    if not any(holds(line) and ' --home ' not in line for line in lines):
        lines = [line for line in lines if line and not (holds(line) and ' --home ' in line)]
        helper = re.match(r'graphyard-host-shim(?:-[0-9a-f]{64})?', os.path.basename(own)).group(0)
        state = os.path.join(os.path.expanduser('~'), '.graphyard', 'installs', hashlib.sha256(key.encode()).hexdigest()[:12])
        os.makedirs(state, exist_ok=True)
        lines.append('restrict,command="' + helper + ' --home ' + state + '" ' + key + (found.group(2) or ''))
        os.makedirs(ssh, mode=0o700, exist_ok=True)
        with tempfile.NamedTemporaryFile('w', dir=ssh, delete=False) as file:
            file.write(''.join(line + '\\n' for line in lines))
        os.chmod(file.name, 0o600)
        os.replace(file.name, keys)
elif verb in ('share', 'unshare'):
    found = re.fullmatch(r'(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})( [A-Za-z0-9@._+-]{1,100})?\\n?', sys.stdin.read(4096))
    if not found:
        sys.exit('graphyard-host-shim refuses: not one ssh-ed25519 public key line')
    key, ssh = found.group(1), os.path.join(os.path.expanduser('~'), '.ssh')
    keys = os.path.join(ssh, 'authorized_keys')
    lines = open(keys).read().splitlines() if os.path.exists(keys) else []
    holds = lambda line: (' ' + key + ' ') in (line + ' ')
    if verb == 'share' and any(holds(line) and ' --home ' not in line for line in lines):
        sys.exit("graphyard-host-shim refuses: that key is this host's own")
    # Only a shared line goes: the host's own lines stay whatever key is named.
    lines = [line for line in lines if line and not (holds(line) and ' --home ' in line)]
    if verb == 'share':
        helper = re.match(r'graphyard-host-shim(?:-[0-9a-f]{64})?', os.path.basename(os.environ['MAINWORKS_SHIM'])).group(0)
        state = os.path.join(os.path.expanduser('~'), '.graphyard', 'installs', hashlib.sha256(key.encode()).hexdigest()[:12])
        os.makedirs(state, exist_ok=True)
        lines.append('restrict,command="' + helper + ' --home ' + state + '" ' + key + (found.group(2) or ''))
    os.makedirs(ssh, mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile('w', dir=ssh, delete=False) as file:
        file.write(''.join(line + '\\n' for line in lines))
    os.chmod(file.name, 0o600)
    os.replace(file.name, keys)
elif verb == 'run-session':
    # Only the first line is the shim's: read unbuffered, so the login after it reaches the container's stdin and never a file here.
    line = b''
    while not line.endswith(b'\\n'):
        byte = os.read(0, 1)
        if not byte:
            break
        line += byte
    try:
        session = json.loads(line)
    except ValueError:
        refuse()
    if not isinstance(session, dict) or set(session) != {'argv', 'env', 'cwd', 'homes'}:
        refuse()
    argv, env, cwd, homes = session['argv'], session['env'], session['cwd'], session['homes']
    path = lambda value: isinstance(value, str) and re.fullmatch(r'/[A-Za-z0-9._/@+-]{1,400}', value) and '..' not in value.split('/')
    if not (isinstance(argv, list) and 0 < len(argv) <= 5000 and all(isinstance(word, str) and '\\0' not in word for word in argv)) or not path(cwd) \\
            or not (isinstance(homes, list) and len(homes) <= 20 and all(path(home) for home in homes)) \\
            or not (isinstance(env, dict) and len(env) <= 200 and all(re.fullmatch(r'[A-Z_][A-Z0-9_]{0,99}', key) and isinstance(value, str) and not set('\\0\\n') & set(value) for key, value in env.items())):
        refuse()
    run = os.path.join(runs, args[0])
    if not os.path.isdir(run):
        sys.exit('graphyard-host-shim: no run ' + args[0])
    held_share = acquire_shares(('sessions',))
    name = 'mainworks-session-' + args[0][len('trial-'):]
    # The network is the default one: the session reaches its model provider and the control plane. Only the checkout is mounted; the root is
    # read-only, as a trial's is, and every home and /tmp is memory.
    # No log driver: the login handed back on stderr never reaches the host's disk. Half the host's memory at most.
    memory = next((int(line.split()[1]) for line in open('/proc/meminfo') if line.startswith('MemTotal:')), 4 << 20) // 1024 // 2
    create = ['docker', 'create', '-i', '--init', '--name', name, '--user', '1000:0', '--workdir', cwd, '--log-driver', 'none', '--memory', '%dm' % max(1024, memory),
              '--pids-limit', '4096',
              '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--security-opt', 'seccomp=unconfined', '--tmpfs', '/tmp:mode=1777']
    if 'apparmor' in subprocess.run(['docker', 'info', '--format', '{{json .SecurityOptions}}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout:
        create += ['--security-opt', 'apparmor=${trialAppArmorProfile}']
    for home in homes:
        create += ['--tmpfs', home + ':uid=1000,gid=0,mode=0700']
    create += ['--mount', 'type=bind,src=' + os.path.join(run, 'repo') + ',dst=' + cwd]
    for key, value in sorted(env.items()):
        create += ['--env', key + '=' + value]
    run_image = open(os.path.join(run, 'image')).read().strip()
    if not has_image(run_image):
        sys.exit('${trialFaultLine}missing image ' + run_image)
    # The session stops at its deadline on its own, even when no shim or guardian is left to remove it.
    create += ['--entrypoint', '/usr/bin/timeout', run_image, '--kill-after=10', '${sessionHours}h'] + argv
    # A container of this name already live (a retried session) is left alone: no guardian is started for a container this call did not create.
    if not quiet(*create):
        release_shares(held_share)
        sys.exit('graphyard-host-shim: the session container could not be created')
    # A guardian outside this process tree removes the container once the shim is gone, however it ended (a dropped SSH session, a kill).
    reader, writer = os.pipe()
    if os.fork() == 0:
        os.close(writer)
        os.setsid()
        if os.fork() == 0:
            os.chdir('/')
            devnull = os.open(os.devnull, os.O_RDWR)
            for fd in (0, 1, 2):
                os.dup2(devnull, fd)
            os.read(reader, 1)
            quiet('docker', 'rm', '-f', name)
        os._exit(0)
    os.close(reader)
    os.wait()
    proc = [None]
    yielded = [False]
    def on_term(number, frame):
        yielded[0] = True
        if proc[0] is not None and proc[0].poll() is None:
            proc[0].terminate()
    signal.signal(signal.SIGTERM, on_term)
    try:
        proc[0] = subprocess.Popen(['docker', 'start', '-a', '-i', name])
        code = proc[0].wait()
    finally:
        quiet('docker', 'rm', '-f', name)
        release_shares(held_share)
    if yielded[0] and held_share and held_share['borrowed']:
        sys.stderr.write('graphyard-host-shim: yielded borrowed share\\n')
        sys.stderr.flush()
        sys.exit(143)
    sys.exit(code)
else:
    run = os.path.join(runs, args[0])
    project = 'mainworks-check-' + args[0][6:].lower()
    # A request names its files or Compose file, command, CPUs and deadline only: one asking for anything else (a mount, an image, a network) is refused.
    if verb in ('run-shard', 'run-e2e', 'run-check'):
        try:
            request = json.load(sys.stdin)
        except ValueError:
            refuse()
        if verb in ('run-shard', 'run-e2e'):
            if not isinstance(request, dict) or not ({'files', 'argv', 'cpus', 'deadline'} <= set(request) <= {'files', 'argv', 'cpus', 'deadline', 'nonce', 'hotCelsius'}):
                refuse()
        elif not isinstance(request, dict) or not ({'file', 'services', 'argv', 'cpus', 'deadline'} <= set(request) <= {'file', 'services', 'argv', 'cpus', 'deadline', 'hotCelsius'}):
            refuse()
        argv, cpus, deadline = request['argv'], request['cpus'], request['deadline']
        strings = lambda values, forbidden: isinstance(values, list) and 0 < len(values) <= 5000 and all(isinstance(value, str) and not set(forbidden) & set(value) for value in values)
        nonce = request.get('nonce') if verb in ('run-shard', 'run-e2e') else None
        hot_celsius = request.get('hotCelsius')
        if not strings(argv, '\\0') or type(cpus) is not int or type(deadline) is not int or (nonce is not None and not (isinstance(nonce, str) and re.fullmatch(r'[0-9a-f]{16,128}', nonce))) or (hot_celsius is not None and not (type(hot_celsius) is int and 40 <= hot_celsius <= 120)):
            refuse()
    if not os.path.isdir(run):
        sys.exit('graphyard-host-shim: no run ' + args[0])
    if verb in ('run-shard', 'run-e2e', 'run-check'):
        name_image(open(os.path.join(run, 'image')).read().strip())
    def launch(network, command, variables={}, held_share=None, hot_override=None, **options):
        run_image = open(os.path.join(run, 'image')).read().strip()
        if not has_image(run_image):
            sys.exit('${trialFaultLine}missing image ' + run_image)
        # The CPUs this process may use, as the probe's nproc counts them: a shim kept off some of the host's CPUs (GY-4006) clamps a shard to the rest.
        cores = len(os.sched_getaffinity(0))
        cap = held_share['totals']['containers'] if held_share else max(2, max(${minimumTrialContainers}, cores // 2))
        slots_dir = os.path.join(base_home, '.gy', 'trial-slots')
        memory = next((int(line.split()[1]) for line in open('/proc/meminfo') if line.startswith('MemTotal:')), 4 << 20) // 1024 // cap
        load_spec = {'slots': slots_dir, 'cap': cap, 'order': ${trialStartOrder.merge}, 'hotCelsius': ${trialHotCelsius},
                     'floorBytes': float(os.environ.get('GRAPHYARD_HOST_FLOOR_GB', ${defaultDiskFloorGb})) * 1e9, 'hwmon': '/sys/class/hwmon', 'pressureBoundSeconds': ${trialPressureBoundSeconds}}
        if hot_override is not None:
            load_spec['hotCelsiusOverride'] = hot_override
        spec = {'image': run_image, 'mounts': [[run, run, False]], 'network': network,
                'deadline': min(deadline, int(time.time() * 1000) + 3 * 3600 * 1000), 'docker': os.environ['DOCKER_HOST'], 'user': '1000:0',
                'limits': {'cpus': max(1, min(cpus, cores)), 'memory': '%dm' % max(512, memory), 'pids': 4096},
                'apparmor': '${trialAppArmorProfile}' if 'apparmor' in subprocess.run(['docker', 'info', '--format', '{{json .SecurityOptions}}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout else None,
                'load': load_spec}
        # Keep new files removable by the host's mapped group too, point Node at the warm image's compile cache,
        # and overlay its built CLI/server entries when src/ matches its commit (or rebuild them when the head changed src/).
        # Shards of one trial on this host share run/repo from separate PID namespaces: each takes a lock on a shared
        # file before reading dist/, and only the first links or rebuilds it, so nothing writes there once any shard runs.
        prelude = (
            'umask 0002; '
            'warm="\${GRAPHYARD_WARM_DIR:-/warm}"; '
            'if [ ! -e node_modules ] && [ -d /deps/node_modules ]; then ln -sfn /deps/node_modules node_modules; fi; '
            'if [ -d "$warm/compile-cache" ] && [ -z "\${NODE_COMPILE_CACHE:-}" ]; then export NODE_COMPILE_CACHE="$warm/compile-cache"; fi; '
            'if [ -f "$warm/commit" ] && [ -f "$warm/dist/cli.mjs" ]; then '
            '  mkdir -p dist; exec 9>dist/.warm-lock; flock 9; '
            '  if [ ! -f dist/.warm-done ]; then '
            '    if git diff --quiet "$(cat "$warm/commit")" HEAD -- src bin/built-entry.mjs package.json 2>/dev/null; then '
            '      for f in "$warm"/dist/*.mjs; do [ -f "$f" ] || continue; ln -sf "$f" "dist/$(basename "$f")"; done; '
            '    elif [ -f bin/built-entry.mjs ]; then '
            '      node bin/built-entry.mjs; '
            '    fi; '
            '    : > dist/.warm-done; '
            '  fi; '
            '  exec 9>&-; '
            'fi; '
            'exec "$@"'
        )
        command = ['/bin/sh', '-c', prelude, 'sh'] + command
        os.chdir(os.path.join(run, 'repo'))
        sys.stdout.flush()
        proc = subprocess.Popen([sys.executable, '-I', '-S', '-c', LAUNCHER, json.dumps(spec)] + command, **options,
                                env={'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': '/tmp', 'CI': '1', **variables,
                                     'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'safe.directory', 'GIT_CONFIG_VALUE_0': os.getcwd()})
        yielded = [False]
        prev = signal.getsignal(signal.SIGTERM)
        def on_term(number, frame):
            yielded[0] = True
            if proc.poll() is None:
                proc.terminate()
        if held_share and held_share['borrowed']:
            signal.signal(signal.SIGTERM, on_term)
        try:
            code = proc.wait()
        finally:
            signal.signal(signal.SIGTERM, prev)
        if yielded[0] and held_share and held_share['borrowed']:
            release_shares(held_share)
            sys.stderr.write('graphyard-host-shim: yielded borrowed share\\n')
            sys.stderr.flush()
            sys.exit(75)
        return code
    if verb == 'clean':
        # A check the connection dropped under may have left its project up.
        if os.path.exists(os.path.join(run, 'compose-project')):
            quiet('docker', 'compose', '-p', project, 'down', '--volumes', '--remove-orphans', '--rmi', 'local', '--timeout', '5')
        shutil.rmtree(run, ignore_errors=True)
        # GY-3825: remove received check images unused by any run for 7 days.
        if os.path.isdir(check_images):
            cutoff = time.time() - 7 * 86400
            for entry in os.listdir(check_images):
                marker = os.path.join(check_images, entry)
                try:
                    if os.path.getmtime(marker) >= cutoff:
                        continue
                    record = json.load(open(marker))
                except (OSError, ValueError):
                    continue
                removed = True
                rec_id = record.get('id')
                tags = record.get('names') or []
                if any(re.fullmatch(BASE_IMAGE, tag) or re.fullmatch(IMAGE, tag) for tag in tags):
                    continue
                for tag in tags:
                    if rec_id and image_id(tag) == rec_id and not quiet('docker', 'image', 'rm', tag):
                        removed = False
                if rec_id and has_image(rec_id) and not quiet('docker', 'image', 'rm', rec_id):
                    removed = False
                if removed:
                    try:
                        os.remove(marker)
                    except OSError:
                        pass
    elif verb == 'fetch-records':
        try:
            sys.stdout.write(open(os.path.join(run, 'tests-' + args[1] + '.jsonl')).read())
        except OSError:
            pass
    elif verb in ('run-shard', 'run-e2e'):
        files = request['files']
        if not strings(files, '\\0\\n'):
            refuse()
        listed, records = os.path.join(run, 'tests-' + args[1] + '.txt'), os.path.join(run, 'tests-' + args[1] + '.jsonl')
        with open(listed, 'w') as file:
            file.write('\\n'.join(files) + '\\n')
        held_share = acquire_shares(('shards', 'containers'))
        try:
            # GY-4140: e2e cases get the network a local trial gives them; test shards get none.
            code = launch('bridge' if verb == 'run-e2e' else 'none', [{'{list}': listed, '{records}': records}.get(word, word) for word in argv], held_share=held_share, hot_override=hot_celsius)
        finally:
            release_shares(held_share)
        # GY-3914: the shim reports the shard's verdict on its own output stream carrying the per-run nonce (never passed into the container).
        if nonce is not None:
            try:
                records_text = open(records).read()
            except OSError:
                records_text = ''
            sys.stdout.write('\\nmainworks-verdict:' + nonce + ' ' + json.dumps({'status': code, 'records': records_text}) + '\\n')
            sys.stdout.flush()
        sys.exit(code)
    else:
        file, services = request['file'], request['services']
        if not isinstance(file, str) or not file or file.startswith('/') or '..' in file.split('/') or '\\0' in file or not isinstance(services, list) or not 0 < len(services) <= 8 \
                or not all(isinstance(entry, dict) and set(entry) == {'service', 'port'} and isinstance(entry['service'], str) and re.fullmatch(NAME, entry['service']) and type(entry['port']) is int for entry in services):
            refuse()
        base, config = load_compose_config(run, project, file)
        names, steps = [entry['service'] for entry in services], []
        # Collect requested services plus transitive depends_on so missing-image errors name the right service.
        svc_map = config.get('services') or {}
        needed, queue = [], list(names)
        while queue:
            svc = queue.pop(0)
            if svc in needed or svc not in svc_map:
                continue
            needed.append(svc)
            deps = svc_map[svc].get('depends_on') or []
            queue.extend(deps.keys() if isinstance(deps, dict) else deps)
        for svc in needed:
            img = (svc_map.get(svc) or {}).get('image')
            if isinstance(img, str):
                cur_id = image_id(img)
                if cur_id and os.path.isfile(os.path.join(check_images, cur_id.replace(':', '_') + '.json')):
                    record_check_image(cur_id, img)
        held_share = None
        def stop(number, frame):
            if number == signal.SIGTERM and held_share and held_share['borrowed']:
                sys.stderr.write('graphyard-host-shim: yielded borrowed share\\n')
                sys.stderr.flush()
                raise SystemExit(75)
            raise SystemExit(128 + number)
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGHUP, stop)
        open(os.path.join(run, 'compose-project'), 'w').close()
        held_share = acquire_shares(('shards', 'containers'))
        try:
            at = time.time()
            up = subprocess.run(base + ['up', '-d', '--quiet-pull'] + names, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            container = subprocess.run(base + ['ps', '-q', names[0]], capture_output=True, text=True).stdout.split() if up.returncode == 0 else []
            if not container:
                if up.returncode != 0 and re.search(r'pull access denied|manifest unknown|not found|repository does not exist|unauthorized|no such image|failed to resolve', up.stdout, re.I):
                    missing = next(((svc, svc_map[svc]['image']) for svc in needed if isinstance((svc_map.get(svc) or {}).get('image'), str) and not has_image(svc_map[svc]['image'])), None)
                    if missing:
                        print('service %s: image %s is neither local nor pullable' % missing)
                        status = 1
                    else:
                        sys.exit('graphyard-host-shim: the services did not start: ' + up.stdout[-500:])
                else:
                    sys.exit('graphyard-host-shim: the services did not start: ' + up.stdout[-500:])
            else:
                steps.append('services %d' % ((time.time() - at) * 1000))
                variables = {}
                for entry in services:
                    name = 'GRAPHYARD_SERVICE_' + re.sub('[^A-Z0-9]', '_', entry['service'].upper())
                    variables[name + '_HOST'], variables[name + '_PORT'] = entry['service'], str(entry['port'])
                at = time.time()
                status = launch('container:' + container[0], argv, variables, held_share=held_share, hot_override=hot_celsius, stderr=subprocess.STDOUT)
                steps.append('command %d' % ((time.time() - at) * 1000))
        finally:
            at = time.time()
            if quiet(*base, 'down', '--volumes', '--remove-orphans', '--rmi', 'local', '--timeout', '5'):
                os.remove(os.path.join(run, 'compose-project'))
            release_shares(held_share)
            steps.append('teardown %d' % ((time.time() - at) * 1000))
        # The command's own exit travels as a line: this verb exits 0 whenever the command ran.
        print('\\n' + '\\n'.join('mainworks-check ' + step for step in steps) + '\\nmainworks-check exit %d' % status)
GRAPHYARD_VERBS
)" "$@"
}
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${shimDigestSlot}"
    echo "verbs ${hostShimVerbs.join(' ')}"
    [ -n "$MAINWORKS_SIGNERS" ] || echo "migrated 1"
    echo "user $(id -u) $(id -Gn)"
    echo "compose $(docker compose version --short 2>/dev/null)"
${hostProbeScript.split('\n').map(line => `    ${line}`).join('\n')}
    case "$(id -un)@$(uname -n | cut -d. -f1)" in gy-compute@${Object.keys(shippedShares).join('|gy-compute@')}) run_verbs "$@" ;; esac
    [ ! -f "$HOME/.graphyard/shares.json" ] || run_verbs "$@"
    ;;
  receive-pack\\ *|receive-image\\ *|prepare-run\\ *|run-shard\\ *|run-e2e\\ *|run-check\\ *|fetch-records\\ *|clean\\ *|run-session\\ *|update-shim\\ *|share|unshare|share-key)
    # The verbs that take arguments, validated and run in Python.
    run_verbs "$@" ;;
  *) refuse ;;
esac
`;
/** GY-3476: this release's shim, named by the digest its probe prints; GY-3517: a host on another digest stays ready while it speaks every trial verb. */
export const hostShimDigest = createHash('sha256').update(shimTemplate).digest('hex');
export const hostShimScript = shimTemplate.replace(shimDigestSlot, hostShimDigest).replace(shimSignerSlot, '""');
/** GY-3891, GY-3896: this release's shim carrying the coordinator's signing key, which a copy run without /etc/ssh/graphyard_helper_signers stores beside itself. */
export const hostShimScriptWithSigner = (signer: string) =>
  shimTemplate.replace(shimDigestSlot, hostShimDigest).replace(shimSignerSlot, JSON.stringify(signer));
