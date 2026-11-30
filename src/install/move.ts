// `mainworks install move --to HOST` (GY-3318): one command moves an install to another host. It
// checks through the running control plane that nothing is leased, trialled or queued to merge and
// that every file to copy is readable (GY-4043; the sandbox mask file stays behind), stops the loop,
// copies the install files, the credential directory (the operator tokens and the loop's state files beside
// the coordinator token) and every credential file master.json names, copies the main Git repository
// (with its worktree registrations) the checkout and its CLI release copies point at, provisions the merge-trial image
// on the target and rewrites hostId there; only then re-points the registry accounts placed on this
// host, stops the control plane, copies the database and prints what to start. A failure after
// anything was stopped starts it again and points the accounts back. A move over SSH copies with rsync;
// a stand-in directory (--into) copies in process, with no external tool to need. Both stay outside
// any coordination transaction.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { atomicPrivateWrite, readCredentialFile } from '../private-file.js';
import { registryCommand } from '../cli/master-registry.js';
import { readDaemonState } from '../daemon/state.js';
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

export interface MoveApi { read(path: string): Promise<any>; write(path: string, data: unknown): Promise<any> }
export interface MoveDependencies {
  /** The config home install directories live under (default ~/.config/graphyard). */
  configHome?: string;
  unitDirectory?: string;
  /** The control plane, as the master's coordinator credential reaches it. */
  api?: MoveApi;
  /** Stops the install's units and server; default runs the stop commands the plan lists. */
  stop?: (commands: string[][]) => Promise<void>;
  /** Starts what the move stopped, when a later step fails; default runs the commands with stop replaced by start. */
  start?: (commands: string[][]) => Promise<void>;
  /** Disables the source's systemd units after `--start` confirms the target healthy; default runs `systemctl --user disable`. */
  disable?: (commands: string[][]) => Promise<void>;
  /** Runs one program; default spawns it and fails on a nonzero exit. */
  run?: (program: string, args: string[]) => Promise<void>;
  /** Docker for the trial image; default runs it on the target — over SSH, deferred to first start for a stand-in directory. */
  transport?: Transport;
  /** How long `--start` waits for the target's `/healthz` to report the moved commit (default 60_000 ms). */
  healthTimeoutMs?: number;
  /** How often `--start` polls the target's `/healthz` (default 1_000 ms). */
  healthIntervalMs?: number;
}

const run = (program: string, args: string[]) => new Promise<void>((accept, reject) => {
  const child = spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  child.on('error', reject);
  child.on('close', code => code === 0 ? accept() : reject(new Error(`${program} ${args.join(' ')} exited with ${code}: ${error.trim().split('\n').slice(-3).join(' ')}`)));
});

/** Runs one program and captures its output, as the trial-image provisioning needs. */
const capture = (program: string, args: string[], options: RunOptions = {}): Promise<CommandResult> => new Promise(accept => {
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: options.timeout });
  let stdout = '', stderr = '';
  child.stdout?.on('data', chunk => { stdout += chunk; });
  child.stderr?.on('data', chunk => { stderr += chunk; });
  child.on('error', error => accept({ stdout, stderr: `${stderr}${stderr ? '\n' : ''}${error.message}`, code: 1 }));
  child.on('close', code => accept({ stdout, stderr, code: code ?? 1 }));
});

/** Every `credentialFile` master.json names, wherever it sits (master, operator agent, workers, reviewers, producers, upstream). */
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

/** A linked worktree's `.git` names the registration Git keeps for it: `gitdir: <gitdir>/worktrees/<name>`. */
const gitdirPointer = (tree: string): string | null => {
  try {
    const match = /^gitdir: (.+)$/m.exec(readFileSync(join(tree, '.git'), 'utf8'));
    return match ? resolve(match[1].trim()) : null;
  } catch { return null; }
};
/** The main repository a worktree registration belongs to: Git's `commondir` file names it, relative to the registration. */
const commonGitdir = (registration: string): string => {
  try { return resolve(registration, readFileSync(join(registration, 'commondir'), 'utf8').trim()); } catch { return dirname(dirname(registration)); }
};
/**
 * The Git repositories the copy leaves dangling on the target (GY-3317): every copied tree that is
 * a linked worktree — the checkout itself and each CLI release copy under it — points at a
 * `<gitdir>/worktrees/<name>` registration inside its main clone's `.git`, whose objects, refs and
 * config Git needs as well, so the move copies that whole `.git`. A repository already inside a
 * carried directory (a checkout that is its own main repository) went with the copy.
 */
