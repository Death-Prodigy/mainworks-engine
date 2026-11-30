// Concern: GY-3407 — the hosts Mainworks watches; merge trials send them test shards (GY-3412). A host lends
// compute and nothing else: a one-time sudo script (`host prepare` prints it; `host add` runs it) creates the
// unprivileged gy-compute user (not in the docker group) with linger and rootless Docker, and lets this
// machine's key run only graphyard-host-shim-DIGEST (restrict,command=…: no shell, pty or forwarding). The shim
// answers fixed verbs (src/host-shim.ts). `mainworks host add USER@HOST` refuses a key
// that opens a plain shell, root and a docker-group user, then records the host in this machine's hosts
// file — the one host list. Each loop cycle probes every host — cores, hottest CPU sensor, steal and the
// trial containers running now — this machine first; a host that does not answer reads away.
// GY-3440: where port 22 is Tailscale SSH (it ignores authorized_keys and so the shim), prepare adds a
// second OpenSSH for gy-compute only on port 2222; host add takes USER@HOST:PORT or an ssh-config alias
// and reports whether the operator's own account logs into that host unattended on port 22.
// GY-3834: `host add OWNER@HOST` in a terminal runs that script over its own SSH session with sudo, then
// records gy-compute@HOST; `host share` lets an enrolled coordinator bind another install's key to the
// same helper (the shim's share verb), so a second install needs no root there.
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, hostname, userInfo } from 'node:os';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { atomicPrivateWrite } from './private-file.js';
import { standardConfigPair } from './install/layout.js';
import { configHome } from './install/secrets.js';
import { setting } from './setting.js';
import { cpuSensorNames, trialHotCelsius } from './merge-writer/trial-load.js';
import { cpuStatTotals, stealPercent } from './daemon/cpu-pressure.js';
import { cpuSysfs, hasSharedTrialSlots, hostProbeScript, hostShimDigest, hostShimScript, hostShimScriptWithSigner, missingHelperVerbs, missingTrialVerbs, probeShimVerbs, supportsNetworkedE2e, trialVerbs } from './host-shim.js';
import { trialAppArmorProfilePath, trialAppArmorProfileText } from './merge-writer/trial-apparmor.js';
import { shellQuote } from './install/transport.js';
import { machineName, mergeFactories } from './model/machine-load.js';
import { isMissingSignersUpdateError } from './model/loop-presence.js';

/** GY-4010: this install's share on a shared compute host, reported by its helper when ~/.graphyard/shares.json exists. */
export interface HostShareProbe {
  install: string;
  shards: number; shardsTotal: number; shardsUsed: number; shardsOthers: number;
  containers: number; containersTotal: number; containersUsed: number;
  sessions: number; sessionsTotal: number; sessionsUsed: number; sessionsOthers: number;
}
/** `sessions` (GY-3405): how many agent sessions the host takes at once; absent or 0, it takes test shards only. `login` (GY-3836): the owner's USER@HOST login the host was added with. `factories` (GY-4245): factories using this build machine. `hotCelsius` (GY-4255): optional per-host heat limit override in °C. */
export interface HostRecord { target: string; addedAt: string; sessions?: number; login?: string; factory?: string; factories?: string[]; hotCelsius?: number }
/** GY-3517: `at` is when this probe read the host; `update` marks one away only because its shim lacks a trial verb. */
export interface HostReading { sessionCooldown?: SessionCooldown; /** GY-4160: benched after a missing-image or pull-denied fault. */ bench?: HostBench; /** GY-4062: why a host opened to sessions takes none while its helper lacks run-session; it keeps taking test shards. */ takesNone?: string; host: string; local?: boolean; at?: string; away: boolean; /** GY-3601: when an away host stopped answering. */ since?: string; update?: boolean; /** GY-3780: why it did not take this release's helper; GY-3896: when, so the loop retries at most hourly. */ updateError?: string; updateFailedAt?: string; /** GY-3744: its helper's digest is not this release's. */ older?: boolean; /** GY-4150: its helper still counts trial slots per install instead of in gy-compute's shared pool. */ perInstallPool?: boolean; /** GY-4140: its helper has no run-e2e, so e2e cases run on this machine; it keeps taking test shards. */ e2eLocal?: boolean; /** GY-3891: updated through update-shim:1 without sudo; the root-installed helper is still the previous one. */ migrated?: boolean; /** GY-3836: the owner's login target (`USER@HOST`) for hints. */ login?: string; /** GY-4245: factories using this build machine. */ factories?: string[]; reason?: string; cores: number | null; celsius: number | null; /** GY-4255: this machine's heat limit in °C (from its CPU sensor or host-list override). */ limit?: number; /** GY-4255: the CPU sensor name and label the probe read. */ sensor?: string; steal: number | null; runs: number | null; /** GY-3528: cores busy (the 1-minute load). */ busy?: number | null; /** GY-4008: turbo or boost is off; absent on a CPU with neither. */ turboOff?: boolean; stat?: { total: number; steal: number } | null; /** GY-4010: this install's share on the host when shares.json is present. */ share?: HostShareProbe | null }

/**
 * GY-4243: one machine directory per owner, shared by every factory on this machine whether under
 * ~/.config/mainworks or ~/.config/graphyard (or MAINWORKS_CLUSTER_HOME across machines).
 */
