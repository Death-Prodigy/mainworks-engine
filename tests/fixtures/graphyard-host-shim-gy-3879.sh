#!/bin/sh
# graphyard-host-shim: the only command Mainworks's SSH key may run here (mainworks host prepare).
refuse() { echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2; exit 1; }
[ $# -eq 0 ] || { [ $# -eq 2 ] && [ "$1" = --home ]; } || refuse
# GY-3780: run this user's own updated copy when there is one, one per installed helper and coordinator address: another install's update is not this one's.
if [ -z "$MAINWORKS_SHIM" ]; then
  export MAINWORKS_SHIM="${2:-$HOME}/.graphyard/shims/${0##*/}-${SSH_CLIENT%% *}" MAINWORKS_SIGNERS=/etc/ssh/graphyard_helper_signers
  [ ! -f "$MAINWORKS_SHIM" ] || exec sh "$MAINWORKS_SHIM" "$@"
fi
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim 18ecc67db90c7d5649b04299f2885840f8e23acf0cc85998cf1ac688ea1437c3"
    echo "verbs probe:1 receive-pack:1 receive-image:3 prepare-run:2 run-shard:2 fetch-records:1 clean:1 run-session:1 update-shim:2 share:1"
    echo "user $(id -u) $(id -Gn)"
    echo "compose $(docker compose version --short 2>/dev/null)"
    docker info --format "{{.ID}}" >/dev/null 2>&1 || { echo "docker-unit $(systemctl --user is-enabled docker.service 2>/dev/null) $(systemctl --user is-active docker.service 2>/dev/null)"; echo graphyard-no-docker; exit 0; }
    echo "cores $(nproc)"
    echo "load $(cut -d " " -f 1 /proc/loadavg)"
    head -n 1 /proc/stat
    for d in /sys/class/hwmon/hwmon*; do n=$(cat "$d/name" 2>/dev/null); for t in "$d"/temp*_input; do [ -r "$t" ] && echo "temp $n $(cat "$t")"; done; done
    echo "runs $(docker ps -q --filter name=^mainworks-trial- | wc -l)"
    ;;
  receive-pack\ *|receive-image\ *|prepare-run\ *|run-shard\ *|run-check\ *|fetch-records\ *|clean\ *|run-session\ *|update-shim\ *|share|unshare)
    # The verbs that take arguments, validated and run in Python.
    exec python3 -I -c "$(cat <<'GRAPHYARD_VERBS'