function worktreeRepositories(root: string, carried: string[]): string[] {
  const releases = join(stateDirectory(root), 'cli-releases');
  const trees = [root, ...(existsSync(releases) ? readdirSync(releases, { withFileTypes: true }) : []).filter(entry => entry.isDirectory()).map(entry => join(releases, entry.name))];
  return [...new Set(trees.map(gitdirPointer).filter((entry): entry is string => !!entry && existsSync(entry)).map(commonGitdir))]
    .filter(entry => !carried.some(base => entry === base || entry.startsWith(`${base}/`)));
}

/** A socket, FIFO or device file: nothing a move can copy, and each is recreated by whatever made it. */
const special = (entry: Stats) => !entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink();
/**
 * Every file under PATHS the move cannot read, and every special file it leaves behind, each named
 * once though the trees overlap, SKIP left out: a symbolic link is copied as itself, so it is not followed.
 */
function scanFiles(paths: string[], skip: string[]) {
  const unreadable: string[] = [], skipped: string[] = [];
  const visit = (path: string) => {
    if (skip.includes(path)) return;
    try {
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) return;
      if (special(entry)) skipped.push(path);
      else if (entry.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
      else accessSync(path, constants.R_OK);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.push(path); }
  };
  for (const path of paths) visit(path);
  return { unreadable: [...new Set(unreadable)], skipped: [...new Set(skipped)] };
}

/** Docker commands of a direct move run on the target through SSH. */
function targetTransport(to: string, exec: (program: string, args: string[]) => Promise<void>): Transport {
  return {
    description: `${to} over SSH`,
    async exec(program, args, options = {}) {
      const result = await capture('ssh', [to, [program, ...args].map(shellQuote).join(' ')], options);
      if (result.code !== 0 && !options.allowFailure) throw commandFailure(program, result);
      return result;
    },
    async putFile(path, content, mode) {
      const scratch = await mkdtemp(join(tmpdir(), 'mainworks-move-'));
      try {
        const staged = join(scratch, basename(path));
        await writeFile(staged, content, { mode });
        await exec('rsync', ['-a', '--mkpath', `--chmod=F${mode.toString(8)}`, staged, `${to}:${path}`]);
      } finally { await rm(scratch, { recursive: true, force: true }); }
    },
  };
}

/** The control-plane image a compose install's `server` service runs, read from compose.yaml; null when absent. */
function composeServerImage(composeFile: string): string | null {
  try {
    const text = readFileSync(composeFile, 'utf8');
    const match = /^\s*server:\s*\n(?:[ \t]+[^\n]*\n)*?[ \t]+image:\s*["']?([^"'\s]+)["']?/m.exec(text);
    return match?.[1] ?? null;
  } catch { return null; }
}

const firstLine = (text: string) => text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';

/** The 40-char commit a `/healthz` body reports serving: `commit`, else `revision`. */
const healthCommit = (body: unknown): string | null => {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  for (const value of [record.commit, record.revision]) {
    const sha = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return null;
};

/** Probes `healthUrl` on the target over SSH using curl (falling back to node). */
async function probeTargetHealth(
  remoteExec: (program: string, args: string[], options?: RunOptions) => Promise<CommandResult>,
  healthUrl: string,
  timeoutMs: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; output: string }> {
  const quoted = shellQuote(healthUrl);
  const script = `if command -v curl >/dev/null 2>&1; then curl -sS --max-time 5 -w '\\n%{http_code}' ${quoted}; elif command -v node >/dev/null 2>&1; then node -e 'fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(async r=>{process.stdout.write(await r.text()+"\\n"+r.status)}).catch(e=>{process.stderr.write((e&&e.message)||String(e));process.exit(1)})' ${quoted}; else echo "neither curl nor node is available on target to probe health" >&2; exit 127; fi`;
  const result = await remoteExec('sh', ['-c', script], { timeout: Math.max(timeoutMs, 10_000) });
  if (result.code !== 0) {
    const output = [result.stderr, result.stdout].map(s => s.trim()).filter(Boolean).join('\n') || `exited with ${result.code}`;
    return { ok: false, output };
  }
  const trimmed = result.stdout.trimEnd();
  const splitAt = trimmed.lastIndexOf('\n');
  const rawBody = splitAt >= 0 ? trimmed.slice(0, splitAt) : '';
  const status = Number(splitAt >= 0 ? trimmed.slice(splitAt + 1).trim() : trimmed);
  if (status !== 200) {
    return { ok: false, output: `HTTP ${Number.isFinite(status) ? status : 'unknown'}${rawBody ? `: ${firstLine(rawBody)}` : ''}` };
  }
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object') return { ok: false, output: `invalid JSON from /healthz: ${firstLine(rawBody)}` };
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, output: `invalid JSON from /healthz: ${firstLine(rawBody)}` };
  }
}