export function ownerMachineDirectory(home?: string): string {
  if (!home) {
    const cluster = setting('CLUSTER_HOME');
    if (cluster) return resolve(cluster);
  }
  const base = home ? resolve(home) : configHome();
  const pair = standardConfigPair(base);
  if (pair) {
    const legacy = join(pair.legacy, 'machine');
    const mainworks = join(pair.mainworks, 'machine');
    if (existsSync(join(legacy, 'hosts.json')) || existsSync(join(legacy, 'helper-signing-key'))) return legacy;
    if (existsSync(join(mainworks, 'hosts.json')) || existsSync(join(mainworks, 'helper-signing-key'))) return mainworks;
    return mainworks;
  }
  return join(base, 'machine');
}
/** Machine-wide, beside the machine-share link (team-access.ts): every factory of this owner reads the same hosts. */
export const hostsFile = (home?: string) => join(ownerMachineDirectory(home), 'hosts.json');
/** GY-3698: compute host keys live beside hosts.json in the owner machine folder, so a confined master with no ~/.ssh records and verifies them. */
export const hostKnownHostsFile = (home?: string) => join(ownerMachineDirectory(home), 'known_hosts');
/** Session placement failures survive CLI exits and coordinator restarts, without changing shard readiness. */
export interface SessionCooldown { reason: string; until: string }
const sessionCooldownFile = (target: string, file = hostsFile()) => join(dirname(file), `session-cooldown-${createHash('sha256').update(target).digest('hex')}.json`);
export async function sessionCooldown(target: string, file?: string): Promise<SessionCooldown | null> {
  const cooldown = JSON.parse(await readFile(sessionCooldownFile(target, file), 'utf8').catch(() => 'null')) as SessionCooldown | null;
  return cooldown && Date.parse(cooldown.until) > Date.now() ? cooldown : null;
}
export async function coolSessionHost(target: string, reason: string, file?: string): Promise<void> {
  const path = sessionCooldownFile(target, file);
  await mkdir(dirname(path), { recursive: true });
  await atomicPrivateWrite(path, { reason: reason.slice(-500), until: new Date(Date.now() + 30 * 60_000).toISOString() });
}
/** GY-4160: a host benched after a missing-image or pull-denied fault, until its cooldown expires or is cleared. */
export interface HostBench { reason: string; image?: string; until: string }
export const hostBenchMs = 30 * 60_000;
/** GY-4160: the bench key of the Lead machine itself. */
export const localBenchKey = 'local';
const hostBenchFile = (target: string, file = hostsFile()) => join(dirname(file), `host-bench-${createHash('sha256').update(target).digest('hex')}.json`);
export async function hostBench(target: string, file?: string): Promise<HostBench | null> {
  const bench = JSON.parse(await readFile(hostBenchFile(target, file), 'utf8').catch(() => 'null')) as HostBench | null;
  return bench && Date.parse(bench.until) > Date.now() ? bench : null;
}
export async function benchHost(target: string, reason: string, options: { image?: string; file?: string; durationMs?: number } = {}): Promise<HostBench> {
  const path = hostBenchFile(target, options.file);
  await mkdir(dirname(path), { recursive: true });
  const record: HostBench = {
    reason: reason.replace(/\s+/g, ' ').trim().slice(0, 300),
    ...(options.image ? { image: options.image } : {}),
    until: new Date(Date.now() + (options.durationMs ?? hostBenchMs)).toISOString(),
  };
  await atomicPrivateWrite(path, record);
  return record;
}
/** SSH options that pin compute host keys to the machine folder with accept-new. */
const hostKeySshOptions = (knownHosts = hostKnownHostsFile()) => ['-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new'];
/** USER@HOST, USER@HOST:PORT, or an ssh-config alias. */
const hostTargetPattern = /^(?:[a-z_][a-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?|[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const computePort = 2222;
export const hostUser = 'gy-compute';

export const parseHostRecords = (text: string): HostRecord[] => {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is HostRecord => typeof entry?.target === 'string') : [];
  } catch { return []; }
};
export function deduplicateHostRecords(records: HostRecord[]): HostRecord[] {
  // GY-4243, GY-4245: deduplicate across sibling config homes and group entries for the same build machine, merging factories.
  const byMachine = new Map<string, HostRecord>();
  for (const entry of records) {
    const key = machineName(entry.target);
    const factories = mergeFactories(entry.factory, entry.factories);
    const prev = byMachine.get(key);
    if (!prev) {
      const { factory: _factory, factories: _factories, ...rest } = entry;
      byMachine.set(key, { ...rest, ...(factories.length ? { factories } : {}) });
    } else {
      const sessions = prev.sessions ?? entry.sessions;
      const login = prev.login ?? entry.login;
      const hotCelsius = prev.hotCelsius ?? entry.hotCelsius;
      const merged = mergeFactories(prev.factories, factories);
      byMachine.set(key, { ...prev, ...(sessions !== undefined ? { sessions } : {}), ...(login ? { login } : {}), ...(hotCelsius !== undefined ? { hotCelsius } : {}), ...(merged.length ? { factories: merged } : {}) });
    }
  }
  return [...byMachine.values()];
}
function siblingHostsFile(file: string): string | null {
  const resolved = resolve(file);
  if (basename(dirname(resolved)) !== 'machine') return null;
  const pair = standardConfigPair(dirname(dirname(resolved)));
  if (!pair) return null;
  const sibling = join(dirname(dirname(resolved)) === pair.mainworks ? pair.legacy : pair.mainworks, 'machine', basename(resolved));
  return sibling !== resolved ? sibling : null;
}
export async function readHosts(file = hostsFile()): Promise<HostRecord[]> {
  const resolved = resolve(file);
  const sibling = siblingHostsFile(resolved);
  const files = sibling && existsSync(sibling) ? [resolved, sibling] : [resolved];
  const lists = await Promise.all(files.map(path => readFile(path, 'utf8').then(parseHostRecords, () => [])));
  return deduplicateHostRecords(lists.flat());
}
const writeHosts = async (file: string, hosts: HostRecord[]) => {
  const payload = JSON.stringify(deduplicateHostRecords(hosts), null, 2) + '\n';
  if (!existsSync(dirname(file))) await mkdir(dirname(file), { recursive: true });
  await writeFile(file, payload);
  const sibling = siblingHostsFile(file);
  if (sibling && existsSync(sibling)) await writeFile(sibling, payload);
};
const removedHostsFile = (file = hostsFile()) => join(dirname(file), 'hosts-removed.json');
const parseRemovedTargets = (text: string): string[] => {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
};
async function readRemovedHosts(file = hostsFile()): Promise<Set<string>> {
  const resolved = resolve(removedHostsFile(file));
  const sibling = siblingHostsFile(resolved);
  const files = sibling && existsSync(sibling) ? [resolved, sibling] : [resolved];
  const lists = await Promise.all(files.map(path => readFile(path, 'utf8').then(parseRemovedTargets, () => [])));
  return new Set(lists.flat());
}
async function writeRemovedHosts(file: string, targets: Iterable<string>) {
  const path = removedHostsFile(file);
  const payload = JSON.stringify([...new Set(targets)].sort(), null, 2) + '\n';
  if (!existsSync(dirname(path))) await mkdir(dirname(path), { recursive: true });
  await writeFile(path, payload);
  const sibling = siblingHostsFile(path);
  if (sibling && existsSync(sibling)) await writeFile(sibling, payload);
}

/** GY-3879, GY-4243: the key this owner signs helper updates with, beside hosts.json; never the SSH login key, so the login alone runs only the helper. */
export const helperSigningKeyFile = (home?: string) => join(ownerMachineDirectory(home), 'helper-signing-key');
/** GY-4302: cached tailnet hostname -> IP map written by the unconfined loop and bind-mounted read-only into confined Lead sessions where /run/tailscale is hidden. */
export const tailnetPeersFile = (home?: string) => join(ownerMachineDirectory(home), 'tailnet-peers.json');
/** GY-4302: offer the helper signing key alongside default/agent SSH identities whenever it exists, so confined Lead sessions (where ~/.ssh is masked) and the unconfined loop both authenticate with the key authorized by localPublicKey(). */
export const sshIdentityArgs = (config?: string): string[] => {
  const signingKey = helperSigningKeyFile(config);
  return existsSync(signingKey) ? ['-i', signingKey] : [];
};
/** The signing key's public half (TYPE BODY), read from the key, which is created on first use. */
export function helperSigner(home?: string) {
  const file = helperSigningKeyFile(home);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    // GY-3945: processes creating the key together (a trial's fresh home, the suite's parallel files) each make a
    // pair beside it. Linking the private half in keeps the first pair and fails with EEXIST for the rest, who read
    // that one; ssh-keygen writing here directly refused the key that landed under it.
    const pair = mkdtempSync(join(dirname(file), '.helper-signing-key-'));
    try {
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'mainworks-helper', '-f', join(pair, 'key')], { stdio: 'ignore' });
      try { linkSync(join(pair, 'key'), file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    } finally { rmSync(pair, { recursive: true, force: true }); }
  }
  return execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/).slice(0, 2).join(' ');
}
/** An SSH signature of `text` the host's helper verifies against the signers prepare recorded there. */
const signHelper = (text: string, home?: string) => execFileSync('ssh-keygen', ['-Y', 'sign', '-q', '-f', helperSigningKeyFile(home), '-n', 'mainworks-helper'], { input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });

/** GY-3419, GY-3879: run as gy-compute with its home and the host's Docker version: fetch the static rootless extras and slirp4netns into that home unless a copy is there, and print the setup tool's path. */
const fetchRootlessExtras = String.raw`set -eu
home=$1 version=$2 dir="$1/.graphyard/rootless/docker-rootless-extras"
if [ -x "$dir/dockerd-rootless-setuptool.sh" ] && [ -x "$dir/slirp4netns" ]; then echo "$dir/dockerd-rootless-setuptool.sh"; exit 0; fi
command -v curl >/dev/null || { echo "Install curl, then run this again." >&2; exit 1; }
[ -n "$version" ] || { echo "docker --version answered no version: install Docker, then run this again." >&2; exit 1; }
arch=$(uname -m)
case "$arch" in x86_64|aarch64) ;; *) echo "No static Docker rootless extras for $arch: install dockerd-rootless-setuptool.sh and slirp4netns, then run this again." >&2; exit 1 ;; esac
slirp=v1.3.7
mkdir -p "$dir"
echo "Fetching Docker rootless extras $version and slirp4netns $slirp into gy-compute's home..." >&2
rm -f "$home/.graphyard/rootless/extras-$version.tgz" "$dir/slirp4netns-$arch" "$dir/SHA256SUMS"
curl -fsSL --retry 3 -o "$home/.graphyard/rootless/extras-$version.tgz" "https://download.docker.com/linux/static/stable/$arch/docker-rootless-extras-$version.tgz"
tar -xzf "$home/.graphyard/rootless/extras-$version.tgz" -C "$home/.graphyard/rootless"
curl -fsSL --retry 3 -o "$dir/slirp4netns-$arch" "https://github.com/rootless-containers/slirp4netns/releases/download/$slirp/slirp4netns-$arch"
curl -fsSL --retry 3 -o "$dir/SHA256SUMS" "https://github.com/rootless-containers/slirp4netns/releases/download/$slirp/SHA256SUMS"
grep "slirp4netns-$arch\$" "$dir/SHA256SUMS" | (cd "$dir" && sha256sum -c - >&2) || { echo "The fetched slirp4netns did not verify." >&2; exit 1; }
chmod 755 "$dir/slirp4netns-$arch"; ln -sfn "slirp4netns-$arch" "$dir/slirp4netns"
for tool in dockerd-rootless-setuptool.sh dockerd-rootless.sh rootlesskit; do
  [ -x "$dir/$tool" ] || { echo "The fetched Docker rootless extras lack $tool." >&2; exit 1; }
done
"$dir/rootlesskit" --version >/dev/null && "$dir/slirp4netns" --version >/dev/null || { echo "The fetched rootless tools do not run on $arch." >&2; exit 1; }
echo "$dir/dockerd-rootless-setuptool.sh"
`;

/**
 * The one-time script `host prepare` prints, for the host's owner to run with sudo. GY-3688: one host
 * serves several installs, so the helper is named by its digest, this machine's key is appended beside
 * the others bound to that helper, and helpers no key names are removed.
 */
