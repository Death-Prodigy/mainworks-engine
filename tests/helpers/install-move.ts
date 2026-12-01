// GY-4455: the one stand-in target, stand-in ssh and install fixture every install-move test builds on.
// The source runs `ssh HOST CMD` as `sh -c CMD` with PATH set to $FAKE_TARGET_BIN, so the target is a
// directory of POSIX tools linked from this host plus the scripts a test chooses.
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiOk } from './api.js';
import { gitRepo } from './git-repo.js';
import { atomicPrivateText, atomicPrivateWrite } from '../../src/master/config.js';
import { masterConfigSchema } from '../../src/master/profiles.js';
import { proposedRuntimes } from '../../src/model/registry.js';
import { installDirectory } from '../../src/install/secrets.js';
import { installIdFor } from '../../src/install/types.js';
import { deployUnitOf, proposedInstallUnits, recordInstallUnits } from '../../src/install/units.js';

export const launcher = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));
export const which = (name: string) => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
export const sh = which('sh');

/** Every prerequisite install move checks on the target, answering as a ready host does. */
export const readyTools: Record<string, string> = {
  rsync: 'exit 0',
  docker: '[ "$1" = "info" ] && exit 0\nexit 1',
  systemctl: '[ "$1" = "--user" ] && [ "$2" = "show-environment" ] && exit 0\nexit 1',
  loginctl: '[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1',
  git: 'echo "git version 2.43.0"\nexit 0',
  node: '[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1',
  bwrap: 'exit 0',
  claude: '[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1',
};

async function scripts(dir: string, tools: Record<string, string | null>) {
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(tools)) if (body !== null) await writeFile(join(dir, name), `#!${sh}\n${body}\n`, { mode: 0o755 });
}

/** A stand-in target in DIR: POSIX tools (plus LINKS) linked from this host, the ready tools with TOOLS replacing or (null) dropping any. */
export async function standInTarget(dir: string, tools: Record<string, string | null> = {}, links: string[] = []) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', ...links]) {
    try { await symlink(which(tool), join(dir, tool)); } catch { /* shell builtin or absent */ }
  }
  await scripts(dir, { ...readyTools, ...tools });
}

/** A stand-in source bin in DIR: an ssh that runs each command on the stand-in target, plus TOOLS.
 *  FAKE_SSH_FAIL=1 refuses as an unauthorized key does; FAKE_SSH_LOG records each command. */
export async function standInSource(dir: string, tools: Record<string, string | null> = {}) {
  await scripts(dir, {
    ssh: `if [ "$FAKE_SSH_FAIL" = "1" ]; then
  echo "Permission denied (publickey)." >&2
  exit 255
fi
while [ $# -gt 0 ]; do
  case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac
done
shift
if [ -n "$FAKE_SSH_LOG" ]; then printf '%s\\n' "$*" >> "$FAKE_SSH_LOG"; fi
PATH="$FAKE_TARGET_BIN" exec ${sh} -c "$*"`,
    ...tools,
  });
}

/** A systemctl that logs to $FAKE_<SIDE>_LOG and keeps running and enabled units in $FAKE_<SIDE>_RUNNING
 *  and $FAKE_<SIDE>_ENABLED; a started unit named by $FAKE_CRASH_UNIT never runs. */
