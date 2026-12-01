// GY-3412: hosts for remote shard runs. Every host runs the real graphyard-host-shim, exactly as
// `mainworks host prepare` installs it, in its own home; only Docker is a stand-in, keeping its images
// and containers in a state file, logging each call, and running a container's command in its working
// directory — under `unshare -cn` (no network, nonroot as `--user 1000:0`) when it was created with --network=none, and with a
// read-only root (bubblewrap) on a host whose Docker state holds a `read-only-root` file, and a tmpfs temporary
// directory (under /dev/shm) on one holding a `tmpfs-tmp` file. This machine
// has the same stand-in Docker. `ssh` here routes USER@NAME to the host named NAME (exit 255 while
// NAME.down exists, as OpenSSH does for a host it cannot reach); `sshd` runs a real OpenSSH server.
// GY-3645: `docker compose` reads a Compose file written as JSON: `up` starts a TCP listener on 127.0.0.1 for
// each named service's first `expose` port (it fails while the state holds `compose-up-fails`), `down` stops
// them, and a container created on a service's network resolves the project's service names to this machine.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freePort } from './http-server.js';
import { temporaryDirectory } from './temp-dirs.js';
import { git, gitRepo } from './git-repo.js';
import { hostShimScript } from '../../src/host-shim.js';
import { helperSigner } from '../../src/hosts.js';
import { harnessModules } from '../../src/merge-writer/trial-container.js';

const executable = async (path: string, text: string) => { await writeFile(path, text); await chmod(path, 0o755); };