export function hostPrepareScript(publicKey: string, shim = { script: hostShimScript, digest: hostShimDigest }, signer = helperSigner()) {
  const helper = `graphyard-host-shim-${shim.digest}`;
  const [type, body] = publicKey.trim().split(/\s+/);
  return `#!/bin/sh
# Run once on the host with: sudo sh prepare.sh
# Creates ${hostUser}: no sudo, not in the docker group, its own rootless Docker. This machine's key
# may only run graphyard-host-shim as ${hostUser}: no shell, pty, port or agent forwarding.
set -eu
user=${hostUser}
target="$user@$(hostname)"
command -v python3 >/dev/null && command -v git >/dev/null || { echo "Install python3 and git, then run this again." >&2; exit 1; }
id "$user" >/dev/null 2>&1 || useradd --create-home --shell /bin/sh "$user"
gpasswd -d "$user" docker >/dev/null 2>&1 || true
grep -q "^$user:" /etc/subuid || usermod --add-subuids 300000-365535 --add-subgids 300000-365535 "$user"
loginctl enable-linger "$user"
# Shards start nested sandboxes; where the host enforces AppArmor, Docker runs them under this profile (GY-3549).
if [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ]; then
  printf %s ${shellQuote(trialAppArmorProfileText)} > ${trialAppArmorProfilePath} && apparmor_parser -r -W ${trialAppArmorProfilePath}
fi
cat > /usr/local/bin/${helper} <<'GRAPHYARD_SHIM'
${shim.script}GRAPHYARD_SHIM
chmod 755 /usr/local/bin/${helper}
# Helper updates this machine signs are the only ones the helper takes (GY-3879).
signers=/etc/ssh/graphyard_helper_signers
signer=${shellQuote(`mainworks-helper namespaces="mainworks-helper" ${signer}`)}
touch "$signers"; grep -qxF "$signer" "$signers" || echo "$signer" >> "$signers"; chmod 644 "$signers"
home=$(getent passwd "$user" | cut -d: -f6)
# Everything under $user's home is read and written as $user, never as root (GY-3879): a link planted there reaches only what $user may.
as_home() { sudo -u "$user" "$@"; }
# This machine's key, bound to its own helper, beside other installs' keys: only its own older line is replaced.
keys="$home/.ssh/authorized_keys"
line=${shellQuote(`restrict,command="${helper}" ${publicKey.trim()}`)}
as_home sh -c 'umask 077; mkdir -p "$1/.ssh"; chmod 700 "$1/.ssh"; keys="$1/.ssh/authorized_keys"; touch "$keys"
grep -qxF "$2" "$keys" || { rm -f "$keys.new"; { grep -vF "$3" "$keys" || true; echo "$2"; } > "$keys.new"; mv "$keys.new" "$keys"; }
chmod 600 "$keys"' sh "$home" "$line" ${shellQuote(` ${type} ${body}`)}
# Helpers no key names are left from older releases: remove them. A shared key names its helper followed by --home (GY-3834).
named=$(as_home cat "$keys")
for helper in /usr/local/bin/graphyard-host-shim*; do
  [ -e "$helper" ] || continue
  printf '%s\n' "$named" | grep -qF -e "command=\\"\${helper##*/}\\"" -e "command=\\"\${helper##*/} " || rm -f "$helper"
done
# The helper just installed runs, not an update it took earlier.
as_home sh -c 'mkdir -p "$1/.graphyard"; rm -f "$1/.graphyard/shims/$2-"*' sh "$home" ${helper}
uid=$(id -u "$user")
# Rootless Docker for $user (GY-3419): the host's own extras when both tools are installed, else the
# static rootless extras for the host's reported Docker version plus a static slirp4netns fetched
# into $user's home, as $user — nothing is fetched when a copy is already there. The setup tool writes the
# daemon's unit with its own directory first on PATH, so the fetched rootlesskit and slirp4netns are
# the ones the daemon runs.
if command -v dockerd-rootless-setuptool.sh >/dev/null && command -v slirp4netns >/dev/null; then
  setuptool=$(command -v dockerd-rootless-setuptool.sh)
else
  version=\$(docker --version 2>/dev/null | sed -n 's/^Docker version \\([0-9][0-9.]*\\).*/\\1/p')
  setuptool=$(as_home sh -c ${shellQuote(fetchRootlessExtras)} sh "$home" "$version")
fi
# The setup tool runs the docker beside it (GY-3697): where docker lives elsewhere, link it there.
tooldir=$(dirname "$setuptool")
in_tooldir() { case "$tooldir" in "$home"/*) as_home "$@" ;; *) "$@" ;; esac; }
if ! in_tooldir test -x "$tooldir/docker"; then
  docker=$(command -v docker) || { echo "Install Docker, then run this again." >&2; exit 1; }
  in_tooldir ln -sfn "$docker" "$tooldir/docker"
fi
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -S "/run/user/$uid/bus" ] && break; sleep 1; done
as_user() { sudo -u "$user" XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" PATH="$tooldir:$PATH" "$@"; }
as_user "$setuptool" install
# Docker must come back after a reboot: enable the user unit and check it.
as_user systemctl --user enable docker.service || true
enabled=$(as_user systemctl --user is-enabled docker.service || true)
active=$(as_user systemctl --user is-active docker.service || true)
[ "$enabled" = enabled ] || { echo "Docker for $user does not start at boot: docker.service is \${enabled:-unknown}. See journalctl --user -u docker.service as $user, then run this again." >&2; exit 1; }
[ "$active" = active ] || { echo "Docker for $user is not running: docker.service is \${active:-unknown}. See journalctl --user -u docker.service as $user, then run this again." >&2; exit 1; }
echo "Docker for $user: running and starts at boot"
# A check that declares Compose services runs whole on this host, so its rootless Docker needs the Compose plugin.
if sudo -u "$user" docker compose version >/dev/null 2>&1; then echo "Docker Compose plugin: found. Checks that declare Compose services can run here."
else echo "Docker Compose plugin: missing. This host's rootless Docker needs it to run checks that declare Compose services; install docker-compose-plugin and they run here. Test shards work without it."; fi
# GY-4008: shared builds run a compute machine hot; on the owner's word, a boot unit keeps turbo or boost off across reboots.
cpu=${cpuSysfs}
if [ -w "$cpu/intel_pstate/no_turbo" ]; then turbo="$cpu/intel_pstate/no_turbo" off=1 name=Turbo
elif [ -w "$cpu/cpufreq/boost" ]; then turbo="$cpu/cpufreq/boost" off=0 name=Boost
else turbo=; fi
if [ -n "$turbo" ] && [ -e /etc/systemd/system/mainworks-turbo-off.service ]; then echo "$name: kept off at every boot"
elif [ -n "$turbo" ]; then
  printf '%s comes back on at every reboot. Keep it off, so shared builds run cooler? [y/N] ' "$name"
  read -r answer || answer=
  case "$answer" in
    y|Y|yes|Yes|YES)
      cat > /etc/systemd/system/mainworks-turbo-off.service <<GRAPHYARD_UNIT
[Unit]
Description=Keep $name off (Mainworks compute)
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'echo $off > $turbo'
[Install]
WantedBy=multi-user.target
GRAPHYARD_UNIT
      systemctl daemon-reload
      systemctl enable --now mainworks-turbo-off
      echo "$name: off now and at every boot" ;;
    *) echo "$name: left as it is" ;;
  esac
fi
# Tailscale SSH on port 22 ignores authorized_keys, so the shim: give $user its own OpenSSH on port ${computePort}.
if tailscale debug prefs 2>/dev/null | grep -q '"RunSSH": *true'; then
  sshd=$(command -v sshd) || { echo "Install the OpenSSH server (sshd), then run this again." >&2; exit 1; }
  ssh-keygen -A
  cat > /etc/ssh/sshd_graphyard_config <<GRAPHYARD_SSHD
Port ${computePort}
AllowUsers $user
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowTcpForwarding no
AllowAgentForwarding no
AllowStreamLocalForwarding no
X11Forwarding no
PermitTunnel no
PermitTTY no
AcceptEnv MAINWORKS_SIGNERS
PidFile /run/graphyard-sshd.pid
GRAPHYARD_SSHD
  "$sshd" -t -f /etc/ssh/sshd_graphyard_config
  cat > /etc/systemd/system/graphyard-sshd.service <<GRAPHYARD_UNIT
[Unit]
Description=OpenSSH for $user only (Mainworks compute, port ${computePort})
After=network.target
[Service]
ExecStart=$sshd -D -f /etc/ssh/sshd_graphyard_config
Restart=always
[Install]
WantedBy=multi-user.target
GRAPHYARD_UNIT
  systemctl daemon-reload
  systemctl enable --now graphyard-sshd
  # An older prepare's config forced one helper for every key: restart so this config is the one serving.
  systemctl restart graphyard-sshd
  if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then ufw allow in on tailscale0 to any port ${computePort} proto tcp; fi
  target="$target:${computePort}"
  echo "Port 22 here is Tailscale SSH, which skips the shim. Tailnet check: in your tailnet policy, every ssh rule reaching this machine needs action check, never accept, so no account here logs in unattended. Mainworks reaches $user on port ${computePort}."
fi
echo "Ready. On the Mainworks machine run: mainworks host add $target"
`;
}

