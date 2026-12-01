// GY-3407: SSH hosts as stand-ins on PATH, prepared by running the script `mainworks host prepare`
// actually prints. The privileged commands that script calls — useradd, gpasswd, usermod, loginctl,
// install, chown, sudo, dockerd-rootless-setuptool.sh — are PATH stand-ins acting on a fixture /etc,
// /usr/local/bin and /run, and the shim's install prefix is redirected into the fixture because the
// test is not root; every other line of the printed script runs as printed. The fake `ssh` then
// honours the authorized_keys the script wrote the way sshd does: a restrict,command="mainworks-
// host-shim" line runs only the shim with the caller's command in SSH_ORIGINAL_COMMAND, a bare key
// line gives a plain shell. Key material is never read, exactly as tests/helpers/ssh-origin.ts does
// not. A host with no directory refuses the connection exactly as OpenSSH words it. GY-3440: a
// `tailscale` host's port 22 is Tailscale SSH (auth none: any account gets a plain shell, keys
// ignored); another port answers only as the sshd_graphyard_config the script wrote says (Port,
// AllowUsers, ForceCommand). `ssh -G` and connections resolve aliases from $HOME/.ssh/config; `ssh-keyscan`
// prints one host key per host directory, so two names for one host read as one machine (GY-4009).
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { temporaryDirectory } from './temp-dirs.js';
import { hostPrepareScript, hostUser } from '../../src/hosts.js';
import { hostShimDigest } from '../../src/host-shim.js';

export interface FakeHost {
  name: string;
  /** the operator's everyday key, authorized for a plain shell: `host add` must refuse it. */
  unrestricted?: boolean;
  /** the same shim-restricted key also authorized for root, whose Docker answers: `host add` must refuse root. */
  root?: boolean;
  /** gy-compute in the docker group after prepare: `host add` must refuse it. */
  dockerGroup?: boolean;
  /** the prepared rootless Docker does not answer, as one installed but not running. */
  docker?: boolean;
  /** GY-3440: port 22 is Tailscale SSH, so prepare adds the compute-only OpenSSH on port 2222. */
  tailscale?: boolean;
  /** GY-3419: the host has neither dockerd-rootless-setuptool.sh nor slirp4netns installed; the printed script must fetch the static extras itself. */
  rootlessExtrasMissing?: boolean;
  /** with rootlessExtrasMissing: the served slirp4netns checksum is wrong, so the script must refuse. */
  tamperSlirpChecksum?: boolean;
  /** GY-3834: not prepared; the owner's own login (vish) opens a plain shell whose sudo is the stand-in, so `host add vish@HOST` prepares it over SSH. */
  owner?: boolean;
  /** GY-4302: override the public key authorized for this host's owner login when testing real key-matching in stand-in ssh. */
  authorizedKey?: string;
  /** GY-3879: what `sudo -u USER` runs may write only that user's home, the run directory and the log (Landlock), as a real unprivileged user may; root's lines write anywhere. */
  confineUser?: boolean;
  /** Redirect /sys/class/hwmon into the fixture so probes skip reading the host's sysfs sensors. */
  hwmon?: false;
}

/** The operator public key the fixture authorizes on every host (the wrapper reads no key material). */
const fixturePublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFJpeHR1cmU mainworks-host-fixture';
/** GY-3834: the owner's own login on an `owner` host. */
export const ownerLogin = 'vish';
/** This process's uid: GY-3412's shim names its socket by the real uid (os.getuid), which in the fixture is this, not gy-compute's 1001. */
const uid = process.getuid?.() ?? 1000;

const executable = async (path: string, text: string) => { await writeFile(path, text); await chmod(path, 0o755); };
const restrictLine = () => `restrict,command="graphyard-host-shim-${hostShimDigest}" ${fixturePublicKey}`;
/** GY-3688: another install's prepare — its own key, and its own helper release. */
interface PrepareInstall { publicKey?: string; shim?: { script: string; digest: string }; /** GY-4008: what the owner types at the script's questions. */ input?: string }

