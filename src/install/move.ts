// `mainworks install move --to HOST` (GY-3318): moves an install to another host over SSH (rsync)
// or into a stand-in directory (--into, in process), checking prerequisites and readability first,
// carrying install/credential/machine/worktree files, provisioning the trial image, re-pointing
// accounts, copying the database, optionally starting and verifying the target, and rolling back on failure.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCredentialFile } from '../private-file.js';
import { registryCommand } from '../cli/master-registry.js';
import { readDaemonState } from '../daemon/state.js';
import { dockerBytes } from '../daemon/leftovers.js';
import { masterConfigSchema } from '../master/profiles.js';
import type { AgentRegistry } from '../model/registry.js';
import { publishedSourceImages } from './adapters.js';
import { installDirectory, installRecordSchema, readInstallRecord } from './secrets.js';
import { installIdFor } from './types.js';
import { deployUnitOf, readInstallUnits, userUnitDirectory } from './units.js';
import { localUnit } from './local.js';
import { provisionTrialImage, trialImagePlan, trialImageStartCommand } from './trial-image.js';
import { commandFailure, shellQuote, type CommandResult, type RunOptions, type Transport } from './transport.js';
import { persistLoopStateScope } from '../loop-state.js';
import { deduplicateHostRecords, ownerMachineDirectory, parseHostRecords } from '../hosts.js';
import { standardConfigPair, stateDirectory } from './layout.js';
import { recordedCommit } from '../release.js';
import { cliCommit } from '../protocol-version.js';
import { tailnetShare } from '../up.js';
import { servesInstall, type ServeStatus } from '../team-access.js';

export interface MoveApi { read(path: string): Promise<any>; write(path: string, data: unknown): Promise<any> }
export interface MoveDependencies {
  configHome?: string;
  unitDirectory?: string;
  api?: MoveApi;
  stop?: (commands: string[][]) => Promise<void>;
  start?: (commands: string[][]) => Promise<void>;
  disable?: (commands: string[][]) => Promise<void>;
  run?: (program: string, args: string[]) => Promise<void>;
  transport?: Transport;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  unitSettleMs?: number;
}

type Exec = (program: string, args: string[]) => Promise<void>;
type RemoteExec = (program: string, args: string[], options?: RunOptions) => Promise<CommandResult>;
type CopyOptions = { dest?: string; exclude?: string[]; mode?: number; contents?: boolean };

const firstLine = (text: string) => text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
const detailOf = (result: CommandResult) => { const d = firstLine(result.stderr || result.stdout); return d ? ` (${d})` : ''; };
const commandOutput = (result: CommandResult) => [result.stderr, result.stdout].map(s => s.trim()).filter(Boolean).join('\n') || `exited with ${result.code}`;
const special = (entry: Stats) => !entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink();

const run: Exec = (program, args) => new Promise((accept, reject) => {
  const child = spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  child.on('error', reject);
  child.on('close', code => code === 0 ? accept() : reject(new Error(`${program} ${args.join(' ')} exited with ${code}: ${error.trim().split('\n').slice(-3).join(' ')}`)));
});

const capture = (program: string, args: string[], options: RunOptions = {}): Promise<CommandResult> => new Promise(accept => {
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: options.timeout });
  let stdout = '', stderr = '';
  child.stdout?.on('data', chunk => { stdout += chunk; });
  child.stderr?.on('data', chunk => { stderr += chunk; });
  child.on('error', error => accept({ stdout, stderr: `${stderr}${stderr ? '\n' : ''}${error.message}`, code: 1 }));
  child.on('close', code => accept({ stdout, stderr, code: code ?? 1 }));
});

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

const gitdirPointer = (tree: string): string | null => {
  try {
    const match = /^gitdir: (.+)$/m.exec(readFileSync(join(tree, '.git'), 'utf8'));
    return match ? resolve(match[1].trim()) : null;
  } catch { return null; }
};
const commonGitdir = (registration: string): string => {
  try { return resolve(registration, readFileSync(join(registration, 'commondir'), 'utf8').trim()); } catch { return dirname(dirname(registration)); }
};
function worktreeRepositories(root: string, carried: string[]): string[] {
  const releases = join(stateDirectory(root), 'cli-releases');
  const trees = [root, ...(existsSync(releases) ? readdirSync(releases, { withFileTypes: true }) : []).filter(entry => entry.isDirectory()).map(entry => join(releases, entry.name))];
  return [...new Set(trees.map(gitdirPointer).filter((entry): entry is string => !!entry && existsSync(entry)).map(commonGitdir))]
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
      else {
        accessSync(path, constants.R_OK);
        if (entry.isFile()) bytes += entry.size;
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.push(path); }
  };
  for (const path of paths) visit(path);
  return { unreadable: [...new Set(unreadable)], skipped: [...new Set(skipped)], bytes };
}

const targetSpaceMargin = 1.2;