/** This machine's SSH public key, the one `host prepare` authorizes. Falls back to the owner's helper signing key inside a confined Lead session where ~/.ssh is masked (GY-4302). */
export async function localPublicKey(home = homedir()) {
  for (const name of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
    const key = await readFile(join(home, '.ssh', name), 'utf8').catch(() => null);
    if (key?.trim()) return key.trim();
  }
  if (home === homedir() && existsSync(helperSigningKeyFile())) return helperSigner();
  throw new Error(`No SSH public key in ${join(home, '.ssh')}: create one with ssh-keygen -t ed25519, then run that command again`);
}

function parseHostShare(text: string): HostShareProbe | null {
  const line = /^share (.+)$/m.exec(text)?.[1];
  if (!line) return null;
  const pairs = Object.fromEntries(line.split(/\s+/).map(part => { const eq = part.indexOf('='); return eq > 0 ? [part.slice(0, eq), part.slice(eq + 1)] : ['', '']; }));
  const num = (key: string) => { const v = Number(pairs[key]); return Number.isFinite(v) ? v : null; };
  const install = pairs.install;
  const [shards, shardsTotal, shardsUsed, shardsOthers, containers, containersTotal, containersUsed, sessions, sessionsTotal, sessionsUsed, sessionsOthers] =
    ['shards', 'shards-total', 'shards-used', 'shards-others', 'containers', 'containers-total', 'containers-used', 'sessions', 'sessions-total', 'sessions-used', 'sessions-others'].map(num);
  if (!install || [shards, shardsTotal, shardsUsed, shardsOthers, containers, containersTotal, containersUsed, sessions, sessionsTotal, sessionsUsed, sessionsOthers].some(v => v === null)) return null;
  return { install, shards: shards!, shardsTotal: shardsTotal!, shardsUsed: shardsUsed!, shardsOthers: shardsOthers!, containers: containers!, containersTotal: containersTotal!, containersUsed: containersUsed!, sessions: sessions!, sessionsTotal: sessionsTotal!, sessionsUsed: sessionsUsed!, sessionsOthers: sessionsOthers! };
}

export function parseHostProbe(text: string) {
  if (/^(?:graphyard|mainworks)-no-docker$/m.test(text)) return null;
  const number = (pattern: RegExp) => { const value = Number(pattern.exec(text)?.[1]); return Number.isFinite(value) ? value : null; };
  const tempMedian = number(/^temp-median (\d+)$/m);
  const tempLimit = /^temp-limit (\d+)(?: (.+))?$/m.exec(text);
  const temps = [...text.matchAll(/^temp (\S+) (\d+)$/gm)].filter(match => cpuSensorNames.includes(match[1]!)).map(match => Math.floor(Number(match[2]) / 1000));
  const user = /^user (\d+) ?(.*)$/m.exec(text);
  const verbs = /^verbs (.*)$/m.exec(text)?.[1]?.split(' ').filter(Boolean) ?? null;
  const share = parseHostShare(text);
  return { shim: /^shim ([0-9a-f]{64})$/m.exec(text)?.[1] ?? null, verbs, migrated: /^migrated 1$/m.test(text), compose: /^compose \S/m.test(text), sandbox: /^sandbox 1$/m.test(text), cores: number(/^cores (\d+)$/m), load: number(/^load ([\d.]+)$/m), runs: number(/^runs\s+(\d+)$/m), celsius: tempMedian ?? (temps.length ? Math.max(...temps) : null), limit: tempLimit ? Number(tempLimit[1]) : trialHotCelsius, sensor: tempLimit?.[2]?.trim() || null, stat: cpuStatTotals(text),
    /** GY-4008: turbo or boost off now; null on a CPU with neither. */
    turboOff: /^turbo-off ([01])$/m.exec(text) ? /^turbo-off 1$/m.test(text) : null,
    uid: user ? Number(user[1]) : null, groups: user ? user[2]!.split(/\s+/).filter(Boolean) : [], ...(share ? { share } : {}) };
}

const targetHost = (target: string) => target.replace(/^.*@/, '').replace(/:\d+$/, '');
const parseSshConfig = (output: string) => ({
  hostname: /^hostname (\S+)$/m.exec(output)?.[1] ?? null,
  port: /^port (\d+)$/m.exec(output)?.[1] ?? null,
});
/**
 * GY-3836: the owner's login target (`USER@HOST`) for a compute host or `host add` target.
 * Uses the recorded `USER@HOST` when present; otherwise resolves a compute alias's `HostName`
 * with the current user (or the target's own user when it is not `gy-compute` / `root`), never
 * an alias that points at the helper's port (2222).
 */
function loginTargetFromSsh(target: string, sshOutput: string, account = userInfo().username): string {
  const { hostname: resolvedHost, port } = parseSshConfig(sshOutput);
  const rawHost = targetHost(target);
  const explicitUser = target.includes('@') ? target.split('@')[0]! : null;
  const isCompute = !explicitUser || explicitUser === hostUser || explicitUser === 'root';
  const user = isCompute ? account : explicitUser;
  const host = resolvedHost && (isCompute || port === String(computePort)) ? resolvedHost : rawHost;
  return `${user}@${host}`;
}
const sshConfigArgs = () => {
  const config = join(homedir(), '.ssh', 'config');
  return homedir() !== userInfo().homedir && existsSync(config) ? ['-F', config] : [];
};
async function resolveLoginTarget(target: string, options: { recorded?: string; run?: ChildRun; account?: string } = {}): Promise<string> {
  if (options.recorded) return options.recorded;
  const run = options.run ?? defaultChildRun;
  const output = String(await Promise.resolve(run('ssh', [...sshConfigArgs(), '-G', ...sshTarget(target)], { timeoutMs: 5_000 })).catch(() => ''));
  return loginTargetFromSsh(target, output, options.account);
}
function resolveLoginTargetSync(target: string, options: { recorded?: string; account?: string } = {}): string {
  if (options.recorded) return options.recorded;
  const result = spawnSync('ssh', [...sshConfigArgs(), '-G', ...sshTarget(target)], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
  return loginTargetFromSsh(target, result.status === 0 ? result.stdout : '', options.account);
}
/** GY-3834, GY-3836, GY-4302: the login target (`USER@HOST`) and the one command that prepares a host (runs from Lead or terminal). */
export const hostLoginTarget = (target: string, login?: string) => login ?? resolveLoginTargetSync(target);
export const hostAddCommand = (target: string, login?: string) => `mainworks host add ${hostLoginTarget(target, login)}`;
const outdatedShimReason = (target: string, missing: readonly string[] = [], login?: string) => `${target}'s graphyard-host-shim is older than this release: run ${hostAddCommand(target, login)}${missing.length ? ` (it lacks ${missing.join(', ')})` : ''}`;
const lastLine = (text: string) => text.trim().split('\n').filter(Boolean).at(-1) ?? '';
/** ssh's arguments for a host target: USER@HOST:PORT becomes -p PORT USER@HOST; USER@HOST and an alias pass as they are. */
export const sshTarget = (target: string) => { const port = /^(.+@.+):(\d+)$/.exec(target); return port ? ['-p', port[2]!, port[1]!] : [target]; };
const ensureKnownHostsDirectory = async (knownHosts: string) => { if (!existsSync(dirname(knownHosts))) await mkdir(dirname(knownHosts), { recursive: true }).catch(() => {}); };
const ssh = async (target: string, verb: string, run: ChildRun, knownHosts = hostKnownHostsFile()) => {
  await ensureKnownHostsDirectory(knownHosts);
  return run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), ...sshTarget(target), verb], { timeoutMs: 15_000 });
};
const hostKeyChanged = (error: any) => /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(`${error?.stderr ?? ''}\n${error?.message ?? ''}`);
const sshPermissionDenied = (error: any) => /permission denied/i.test(`${error?.stderr ?? ''}\n${error?.message ?? ''}`);
const sshFailure = (target: string, error: any, knownHosts: string) => hostKeyChanged(error)
  ? `${target}'s SSH host key changed: remove its old line from ${knownHosts} if you rebuilt the host`
  : sshPermissionDenied(error)
    ? `${target} refused this session's SSH key (Permission denied): authorize this machine's key on ${target} or run with an SSH identity that can reach it`
    : `${target} is unreachable over SSH: ${lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 15 seconds' : String(error?.message ?? error))}`;

/** GY-3697: the probe's docker-unit line says whether rootless Docker's user unit failed or is not enabled. */
function noDockerReason(name: string, output: string, login?: string) {
  const [, enabled, active] = /^docker-unit (\S*) ?(\S*)$/m.exec(output) ?? [];
  if (active === 'failed') return `${name} answers but its Docker failed (docker.service failed): see journalctl --user -u docker.service as ${hostUser} there, or run ${hostAddCommand(name, login)}`;
  if (enabled && enabled !== 'enabled') return `${name} answers but its Docker is not enabled (docker.service is ${enabled}), so it stops at reboot: run ${hostAddCommand(name, login)}`;
  return `${name} answers but its Docker does not: run ${hostAddCommand(name, login)}`;
}