import hashlib, json, os, re, shutil, signal, subprocess, sys, tempfile, time
LAUNCHER = "\nimport fcntl, glob, json, math, os, select, signal, subprocess, sys, time, uuid\nspec = json.loads(sys.argv[1])\ncontainer_name = 'mainworks-trial-' + uuid.uuid4().hex\nif os.getuid() == 0:\n    sys.exit('Mainworks trials require a nonroot launcher')\n\nload = spec.get('load')\ncpu_sensors = [\"coretemp\",\"k10temp\",\"zenpower\",\"cpu_thermal\"]\ndef read(path):\n    try:\n        with open(path) as file:\n            return file.read().strip()\n    except OSError:\n        return ''\ndef limit(path):\n    # GY-3416: the lower of the constant and the sensor's own critical (else max) minus 3.\n    for kind in ('_crit', '_max'):\n        value = read(path.replace('_input', kind))\n        if value.isdigit() and int(value) > 0:\n            return min(load['hotCelsius'], int(value) // 1000 - 3)\n    return load['hotCelsius']\ndef hottest():\n    # (reading, limit) of the first CPU sensor at or over its own limit, else None.\n    for path in glob.glob(load['hwmon'] + '/*/temp*_input'):\n        reading = read(path)\n        if reading.isdigit() and read(os.path.dirname(path) + '/name') in cpu_sensors and int(reading) // 1000 >= limit(path):\n            return int(reading) // 1000, limit(path)\n    return None\ndef free(path):\n    try:\n        return int(subprocess.check_output(['df', '--output=avail', '-B1', path], stderr=subprocess.DEVNULL).split()[-1])\n    except (OSError, ValueError, IndexError, subprocess.CalledProcessError):\n        return None\ndef gb(size):\n    return '%.1f GB' % (size / 1e9)\ndef cap():\n    # GY-3444: a hot CPU never holds the batch gate's start: it starts within half the cap instead.\n    return load['hotCap'] if load.get('hotCap') and hottest() else load['cap']\ndef pressure():\n    hot = hottest()\n    if hot and not load.get('hotCap'):\n        return 'a CPU sensor reads ' + str(hot[0]) + 'C, at or over its ' + str(hot[1]) + 'C limit', False\n    for source, target, readonly in spec['mounts']:\n        space = None if readonly else free(source)\n        if space is not None and space < load['floorBytes']:\n            return source + ' is under the disk floor: ' + gb(space) + ' free of the ' + gb(load['floorBytes']) + ' kept free', True\n    return None, False\ndef locked(name, flags):\n    fd = os.open(os.path.join(load['slots'], name), os.O_RDWR | os.O_CREAT, 0o600)\n    try:\n        fcntl.flock(fd, flags)\n        return fd\n    except BlockingIOError:\n        os.close(fd)\n        return None\ndef take_slot():\n    for earlier in range(load['order']):\n        probe = locked('waiting-' + str(earlier), fcntl.LOCK_EX | fcntl.LOCK_NB)\n        if probe is None:\n            return None\n        os.close(probe)\n    # A lower cap must count containers already holding higher-numbered slots. Serialize\n    # counting and claiming, so simultaneous starts cannot both spend the same free capacity.\n    admission = locked('admission', fcntl.LOCK_EX)\n    spare = None\n    try:\n        names = set(os.path.basename(path) for path in glob.glob(os.path.join(load['slots'], 'slot-*')))\n        allowed = cap()\n        names.update('slot-' + str(slot) for slot in range(allowed))\n        occupied = 0\n        for name in sorted(names):\n            fd = locked(name, fcntl.LOCK_EX | fcntl.LOCK_NB)\n            if fd is None:\n                occupied += 1\n            elif spare is None:\n                spare = fd\n            else:\n                os.close(fd)\n        if occupied < allowed:\n            return spare\n        if spare is not None:\n            os.close(spare)\n        return None\n    finally:\n        os.close(admission)\n\ndef admit():\n    # The kernel drops a flock with its last holder, so a killed launcher leaves no slot and no place in the queue.\n    os.makedirs(load['slots'], exist_ok=True)\n    # A start waiting on the disk floor says so here, for master status; a killed launcher's note names a dead pid.\n    note = os.path.join(load['slots'], 'floor-' + str(os.getpid()))\n    # GY-3444: any wait says so too, by start order, so the batch gate's bound leaves the wait out.\n    waiting = os.path.join(load['slots'], 'wait-' + str(load['order']) + '-' + str(os.getpid()))\n    queued = None\n    said = None\n    began = time.time()\n    hot_since = None\n    try:\n        while True:\n            why, floor = pressure()\n            # GY-3535: a heat wait says how long it held the start when it ends and every 30s, so a trial killed mid-wait can still tell heat from the head.\n            hot = why is not None and why.startswith('a CPU sensor')\n            if hot and hot_since is None:\n                hot_since = time.time()\n            elif hot_since is not None and (not hot or time.time() - hot_since >= 30):\n                print('mainworks trial container: waiting: a CPU sensor held this start ' + str(int(time.time() - hot_since)) + 's', file=sys.stderr, flush=True)\n                hot_since = time.time() if hot else None\n            slot = None if why else take_slot()\n            if floor and why != said:\n                with open(note, 'w') as file:\n                    file.write(why)\n            elif not floor and os.path.exists(note):\n                os.remove(note)\n            if slot is not None:\n                if queued is not None:\n                    os.close(queued)\n                if said:\n                    print('mainworks trial container: starting', file=sys.stderr, flush=True)\n                return slot\n            if why:\n                # A start held by host pressure keeps no place in the queue: later-ordered starts go on without it.\n                if queued is not None:\n                    os.close(queued)\n                    queued = None\n                bound = load['pressureBoundSeconds']\n            else:\n                why = 'the machine-wide cap of ' + str(cap()) + ' trial containers is reached'\n                if queued is None:\n                    queued = locked('waiting-' + str(load['order']), fcntl.LOCK_SH)\n                # A slot wait is capacity, never a fault: it has no bound, and only pressure that follows it is timed.\n                bound = None\n                began = time.time()\n            if why != said:\n                if said is None:\n                    with open(waiting, 'w') as file:\n                        file.write(load.get('owner', ''))\n                print('mainworks trial container: waiting: ' + why, file=sys.stderr, flush=True)\n                said = why\n            if bound is not None and time.time() - began >= bound:\n                print('mainworks trial container: Trial-host fault: the trial container waited ' + str(int(time.time() - began)) + 's to start and gave up: ' + why, file=sys.stderr, flush=True)\n                sys.exit(75)\n            time.sleep(load.get('pollSeconds', 1))\n    finally:\n        for path in (note, waiting):\n            if os.path.exists(path):\n                os.remove(path)\n\n# The slot's fd passes to the guardian, so the slot is held until the container is removed.\nslot = admit() if load else None\ndocker = ['docker', '--host', spec.get('docker', 'unix:///var/run/docker.sock')]\n# Tests start nested sandboxes, so seccomp and system paths are unconfined, here and on a remote shard (GY-3549),\n# which also runs under CPU, memory and process limits.\nlimits = spec.get('limits')\nargs = docker + ['create', '--name', container_name, '-i', '--init',\n        '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',\n        '--security-opt=seccomp=unconfined', '--security-opt=systempaths=unconfined',\n        *(['--cpus=' + str(limits['cpus']), '--memory=' + str(limits['memory']), '--pids-limit=' + str(limits['pids'])] if limits else []), '--network=' + spec['network'],\n        *(['--security-opt=apparmor=' + spec['apparmor']] if spec.get('apparmor') else []),\n        *(['--cpu-shares=' + str(load['cpuShares'])] if load and load.get('cpuShares') else []),\n        '--ulimit', 'core=0', '--user', spec.get('user') or str(os.getuid()) + ':' + str(os.getgid()),\n        '--tmpfs', '/tmp:rw,nosuid,nodev,exec,mode=1777',\n        '--tmpfs', '/run:rw,nosuid,nodev,mode=1777', '--workdir', os.getcwd()]\nfor source, target, readonly in spec['mounts']:\n    args += ['--mount', 'type=bind,src=' + source + ',dst=' + target + (',readonly' if readonly else '')]\nfor name, value in os.environ.items():\n    args += ['--env', name + '=' + value]\ncommand = sys.argv[2:]\n# The container stops at the trial deadline on its own, even when no launcher or guardian is left to remove it.\nif spec.get('deadline'):\n    command = ['/usr/bin/timeout', '--kill-after=10', str(max(1, math.ceil(spec['deadline'] / 1000 - time.time())))] + command\nargs += ['--entrypoint', '/usr/bin/env', spec['image']] + command\n# A separate session owns the container, including after SIGKILL of the launcher\n# or its process group. Only the launcher holds the pipe's write end; exec'd\n# Docker clients cannot keep it alive. Create before start closes the cleanup\n# race where a killed docker-run client still creates a container afterwards.\nreader, writer = os.pipe()\nguardian = os.fork()\nif guardian == 0:\n    os.close(writer)\n    os.setsid()\n    def owner_gone():\n        return bool(select.select([reader], [], [], 0)[0])\n    try:\n        created = subprocess.call(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)\n        if created != 0:\n            sys.exit(created)\n        status = 137\n        if not owner_gone():\n            client = subprocess.Popen(docker + ['start', '--attach', '--interactive', container_name])\n            while client.poll() is None:\n                if select.select([reader], [], [], 0.05)[0]:\n                    break\n            # Remove first: this also ends the attached client and its output pipes.\n            subprocess.run(docker + ['rm', '--force', '--volumes', container_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n            status = client.wait()\n    finally:\n        subprocess.run(docker + ['rm', '--force', '--volumes', container_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n    os._exit(status if status >= 0 else 128 - status)\nos.close(reader)\ndef stop(number, frame):\n    raise SystemExit(128 + number)\nsignal.signal(signal.SIGTERM, stop)\nsignal.signal(signal.SIGINT, stop)\ntry:\n    _, status = os.waitpid(guardian, 0)\n    sys.exit(os.waitstatus_to_exitcode(status))\nfinally:\n    os.close(writer)\n    # Graceful cancellation waits for removal; SIGKILL is handled by pipe EOF.\n    try:\n        os.waitpid(guardian, 0)\n    except ChildProcessError:\n        pass\n"
asked = os.environ.get('SSH_ORIGINAL_COMMAND', '')
def refuse():
    sys.stderr.write('graphyard-host-shim refuses: ' + asked + '\n')
    sys.exit(1)