/** The user's own Docker, as dockerd-rootless-setuptool.sh leaves it: it answers only through its own socket. */
const rootlessDockerTemplate = (dir: string) => `#!/bin/sh
D='${dir}'
case "$1" in --version) echo "Docker version 29.10.0, build mainworks-fixture" ;; esac
case "$DOCKER_HOST" in unix://*) [ -e "$D\${DOCKER_HOST#unix://}" ] || { echo "Cannot connect to the Docker daemon at $DOCKER_HOST" >&2; exit 1; } ;; esac
case "$1" in info) exit 0 ;; ps) printf 'a1\nb2\n' ;; esac
`;

/** The machine's own Docker (root's, or this machine's): answers without a user socket. */
const systemDocker = "#!/bin/sh\ncase \"$1\" in info) exit 0 ;; ps) printf 'a1\\nb2\\n' ;; esac\n";

/** Stand-ins for the privileged commands the printed script calls, each acting on the host's fixture root. */
const standins = (dir: string, host: FakeHost): Record<string, string> => ({
  docker: `#!/bin/sh
case "$1" in --version) echo "Docker version 29.10.0, build mainworks-fixture" ;; info) exit 0 ;; ps) printf 'a1\nb2\n' ;; *) exit 1 ;; esac
`,
  useradd: `#!/bin/sh
D='${dir}'
name=
for a in "$@"; do case "$a" in -*) ;; *) name="$a" ;; esac; done
/usr/bin/grep -q "^$name:" "$D/etc/passwd" && exit 0
home="$D/home/$name"; mkdir -p "$home"
echo "$name:x:1001:1001::$home:/bin/sh" >> "$D/etc/passwd"
echo "$name:x:1001:" >> "$D/etc/group"
`,
  gpasswd: `#!/bin/sh
D='${dir}'
echo "gpasswd $*" >> "$D/log"
user="$2" group="$3"
while IFS=: read name x gid members; do
  if [ "$name" = "$group" ]; then
    kept=
    for m in $(echo "$members" | tr , ' '); do [ "$m" = "$user" ] || kept="$kept,$m"; done
    echo "$name:$x:$gid:\${kept#,}"
  else echo "$name:$x:$gid:$members"; fi
done < "$D/etc/group" > "$D/etc/group.new"
mv "$D/etc/group.new" "$D/etc/group"
`,
  usermod: `#!/bin/sh
D='${dir}'
name= sub= subg= pending=
for a in "$@"; do
  case "$a" in
    --add-subuids) pending=sub ;;
    --add-subgids) pending=subg ;;
    -*) ;;
    *) case "$pending" in sub) sub="$a" ;; subg) subg="$a" ;; *) name="$a" ;; esac; pending= ;;
  esac
done
start=\${sub%-*}; /usr/bin/grep -q "^$name:" "$D/etc/subuid" || echo "$name:$start:$(( \${sub#*-} - start + 1 ))" >> "$D/etc/subuid"
start=\${subg%-*}; /usr/bin/grep -q "^$name:" "$D/etc/subgid" || echo "$name:$start:$(( \${subg#*-} - start + 1 ))" >> "$D/etc/subgid"
echo "usermod $*" >> "$D/log"
`,
  loginctl: `#!/bin/sh
D='${dir}'
echo "loginctl $*" >> "$D/log"
if [ "$1" = enable-linger ]; then mkdir -p "$D/var/lib/systemd/linger"; touch "$D/var/lib/systemd/linger/$2"; fi
`,
  getent: `#!/bin/sh
D='${dir}'
if [ "$1" = passwd ]; then /usr/bin/grep "^$2:" "$D/etc/passwd" && exit 0; fi
exit 2
`,
  id: `#!/bin/sh
D='${dir}'
name= opts=
for a in "$@"; do case "$a" in -*) opts="$opts$a" ;; *) name="$a" ;; esac; done
[ -n "$name" ] || name="\${FAKE_SSH_USER:-$(/usr/bin/id -un)}"
line=$(/usr/bin/grep "^$name:" "$D/etc/passwd") || { echo "id: '$name': no such user" >&2; exit 1; }
uid=$(echo "$line" | /usr/bin/cut -d: -f3); pgid=$(echo "$line" | /usr/bin/cut -d: -f4)
case "$opts" in *u*) echo "$uid"; exit 0 ;; esac
if [ -n "$opts" ]; then
  groups=
  while IFS=: read g x gid members; do
    [ "$gid" = "$pgid" ] && groups="$groups $g"
    for m in $(echo "$members" | tr , ' '); do [ "$m" = "$name" ] && groups="$groups $g"; done
  done < "$D/etc/group"
  echo "\${groups# }"
  exit 0
fi
echo "uid=$uid($name) gid=$pgid"
`,
  install: `#!/bin/sh
D='${dir}'
echo "install $*" >> "$D/log"
path= mode= pending=
for a in "$@"; do
  case "$a" in
    -m) pending=mode ;;
    -o | -g | -d) ;;
    -*) ;;
    *) case "$pending" in mode) mode="$a" ;; *) path="$a" ;; esac; pending= ;;
  esac
done
mkdir -p "$path"
[ -z "$mode" ] || /usr/bin/chmod "$mode" "$path"
`,
  chown: `#!/bin/sh
D='${dir}'
echo "chown $*" >> "$D/log"
for last; do :; done
[ -e "$last" ] || { echo "chown: cannot access '$last': No such file or directory" >&2; exit 1; }
`,
  grep: `#!/bin/sh
D='${dir}'
case "$3" in /etc/*) exec /usr/bin/grep "$1" "$2" "$D$3" ;; esac
exec /usr/bin/grep "$@"
`,
  'landlock-run': landlockRun,
  tailscale: `#!/bin/sh
[ "$1 $2" = "debug prefs" ] && echo '{ "RunSSH": ${host.tailscale ? 'true' : 'false'} }'
`,
  sshd: `#!/bin/sh
D='${dir}'
echo "sshd $*" >> "$D/log"
`,
  'ssh-keygen': `#!/bin/sh
D='${dir}'
[ "$1" = -Y ] && exec /usr/bin/ssh-keygen "$@"
echo "ssh-keygen $*" >> "$D/log"
`,
  // GY-3697: the user unit reads enabled and active unless the test writes unit-enabled or unit-active.
  systemctl: `#!/bin/sh
D='${dir}'
echo "systemctl $*" >> "$D/log"
case "$*" in *is-enabled*) cat "$D/unit-enabled" 2>/dev/null || echo enabled ;; *is-active*) cat "$D/unit-active" 2>/dev/null || echo active ;; esac
`,
  ufw: `#!/bin/sh
echo 'Status: inactive'
`,
  sleep: `#!/bin/sh
# The fixture host does not wait out the session bus.
exit 0
`,
  hostname: `#!/bin/sh
echo '${host.name}'
`,
  slirp4netns: `#!/bin/sh
[ "$1" = --version ] && echo "slirp4netns version v1.3.7 (stand-in)"
exit 0
`,
  sudo: `#!/bin/sh
D='${dir}'
full="$*"
[ "$1" = -n ] && shift
[ "$1" = -u ] && user="$2" && shift 2
while :; do case "$1" in *=*) export "$1"; shift ;; *) break ;; esac; done
export HOME="$D/home/$user" USER="$user" LOGNAME="$user" FAKE_SSH_USER="$user"
printf 'sudo %s\\n' "$(printf %s "$full" | tr '\\n' ' ')" >> "$D/log"
${host.confineUser ? 'exec python3 -I -B "$D/standins/landlock-run" "$D" "$HOME" "$@"' : 'exec "$@"'}
`,
  // GY-3419: a host without the rootless tools installs no setuptool stand-in; the curl stand-in
  // that serves the downloads is added by runPrepareScript with its serve directory.
  ...(host.rootlessExtrasMissing ? {} : { 'dockerd-rootless-setuptool.sh': `#!/bin/sh
D='${dir}'
[ "$1" = install ] || exit 0
mkdir -p "$HOME/bin" "$D$XDG_RUNTIME_DIR"
: > "$D$XDG_RUNTIME_DIR/docker.sock"
# GY-3412's shim names its socket by the real uid (os.getuid), which in the fixture is the test
# process's, not gy-compute's 1001: the socket exists for both, as one user's own rootless socket.
mkdir -p "$D/run/user/${uid}"
: > "$D/run/user/${uid}/docker.sock"
cp "$D/standins/rootless-docker-template" "$HOME/bin/docker"
/usr/bin/chmod 755 "$HOME/bin/docker"
echo "dockerd-rootless-setuptool.sh install for $USER at $XDG_RUNTIME_DIR/docker.sock" >> "$D/log"
` }),
});