/** One probe of a host through its shim (null: this machine): its readings, or the plain reason it cannot be read. */
export async function probeHost(target: string | null, run: ChildRun = defaultChildRun, knownHosts = hostKnownHostsFile(), login?: string) {
  let output: string;
  try { output = String(await (target ? ssh(target, 'probe', run, knownHosts) : run('sh', ['-c', hostProbeScript], { timeoutMs: 15_000 }))); }
  catch (error: any) {
    if (!target) return { ok: false as const, reason: `this machine could not be read: ${lastLine(String(error?.stderr ?? '')) || String(error?.message ?? error)}` };
    return { ok: false as const, reason: error?.status === 255 || error?.timedOut ? sshFailure(target, error, knownHosts) : `${target} does not answer graphyard-host-shim's probe: run ${hostAddCommand(target, login)}` };
  }
  const reading = parseHostProbe(output);
  if (!reading) return { ok: false as const, reason: noDockerReason(target ?? 'this machine', output, login) };
  // GY-3476, GY-3517: a shim from an older release takes shards while it speaks every verb a trial uses; one lacking any waits for prepare.
  const missing = target ? missingTrialVerbs(reading) : [];
  if (missing.length) return { ok: false as const, update: true, reason: outdatedShimReason(target!, missing, login), shim: reading.shim, verbs: reading.verbs };
  return { ok: true as const, ...reading };
}

/** GY-3780, GY-3879, GY-3891, GY-4302: send this release's shim to a host on another one, signed for update-shim:2 (supplying MAINWORKS_SIGNERS for pre-GY-3891 forced launchers that omit it) or unsigned once to migrate from update-shim:1: null once the host took it, else why not. */
async function updateHostShim(target: string, run: ChildRun, knownHosts: string, form: 'v1' | 'v2' = 'v2'): Promise<string | null> {
  let payload: string, body: string;
  try {
    const signer = helperSigner();
    payload = hostShimScriptWithSigner(signer);
    body = form === 'v2' ? signHelper(payload) + payload : payload;
  } catch (error: any) { return `this machine could not sign the helper: ${String(error?.message ?? error).split('\n')[0]}`; }
  const signersOption = form === 'v2' ? ['-o', 'SetEnv=MAINWORKS_SIGNERS=/etc/ssh/graphyard_helper_signers'] : [];
  const words = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...sshIdentityArgs(), ...signersOption, ...hostKeySshOptions(knownHosts), ...sshTarget(target), `update-shim ${createHash('sha256').update(payload).digest('hex')}`];
  try { await run('sh', ['-c', `printf %s ${shellQuote(body)} | ${words.map(shellQuote).join(' ')}`], { timeoutMs: 15_000 }); return null; }
  catch (error: any) { return lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 15 seconds' : error?.status !== undefined ? `exit ${error.status}` : lastLine(String(error?.message ?? '')) || 'exit signal'); }
}

/** GY-4262, GY-4302: install this Lead's host helper on a build machine whose reading marked it older; null once current, else the command's error. */
export async function refreshHostHelper(target: string, options: { run?: ChildRun; knownHosts?: string; login?: string } = {}): Promise<string | null> {
  const run = options.run ?? defaultChildRun;
  const knownHosts = options.knownHosts ?? hostKnownHostsFile();
  const probe = await probeHost(target, run, knownHosts, options.login);
  if (!probe.ok && !('update' in probe)) return probe.reason;
  if (probe.shim === hostShimDigest) return null;
  const forms: ('v2' | 'v1')[] = [
    ...(probe.verbs?.includes('update-shim:2') ? ['v2' as const] : []),
    ...(probe.verbs?.includes('update-shim:1') ? ['v1' as const] : []),
  ];
  if (!forms.length) return `${target}'s helper cannot self-update: ${hostAddCommand(target, options.login)}`;
  let updateError: string | null = null;
  for (const form of forms) {
    updateError = await updateHostShim(target, run, knownHosts, form);
    if (!updateError) break;
  }
  if (updateError) return updateError;
  const updated = await probeHost(target, run, knownHosts, options.login);
  if (!updated.ok) return updated.reason;
  return updated.shim === hostShimDigest ? null : 'it took the update but still runs the older helper';
}

/** A host's key must reach only the shim: a plain shell command run through it is refused. */
async function opensPlainShell(target: string, run: ChildRun, knownHosts: string) {
  try { return String(await ssh(target, 'echo mainworks-plain-shell', run, knownHosts)).includes('mainworks-plain-shell') ? 'yes' : 'no'; }
  catch (error: any) { return error?.status === 255 || error?.timedOut ? sshFailure(target, error, knownHosts) : 'no'; }
}

/** Read-only: does this machine's own account open a shell on the host's port 22 (Tailscale SSH or a key) with nobody there to approve it? */
async function operatorLogin(target: string, run: ChildRun = defaultChildRun, account = userInfo().username, knownHosts = hostKnownHostsFile()) {
  const host = /^hostname (\S+)$/m.exec(String(await Promise.resolve(run('ssh', ['-G', ...sshTarget(target)], { timeoutMs: 5_000 })).catch(() => '')))?.[1] ?? targetHost(target);
  const login = `${account}@${host}`;
  try {
    await ensureKnownHostsDirectory(knownHosts);
    await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), '-p', '22', login, 'true'], { timeoutMs: 15_000 });
    return { login, unattended: true };
  }
  catch { return { login, unattended: false }; }
}

/** The account a target logs in as: USER@…, else what ssh's config resolves an alias to. */
async function loginUser(target: string, run: ChildRun) {
  if (target.includes('@')) return target.split('@')[0]!;
  return /^user (\S+)$/m.exec(String(await Promise.resolve(run('ssh', ['-G', target], { timeoutMs: 5_000 })).catch(() => '')))?.[1] ?? hostUser;
}

/** GY-4302: parse `tailscale status --json` into a lowercase hostname/DNSName -> tailnet address map. */
export function parseTailnetPeers(raw: string): Record<string, string> {
  const peers: Record<string, string> = {};
  let parsed: { Self?: { HostName?: string; DNSName?: string; TailscaleIPs?: string[] }; Peer?: Record<string, { HostName?: string; DNSName?: string; TailscaleIPs?: string[] }> } | null = null;
  try { parsed = JSON.parse(raw); } catch { return peers; }
  const nodes = [parsed?.Self, ...Object.values(parsed?.Peer ?? {})].filter((n): n is NonNullable<typeof n> => Boolean(n && typeof n === 'object'));
  for (const node of nodes) {
    const hostName = node.HostName?.trim().toLowerCase() ?? '';
    const dnsName = node.DNSName?.trim().toLowerCase().replace(/\.$/, '') ?? '';
    const dnsShort = dnsName.split('.')[0] ?? '';
    const ips = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs : [];
    const addr = ips.find(ip => typeof ip === 'string' && !ip.includes(':')) ?? ips[0] ?? (dnsName || null);
    if (!addr) continue;
    for (const key of [hostName, dnsName, dnsShort]) {
      if (key && key !== addr.toLowerCase()) peers[key] = addr;
    }
  }
  return peers;
}

/** GY-4302: read `tailscale status --json` on the unconfined host and persist the peer map for confined Lead sessions. */
export async function refreshTailnetPeers(options: { configHome?: string; run?: ChildRun } = {}): Promise<Record<string, string>> {
  const run = options.run ?? defaultChildRun;
  const file = tailnetPeersFile(options.configHome);
  try {
    const raw = String(await run('tailscale', ['status', '--json'], { timeoutMs: 2_000 }));
    const peers = parseTailnetPeers(raw);
    if (!existsSync(dirname(file))) await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(peers, null, 2) + '\n', { mode: 0o600 });
    return peers;
  } catch {
    return readTailnetPeers(options.configHome);
  }
}

export async function readTailnetPeers(configHome?: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(tailnetPeersFile(configHome), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'));
  } catch { return {}; }
}

/** GY-4302: look up a machine's tailnet IPv4 (or MagicDNS) address from `tailscale status --json` (unconfined) or the loop-maintained tailnet-peers.json (confined Lead). */
export async function resolveTailnetAddress(host: string, run: ChildRun = defaultChildRun, configHome?: string): Promise<string | null> {
  const needle = host.trim().toLowerCase().replace(/\.$/, '');
  if (!needle) return null;
  try {
    const raw = String(await run('tailscale', ['status', '--json'], { timeoutMs: 2_000 }));
    const live = parseTailnetPeers(raw)[needle];
    if (live && live.toLowerCase() !== needle) return live;
  } catch { /* confined Lead cannot reach /run/tailscale; read the loop-maintained peer map instead */ }
  const cached = (await readTailnetPeers(configHome))[needle];
  return cached && cached.toLowerCase() !== needle ? cached : null;
}

const replaceTargetHost = (target: string, newHost: string) => {
  const userPrefix = target.includes('@') ? `${target.split('@')[0]}@` : '';
  const portSuffix = /:\d+$/.exec(target)?.[0] ?? '';
  return `${userPrefix}${newHost}${portSuffix}`;
};

const isSudoPasswordError = (text: string) => /sudo:.*(?:password is required|a terminal is required|no tty present|askpass)/i.test(text);
const isSshConnectError = (error: any, text: string) =>
  !sshPermissionDenied(error) && (error?.status === 255 || error?.timedOut || /connection refused|no route to host|could not resolve hostname|name or service not known|unreachable over ssh/i.test(text));

