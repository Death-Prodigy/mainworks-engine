// Compute hosts Mainworks watches for test shards and agent sessions (GY-3407, GY-3412, GY-3440, GY-3834).
// `host prepare` / `host add` sets up unprivileged gy-compute with rootless Docker and a restricted shim;
// `host share` binds another install's key through the shim without root. Each loop cycle probes every host.
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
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
import { cpuSysfs, hasSharedTrialSlots, hasUncappedTrialMemory, hostProbeScript, hostShimDigest, hostShimScript, hostShimScriptWithSigner, missingHelperVerbs, missingTrialVerbs, probeShimVerbs, supportsNetworkedE2e, trialVerbs } from './host-shim.js';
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
export interface HostReading { sessionCooldown?: SessionCooldown; /** GY-4160: benched after a missing-image or pull-denied fault. */ bench?: HostBench; /** GY-4062: why a host opened to sessions takes none while its helper lacks run-session; it keeps taking test shards. */ takesNone?: string; host: string; local?: boolean; at?: string; away: boolean; /** GY-3601: when an away host stopped answering. */ since?: string; update?: boolean; /** GY-3780: why it did not take this release's helper; GY-3896: when, so the loop retries at most hourly; GY-4313: which release recorded the failure. */ updateError?: string; updateFailedAt?: string; updateDigest?: string; /** GY-3744: its helper's digest is not this release's. */ older?: boolean; /** GY-4150: its helper still counts trial slots per install instead of in gy-compute's shared pool. */ perInstallPool?: boolean; /** GY-4348: its helper still caps trial container memory. */ memoryCapped?: boolean; /** GY-4140: its helper has no run-e2e, so e2e cases run on this machine; it keeps taking test shards. */ e2eLocal?: boolean; /** GY-3891: updated through update-shim:1 without sudo; the root-installed helper is still the previous one. */ migrated?: boolean; /** GY-3836: the owner's login target (`USER@HOST`) for hints. */ login?: string; /** GY-4245: factories using this build machine. */ factories?: string[]; reason?: string; cores: number | null; celsius: number | null; /** GY-4255: this machine's heat limit in °C (from its CPU sensor or host-list override). */ limit?: number; /** GY-4255: the CPU sensor name and label the probe read. */ sensor?: string; steal: number | null; runs: number | null; /** GY-3528: cores busy (the 1-minute load). */ busy?: number | null; /** GY-4008: turbo or boost is off; absent on a CPU with neither. */ turboOff?: boolean; stat?: { total: number; steal: number } | null; /** GY-4010: this install's share on the host when shares.json is present. */ share?: HostShareProbe | null }

/** GY-4243: one machine directory per owner, shared by every factory on this machine (or MAINWORKS_CLUSTER_HOME). */
export function ownerMachineDirectory(home?: string): string {
  const cluster = !home ? setting('CLUSTER_HOME') : undefined;
  if (cluster) return resolve(cluster);
  const base = home ? resolve(home) : configHome();
  const pair = standardConfigPair(base);
  if (!pair) return join(base, 'machine');
  const legacy = join(pair.legacy, 'machine');
  return existsSync(join(legacy, 'hosts.json')) || existsSync(join(legacy, 'helper-signing-key')) ? legacy : join(pair.mainworks, 'machine');
}
export const hostsFile = (home?: string) => join(ownerMachineDirectory(home), 'hosts.json');
export const hostKnownHostsFile = (home?: string) => join(ownerMachineDirectory(home), 'known_hosts');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export interface SessionCooldown { reason: string; until: string }
export interface HostBench { reason: string; image?: string; until: string }
export const hostBenchMs = 30 * 60_000;
export const localBenchKey = 'local';
const timedFile = (prefix: string, target: string, file = hostsFile()) => join(dirname(file), `${prefix}-${sha256(target)}.json`);
async function readTimed<T extends { until: string }>(prefix: string, target: string, file?: string): Promise<T | null> {
  const entry = JSON.parse(await readFile(timedFile(prefix, target, file), 'utf8').catch(() => 'null')) as T | null;
  return entry && Date.parse(entry.until) > Date.now() ? entry : null;
}
async function writeTimed<T extends { until: string }>(prefix: string, target: string, record: T, file?: string): Promise<T> {
  const path = timedFile(prefix, target, file);
  await mkdir(dirname(path), { recursive: true });
  await atomicPrivateWrite(path, record);
  return record;
}
export const sessionCooldown = (target: string, file?: string) => readTimed<SessionCooldown>('session-cooldown', target, file);
export const coolSessionHost = async (target: string, reason: string, file?: string): Promise<void> => {
  await writeTimed('session-cooldown', target, { reason: reason.slice(-500), until: new Date(Date.now() + hostBenchMs).toISOString() }, file);
};
export const hostBench = (target: string, file?: string) => readTimed<HostBench>('host-bench', target, file);
export const benchHost = (target: string, reason: string, options: { image?: string; file?: string; durationMs?: number } = {}) =>
  writeTimed<HostBench>('host-bench', target, { reason: reason.replace(/\s+/g, ' ').trim().slice(0, 300), ...(options.image ? { image: options.image } : {}), until: new Date(Date.now() + (options.durationMs ?? hostBenchMs)).toISOString() }, options.file);