/** GY-3879: run argv[3:] able to write only beneath the user's home, the host's run directory and log, and /dev (Landlock ABI 3+). */
const landlockRun = `import ctypes, os, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
dirs, files = 2 | 16 | 32 | 64 | 128 | 256 | 512 | 1024 | 2048 | 4096 | 8192 | 16384, 2 | 16384
ruleset = libc.syscall(444, struct.pack('Q', dirs), 8, 0)
assert ruleset >= 0, os.strerror(ctypes.get_errno())
for path, access in ((sys.argv[2], dirs), (os.path.join(sys.argv[1], 'run'), dirs), ('/dev', dirs), (os.path.join(sys.argv[1], 'log'), files)):
    if os.path.exists(path):
        fd = os.open(path, os.O_PATH)
        assert libc.syscall(445, ruleset, 1, struct.pack('=Qi', access, fd), 0) == 0, os.strerror(ctypes.get_errno())
        os.close(fd)
assert libc.prctl(38, 1, 0, 0, 0) == 0 and libc.syscall(446, ruleset, 0) == 0, os.strerror(ctypes.get_errno())
os.execvp(sys.argv[3], sys.argv[3:])
`;

/** GY-3419: the fixture's answer to the downloads the printed script makes when the host lacks the rootless tools. */
const slirpFixture = `#!/bin/sh
[ "$1" = --version ] && echo "slirp4netns version v1.3.7 (fixture)"
exit 0
`;
const rootlessKitFixture = `#!/bin/sh
[ "$1" = --version ] && echo "rootlesskit version 0.17.0 (fixture)"
exit 0
`;
/** The `curl` stand-in: records every URL and serves the fixture extras tarball, slirp4netns binary and checksums. */
const curlStandIn = (host: string, serve: string) => `#!/bin/sh
for last; do :; done
out= prev=
for arg in "$@"; do [ "$prev" = -o ] && out="$arg"; prev="$arg"; done
echo "curl $last" >> ${JSON.stringify(join(host, 'log'))}
case "$last" in
  */docker-rootless-extras-*.tgz) cat ${JSON.stringify(join(serve, 'docker-rootless-extras.tgz'))} > "$out" ;;
  */slirp4netns-*) cat ${JSON.stringify(join(serve, 'slirp4netns'))} > "$out" ;;
  */SHA256SUMS) cat ${JSON.stringify(join(serve, 'SHA256SUMS'))} > "$out" ;;
  *) echo "curl: (6) Could not resolve host: ${'$'}{last#https://}" >&2; exit 6 ;;
esac
`;