/** GY-3834, GY-4302: run the prepare script on the host over one SSH session with sudo; works both in a terminal and non-interactively (sudo -n) from a Lead session. */
async function prepareOverSsh(target: string, script: string, knownHosts: string, options: { interactive: boolean; run: ChildRun }) {
  await ensureKnownHostsDirectory(knownHosts);
  if (options.interactive) {
    const child = spawn('ssh', ['-t', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), ...sshTarget(target), `sudo sh -c ${shellQuote(script)}`], { stdio: ['inherit', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk; process.stdout.write(chunk); });
    const code = await new Promise<number | null>(resolve => { child.on('close', resolve); child.on('error', () => resolve(null)); });
    if (code !== 0) {
      const err = new Error(`${target} was not prepared: the script stopped${code === null ? '' : ` (exit ${code})`}; its output is above`);
      if (code === 255) (err as any).sshConnectFailed = true;
      throw err;
    }
    return output;
  }
  try {
    return String(await options.run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), ...sshTarget(target), `sudo -n sh -c ${shellQuote(script)}`], { timeoutMs: 120_000 }));
  } catch (error: any) {
    const detail = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
    if (isSudoPasswordError(detail)) {
      throw new Error(`${target} needs a sudo password once to prepare ${hostUser}: run mainworks host add ${target}`);
    }
    if (sshPermissionDenied(error)) {
      throw new Error(`${target} refused this session's SSH key (Permission denied): authorize this machine's key on ${target} or run with an SSH identity that can reach it`);
    }
    const err = new Error(`${target} was not prepared: ${lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 120 seconds' : String(error?.message ?? error))}`);
    if (isSshConnectError(error, detail)) (err as any).sshConnectFailed = true;
    throw err;
  }
}

/**
 * Record a host. GY-3834, GY-4302: given the owner's own login rather than gy-compute, find the host prepared
 * (a no-op when its helper already answers this machine's key), update any older helper with no sudo, else
 * prepare it over SSH — from a Lead session with no TTY or from a terminal — falling back to its tailnet
 * address when its own name is refused locally, and record gy-compute@HOST.
 */
export async function addHost(target: string, options: { file?: string; knownHosts?: string; run?: ChildRun; terminal?: boolean; publicKey?: string; factory?: string } = {}) {
  const file = options.file ?? hostsFile(), run = options.run ?? defaultChildRun;
  const knownHosts = options.knownHosts ?? (options.file ? join(dirname(options.file), 'known_hosts') : hostKnownHostsFile());
  const factory = options.factory ?? setting('REPOSITORY') ?? undefined;
  if (target.length > 300 || !hostTargetPattern.test(target)) throw new Error(`Name the host as USER@HOST, USER@HOST:PORT or an ssh-config alias, for example ${hostUser}@omarchypc:${computePort}: got ${JSON.stringify(target)}`);
  if (['root', hostUser].includes(await loginUser(target, run))) {
    try { return await recordHost(target, file, run, knownHosts, true, undefined, factory); }
    catch (error: any) {
      if (!isSshConnectError(error, String(error?.message ?? ''))) throw error;
      const tailnetAddr = await resolveTailnetAddress(targetHost(target), run);
      if (!tailnetAddr) throw error;
      return recordHost(replaceTargetHost(target, tailnetAddr), file, run, knownHosts, true, undefined, factory);
    }
  }
  const existing = await readHosts(file);
  const login = await resolveLoginTarget(target, { run });
  const host = targetHost(login);
  const inCluster = existing.find(entry =>
    entry.target === target
    || targetHost(entry.target) === targetHost(target)
    || targetHost(entry.target) === host
    || entry.login === login
    || (entry.login ? targetHost(entry.login) === host : false));
  const loginTarget = inCluster?.login ?? login;
  let candidates = [...new Set([...(inCluster ? [inCluster.target] : []), `${hostUser}@${host}`, `${hostUser}@${host}:${computePort}`, target])];
  let probes = await Promise.all(candidates.map(candidate => probeHost(candidate, run, knownHosts, loginTarget)));
  let tailnetAddr: string | null | undefined;
  const resolveTailnet = async () => {
    if (tailnetAddr === undefined) tailnetAddr = await resolveTailnetAddress(host, run);
    return tailnetAddr;
  };
  if (probes.every(probe => !probe.ok && !('shim' in probe))) {
    const addr = await resolveTailnet();
    if (addr) {
      const extra = [`${hostUser}@${addr}`, `${hostUser}@${addr}:${computePort}`].filter(c => !candidates.includes(c));
      if (extra.length) {
        candidates = [...candidates, ...extra];
        probes = [...probes, ...(await Promise.all(extra.map(candidate => probeHost(candidate, run, knownHosts, loginTarget))))];
      }
    }
  }
  const current = candidates.find((_, index) => { const probe = probes[index]!; return probe.ok && probe.shim === hostShimDigest; });
  if (current) return { ...(await recordHost(current, file, run, knownHosts, false, loginTarget, factory)), target: current, prepared: true };
  const updatableIndex = candidates.findIndex((_, index) => { const probe = probes[index]!; return 'shim' in probe && probe.shim !== hostShimDigest && Boolean(probe.verbs?.includes('update-shim:2') || probe.verbs?.includes('update-shim:1')); });
  if (updatableIndex >= 0) {
    const updatable = candidates[updatableIndex]!, probed = probes[updatableIndex]!;
    const forms: ('v2' | 'v1')[] = [
      ...('verbs' in probed && probed.verbs?.includes('update-shim:2') ? ['v2' as const] : []),
      ...('verbs' in probed && probed.verbs?.includes('update-shim:1') ? ['v1' as const] : []),
    ];
    let updateError: string | null = 'no update form';
    for (const form of forms) {
      updateError = await updateHostShim(updatable, run, knownHosts, form);
      if (!updateError) break;
    }
    if (!updateError) {
      const updated = await probeHost(updatable, run, knownHosts, loginTarget);
      if (updated.ok && updated.shim === hostShimDigest) return { ...(await recordHost(updatable, file, run, knownHosts, false, loginTarget, factory)), target: updatable, prepared: false };
    }
  }
  const interactive = options.terminal ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const script = hostPrepareScript(options.publicKey ?? await localPublicKey());
  let effectiveHost = host;
  let effectiveLogin = loginTarget;
  let output: string;
  try {
    output = await prepareOverSsh(loginTarget, script, knownHosts, { interactive, run });
  } catch (error: any) {
    if (!error?.sshConnectFailed) throw error;
    const addr = await resolveTailnet();
    if (!addr) throw error;
    effectiveHost = addr;
    effectiveLogin = replaceTargetHost(loginTarget, addr);
    output = await prepareOverSsh(effectiveLogin, script, knownHosts, { interactive, run });
  }
  const port = /host add \S+?:(\d+)\s*$/m.exec(output)?.[1];
  const compute = `${hostUser}@${effectiveHost}${port ? `:${port}` : ''}`;
  return { ...(await recordHost(compute, file, run, knownHosts, false, effectiveLogin, factory)), target: compute, prepared: false };
}

/** GY-4009: the SSH host keys `target` answers with (ssh -G resolves an alias and its port); empty when none is read. */
async function hostKeys(target: string, run: ChildRun) {
  const { hostname, port } = parseSshConfig(String(await Promise.resolve(run('ssh', [...sshConfigArgs(), '-G', ...sshTarget(target)], { timeoutMs: 5_000 })).catch(() => '')));
  const output = String(await Promise.resolve(run('ssh-keyscan', ['-T', '5', '-p', port ?? '22', hostname ?? targetHost(target)], { timeoutMs: 10_000 })).catch(() => ''));
  return new Set([...output.matchAll(/^\S+ ((?:ssh|ecdsa|sk)-\S+ \S+)$/gm)].map(match => match[1]!));
}