shared = len(sys.argv) == 3
home = sys.argv[2] if shared else os.path.expanduser('~')
words = asked.split(' ')
verb, args = words[0], words[1:]
NAME = r'[A-Za-z0-9][A-Za-z0-9._-]{0,99}'
SHA = r'[0-9a-f]{40}(?:[0-9a-f]{24})?'
RUN = r'trial-[A-Za-z0-9_]{6,40}'
IMAGE = "graphyard-warm:[0-9a-f]{12}-(?:[0-9a-f]{12}|none)(?:-[0-9a-f]{12})?"
CHECK_FILE = r'[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}'
CHECK_IMAGE = r'[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}'
IMAGE_ID = r'sha256:[0-9a-f]{64}'
INDEX = r'[1-9][0-9]{0,3}'
SHAPES = {'receive-pack': [NAME, SHA], 'receive-image': [IMAGE], 'prepare-run': [NAME, SHA, IMAGE],
          'run-shard': [RUN, INDEX], 'run-check': [RUN], 'fetch-records': [RUN, INDEX], 'clean': [RUN], 'run-session': [RUN], 'update-shim': [r'[0-9a-f]{64}'], 'share': [], 'unshare': []}
def matches_shape(shape, values):
    return len(values) == len(shape) and all(re.fullmatch(pattern, value) for pattern, value in zip(shape, values))