/** Build the fixture downloads a host without the rootless tools is served. */
async function buildServeDirectory(dir: string, host: FakeHost) {
  const serve = join(dir, 'serve'), staging = join(serve, 'staging', 'docker-rootless-extras');
  await mkdir(staging, { recursive: true });
  // The setuptool the tarball carries behaves exactly as the installed stand-in does.
  await executable(join(staging, 'dockerd-rootless-setuptool.sh'), `#!/bin/sh
D='${dir}'
[ "$1" = install ] || exit 0
mkdir -p "$HOME/bin" "$D$XDG_RUNTIME_DIR"
: > "$D$XDG_RUNTIME_DIR/docker.sock"
mkdir -p "$D/run/user/${uid}"
: > "$D/run/user/${uid}/docker.sock"
cp "$D/standins/rootless-docker-template" "$HOME/bin/docker"
/usr/bin/chmod 755 "$HOME/bin/docker"
echo "dockerd-rootless-setuptool.sh install for $USER at $XDG_RUNTIME_DIR/docker.sock" >> "$D/log"
`);
  await executable(join(staging, 'dockerd-rootless.sh'), '#!/bin/sh\nexec dockerd "$@"\n');
  await executable(join(staging, 'rootlesskit'), rootlessKitFixture);
  await executable(join(serve, 'slirp4netns'), slirpFixture);
  execFileSync('tar', ['czf', join(serve, 'docker-rootless-extras.tgz'), '-C', join(serve, 'staging'), 'docker-rootless-extras']);
  const sum = execFileSync('sha256sum', [join(serve, 'slirp4netns')], { encoding: 'utf8' }).split(/\s+/)[0]!;
  await writeFile(join(serve, 'SHA256SUMS'), `${host.tamperSlirpChecksum ? `0${sum}` : sum}  slirp4netns-${execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim()}\n`);
  return serve;
}