/** Check a gy-compute target answers only through the shim, as neither root nor the docker group, and record it. */
async function recordHost(target: string, file: string, run: ChildRun, knownHosts: string, checkOperator = true, login?: string, factory?: string) {
  const hosts = await readHosts(file);
  const existing = hosts.find(host => host.target === target);
  if (existing) {
    const nextFactories = mergeFactories(existing.factories, factory);
    const loginChanged = Boolean(login && existing.login !== login);
    const factoriesChanged = nextFactories.length !== (existing.factories?.length ?? 0);
    if (loginChanged || factoriesChanged) {
      const updated = hosts.map(host => host.target === target ? { ...host, ...(login ? { login } : {}), ...(nextFactories.length ? { factories: nextFactories } : {}) } : host);
      await writeHosts(file, updated);
      return { added: false, target, hosts: updated };
    }
    return { added: false, target, hosts };
  }
  // GY-4009: one machine under another name or port is the host already recorded, matched by its SSH host keys.
  if (hosts.length) {
    const [keys, ...others] = await Promise.all([target, ...hosts.map(host => host.target)].map(name => hostKeys(name, run)));
    const matched = hosts.find((_, index) => [...others[index]!].some(key => keys!.has(key)));
    if (matched) {
      const nextFactories = mergeFactories(matched.factories, factory);
      if (nextFactories.length !== (matched.factories?.length ?? 0)) {
        const updated = hosts.map(host => host.target === matched.target ? { ...host, factories: nextFactories } : host);
        await writeHosts(file, updated);
        return { added: false, target, matched: matched.target, hosts: updated };
      }
      return { added: false, target, matched: matched.target, hosts };
    }
  }
  const refuse = (reason: string) => { throw new Error(`${target} was not added: ${reason}`); };
  const shell = await opensPlainShell(target, run, knownHosts);
  if (shell === 'yes') refuse(`its SSH key opens a plain shell, so Mainworks could reach everything that user can; run ${hostAddCommand(target, login)}`);
  if (shell !== 'no') refuse(shell);
  const probe = await probeHost(target, run, knownHosts, login);
  if (!probe.ok) refuse(probe.reason);
  if (probe.ok && probe.uid === 0) refuse(`it logs in as root; run ${hostAddCommand(target, login)}, which creates the unprivileged ${hostUser} user`);
  if (probe.ok && probe.groups.includes('docker')) refuse(`${target.split('@')[0]} is in the docker group, which is root on that host; run ${hostAddCommand(target, login)} for ${hostUser} with rootless Docker`);
  const factories = mergeFactories(factory);
  const next = [...hosts, { target, addedAt: new Date().toISOString(), ...(login ? { login } : {}), ...(factories.length ? { factories } : {}) }];
  await writeHosts(file, next);
  const removed = await readRemovedHosts(file);
  if (removed.delete(target)) await writeRemovedHosts(file, removed);
  return { added: true, target, hosts: next, probe: probe.ok ? probe : null, operator: checkOperator ? await operatorLogin(target, run, userInfo().username, knownHosts) : null };
}

/** GY-3834, GY-4244: one ssh-ed25519 public key line, matching what graphyard-host-shim accepts. */
export const sshEd25519PublicKeyPattern = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}(?: [A-Za-z0-9@._+-]{1,100})?$/;

/**
 * GY-3834: from an enrolled coordinator, bind another install's key on `target` to the same restricted helper
 * with its own state directory (the shim's share verb), or remove it; no root there. Returns the key's comment.
 */
export async function shareHost(target: string, publicKey: string, options: { remove?: boolean; run?: ChildRun; knownHosts?: string } = {}) {
  const run = options.run ?? defaultChildRun, knownHosts = options.knownHosts ?? hostKnownHostsFile();
  await ensureKnownHostsDirectory(knownHosts);
  const words = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), ...sshTarget(target), options.remove ? 'unshare' : 'share'];
  try { await run('sh', ['-c', `printf '%s\\n' ${shellQuote(publicKey)} | ${words.map(shellQuote).join(' ')}`], { timeoutMs: 15_000 }); }
  catch (error: any) { throw new Error(`${target} was not ${options.remove ? 'unshared' : 'shared'}: ${error?.status === 255 || error?.timedOut ? sshFailure(target, error, knownHosts) : lastLine(String(error?.stderr ?? '')).replace(/^graphyard-host-shim refuses: /, '') || `exit ${error?.status}`}`); }
  return publicKey.trim().split(/\s+/)[2] ?? 'that key';
}

/**
 * GY-4244: from a factory already trusted on `target`, add another Lead machine's ssh-ed25519 key through
 * one signed `share-key` helper request (verified against `/etc/ssh/graphyard_helper_signers`), with no sudo.
 */
export async function shareHostKeySigned(target: string, publicKey: string, options: { run?: ChildRun; knownHosts?: string; configHome?: string } = {}) {
  const trimmed = publicKey.trim();
  if (!sshEd25519PublicKeyPattern.test(trimmed)) throw new Error(`${target} was not shared: not one ssh-ed25519 public key line`);
  const run = options.run ?? defaultChildRun, knownHosts = options.knownHosts ?? hostKnownHostsFile(options.configHome);
  await ensureKnownHostsDirectory(knownHosts);
  helperSigner(options.configHome);
  const payload = `${trimmed}\n`;
  const body = signHelper(payload, options.configHome) + payload;
  const words = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), ...sshTarget(target), 'share-key'];
  try { await run('sh', ['-c', `printf %s ${shellQuote(body)} | ${words.map(shellQuote).join(' ')}`], { timeoutMs: 15_000 }); }
  catch (error: any) { throw new Error(`${target} was not shared: ${error?.status === 255 || error?.timedOut ? sshFailure(target, error, knownHosts) : lastLine(String(error?.stderr ?? '')).replace(/^graphyard-host-shim refuses(?: the key)?: /, '') || `exit ${error?.status}`}`); }
  return trimmed.split(/\s+/)[2] ?? 'that key';
}

function mergeClusterHosts(local: readonly HostRecord[], remote: readonly HostRecord[], factory?: string): HostRecord[] {
  const merged = local.map(entry => ({ ...entry }));
  for (const entry of remote) {
    if (typeof entry?.target !== 'string' || !hostTargetPattern.test(entry.target)) continue;
    const remoteFactories = mergeFactories(entry.factories, entry.factory, factory);
    const existing = merged.find(item => item.target === entry.target || machineName(item.target) === machineName(entry.target));
    if (existing) {
      if (existing.sessions === undefined && entry.sessions !== undefined) existing.sessions = entry.sessions;
      if (!existing.login && entry.login) existing.login = entry.login;
      if (existing.hotCelsius === undefined && typeof entry.hotCelsius === 'number') existing.hotCelsius = entry.hotCelsius;
      const factories = mergeFactories(existing.factories, existing.factory, remoteFactories);
      if (factories.length) existing.factories = factories;
    } else {
      merged.push({
        target: entry.target,
        addedAt: typeof entry.addedAt === 'string' && entry.addedAt ? entry.addedAt : new Date().toISOString(),
        ...(typeof entry.sessions === 'number' ? { sessions: entry.sessions } : {}),
        ...(typeof entry.login === 'string' && entry.login ? { login: entry.login } : {}),
        ...(typeof entry.hotCelsius === 'number' ? { hotCelsius: entry.hotCelsius } : {}),
        ...(remoteFactories.length ? { factories: remoteFactories } : {}),
      });
    }
  }
  return merged;
}

export interface ClusterJoinResult { target: string; added: boolean; error?: string }

const clusterJoinAttempted = new Map<string, number>();
const clusterJoinRetryMs = 10 * 60_000;

/**
 * GY-4244: discover build machines from an already-trusted factory (via its login-home service) and
 * ask it to add this Lead machine's SSH public key to each unjoined or away machine through one signed
 * helper request, merging the machine list into this Lead machine's hosts.json with no sudo.
 */