check_image_receive = verb == 'receive-image' and (matches_shape([RUN, CHECK_FILE, CHECK_IMAGE, IMAGE_ID], args) or matches_shape([RUN, CHECK_FILE, CHECK_IMAGE, IMAGE_ID, r'check'], args))
if shared and verb in ('update-shim', 'share', 'unshare') or not check_image_receive and (verb not in SHAPES or not matches_shape(SHAPES[verb], args)):
    refuse()
mirrors, runs, check_images = os.path.join(home, '.graphyard', 'mirrors'), os.path.join(home, '.graphyard', 'runs'), os.path.join(home, '.graphyard', 'check-images')
def quiet(*command, **options):
    return subprocess.call(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options) == 0
def has_image(image):
    return quiet('docker', 'image', 'inspect', image)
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
    if not isinstance(file_path, str) or not file_path or file_path.startswith('/') or '..' in file_path.split('/') or '\0' in file_path:
        refuse()
    repo = os.path.realpath(os.path.join(run_dir, 'repo'))
    compose = os.path.realpath(os.path.join(repo, file_path))
    committed = subprocess.run(['git', '-C', repo, 'cat-file', 'blob', 'HEAD:' + file_path], capture_output=True)
    if not compose.startswith(repo + os.sep) or committed.returncode != 0 or not os.path.isfile(compose) or open(compose, 'rb').read() != committed.stdout:
        refuse()
    base = ['docker', 'compose', '-p', project_name, '--project-directory', os.path.dirname(compose), '--env-file', os.devnull, '-f', compose]
    # Compose reads include, extends and label files from anywhere before any configuration can be checked; an escape could spell those words.
    if re.search(r'\b(?:include|extends|label_file)\b|\\[xuU]', open(compose, errors='replace').read()):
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
    if not os.path.isdir(mirror):
        os.makedirs(mirrors, exist_ok=True)
        subprocess.check_call(['git', 'init', '-q', '--bare', mirror])
    def has_commit(sha):
        return quiet('git', '--git-dir=' + mirror, 'cat-file', '-e', sha + '^{commit}')