/** The move of the install whose checkout is ROOT to host TO; `into` writes the target's files under that directory instead of `TO:` over SSH. */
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
  const remoteExec = (program: string, args: string[], runOptions: RunOptions = {}): Promise<CommandResult> =>
    dependencies.transport
      ? dependencies.transport.exec(program, args, { ...runOptions, allowFailure: true })
      : capture('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', to, [program, ...args].map(shellQuote).join(' ')], { timeout: 15_000, ...runOptions });
  // GY-4293: check SSH and target prerequisites before anything is stopped (and in --plan).
  const targetRefusals: string[] = [];
  let sshOk = true;
  if (!options.into) {
    const sshProbe = await remoteExec('true', []);
    if (sshProbe.code !== 0) {
      sshOk = false;
      const detail = firstLine(sshProbe.stderr || sshProbe.stdout);
      targetRefusals.push(`SSH to ${to} failed${detail ? ` (${detail})` : ''}; verify SSH access with \`ssh ${to} true\` and rerun`);
    }
  }
  // GY-4135: write the install under whichever config home (~/.config/mainworks or ~/.config/graphyard)
  // the target's CLI looks in, and leave a symlink under the other name.
  const pair = standardConfigPair(dirname(directory));
  let targetConfigHome = dirname(directory);
  if (pair) {
    if (options.into) {
      if (existsSync(join(resolve(options.into), pair.mainworks))) targetConfigHome = pair.mainworks;
      else if (existsSync(join(resolve(options.into), pair.legacy))) targetConfigHome = pair.legacy;
    } else if (sshOk) {
      const probe = await remoteExec('test', ['-d', pair.mainworks]);
      targetConfigHome = probe.code === 0 ? pair.mainworks : pair.legacy;
    }
  }
  const targetDirectory = join(targetConfigHome, installId);
  if (!options.into && sshOk) {
    const rsyncProbe = await remoteExec('sh', ['-c', 'command -v rsync >/dev/null 2>&1']);
    if (rsyncProbe.code !== 0) {
      targetRefusals.push(`${to} is missing rsync; install rsync on ${to} (e.g. apt install rsync) and rerun`);
    }
    const dockerProbe = await remoteExec('docker', ['info']);
    if (dockerProbe.code !== 0) {
      const detail = firstLine(dockerProbe.stderr || dockerProbe.stdout);
      targetRefusals.push(`${to} cannot run Docker${detail ? ` (${detail})` : ''}; install Docker and ensure this user can run \`docker info\` on ${to}, then rerun`);
    }
    const systemdProbe = await remoteExec('systemctl', ['--user', 'show-environment']);
    if (systemdProbe.code !== 0) {
      const detail = firstLine(systemdProbe.stderr || systemdProbe.stdout);
      targetRefusals.push(`${to} has no reachable user systemd${detail ? ` (${detail})` : ''}; enable user systemd on ${to} (e.g. \`sudo loginctl enable-linger $USER\` and verify \`systemctl --user show-environment\`) and rerun`);
    }
    const writableCheck = `p=${shellQuote(targetDirectory)}; while [ ! -e "$p" ] && [ ! -L "$p" ]; do parent=$(dirname "$p"); [ "$parent" = "$p" ] && break; p=$parent; done; [ -d "$p" ] && [ -w "$p" ] && [ -x "$p" ]`;
    const writableProbe = await remoteExec('sh', ['-c', writableCheck]);
    if (writableProbe.code !== 0) {
      targetRefusals.push(`${to} cannot write the install directory ${targetDirectory}; create or grant write permission on ${targetDirectory} (or its parent) on ${to}, then rerun`);
    }
  }
  const otherConfigHome = pair ? (targetConfigHome === pair.mainworks ? pair.legacy : pair.mainworks) : null;
  const otherDirectory = otherConfigHome ? join(otherConfigHome, installId) : null;
  const sourceMachineDir = ownerMachineDirectory(dependencies.configHome);
  const hasMachineDir = existsSync(sourceMachineDir);
  let targetMachineDir = sourceMachineDir;
  if (hasMachineDir && pair && (sourceMachineDir === join(pair.legacy, 'machine') || sourceMachineDir === join(pair.mainworks, 'machine'))) {
    if (options.into) {
      const legacyTargetMachine = join(resolve(options.into), pair.legacy, 'machine');
      targetMachineDir = existsSync(join(legacyTargetMachine, 'hosts.json')) || existsSync(join(legacyTargetMachine, 'helper-signing-key'))
        ? join(pair.legacy, 'machine')
        : join(targetConfigHome, 'machine');
    } else if (sshOk && targetConfigHome === pair.mainworks) {
      const legacyHosts = join(pair.legacy, 'machine', 'hosts.json');
      const legacyKey = join(pair.legacy, 'machine', 'helper-signing-key');
      const legacyMachineProbe = await remoteExec('sh', ['-c', `test -f ${shellQuote(legacyHosts)} || test -f ${shellQuote(legacyKey)}`]);
      targetMachineDir = legacyMachineProbe.code === 0 ? join(pair.legacy, 'machine') : join(targetConfigHome, 'machine');
    } else {
      targetMachineDir = join(targetConfigHome, 'machine');
    }
  }
  const mapPath = (path: string) =>
    path === directory ? targetDirectory
      : path.startsWith(`${directory}/`) ? join(targetDirectory, relative(directory, path))
      : path;
  const postgres = join(directory, 'postgres'), local = existsSync(postgres);
  const existingRecord = await readInstallRecord(directory).catch(() => null);
  const serverImage = local ? null : (composeServerImage(join(directory, 'compose', 'compose.yaml')) ?? existingRecord?.deployment?.image ?? `mainworks-local:${installId}`);
  const serverImageSource = (() => {
    for (const candidate of [
      join(directory, 'deploy', 'build', '.graphyard', 'cli-published'),
      join(directory, 'deploy', 'build'),
      root,
      dirname(dirname(config.cliPath)),
    ]) {
      if (existsSync(join(candidate, 'Dockerfile'))) return mapPath(candidate);
    }
    return root;
  })();
  const volume = `graphyard-${installId}_graphyard-data`, volumeArchive = join(directory, 'graphyard-data.tar');
  const database = local ? { kind: 'directory' as const, path: postgres } : { kind: 'volume' as const, volume, archive: volumeArchive };
  // The coordinator token's directory also holds the operator tokens beside it and the loop's
  // daemon state and cursor files, none of which master.json names (~/.config/graphyard/masters).
  const credentialDirectory = dirname(config.credentialFile);
  const carried = [root, directory, ...(credentialDirectory === directory || credentialDirectory.startsWith(`${directory}/`) ? [] : [credentialDirectory])];
  const worktrees = worktreeRepositories(root, carried);
  const directories = [...carried, ...worktrees];
  let units: { master: string; deploy: string } | null = null;
  try { const recorded = readInstallUnits(root, dependencies.unitDirectory); units = { master: recorded.master, deploy: deployUnitOf(recorded) }; } catch { /* no units recorded: nothing to stop or copy */ }
  const unitDirectory = dependencies.unitDirectory ?? userUnitDirectory();
  const unitNames = [...(units ? [units.master, units.deploy] : []), ...(local ? [localUnit(installId, dirname(directory))] : [])];
  const unitFiles = unitNames.map(name => join(unitDirectory, name)).filter(file => existsSync(file));
  const files = [...directories, ...(hasMachineDir && !directories.includes(sourceMachineDir) ? [sourceMachineDir] : []), ...unitFiles];
  const credentials = [...credentialFiles(stored)].sort();
  const published = publishedSourceImages(root)?.trial ?? null;
  const trialImage = trialImagePlan({ sourceRoot: root }, published);

  const destination = (path: string) => options.into ? join(resolve(options.into), path) : `${to}:${path}`;
  const readTargetText = async (destPath: string): Promise<string | null> => {
    if (options.into) return readFile(destination(destPath), 'utf8').catch(() => null);
    if (!sshOk) return null;
    const result = await remoteExec('cat', [destPath]);
    return result.code === 0 ? result.stdout : null;
  };
  const sourceKey = join(sourceMachineDir, 'helper-signing-key');
  const targetKey = join(targetMachineDir, 'helper-signing-key');
  const sourceKeyText = hasMachineDir && existsSync(sourceKey) ? await readFile(sourceKey, 'utf8').catch(() => null) : null;
  const targetKeyText = sourceKeyText !== null ? await readTargetText(targetKey) : null;
  const targetKeyExists = sourceKeyText !== null && (targetKeyText !== null || (!!options.into && existsSync(destination(targetKey))));
  const signingKeyConflict = targetKeyExists && (targetKeyText === null || targetKeyText.trim() !== sourceKeyText!.trim());

  const api = dependencies.api ?? masterApi(config.url, await readCredentialFile(config.credentialFile));
  const { work } = await api.read('work-snapshot') as { work: { key: string; lease?: { owner: string } | null }[] };
  const state = await readDaemonState(root, config).catch(() => null);
  const workRefusals = [
    ...work.filter(item => item.lease).map(item => `${item.key} is leased to ${item.lease!.owner}`),
    ...(state?.mergeWriter.inFlight ? [`${state.mergeWriter.inFlight.key} is in a merge trial`] : []),
    ...(state?.mergeWriter.queue ?? []).map(entry => `${entry.key} is queued to merge`),
  ];
  const refusals = [
    ...targetRefusals,
    ...workRefusals,
    ...(signingKeyConflict ? [`${targetKey} on ${to} differs from ${sourceKey}; refusing to overwrite the target's helper signing key`] : []),
  ];
  const registry = await api.read('agent-registry/document') as AgentRegistry;
  const accounts = registry.accounts.filter(account => account.credential.host === from).map(account => account.name);
  // A loop unit with no unit file is not installed here, so there is nothing of it to stop.
  const loopUnitNames = (units ? [units.master, units.deploy] : []).filter(name => existsSync(join(unitDirectory, name)));
  const loopStop = loopUnitNames.map(name => ['systemctl', '--user', 'stop', name]);
  const localPlaneUnit = local ? localUnit(installId, dirname(directory)) : null;
  const planeStop = localPlaneUnit ? [['systemctl', '--user', 'stop', localPlaneUnit]] : [['docker', 'compose', '--project-directory', join(directory, 'compose'), 'stop']];
  const stop = [...loopStop, ...planeStop];
  const sourceSystemdUnits = [...loopUnitNames, ...(localPlaneUnit ? [localPlaneUnit] : [])];
  const sourceDisable = sourceSystemdUnits.map(name => ['systemctl', '--user', 'disable', name]);
  // GY-4043: the sandbox mask file (mode 000) is recreated on first launch, so it stays behind; every other file must be readable before anything changes.
  const stateName = basename(stateDirectory(root)), rootSkipped = [join(stateName, 'worktrees'), join(stateName, 'masked')], databaseFiles = [basename(postgres), basename(volumeArchive)];
  const { unreadable, skipped: specials } = scanFiles([...directories, ...(hasMachineDir ? [sourceMachineDir] : []), ...unitFiles, ...credentials], rootSkipped.map(entry => join(root, entry)));
  const skipped = specials.length ? `Left behind ${specials.length} socket, FIFO or device file${specials.length === 1 ? '' : 's'}, which nothing can copy: ${specials.join(', ')}` : null;
  const start = [
    ...(options.into ? [trialImageStartCommand(root)] : []),
    ...(local ? [] : [
      `docker volume create ${volume}`,
      `docker run --rm -v ${volume}:/data -v ${shellQuote(targetDirectory)}:/in postgres:17-alpine tar -C /data -xf /in/graphyard-data.tar`,
      `docker image inspect ${shellQuote(serverImage!)} >/dev/null 2>&1 || docker build --tag ${shellQuote(serverImage!)} ${shellQuote(serverImageSource)}`,
      `docker compose --project-directory ${shellQuote(join(targetDirectory, 'compose'))} up -d`,
    ]),
    ...(unitNames.length ? ['systemctl --user daemon-reload', `systemctl --user enable --now ${unitNames.join(' ')}`] : []),
    `cd ${root} && mainworks master status`,
  ];
  const plan = { from, to, target: options.into ? resolve(options.into) : `${to} over SSH`, database, files, worktrees, credentials, accounts, refusals, unreadable, skipped,
    trialImage: { title: trialImage.title, command: trialImage.command }, stop: stop.map(command => command.join(' ')), start };
  if (options.plan) {
    const next = !refusals.length
      ? (options.start ? `Rerun without --plan to move and start the install on ${to}` : 'Rerun without --plan to move the install')
      : workRefusals.length && !signingKeyConflict && !targetRefusals.length
        ? 'Wait until nothing is leased, trialled or queued, then rerun without --plan'
        : `Resolve the refusals above on ${to}, then rerun without --plan`;
    return { ...plan, applied: false, started: false, next };
  }
  if (refusals.length) {
    if (workRefusals.length && !signingKeyConflict && !targetRefusals.length) {
      throw new Error(`The install cannot move while work is in flight: ${refusals.join('; ')}`);
    }
    throw new Error(refusals.length === 1
      ? `The install cannot move: ${refusals[0]}`
      : `The install cannot move:\n${refusals.join('\n')}`);
  }
  if (unreadable.length) throw new Error(`Nothing was moved: the move cannot read ${unreadable.join(', ')}; make each readable or remove it, then rerun`);

  await persistLoopStateScope(masterFile, stored);
  const reason = `Install moved from ${from} to ${to}`;
  const exec = dependencies.run ?? run;
  const each = (commands: string[][]) => (async () => { for (const [program, ...args] of commands) await exec(program!, args).catch(() => {}); })();
  const stopping = dependencies.stop ?? each, starting = dependencies.start ?? each, disabling = dependencies.disable ?? each;
  /** Copies one path to the target: rsync over SSH for a real move, in process for a stand-in directory — no rsync to spawn, so the move runs anywhere (the trial image ships none). */
  const copy = (path: string, extra: { dest?: string; exclude?: string[]; mode?: number; contents?: boolean } = {}) => {
    const exclude = extra.exclude ?? [], dest = extra.dest ?? path;
    if (!options.into) return exec('rsync', ['-a', '--no-D', '--mkpath', ...exclude.flatMap(entry => ['--exclude', `/${entry}`]), ...(extra.mode !== undefined ? [`--chmod=F${extra.mode.toString(8)}`] : []), extra.contents ? `${path}/` : path, `${to}:${dest}`]);
    const targetPath = join(resolve(options.into), dest);
    return (async () => {
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
      await cp(path, targetPath, { recursive: true, verbatimSymlinks: true, filter: async (candidate: string) => !exclude.some(entry => candidate === join(path, entry)) && !special(await lstat(candidate)) });
      if (extra.mode !== undefined) await chmod(targetPath, extra.mode);
    })();
  };
  const writeTargetText = async (destPath: string, content: string, mode = 0o600) => {
    if (options.into) {
      const full = destination(destPath);
      await mkdir(dirname(full), { recursive: true, mode: 0o700 });
      await writeFile(full, content, { mode });
      await chmod(full, mode);
    } else {
      const scratch = await mkdtemp(join(tmpdir(), 'mainworks-move-'));
      try {
        const staged = join(scratch, basename(destPath));
        await writeFile(staged, content, { mode });
        await exec('rsync', ['-a', '--mkpath', `--chmod=F${mode.toString(8)}`, staged, `${to}:${destPath}`]);
      } finally { await rm(scratch, { recursive: true, force: true }); }
    }
  };
  // GY-4296: capture the moved commit before stopping the source control plane so --start can verify target /healthz reports it.
  let expectedCommit: string | null = null;
  if (options.start) {
    try {
      const response = await fetch(`${config.url.replace(/\/+$/, '')}/healthz`, { signal: AbortSignal.timeout(10_000) });
      if (response.ok) expectedCommit = healthCommit(await response.json());
    } catch { /* fall back to the moved checkout's commit */ }
    expectedCommit ??= recordedCommit(root) ?? cliCommit(root);
  }

  // The loop stops first and the control plane last: the accounts are re-pointed through the
  // control plane once every file is on the target, and only then is the database stopped and copied.
  const stopped = new Set<string[][]>(), repointed: string[] = [];
  let targetPlaneStarted = false, targetUnitsStarted = false;
  const stopNow = async (commands: string[][]) => { if (!commands.length) return; stopped.add(commands); await stopping(commands); };
  const runTargetStep = async (step: string, program: string, args: string[], runOptions: RunOptions = {}) => {
    const result = await remoteExec(program, args, runOptions);
    if (result.code !== 0) {
      const output = [result.stderr, result.stdout].map(text => text.trim()).filter(Boolean).join('\n') || `exited with ${result.code}`;
      throw new Error(`step "${step}" failed: ${output}`);
    }
    return result;
  };
  try {
    await stopNow(loopStop);
    for (const path of directories) {
      const exclude = [
        ...(path === root ? rootSkipped : path === directory ? databaseFiles : []),
        ...(hasMachineDir && sourceMachineDir.startsWith(`${path}/`) ? [relative(path, sourceMachineDir)] : []),
      ];
      await copy(path, { dest: mapPath(path), contents: true, exclude });
    }
    for (const file of unitFiles) {
      if (targetDirectory !== directory) await writeTargetText(file, (await readFile(file, 'utf8')).replaceAll(directory, targetDirectory), 0o644);
      else await copy(file);
    }
    for (const file of credentials) await copy(file, { dest: mapPath(file), mode: 0o600 });
    if (hasMachineDir) {
      // GY-4290: carry the owner machine directory (hosts.json, known_hosts, helper-signing-key, mode 0600),
      // merging hosts.json and known_hosts into any existing target machine directory so target entries stay.
      await copy(sourceMachineDir, { dest: targetMachineDir, contents: true, exclude: ['hosts.json', 'known_hosts', 'helper-signing-key'] });
      if (sourceKeyText !== null && !targetKeyExists) await copy(sourceKey, { dest: targetKey, mode: 0o600 });
      const sourceHosts = join(sourceMachineDir, 'hosts.json');
      if (existsSync(sourceHosts)) {
        const mode = (await lstat(sourceHosts)).mode & 0o777;
        const sourceText = await readFile(sourceHosts, 'utf8');
        const targetHosts = join(targetMachineDir, 'hosts.json');
        const existing = await readTargetText(targetHosts);
        const content = existing !== null
          ? `${JSON.stringify(deduplicateHostRecords([...parseHostRecords(existing), ...parseHostRecords(sourceText)]), null, 2)}\n`
          : sourceText;
        await writeTargetText(targetHosts, content, mode);
      }
      const sourceKnown = join(sourceMachineDir, 'known_hosts');
      if (existsSync(sourceKnown)) {
        const mode = (await lstat(sourceKnown)).mode & 0o777;
        const sourceText = await readFile(sourceKnown, 'utf8');
        const targetKnown = join(targetMachineDir, 'known_hosts');
        const existing = await readTargetText(targetKnown);
        const content = existing !== null
          ? (() => {
              const lines = [...new Set([...existing.split(/\r?\n/).filter(Boolean), ...sourceText.split(/\r?\n/).filter(Boolean)])];
              return lines.length ? `${lines.join('\n')}\n` : '';
            })()
          : sourceText;
        await writeTargetText(targetKnown, content, mode);
      }
    }
    // Leave a relative symlink under the alternate config folder name so paths under either name resolve.
    if (otherDirectory) {
      const linkTarget = join('..', basename(targetConfigHome), installId);
      if (options.into) {
        const linkPath = destination(otherDirectory);
        await mkdir(dirname(linkPath), { recursive: true, mode: 0o700 });
        await rm(linkPath, { recursive: true, force: true });
        await symlink(linkTarget, linkPath);
      } else {
        await exec('ssh', [to, `mkdir -p ${shellQuote(dirname(otherDirectory))} && ln -sfn ${shellQuote(linkTarget)} ${shellQuote(otherDirectory)}`]);
      }
    }
    // Register the install on the target when no install.json existed on the source, so the deploy unit finds its record.
    if (!existingRecord) {
      const now = new Date().toISOString();
      const port = (() => { try { return Number(new URL(config.url).port) || null; } catch { return null; } })();
      const record = installRecordSchema.parse({
        version: 1,
        installId,
        repository: config.repository,
        provider: local ? 'local' : 'compose',
        baseBranch: config.baseBranch,
        url: config.url,
        deployment: { local, port, image: serverImage },
        createdAt: now,
        updatedAt: now,
      });
      await writeTargetText(join(targetDirectory, 'install.json'), `${JSON.stringify(record, null, 2)}\n`, 0o600);
    }
    // hostId names the target in both files the target's CLI and loop read.
    for (const file of [masterFile, connectionFile].filter(existsSync)) {
      const rewritten = { ...JSON.parse(await readFile(file, 'utf8')), hostId: to };
      if (options.into) await atomicPrivateWrite(destination(file), rewritten);
      else {
        const scratch = await mkdtemp(join(tmpdir(), 'mainworks-move-'));
        try {
          const staged = join(scratch, basename(file));
          await atomicPrivateWrite(staged, rewritten);
          await exec('rsync', ['-a', '--mkpath', '--chmod=F600', staged, `${to}:${file}`]);
        } finally { await rm(scratch, { recursive: true, force: true }); }
      }
    }
    // A direct move provisions on the target; a stand-in move leaves this to its saved start commands.
    if (!options.into) await provisionTrialImage({ transport: dependencies.transport ?? targetTransport(to, exec), sourceRoot: root }, published);
    for (const name of accounts) { await registryCommand(config, ['account', 'set', name, '--host', to, '--reason', reason], api); repointed.push(name); }
    await stopNow(planeStop);
    if (local) await copy(postgres, { dest: join(targetDirectory, 'postgres'), contents: true });
    else {
      await exec('docker', ['run', '--rm', '-v', `${volume}:/data`, '-v', `${directory}:/out`, 'postgres:17-alpine', 'tar', '-C', '/data', '-cf', '/out/graphyard-data.tar', '.']);
      await copy(volumeArchive, { dest: join(targetDirectory, basename(volumeArchive)) });
    }
    if (options.into) await writeFile(join(resolve(options.into), 'start.sh'), `#!/bin/sh\nset -e\n${start.join('\n')}\n`, { mode: 0o700 });
    if (options.start) {
      if (!local) {
        await runTargetStep('create database volume on target', 'docker', ['volume', 'create', volume], { timeout: 60_000 });
        await runTargetStep('restore database volume on target', 'docker', ['run', '--rm', '-v', `${volume}:/data`, '-v', `${targetDirectory}:/in`, 'postgres:17-alpine', 'tar', '-C', '/data', '-xf', '/in/graphyard-data.tar'], { timeout: 300_000 });
        await runTargetStep('prepare server image on target', 'sh', ['-c', `docker image inspect ${shellQuote(serverImage!)} >/dev/null 2>&1 || docker build --tag ${shellQuote(serverImage!)} ${shellQuote(serverImageSource)}`], { timeout: 300_000 });
        targetPlaneStarted = true;
        await runTargetStep('start control plane on target', 'docker', ['compose', '--project-directory', join(targetDirectory, 'compose'), 'up', '-d'], { timeout: 120_000 });
      }
      if (unitNames.length) {
        await runTargetStep('reload user systemd on target', 'systemctl', ['--user', 'daemon-reload'], { timeout: 60_000 });
        targetUnitsStarted = true;
        await runTargetStep('start units on target', 'systemctl', ['--user', 'start', ...unitNames], { timeout: 60_000 });
      }
      const healthUrl = `${config.url.replace(/\/+$/, '')}/healthz`;
      const timeoutMs = dependencies.healthTimeoutMs ?? 60_000;
      const intervalMs = dependencies.healthIntervalMs ?? 1_000;
      const deadline = Date.now() + timeoutMs;
      let healthy = false, lastOutput = '';
      while (true) {
        const probe = await probeTargetHealth(remoteExec, healthUrl, Math.min(10_000, Math.max(1_000, deadline - Date.now())));
        if (probe.ok) {
          const body = probe.body;
          if (body.ok !== true || body.healthy === false) {
            const causes = Array.isArray(body.causes) && body.causes.length ? `: ${body.causes.join('; ')}` : '';
            lastOutput = `target /healthz reported unhealthy${causes}`;
          } else if (expectedCommit) {
            const got = healthCommit(body);
            if (got === expectedCommit) { healthy = true; break; }
            lastOutput = got
              ? `target /healthz reported commit ${got.slice(0, 12)}, expected ${expectedCommit.slice(0, 12)}`
              : `target /healthz did not report commit ${expectedCommit.slice(0, 12)}`;
          } else {
            healthy = true;
            break;
          }
        } else {
          lastOutput = probe.output;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise(wait => setTimeout(wait, Math.min(intervalMs, remaining)));
      }
      if (!healthy) {
        throw new Error(`step "wait for target health" failed: ${lastOutput || 'no answer within bound'}`);
      }
      if (unitNames.length) {
        await runTargetStep('enable units on target', 'systemctl', ['--user', 'enable', ...unitNames], { timeout: 60_000 });
      }
    }
  } catch (error) {
    const undone: string[] = [];
    try {
      // Stop anything started on the target before restarting the source, so only one host runs at a time.
      if (targetUnitsStarted && unitNames.length) {
        const stopRes = await remoteExec('systemctl', ['--user', 'stop', ...unitNames], { timeout: 60_000 });
        if (stopRes.code !== 0) throw commandFailure('systemctl', stopRes);
        undone.push(`stopped ${unitNames.join(', ')} on ${to}`);
      }
      if (targetPlaneStarted && !local) {
        const stopRes = await remoteExec('docker', ['compose', '--project-directory', join(targetDirectory, 'compose'), 'stop'], { timeout: 60_000 });
        if (stopRes.code !== 0) throw commandFailure('docker', stopRes);
        undone.push(`stopped the control plane on ${to}`);
      }
      // The control plane first, so the accounts can be pointed back before the loop dispatches again.
      const restart = async (commands: string[][], what: string) => {
        if (!stopped.has(commands)) return;
        await starting(commands.map(([program, ...args]) => [program!, ...args.map(word => word === 'stop' ? 'start' : word)]));
        undone.push(`started ${what} again`);
      };
      await restart(planeStop, 'the control plane');
      if (repointed.length) {
        // The restarted control plane may take a moment to answer.
        for (let attempt = 1; ; attempt++) {
          try { for (const name of repointed) await registryCommand(config, ['account', 'set', name, '--host', from, '--reason', `Install move to ${to} failed`], api); break; }
          catch (retry) { if (attempt >= 30) throw retry; await new Promise(wait => setTimeout(wait, 1000)); }
        }
        undone.push(`${repointed.join(', ')} point at ${from} again`);
      }
      await restart(loopStop, loopStop.map(command => command.at(-1)).join(', '));
    } catch (undo) {
      throw new Error(`The move to ${to} failed (${(error as Error).message}) and could not be fully undone (${(undo as Error).message})${undone.length ? `; it ${undone.join('; ')}` : ''}`);
    }
    throw new Error(`The move to ${to} failed: ${(error as Error).message}. Undone: ${undone.length ? undone.join('; ') : 'nothing had changed'}; the install still runs on ${from}`);
  }
  if (options.start) {
    // GY-4299: target is confirmed healthy and enabled; disable source units so a reboot stays off.
    const disabled: string[] = [];
    if (sourceDisable.length) {
      await disabling(sourceDisable);
      disabled.push(...sourceSystemdUnits);
    }
    if (!local) {
      const composeFile = join(directory, 'compose', 'compose.yaml');
      if (existsSync(composeFile)) {
        const current = await readFile(composeFile, 'utf8');
        const updated = current.replace(/^([ \t]*restart:[ \t]*).+$/gm, '$1no');
        if (updated !== current) await writeFile(composeFile, updated, 'utf8');
        disabled.push(`graphyard-${installId} (compose)`);
      }
    }
    const disabledSummary = disabled.length ? `; disabled on ${from}: ${disabled.join(', ')}` : '';
    return { ...plan, applied: true, started: true, disabled, ...(expectedCommit ? { commit: expectedCommit } : {}), next: `The install is running on ${to}${disabledSummary}` };
  }
  return { ...plan, applied: true, started: false, next: `On ${to}, run: ${start.join(' && ')}` };
}