/** The host's fixture root: etc, usr-local-bin and the privileged stand-ins. */
async function setupHostRoot(host: FakeHost, dir: string) {
  await Promise.all(['etc/ssh', 'etc/systemd/system', 'usr-local-bin', 'standins', 'run'].map(part => mkdir(join(dir, part), { recursive: true })));
  await Promise.all([
    writeFile(join(dir, 'etc', 'passwd'), 'root:x:0:0:root:/root:/bin/sh\n'),
    writeFile(join(dir, 'etc', 'group'), 'root:x:0:\n'),
    writeFile(join(dir, 'etc', 'subuid'), ''),
    writeFile(join(dir, 'etc', 'subgid'), ''),
    writeFile(join(dir, 'standins', 'rootless-docker-template'), rootlessDockerTemplate(dir)),
  ]);
  const entries = standins(dir, host);
  if (host.rootlessExtrasMissing) Object.assign(entries, { curl: curlStandIn(dir, await buildServeDirectory(dir, host)) });
  await Promise.all(Object.entries(entries).map(([name, text]) => executable(join(dir, 'standins', name), text)));
}

/** The one rewrite of a prepare script: the test is not root, so the shim's /usr/local/bin and the files it writes under /etc/ssh and /etc/systemd/system land inside the fixture. */
const fixturePaths = (script: string, dir: string, host: FakeHost) => {
  const rewritten = script.replaceAll('/usr/local/bin/graphyard-host-shim', join(dir, 'usr-local-bin', 'graphyard-host-shim'))
    .replaceAll('/etc/ssh/', `${dir}/etc/ssh/`).replaceAll('/etc/systemd/system/', `${dir}/etc/systemd/system/`);
  return host.hwmon === false ? rewritten.replaceAll('/sys/class/hwmon', join(dir, 'hwmon')) : rewritten;
};

/** Run the printed script itself against the stand-in host: gy-compute, linger, subuid, shim, key, rootless Docker. */
async function runPrepareScript(host: FakeHost, dir: string, install: PrepareInstall = {}) {
  await setupHostRoot(host, dir);
  // Every line but the fixture paths runs exactly as printed.
  const script = fixturePaths(hostPrepareScript(install.publicKey ?? fixturePublicKey, install.shim), dir, host);
  const file = join(dir, 'prepare.sh');
  await writeFile(file, script);
  const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('sh', [file], { env: { ...process.env, PATH: `${join(dir, 'standins')}:${process.env.PATH}` } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(install.input ?? '');
  });
  if (result.status !== 0) throw new Error(`the script host prepare prints failed on the stand-in host ${host.name}: ${result.stderr || result.stdout}`);
  return result.stdout;
}

export interface FakeHosts {
  root: string;
  /** First on a caller's PATH: the fake `ssh`, and this machine's own Docker. */
  bin: string;
  publicKey: string;
  /** The fixture root of one host: its etc, usr-local-bin, homes, run and the log of privileged calls. */
  host: (name: string) => string;
  home: (name: string, user?: string) => string;
  /** What running the printed script printed on that host. */
  prepareOutput: (name: string) => string;
  /** Run the printed script on a prepared host again (GY-3419), or another install's (GY-3688): what it printed this time. */
  prepare: (name: string, install?: PrepareInstall) => Promise<string>;
}