if verb == 'receive-pack':
    subprocess.check_call(['git', '--git-dir=' + mirror, 'index-pack', '--stdin'], stdout=subprocess.DEVNULL)
    if not has_commit(args[1]):
        sys.exit('graphyard-host-shim: the pack does not hold ' + args[1])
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
    # A shared key removes only warm images it loaded; the host's own key never removes one a shared install loaded.
    others = set() if shared else {name for root, _, names in os.walk(os.path.join(home, '.graphyard', 'installs')) if root.endswith(os.sep + 'images') for name in names}
    # The two newest warm images of this trial image and lockfile are kept (a trial on the older base may
    # still be starting); the others go unless a running shard still uses one. Docker lists newest first.
    family, kept = (args[0].rsplit('-', 1)[0] + '-' if args[0].split(':', 1)[1].count('-') == 2 else args[0]), [args[0]]
    for image in subprocess.run(['docker', 'images', 'graphyard-warm', '--format', '{{.Repository}}:{{.Tag}}'], capture_output=True, text=True).stdout.split():
        if image in kept:
            continue
        if len(kept) < 2 and image.startswith(family):
            kept.append(image)
        elif (os.path.exists(os.path.join(owned, image.replace(':', '_'))) if shared else image.replace(':', '_') not in others):
            quiet('docker', 'image', 'rm', image)
