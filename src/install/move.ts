// `mainworks install move --to HOST` (GY-3318): moves an install to another host over SSH (rsync)
// or into a stand-in directory (--into, in process), checking prerequisites and readability first,
// carrying install/credential/machine/worktree files, provisioning the trial image, re-pointing
// accounts, copying the database, optionally starting and verifying the target, and rolling back on failure.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCredentialFile } from '../private-file.js';
import { registryCommand } from '../cli/master-registry.js';
import { readDaemonState } from '../daemon/state.js';
import { dockerBytes } from '../daemon/leftovers.js';
import { masterConfigSchema } from '../master/profiles.js';
import { runtimeAdapter } from '../master/runtimes.js';
import type { AgentRegistry } from '../model/registry.js';
import { publishedSourceImages } from './adapters.js';
import { DEPLOY_KEY_FILE } from './deploy-key.js';
import { installDirectory, installRecordSchema, readInstallRecord } from './secrets.js';
import { installIdFor } from './types.js';
import { deployUnitOf, readInstallUnits, userUnitDirectory } from './units.js';
import { localUnit } from './local.js';
import { provisionTrialImage, trialImagePlan, trialImageStartCommand } from './trial-image.js';
import { commandFailure, shellQuote, type CommandResult, type RunOptions, type Transport } from './transport.js';
import { persistLoopStateScope } from '../loop-state.js';
import { deduplicateHostRecords, hostAddCommand, ownerMachineDirectory, parseHostRecords, sshTarget } from '../hosts.js';
import { standardConfigPair, stateDirectory } from './layout.js';
import { recordedCommit } from '../release.js';
import { cliCommit } from '../protocol-version.js';
import { tailnetShare } from '../up.js';
import { servesInstall, type ServeStatus } from '../team-access.js';
import { sshOrigin } from '../merger-mode.js';
import { probeRemoteWithDeployKey } from '../merge-writer/executor.js';

export interface MoveApi { read(path: string): Promise<any>; write(path: string, data: unknown): Promise<any> }
export interface MoveDependencies {
  configHome?: string; unitDirectory?: string; api?: MoveApi; transport?: Transport;
  stop?: (commands: string[][]) => Promise<void>; start?: (commands: string[][]) => Promise<void>; disable?: (commands: string[][]) => Promise<void>;
  run?: (program: string, args: string[]) => Promise<void>;
  healthTimeoutMs?: number; healthIntervalMs?: number; unitSettleMs?: number;
}

type Exec = (program: string, args: string[]) => Promise<void>;
type RemoteExec = (program: string, args: string[], options?: RunOptions) => Promise<CommandResult>;
type CopyOptions = { dest?: string; exclude?: string[]; mode?: number; contents?: boolean };
type Semver = readonly [number, number, number];
type TargetCheck = readonly [program: string | ((exec: RemoteExec) => Promise<CommandResult>), args: string[], check: (r: CommandResult) => [string, string] | null, requires?: 'systemd' | 'git', warn?: boolean];
type GitRemoteCheck = { remote: string; repository: string; keyFile: string; deployKey: string };
type LoginHomeCheck = { url: string; host: string | null };

const firstLine = (text: string) => text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
const detailOf = (result: CommandResult) => { const d = firstLine(result.stderr || result.stdout); return d ? ` (${d})` : ''; };
const commandOutput = (result: CommandResult) => [result.stderr, result.stdout].map(s => s.trim()).filter(Boolean).join('\n') || `exited with ${result.code}`;
const special = (entry: Stats) => !entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink();
const existingAncestor = (dir: string) => `p=${shellQuote(dir)}; while [ ! -e "$p" ] && [ ! -L "$p" ]; do parent=$(dirname "$p"); [ "$parent" = "$p" ] && break; p=$parent; done;`;

const capture = (program: string, args: string[], options: RunOptions = {}): Promise<CommandResult> => new Promise(accept => {
  const child = spawn(program, args, { stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: options.timeout });
  let stdout = '', stderr = '';
  child.stdout?.on('data', chunk => { stdout += chunk; });
  child.stderr?.on('data', chunk => { stderr += chunk; });
  child.on('error', error => accept({ stdout, stderr: `${stderr}${stderr ? '\n' : ''}${error.message}`, code: 1 }));
  child.on('close', code => accept({ stdout, stderr, code: code ?? 1 }));
  if (options.input !== undefined) { child.stdin?.on('error', () => {}); child.stdin?.end(options.input); }
});

const run: Exec = async (program, args) => {
  const res = await capture(program, args);
  if (res.code !== 0) throw new Error(`${program} ${args.join(' ')} exited with ${res.code}: ${res.stderr.trim().split('\n').slice(-3).join(' ')}`);
};

function credentialFiles(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const entry of value) credentialFiles(entry, found);
  else if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) {
    if (key === 'credentialFile' && typeof entry === 'string') found.add(entry); else credentialFiles(entry, found);
  }
  return found;
}

function masterApi(url: string, token: string): MoveApi {
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${url}/api/${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
      .catch(error => { throw new Error(`The control plane at ${url} is unreachable (${error.message}); the move checks leases and re-points accounts through it, so start it and rerun`); });
    const body = await response.json();
    if (!response.ok) throw new Error(`${path}: ${JSON.stringify(body)}`);
    return body;
  };
  return { read: path => call(path), write: (path, data) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(data) }) };
}

function worktreeRepositories(root: string, carried: string[]): string[] {
  const releases = join(stateDirectory(root), 'cli-releases');
  const trees = [root, ...(existsSync(releases) ? readdirSync(releases, { withFileTypes: true }) : []).filter(e => e.isDirectory()).map(e => join(releases, e.name))];
  const gitdir = (t: string) => { try { const m = /^gitdir: (.+)$/m.exec(readFileSync(join(t, '.git'), 'utf8')); return m ? resolve(m[1].trim()) : null; } catch { return null; } };
  const common = (r: string) => { try { return resolve(r, readFileSync(join(r, 'commondir'), 'utf8').trim()); } catch { return dirname(dirname(r)); } };
  return [...new Set(trees.map(gitdir).filter((e): e is string => !!e && existsSync(e)).map(common))]
    .filter(entry => !carried.some(base => entry === base || entry.startsWith(`${base}/`)));
}