/** A Docker CLI keeping its state under `state` (fast POSIX sh path for info/ps/image-inspect/images/start/rm; Python for state mutations). */
const dockerStandIn = (state: string) => `#!/bin/sh
STATE=${JSON.stringify(state)}
[ -d "$STATE" ] || mkdir -p "$STATE"
cmd="$1"; sub="$2"
if [ "$cmd" = --host ]; then cmd="$3"; sub="$4"; fi
case "$cmd" in
  info)
    printf 'info\\n' >> "$STATE/every-call.log"
    printf 'fixture\\n'
    exit 0
    ;;
  ps)
    printf 'ps\\n' >> "$STATE/every-call.log"
    exit 0
    ;;
  image)
    if [ "$sub" != rm ] && [ -f "$STATE/images.tsv" ] && [ ! "$STATE/state.json" -nt "$STATE/images.tsv" ]; then
      printf 'image\\n' >> "$STATE/every-call.log"
      for last; do :; done
      hit=$(awk -F'\\t' -v k="$last" '$1 == k { print $2; found=1; exit } END { if (!found) exit 1 }' "$STATE/images.tsv")
      if [ $? -eq 0 ]; then printf '%s\\n' "$hit"; exit 0; fi
      if awk -F'\\t' -v k="$last" '$2 == k { found=1; exit } END { if (!found) exit 1 }' "$STATE/images.tsv" || { [ -f "$STATE/image_ids.txt" ] && grep -qxF "$last" "$STATE/image_ids.txt"; }; then
        printf '%s\\n' "$last"; exit 0
      fi
      printf 'Error: No such image: %s\\n' "$last" >&2
      exit 1
    fi
    ;;
  images)
    if [ -f "$STATE/images.tsv" ] && [ ! "$STATE/state.json" -nt "$STATE/images.tsv" ]; then
      printf 'images\\n' >> "$STATE/every-call.log"
      repo=
      case "$sub" in ''|-*) ;; *) repo="$sub" ;; esac
      awk -F'\\t' -v r="$repo" '{ a[NR] = $1 } END { for (i = NR; i >= 1; i--) { split(a[i], p, ":"); if (r == "" || p[1] == r) print a[i] } }' "$STATE/images.tsv"
      exit 0
    fi
    ;;
  start)
    for last; do :; done
    if [ -f "$STATE/containers/$last.sh" ]; then
      printf 'start\\n' >> "$STATE/every-call.log"
      exec /bin/sh "$STATE/containers/$last.sh"
    fi
    ;;
  rm)
    if [ "$1" = --host ]; then shift 2; fi
    fast=1; seen=0
    shift
    for arg; do
      case "$arg" in -*) continue ;; esac
      seen=1
      if [ ! -f "$STATE/containers/$arg.sh" ]; then fast=0; break; fi
    done
    if [ "$fast" = 1 ] && [ "$seen" = 1 ]; then
      printf 'rm\\n' >> "$STATE/every-call.log"
      for arg; do
        case "$arg" in -*) continue ;; esac
        if [ -f "$STATE/containers/$arg.pid" ]; then
          IFS= read -r pid < "$STATE/containers/$arg.pid"
          [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null || true
        fi
        if [ -f "$STATE/containers/$arg.tmp" ]; then
          IFS= read -r tdir < "$STATE/containers/$arg.tmp"
          case "$tdir" in /dev/shm/standin-tmp-*) rm -rf "$tdir" ;; esac
        fi
        rm -f "$STATE/containers/$arg.sh" "$STATE/containers/$arg.pid" "$STATE/containers/$arg.tmp"
      done
      exit 0
    fi
    set -- rm "$@"
    ;;
esac
exec /usr/bin/python3 -S /dev/fd/3 "$@" 3<<'DOCKER_PY'
import fcntl, json, os, sys
STATE = ${JSON.stringify(state)}
args = sys.argv[1:]
if args[:1] == ['--host']:
    args = args[2:]
os.makedirs(STATE, exist_ok=True)
lock = open(os.path.join(STATE, 'lock'), 'w')
fcntl.flock(lock, fcntl.LOCK_EX)
path = os.path.join(STATE, 'state.json')
s = json.load(open(path)) if os.path.exists(path) else {'images': {}, 'image_ids': [], 'containers': {}, 'warm': {}, 'deps': {}}
s.setdefault('warm', {})
s.setdefault('deps', {})
s.setdefault('image_ids', list(set(s['images'].values())))
def write_image_index():
    tsv = os.path.join(STATE, 'images.tsv')
    ids = os.path.join(STATE, 'image_ids.txt')
    open(tsv + '.tmp', 'w').write(''.join(k + '\\t' + v + '\\n' for k, v in s['images'].items()))
    open(ids + '.tmp', 'w').write(''.join(v + '\\n' for v in s['image_ids']))
    os.replace(tsv + '.tmp', tsv)
    os.replace(ids + '.tmp', ids)
def save():
    json.dump(s, open(path, 'w'))
    write_image_index()
def log(word):
    open(os.path.join(STATE, 'calls.log'), 'a').write(word + '\\n')
command = args[0]
open(os.path.join(STATE, 'every-call.log'), 'a').write(command + '\\n')
if command == 'compose':
    s.setdefault('projects', {})
    flag = lambda name: args[args.index(name) + 1] if name in args else None
    project, file = flag('-p'), flag('-f')
    verb = next(word for word in args[1:] if word in ('version', 'config', 'up', 'ps', 'down'))
    if verb == 'version':
        print('2.fixture')
    elif verb == 'config':
        print(open(file).read())
    elif verb == 'up':
        import subprocess
        if os.path.exists(os.path.join(STATE, 'compose-up-fails')):
            sys.exit('Error response from daemon: fixture refuses to start services')
        names = args[args.index('--quiet-pull') + 1:]
        listen = "import socket, sys; s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1', int(sys.argv[1]))); s.listen()\\nwhile True: s.accept()[0].close()"
        declared = json.load(open(file))['services']
        unpullable_path = os.path.join(STATE, 'unpullable-images')
        if os.path.exists(unpullable_path):
            unpullable = set(line.strip() for line in open(unpullable_path) if line.strip())
            for name in names:
                img = declared.get(name, {}).get('image')
                if img and img not in s['images'] and ('*' in unpullable or img in unpullable):
                    sys.exit("Error response from daemon: pull access denied for " + img + ", repository does not exist or may require 'docker login'")
        s['projects'][project] = {name: subprocess.Popen([sys.executable, '-c', listen, str(declared[name]['expose'][0])], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True).pid for name in names}
        log('compose up ' + ' '.join(names))
        save()
    elif verb == 'ps':
        if args[-1] in s['projects'].get(project, {}):
            print(project + '.' + args[-1])
    elif verb == 'down':
        for pid in s['projects'].pop(project, {}).values():
            try:
                os.kill(pid, 9)
            except OSError:
                pass
        log('compose down')
        save()
elif command == 'info':
    print('fixture')
elif command == 'ps':
    pass
elif command == 'images':
    write_image_index()
    repo = args[1] if len(args) > 1 and not args[1].startswith('-') else None
    for name in reversed(list(s['images'].keys())):
        if repo is None or name.split(':', 1)[0] == repo:
            print(name)
elif command == 'build':
    import hashlib
    log('build')
    tag = args[args.index('-t') + 1]
    digest = 'sha256:' + hashlib.sha256((tag + ':' + str(len(s['image_ids']))).encode()).hexdigest()
    s['images'][tag] = digest
    if digest not in s['image_ids']:
        s['image_ids'].append(digest)
    save()
elif command == 'image':
    if len(args) > 1 and args[1] == 'rm':
        for name in args[2:]:
            s['images'].pop(name, None)
            s['warm'].pop(name, None)
            if name in s['image_ids']:
                s['image_ids'].remove(name)
                for key in [k for k, v in s['images'].items() if v == name]:
                    s['images'].pop(key, None)
        save()
    else:
        write_image_index()
        name = args[-1]
        if name in s['images']:
            print(s['images'][name])
        elif name in s['images'].values() or name in s['image_ids']:
            print(name)
        else:
            sys.exit('Error: No such image: ' + name)
elif command == 'tag':
    src = s['images'].get(args[1], args[1] if (args[1] in s['images'].values() or args[1] in s['image_ids']) else None)
    if src is None:
        sys.exit('Error: No such image: ' + args[1])
    s['images'][args[2]] = src
    if args[1] in s['warm']:
        s['warm'][args[2]] = s['warm'][args[1]]
    if args[1] in s['deps']:
        s['deps'][args[2]] = s['deps'][args[1]]
    save()
elif command == 'save':
    log('save')
    print(json.dumps({'name': args[-1], 'id': s['images'][args[-1]], 'warm': s['warm'].get(args[-1]), 'deps': s['deps'].get(args[-1])}))
elif command == 'load':
    log('load')
    data = json.loads(sys.stdin.read())
    s['images'][data['name']] = data['id']
    if data['id'] not in s['image_ids']:
        s['image_ids'].append(data['id'])
    if data.get('warm') and os.path.isdir(data['warm']):
        import hashlib, shutil
        dest = os.path.join(STATE, 'warm', hashlib.sha256(data['name'].encode()).hexdigest()[:16])
        if os.path.exists(dest):
            shutil.rmtree(dest)
        shutil.copytree(data['warm'], dest, symlinks=True)
        # Stand-in Docker has no container rootfs, so /warm/dist/cli.mjs would change path across
        # host state dirs; keep dist/ pointing at the warmed realpath just as /warm/dist does in Docker.
        for entry in ('cli.mjs', 'server.mjs'):
            src = os.path.realpath(os.path.join(data['warm'], 'dist', entry))
            dst = os.path.join(dest, 'dist', entry)
            if os.path.isfile(src) and os.path.exists(dst):
                os.unlink(dst)
                os.symlink(src, dst)
        s['warm'][data['name']] = dest
    if data.get('deps') and os.path.isdir(data['deps']):
        s['deps'][data['name']] = data['deps']
    save()
elif command == 'run' and '--rm' in args:
    # GY-3936: the warm image's test database check; the stand-in image has no Postgres to start.
    log('check')
elif command == 'run':
    import io, re, shutil, subprocess, tarfile
    log('install')
    data = sys.stdin.buffer.read()
    name = args[args.index('--name') + 1]
    warm_dir = None
    base = args[args.index('--entrypoint') + 2] if '--entrypoint' in args else None
    if '/warm/harness' in ' '.join(args):
        # GY-3907: a catalog image: the base image's warm folder with the runner's files under harness/.
        warm_dir = os.path.join(STATE, 'containers', name, 'warm')
        if s['warm'].get(base) and os.path.isdir(s['warm'][base]):
            shutil.copytree(s['warm'][base], warm_dir, symlinks=True)
        os.makedirs(os.path.join(warm_dir, 'harness'), exist_ok=True)
        # GY-4136: the tar's node_modules is this checkout's harnessModules: link it rather than unpack 150 MB that
        # every commit, host load and cleanup then copies again.
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:*') as tar:
            tar.extractall(os.path.join(warm_dir, 'harness'), members=[m for m in tar if m.name.split('/')[0] != 'node_modules'])
        if not os.path.lexists(os.path.join(warm_dir, 'harness', 'node_modules')):
            os.symlink(${JSON.stringify(harnessModules)}, os.path.join(warm_dir, 'harness', 'node_modules'))
        s['containers'][name] = {'warm': warm_dir, 'deps': s['deps'].get(base) or os.environ.get('GRAPHYARD_STANDIN_NODE_MODULES')}
        save()
        sys.exit(0)
    if data:
        try:
            with tarfile.open(fileobj=io.BytesIO(data), mode='r:*') as tar:
                names = tar.getnames()
                if 'bin/built-entry.mjs' in names:
                    cdir = os.path.join(STATE, 'containers', name)
                    build = os.path.join(cdir, 'build')
                    warm_dir = os.path.join(cdir, 'warm')
                    os.makedirs(build, exist_ok=True)
                    os.makedirs(os.path.join(warm_dir, 'dist'), exist_ok=True)
                    os.makedirs(os.path.join(warm_dir, 'compile-cache'), exist_ok=True)
                    tar.extractall(build)
                    nm = os.environ.get('GRAPHYARD_STANDIN_NODE_MODULES')
                    if nm and os.path.isdir(nm):
                        if not os.path.lexists(os.path.join(build, 'node_modules')):
                            os.symlink(nm, os.path.join(build, 'node_modules'))
                        if not os.path.lexists(os.path.join(warm_dir, 'node_modules')):
                            os.symlink(nm, os.path.join(warm_dir, 'node_modules'))
                    subprocess.check_call(['node', 'bin/built-entry.mjs'], cwd=build)
                    for entry in ('cli.mjs', 'server.mjs'):
                        src = os.path.join(build, 'dist', entry)
                        if os.path.isfile(src):
                            dst = os.path.join(warm_dir, 'dist', entry)
                            shutil.move(src, dst)
                            os.symlink(dst, src)
                    m = re.search(r"printf '%s\\\\n' '?([0-9a-f]{40})'? > (?:/home/node)?/warm/commit", ' '.join(args))
                    if m:
                        open(os.path.join(warm_dir, 'commit'), 'w').write(m.group(1) + '\\n')
                    subprocess.check_call(['node', 'bin/graphyard.mjs', '--help'], cwd=build, stdout=subprocess.DEVNULL,
                                          env={**os.environ, 'NODE_COMPILE_CACHE': os.path.join(warm_dir, 'compile-cache')})
                    shutil.rmtree(build, ignore_errors=True)
        except tarfile.TarError:
            pass
    s['containers'][name] = {'warm': warm_dir, 'deps': os.environ.get('GRAPHYARD_STANDIN_NODE_MODULES')}
    save()
elif command == 'commit':
    import hashlib, shutil
    log('commit')
    cname, tag = args[-2], args[-1]
    s['images'][tag] = 'sha256:' + hashlib.sha256(tag.encode()).hexdigest()
    warm_dir = s['containers'].get(cname, {}).get('warm')
    if warm_dir and os.path.isdir(warm_dir):
        dest = os.path.join(STATE, 'warm', hashlib.sha256(tag.encode()).hexdigest()[:16])
        if os.path.exists(dest):
            shutil.rmtree(dest)
        shutil.copytree(warm_dir, dest, symlinks=True)
        for entry in ('cli.mjs', 'server.mjs'):
            src = os.path.realpath(os.path.join(warm_dir, 'dist', entry))
            dst = os.path.join(dest, 'dist', entry)
            if os.path.isfile(src) and os.path.exists(dst):
                os.unlink(dst)
                os.symlink(src, dst)
        s['warm'][tag] = dest
    deps_dir = s['containers'].get(cname, {}).get('deps')
    if deps_dir and os.path.isdir(deps_dir):
        s['deps'][tag] = deps_dir
    save()
elif command == 'rm':
    for name in args[1:]:
        gone = s['containers'].pop(name, None) or {}
        if isinstance(gone, dict) and gone.get('pid'):
            try:
                os.kill(gone['pid'], 15)
            except OSError:
                pass
        if isinstance(gone, dict) and gone.get('env', {}).get('TMPDIR', '').startswith('/dev/shm/standin-tmp-'):
            import shutil
            shutil.rmtree(gone['env']['TMPDIR'], ignore_errors=True)
    save()
elif command == 'create':
    at = args.index('--entrypoint')
    env = dict(value.split('=', 1) for flag, value in zip(args, args[1:]) if flag == '--env')
    # Loopback needs a capability to come up; bubblewrap refuses to start holding one, so the ambient set is cleared before the command runs.
    lo_up = "import ctypes, fcntl, os, socket, struct, sys; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); fcntl.ioctl(s, 0x8914, struct.pack('16sH', b'lo', 1)); s.close(); ctypes.CDLL(None).prctl(47, 4, 0, 0, 0); os.execvp(sys.argv[1], sys.argv[1:])"
    workdir, isolate = args[args.index('--workdir') + 1], ['unshare', '-cn', '--keep-caps', sys.executable, '-S', '-c', lo_up] if '--network=none' in args else []
    joined = next((word[len('--network=container:'):].split('.')[0] for word in args if word.startswith('--network=container:')), None)
    if joined:
        # glibc resolves each of the project's service names to this machine through HOSTALIASES.
        services = list(s.get('projects', {}).get(joined, {}))
        env['HOSTALIASES'] = os.path.join(STATE, 'aliases-' + joined)
        with open(env['HOSTALIASES'], 'w') as aliases:
            aliases.write(''.join(name + ' localhost\\n' for name in services))
        # GY-3992: glibc applies HOSTALIASES only in its DNS lookup, and a remote shard (--network=none) has no resolver,
        # so a node command resolves the service names to 127.0.0.1 itself, as Docker's embedded DNS would answer.
        resolve = os.path.join(STATE, 'resolve-' + joined + '.cjs')
        with open(resolve, 'w') as preload:
            preload.write("const dns = require('node:dns'), names = new Set(" + json.dumps(services) + "), lookup = dns.lookup;\\n"
                "dns.lookup = function (host, ...rest) { return lookup.call(this, names.has(host) ? '127.0.0.1' : host, ...rest); };\\n")
        env['NODE_OPTIONS'] = (env.get('NODE_OPTIONS', '') + ' --require ' + json.dumps(resolve)).strip()
    if any(word.startswith('mainworks-session-') for word in args):
        # GY-4131: an agent session's PATH is its image's, which holds the runtimes; here the host's own programs stand in for them.
        env.setdefault('PATH', os.environ.get('PATH', '/usr/bin:/bin'))
    image_name = args[at + 2]
    # As Docker does (it would try to pull), a container is never created from an image this host lacks.
    if image_name not in s['images'] and image_name not in s['image_ids']:
        sys.exit('Unable to find image ' + repr(image_name) + ' locally')
    warm_dir = s['warm'].get(image_name)
    if warm_dir and os.path.isdir(warm_dir):
        env['GRAPHYARD_WARM_DIR'] = warm_dir
        if os.path.isdir(os.path.join(warm_dir, 'compile-cache')) and 'NODE_COMPILE_CACHE' not in env:
            env['NODE_COMPILE_CACHE'] = os.path.join(warm_dir, 'compile-cache')
    if '--tmpfs' in args and os.path.exists(os.path.join(STATE, 'tmpfs-tmp')):
        # GY-4111: the container's /tmp is a tmpfs, as Docker's --tmpfs /tmp makes it, for a host that asks: its temporary directory is one under /dev/shm.
        import tempfile
        env['TMPDIR'] = tempfile.mkdtemp(prefix='standin-tmp-', dir='/dev/shm')
    if '--read-only' in args and os.path.exists(os.path.join(STATE, 'read-only-root')):
        # Docker's --read-only, for a host that asks: only the container's tmpfs and bind mounts are writable.
        isolate = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'] + (['--unshare-net'] if isolate else [])
        for flag, value in zip(args, args[1:]):
            if flag == '--tmpfs':
                isolate += ['--tmpfs', value.split(':')[0]]
            if flag == '--mount':
                mount = dict(part.split('=', 1) for part in value.split(',') if '=' in part)
                isolate += ['--ro-bind' if value.endswith(',readonly') else '--bind', mount['src'], mount['dst']]
        isolate += ['--chdir', workdir, '--']
    cname = args[args.index('--name') + 1]
    cmd_words = isolate + [args[at + 1]] + args[at + 3:]
    deps_dir = s['deps'].get(image_name)
    s['containers'][cname] = {'workdir': workdir, 'env': env, 'image': image_name, 'deps': deps_dir, 'command': cmd_words}
    cdir = os.path.join(STATE, 'containers')
    os.makedirs(cdir, exist_ok=True)
    q = lambda word: "'" + word.replace("'", chr(39) + chr(92) + chr(39) + chr(39)) + "'"
    nm_link = os.path.join(workdir, 'node_modules')
    env_words = ' '.join(q(k + '=' + v) for k, v in env.items())
    cmd_line = ' '.join(q(w) for w in cmd_words)
    script = (
        '#!/bin/sh\\n'
        + 'printf "%s\\n" "$$" > ' + q(os.path.join(cdir, cname + '.pid')) + '\\n'
        + 'nm="\${GRAPHYARD_STANDIN_NODE_MODULES:-' + (deps_dir or '') + '}"\\n'
        + 'if [ -n "$nm" ] && [ -d "$nm" ] && [ -L ' + q(nm_link) + ' ]; then\\n'
        + '  t=$(readlink ' + q(nm_link) + ')\\n'
        + '  if [ "$t" = /deps/node_modules ] || [ "$t" = /home/node/deps/node_modules ]; then rm -f ' + q(nm_link) + ' && ln -s "$nm" ' + q(nm_link) + '; fi\\n'
        + 'fi\\n'
        + 'cd ' + q(workdir) + ' || exit 1\\n'
        + 'exec /usr/bin/env -i ' + env_words + ' ' + cmd_line + '\\n'
    )
    open(os.path.join(cdir, cname + '.sh'), 'w').write(script)
    if env.get('TMPDIR', '').startswith('/dev/shm/standin-tmp-'):
        open(os.path.join(cdir, cname + '.tmp'), 'w').write(env['TMPDIR'] + '\\n')
    open(os.path.join(STATE, 'creates.jsonl'), 'a').write(json.dumps(sys.argv[1:]) + '\\n')
    save()
elif command == 'start':
    import subprocess
    container = s['containers'][args[-1]]
    nm = container.get('deps') or os.environ.get('GRAPHYARD_STANDIN_NODE_MODULES')
    nm_link = os.path.join(container['workdir'], 'node_modules')
    if nm and os.path.isdir(nm) and os.path.islink(nm_link) and os.readlink(nm_link) in ('/deps/node_modules', '/home/node/deps/node_modules'):
        os.unlink(nm_link)
        os.symlink(nm, nm_link)
    proc = subprocess.Popen(container['command'], cwd=container['workdir'], env=container['env'])
    container['pid'] = proc.pid
    save()
    fcntl.flock(lock, fcntl.LOCK_UN)
    sys.exit(proc.wait())
DOCKER_PY
`;