function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function parseDfAvailableBytes(output: string): number | null {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const cols = lines.at(-1)!.split(/\s+/);
  const capIndex = cols.findIndex((col, idx) => idx >= 4 && /^(?:\d+%|-)$/.test(col));
  const kb = Number(capIndex >= 4 ? cols[capIndex - 1] : cols[3]);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

async function probeTargetFreeBytes(directory: string, execCommand: RemoteExec): Promise<number | null> {
  const script = `p=${shellQuote(directory)}; while [ ! -e "$p" ] && [ ! -L "$p" ]; do parent=$(dirname "$p"); [ "$parent" = "$p" ] && break; p=$parent; done; df -Pk "$p"`;
  const result = await execCommand('sh', ['-c', script]);
  return result.code === 0 ? parseDfAvailableBytes(result.stdout) : null;
}

async function dockerVolumeBytes(volume: string): Promise<number> {
  const result = await capture('docker', ['system', 'df', '-v', '--format', 'json'], { timeout: 30_000 });
  if (result.code !== 0) return 0;
  try {
    const parsed = JSON.parse(result.stdout) as { Volumes?: { Name?: string; Size?: string }[] };
    const row = (parsed.Volumes ?? []).find(entry => entry.Name === volume);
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
  return {
    exists: (path: string) => !!intoRoot && existsSync(dest(path)),
    async hasDir(path: string) {
      return intoRoot ? existsSync(dest(path)) : canSsh() && (await remoteExec('test', ['-d', path])).code === 0;
    },
    async hasAnyFile(paths: string[]) {
      if (intoRoot) return paths.some(path => existsSync(dest(path)));
      return canSsh() && (await remoteExec('sh', ['-c', paths.map(path => `test -f ${shellQuote(path)}`).join(' || ')])).code === 0;
    },
    async readText(destPath: string): Promise<string | null> {
      if (intoRoot) return readFile(dest(destPath), 'utf8').catch(() => null);
      if (!canSsh()) return null;
      const result = await remoteExec('cat', [destPath]);
      return result.code === 0 ? result.stdout : null;
    },
    async writeText(destPath: string, content: string, mode = 0o600) {
      if (!intoRoot) return stageAndRsync(to, exec, destPath, content, mode);
      const full = dest(destPath);
      await mkdir(dirname(full), { recursive: true, mode: 0o700 });
      await writeFile(full, content, { mode });
      await chmod(full, mode);
    },
    async copy(path: string, extra: CopyOptions = {}) {
      const exclude = extra.exclude ?? [], destPath = extra.dest ?? path;
      if (!intoRoot) {
        return exec('rsync', ['-a', '--no-D', '--mkpath', ...exclude.flatMap(e => ['--exclude', `/${e}`]), ...(extra.mode !== undefined ? [`--chmod=F${extra.mode.toString(8)}`] : []), extra.contents ? `${path}/` : path, `${to}:${destPath}`]);
      }
      const targetPath = dest(destPath);
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
      await cp(path, targetPath, { recursive: true, verbatimSymlinks: true, filter: async candidate => !exclude.some(e => candidate === join(path, e)) && !special(await lstat(candidate)) });
      if (extra.mode !== undefined) await chmod(targetPath, extra.mode);
    },
    async symlink(linkPath: string, linkTarget: string) {
      if (!intoRoot) return exec('ssh', [to, `mkdir -p ${shellQuote(dirname(linkPath))} && ln -sfn ${shellQuote(linkTarget)} ${shellQuote(linkPath)}`]);
      const full = dest(linkPath);
      await mkdir(dirname(full), { recursive: true, mode: 0o700 });
      await rm(full, { recursive: true, force: true });
      await symlink(linkTarget, full);
    },
    async remove(destPath: string) {
      if (!intoRoot) {
        const res = await remoteExec('rm', ['-f', destPath], { timeout: 60_000 });
        if (res.code !== 0) throw commandFailure('rm', res);
        return;
      }
      await rm(dest(destPath), { force: true });
    },
  };
}

function targetTransport(to: string, exec: Exec): Transport {
  return {
    description: `${to} over SSH`,
    async exec(program, args, options = {}) {
      const result = await capture('ssh', [to, [program, ...args].map(shellQuote).join(' ')], options);
      if (result.code !== 0 && !options.allowFailure) throw commandFailure(program, result);
      return result;
    },
    putFile: (path, content, mode) => stageAndRsync(to, exec, path, content, mode),
  };
}

function composeServerImage(composeFile: string): string | null {
  try {
    const match = /^\s*server:\s*\n(?:[ \t]+[^\n]*\n)*?[ \t]+image:\s*["']?([^"'\s]+)["']?/m.exec(readFileSync(composeFile, 'utf8'));
    return match?.[1] ?? null;
  } catch { return null; }
}

function composeServerPort(composeFile: string): number | null {
  try {
    const match = /^\s*server:\s*\n(?:[ \t]+[^\n]*\n)*?[ \t]+ports:\s*(?:\[\s*)?["']?(?:[^:"'\s]+:)?(\d+):\d+["']?/m.exec(readFileSync(composeFile, 'utf8'));
    const port = match ? Number(match[1]) : NaN;
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch { return null; }
}

const healthCommit = (body: unknown): string | null => {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  for (const value of [record.commit, record.revision]) {
    const sha = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return null;
};

type Semver = readonly [number, number, number];
const parseSemver = (text: string): Semver | null => {
  const match = /^\s*(?:>=|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null;
};
const semverAtLeast = (found: Semver, required: Semver) =>
  found[0] !== required[0] ? found[0] > required[0] : found[1] !== required[1] ? found[1] > required[1] : found[2] >= required[2];

function declaredNodeRequirement(cliPath: string): { raw: string; min: Semver } | null {
  for (const dir of [dirname(dirname(cliPath)), fileURLToPath(new URL('../..', import.meta.url))]) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.engines?.node;
      const min = typeof raw === 'string' ? parseSemver(raw) : null;
      if (min) return { raw: raw.trim(), min };
    } catch { /* try next */ }
  }
  return null;
}

async function probeTargetPrerequisites(
  to: string,
  targetDirectory: string,
  requiredNode: { raw: string; min: Semver } | null,
  requireCompose: boolean,
  volume: string | null,
  port: number | null,
  units: string[],
  remoteExec: RemoteExec,
): Promise<string[]> {
  const writableCheck = `p=${shellQuote(targetDirectory)}; while [ ! -e "$p" ] && [ ! -L "$p" ]; do parent=$(dirname "$p"); [ "$parent" = "$p" ] && break; p=$parent; done; [ -d "$p" ] && [ -w "$p" ] && [ -x "$p" ]`;
  const checks: [string, string[], (detail: string) => string][] = [
    ['sh', ['-c', 'command -v rsync >/dev/null 2>&1'], () => `${to} is missing rsync; install rsync on ${to} (e.g. apt install rsync) and rerun`],
    ['docker', ['info'], d => `${to} cannot run Docker${d}; install Docker and ensure this user can run \`docker info\` on ${to}, then rerun`],
    ...(requireCompose ? [['docker', ['compose', 'version'], (d: string) => `${to} is missing the Docker Compose plugin${d}; install the Docker Compose plugin on ${to} (e.g. apt install docker-compose-plugin) and rerun`] as [string, string[], (detail: string) => string]] : []),
    ['sh', ['-c', writableCheck], () => `${to} cannot write the install directory ${targetDirectory}; create or grant write permission on ${targetDirectory} (or its parent) on ${to}, then rerun`],
    ['sh', ['-c', 'command -v git >/dev/null 2>&1'], () => `${to} is missing git; install git on ${to} (e.g. apt install git) and rerun`],
  ];
  const refusals: string[] = [];
  for (const [program, args, message] of checks) {
    const result = await remoteExec(program, args);
    if (result.code !== 0) refusals.push(message(detailOf(result)));
  }
  const systemdResult = await remoteExec('systemctl', ['--user', 'show-environment']);
  if (systemdResult.code !== 0) {
    refusals.push(`${to} has no reachable user systemd${detailOf(systemdResult)}; enable user systemd on ${to} (e.g. \`sudo loginctl enable-linger $USER\` and verify \`systemctl --user show-environment\`) and rerun`);
  } else {
    const lingerResult = await remoteExec('sh', ['-c', 'loginctl show-user "${USER:-$(id -un)}" -p Linger']);
    const lingerLine = lingerResult.stdout.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith('Linger=')) ?? firstLine(lingerResult.stdout);
    if (lingerResult.code !== 0 || lingerLine !== 'Linger=yes') {
      const detail = lingerResult.code !== 0 ? detailOf(lingerResult) : lingerLine ? ` (${lingerLine})` : '';
      refusals.push(`${to} has user systemd linger off${detail}; enable linger on ${to} with \`loginctl enable-linger $USER\` (or \`sudo loginctl enable-linger $USER\`) and rerun`);
    }
    for (const unit of units) {
      const activeResult = await remoteExec('systemctl', ['--user', 'is-active', unit]);
      const state = firstLine(activeResult.stdout);
      if (state === 'active' || state === 'activating' || state === 'reloading') {
        refusals.push(`${to} already has ${unit} ${state}; stop it on ${to} with \`systemctl --user stop ${unit}\` before moving, then rerun`);
      }
    }
  }
  const nodeResult = await remoteExec('node', ['-v']);
  if (nodeResult.code !== 0) {
    const need = requiredNode ? ` (needs ${requiredNode.raw})` : '';
    refusals.push(`${to} is missing node${need}; install Node${requiredNode ? ` ${requiredNode.raw}` : ''} on ${to} and rerun`);
  } else if (requiredNode) {
    const foundText = firstLine(nodeResult.stdout);
    const found = parseSemver(foundText);
    if (!found) {
      refusals.push(`${to} has an unreadable node version (needs ${requiredNode.raw}); install Node ${requiredNode.raw} on ${to} and rerun`);
    } else if (!semverAtLeast(found, requiredNode.min)) {
      refusals.push(`${to} has node ${foundText} (needs ${requiredNode.raw}); upgrade Node to ${requiredNode.raw} on ${to} and rerun`);
    }
  }
  if (volume) {
    const volumeResult = await remoteExec('docker', ['volume', 'inspect', volume]);
    if (volumeResult.code === 0) {
      refusals.push(`${to} already has Docker volume ${volume}; remove or rename it on ${to} (e.g. \`docker volume rm ${volume}\`) before moving, then rerun`);
    }
  }
  if (port !== null) {
    const portProbe = await remoteExec('node', [
      '-e',
      "const net=require('node:net'),s=net.createServer();s.once('error',e=>{if(e&&e.code==='EADDRINUSE'){process.stdout.write('occupied\\n');process.exit(0);}process.exit(1);});s.listen(Number(process.argv[1]),'127.0.0.1',()=>s.close(()=>process.exit(1)));",
      String(port),
    ]);
    if (portProbe.code === 0 && portProbe.stdout.trim() === 'occupied') {
      refusals.push(`${to} already has a process listening on 127.0.0.1:${port}; stop whatever uses port ${port} on ${to} or change this install's port before moving, then rerun`);
    }
  }
  return refusals;
}

async function probeTargetHealth(remoteExec: RemoteExec, healthUrl: string, timeoutMs: number): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; output: string }> {
  const quoted = shellQuote(healthUrl);
  const script = `if command -v curl >/dev/null 2>&1; then curl -sS --max-time 5 -w '\\n%{http_code}' ${quoted}; elif command -v node >/dev/null 2>&1; then node -e 'fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(async r=>{process.stdout.write(await r.text()+"\\n"+r.status)}).catch(e=>{process.stderr.write((e&&e.message)||String(e));process.exit(1)})' ${quoted}; else echo "neither curl nor node is available on target to probe health" >&2; exit 127; fi`;
  const result = await remoteExec('sh', ['-c', script], { timeout: Math.max(timeoutMs, 10_000) });
  if (result.code !== 0) return { ok: false, output: commandOutput(result) };
  const trimmed = result.stdout.trimEnd(), splitAt = trimmed.lastIndexOf('\n');
  const rawBody = splitAt >= 0 ? trimmed.slice(0, splitAt) : '';
  const status = Number(splitAt >= 0 ? trimmed.slice(splitAt + 1).trim() : trimmed);
  if (status !== 200) return { ok: false, output: `HTTP ${Number.isFinite(status) ? status : 'unknown'}${rawBody ? `: ${firstLine(rawBody)}` : ''}` };
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object') return { ok: false, output: `invalid JSON from /healthz: ${firstLine(rawBody)}` };
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch { return { ok: false, output: `invalid JSON from /healthz: ${firstLine(rawBody)}` }; }
}

async function waitForTargetHealth(remoteExec: RemoteExec, healthUrl: string, expectedCommit: string | null, timeoutMs: number, intervalMs: number) {
  const deadline = Date.now() + timeoutMs;
  let lastOutput = '';
  while (true) {
    const probe = await probeTargetHealth(remoteExec, healthUrl, Math.min(10_000, Math.max(1_000, deadline - Date.now())));
    if (probe.ok) {
      const { body } = probe;
      if (body.ok !== true || body.healthy === false) {
        const causes = Array.isArray(body.causes) && body.causes.length ? `: ${body.causes.join('; ')}` : '';
        lastOutput = `target /healthz reported unhealthy${causes}`;
      } else if (!expectedCommit) {
        return;
      } else {
        const got = healthCommit(body);
        if (got === expectedCommit) return;
        lastOutput = got
          ? `target /healthz reported commit ${got.slice(0, 12)}, expected ${expectedCommit.slice(0, 12)}`
          : `target /healthz did not report commit ${expectedCommit.slice(0, 12)}`;
      }
    } else {
      lastOutput = probe.output;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`step "wait for target health" failed: ${lastOutput || 'no answer within bound'}`);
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

/** The move of the install whose checkout is ROOT to host TO; `into` writes the target's files under that directory instead of `TO:` over SSH. */
/** GY-4382: after a successful --start move, turn off the source host's tailscale serve (and funnel) mapping for this install's port alone. */
async function clearSourceTailnetServe(port: number | null, from: string): Promise<{ disabled: string[]; note: string | null }> {
  if (port === null) return { disabled: [], note: null };
  const statusResult = await capture('tailscale', ['serve', 'status', '--json'], { timeout: 15_000 });
  if (statusResult.code !== 0) return { disabled: [], note: null };
  let status: ServeStatus | null = null;
  try { status = JSON.parse(statusResult.stdout) as ServeStatus; } catch { return { disabled: [], note: null }; }
  if (!status || typeof status !== 'object') return { disabled: [], note: null };
  const targetPort = String(port);
  const disabled: string[] = [];
  const failed: string[] = [];
  for (const [address, web] of Object.entries(status.Web ?? {})) {
    const handlers = Object.values(web?.Handlers ?? {});
    if (!handlers.length || !handlers.every(handler => servesInstall(address, handler?.Proxy, targetPort))) continue;
    const servedPort = address.slice(address.lastIndexOf(':') + 1);
    if (!/^\d+$/.test(servedPort)) continue;
    const https = !!status.TCP?.[servedPort]?.HTTPS;
    const funnel = https && !!status.AllowFunnel?.[address];
    if (funnel) {
      const funnelOff = await capture('tailscale', ['funnel', `--https=${servedPort}`, 'off'], { timeout: 15_000 });
      if (funnelOff.code !== 0) {
        failed.push(`port ${servedPort}${detailOf(funnelOff)}`);
        continue;
      }
      await capture('tailscale', ['serve', `--https=${servedPort}`, 'off'], { timeout: 15_000 });
      disabled.push(`tailscale funnel/serve :${servedPort}`);
      continue;
    }
    const flag = https ? `--https=${servedPort}` : `--http=${servedPort}`;
    const off = await capture('tailscale', ['serve', flag, 'off'], { timeout: 15_000 });
    if (off.code === 0) disabled.push(`tailscale serve :${servedPort}`);
    else failed.push(`port ${servedPort}${detailOf(off)}`);
  }
  const note = failed.length ? `Could not turn off tailscale serve on ${from} for ${failed.join(', ')}.` : null;
  return { disabled, note };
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
  if (served.code !== 0) return `${share.command.join(' ')} did not finish on ${to}${detailOf(served)}; run it there once Tailscale allows serve, then open ${share.url}.`;
  return `Open it on your tailnet at ${share.url}.`;
}

export async function moveInstall(root: string, options: { to: string; into?: string; plan?: boolean; start?: boolean }, dependencies: MoveDependencies = {}) {
  root = resolve(root);
  const masterFile = join(stateDirectory(root), 'master.json'), connectionFile = join(stateDirectory(root), 'connection.json');
  const stored = JSON.parse(await readFile(masterFile, 'utf8'));
  const config = masterConfigSchema.parse(stored);
  const from = config.hostId, to = options.to.trim();
  if (!to) throw new Error('Use install move --to HOST [--into DIR] [--plan] [--start]');
  if (options.start && options.into) throw new Error('--start starts the install on the target host over SSH and cannot be used with --into');
  if (to === from) throw new Error(`This install is already on ${to}`);

  const installId = installIdFor(config.repository), directory = installDirectory(installId, dependencies.configHome);
  const exec = dependencies.run ?? run;
  const remoteExec: RemoteExec = (program, args, runOptions = {}) =>
    dependencies.transport
      ? dependencies.transport.exec(program, args, { ...runOptions, allowFailure: true })
      : capture('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', to, [program, ...args].map(shellQuote).join(' ')], { timeout: 15_000, ...runOptions });

  let sshOk = true;
  const target = createTarget(to, options.into, exec, remoteExec, () => sshOk);
  const targetRefusals: string[] = [];
  if (!options.into) {
    const sshProbe = await remoteExec('true', []);
    if (sshProbe.code !== 0) {
      sshOk = false;
      targetRefusals.push(`SSH to ${to} failed${detailOf(sshProbe)}; verify SSH access with \`ssh ${to} true\` and rerun`);
    }
  }

  // GY-4135: write under whichever config home (~/.config/mainworks or ~/.config/graphyard) the target uses.
  const pair = standardConfigPair(dirname(directory));
  let targetConfigHome = dirname(directory);
  if (pair) {
    if (await target.hasDir(pair.mainworks)) targetConfigHome = pair.mainworks;
    else if (!options.into ? sshOk : await target.hasDir(pair.legacy)) targetConfigHome = pair.legacy;
  }
  const postgres = join(directory, 'postgres'), local = existsSync(postgres);
  const targetDirectory = join(targetConfigHome, installId);
  const existingRecord = await readInstallRecord(directory).catch(() => null);
  const composeFile = join(directory, 'compose', 'compose.yaml');
  const urlPort = (() => { try { return Number(new URL(config.url).port) || null; } catch { return null; } })();
  const serverPort = (local ? null : composeServerPort(composeFile)) ?? existingRecord?.deployment?.port ?? urlPort;
  const volume = `graphyard-${installId}_graphyard-data`, volumeArchive = join(directory, 'graphyard-data.tar'), targetArchive = join(targetDirectory, basename(volumeArchive));
  let units: { master: string; deploy: string } | null = null;
  try { const recorded = readInstallUnits(root, dependencies.unitDirectory); units = { master: recorded.master, deploy: deployUnitOf(recorded) }; } catch { /* no units recorded */ }
  const unitDirectory = dependencies.unitDirectory ?? userUnitDirectory();
  const unitNames = [...(units ? [units.master, units.deploy] : []), ...(local ? [localUnit(installId, dirname(directory))] : [])];
  if (!options.into && sshOk) {
    targetRefusals.push(...await probeTargetPrerequisites(to, targetDirectory, declaredNodeRequirement(config.cliPath), !local, local ? null : volume, serverPort, unitNames, remoteExec));
  }

  const otherDirectory = pair ? join(targetConfigHome === pair.mainworks ? pair.legacy : pair.mainworks, installId) : null;
  const sourceMachineDir = ownerMachineDirectory(dependencies.configHome), hasMachineDir = existsSync(sourceMachineDir);
  const legacyMachine = pair ? join(pair.legacy, 'machine') : null;
  let targetMachineDir = sourceMachineDir;
  if (hasMachineDir && pair && (sourceMachineDir === legacyMachine || sourceMachineDir === join(pair.mainworks, 'machine'))) {
    const useLegacy = targetConfigHome === pair.mainworks && await target.hasAnyFile([join(legacyMachine!, 'hosts.json'), join(legacyMachine!, 'helper-signing-key')]);
    targetMachineDir = useLegacy ? legacyMachine! : join(targetConfigHome, 'machine');
  }

  const mapPath = (path: string) => path === directory ? targetDirectory : path.startsWith(`${directory}/`) ? join(targetDirectory, relative(directory, path)) : path;
  const serverImage = local ? null : (composeServerImage(composeFile) ?? existingRecord?.deployment?.image ?? `mainworks-local:${installId}`);
  const serverImageSource = [join(directory, 'deploy', 'build', '.graphyard', 'cli-published'), join(directory, 'deploy', 'build'), root, dirname(dirname(config.cliPath))]
    .find(candidate => existsSync(join(candidate, 'Dockerfile')));
  const mappedServerImageSource = serverImageSource ? mapPath(serverImageSource) : root;
  const database = local ? { kind: 'directory' as const, path: postgres } : { kind: 'volume' as const, volume, archive: volumeArchive };

  const credentialDirectory = dirname(config.credentialFile);
  const carried = [root, directory, ...(credentialDirectory === directory || credentialDirectory.startsWith(`${directory}/`) ? [] : [credentialDirectory])];
  const worktrees = worktreeRepositories(root, carried);
  const directories = [...carried, ...worktrees];
  const unitFiles = unitNames.map(name => join(unitDirectory, name)).filter(existsSync);
  const files = [...directories, ...(hasMachineDir && !directories.includes(sourceMachineDir) ? [sourceMachineDir] : []), ...unitFiles];
  const credentials = [...credentialFiles(stored)].sort();
  const published = publishedSourceImages(root)?.trial ?? null;
  const trialImage = trialImagePlan({ sourceRoot: root }, published);

  const sourceKey = join(sourceMachineDir, 'helper-signing-key'), targetKey = join(targetMachineDir, 'helper-signing-key');
  const sourceKeyText = hasMachineDir && existsSync(sourceKey) ? await readFile(sourceKey, 'utf8').catch(() => null) : null;
  const targetKeyText = sourceKeyText !== null ? await target.readText(targetKey) : null;
  const targetKeyExists = sourceKeyText !== null && (targetKeyText !== null || target.exists(targetKey));
  const signingKeyConflict = targetKeyExists && (targetKeyText === null || targetKeyText.trim() !== sourceKeyText!.trim());

  const api = dependencies.api ?? masterApi(config.url, await readCredentialFile(config.credentialFile));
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
  const copyBytes = fileBytes + (local ? 0 : await dockerVolumeBytes(volume));
  const requiredBytes = Math.ceil(copyBytes * targetSpaceMargin);
  const spaceDirectory = options.into ? join(resolve(options.into), targetDirectory) : targetDirectory;
  const availableBytes = options.into ? await probeTargetFreeBytes(spaceDirectory, capture) : sshOk ? await probeTargetFreeBytes(targetDirectory, remoteExec) : null;
  if (availableBytes !== null && availableBytes < requiredBytes) {
    targetRefusals.push(`${to} has ${formatBytes(availableBytes)} free at ${targetDirectory}, below the ${formatBytes(requiredBytes)} needed (${formatBytes(copyBytes)} to copy plus 20%); free space on ${to} and rerun`);
  }

  const refusals = [
    ...targetRefusals,
    ...workRefusals,
    ...(signingKeyConflict ? [`${targetKey} on ${to} differs from ${sourceKey}; refusing to overwrite the target's helper signing key`] : []),
  ];
  const registry = await api.read('agent-registry/document') as AgentRegistry;
  const accounts = registry.accounts.filter(account => account.credential.host === from).map(account => account.name);
  const loopUnitNames = (units ? [units.master, units.deploy] : []).filter(name => existsSync(join(unitDirectory, name)));
  const loopStop = loopUnitNames.map(name => ['systemctl', '--user', 'stop', name]);
  const localPlaneUnit = local ? localUnit(installId, dirname(directory)) : null;
  const planeStop = localPlaneUnit ? [['systemctl', '--user', 'stop', localPlaneUnit]] : [['docker', 'compose', '--project-directory', join(directory, 'compose'), 'stop']];
  const stop = [...loopStop, ...planeStop];
  const sourceSystemdUnits = [...loopUnitNames, ...(localPlaneUnit ? [localPlaneUnit] : [])];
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
  const plan = { from, to, target: options.into ? resolve(options.into) : `${to} over SSH`, database, files, worktrees, credentials, accounts, refusals, unreadable, skipped,
    trialImage: { title: trialImage.title, command: trialImage.command }, stop: stop.map(command => command.join(' ')), start };
  const onlyWorkRefusals = workRefusals.length > 0 && !signingKeyConflict && !targetRefusals.length;
  if (options.plan) {
    const next = !refusals.length
      ? (options.start ? `Rerun without --plan to move and start the install on ${to}` : 'Rerun without --plan to move the install')
      : onlyWorkRefusals ? 'Wait until nothing is leased, trialled or queued, then rerun without --plan'
      : `Resolve the refusals above on ${to}, then rerun without --plan`;
    return { ...plan, applied: false, started: false, next };
  }
  if (refusals.length) {
    if (onlyWorkRefusals) throw new Error(`The install cannot move while work is in flight: ${refusals.join('; ')}`);
    throw new Error(refusals.length === 1 ? `The install cannot move: ${refusals[0]}` : `The install cannot move:\n${refusals.join('\n')}`);
  }
  if (unreadable.length) throw new Error(`Nothing was moved: the move cannot read ${unreadable.join(', ')}; make each readable or remove it, then rerun`);

  await persistLoopStateScope(masterFile, stored);
  const each = async (commands: string[][]) => { for (const [program, ...args] of commands) await exec(program!, args).catch(() => {}); };
  const eachStrict = async (commands: string[][]) => { for (const [program, ...args] of commands) await exec(program!, args); };
  const stopping = dependencies.stop ?? each, starting = dependencies.start ?? eachStrict, disabling = dependencies.disable ?? each;

  let expectedCommit: string | null = null;
  if (options.start) {
    try {
      const response = await fetch(`${config.url.replace(/\/+$/, '')}/healthz`, { signal: AbortSignal.timeout(10_000) });
      if (response.ok) expectedCommit = healthCommit(await response.json());
    } catch { /* fall back to the moved checkout's commit */ }
    expectedCommit ??= recordedCommit(root) ?? cliCommit(root);
  }

  const stopped = new Set<string[][]>(), repointed: string[] = [];
  let targetPlaneStarted = false, targetUnitsStarted = false, targetVolumeCreated = false, sourceArchiveWritten = false, targetArchiveCopied = false;
  const stopNow = async (commands: string[][]) => { if (!commands.length) return; stopped.add(commands); await stopping(commands); };
  const runTargetStep = async (step: string, program: string, args: string[], runOptions: RunOptions = {}) => {
    const result = await remoteExec(program, args, runOptions);
    if (result.code !== 0) throw new Error(`step "${step}" failed: ${commandOutput(result)}`);
    return result;
  };
  const mergeMachineFile = async (name: string, merge: (existing: string, incoming: string) => string) => {
    const sourceFile = join(sourceMachineDir, name);
    if (!existsSync(sourceFile)) return;
    const mode = (await lstat(sourceFile)).mode & 0o777, sourceText = await readFile(sourceFile, 'utf8');
    const targetFile = join(targetMachineDir, name), existing = await target.readText(targetFile);
    await target.writeText(targetFile, existing !== null ? merge(existing, sourceText) : sourceText, mode);
  };

  try {
    await stopNow(loopStop);
    for (const path of directories) {
      const exclude = [
        ...(path === root ? rootSkipped : path === directory ? databaseFiles : []),
        ...(hasMachineDir && sourceMachineDir.startsWith(`${path}/`) ? [relative(path, sourceMachineDir)] : []),
      ];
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
      await mergeMachineFile('known_hosts', (a, b) => {
        const lines = [...new Set([...a.split(/\r?\n/), ...b.split(/\r?\n/)].filter(Boolean))];
        return lines.length ? `${lines.join('\n')}\n` : '';
      });
    }
    if (otherDirectory) await target.symlink(otherDirectory, join('..', basename(targetConfigHome), installId));
    if (!existingRecord) {
      const now = new Date().toISOString();
      const port = (() => { try { return Number(new URL(config.url).port) || null; } catch { return null; } })();
      const record = installRecordSchema.parse({
        version: 1, installId, repository: config.repository, provider: local ? 'local' : 'compose',
        baseBranch: config.baseBranch, url: config.url, deployment: { local, port, image: serverImage }, createdAt: now, updatedAt: now,
      });
      await target.writeText(join(targetDirectory, 'install.json'), `${JSON.stringify(record, null, 2)}\n`, 0o600);
    }
    for (const file of [masterFile, connectionFile].filter(existsSync)) {
      const rewritten = { ...JSON.parse(await readFile(file, 'utf8')), hostId: to };
      await target.writeText(file, JSON.stringify(rewritten, null, 2), 0o600);
    }
    if (!options.into) await provisionTrialImage({ transport: dependencies.transport ?? targetTransport(to, exec), sourceRoot: root }, published);
    for (const name of accounts) { await registryCommand(config, ['account', 'set', name, '--host', to, '--reason', `Install moved from ${from} to ${to}`], api); repointed.push(name); }
    await stopNow(planeStop);
    if (local) await target.copy(postgres, { dest: join(targetDirectory, 'postgres'), contents: true });
    else {
      sourceArchiveWritten = true;
      await exec('docker', ['run', '--rm', '-v', `${volume}:/data`, '-v', `${directory}:/out`, 'postgres:17-alpine', 'tar', '-C', '/data', '-cf', '/out/graphyard-data.tar', '.']);
      targetArchiveCopied = true;
      await target.copy(volumeArchive, { dest: targetArchive });
    }
    if (options.into) await writeFile(join(resolve(options.into), 'start.sh'), `#!/bin/sh\nset -e\n${start.join('\n')}\n`, { mode: 0o700 });
    if (options.start) {
      if (!local) {
        await runTargetStep('create database volume on target', 'docker', ['volume', 'create', volume], { timeout: 60_000 });
        targetVolumeCreated = true;
        await runTargetStep('restore database volume on target', 'docker', ['run', '--rm', '-v', `${volume}:/data`, '-v', `${targetDirectory}:/in`, 'postgres:17-alpine', 'tar', '-C', '/data', '-xf', '/in/graphyard-data.tar'], { timeout: 300_000 });
        await runTargetStep('prepare server image on target', 'sh', ['-c', `docker image inspect ${shellQuote(serverImage!)} >/dev/null 2>&1 || docker build --tag ${shellQuote(serverImage!)} ${shellQuote(mappedServerImageSource)}`], { timeout: 300_000 });
        targetPlaneStarted = true;
        await runTargetStep('start control plane on target', 'docker', ['compose', '--project-directory', join(targetDirectory, 'compose'), 'up', '-d'], { timeout: 120_000 });
      }
      if (unitNames.length) {
        await runTargetStep('reload user systemd on target', 'systemctl', ['--user', 'daemon-reload'], { timeout: 60_000 });
        targetUnitsStarted = true;
        await runTargetStep('start units on target', 'systemctl', ['--user', 'start', ...unitNames], { timeout: 60_000 });
      }
      await waitForTargetHealth(remoteExec, `${config.url.replace(/\/+$/, '')}/healthz`, expectedCommit, dependencies.healthTimeoutMs ?? 60_000, dependencies.healthIntervalMs ?? 1_000);
      if (unitNames.length) await verifyTargetUnitsActive(remoteExec, unitNames, dependencies.unitSettleMs ?? 2_000);
      if (unitNames.length) await runTargetStep('enable units on target', 'systemctl', ['--user', 'enable', ...unitNames], { timeout: 60_000 });
    }
  } catch (error) {
    const undone: string[] = [];
    try {
      const stopRemote = async (program: string, args: string[], what: string) => {
        const res = await remoteExec(program, args, { timeout: 60_000 });
        if (res.code !== 0) throw commandFailure(program, res);
        undone.push(what);
      };
      if (targetUnitsStarted && unitNames.length) await stopRemote('systemctl', ['--user', 'stop', ...unitNames], `stopped ${unitNames.join(', ')} on ${to}`);
      if (targetPlaneStarted && !local) {
        await stopRemote('docker', ['compose', '--project-directory', join(targetDirectory, 'compose'), 'stop'], `stopped the control plane on ${to}`);
        await stopRemote('docker', ['compose', '--project-directory', join(targetDirectory, 'compose'), 'down'], `removed the control plane containers on ${to}`);
      }
      if (targetVolumeCreated && !local) await stopRemote('docker', ['volume', 'rm', volume], `removed Docker volume ${volume} on ${to}`);
      if (targetArchiveCopied && !local) {
        try {
          await target.remove(targetArchive);
          undone.push(`removed ${targetArchive} on ${to}`);
        } catch (removeError) {
          undone.push(`could not remove ${targetArchive} on ${to} (${(removeError as Error).message})`);
        }
      }
      const restart = async (commands: string[][], what: string) => {
        if (!stopped.has(commands)) return;
        await starting(commands.map(([program, ...args]) => [program!, ...args.map(word => word === 'stop' ? 'start' : word)]));
        undone.push(`started ${what} again`);
      };
      await restart(planeStop, 'the control plane');
      if (repointed.length) {
        for (let attempt = 1; ; attempt++) {
          try { for (const name of repointed) await registryCommand(config, ['account', 'set', name, '--host', from, '--reason', `Install move to ${to} failed`], api); break; }
          catch (retry) { if (attempt >= 30) throw retry; await new Promise(wait => setTimeout(wait, 1000)); }
        }
        undone.push(`${repointed.join(', ')} point at ${from} again`);
      }
      await restart(loopStop, loopStop.map(command => command.at(-1)).join(', '));
      if (sourceArchiveWritten && !local) {
        try {
          await rm(volumeArchive, { force: true });
          undone.push(`removed ${volumeArchive} on ${from}`);
        } catch (removeError) {
          undone.push(`could not remove ${volumeArchive} on ${from} (${(removeError as Error).message})`);
        }
      }
    } catch (undo) {
      throw new Error(`The move to ${to} failed (${(error as Error).message}) and could not be fully undone (${(undo as Error).message})${undone.length ? `; it ${undone.join('; ')}` : ''}`);
    }
    throw new Error(`The move to ${to} failed: ${(error as Error).message}. Undone: ${undone.length ? undone.join('; ') : 'nothing had changed'}; the install still runs on ${from}`);
  }
  if (options.start) {
    const disabled: string[] = [];
    if (sourceSystemdUnits.length) {
      await disabling(sourceSystemdUnits.map(name => ['systemctl', '--user', 'disable', name]));
      disabled.push(...sourceSystemdUnits);
    }
    if (!local) {
      const composeFile = join(directory, 'compose', 'compose.yaml');
      if (existsSync(composeFile)) {
        const current = await readFile(composeFile, 'utf8'), updated = current.replace(/^([ \t]*restart:[ \t]*).+$/gm, '$1no');
        if (updated !== current) await writeFile(composeFile, updated, 'utf8');
        disabled.push(`graphyard-${installId} (compose)`);
      }
    }
    const sourceServe = await clearSourceTailnetServe(serverPort, from);
    disabled.push(...sourceServe.disabled);
    const removed: string[] = [], removeFailed: string[] = [];
    if (!local) {
      try {
        await rm(volumeArchive, { force: true });
        removed.push(`${volumeArchive} on ${from}`);
      } catch (removeError) {
        removeFailed.push(`${volumeArchive} on ${from} (${(removeError as Error).message})`);
      }
      try {
        await target.remove(targetArchive);
        removed.push(`${targetArchive} on ${to}`);
      } catch (removeError) {
        removeFailed.push(`${targetArchive} on ${to} (${(removeError as Error).message})`);
      }
    }
    const disabledSummary = disabled.length ? `; disabled on ${from}: ${disabled.join(', ')}` : '';
    const removedSummary = removed.length ? `; removed ${removed.join(' and ')}` : '';
    const removeFailedSummary = removeFailed.length ? `; could not remove ${removeFailed.join(' and ')}` : '';
    const tailnet = await serveOnTargetTailnet(remoteExec, to, config.url, join(targetDirectory, 'compose', 'serve', 'serve.sock'));
    const sourceNote = sourceServe.note ? ` ${sourceServe.note}` : '';
    return { ...plan, applied: true, started: true, disabled, removed, ...(expectedCommit ? { commit: expectedCommit } : {}), next: `The install is running on ${to}${disabledSummary}${removedSummary}${removeFailedSummary}. ${tailnet}${sourceNote}` };
  }
  return { ...plan, applied: true, started: false, next: `On ${to}, run: ${start.join(' && ')}` };
}