function scanFiles(paths: string[], skip: string[]) {
  const unreadable: string[] = [], skipped: string[] = [], seen = new Set<string>();
  let bytes = 0;
  const visit = (path: string) => {
    if (skip.includes(path) || seen.has(path)) return;
    seen.add(path);
    try {
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) return;
      if (special(entry)) skipped.push(path);
      else if (entry.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
      else { accessSync(path, constants.R_OK); if (entry.isFile()) bytes += entry.size; }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.push(path); }
  };
  for (const path of paths) visit(path);
  return { unreadable: [...new Set(unreadable)], skipped: [...new Set(skipped)], bytes };
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[unit]}`;
}

async function probeTargetFreeBytes(directory: string, execCommand: RemoteExec): Promise<number | null> {
  const result = await execCommand('sh', ['-c', `${existingAncestor(directory)} df -Pk "$p"`]);
  const lines = result.code === 0 ? result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [];
  if (lines.length < 2) return null;
  const cols = lines.at(-1)!.split(/\s+/), capIndex = cols.findIndex((col, idx) => idx >= 4 && /^(?:\d+%|-)$/.test(col));
  const kb = Number(capIndex >= 4 ? cols[capIndex - 1] : cols[3]);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

async function dockerVolumeBytes(volume: string): Promise<number> {
  const result = await capture('docker', ['system', 'df', '-v', '--format', 'json'], { timeout: 30_000 });
  if (result.code !== 0) return 0;
  try {
    const row = ((JSON.parse(result.stdout) as { Volumes?: { Name?: string; Size?: string }[] }).Volumes ?? []).find(e => e.Name === volume);
    return row ? dockerBytes(row.Size) : 0;
  } catch { return 0; }
}

/** Stages content in a temporary file and transfers it to `to:destPath` with rsync. */
async function stageAndRsync(to: string, exec: Exec, destPath: string, content: string, mode: number) {
  const scratch = await mkdtemp(join(tmpdir(), 'mainworks-move-'));
  try {
    const staged = join(scratch, basename(destPath));
    await writeFile(staged, content, { mode });
    await exec('rsync', ['-a', '--mkpath', `--chmod=F${mode.toString(8)}`, staged, `${to}:${destPath}`]);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** Unified file/probe interface over either a local `--into` directory or SSH + rsync to `to`. */
function createTarget(to: string, into: string | undefined, exec: Exec, remoteExec: RemoteExec, canSsh: () => boolean) {
  const intoRoot = into ? resolve(into) : null;
  const dest = (path: string) => join(intoRoot!, path);
  const ensureParent = (full: string) => mkdir(dirname(full), { recursive: true, mode: 0o700 });
  return {
    exists: (path: string) => !!intoRoot && existsSync(dest(path)),
    hasDir: async (path: string) => intoRoot ? existsSync(dest(path)) : canSsh() && (await remoteExec('test', ['-d', path])).code === 0,
    hasAnyFile: async (paths: string[]) => intoRoot
      ? paths.some(path => existsSync(dest(path)))
      : canSsh() && (await remoteExec('sh', ['-c', paths.map(path => `test -f ${shellQuote(path)}`).join(' || ')])).code === 0,
    async readText(destPath: string): Promise<string | null> {
      if (intoRoot) return readFile(dest(destPath), 'utf8').catch(() => null);
      return canSsh() ? (await remoteExec('cat', [destPath]).then(r => r.code === 0 ? r.stdout : null)) : null;
    },
    async writeText(destPath: string, content: string, mode = 0o600) {
      if (!intoRoot) return stageAndRsync(to, exec, destPath, content, mode);
      const full = dest(destPath);
      await ensureParent(full); await writeFile(full, content, { mode }); await chmod(full, mode);
    },
    async copy(path: string, extra: CopyOptions = {}) {
      const exclude = extra.exclude ?? [], destPath = extra.dest ?? path;
      if (!intoRoot) {
        return exec('rsync', ['-a', '--no-D', '--mkpath', ...exclude.flatMap(e => ['--exclude', `/${e}`]), ...(extra.mode !== undefined ? [`--chmod=F${extra.mode.toString(8)}`] : []), extra.contents ? `${path}/` : path, `${to}:${destPath}`]);
      }
      const targetPath = dest(destPath);
      await ensureParent(targetPath);
      await cp(path, targetPath, { recursive: true, verbatimSymlinks: true, filter: async candidate => !exclude.some(e => candidate === join(path, e)) && !special(await lstat(candidate)) });
      if (extra.mode !== undefined) await chmod(targetPath, extra.mode);
    },
    async symlink(linkPath: string, linkTarget: string) {
      if (!intoRoot) return exec('ssh', [to, `mkdir -p ${shellQuote(dirname(linkPath))} && ln -sfn ${shellQuote(linkTarget)} ${shellQuote(linkPath)}`]);
      const full = dest(linkPath);
      await ensureParent(full); await rm(full, { recursive: true, force: true }); await symlink(linkTarget, full);
    },
    async remove(destPath: string) {
      if (intoRoot) return rm(dest(destPath), { force: true });
      const res = await remoteExec('rm', ['-f', destPath], { timeout: 60_000 });
      if (res.code !== 0) throw commandFailure('rm', res);
    },
  };
}

const targetTransport = (to: string, exec: Exec): Transport => ({
  description: `${to} over SSH`,
  async exec(program, args, options = {}) {
    const result = await capture('ssh', [to, [program, ...args].map(shellQuote).join(' ')], options);
    if (result.code !== 0 && !options.allowFailure) throw commandFailure(program, result);
    return result;
  },
  putFile: (path, content, mode) => stageAndRsync(to, exec, path, content, mode),
});

const composeServerField = (composeFile: string, field: string): string | null => {
  try { return new RegExp(`^\\s*server:\\s*\\n(?:[ \\t]+[^\\n]*\\n)*?[ \\t]+${field}`, 'm').exec(readFileSync(composeFile, 'utf8'))?.[1] ?? null; } catch { return null; }
};
const composeServerImage = (composeFile: string) => composeServerField(composeFile, 'image:\\s*["\']?([^"\'\\s]+)["\']?');
const composeServerPort = (composeFile: string) => {
  const port = Number(composeServerField(composeFile, 'ports:\\s*(?:\\[\\s*)?["\']?(?:[^:"\'\\s]+:)?(\\d+):\\d+["\']?'));
  return Number.isInteger(port) && port > 0 ? port : null;
};

const healthCommit = (body: unknown): string | null => {
  if (!body || typeof body !== 'object') return null;
  const r = body as Record<string, unknown>;
  for (const v of [r.commit, r.revision]) { const s = typeof v === 'string' ? v.trim().toLowerCase() : ''; if (/^[0-9a-f]{40}$/.test(s)) return s; }
  return null;
};

const parseSemver = (text: string): Semver | null => {
  const m = /^\s*(?:>=|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
};
const semverAtLeast = (found: Semver, required: Semver) =>
  found[0] !== required[0] ? found[0] > required[0] : found[1] !== required[1] ? found[1] > required[1] : found[2] >= required[2];

function declaredNodeRequirement(cliPath: string): { raw: string; min: Semver } | null {
  for (const dir of [dirname(dirname(cliPath)), fileURLToPath(new URL('../..', import.meta.url))]) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.engines?.node, min = typeof raw === 'string' ? parseSemver(raw) : null;
      if (min) return { raw: raw.trim(), min };
    } catch { /* try next */ }
  }
  return null;
}

function accountRuntimeClis(registry: AgentRegistry, from: string): string[] {
  const kinds = new Map(registry.runtimes.map(runtime => [runtime.name, runtime.launch.kind]));
  return [...new Set(registry.accounts
    .filter(account => account.enabled !== false && account.credential.host === from)
    .map(account => {
      const kind = kinds.get(account.runtime) ?? account.runtime;
      const adapter = runtimeAdapter(kind);
      return adapter?.headless?.program ?? adapter?.recipe?.program ?? kind;
    }))];
}

async function gitRemoteCheck(root: string, directory: string, config: ReturnType<typeof masterConfigSchema.parse>): Promise<GitRemoteCheck | null> {
  const writer = config.run?.mergeWriter;
  if (writer?.tokenFile || writer?.pushAuth) return null;
  if (!writer?.deployKeyFile && existsSync(join(directory, 'merge-writer.token'))) return null;
  const raw = writer?.deployKeyFile;
  const keyFile = raw ? (raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw) : join(directory, DEPLOY_KEY_FILE);
  if (!existsSync(keyFile)) return null;
  const deployKey = await readFile(keyFile, 'utf8').catch(() => null);
  if (!deployKey) return null;
  const res = await capture('git', ['-C', root, 'remote', 'get-url', '--push', 'origin']);
  const remote = (res.code === 0 ? firstLine(res.stdout) : '') || sshOrigin(config.repository);
  return { remote, repository: config.repository, keyFile, deployKey };
}

async function probeTargetPrerequisites(
  to: string, targetDirectory: string, writableDestinations: string[], requiredNode: { raw: string; min: Semver } | null, externalCliPath: string | null,
  requireCompose: boolean, requireHerdr: boolean, runtimeClis: string[], volume: string | null, port: number | null, units: string[], checkTargetTailscale: boolean, gitRemote: GitRemoteCheck | null, loginHome: LoginHomeCheck | null, remoteExec: RemoteExec,
): Promise<{ refusals: string[]; warnings: string[] }> {
  const missingTool = (tool: string): TargetCheck => ['sh', ['-c', `command -v ${tool} >/dev/null 2>&1`], r => r.code ? [`is missing ${tool}`, `install ${tool} on ${to} (e.g. apt install ${tool}) and rerun`] : null];
  const portScript = "const net=require('node:net'),s=net.createServer();s.once('error',e=>{if(e&&e.code==='EADDRINUSE'){process.stdout.write('occupied\\n');process.exit(0);}process.exit(1);});s.listen(Number(process.argv[1]),'127.0.0.1',()=>s.close(()=>process.exit(1)));";
  const checks: TargetCheck[] = [
    missingTool('rsync'),
    ['docker', ['info'], r => r.code ? [`cannot run Docker${detailOf(r)}`, `install Docker and ensure this user can run \`docker info\` on ${to}, then rerun`] : null],
    ...(requireCompose ? [['docker', ['compose', 'version'], r => r.code ? [`is missing the Docker Compose plugin${detailOf(r)}`, `install the Docker Compose plugin on ${to} (e.g. apt install docker-compose-plugin) and rerun`] : null] as TargetCheck] : []),
    ['sh', ['-c', `${existingAncestor(targetDirectory)} [ -d "$p" ] && [ -w "$p" ] && [ -x "$p" ]`], r => r.code ? [`cannot write the install directory ${targetDirectory}`, `create or grant write permission on ${targetDirectory} (or its parent) on ${to}, then rerun`] : null],
    ...writableDestinations.map((path): TargetCheck => [
      'sh',
      ['-c', `${existingAncestor(path)} [ -d "$p" ] && f="$p/.mainworks-move-probe-$$" && (: > "$f") 2>/dev/null && (/bin/rm -f "$f" 2>/dev/null || rm -f "$f")`],
      r => r.code ? [`cannot write ${path}`, `create or grant write permission on ${path} (or its parent) on ${to}, then rerun`] : null,
    ]),
    missingTool('git'),
    ...(gitRemote ? [[
      (exec: RemoteExec) => probeRemoteWithDeployKey(gitRemote.remote, gitRemote.deployKey, exec),
      [],
      r => r.code ? [
        `cannot reach Git remote ${gitRemote.remote} with the merge writer's deploy key${detailOf(r)}`,
        `check network/SSH access to ${gitRemote.remote} from ${to} and that ${gitRemote.keyFile}.pub is registered on ${gitRemote.repository}, then rerun`,
      ] : null,
      'git',
    ] as TargetCheck] : []),
    ['systemctl', ['--user', 'show-environment'], r => r.code ? [`has no reachable user systemd${detailOf(r)}`, `enable user systemd on ${to} (e.g. \`sudo loginctl enable-linger $USER\` and verify \`systemctl --user show-environment\`) and rerun`] : null],
    ['sh', ['-c', 'loginctl show-user "${USER:-$(id -un)}" -p Linger'], r => {
      const line = r.stdout.split(/\r?\n/).map(s => s.trim()).find(s => s.startsWith('Linger=')) ?? firstLine(r.stdout);
      return r.code || line !== 'Linger=yes' ? [`has user systemd linger off${r.code ? detailOf(r) : line ? ` (${line})` : ''}`, `enable linger on ${to} with \`loginctl enable-linger $USER\` (or \`sudo loginctl enable-linger $USER\`) and rerun`] : null;
    }, 'systemd'],
    ...units.map((unit): TargetCheck => ['systemctl', ['--user', 'is-active', unit], r => {
      const s = firstLine(r.stdout);
      return /^(active|activating|reloading)$/.test(s) ? [`already has ${unit} ${s}`, `stop it on ${to} with \`systemctl --user stop ${unit}\` before moving, then rerun`] : null;
    }, 'systemd']),
    ['node', ['-v'], r => {
      if (r.code) return [`is missing node${requiredNode ? ` (needs ${requiredNode.raw})` : ''}`, `install Node${requiredNode ? ` ${requiredNode.raw}` : ''} on ${to} and rerun`];
      if (!requiredNode) return null;
      const text = firstLine(r.stdout), found = parseSemver(text);
      if (!found) return [`has an unreadable node version (needs ${requiredNode.raw})`, `install Node ${requiredNode.raw} on ${to} and rerun`];
      return semverAtLeast(found, requiredNode.min) ? null : [`has node ${text} (needs ${requiredNode.raw})`, `upgrade Node to ${requiredNode.raw} on ${to} and rerun`];
    }],
    ['bwrap', ['--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/true'], r => r.code ? [`cannot run bubblewrap (bwrap)${detailOf(r)}`, `install bubblewrap (e.g. apt install bubblewrap) and allow unprivileged user namespaces on ${to}, then rerun`] : null],
    ...(externalCliPath ? [['test', ['-f', externalCliPath], r => r.code ? [`is missing CLI ${externalCliPath}`, `install or copy it to ${externalCliPath} on ${to}, or point cliPath inside the install, then rerun`] : null] as TargetCheck] : []),
    ...(requireHerdr ? [['herdr', ['--version'], r => r.code ? [`is missing herdr${detailOf(r)}`, `install herdr on ${to} (or ensure it is on PATH) and rerun`] : null] as TargetCheck] : []),
    ...runtimeClis.map((cli): TargetCheck => [cli, ['--version'], r => r.code ? [`is missing ${cli}${detailOf(r)}`, `install ${cli} on ${to} (or ensure it is on PATH) and rerun`] : null]),
    ...(volume ? [['docker', ['volume', 'inspect', volume], r => r.code === 0 ? [`already has Docker volume ${volume}`, `remove or rename it on ${to} (e.g. \`docker volume rm ${volume}\`) before moving, then rerun`] : null] as TargetCheck] : []),
    ...(port !== null ? [['node', ['-e', portScript, String(port)], r => r.code === 0 && r.stdout.trim() === 'occupied' ? [`already has a process listening on 127.0.0.1:${port}`, `stop whatever uses port ${port} on ${to} or change this install's port before moving, then rerun`] : null] as TargetCheck] : []),
    ...(checkTargetTailscale ? [['tailscale', ['status', '--json'], r => {
      let self: any = null;
      try { self = r.code === 0 ? JSON.parse(r.stdout)?.Self : null; } catch { /* missing or offline */ }
      return self && self.Online !== false
        ? null
        : [`has Tailscale missing or offline${r.code ? detailOf(r) : ''}, so people reaching this install over Tailscale will lose access after the move`, `install Tailscale on ${to} and sign in (\`tailscale up\`) before moving`];
    }, undefined, true] as TargetCheck] : []),
    ...(loginHome ? (() => {
      const healthUrl = `${loginHome.url.replace(/\/+$/, '')}/health`, quoted = shellQuote(healthUrl);
      const service = loginHome.host ? `${loginHome.host} (${loginHome.url})` : loginHome.url;
      const script = `if command -v curl >/dev/null 2>&1; then curl -fsS --max-time 5 ${quoted} >/dev/null; elif command -v node >/dev/null 2>&1; then node -e 'fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok){process.stderr.write("HTTP "+r.status+"\\n");process.exit(1)}}).catch(e=>{process.stderr.write(((e&&e.message)||String(e))+"\\n");process.exit(1)})' ${quoted}; else echo "neither curl nor node is available on target" >&2; exit 127; fi`;
      return [['sh', ['-c', script], r => r.code
        ? [`cannot reach login-home service ${service}${detailOf(r)}, so sessions on ${to} will fail to borrow account logins`, `ensure ${to} can reach ${healthUrl} (e.g. start \`mainworks host login-home serve\`${loginHome.host ? ` on ${loginHome.host}` : ''} and check Tailscale/firewall access) before moving`]
        : null, undefined, true] as TargetCheck];
    })() : []),
  ];
  let systemdOk = true, gitOk = true;
  const refusals: string[] = [], warnings: string[] = [];
  for (const [program, args, check, requires, warn] of checks) {
    if ((requires === 'systemd' && !systemdOk) || (requires === 'git' && !gitOk)) continue;
    const result = typeof program === 'function' ? await program(remoteExec) : await remoteExec(program, args);
    if (program === 'systemctl' && args[1] === 'show-environment') systemdOk = result.code === 0;
    if (program === 'sh' && args[1] === 'command -v git >/dev/null 2>&1') gitOk = result.code === 0;
    const failure = check(result);
    if (failure) (warn ? warnings : refusals).push(`${to} ${failure[0]}; ${failure[1]}`);
  }
  return { refusals, warnings };
}