export async function fakeHosts(label: string, hosts: FakeHost[]): Promise<FakeHosts> {
  const root = await temporaryDirectory(label), bin = join(root, 'bin');
  await mkdir(bin);
  // This machine answers with the same stand-in Docker.
  await executable(join(bin, 'docker'), systemDocker);
  const outputs = new Map<string, string>();
  const byName = new Map(hosts.map(host => [host.name, host]));
  for (const host of hosts) {
    const dir = join(root, 'hosts', host.name);
    if (host.owner) {
      await setupHostRoot(host, dir);
      const home = join(dir, 'home', ownerLogin);
      await mkdir(join(home, '.ssh'), { recursive: true });
      await writeFile(join(home, '.ssh', 'authorized_keys'), `${host.authorizedKey ?? fixturePublicKey}\n`);
      if (host.hwmon === false) await writeFile(join(dir, 'no-hwmon'), '');
      continue;
    }
    if (host.unrestricted) {
      const home = join(dir, 'home', 'vish');
      await mkdir(join(home, '.ssh'), { recursive: true });
      await mkdir(join(dir, 'standins'), { recursive: true });
      await executable(join(dir, 'standins', 'sudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n');
      await writeFile(join(home, '.ssh', 'authorized_keys'), `${host.authorizedKey ?? fixturePublicKey}\n`);
      continue;
    }
    outputs.set(host.name, await runPrepareScript(host, dir, host.authorizedKey ? { publicKey: host.authorizedKey } : {}));
    if (host.root) {
      const home = join(dir, 'home', 'root');
      await mkdir(join(home, 'bin'), { recursive: true }); await mkdir(join(home, '.ssh'), { recursive: true });
      await executable(join(home, 'bin', 'docker'), systemDocker);
      await writeFile(join(home, '.ssh', 'authorized_keys'), `${restrictLine()}\n`);
    }
    if (host.dockerGroup) await writeFile(join(dir, 'etc', 'group'), `${await readFile(join(dir, 'etc', 'group'))}docker:x:998:${hostUser}\n`);
    if (host.tailscale) await writeFile(join(dir, 'tailscale-ssh'), '');
    if (host.docker === false) await writeFile(join(dir, 'home', hostUser, 'bin', 'docker'), '#!/bin/sh\nexit 1\n');
  }
  await executable(join(bin, 'ssh'), `#!/bin/sh
G= port= target= last= identities=
while [ $# -gt 0 ]; do
  case "$1" in
    -G) G=1 ;;
    -p) port="$2"; shift ;;
    -i) identities="\${identities}\${identities:+
}$2"; shift ;;
    -o|-F) shift ;;
    -t) ;;
    *) if [ -z "$target" ]; then target="$1"; else last="$1"; fi ;;
  esac
  shift
done
case "$target" in
  *@*) user="\${target%@*}"; host="\${target#*@}" ;;
  *) user=$(/usr/bin/id -un); host="$target"
     eval "$(awk -v a="$target" '$1 == "Host" { on = ($2 == a) } on && $1 == "HostName" { print "host=" $2 } on && $1 == "User" { print "user=" $2 } on && $1 == "Port" { print "cport=" $2 }' "$HOME/.ssh/config" 2>/dev/null)"
     port="\${port:-$cport}" ;;
esac
port="\${port:-22}"
if [ -n "$G" ]; then printf 'user %s\\nhostname %s\\nport %s\\n' "$user" "$host" "$port"; exit 0; fi
dir="${root}/hosts/$host"
refused() { echo "ssh: connect to host $host port $port: Connection refused" >&2; exit 255; }
[ -d "$dir" ] || refused
if [ "$port" = 22 ] && [ -f "$dir/tailscale-ssh" ]; then
  # Tailscale SSH, auth none: any account gets a plain shell, authorized_keys and the shim ignored.
  cd "$dir" && exec sh -c "$last"
fi
home="$dir/home/$user"; keys="$home/.ssh/authorized_keys"; force=
if [ "$port" != 22 ]; then
  conf="$dir/etc/ssh/sshd_graphyard_config"
  /usr/bin/grep -qx "Port $port" "$conf" 2>/dev/null || refused
  /usr/bin/grep -qx "AllowUsers $user" "$conf" || { echo "$user@$host: Permission denied (publickey)." >&2; exit 255; }
  force=$(sed -n 's/^ForceCommand //p' "$conf")
fi
# The caller's key (GY-3688: FAKE_SSH_KEY names another install's; GY-4302/GY-4321: FAKE_CHECK_KEY=1 verifies offered -i identities in order, falling back to default ~/.ssh/id_* only when no -i was passed, as OpenSSH does) picks its own line, as sshd does.
if [ -n "$FAKE_CHECK_KEY" ]; then
  line=
  if [ -z "$identities" ]; then
    for name in id_ed25519 id_ecdsa id_rsa id_ed25519_sk id_ecdsa_sk; do
      [ -r "$HOME/.ssh/$name" ] && identities="\${identities}\${identities:+
}$HOME/.ssh/$name"
    done
  fi
  OLD_IFS="$IFS"
  IFS='
'
  for identity in $identities; do
    [ -r "$identity" ] || continue
    offered=$(ssh-keygen -y -f "$identity" 2>/dev/null | awk '{print $1 " " $2}')
    [ -n "$offered" ] || continue
    line=$(/usr/bin/grep -F "$offered" "$keys" 2>/dev/null | head -n 1)
    [ -n "$line" ] && break
  done
  IFS="$OLD_IFS"
else
  line=$(/usr/bin/grep -F "\${FAKE_SSH_KEY:-${fixturePublicKey}}" "$keys" 2>/dev/null | head -n 1)
fi
if [ -z "$line" ]; then echo "$user@$host: Permission denied (publickey)." >&2; exit 255; fi
cd "$home" || exit 255
case "$line" in 'restrict,command="'*) force=$(printf %s "$line" | sed 's/^restrict,command="\\([^"]*\\)".*/\\1/') ;; esac
HOME="$home"; export HOME
if [ -n "$force" ]; then
  export FAKE_SSH_USER="$user"
  PATH="$home/bin:$dir/usr-local-bin:$dir/standins:/usr/bin:/bin"
  # sshd runs the forced command, arguments and all, through the user's shell.
  export SSH_ORIGINAL_COMMAND="$last"
  exec sh -c "$force"
fi
PATH="$home/bin:/usr/bin:/bin"
# GY-3834: the owner's login on an unprepared host: its sudo and privileged tools are the stand-ins, its paths the fixture's.
if [ "$user" = ${ownerLogin} ] && [ -d "$dir/standins" ]; then
  PATH="$dir/standins:$PATH"
  last=$(printf '%s' "$last" | sed "s#/usr/local/bin/graphyard-host-shim#$dir/usr-local-bin/graphyard-host-shim#g; s#/etc/ssh/#$dir/etc/ssh/#g; s#/etc/systemd/system/#$dir/etc/systemd/system/#g")
  [ -f "$dir/no-hwmon" ] && last=$(printf '%s' "$last" | sed "s#/sys/class/hwmon#$dir/hwmon#g")
fi
exec sh -c "$last"
`);
  // GY-4009: each host answers with its own host key (from its fixture name), whatever name reaches it, on a port it listens on.
  await executable(join(bin, 'ssh-keyscan'), `#!/bin/sh
port=22
while [ $# -gt 0 ]; do case "$1" in -p) port="$2"; shift ;; -T) shift ;; *) host="$1" ;; esac; shift; done
dir="${root}/hosts/$host"
[ "$port" = 22 ] || /usr/bin/grep -qx "Port $port" "$dir/etc/ssh/sshd_graphyard_config" 2>/dev/null || exit 0
[ -d "$dir" ] && printf '%s ssh-ed25519 %s\\n' "$host" "$(printf %s "$host" | base64)"
exit 0
`);
  return { root, bin, publicKey: fixturePublicKey, host: (name: string) => join(root, 'hosts', name), home: (name: string, user = hostUser) => join(root, 'hosts', name, 'home', user), prepareOutput: (name: string) => outputs.get(name) ?? '',
    prepare: async (name: string, install?: PrepareInstall) => runPrepareScript(byName.get(name)!, join(root, 'hosts', name), install) };
}