export function trackingSystemctl(side: 'TARGET' | 'SOURCE', inactive = 'inactive') {
  const log = `$FAKE_${side}_LOG`, running = `$FAKE_${side}_RUNNING`, enabled = `$FAKE_${side}_ENABLED`;
  const add = (file: string) => `if [ ! -f "${file}" ] || ! grep -qxF "$u" "${file}"; then echo "$u" >> "${file}"; fi`;
  const drop = (file: string) => `grep -vxF "$u" "${file}" > "${file}.tmp" || true; mv "${file}.tmp" "${file}"`;
  const crashed = 'if [ -n "$FAKE_CRASH_UNIT" ] && [ "$u" = "$FAKE_CRASH_UNIT" ]; then continue; fi';
  return `echo "systemctl $*" >> "${log}"
[ "$1" = "--user" ] && shift
cmd="$1"
shift
now=0
case "$cmd" in
  show-environment|daemon-reload) exit 0 ;;
  start) for u in "$@"; do ${crashed}; ${add(running)}; done ;;
  is-active)
    if [ -f "${running}" ] && grep -qxF "$1" "${running}"; then echo active; exit 0; fi
    echo ${inactive}
    exit 3 ;;
  stop) for u in "$@"; do if [ -f "${running}" ]; then ${drop(running)}; fi; done ;;
  enable)
    for u in "$@"; do
      if [ "$u" = "--now" ]; then now=1; continue; fi
      ${add(enabled)}
      if [ "$now" = "1" ]; then ${crashed}; ${add(running)}; fi
    done ;;
  disable)
    for u in "$@"; do
      if [ "$u" = "--now" ]; then now=1; continue; fi
      if [ -f "${enabled}" ]; then ${drop(enabled)}; fi
      if [ "$now" = "1" ] && [ -f "${running}" ]; then ${drop(running)}; fi
    done ;;
  *) exit 1 ;;
esac
exit 0`;
}

/** A curl answering the moved install's health check as $FAKE_HEALTH_MODE says: never, healthy, wrong-commit or second-try. */
export const healthCurl = `echo "curl $*" >> "$FAKE_TARGET_LOG"
count=0
if [ -n "$FAKE_HEALTH_COUNT" ]; then
  [ -f "$FAKE_HEALTH_COUNT" ] && count=$(cat "$FAKE_HEALTH_COUNT")
  count=$((count + 1))
  echo "$count" > "$FAKE_HEALTH_COUNT"
fi
case "$FAKE_HEALTH_MODE" in
  never) echo "curl: (7) Failed to connect to 127.0.0.1: Connection refused" >&2; exit 7 ;;
  healthy) printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_EXPECTED_COMMIT" ;;
  wrong-commit) printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_WRONG_COMMIT" ;;
  second-try)
    if [ "$count" -lt 2 ]; then echo "curl: (7) Failed to connect to 127.0.0.1: Connection refused" >&2; exit 7; fi
    printf '{"ok":true,"healthy":true,"commit":"%s"}\\n200\\n' "$FAKE_EXPECTED_COMMIT" ;;
  *) exit 1 ;;
esac`;

/** Collects the commands an injected `stop` was asked to run. */
export function stopRecorder() {
  const calls: string[][] = [];
  return { calls, stop: async (commands: string[][]) => { calls.push(...commands); } };
}

/**
 * The install of owner/project on old-host to move: a checkout in SCRATCH/checkout whose master.json
 * points at the control plane URL with TOKEN, its install units recorded in UNITS, and one claude
 * account on old-host applied with ADMIN. `accountHost` reads where that account now lives.
 */
export async function moveFixture(scratch: string, options: {
  url: string; admin: string; token: string; configHome: string; units?: string; registry?: Record<string, unknown>;
  /** Makes the checkout at ROOT; a fresh repository by default. */
  checkout?: (root: string) => Promise<unknown>;
}) {
  const { url, admin, token, configHome, units = join(scratch, 'units') } = options;
  const root = join(scratch, 'checkout'), directory = installDirectory(installIdFor('owner/project'), configHome);
  await (options.checkout ?? (root => gitRepo({ root, files: { 'README.md': 'fixture\n' } })))(root);
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(units, { recursive: true });
  await mkdir(configHome, { recursive: true });
  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1, url, credentialFile, repository: 'owner/project', baseBranch: 'main',
    cliPath: launcher, hostId: 'old-host', masterAgentName: 'master', workers: [],
  }));
  const recorded = await recordInstallUnits(root, proposedInstallUnits(root, 'owner/project', units));
  for (const name of [recorded.master, deployUnitOf(recorded)]) await writeFile(join(units, name), '[Service]\n');
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
      models: [{ name: 'default', id: null }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
      reason: 'fixture',
      ...options.registry,
    },
  });
  const accountHost = async () => (await apiOk(url, token, 'agent-registry/document')).accounts[0].credential.host as string;
  return { root, directory, units, recorded, credentialFile, accountHost };
}