/** GY-4427: each build machine in hosts.json the target cannot reach over SSH with the loop's keys (its own default identities and the helper key); a warning line each, never a refusal. */
async function unreachableBuildMachines(to: string, sourceMachineDir: string, targetMachineDir: string, remoteExec: RemoteExec): Promise<string[]> {
  const hosts = parseHostRecords(await readFile(join(sourceMachineDir, 'hosts.json'), 'utf8').catch(() => '[]'));
  const keys = [...['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_ed25519_sk', 'id_ecdsa_sk'].map(name => `"$HOME/.ssh/${name}"`), shellQuote(join(targetMachineDir, 'helper-signing-key'))];
  const warnings: string[] = [];
  for (const host of hosts) {
    const ssh = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '"$@"', '-o', `UserKnownHostsFile=${join(targetMachineDir, 'known_hosts')}`, '-o', 'StrictHostKeyChecking=accept-new', ...sshTarget(host.target), 'true'];
    const script = `set --; for f in ${keys.join(' ')}; do [ -f "$f" ] && set -- "$@" -i "$f"; done; ssh ${ssh.map(word => word === '"$@"' ? word : shellQuote(word)).join(' ')}`;
    const result = await remoteExec('sh', ['-c', script], { timeout: 20_000 });
    if (result.code !== 255 && result.code !== 127) continue;
    const detail = (result.stderr || result.stdout).trim().split(/\r?\n/).filter(Boolean).at(-1);
    warnings.push(`${to} cannot reach build machine ${host.target} over SSH${detail ? ` (${detail})` : ''}, so its trials would run on ${to} alone; run \`${hostAddCommand(host.target, host.login)}\` on ${to}`);
  }
  return warnings;
}