const hostKeySshOptions = (knownHosts = hostKnownHostsFile()) => ['-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new'];
const hostTargetPattern = /^(?:[a-z_][a-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?|[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const computePort = 2222;
export const hostUser = 'gy-compute';

function parseJsonArray<T>(text: string, guard: (entry: any) => entry is T): T[] {
  try { const parsed = JSON.parse(text) as unknown; return Array.isArray(parsed) ? parsed.filter(guard) : []; }
  catch { return []; }
}
export const parseHostRecords = (text: string): HostRecord[] => parseJsonArray(text, (entry): entry is HostRecord => typeof entry?.target === 'string');
export function deduplicateHostRecords(records: HostRecord[]): HostRecord[] {
  const byMachine = new Map<string, HostRecord>();
  for (const entry of records) {
    const key = machineName(entry.target), prev = byMachine.get(key);
    const factories = mergeFactories(prev?.factories, entry.factory, entry.factories);
    const base = prev ?? (({ factory: _f, factories: _fs, ...rest }) => rest)(entry);
    const sessions = prev?.sessions ?? entry.sessions, login = prev?.login || entry.login, hotCelsius = prev?.hotCelsius ?? entry.hotCelsius;
    byMachine.set(key, { ...base, ...(sessions !== undefined ? { sessions } : {}), ...(login ? { login } : {}), ...(hotCelsius !== undefined ? { hotCelsius } : {}), ...(factories.length ? { factories } : {}) });
  }
  return [...byMachine.values()];
}
function siblingHostsFile(file: string): string | null {
  const resolved = resolve(file), parent = dirname(dirname(resolved));
  const pair = basename(dirname(resolved)) === 'machine' ? standardConfigPair(parent) : null;
  if (!pair) return null;
  const sibling = join(parent === pair.mainworks ? pair.legacy : pair.mainworks, 'machine', basename(resolved));
  return sibling !== resolved ? sibling : null;
}
async function readMachineJson<T>(file: string, parse: (text: string) => T[]): Promise<T[]> {
  const resolved = resolve(file), sibling = siblingHostsFile(resolved);
  const files = sibling && existsSync(sibling) ? [resolved, sibling] : [resolved];
  return (await Promise.all(files.map(path => readFile(path, 'utf8').then(parse, () => [])))).flat();
}
async function writeMachineJson(file: string, value: unknown) {
  const payload = JSON.stringify(value, null, 2) + '\n';
  if (!existsSync(dirname(file))) await mkdir(dirname(file), { recursive: true });
  await writeFile(file, payload);
  const sibling = siblingHostsFile(file);
  if (sibling && existsSync(sibling)) await writeFile(sibling, payload);
}
export const readHosts = async (file = hostsFile()): Promise<HostRecord[]> => deduplicateHostRecords(await readMachineJson(file, parseHostRecords));
const writeHosts = (file: string, hosts: HostRecord[]) => writeMachineJson(file, deduplicateHostRecords(hosts));
const removedHostsFile = (file = hostsFile()) => join(dirname(file), 'hosts-removed.json');
const readRemovedHosts = async (file = hostsFile()) => new Set(await readMachineJson(removedHostsFile(file), text => parseJsonArray(text, (entry): entry is string => typeof entry === 'string')));
const writeRemovedHosts = (file: string, targets: Iterable<string>) => writeMachineJson(removedHostsFile(file), [...new Set(targets)].sort());
async function updateHosts(file: string, hosts: HostRecord[], patchFor: (host: HostRecord) => { login?: string; factory?: string; sessions?: number } | null): Promise<HostRecord[]> {
  let changed = false;
  const next = hosts.map(host => {
    const patch = patchFor(host);
    if (!patch) return host;
    const factories = mergeFactories(host.factories, patch.factory);
    const loginChanged = Boolean(patch.login && host.login !== patch.login);
    const factoriesChanged = factories.length !== (host.factories?.length ?? 0);
    const sessionsChanged = patch.sessions !== undefined && host.sessions !== patch.sessions;
    if (!loginChanged && !factoriesChanged && !sessionsChanged) return host;
    changed = true;
    return { ...host, ...(patch.login ? { login: patch.login } : {}), ...(patch.sessions !== undefined ? { sessions: patch.sessions } : {}), ...(factories.length ? { factories } : {}) };
  });
  if (changed) await writeHosts(file, next);
  return next;
}
async function updateRemovedHosts(file: string, mutate: (removed: Set<string>) => boolean) {
  const removed = await readRemovedHosts(file);
  if (mutate(removed)) await writeRemovedHosts(file, removed);
}

/** GY-3879, GY-4243: the key this owner signs helper updates with, beside hosts.json; never the SSH login key, so the login alone runs only the helper. */
export const helperSigningKeyFile = (home?: string) => join(ownerMachineDirectory(home), 'helper-signing-key');
/** GY-4302: cached tailnet hostname -> IP map written by the unconfined loop and bind-mounted read-only into confined Lead sessions where /run/tailscale is hidden. */
export const tailnetPeersFile = (home?: string) => join(ownerMachineDirectory(home), 'tailnet-peers.json');
/** GY-4302, GY-4321: offer the helper signing key in addition to (not instead of) this machine's default SSH identities whenever it exists. Passing `-i <signingKey>` alone makes OpenSSH drop its default `~/.ssh/id_*` keys, breaking hosts authorized before GY-4302. */
const defaultSshIdentityNames = ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_ed25519_sk', 'id_ecdsa_sk'] as const;
export const sshIdentityArgs = (config?: string, home = homedir()): string[] => {
  const signingKey = helperSigningKeyFile(config);
  if (!existsSync(signingKey)) return [];
  const defaults = defaultSshIdentityNames
    .map(name => join(home, '.ssh', name))
    .filter(file => existsSync(file));
  return [...new Set([...defaults, signingKey])].flatMap(file => ['-i', file]);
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

/** Shared helper-installation lines used by both `host prepare` and GY-4313's stale-helper replacement over SSH. */
function hostHelperInstallLines(publicKey: string, shim = { script: hostShimScript, digest: hostShimDigest }, signer = helperSigner()) {
  const helper = `graphyard-host-shim-${shim.digest}`;
  const [type, body] = publicKey.trim().split(/\s+/);
  return `cat > /usr/local/bin/${helper} <<'GRAPHYARD_SHIM'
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
as_home sh -c 'mkdir -p "$1/.graphyard"; rm -f "$1/.graphyard/shims/$2-"*' sh "$home" ${helper}`;
}

function hostHelperReplaceScript(publicKey: string, shim = { script: hostShimScript, digest: hostShimDigest }, signer = helperSigner()) {
  return `set -eu\nuser=${hostUser}\n${hostHelperInstallLines(publicKey, shim, signer)}\n`;
}

/**
 * The one-time script `host prepare` prints, for the host's owner to run with sudo. GY-3688: one host
 * serves several installs, so the helper is named by its digest, this machine's key is appended beside
 * the others bound to that helper, and helpers no key names are removed.
 */
export function hostPrepareScript(publicKey: string, shim = { script: hostShimScript, digest: hostShimDigest }, signer = helperSigner()) {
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
${hostHelperInstallLines(publicKey, shim, signer)}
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
const parseSshConfig = (output: string) => ({ hostname: /^hostname (\S+)$/m.exec(output)?.[1] ?? null, port: /^port (\d+)$/m.exec(output)?.[1] ?? null });
function loginTargetFromSsh(target: string, sshOutput: string, account = userInfo().username): string {
  const { hostname: resolvedHost, port } = parseSshConfig(sshOutput);
  const explicitUser = target.includes('@') ? target.split('@')[0]! : null;
  const isCompute = !explicitUser || explicitUser === hostUser || explicitUser === 'root';
  return `${isCompute ? account : explicitUser}@${resolvedHost && (isCompute || port === String(computePort)) ? resolvedHost : targetHost(target)}`;
}
const sshConfigArgs = () => {
  const config = join(homedir(), '.ssh', 'config');
  return homedir() !== userInfo().homedir && existsSync(config) ? ['-F', config] : [];
};
const sshConfig = async (target: string, run: ChildRun, useConfig = true) =>
  String(await Promise.resolve(run('ssh', [...(useConfig ? sshConfigArgs() : []), '-G', ...sshTarget(target)], { timeoutMs: 5_000 })).catch(() => ''));
async function resolveLoginTarget(target: string, options: { recorded?: string; run?: ChildRun; account?: string } = {}): Promise<string> {
  return options.recorded ?? loginTargetFromSsh(target, await sshConfig(target, options.run ?? defaultChildRun), options.account);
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
export const sshTarget = (target: string) => { const port = /^(.+@.+):(\d+)$/.exec(target); return port ? ['-p', port[2]!, port[1]!] : [target]; };
const knownHostsFor = (options: { file?: string; knownHosts?: string }) => options.knownHosts ?? (options.file ? join(dirname(options.file), 'known_hosts') : hostKnownHostsFile());
const ensureKnownHostsDirectory = async (knownHosts: string) => { if (!existsSync(dirname(knownHosts))) await mkdir(dirname(knownHosts), { recursive: true }).catch(() => {}); };
const sshBaseArgs = (knownHosts: string) => ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts)];
const ssh = async (target: string, verb: string, run: ChildRun, knownHosts = hostKnownHostsFile()) => {
  await ensureKnownHostsDirectory(knownHosts);
  return run('ssh', [...sshBaseArgs(knownHosts), ...sshTarget(target), verb], { timeoutMs: 15_000 });
};
async function sshPipe(target: string, verb: string, input: string, run: ChildRun, knownHosts: string, extraArgs: readonly string[] = []) {
  await ensureKnownHostsDirectory(knownHosts);
  const words = ['ssh', ...sshBaseArgs(knownHosts), ...extraArgs, ...sshTarget(target), verb];
  return run('sh', ['-c', `printf %s ${shellQuote(input)} | ${words.map(shellQuote).join(' ')}`], { timeoutMs: 15_000 });
}

/** GY-4343: environment for a remote SSH session container (worktree Git identity, in-memory HOME, relay CLI and safe.directory). */
export const sshSessionEnv = (env: Record<string, string>, options: { cli: string; gitName?: string; gitEmail?: string }): Record<string, string> => ({
  ...(options.gitName ? { GIT_AUTHOR_NAME: options.gitName, GIT_COMMITTER_NAME: options.gitName } : {}),
  ...(options.gitEmail ? { GIT_AUTHOR_EMAIL: options.gitEmail, GIT_COMMITTER_EMAIL: options.gitEmail } : {}),
  ...env,
  HOME: '/tmp/mainworks-home',
  GRAPHYARD_CLI: options.cli,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'safe.directory',
  GIT_CONFIG_VALUE_0: '*',
});

/** GY-4343: spawn one SSH session over multiplexed `words`, forwarding SIGTERM/SIGINT and cleaning up listeners on exit or error. */
export function spawnSshSession(
  words: readonly string[],
  command: string,
  handlers: {
    stdin?: string;
    onStdout?: (chunk: Buffer) => void;
    onStderrLine?: (line: string, write: (text: string) => void) => void;
    onError?: (error: Error) => void;
    beforeClose?: () => Promise<void>;
  } = {},
): Promise<number> {
  return new Promise<number>(resolve => {
    const child = spawn('ssh', [...words, command], { stdio: ['pipe', 'pipe', 'pipe'] });
    const forward = (signal: NodeJS.Signals) => { try { child.kill(signal); } catch {} };
    const cleanup = () => { process.off('SIGTERM', forward); process.off('SIGINT', forward); };
    const write = (text: string) => { child.stdin.write(text); };
    process.on('SIGTERM', forward);
    process.on('SIGINT', forward);
    child.stdin.on('error', () => {});
    if (handlers.stdin) write(handlers.stdin);
    if (handlers.onStdout) child.stdout.on('data', handlers.onStdout);
    if (handlers.onStderrLine) createInterface({ input: child.stderr }).on('line', line => handlers.onStderrLine!(line, write));
    child.on('error', error => { cleanup(); handlers.onError?.(error); resolve(255); });
    child.on('close', status => { cleanup(); void (handlers.beforeClose?.() ?? Promise.resolve()).then(() => resolve(status ?? 255)); });
  });
}

/** GY-4343: tear down an SSH session's timer, cleanup tasks (lease release, remote run/transport close) and scratch directory. */
export async function cleanupSshSession(options: {
  timer?: ReturnType<typeof setInterval> | null;
  tasks?: readonly (() => unknown | Promise<unknown>)[];
  scratch?: string;
}): Promise<void> {
  if (options.timer) clearInterval(options.timer);
  for (const task of options.tasks ?? []) await Promise.resolve().then(task).catch(() => {});
  if (options.scratch) await rm(options.scratch, { recursive: true, force: true }).catch(() => {});
}
const isSshTransportError = (error: any) => error?.status === 255 || Boolean(error?.timedOut);
const hostKeyChanged = (error: any) => /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(`${error?.stderr ?? ''}\n${error?.message ?? ''}`);
const sshPermissionDenied = (error: any) => /permission denied/i.test(`${error?.stderr ?? ''}\n${error?.message ?? ''}`);
export const isSshKeyRefusal = (reason: string) => /refused this session's SSH key \(Permission denied\)/i.test(reason);
const sshFailure = (target: string, error: any, knownHosts: string) => hostKeyChanged(error)
  ? `${target}'s SSH host key changed: remove its old line from ${knownHosts} if you rebuilt the host`
  : sshPermissionDenied(error)
    ? `${target} refused this session's SSH key (Permission denied): authorize this machine's key on ${target} or run with an SSH identity that can reach it`
    : `${target} is unreachable over SSH: ${lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 15 seconds' : String(error?.message ?? error))}`;
async function sshShare(target: string, verb: string, input: string, action: string, run: ChildRun, knownHosts: string) {
  try { await sshPipe(target, verb, input, run, knownHosts); }
  catch (error: any) {
    const detail = isSshTransportError(error) ? sshFailure(target, error, knownHosts) : lastLine(String(error?.stderr ?? '')).replace(/^graphyard-host-shim refuses(?: the key)?: /, '') || `exit ${error?.status}`;
    throw new Error(`${target} was not ${action}: ${detail}`);
  }
}
const shimUpdateForm = (verbs?: readonly string[] | null): 'v2' | 'v1' | null =>
  verbs?.includes('update-shim:2') ? 'v2' : verbs?.includes('update-shim:1') ? 'v1' : null;

function noDockerReason(name: string, output: string, login?: string) {
  const [, enabled, active] = /^docker-unit (\S*) ?(\S*)$/m.exec(output) ?? [];
  if (active === 'failed') return `${name} answers but its Docker failed (docker.service failed): see journalctl --user -u docker.service as ${hostUser} there, or run ${hostAddCommand(name, login)}`;
  if (enabled && enabled !== 'enabled') return `${name} answers but its Docker is not enabled (docker.service is ${enabled}), so it stops at reboot: run ${hostAddCommand(name, login)}`;
  return `${name} answers but its Docker does not: run ${hostAddCommand(name, login)}`;
}

export async function probeHost(target: string | null, run: ChildRun = defaultChildRun, knownHosts = hostKnownHostsFile(), login?: string) {
  let output: string;
  try { output = String(await (target ? ssh(target, 'probe', run, knownHosts) : run('sh', ['-c', hostProbeScript], { timeoutMs: 15_000 }))); }
  catch (error: any) {
    if (!target) return { ok: false as const, reason: `this machine could not be read: ${lastLine(String(error?.stderr ?? '')) || String(error?.message ?? error)}` };
    return { ok: false as const, reason: isSshTransportError(error) ? sshFailure(target, error, knownHosts) : `${target} does not answer graphyard-host-shim's probe: run ${hostAddCommand(target, login)}` };
  }
  const reading = parseHostProbe(output);
  if (!reading) return { ok: false as const, reason: noDockerReason(target ?? 'this machine', output, login) };
  const missing = target ? missingTrialVerbs(reading) : [];
  if (missing.length) return { ok: false as const, update: true, reason: outdatedShimReason(target!, missing, login), shim: reading.shim, verbs: reading.verbs };
  return { ok: true as const, ...reading };
}

/** GY-3896, GY-4278, GY-4313: skip retrying a missing-signers error only when this release already tried it; other errors retry hourly. */
export const skipHostHelperUpdate = (host: { updateError?: string; updateFailedAt?: string; updateDigest?: string } | undefined, now: number): boolean =>
  Boolean(host?.updateError && (
    isMissingSignersUpdateError(host.updateError)
      ? host.updateDigest === hostShimDigest
      : Boolean(host.updateFailedAt && now - Date.parse(host.updateFailedAt) < 3_600_000)
  ));

async function replaceHelperOverLogin(target: string, run: ChildRun, knownHosts: string, login?: string): Promise<boolean> {
  try {
    const loginTarget = login ?? await resolveLoginTarget(target, { run });
    const script = hostHelperReplaceScript(await localPublicKey());
    await ensureKnownHostsDirectory(knownHosts);
    await run('ssh', [...sshBaseArgs(knownHosts), ...sshTarget(loginTarget), `sudo -n sh -c ${shellQuote(script)}`], { timeoutMs: 30_000 });
    return true;
  } catch {
    return false;
  }
}

/** GY-3780, GY-3879, GY-3891, GY-4302: send this release's shim to a host on another one, signed for update-shim:2 (supplying MAINWORKS_SIGNERS when sshd accepts it) or unsigned once to migrate from update-shim:1: null once the host took it, else why not. */
async function updateHostShim(target: string, run: ChildRun, knownHosts: string, form: 'v1' | 'v2' = 'v2'): Promise<string | null> {
  let payload: string, body: string;
  try { payload = hostShimScriptWithSigner(helperSigner()); body = form === 'v2' ? signHelper(payload) + payload : payload; }
  catch (error: any) { return `this machine could not sign the helper: ${String(error?.message ?? error).split('\n')[0]}`; }
  const signersOption = form === 'v2' ? ['-o', 'SetEnv=MAINWORKS_SIGNERS=/etc/ssh/graphyard_helper_signers'] : [];
  try { await sshPipe(target, `update-shim ${sha256(payload)}`, body, run, knownHosts, signersOption); return null; }
  catch (error: any) { return lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 15 seconds' : error?.status !== undefined ? `exit ${error.status}` : lastLine(String(error?.message ?? '')) || 'exit signal'); }
}

/** GY-4302, GY-4313: try advertised update-shim forms (v2 then v1); if a stale pre-MAINWORKS_SIGNERS helper still raises KeyError, replace it over the existing login SSH door. */
async function updateHostShimWithFallback(target: string, verbs: readonly string[] | null | undefined, run: ChildRun, knownHosts: string, login?: string): Promise<string | null> {
  const forms: ('v2' | 'v1')[] = [
    ...(verbs?.includes('update-shim:2') ? ['v2' as const] : []),
    ...(verbs?.includes('update-shim:1') ? ['v1' as const] : []),
  ];
  let updateError: string | null = 'no update form';
  for (const form of forms) {
    updateError = await updateHostShim(target, run, knownHosts, form);
    if (!updateError) return null;
  }
  if (updateError && isMissingSignersUpdateError(updateError) && await replaceHelperOverLogin(target, run, knownHosts, login)) return null;
  return updateError;
}

/** GY-4262, GY-4302, GY-4313: install this Lead's host helper on a build machine whose reading marked it older; null once current, else the command's error. */
export async function refreshHostHelper(target: string, options: { run?: ChildRun; knownHosts?: string; login?: string } = {}): Promise<string | null> {
  const run = options.run ?? defaultChildRun, knownHosts = options.knownHosts ?? hostKnownHostsFile();
  const probe = await probeHost(target, run, knownHosts, options.login);
  if (!probe.ok && !('update' in probe)) return probe.reason;
  if (probe.shim === hostShimDigest) return null;
  if (!shimUpdateForm(probe.verbs)) return `${target}'s helper cannot self-update: ${hostAddCommand(target, options.login)}`;
  const updateError = await updateHostShimWithFallback(target, probe.verbs, run, knownHosts, options.login);
  if (updateError) return updateError;
  const updated = await probeHost(target, run, knownHosts, options.login);
  return !updated.ok ? updated.reason : updated.shim === hostShimDigest ? null : 'it took the update but still runs the older helper';
}

async function opensPlainShell(target: string, run: ChildRun, knownHosts: string) {
  try { return String(await ssh(target, 'echo mainworks-plain-shell', run, knownHosts)).includes('mainworks-plain-shell') ? 'yes' : 'no'; }
  catch (error: any) { return isSshTransportError(error) ? sshFailure(target, error, knownHosts) : 'no'; }
}

async function operatorLogin(target: string, run: ChildRun = defaultChildRun, account = userInfo().username, knownHosts = hostKnownHostsFile()) {
  const login = `${account}@${parseSshConfig(await sshConfig(target, run, false)).hostname ?? targetHost(target)}`;
  try {
    await ensureKnownHostsDirectory(knownHosts);
    await run('ssh', [...sshBaseArgs(knownHosts), '-p', '22', login, 'true'], { timeoutMs: 15_000 });
    return { login, unattended: true };
  } catch { return { login, unattended: false }; }
}

async function loginUser(target: string, run: ChildRun) {
  return target.includes('@') ? target.split('@')[0]! : /^user (\S+)$/m.exec(await sshConfig(target, run, false))?.[1] ?? hostUser;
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
  const file = options.file ?? hostsFile(), run = options.run ?? defaultChildRun, knownHosts = knownHostsFor(options);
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
  const existing = await readHosts(file), login = await resolveLoginTarget(target, { run }), host = targetHost(login);
  const inCluster = existing.find(entry => entry.target === target || targetHost(entry.target) === targetHost(target) || targetHost(entry.target) === host || entry.login === login || (entry.login ? targetHost(entry.login) === host : false));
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
  const current = candidates.find((_, i) => { const p = probes[i]!; return p.ok && p.shim === hostShimDigest; });
  if (current) return { ...(await recordHost(current, file, run, knownHosts, false, loginTarget, factory)), target: current, prepared: true };
  const updatableIndex = candidates.findIndex((_, i) => { const p = probes[i]!; return 'shim' in p && p.shim !== hostShimDigest && Boolean(shimUpdateForm(p.verbs)); });
  if (updatableIndex >= 0) {
    const updatable = candidates[updatableIndex]!, probed = probes[updatableIndex]!;
    const updateError = await updateHostShimWithFallback(updatable, 'verbs' in probed ? probed.verbs : null, run, knownHosts, loginTarget);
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

async function hostKeys(target: string, run: ChildRun) {
  const { hostname, port } = parseSshConfig(await sshConfig(target, run));
  const output = String(await Promise.resolve(run('ssh-keyscan', ['-T', '5', '-p', port ?? '22', hostname ?? targetHost(target)], { timeoutMs: 10_000 })).catch(() => ''));
  return new Set([...output.matchAll(/^\S+ ((?:ssh|ecdsa|sk)-\S+ \S+)$/gm)].map(match => match[1]!));
}

async function recordHost(target: string, file: string, run: ChildRun, knownHosts: string, checkOperator = true, login?: string, factory?: string) {
  const hosts = await readHosts(file);
  if (hosts.some(host => host.target === target)) {
    return { added: false, target, hosts: await updateHosts(file, hosts, host => host.target === target ? { login, factory } : null) };
  }
  if (hosts.length) {
    const [keys, ...others] = await Promise.all([target, ...hosts.map(host => host.target)].map(name => hostKeys(name, run)));
    const matched = hosts.find((_, index) => [...others[index]!].some(key => keys!.has(key)));
    if (matched) {
      return { added: false, target, matched: matched.target, hosts: await updateHosts(file, hosts, host => host.target === matched.target ? { factory } : null) };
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
  await updateRemovedHosts(file, removed => removed.delete(target));
  return { added: true, target, hosts: next, probe: probe.ok ? probe : null, operator: checkOperator ? await operatorLogin(target, run, userInfo().username, knownHosts) : null };
}

export const sshEd25519PublicKeyPattern = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}(?: [A-Za-z0-9@._+-]{1,100})?$/;

export async function shareHost(target: string, publicKey: string, options: { remove?: boolean; run?: ChildRun; knownHosts?: string } = {}) {
  await sshShare(target, options.remove ? 'unshare' : 'share', `${publicKey}\n`, options.remove ? 'unshared' : 'shared', options.run ?? defaultChildRun, options.knownHosts ?? hostKnownHostsFile());
  return publicKey.trim().split(/\s+/)[2] ?? 'that key';
}

export async function shareHostKeySigned(target: string, publicKey: string, options: { run?: ChildRun; knownHosts?: string; configHome?: string } = {}) {
  const trimmed = publicKey.trim();
  if (!sshEd25519PublicKeyPattern.test(trimmed)) throw new Error(`${target} was not shared: not one ssh-ed25519 public key line`);
  helperSigner(options.configHome);
  const payload = `${trimmed}\n`;
  await sshShare(target, 'share-key', signHelper(payload, options.configHome) + payload, 'shared', options.run ?? defaultChildRun, options.knownHosts ?? hostKnownHostsFile(options.configHome));
  return trimmed.split(/\s+/)[2] ?? 'that key';
}

function mergeClusterHosts(local: readonly HostRecord[], remote: readonly HostRecord[], factory?: string): HostRecord[] {
  const normalized = remote
    .filter(entry => typeof entry?.target === 'string' && hostTargetPattern.test(entry.target))
    .map(entry => {
      const factories = mergeFactories(entry.factories, entry.factory, factory);
      return {
        target: entry.target,
        addedAt: typeof entry.addedAt === 'string' && entry.addedAt ? entry.addedAt : new Date().toISOString(),
        ...(typeof entry.sessions === 'number' ? { sessions: entry.sessions } : {}),
        ...(typeof entry.login === 'string' && entry.login ? { login: entry.login } : {}),
        ...(typeof entry.hotCelsius === 'number' ? { hotCelsius: entry.hotCelsius } : {}),
        ...(factories.length ? { factories } : {}),
      };
    });
  return deduplicateHostRecords([...local, ...normalized]);
}

export interface ClusterJoinResult { target: string; added: boolean; error?: string }

const clusterJoinAttempted = new Map<string, number>();
const clusterJoinRetryMs = 10 * 60_000;

export async function syncClusterHosts(options: {
  url: string; host?: string; token: string; publicKey?: string; file?: string; knownHosts?: string; localHost?: string;
  factory?: string; previous?: readonly HostReading[]; force?: boolean; fetch?: typeof fetch; timeoutMs?: number;
}): Promise<{ hosts: HostRecord[]; joined: ClusterJoinResult[] }> {
  const file = options.file ?? hostsFile(), base = options.url.replace(/\/+$/, ''), fetcher = options.fetch ?? fetch, timeoutMs = options.timeoutMs ?? 20_000;
  const headers: Record<string, string> = { Authorization: `Bearer ${options.token}`, ...(options.factory ? { 'X-Mainworks-Factory': options.factory } : {}) };
  const listResponse = await fetcher(`${base}/hosts`, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!listResponse.ok) throw new Error(`cluster host list from ${options.host ?? base} answered HTTP ${listResponse.status}`);
  const listed = await listResponse.json() as { hosts?: HostRecord[] };
  const remoteHosts = Array.isArray(listed.hosts) ? listed.hosts : [];
  const [local, removed] = await Promise.all([readHosts(file), readRemovedHosts(file)]);
  const filterActive = (entries: HostRecord[]) => options.force ? entries : entries.filter(entry => !removed.has(entry.target));
  const activeRemote = filterActive(remoteHosts);
  if (!activeRemote.length) return { hosts: local, joined: [] };

  const now = Date.now(), localTargets = new Set(local.map(entry => entry.target));
  const awayTargets = new Set((options.previous ?? []).filter(reading => reading.away && !reading.bench).map(reading => reading.host));
  const needsJoin = activeRemote.map(entry => entry.target).filter(target =>
    options.force || !localTargets.has(target) || (awayTargets.has(target) && now - (clusterJoinAttempted.get(`${base}|${target}`) ?? 0) >= clusterJoinRetryMs));

  let joined: ClusterJoinResult[] = [], effectiveRemote = activeRemote;
  if (needsJoin.length) {
    for (const target of needsJoin) clusterJoinAttempted.set(`${base}|${target}`, now);
    const joinResponse = await fetcher(`${base}/hosts/join`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: (options.publicKey ?? await localPublicKey()).trim(), ...(options.localHost ? { host: options.localHost } : {}), ...(options.factory ? { factory: options.factory } : {}), targets: needsJoin }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!joinResponse.ok) {
      const detail = await joinResponse.text().catch(() => '');
      throw new Error(`cluster host join on ${options.host ?? base} answered HTTP ${joinResponse.status}${detail ? `: ${detail}` : ''}`);
    }
    const payload = await joinResponse.json() as { hosts?: HostRecord[]; results?: ClusterJoinResult[] };
    if (Array.isArray(payload.hosts)) effectiveRemote = filterActive(payload.hosts);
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
  const file = options.file ?? hostsFile(), hosts = await readHosts(file);
  if (!hosts.some(host => host.target === target)) return { removed: false, hosts };
  const next = hosts.filter(host => host.target !== target);
  await writeHosts(file, next);
  await updateRemovedHosts(file, removed => { removed.add(target); return true; });
  return { removed: true, hosts: next };
}

const sessionHelperReason = (target: string, probe: Awaited<ReturnType<typeof probeHost>>, login?: string) =>
  probe.ok && probe.verbs?.includes('run-session:1') ? null : probe.ok || probe.update ? `${target}'s helper is older than this release and takes no sessions: run ${hostAddCommand(target, login)} first` : probe.reason;
export async function sessionHelperProblem(target: string, run: ChildRun = defaultChildRun): Promise<string | null> {
  return sessionHelperReason(target, await probeHost(target, run));
}

export async function setHostSessions(target: string, sessions: number, options: { file?: string; run?: ChildRun } = {}) {
  const file = options.file ?? hostsFile();
  if (!Number.isSafeInteger(sessions) || sessions < 0 || sessions > 64) throw new Error(`Name how many sessions ${target} takes at once, 0 to 64: got ${sessions}`);
  const hosts = await readHosts(file);
  if (!hosts.some(host => host.target === target)) throw new Error(`${target} is not added yet (add it with mainworks host add ${target} first)`);
  const problem = sessions ? await sessionHelperProblem(target, options.run) : null;
  if (problem) throw new Error(problem);
  await updateHosts(file, hosts, host => host.target === target ? { sessions } : null);
}

const lacksHelperVerbs = (probe: Awaited<ReturnType<typeof probeHost>>) =>
  probe.shim !== undefined && missingHelperVerbs({ shim: probe.shim, verbs: probe.verbs ?? null }).length > 0;

export async function readHostReadings(previous: HostReading[], options: { file?: string; knownHosts?: string; run?: ChildRun; local?: string; update?: boolean; factory?: string; log?: (line: string) => void } = {}): Promise<HostReading[]> {
  const knownHosts = knownHostsFor(options), factory = options.factory?.trim();
  // GY-4302: keep tailnet-peers.json fresh from the unconfined loop so confined Lead sessions can resolve tailnet addresses without /run/tailscale.
  if (options.update && !setting('CONFINEMENT')) {
    await refreshTailnetPeers({ run: options.run }).catch(() => {});
  }
  let listed = await readHosts(options.file).catch(() => []);
  if (factory && listed.length) listed = await updateHosts(options.file ?? hostsFile(), listed, () => ({ factory })).catch(() => listed);
  return Promise.all(([null, ...listed] as (HostRecord | null)[]).map(async record => {
    const target = record?.target ?? null, host = target ?? options.local ?? hostname();
    let login = record?.login, probe = await probeHost(target, options.run, knownHosts, login), updateError: string | undefined, updateFailedAt: string | undefined, updateDigest: string | undefined;
    const was = previous.find(reading => reading.host === host);
    const updateForm = target && lacksHelperVerbs(probe) ? shimUpdateForm(probe.verbs) : null;
    if (options.update && target && updateForm) {
      if (skipHostHelperUpdate(was, Date.now())) ({ updateError, updateFailedAt, updateDigest } = was!);
      else {
        updateError = await updateHostShimWithFallback(target, probe.verbs, options.run ?? defaultChildRun, knownHosts, login) ?? undefined;
        if (!updateError) {
          const updated = await probeHost(target, options.run, knownHosts, login);
          if (lacksHelperVerbs(updated)) updateError = 'it took the update but still runs the older helper';
          else probe = updated;
        }
        if (updateError) { updateFailedAt = new Date().toISOString(); updateDigest = hostShimDigest; }
      }
    }
    const [cooldown, bench] = await Promise.all([target ? sessionCooldown(target, options.file) : null, hostBench(target ?? localBenchKey, options.file)]);
    const failure = { ...(updateError ? { updateError, updateFailedAt, ...(updateDigest ? { updateDigest } : {}) } : {}), ...(cooldown ? { sessionCooldown: cooldown } : {}), ...(bench ? { bench } : {}) };
    const at = new Date().toISOString(), factories = record?.factories?.length ? { factories: record.factories } : {};
    if (!probe.ok) {
      if (target && !login) login = await resolveLoginTarget(target, { run: options.run });
      if (target && isSshKeyRefusal(probe.reason) && !(was?.away && was.reason === probe.reason)) {
        options.log?.(`[hosts] ${probe.reason}`);
      }
      return { host, ...(target ? {} : { local: true }), ...(login ? { login } : {}), ...factories, at, away: true, since: was?.away ? was.since ?? was.at ?? at : at, ...('update' in probe ? { update: true } : {}), ...failure, reason: probe.reason, cores: null, celsius: null, steal: null, runs: null, busy: null, stat: null };
    }
    const older = Boolean(target && (probe.shim !== hostShimDigest || (probe.verbs !== null && trialVerbs.some(verb => !probe.verbs!.includes(verb)))));
    const perInstallPool = Boolean(target && !hasSharedTrialSlots(probe)), memoryCapped = Boolean(target && !hasUncappedTrialMemory(probe)), migrated = Boolean(target && probe.migrated), e2eLocal = Boolean(target && !supportsNetworkedE2e(probeShimVerbs(probe)));
    if (target && (older || perInstallPool || memoryCapped || migrated || updateError) && !login) login = await resolveLoginTarget(target, { run: options.run });
    const takesNone = record?.sessions && target ? sessionHelperReason(target, probe, login) : null;
    const limit = typeof record?.hotCelsius === 'number' && Number.isFinite(record.hotCelsius) ? record.hotCelsius : probe.limit;
    const reading = { host, ...(target ? {} : { local: true }), ...(login ? { login } : {}), ...factories, at, away: false, ...(older ? { older: true } : {}), ...(perInstallPool ? { perInstallPool: true } : {}), ...(memoryCapped ? { memoryCapped: true } : {}), ...(e2eLocal ? { e2eLocal: true } : {}), ...failure, ...(migrated ? { migrated: true } : {}), ...(takesNone ? { takesNone } : {}), cores: probe.cores, celsius: probe.celsius, limit, ...(probe.sensor ? { sensor: probe.sensor } : {}), steal: stealPercent(was?.stat ?? null, probe.stat), runs: probe.runs, busy: probe.load, ...(probe.turboOff === null ? {} : { turboOff: probe.turboOff }), stat: probe.stat, ...(probe.share ? { share: probe.share } : {}) };
    return bench && target ? { ...reading, away: true, since: was?.away ? was.since ?? was.at ?? at : at, reason: bench.reason } : reading;
  }));
}