export async function syncClusterHosts(options: {
  url: string;
  host?: string;
  token: string;
  publicKey?: string;
  file?: string;
  knownHosts?: string;
  localHost?: string;
  factory?: string;
  previous?: readonly HostReading[];
  force?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ hosts: HostRecord[]; joined: ClusterJoinResult[] }> {
  const file = options.file ?? hostsFile();
  const base = options.url.replace(/\/+$/, '');
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const headers: Record<string, string> = { Authorization: `Bearer ${options.token}` };
  if (options.factory) headers['X-Mainworks-Factory'] = options.factory;

  const listResponse = await fetcher(`${base}/hosts`, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!listResponse.ok) throw new Error(`cluster host list from ${options.host ?? base} answered HTTP ${listResponse.status}`);
  const listed = await listResponse.json() as { hosts?: HostRecord[] };
  const remoteHosts = Array.isArray(listed.hosts) ? listed.hosts : [];
  const local = await readHosts(file);
  const removed = await readRemovedHosts(file);
  const activeRemote = options.force ? remoteHosts : remoteHosts.filter(entry => !removed.has(entry.target));
  if (!activeRemote.length) return { hosts: local, joined: [] };

  const now = Date.now();
  const localTargets = new Set(local.map(entry => entry.target));
  const awayTargets = new Set((options.previous ?? []).filter(reading => reading.away && !reading.bench).map(reading => reading.host));
  const needsJoin = options.force
    ? activeRemote.map(entry => entry.target)
    : activeRemote.map(entry => entry.target).filter(target => {
      if (!localTargets.has(target)) return true;
      if (!awayTargets.has(target)) return false;
      const last = clusterJoinAttempted.get(`${base}|${target}`) ?? 0;
      return now - last >= clusterJoinRetryMs;
    });

  let joined: ClusterJoinResult[] = [];
  let effectiveRemote = activeRemote;
  if (needsJoin.length) {
    for (const target of needsJoin) clusterJoinAttempted.set(`${base}|${target}`, now);
    const publicKey = (options.publicKey ?? await localPublicKey()).trim();
    const joinResponse = await fetcher(`${base}/hosts/join`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicKey,
        ...(options.localHost ? { host: options.localHost } : {}),
        ...(options.factory ? { factory: options.factory } : {}),
        targets: needsJoin,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!joinResponse.ok) {
      const detail = await joinResponse.text().catch(() => '');
      throw new Error(`cluster host join on ${options.host ?? base} answered HTTP ${joinResponse.status}${detail ? `: ${detail}` : ''}`);
    }
    const payload = await joinResponse.json() as { hosts?: HostRecord[]; results?: ClusterJoinResult[] };
    if (Array.isArray(payload.hosts)) effectiveRemote = options.force ? payload.hosts : payload.hosts.filter(entry => !removed.has(entry.target));
    if (Array.isArray(payload.results)) joined = payload.results;
  }

  const merged = mergeClusterHosts(local, effectiveRemote, options.factory);
  if (JSON.stringify(merged) !== JSON.stringify(local)) await writeHosts(file, merged);
  if (options.force && effectiveRemote.some(entry => removed.has(entry.target))) {
    for (const entry of effectiveRemote) removed.delete(entry.target);
    await writeRemovedHosts(file, removed);
  }
  return { hosts: merged, joined };
}

export async function removeHost(target: string, options: { file?: string } = {}) {
  const file = options.file ?? hostsFile();
  const hosts = await readHosts(file);
  if (!hosts.some(host => host.target === target)) return { removed: false, hosts };
  const next = hosts.filter(host => host.target !== target);
  await writeHosts(file, next);
  const removed = await readRemovedHosts(file);
  removed.add(target);
  await writeRemovedHosts(file, removed);
  return { removed: true, hosts: next };
}

/** GY-3405: why a probed host cannot take agent sessions, in one line; null when its helper runs them. */
const sessionHelperReason = (target: string, probe: Awaited<ReturnType<typeof probeHost>>, login?: string) =>
  probe.ok && probe.verbs?.includes('run-session:1') ? null : probe.ok || probe.update ? `${target}'s helper is older than this release and takes no sessions: run ${hostAddCommand(target, login)} first` : probe.reason;
/** GY-3405: why `target` cannot take agent sessions now, in one line; null when its helper runs them. */
export async function sessionHelperProblem(target: string, run: ChildRun = defaultChildRun): Promise<string | null> {
  return sessionHelperReason(target, await probeHost(target, run));
}

/** GY-3405: open an added host to `sessions` agent sessions at once (0 closes it to them), once its helper runs them. */
export async function setHostSessions(target: string, sessions: number, options: { file?: string; run?: ChildRun } = {}) {
  const file = options.file ?? hostsFile();
  if (!Number.isSafeInteger(sessions) || sessions < 0 || sessions > 64) throw new Error(`Name how many sessions ${target} takes at once, 0 to 64: got ${sessions}`);
  const hosts = await readHosts(file);
  if (!hosts.some(host => host.target === target)) throw new Error(`${target} is not added yet (add it with mainworks host add ${target} first)`);
  const problem = sessions ? await sessionHelperProblem(target, options.run) : null;
  if (problem) throw new Error(problem);
  await writeHosts(file, hosts.map(host => host.target === target ? { ...host, sessions } : host));
}

const lacksHelperVerbs = (probe: Awaited<ReturnType<typeof probeHost>>) =>
  probe.shim !== undefined && missingHelperVerbs({ shim: probe.shim, verbs: probe.verbs ?? null }).length > 0;

/**
 * One cycle's readings: this machine first, then every recorded host; steal is measured from the previous cycle's counters.
 * GY-3780: with `update` (the loop), a host whose shim speaks update-shim takes this release's and is read again, GY-3952: only when
 * it lacks a verb this release speaks, so installs at different releases sharing a coordinator address leave each other's helper alone; GY-3896: one whose update fails keeps its readiness and carries the reason.
 */
export async function readHostReadings(previous: HostReading[], options: { file?: string; knownHosts?: string; run?: ChildRun; local?: string; update?: boolean; factory?: string } = {}): Promise<HostReading[]> {
  const knownHosts = options.knownHosts ?? (options.file ? join(dirname(options.file), 'known_hosts') : hostKnownHostsFile());
  // GY-4302: keep tailnet-peers.json fresh from the unconfined loop so confined Lead sessions can resolve tailnet addresses without /run/tailscale.
  if (options.update && !process.env.GRAPHYARD_CONFINEMENT) {
    await refreshTailnetPeers({ run: options.run }).catch(() => {});
  }
  let listed = await readHosts(options.file).catch(() => []);
  // GY-4245: record this factory on the shared build-machine list when it reads the listed machines.
  const factory = options.factory?.trim();
  if (factory && listed.length) {
    let changed = false;
    const updated = listed.map(host => {
      const merged = mergeFactories(host.factories, factory);
      if (merged.length !== (host.factories?.length ?? 0)) {
        changed = true;
        return { ...host, factories: merged };
      }
      return host;
    });
    if (changed) {
      listed = updated;
      await writeHosts(options.file ?? hostsFile(), updated).catch(() => {});
    }
  }
  const records: (HostRecord | null)[] = [null, ...listed];
  return Promise.all(records.map(async record => {
    const target = record?.target ?? null;
    const host = target ?? options.local ?? hostname();
    let login = record?.login;
    let probe = await probeHost(target, options.run, knownHosts, login), updateError: string | undefined, updateFailedAt: string | undefined;
    const was = previous.find(reading => reading.host === host);
    const updateForm = target && lacksHelperVerbs(probe)
      ? (probe.verbs?.includes('update-shim:2') ? 'v2' : probe.verbs?.includes('update-shim:1') ? 'v1' : null)
      : null;
    // GY-3896: a failed update is retried at most once an hour and never changes whether the host is ready.
    // GY-4278: a missing-signers error can never self-update; stop retrying until the helper reports the current version.
    if (options.update && target && updateForm) {
      if (was?.updateError && (isMissingSignersUpdateError(was.updateError) || (was.updateFailedAt && Date.now() - Date.parse(was.updateFailedAt) < 3_600_000))) ({ updateError, updateFailedAt } = was);
      else {
        updateError = await updateHostShim(target, options.run ?? defaultChildRun, knownHosts, updateForm) ?? undefined;
        if (!updateError) {
          const updated = await probeHost(target, options.run, knownHosts, login);
          if (lacksHelperVerbs(updated)) updateError = 'it took the update but still runs the older helper';
          else probe = updated;
        }
        if (updateError) updateFailedAt = new Date().toISOString();
      }
    }
    // GY-4160: the Lead machine's bench (key `local`) only names its missing image in status; it keeps taking trials, which re-provision it.
    const [cooldown, bench] = await Promise.all([target ? sessionCooldown(target, options.file) : null, hostBench(target ?? localBenchKey, options.file)]);
    const failure = { ...(updateError ? { updateError, updateFailedAt } : {}), ...(cooldown ? { sessionCooldown: cooldown } : {}), ...(bench ? { bench } : {}) };
    const at = new Date().toISOString();
    const factories = record?.factories?.length ? { factories: record.factories } : {};
    if (!probe.ok) {
      if (target && !login) login = await resolveLoginTarget(target, { run: options.run });
      return { host, ...(target ? {} : { local: true }), ...(login ? { login } : {}), ...factories, at, away: true, since: was?.away ? was.since ?? was.at ?? at : at, ...('update' in probe ? { update: true } : {}), ...failure, reason: probe.reason, cores: null, celsius: null, steal: null, runs: null, busy: null, stat: null };
    }
    const before = was?.stat ?? null;
    const older = Boolean(target && (probe.shim !== hostShimDigest || (probe.verbs !== null && trialVerbs.some(verb => !probe.verbs!.includes(verb)))));
    const perInstallPool = Boolean(target && !hasSharedTrialSlots(probe));
    const migrated = Boolean(target && probe.migrated);
    const e2eLocal = Boolean(target && !supportsNetworkedE2e(probeShimVerbs(probe)));
    if (target && (older || perInstallPool || migrated || updateError) && !login) login = await resolveLoginTarget(target, { run: options.run });
    // GY-4062: a host opened to sessions whose helper lacks run-session takes none, and status says why; it keeps taking test shards.
    const takesNone = record?.sessions && target ? sessionHelperReason(target, probe, login) : null;
    const limit = typeof record?.hotCelsius === 'number' && Number.isFinite(record.hotCelsius) ? record.hotCelsius : probe.limit;
    const reading = { host, ...(target ? {} : { local: true }), ...(login ? { login } : {}), ...factories, at, away: false, ...(older ? { older: true } : {}), ...(perInstallPool ? { perInstallPool: true } : {}), ...(e2eLocal ? { e2eLocal: true } : {}), ...failure, ...(migrated ? { migrated: true } : {}), ...(takesNone ? { takesNone } : {}), cores: probe.cores, celsius: probe.celsius, limit, ...(probe.sensor ? { sensor: probe.sensor } : {}), steal: stealPercent(before, probe.stat), runs: probe.runs, busy: probe.load, ...(probe.turboOff === null ? {} : { turboOff: probe.turboOff }), stat: probe.stat, ...(probe.share ? { share: probe.share } : {}) };
    return bench && target ? { ...reading, away: true, since: was?.away ? was.since ?? was.at ?? at : at, reason: bench.reason } : reading;
  }));
}