async function waitForTargetHealth(remoteExec: RemoteExec, healthUrl: string, expectedCommit: string | null, timeoutMs: number, intervalMs: number) {
  const quoted = shellQuote(healthUrl), deadline = Date.now() + timeoutMs;
  const script = `if command -v curl >/dev/null 2>&1; then curl -sS --max-time 5 -w '\\n%{http_code}' ${quoted}; elif command -v node >/dev/null 2>&1; then node -e 'fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(async r=>{process.stdout.write(await r.text()+"\\n"+r.status)}).catch(e=>{process.stderr.write((e&&e.message)||String(e));process.exit(1)})' ${quoted}; else echo "neither curl nor node is available on target to probe health" >&2; exit 127; fi`;
  const parseHealth = (result: CommandResult): string | null => {
    if (result.code !== 0) return commandOutput(result);
    const trimmed = result.stdout.trimEnd(), splitAt = trimmed.lastIndexOf('\n');
    const rawBody = splitAt >= 0 ? trimmed.slice(0, splitAt) : '', status = Number(splitAt >= 0 ? trimmed.slice(splitAt + 1).trim() : trimmed);
    if (status !== 200) return `HTTP ${Number.isFinite(status) ? status : 'unknown'}${rawBody ? `: ${firstLine(rawBody)}` : ''}`;
    let body: Record<string, unknown> | null = null;
    try { const p = JSON.parse(rawBody); if (p && typeof p === 'object') body = p as Record<string, unknown>; } catch { /* invalid */ }
    if (!body) return `invalid JSON from /healthz: ${firstLine(rawBody)}`;
    if (body.ok !== true || body.healthy === false) return `target /healthz reported unhealthy${Array.isArray(body.causes) && body.causes.length ? `: ${body.causes.join('; ')}` : ''}`;
    if (!expectedCommit) return null;
    const got = healthCommit(body);
    return got === expectedCommit ? null : got ? `target /healthz reported commit ${got.slice(0, 12)}, expected ${expectedCommit.slice(0, 12)}` : `target /healthz did not report commit ${expectedCommit.slice(0, 12)}`;
  };
  while (true) {
    const problem = parseHealth(await remoteExec('sh', ['-c', script], { timeout: 10_000 }));
    if (!problem) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`step "wait for target health" failed: ${problem || 'no answer within bound'}`);
    await new Promise(wait => setTimeout(wait, Math.min(intervalMs, remaining)));
  }
}