elif verb == 'prepare-run':
    if not has_commit(args[1]):
        last = subprocess.run(['git', '--git-dir=' + mirror, 'rev-parse', '-q', '--verify', 'refs/graphyard/last'], capture_output=True, text=True).stdout.strip()
        print('need-pack ' + (last or '-'))
        sys.exit(0)
    if not has_image(args[2]):
        print('need-image')
        sys.exit(0)
    os.makedirs(runs, exist_ok=True)
    # Run directories a killed trial left behind over a day ago go first.
    for name in os.listdir(runs):
        if re.fullmatch(RUN, name) and time.time() - os.path.getmtime(os.path.join(runs, name)) > 86400:
            shutil.rmtree(os.path.join(runs, name), ignore_errors=True)
    run = tempfile.mkdtemp(prefix='trial-', dir=runs)
    checkout = os.path.join(run, 'repo')
    # Keep history, but copy objects: per-run permissions must never change the mirror.
    subprocess.check_call(['git', 'clone', '-q', '--local', '--no-hardlinks', '--no-checkout', mirror, checkout])
    subprocess.check_call(['git', '-C', checkout, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', args[1]])
    parts = args[2].split(':', 1)[1].split('-')
    if parts[1] != 'none' and not os.path.lexists(os.path.join(checkout, 'node_modules')):
        os.symlink('/deps/node_modules', os.path.join(checkout, 'node_modules'))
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
    signature, signed, content = sys.stdin.buffer.read(1 << 20).partition(b'-----END SSH SIGNATURE-----\n')
    if not signed:
        signature, content = b'', signature
    own = os.environ['MAINWORKS_SHIM']
    if hashlib.sha256(content).hexdigest() != args[0]:
        sys.exit('graphyard-host-shim refuses the update: its content does not match ' + args[0])
    with tempfile.NamedTemporaryFile() as file:
        file.write(signature + b'-----END SSH SIGNATURE-----\n')
        file.flush()
        verified = subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', os.environ['MAINWORKS_SIGNERS'], '-I', 'mainworks-helper', '-n', 'mainworks-helper', '-s', file.name],
                                  input=content, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if verified.returncode != 0 or b'Good "mainworks-helper" signature' not in verified.stdout:
        sys.exit('graphyard-host-shim refuses the update: no key this host was prepared with signed it')
    os.makedirs(os.path.dirname(own), exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=os.path.dirname(own), delete=False) as file:
        file.write(content)
    os.replace(file.name, own)
elif verb in ('share', 'unshare'):
    found = re.fullmatch(r'(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})( [A-Za-z0-9@._+-]{1,100})?\n?', sys.stdin.read(4096))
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
        file.write(''.join(line + '\n' for line in lines))
    os.chmod(file.name, 0o600)
    os.replace(file.name, keys)
elif verb == 'run-session':
    # Only the first line is the shim's: read unbuffered, so the login after it reaches the container's stdin and never a file here.
    line = b''
    while not line.endswith(b'\n'):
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
    if not (isinstance(argv, list) and 0 < len(argv) <= 5000 and all(isinstance(word, str) and '\0' not in word for word in argv)) or not path(cwd) \
            or not (isinstance(homes, list) and len(homes) <= 20 and all(path(home) for home in homes)) \
            or not (isinstance(env, dict) and len(env) <= 200 and all(re.fullmatch(r'[A-Z_][A-Z0-9_]{0,99}', key) and isinstance(value, str) and not set('\0\n') & set(value) for key, value in env.items())):
        refuse()
    run = os.path.join(runs, args[0])
    if not os.path.isdir(run):
        sys.exit('graphyard-host-shim: no run ' + args[0])
    name = 'mainworks-session-' + args[0][len('trial-'):]
    # The network is the default one: the session reaches its model provider and the control plane. Only the checkout is mounted; the root is
    # read-only, as a trial's is, and every home and /tmp is memory.
    # No log driver: the login handed back on stderr never reaches the host's disk. Half the host's memory at most.
    memory = next((int(line.split()[1]) for line in open('/proc/meminfo') if line.startswith('MemTotal:')), 4 << 20) // 1024 // 2
    create = ['docker', 'create', '-i', '--init', '--name', name, '--user', '1000:0', '--workdir', cwd, '--log-driver', 'none', '--memory', '%dm' % max(1024, memory),
              '--pids-limit', '4096',
              '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--security-opt', 'seccomp=unconfined', '--tmpfs', '/tmp:mode=1777']
    if 'apparmor' in subprocess.run(['docker', 'info', '--format', '{{json .SecurityOptions}}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout:
        create += ['--security-opt', 'apparmor=graphyard-trial']
    for home in homes:
        create += ['--tmpfs', home + ':uid=1000,gid=0,mode=0700']
    create += ['--mount', 'type=bind,src=' + os.path.join(run, 'repo') + ',dst=' + cwd]
    for key, value in sorted(env.items()):
        create += ['--env', key + '=' + value]
    # The session stops at its deadline on its own, even when no shim or guardian is left to remove it.
    create += ['--entrypoint', '/usr/bin/timeout', open(os.path.join(run, 'image')).read().strip(), '--kill-after=10', '8h'] + argv
    # A container of this name already live (a retried session) is left alone: no guardian is started for a container this call did not create.
    if not quiet(*create):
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
    try:
        code = subprocess.call(['docker', 'start', '-a', '-i', name])
    finally:
        quiet('docker', 'rm', '-f', name)
    sys.exit(code)
else:
    run = os.path.join(runs, args[0])
    project = 'mainworks-check-' + args[0][6:].lower()
    # A request names its files or Compose file, command, CPUs and deadline only: one asking for anything else (a mount, an image, a network) is refused.
    if verb in ('run-shard', 'run-check'):
        try:
            request = json.load(sys.stdin)
        except ValueError:
            refuse()
        if not isinstance(request, dict) or set(request) != ({'files', 'argv', 'cpus', 'deadline'} if verb == 'run-shard' else {'file', 'services', 'argv', 'cpus', 'deadline'}):
            refuse()
        argv, cpus, deadline = request['argv'], request['cpus'], request['deadline']
        strings = lambda values, forbidden: isinstance(values, list) and 0 < len(values) <= 5000 and all(isinstance(value, str) and not set(forbidden) & set(value) for value in values)
        if not strings(argv, '\0') or type(cpus) is not int or type(deadline) is not int:
            refuse()
    if not os.path.isdir(run):
        sys.exit('graphyard-host-shim: no run ' + args[0])
    def launch(network, command, variables={}, **options):
        cores = os.cpu_count() or 1
        cap = max(2, max(6, cores // 2))
        memory = next((int(line.split()[1]) for line in open('/proc/meminfo') if line.startswith('MemTotal:')), 4 << 20) // 1024 // cap
        spec = {'image': open(os.path.join(run, 'image')).read().strip(), 'mounts': [[run, run, False]], 'network': network,
                'deadline': min(deadline, int(time.time() * 1000) + 3 * 3600 * 1000), 'docker': os.environ['DOCKER_HOST'], 'user': '1000:0',
                'limits': {'cpus': max(1, min(cpus, cores)), 'memory': '%dm' % max(512, memory), 'pids': 4096},
                'apparmor': 'graphyard-trial' if 'apparmor' in subprocess.run(['docker', 'info', '--format', '{{json .SecurityOptions}}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout else None,
                'load': {'slots': os.path.join(home, '.gy', 'trial-slots'), 'cap': cap, 'order': 1, 'hotCelsius': 85,
                         'floorBytes': float(os.environ.get('GRAPHYARD_HOST_FLOOR_GB', 30)) * 1e9, 'hwmon': '/sys/class/hwmon', 'pressureBoundSeconds': 600}}
        # Keep new files removable by the host's mapped group too, point Node at the warm image's compile cache,
        # and overlay its built CLI/server entries when src/ matches its commit (or rebuild them when the head changed src/).
        # Shards of one trial on this host share run/repo from separate PID namespaces: each takes a lock on a shared
        # file before reading dist/, and only the first links or rebuilds it, so nothing writes there once any shard runs.
        prelude = (
            'umask 0002; '
            'warm="${GRAPHYARD_WARM_DIR:-/warm}"; '
            'if [ -d "$warm/compile-cache" ] && [ -z "${NODE_COMPILE_CACHE:-}" ]; then export NODE_COMPILE_CACHE="$warm/compile-cache"; fi; '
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
        return subprocess.call([sys.executable, '-I', '-S', '-c', LAUNCHER, json.dumps(spec)] + command, **options,
                               env={'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': '/tmp', 'CI': '1', **variables,
                                    'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'safe.directory', 'GIT_CONFIG_VALUE_0': os.getcwd()})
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
                for tag in record.get('names') or []:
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
    elif verb == 'run-shard':
        files = request['files']
        if not strings(files, '\0\n'):
            refuse()
        listed, records = os.path.join(run, 'tests-' + args[1] + '.txt'), os.path.join(run, 'tests-' + args[1] + '.jsonl')
        with open(listed, 'w') as file:
            file.write('\n'.join(files) + '\n')
        sys.exit(launch('none', [{'{list}': listed, '{records}': records}.get(word, word) for word in argv]))
    else:
        file, services = request['file'], request['services']
        if not isinstance(file, str) or not file or file.startswith('/') or '..' in file.split('/') or '\0' in file or not isinstance(services, list) or not 0 < len(services) <= 8                 or not all(isinstance(entry, dict) and set(entry) == {'service', 'port'} and isinstance(entry['service'], str) and re.fullmatch(NAME, entry['service']) and type(entry['port']) is int for entry in services):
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
        def stop(number, frame):
            raise SystemExit(128 + number)
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGHUP, stop)
        open(os.path.join(run, 'compose-project'), 'w').close()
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
                status = launch('container:' + container[0], argv, variables, stderr=subprocess.STDOUT)
                steps.append('command %d' % ((time.time() - at) * 1000))
        finally:
            at = time.time()
            if quiet(*base, 'down', '--volumes', '--remove-orphans', '--rmi', 'local', '--timeout', '5'):
                os.remove(os.path.join(run, 'compose-project'))
            steps.append('teardown %d' % ((time.time() - at) * 1000))
        # The command's own exit travels as a line: this verb exits 0 whenever the command ran.
        print('\n' + '\n'.join('mainworks-check ' + step for step in steps) + '\nmainworks-check exit %d' % status)
GRAPHYARD_VERBS
)" "$@" ;;
  *) refuse ;;
esac