/** GY-3879: a shim as these hosts install it: the signers prepare records root-owned live in the fixture root, holding this machine's signing key. */
export const fixtureShim = (script: string, root: string) => {
  writeFileSync(join(root, 'mainworks-helper-signers'), `mainworks-helper namespaces="mainworks-helper" ${helperSigner()}\n`);
  // Fixture hosts own their sensors and load too: physical CI heat or CPU load must not remove
  // a ready fixture host from placement, skip rereadHotHosts, or hold its launcher.
  // Tests can seed hwmon/, loadavg or stat in root to exercise any state.
  const loadavg = join(root, 'loadavg'), stat = join(root, 'stat'), meminfo = join(root, 'meminfo'), memoryPressure = join(root, 'memory-pressure');
  if (!existsSync(loadavg)) writeFileSync(loadavg, '0.00 0.00 0.00 1/100 1\n');
  if (!existsSync(stat)) writeFileSync(stat, 'cpu  100 0 50 900 0 0 0 0 0 0\n');
  if (!existsSync(meminfo)) writeFileSync(meminfo, 'MemTotal:       32768000 kB\nMemAvailable:   24576000 kB\n');
  if (!existsSync(memoryPressure)) writeFileSync(memoryPressure, 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  return script.replaceAll('/etc/ssh/graphyard_helper_signers', join(root, 'mainworks-helper-signers'))
    .replaceAll('/sys/class/hwmon', join(root, 'hwmon'))
    .replaceAll('/proc/loadavg', loadavg)
    .replaceAll('/proc/stat', stat)
    .replaceAll('/proc/meminfo', meminfo)
    .replaceAll('/proc/pressure/memory', memoryPressure);
};

/** The helper verb sets installed on the live test machines (2026-11-27): vish-msi's, and omarchypc's oldest. */
export const liveModernVerbs = 'probe:1 receive-pack:1 receive-image:3 prepare-run:2 run-shard:2 fetch-records:1 clean:1 run-session:1 update-shim:2 share:1';
export const liveOldestVerbs = 'probe:1 receive-pack:1 receive-image:1 prepare-run:1 run-shard:2 fetch-records:1 clean:1';

/**
 * Derive a faithful pre-GY-3914 helper script from the current shim:
 * - prints the given pre-GY-3914 verbs line (with run-shard:2) and a non-current digest
 * - enforces pre-GY-3914 strict `set(request) != {'files', 'argv', 'cpus', 'deadline'}` (refusing `nonce`)
 * - optionally enforces pre-GY-3627 2-part warm image tags (oldest helper)
 */
export function buildPreGy3914Shim(root: string, verbs: string, digestChar: string, v1ImageOnly: boolean): string {
  let script = fixtureShim(hostShimScript, root);
  script = script.replace(/^    echo "shim [0-9a-f]{64}"$/m, `    echo "shim ${digestChar.repeat(64)}"`);
  script = script.replace(/^    echo "verbs .*"$/m, `    echo "verbs ${verbs}"`);
  script = script.replace(
    /if verb == 'run-shard':\n            if not isinstance\(request, dict\) or not \(\{'files', 'argv', 'cpus', 'deadline'\} <= set\(request\) <= \{'files', 'argv', 'cpus', 'deadline', 'nonce'\}\):\n                refuse\(\)\n        elif not isinstance\(request, dict\) or set\(request\) != \{'file', 'services', 'argv', 'cpus', 'deadline'\}:/,
    "if not isinstance(request, dict) or set(request) != ({'files', 'argv', 'cpus', 'deadline'} if verb == 'run-shard' else {'file', 'services', 'argv', 'cpus', 'deadline'}):",
  );
  if (v1ImageOnly) {
    script = script.replace(
      /warm_image = r'\^graphyard-warm:\[0-9a-f\]\{12\}-\(\?:\\?\[0-9a-f\]\{12\}\|none\)\(\?:-\[0-9a-f\]\{12\}\)\?\$'/,
      "warm_image = r'^graphyard-warm:[0-9a-f]{12}-(?:[0-9a-f]{12}|none)$'",
    );
    script = script.replace(
      /\^graphyard-warm:\[0-9a-f\]\{12\}-\(\?:\[0-9a-f\]\{12\}\|none\)\(\?:-\[0-9a-f\]\{12\}\)\?\$/,
      '^graphyard-warm:[0-9a-f]{12}-(?:[0-9a-f]{12}|none)$',
    );
  }
  return script;
}

export interface ShardHostsFixture { root: string; bin: string; shim: string; localState: string; home(name: string): string; state(name: string): string; down(name: string, down: boolean): Promise<void> }

/** Hosts `names`, each with its own home and Docker state, reached as gy-compute@NAME through the ssh on `bin`; this machine's Docker holds `images` (name to id). */
export async function shardHosts(label: string, names: string[], images: Record<string, string> = {}): Promise<ShardHostsFixture> {
  const root = await temporaryDirectory(label), bin = join(root, 'bin'), shim = join(root, 'graphyard-host-shim'), localState = join(root, 'local-docker');
  await mkdir(bin, { recursive: true });
  await executable(shim, fixtureShim(hostShimScript, root));
  await executable(join(bin, 'docker'), dockerStandIn(localState));
  await mkdir(localState);
  await writeFile(join(localState, 'state.json'), JSON.stringify({ images, containers: {} }));
  await writeFile(join(localState, 'images.tsv'), Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join(''));
  await writeFile(join(localState, 'image_ids.txt'), [...new Set(Object.values(images))].map(v => `${v}\n`).join(''));
  for (const name of names) {
    await mkdir(join(root, 'hosts', name, 'home'), { recursive: true }); await mkdir(join(root, 'hosts', name, 'bin'));
    await executable(join(root, 'hosts', name, 'bin', 'docker'), dockerStandIn(join(root, 'hosts', name, 'docker')));
  }
  await executable(join(bin, 'ssh'), `#!/bin/sh
if [ "$1" = -G ]; then exec /usr/bin/ssh "$@"; fi
setenvs=
prev=
for arg; do
  if [ "$prev" = -o ]; then
    case "$arg" in SetEnv=*=*) setenvs="$setenvs
\${arg#SetEnv=}" ;; esac
  fi
  prev="$arg"
done
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
for last; do :; done
prev=
for arg; do
  if [ "$prev" = -i ] || [ "$prev" = -o ] || [ "$prev" = -p ] || [ "$prev" = -F ]; then prev=; continue; fi
  case "$arg" in -i|-o|-p|-F) prev="$arg" ;; *@*) target="$arg" ;; esac
done
host="\${target#*@}"; dir="${root}/hosts/$host"
if [ ! -d "$dir" ] || [ -e "$dir.down" ]; then echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255; fi
# GY-4302: model OpenSSH AcceptEnv accurately — only forward SetEnv variables that the host's sshd config explicitly accepts.
if [ -n "$setenvs" ]; then
  printf '%s\\n' "$setenvs" | while IFS='=' read -r k v; do :; done
  IFS='
'
  for kv in $setenvs; do
    [ -n "$kv" ] || continue
    k="\${kv%%=*}"; v="\${kv#*=}"
    if /usr/bin/grep -Eq "^[[:space:]]*AcceptEnv[[:space:]].*\\b\${k}\\b" "$dir/etc/ssh/sshd_config" "$dir/etc/ssh/sshd_graphyard_config" 2>/dev/null; then
      export "$k"="$v"
    fi
  done
  unset IFS
fi
cd "$dir/home" && export HOME="$dir/home" PATH="$dir/bin:/usr/bin:/bin" GRAPHYARD_HOST_FLOOR_GB=0
# GY-3834: FAKE_SSH_KEY names another install's key, which reaches only the command its authorized_keys line forces.
if [ -n "$FAKE_SSH_KEY" ]; then
  line=$(grep -F "$FAKE_SSH_KEY" "$HOME/.ssh/authorized_keys" 2>/dev/null | head -n 1)
  [ -n "$line" ] || { echo "gy-compute@$host: Permission denied (publickey)." >&2; exit 255; }
  export SSH_ORIGINAL_COMMAND="$last"
  PATH="${root}:$PATH" exec sh -c "$(printf %s "$line" | sed 's/^restrict,command="\\([^"]*\\)".*/\\1/')"
fi
SSH_ORIGINAL_COMMAND="$last" exec "${shim}"
`);
  return {
    root, bin, shim, localState,
    home: name => join(root, 'hosts', name, 'home'),
    state: name => join(root, 'hosts', name, 'docker'),
    down: async (name, down) => { if (down) await writeFile(join(root, 'hosts', `${name}.down`), ''); else await import('node:fs/promises').then(fs => fs.rm(join(root, 'hosts', `${name}.down`), { force: true })); },
  };
}

export const dockerCalls = (state: string) => existsSync(join(state, 'calls.log')) ? execFileSync('cat', [join(state, 'calls.log')], { encoding: 'utf8' }).split('\n').filter(Boolean) : [];
/** Every Docker call the host made, by its command word. */
export const dockerEveryCall = (state: string) => existsSync(join(state, 'every-call.log')) ? readFileSync(join(state, 'every-call.log'), 'utf8').split('\n').filter(Boolean) : [];
export const dockerCount = (state: string, word: string) => dockerCalls(state).filter(entry => entry === word).length;
export const dockerCreates = async (state: string): Promise<string[][]> => existsSync(join(state, 'creates.jsonl'))
  ? (await readFile(join(state, 'creates.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

export { git };

/** A repository whose test runner runs the files its list names, writes one record per file (a file named `fails` fails), and prints the checkout's commit count. */
const shardRunner = `import { readFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const files = readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean);
console.log('history ' + execFileSync('git', ['rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim());
let failed = 0;
for (const file of files) {
  if (file.includes('dies')) process.exit(137);
  const passed = !file.includes('fails'); failed += passed ? 0 : 1;
  appendFileSync(at('--durations'), JSON.stringify({ file, passed, durationMs: 1 }) + '\\n');
  console.log((passed ? 'ok ' : 'not ok ') + file + ' in ' + process.cwd());
}
process.exit(failed ? 1 : 0);
`;
export async function shardRepository(label: string, files: readonly string[], extra: Record<string, string> = {}) {
  const { root, head: sha } = await gitRepo({ label, message: 'fixture', files: {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true' } }),
    'package-lock.json': JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} }),
    'graphyard.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'node scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] } } }),
    'scripts/select.mjs': '', 'scripts/tests.mjs': shardRunner,
    ...Object.fromEntries(files.map(file => [file, 'fixture\n'])),
    ...extra,
  } });
  return { root, sha };
}
export const commitFile = async (root: string, path: string, text: string) => { await writeFile(join(root, path), text); git(root, 'add', '-A'); git(root, 'commit', '-qm', `change ${path}`); return git(root, 'rev-parse', 'HEAD'); };