async function verifyTargetUnitsActive(remoteExec: RemoteExec, units: string[], settleMs: number) {
  if (settleMs > 0) await new Promise(wait => setTimeout(wait, settleMs));
  const inactive: string[] = [];
  for (const unit of units) {
    const status = await remoteExec('systemctl', ['--user', 'is-active', unit], { timeout: 15_000 });
    const state = firstLine(status.stdout) || firstLine(status.stderr) || `exited with ${status.code}`;
    if (status.code === 0 && state === 'active') continue;
    const journal = await remoteExec('journalctl', ['--user', '-u', unit, '-n', '1', '--no-pager'], { timeout: 15_000 });
    const lastLine = journal.code === 0 ? journal.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? '' : '';
    inactive.push(`${unit} is ${state}${lastLine ? ` (last journal line: ${lastLine})` : ''}`);
  }
  if (inactive.length) throw new Error(`step "verify target units" failed: ${inactive.join('; ')}`);
}

async function readSourceTailnetServe(): Promise<ServeStatus | null> {
  const statusResult = await capture('tailscale', ['serve', 'status', '--json'], { timeout: 15_000 });
  try {
    const status = statusResult.code === 0 ? JSON.parse(statusResult.stdout) as ServeStatus : null;
    return status && typeof status === 'object' ? status : null;
  } catch { return null; }
}

async function sourceServedOnTailscale(port: number | null): Promise<boolean> {
  if (port === null) return false;
  const status = await readSourceTailnetServe(), targetPort = String(port);
  return Object.entries(status?.Web ?? {}).some(([address, web]) =>
    Object.values(web?.Handlers ?? {}).some(handler => servesInstall(address, handler?.Proxy, targetPort)),
  );
}

/** GY-4382: after a successful --start move, turn off the source host's tailscale serve (and funnel) mapping for this install's port alone. */
async function clearSourceTailnetServe(port: number | null, from: string): Promise<{ disabled: string[]; note: string | null }> {
  if (port === null) return { disabled: [], note: null };
  const status = await readSourceTailnetServe();
  if (!status) return { disabled: [], note: null };
  const targetPort = String(port), disabled: string[] = [], failed: string[] = [];
  for (const [address, web] of Object.entries(status.Web ?? {})) {
    const handlers = Object.values(web?.Handlers ?? {}), servedPort = address.slice(address.lastIndexOf(':') + 1);
    if (!handlers.length || !handlers.every(h => servesInstall(address, h?.Proxy, targetPort)) || !/^\d+$/.test(servedPort)) continue;
    const https = !!status.TCP?.[servedPort]?.HTTPS, funnel = https && !!status.AllowFunnel?.[address], flag = https ? `--https=${servedPort}` : `--http=${servedPort}`;
    const off = await capture('tailscale', [funnel ? 'funnel' : 'serve', flag, 'off'], { timeout: 15_000 });
    if (off.code !== 0) { failed.push(`port ${servedPort}${detailOf(off)}`); continue; }
    if (funnel) await capture('tailscale', ['serve', flag, 'off'], { timeout: 15_000 });
    disabled.push(`tailscale ${funnel ? 'funnel/serve' : 'serve'} :${servedPort}`);
  }
  return { disabled, note: failed.length ? `Could not turn off tailscale serve on ${from} for ${failed.join(', ')}.` : null };
}

/** GY-4317: serve the moved install on the target's tailnet with the same tailnet-only `tailscale serve` its setup runs (never a funnel); one line either way. */
async function serveOnTargetTailnet(remoteExec: RemoteExec, to: string, url: string, socket: string): Promise<string> {
  const status = await remoteExec('tailscale', ['status', '--json'], { timeout: 15_000 });
  let self: any = null;
  try { self = status.code === 0 ? JSON.parse(status.stdout)?.Self : null; } catch { /* no tailnet */ }
  if (!self || self.Online === false) return `Tailscale is not running on ${to}, so the install opens only on ${to} itself; install Tailscale there, sign in, and run mainworks up there to share it.`;
  const share = tailnetShare(url, { dnsName: self.DNSName ?? null, ip: self.TailscaleIPs?.[0] ?? null }, (await remoteExec('test', ['-S', socket])).code === 0 ? socket : null);
  if (!share) return `It answers at ${url}.`;
  const served = await remoteExec(share.command[0]!, share.command.slice(1), { timeout: 30_000 });
  return served.code === 0 ? `Open it on your tailnet at ${share.url}.` : `${share.command.join(' ')} did not finish on ${to}${detailOf(served)}; run it there once Tailscale allows serve, then open ${share.url}.`;
}