/** Kill every process under the ones `matches` picks (by working directory: the shim execs python, so its command line names no path), and those too. */
export function killTrees(matches: (pid: number, cwd: string) => boolean) {
  const table = readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(pid => {
    try { return [{ pid: Number(pid), ppid: Number(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[1]), cwd: readlinkSync(`/proc/${pid}/cwd`) }]; } catch { return []; }
  });
  const tree = new Set(table.filter(entry => matches(entry.pid, entry.cwd)).map(entry => entry.pid));
  for (let grew = true; grew;) { grew = false; for (const { pid, ppid } of table) if (tree.has(ppid) && !tree.has(pid)) { tree.add(pid); grew = true; } }
  for (const pid of tree) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

/**
 * A real OpenSSH server on 127.0.0.1 for this user, whose only key may run the shim with `home` as the
 * host's own folder and `hostBin` (its Docker) first on PATH (restrict,command=…, as `mainworks host prepare` writes it), and an `ssh` on `bin`
 * that reaches it as USER@127.0.0.1 with that key, with `env` set on the forced command (sshd passes the client's none). `kill` drops the host mid-run.
 */
/**
 * GY-4205: an ssh ProxyCommand (with ProxyUseFdpass=yes) handing ssh a TCP connection that has already received
 * the peer's RST, before ssh writes its banner. It opens its own loopback pair and resets the peer only after its
 * connect() has returned: a peer resetting on its own schedule could land the RST before connect() returns, so
 * connect() raised ECONNRESET and ssh saw "proxy dialer did not pass back a connection" instead of the reset.
 */
export const resetConnectionProxyCommand = () => `python3 -c ${JSON.stringify([
  'import array, select, socket, struct',
  'l = socket.socket(); l.bind(("127.0.0.1", 0)); l.listen(1)',
  's = socket.create_connection(l.getsockname()); a, _ = l.accept()',
  'a.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0)); a.close()',
  'p = select.poll(); p.register(s, select.POLLERR | select.POLLHUP); p.poll()',
  'u = socket.fromfd(1, socket.AF_UNIX, socket.SOCK_STREAM)',
  'u.sendmsg([b"\\x00"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [s.fileno()]))])',
].join('; '))}`;

export async function sshdHost(root: string, shim: string, home: string, hostBin: string, bin: string, env: Record<string, string> = {}) {
  const dir = join(root, 'sshd'), port = await freePort();
  await mkdir(dir, { recursive: true }); await mkdir(home, { recursive: true });
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'host')]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'client')]);
  const key = (await readFile(join(dir, 'client.pub'), 'utf8')).trim();
  await writeFile(join(dir, 'authorized_keys'), `restrict,command="HOME=${home} GRAPHYARD_HOST_FLOOR_GB=0 ${Object.entries(env).map(([name, value]) => `${name}=${value} `).join('')}PATH=${hostBin}:/usr/bin:/bin ${shim} --home ${home}" ${key}\n`);
  await writeFile(join(dir, 'sshd_config'), [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${join(dir, 'host')}`, `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
    `PidFile ${join(dir, 'pid')}`, 'UsePAM no', 'StrictModes no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitUserEnvironment no', ''].join('\n'));
  const sshd = execFileSync('sh', ['-c', 'command -v sshd || echo /usr/sbin/sshd'], { encoding: 'utf8' }).trim();
  let server: ChildProcess | null = null;
  const start = async () => {
    const child = spawn(sshd, ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] });
    server = child;
    await new Promise<void>((resolve, reject) => {
      let stderr = '', settled = false;
      const done = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(); };
      const timer = setTimeout(() => done(new Error(`sshd did not listen: ${stderr.trim()}`)), 5_000);
      // Wait for sshd's own listening line (and keep stderr drained) instead of probing by binding `port`, which races sshd's bind().
      child.stderr.on('data', (chunk: Buffer) => {
        if (settled) return;
        stderr += chunk.toString('utf8');
        if (stderr.includes(`Server listening on 127.0.0.1 port ${port}.`)) done();
      });
      child.once('error', error => done(error));
      child.once('exit', (code, signal) => done(new Error(`sshd exited before listening (${signal ?? code}): ${stderr.trim()}`)));
    });
  };
  await start();
  const hostKey = (await readFile(join(dir, 'host.pub'), 'utf8')).trim();
  const knownHosts = join(dir, 'known_hosts');
  await writeFile(knownHosts, `[127.0.0.1]:* ${hostKey}\n127.0.0.1 ${hostKey}\n`);
  const real = execFileSync('sh', ['-c', 'command -v ssh'], { encoding: 'utf8' }).trim();
  // GY-4155: pre-seed known_hosts instead of passing -o LogLevel=ERROR, which silences OpenSSH's INFO-level
  // `Connection reset by ...` when a TCP RST arrives before ssh writes its banner.
  await executable(join(bin, 'ssh'), `#!/bin/sh\nexec ${real} -i ${join(dir, 'client')} -p ${port} -o StrictHostKeyChecking=no -o UserKnownHostsFile=${knownHosts} "$@"\n`);
  /** Every process the server started — its sessions, the shim, the launcher and the shard — then the server itself: the host drops off. */
  const kill = () => killTrees(pid => pid === server?.pid);
  return { port, user: execFileSync('id', ['-un'], { encoding: 'utf8' }).trim(), start, kill };
}