/** The move of the install whose checkout is ROOT to host TO; `into` writes the target's files under that directory instead of `TO:` over SSH. */
export async function moveInstall(root: string, options: { to: string; into?: string; plan?: boolean; start?: boolean }, dependencies: MoveDependencies = {}) {
  root = resolve(root);
  const masterFile = join(stateDirectory(root), 'master.json'), connectionFile = join(stateDirectory(root), 'connection.json');
  const stored = JSON.parse(await readFile(masterFile, 'utf8')), config = masterConfigSchema.parse(stored);
  const from = config.hostId, to = options.to.trim();
  if (!to) throw new Error('Use install move --to HOST [--into DIR] [--plan] [--start]');
  if (options.start && options.into) throw new Error('--start starts the install on the target host over SSH and cannot be used with --into');
  if (to === from) throw new Error(`This install is already on ${to}`);

  const installId = installIdFor(config.repository), directory = installDirectory(installId, dependencies.configHome), exec = dependencies.run ?? run;
  const remoteExec: RemoteExec = (program, args, runOptions = {}) =>
    dependencies.transport
      ? dependencies.transport.exec(program, args, { ...runOptions, allowFailure: true })
      : capture('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', to, [program, ...args].map(shellQuote).join(' ')], { timeout: 15_000, ...runOptions });

  let sshOk = true;
  const target = createTarget(to, options.into, exec, remoteExec, () => sshOk), targetRefusals: string[] = [], targetWarnings: string[] = [];
  if (!options.into) {
    const sshProbe = await remoteExec('true', []);
    if (sshProbe.code !== 0) { sshOk = false; targetRefusals.push(`SSH to ${to} failed${detailOf(sshProbe)}; verify SSH access with \`ssh ${to} true\` and rerun`); }
  }

  // GY-4135: write under whichever config home (~/.config/mainworks or ~/.config/graphyard) the target uses.
  const pair = standardConfigPair(dirname(directory));
  let targetConfigHome = dirname(directory);
  if (pair) {
    if (await target.hasDir(pair.mainworks)) targetConfigHome = pair.mainworks;
    else if (!options.into ? sshOk : await target.hasDir(pair.legacy)) targetConfigHome = pair.legacy;
  }
  const postgres = join(directory, 'postgres'), local = existsSync(postgres);
  const targetDirectory = join(targetConfigHome, installId), composeFile = join(directory, 'compose', 'compose.yaml');
  const existingRecord = await readInstallRecord(directory).catch(() => null);
  const urlPort = (() => { try { return Number(new URL(config.url).port) || null; } catch { return null; } })();
  const serverPort = (local ? null : composeServerPort(composeFile)) ?? existingRecord?.deployment?.port ?? urlPort;
  const volume = `graphyard-${installId}_graphyard-data`, volumeArchive = join(directory, 'graphyard-data.tar'), targetArchive = join(targetDirectory, basename(volumeArchive));
  let units: { master: string; deploy: string } | null = null;
  try { const r = readInstallUnits(root, dependencies.unitDirectory); units = { master: r.master, deploy: deployUnitOf(r) }; } catch { /* no units recorded */ }
  const unitDirectory = dependencies.unitDirectory ?? userUnitDirectory();
  const unitNames = [...(units ? [units.master, units.deploy] : []), ...(local ? [localUnit(installId, dirname(directory))] : [])];
  const api = dependencies.api ?? masterApi(config.url, await readCredentialFile(config.credentialFile));
  const registry = await api.read('agent-registry/document') as AgentRegistry;
  const otherDirectory = pair ? join(targetConfigHome === pair.mainworks ? pair.legacy : pair.mainworks, installId) : null;
  const sourceMachineDir = ownerMachineDirectory(dependencies.configHome), hasMachineDir = existsSync(sourceMachineDir);
  const legacyMachine = pair ? join(pair.legacy, 'machine') : null;
  let targetMachineDir = sourceMachineDir;
  if (hasMachineDir && pair && (sourceMachineDir === legacyMachine || sourceMachineDir === join(pair.mainworks, 'machine'))) {
    const useLegacy = targetConfigHome === pair.mainworks && await target.hasAnyFile([join(legacyMachine!, 'hosts.json'), join(legacyMachine!, 'helper-signing-key')]);
    targetMachineDir = useLegacy ? legacyMachine! : join(targetConfigHome, 'machine');
  }
  const mapPath = (path: string) => path === directory ? targetDirectory : path.startsWith(`${directory}/`) ? join(targetDirectory, relative(directory, path)) : path;
  const credentialDirectory = dirname(config.credentialFile);
  const carried = [root, directory, ...(credentialDirectory === directory || credentialDirectory.startsWith(`${directory}/`) ? [] : [credentialDirectory])];
  const worktrees = worktreeRepositories(root, carried), directories = [...carried, ...worktrees];
  const resolvedCliPath = resolve(root, config.cliPath);
  const externalCliPath = directories.some(base => resolvedCliPath === base || resolvedCliPath.startsWith(`${base}/`)) ? null : resolvedCliPath;
  const unitFiles = unitNames.map(name => join(unitDirectory, name)).filter(existsSync);
  const files = [...directories, ...(hasMachineDir && !directories.includes(sourceMachineDir) ? [sourceMachineDir] : []), ...unitFiles];
  const credentials = [...credentialFiles(stored)].sort();
  const writableDestinations = [...new Set([
    ...directories.map(mapPath),
    ...(unitFiles.length ? [unitDirectory] : []),
    ...(hasMachineDir ? [targetMachineDir] : []),
    ...credentials.map(file => dirname(mapPath(file))),
  ])].filter(path => path !== targetDirectory);

  if (!options.into && sshOk) {
    const requireHerdr = Boolean(config.herdrWorkspace || config.herdrInstance || existingRecord?.herdrInstance);
    const loginHomeUrl = config.loginHome?.url ?? (registry.loginHome?.host !== to ? registry.loginHome?.target : null) ?? null;
    const loginHome: LoginHomeCheck | null = loginHomeUrl ? { url: loginHomeUrl, host: registry.loginHome?.host ?? null } : null;
    const probed = await probeTargetPrerequisites(
      to, targetDirectory, writableDestinations, declaredNodeRequirement(config.cliPath), externalCliPath, !local, requireHerdr,
      accountRuntimeClis(registry, from), local ? null : volume, serverPort, unitNames,
      await sourceServedOnTailscale(serverPort), await gitRemoteCheck(root, directory, config), loginHome, remoteExec,
    );
    targetRefusals.push(...probed.refusals);
    targetWarnings.push(...probed.warnings);
  }
  const warnings = [
    ...targetWarnings,
    ...(!options.into && sshOk && hasMachineDir ? await unreachableBuildMachines(to, sourceMachineDir, targetMachineDir, remoteExec) : []),
  ];
  const summary = (next: string) => [next, ...warnings].join('\n');

  const serverImage = local ? null : (composeServerImage(composeFile) ?? existingRecord?.deployment?.image ?? `mainworks-local:${installId}`);
  const serverImageSource = [join(directory, 'deploy', 'build', '.graphyard', 'cli-published'), join(directory, 'deploy', 'build'), root, dirname(dirname(config.cliPath))].find(c => existsSync(join(c, 'Dockerfile')));
  const mappedServerImageSource = serverImageSource ? mapPath(serverImageSource) : root;
  const database = local ? { kind: 'directory' as const, path: postgres } : { kind: 'volume' as const, volume, archive: volumeArchive };
  const published = publishedSourceImages(root)?.trial ?? null, trialImage = trialImagePlan({ sourceRoot: root }, published);

  const sourceKey = join(sourceMachineDir, 'helper-signing-key'), targetKey = join(targetMachineDir, 'helper-signing-key');
  const sourceKeyText = hasMachineDir && existsSync(sourceKey) ? await readFile(sourceKey, 'utf8').catch(() => null) : null;
  const targetKeyText = sourceKeyText !== null ? await target.readText(targetKey) : null;
  const targetKeyExists = sourceKeyText !== null && (targetKeyText !== null || target.exists(targetKey));
  const signingKeyConflict = targetKeyExists && (targetKeyText === null || targetKeyText.trim() !== sourceKeyText!.trim());

  const { work } = await api.read('work-snapshot') as { work: { key: string; lease?: { owner: string } | null }[] };
  const state = await readDaemonState(root, config).catch(() => null);
  const workRefusals = [
    ...work.filter(item => item.lease).map(item => `${item.key} is leased to ${item.lease!.owner}`),
    ...(state?.mergeWriter.inFlight ? [`${state.mergeWriter.inFlight.key} is in a merge trial`] : []),
    ...(state?.mergeWriter.queue ?? []).map(entry => `${entry.key} is queued to merge`),
  ];
  const stateName = basename(stateDirectory(root)), rootSkipped = [join(stateName, 'worktrees'), join(stateName, 'masked')], databaseFiles = [basename(postgres), basename(volumeArchive)];
  const { unreadable, skipped: specials, bytes: fileBytes } = scanFiles(
    [...directories, ...(hasMachineDir ? [sourceMachineDir] : []), ...unitFiles, ...credentials],
    [...rootSkipped.map(entry => join(root, entry)), ...(!local ? [volumeArchive] : [])],
  );
  const copyBytes = fileBytes + (local ? 0 : await dockerVolumeBytes(volume)), requiredBytes = Math.ceil(copyBytes * 1.2);
  const availableBytes = options.into ? await probeTargetFreeBytes(join(resolve(options.into), targetDirectory), capture) : sshOk ? await probeTargetFreeBytes(targetDirectory, remoteExec) : null;
  if (availableBytes !== null && availableBytes < requiredBytes) {
    targetRefusals.push(`${to} has ${formatBytes(availableBytes)} free at ${targetDirectory}, below the ${formatBytes(requiredBytes)} needed (${formatBytes(copyBytes)} to copy plus 20%); free space on ${to} and rerun`);
  }

  const refusals = [...targetRefusals, ...workRefusals, ...(signingKeyConflict ? [`${targetKey} on ${to} differs from ${sourceKey}; refusing to overwrite the target's helper signing key`] : [])];
  const accounts = registry.accounts.filter(account => account.credential.host === from).map(account => account.name);
  const loopUnitNames = (units ? [units.master, units.deploy] : []).filter(name => existsSync(join(unitDirectory, name)));
  const loopStop = loopUnitNames.map(name => ['systemctl', '--user', 'stop', name]), localPlaneUnit = local ? localUnit(installId, dirname(directory)) : null;
  const planeStop = localPlaneUnit ? [['systemctl', '--user', 'stop', localPlaneUnit]] : [['docker', 'compose', '--project-directory', join(directory, 'compose'), 'stop']];
  const stop = [...loopStop, ...planeStop], sourceSystemdUnits = [...loopUnitNames, ...(localPlaneUnit ? [localPlaneUnit] : [])];
  const skipped = specials.length ? `Left behind ${specials.length} socket, FIFO or device file${specials.length === 1 ? '' : 's'}, which nothing can copy: ${specials.join(', ')}` : null;
  const start = [
    ...(options.into ? [trialImageStartCommand(root)] : []),
    ...(local ? [] : [
      `docker volume create ${volume}`,
      `docker run --rm -v ${volume}:/data -v ${shellQuote(targetDirectory)}:/in postgres:17-alpine tar -C /data -xf /in/graphyard-data.tar`,
      `docker image inspect ${shellQuote(serverImage!)} >/dev/null 2>&1 || docker build --tag ${shellQuote(serverImage!)} ${shellQuote(mappedServerImageSource)}`,
      `docker compose --project-directory ${shellQuote(join(targetDirectory, 'compose'))} up -d`,
    ]),
    ...(unitNames.length ? ['systemctl --user daemon-reload', `systemctl --user enable --now ${unitNames.join(' ')}`] : []),
    `cd ${root} && mainworks master status`,
  ];
  const plan = { from, to, target: options.into ? resolve(options.into) : `${to} over SSH`, database, files, worktrees, credentials, accounts, refusals, warnings, unreadable, skipped,
    trialImage: { title: trialImage.title, command: trialImage.command }, stop: stop.map(command => command.join(' ')), start };
  const onlyWorkRefusals = workRefusals.length > 0 && !signingKeyConflict && !targetRefusals.length;
  if (options.plan) {
    const next = !refusals.length ? (options.start ? `Rerun without --plan to move and start the install on ${to}` : 'Rerun without --plan to move the install')
      : onlyWorkRefusals ? 'Wait until nothing is leased, trialled or queued, then rerun without --plan' : `Resolve the refusals above on ${to}, then rerun without --plan`;
    return { ...plan, applied: false, started: false, next: summary(next) };
  }
  if (refusals.length) {
    if (onlyWorkRefusals) throw new Error(`The install cannot move while work is in flight: ${refusals.join('; ')}`);
    throw new Error(refusals.length === 1 ? `The install cannot move: ${refusals[0]}` : `The install cannot move:\n${refusals.join('\n')}`);
  }
  if (unreadable.length) throw new Error(`Nothing was moved: the move cannot read ${unreadable.join(', ')}; make each readable or remove it, then rerun`);

  await persistLoopStateScope(masterFile, stored);
  const each = async (commands: string[][]) => { for (const [p, ...a] of commands) await exec(p!, a).catch(() => {}); };
  const eachStrict = async (commands: string[][]) => { for (const [p, ...a] of commands) await exec(p!, a); };
  const stopping = dependencies.stop ?? each, starting = dependencies.start ?? eachStrict, disabling = dependencies.disable ?? each;
  const baseUrl = config.url.replace(/\/+$/, '');

  let expectedCommit: string | null = null;
  if (options.start) {
    try { const r = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(10_000) }); if (r.ok) expectedCommit = healthCommit(await r.json()); } catch { /* fall back */ }
    expectedCommit ??= recordedCommit(root) ?? cliCommit(root);
  }

  const teardown: (() => Promise<string>)[] = [], repointed: string[] = [];
  const removeArchive = async (side: 'source' | 'target') => {
    const label = side === 'source' ? `${volumeArchive} on ${from}` : `${targetArchive} on ${to}`;
    try { await (side === 'source' ? rm(volumeArchive, { force: true }) : target.remove(targetArchive)); return { ok: true as const, label }; }
    catch (err) { return { ok: false as const, label: `${label} (${(err as Error).message})` }; }
  };
  const undoArchive = async (side: 'source' | 'target') => { const r = await removeArchive(side); return `${r.ok ? 'removed' : 'could not remove'} ${r.label}`; };
  const stopNow = async (commands: string[][], what: string) => {
    if (!commands.length) return;
    teardown.push(async () => { await starting(commands.map(([p, ...a]) => [p!, ...a.map(w => w === 'stop' ? 'start' : w)])); return `started ${what} again`; });
    await stopping(commands);
  };
  const runTargetStep = async (step: string, program: string, args: string[], runOptions: RunOptions = {}) => {
    const result = await remoteExec(program, args, runOptions);
    if (result.code !== 0) throw new Error(`step "${step}" failed: ${commandOutput(result)}`);
  };
  const stopRemote = async (program: string, args: string[], what: string) => {
    const res = await remoteExec(program, args, { timeout: 60_000 });
    if (res.code !== 0) throw commandFailure(program, res);
    return what;
  };
  const mergeMachineFile = async (name: string, merge: (existing: string, incoming: string) => string) => {
    const sourceFile = join(sourceMachineDir, name);
    if (!existsSync(sourceFile)) return;
    const mode = (await lstat(sourceFile)).mode & 0o777, sourceText = await readFile(sourceFile, 'utf8');
    const targetFile = join(targetMachineDir, name), existing = await target.readText(targetFile);
    await target.writeText(targetFile, existing !== null ? merge(existing, sourceText) : sourceText, mode);
  };

  try {
    await stopNow(loopStop, loopStop.map(command => command.at(-1)).join(', '));
    for (const path of directories) {
      const exclude = [...(path === root ? rootSkipped : path === directory ? databaseFiles : []), ...(hasMachineDir && sourceMachineDir.startsWith(`${path}/`) ? [relative(path, sourceMachineDir)] : [])];
      await target.copy(path, { dest: mapPath(path), contents: true, exclude });
    }
    for (const file of unitFiles) {
      if (targetDirectory !== directory) await target.writeText(file, (await readFile(file, 'utf8')).replaceAll(directory, targetDirectory), 0o644);
      else await target.copy(file);
    }
    for (const file of credentials) await target.copy(file, { dest: mapPath(file), mode: 0o600 });
    if (hasMachineDir) {
      await target.copy(sourceMachineDir, { dest: targetMachineDir, contents: true, exclude: ['hosts.json', 'known_hosts', 'helper-signing-key'] });
      if (sourceKeyText !== null && !targetKeyExists) await target.copy(sourceKey, { dest: targetKey, mode: 0o600 });
      await mergeMachineFile('hosts.json', (a, b) => `${JSON.stringify(deduplicateHostRecords([...parseHostRecords(a), ...parseHostRecords(b)]), null, 2)}\n`);
      await mergeMachineFile('known_hosts', (a, b) => { const lines = [...new Set([...a.split(/\r?\n/), ...b.split(/\r?\n/)].filter(Boolean))]; return lines.length ? `${lines.join('\n')}\n` : ''; });
    }
    if (otherDirectory) await target.symlink(otherDirectory, join('..', basename(targetConfigHome), installId));
    if (!existingRecord) {
      const now = new Date().toISOString();
      const record = installRecordSchema.parse({ version: 1, installId, repository: config.repository, provider: local ? 'local' : 'compose', baseBranch: config.baseBranch, url: config.url, deployment: { local, port: urlPort, image: serverImage }, createdAt: now, updatedAt: now });
      await target.writeText(join(targetDirectory, 'install.json'), `${JSON.stringify(record, null, 2)}\n`, 0o600);
    }
    for (const file of [masterFile, connectionFile].filter(existsSync)) await target.writeText(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), hostId: to }, null, 2), 0o600);
    if (!options.into) await provisionTrialImage({ transport: dependencies.transport ?? targetTransport(to, exec), sourceRoot: root }, published);
    for (const name of accounts) {
      await registryCommand(config, ['account', 'set', name, '--host', to, '--reason', `Install moved from ${from} to ${to}`], api);
      if (repointed.push(name) === 1) teardown.push(async () => {
        for (let attempt = 1; ; attempt++) {
          try { for (const n of repointed) await registryCommand(config, ['account', 'set', n, '--host', from, '--reason', `Install move to ${to} failed`], api); break; }
          catch (retry) { if (attempt >= 30) throw retry; await new Promise(wait => setTimeout(wait, 1000)); }
        }
        return `${repointed.join(', ')} point at ${from} again`;
      });
    }
    await stopNow(planeStop, 'the control plane');
    if (local) await target.copy(postgres, { dest: join(targetDirectory, 'postgres'), contents: true });
    else {
      teardown.unshift(() => undoArchive('source'));
      await exec('docker', ['run', '--rm', '-v', `${volume}:/data`, '-v', `${directory}:/out`, 'postgres:17-alpine', 'tar', '-C', '/data', '-cf', '/out/graphyard-data.tar', '.']);
      teardown.push(() => undoArchive('target'));
      await target.copy(volumeArchive, { dest: targetArchive });
    }
    if (options.into) await writeFile(join(resolve(options.into), 'start.sh'), `#!/bin/sh\nset -e\n${start.join('\n')}\n`, { mode: 0o700 });
    if (options.start) {
      if (!local) {
        await runTargetStep('create database volume on target', 'docker', ['volume', 'create', volume], { timeout: 60_000 });
        teardown.push(() => stopRemote('docker', ['volume', 'rm', volume], `removed Docker volume ${volume} on ${to}`));
        await runTargetStep('restore database volume on target', 'docker', ['run', '--rm', '-v', `${volume}:/data`, '-v', `${targetDirectory}:/in`, 'postgres:17-alpine', 'tar', '-C', '/data', '-xf', '/in/graphyard-data.tar'], { timeout: 300_000 });
        await runTargetStep('prepare server image on target', 'sh', ['-c', `docker image inspect ${shellQuote(serverImage!)} >/dev/null 2>&1 || docker build --tag ${shellQuote(serverImage!)} ${shellQuote(mappedServerImageSource)}`], { timeout: 300_000 });
        const targetCompose = ['compose', '--project-directory', join(targetDirectory, 'compose')];
        teardown.push(() => stopRemote('docker', [...targetCompose, 'down'], `removed the control plane containers on ${to}`), () => stopRemote('docker', [...targetCompose, 'stop'], `stopped the control plane on ${to}`));
        await runTargetStep('start control plane on target', 'docker', [...targetCompose, 'up', '-d'], { timeout: 120_000 });
      }
      if (unitNames.length) {
        await runTargetStep('reload user systemd on target', 'systemctl', ['--user', 'daemon-reload'], { timeout: 60_000 });
        teardown.push(() => stopRemote('systemctl', ['--user', 'stop', ...unitNames], `stopped ${unitNames.join(', ')} on ${to}`));
        await runTargetStep('start units on target', 'systemctl', ['--user', 'start', ...unitNames], { timeout: 60_000 });
      }
      await waitForTargetHealth(remoteExec, `${baseUrl}/healthz`, expectedCommit, dependencies.healthTimeoutMs ?? 60_000, dependencies.healthIntervalMs ?? 1_000);
      if (unitNames.length) {
        await verifyTargetUnitsActive(remoteExec, unitNames, dependencies.unitSettleMs ?? 2_000);
        await runTargetStep('enable units on target', 'systemctl', ['--user', 'enable', ...unitNames], { timeout: 60_000 });
      }
    }
  } catch (error) {
    const undone: string[] = [];
    try { for (const undo of teardown.reverse()) undone.push(await undo()); }
    catch (undo) { throw new Error(`The move to ${to} failed (${(error as Error).message}) and could not be fully undone (${(undo as Error).message})${undone.length ? `; it ${undone.join('; ')}` : ''}`); }
    throw new Error(`The move to ${to} failed: ${(error as Error).message}. Undone: ${undone.length ? undone.join('; ') : 'nothing had changed'}; the install still runs on ${from}`);
  }
  if (options.start) {
    const disabled: string[] = [], removed: string[] = [], removeFailed: string[] = [];
    if (sourceSystemdUnits.length) { await disabling(sourceSystemdUnits.map(name => ['systemctl', '--user', 'disable', name])); disabled.push(...sourceSystemdUnits); }
    if (!local && existsSync(composeFile)) {
      const current = await readFile(composeFile, 'utf8'), updated = current.replace(/^([ \t]*restart:[ \t]*).+$/gm, '$1no');
      if (updated !== current) await writeFile(composeFile, updated, 'utf8');
      disabled.push(`graphyard-${installId} (compose)`);
    }
    const sourceServe = await clearSourceTailnetServe(serverPort, from);
    disabled.push(...sourceServe.disabled);
    if (!local) for (const side of ['source', 'target'] as const) { const r = await removeArchive(side); (r.ok ? removed : removeFailed).push(r.label); }
    const tailnet = await serveOnTargetTailnet(remoteExec, to, config.url, join(targetDirectory, 'compose', 'serve', 'serve.sock'));
    const next = `The install is running on ${to}${disabled.length ? `; disabled on ${from}: ${disabled.join(', ')}` : ''}${removed.length ? `; removed ${removed.join(' and ')}` : ''}${removeFailed.length ? `; could not remove ${removeFailed.join(' and ')}` : ''}. ${tailnet}${sourceServe.note ? ` ${sourceServe.note}` : ''}`;
    return { ...plan, applied: true, started: true, disabled, removed, ...(expectedCommit ? { commit: expectedCommit } : {}), next: summary(next) };
  }
  return { ...plan, applied: true, started: false, next: summary(`On ${to}, run: ${start.join(' && ')}`) };
}
