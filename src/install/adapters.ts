import { execFileSync } from 'node:child_process';
import { controlPlaneWeight } from '../session-share.js';
import { imageLock, withHostLock } from '../host-lock.js';
import { fingerprint, Vault } from './secrets.js';
import { SERVER_CONTAINER_UID, shellQuote, type Transport } from './transport.js';
import { SERVER_PORT, type EnvValue, type PlanAction, type PreflightItem, type Provider } from './types.js';
import { checkoutRelease, publishedImages } from '../release.js';
import { localAdapter } from './local.js';
import { provisionTrialAppArmor, provisionTrialImage, trialAppArmorPlan, trialImagePlan } from './trial-image.js';
import { setting } from '../setting.js';
import { timedPull } from './image-pulls.js';
import { retryImagePipe } from './image-build.js';

/** GY-3438: Docker's cpu_shares for the server and database: CPUWeight 1000 (controlPlaneWeight) under cgroup v2 (weight = 1 + (shares - 2) * 9999 / 262142), above every trial container's default. */
const composeCpuShares = Math.ceil((controlPlaneWeight - 1) * 262142 / 9999) + 2;

export interface AdapterContext {
  provider: Provider;
  repository: string;
  installId: string;
  service: string;
  domain: string | null;
  image: string;
  workdir: string;
  sourceRoot: string;
  repoCheckout?: string | null;
  /** The common Git directory a linked-worktree checkout points at, mounted at its own host path so `/repo/.git` resolves inside the container (GY-1675). */
  repoGitDir?: string | null;
  databasePassword: string;
  /** The loopback port a Compose install publishes; its preflight moves it off a port another process holds (GY-1509). */
  port: number;
  /** The port was given with --port: preflight refuses it when taken instead of choosing another. */
  portExplicit?: boolean;
  /** The local provider's cluster, unit and supervisor (GY-1500); absent for every other provider. */
  local?: import('./local.js').LocalSettings | null;
  /** `install --observe-only` (GY-1846): observation runs no provider command that prints variable values. */
  observeOnly?: boolean;
  wait: (ms: number) => Promise<void>;
  transport: Transport;
  fetch: typeof fetch;
  vault: Vault;
  log?: (line: string) => void;
}

export interface AdapterObservation {
  installed: boolean;
  /** The provider-side container of the deployment exists. */
  compute: boolean;
  database: boolean;
  app: boolean;
  url: string | null;
  /** Variable name to a comparable, never-secret marker: plain value, or `sha:<fingerprint>`. */
  variables: Record<string, string>;
  /** The variable listing was read in full: `variables` is the deployment's, not empty for want of a read (GY-1416). */
  variablesObserved?: boolean;
  detail: string[];
}

/** The single provider interface: everything the installer needs to reach a healthy server. */
export interface ProviderAdapter {
  provider: Provider;
  preflight(ctx: AdapterContext): Promise<PreflightItem[]>;
  observe(ctx: AdapterContext): Promise<AdapterObservation>;
  plan(ctx: AdapterContext, observation: AdapterObservation): PlanAction[];
  provision(ctx: AdapterContext, observation: AdapterObservation): Promise<void>;
  setEnv(ctx: AdapterContext, values: EnvValue[]): Promise<void>;
  /**
   * Sets only `values` on the running deployment, keeping every other variable, and redeploys it
   * (GY-1416 `master setup --apply`); with none, it only redeploys. Absent on an adapter whose
   * `setEnv` rewrites the whole environment (a Compose bundle): there `install --apply` applies it.
   */
  applyVariables?(ctx: AdapterContext, values: EnvValue[]): Promise<void>;
  deploy(ctx: AdapterContext): Promise<void>;
  url(ctx: AdapterContext): Promise<string>;
  health(ctx: AdapterContext, url: string): Promise<boolean>;
  logs(ctx: AdapterContext, lines?: number): Promise<string>;
}

export const emptyObservation = (): AdapterObservation => ({ installed: false, compute: false, database: false, app: false, url: null, variables: {}, detail: [] });

export async function httpHealth(ctx: AdapterContext, url: string) {
  try {
    const response = await ctx.fetch(`${url.replace(/\/$/, '')}/healthz`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return false;
    return (await response.json() as any)?.ok === true;
  } catch { return false; }
}

export async function tool(ctx: AdapterContext, transport: Transport, program: string, args: string[], name: string, fix: string): Promise<PreflightItem> {
  const result = await transport.exec(program, args, { allowFailure: true, timeout: 60_000 });
  return result.code === 0
    ? { name, ok: true, detail: ctx.vault.scrub(result.stdout.trim().split('\n')[0] ?? 'available') }
    : { name, ok: false, detail: `${program} is missing or not authenticated`, fix };
}

// ---------------------------------------------------------------------------
// The Compose bundle
// ---------------------------------------------------------------------------

export interface BundleFile { path: string; content: string; mode: number; /** The `UID:GID` the transport gives the file, so the container user can read it. */ owner?: string }

/** The GitHub private key is multi-line, and an env file cannot carry it: these move it into a mounted file. */
const PRIVATE_KEY_FILE_VARIABLE = 'GITHUB_PRIVATE_KEY_FILE';
const PRIVATE_KEY_CONTAINER_PATH = '/run/graphyard/github-private-key.pem';
const PRIVATE_KEY_BUNDLE_NAME = 'github-private-key.pem';
/** The main guard's revert approver App key (GY-1352), mounted the same way as the control-plane App's. */
const REVERT_APPROVER_KEY_CONTAINER_PATH = '/run/graphyard/revert-approver-private-key.pem';
const mountedKeys = [
  { variable: 'GITHUB_PRIVATE_KEY', file: PRIVATE_KEY_FILE_VARIABLE, bundle: PRIVATE_KEY_BUNDLE_NAME, container: PRIVATE_KEY_CONTAINER_PATH },
  { variable: 'GRAPHYARD_REVERT_APPROVER_PRIVATE_KEY', file: 'GRAPHYARD_REVERT_APPROVER_PRIVATE_KEY_FILE', bundle: 'revert-approver-private-key.pem', container: REVERT_APPROVER_KEY_CONTAINER_PATH },
];
export function composeBundle(ctx: AdapterContext, values: EnvValue[]): BundleFile[] {
  // `GITHUB_PRIVATE_KEY` is a PEM that spans many lines, and docker compose reads an env file
  // as one `NAME=value` per line: every continuation line of a raw key would be refused as a
  // malformed variable name and the deploy would fail. The key is therefore written to its own
  // file, mounted into the server container read-only, and referenced through
  // `GITHUB_PRIVATE_KEY_FILE`, which the server reads natively; the revert approver's key likewise.
  const keys = mountedKeys.flatMap(mount => { const value = values.find(entry => entry.name === mount.variable && entry.value); return value ? [{ ...mount, value: value.value }] : []; });
  const environment = values
    .filter(value => !mountedKeys.some(mount => mount.variable === value.name) && !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(value.name))
    .map(value => {
      if (/[\r\n]/.test(value.value)) throw new Error(`${value.name} cannot be written to a Compose env file: its value spans multiple lines`);
      return `${value.name}=${value.value}`;
    });
  for (const key of keys) environment.push(`${key.file}=${key.container}`);
  // The container user is uid 1000; a checkout owned by another host uid makes Git refuse it as
  // dubious ownership. Derived fresh on every write, never carried over from the deployed env.
  const safeDirectories = ['/repo', ...(ctx.repoGitDir ? [ctx.repoGitDir] : [])];
  environment.push(`GIT_CONFIG_COUNT=${safeDirectories.length}`);
  safeDirectories.forEach((directory, index) => environment.push(`GIT_CONFIG_KEY_${index}=safe.directory`, `GIT_CONFIG_VALUE_${index}=${directory}`));
  const serverVolumes = [
    ...keys.map(key => `"./${key.bundle}:${key.container}:ro"`),
    ...(ctx.repoCheckout ? [`"${ctx.repoCheckout}:/repo"`] : []),
    ...(ctx.repoGitDir ? [`"${ctx.repoGitDir}:${ctx.repoGitDir}"`] : []),
    // GY-3486: the serve socket tailscaled proxies the tailnet to (up.ts), the one place Tailscale's identity header is trusted.
    `"./serve:/run/graphyard"`,
  ];
  const files: BundleFile[] = [
    { path: `${ctx.workdir}/db.env`, mode: 0o600, content: `POSTGRES_USER=graphyard\nPOSTGRES_DB=graphyard\nPOSTGRES_PASSWORD=${ctx.databasePassword}\n` },
    { path: `${ctx.workdir}/server.env`, mode: 0o600, content: `${environment.join('\n')}\n` },
    // Made by the installer before Docker would make it root's, so the server (uid 1000) can create its serve socket there.
    { path: `${ctx.workdir}/serve/.keep`, mode: 0o600, content: '' },
    { path: `${ctx.workdir}/compose.yaml`, mode: 0o644, content: `name: graphyard-${ctx.installId}
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
    cpu_shares: ${composeCpuShares}
    env_file: [db.env]
    volumes: ["graphyard-data:/var/lib/postgresql/data"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U graphyard"]
      interval: 5s
      timeout: 3s
      retries: 40
  server:
    image: ${ctx.image}
    restart: unless-stopped
    cpu_shares: ${composeCpuShares}
    env_file: [server.env]
    environment:
      GRAPHYARD_LOCAL_VIEW_PORT: "${ctx.port}"
      GRAPHYARD_SERVE_SOCKET: /run/graphyard/serve.sock
    volumes: [${serverVolumes.join(', ')}]
    depends_on:
      db: { condition: service_healthy }
    ports: ["127.0.0.1:${ctx.port}:${SERVER_PORT}"]
volumes:
  graphyard-data: {}
` },
  ];
  for (const key of keys) {
    // A bind mount keeps the host file's owner and mode, so the key must land as 0600 owned
    // by the container user itself: an installer with a different uid would leave it unreadable
    // inside the container, and the server would restart forever on EACCES. A transport that
    // cannot chown refuses the install instead of deploying a server that cannot start.
    files.push({ path: `${ctx.workdir}/${key.bundle}`, mode: 0o600, owner: `${SERVER_CONTAINER_UID}:${SERVER_CONTAINER_UID}`, content: key.value });
  }
  return files;
}

/**
 * Docker names a container's endpoint that outlived the container: a reinstall after the
 * containers and data volume were removed failed with `endpoint with name
 * mainworks-…-db-1 already exists in network mainworks-…_default` (GY-1840). Only an
 * endpoint in this project's own network is read, so another project's state is never touched.
 */
export function staleComposeEndpoints(message: string, project: string) {
  const endpoints = new Map<string, { network: string; endpoint: string }>();
  for (const match of message.matchAll(/endpoint with name (\S+?) already exists in network (\S+?)(?=[\s'":,]|$)/g)) {
    const [, endpoint, network] = match;
    if (network === `${project.toLowerCase()}_default`) endpoints.set(`${network}/${endpoint}`, { network, endpoint });
  }
  return [...endpoints.values()];
}

async function composeUp(ctx: AdapterContext, transport: Transport, pull: boolean) {
  if (pull) await transport.exec('docker', ['compose', '--project-directory', ctx.workdir, '-f', `${ctx.workdir}/compose.yaml`, 'pull', '--quiet'], { allowFailure: true, timeout: 900_000 });
  const up = () => transport.exec('docker', ['compose', '--project-directory', ctx.workdir, '-f', `${ctx.workdir}/compose.yaml`, 'up', '-d', '--remove-orphans'], { timeout: 900_000 });
  try { await up(); }
  catch (error) {
    // A stale endpoint is cleared and compose up retried once; every other failure, and a
    // second failure, is reported as compose gave it.
    const stale = staleComposeEndpoints(error instanceof Error ? error.message : String(error), `graphyard-${ctx.installId}`);
    if (!stale.length) throw error;
    for (const { network, endpoint } of stale) await transport.exec('docker', ['network', 'disconnect', '-f', network, endpoint], { allowFailure: true, timeout: 120_000 });
    await up();
  }
}

async function composeRunning(transport: Transport, ctx: AdapterContext) {
  const result = await transport.exec('docker', ['compose', '--project-directory', ctx.workdir, '-f', `${ctx.workdir}/compose.yaml`, 'ps', '--format', 'json'], { allowFailure: true, timeout: 120_000 });
  if (result.code !== 0) return { database: false, app: false };
  const rows = result.stdout.split('\n').map(line => line.trim()).filter(Boolean).flatMap(line => { try { const parsed = JSON.parse(line); return Array.isArray(parsed) ? parsed : [parsed]; } catch { return []; } });
  const running = (service: string) => rows.some((row: any) => row.Service === service && /running|healthy/i.test(String(row.State ?? row.Status ?? '')));
  return { database: running('db'), app: running('server') };
}

export async function readRemote(transport: Transport, path: string) {
  const result = await transport.exec('cat', [path], { allowFailure: true, timeout: 60_000 });
  return result.code === 0 ? result.stdout : null;
}

/** Observed env values map through the same marker, so drift compares without reading secrets. */
function markersFromEnvFile(content: string) {
  const markers: Record<string, string> = {};
  for (const line of content.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0 || line.startsWith('#')) continue;
    const name = line.slice(0, index).trim(); const value = line.slice(index + 1);
    markers[name] = variableMarker(name, value);
  }
  return markers;
}

function composeActions(ctx: AdapterContext, observation: AdapterObservation): PlanAction[] {
  return [
    { id: 'provider.provision.database', target: 'provider', title: 'Start Postgres 17 with a durable volume on this machine', state: observation.database ? 'satisfied' : 'create', command: `docker compose --project-directory ${ctx.workdir} up -d db` },
    { id: 'provider.provision.app', target: 'provider', title: `Start the Mainworks application container (${ctx.image}) on this machine${ctx.repoCheckout ? `, with ${ctx.repoCheckout} mounted at /repo` : ''}`, state: observation.app ? 'satisfied' : 'create', command: `docker compose --project-directory ${ctx.workdir} up -d server` },
  ];
}

// ---------------------------------------------------------------------------
// compose — one machine, loopback only
// ---------------------------------------------------------------------------

/** How many ports, from SERVER_PORT upward, a Compose install tries before its preflight gives up. */
export const PORT_CANDIDATES = 20;

/** Whether 127.0.0.1:PORT can be bound on the transport's machine: a listener opened and closed again. */
async function loopbackPortFree(transport: Transport, port: number) {
  const probe = `require('net').createServer().once('error',()=>process.exit(1)).listen(${port},'127.0.0.1',function(){this.close()})`;
  return (await transport.exec(process.execPath, ['-e', probe], { allowFailure: true, timeout: 30_000 })).code === 0;
}

/** The loopback port an existing Compose bundle publishes the server on, or null. */
export const publishedPort = (bundle: string | null) => {
  const match = bundle && new RegExp(`127\\.0\\.0\\.1:(\\d+):${SERVER_PORT}`).exec(bundle);
  return match ? Number(match[1]) : null;
};

/**
 * GY-1509: the port a Compose install publishes must be free, or be this install's own running
 * server. A taken port the operator did not choose moves to the first free one from SERVER_PORT
 * upward (PORT_CANDIDATES tried); ctx.port then carries it to the bundle, the URL and the record.
 */
async function composePort(ctx: AdapterContext): Promise<PreflightItem> {
  const name = 'Server port';
  // The bundle a previous apply wrote is this install's state too: a run whose record predates the
  // port keeps the one its server already publishes.
  const published = publishedPort(await readRemote(ctx.transport, `${ctx.workdir}/compose.yaml`));
  if (!ctx.portExplicit && published) ctx.port = published;
  if (published === ctx.port && (await composeRunning(ctx.transport, ctx)).app) return { name, ok: true, detail: `127.0.0.1:${ctx.port} serves this installation` };
  if (await loopbackPortFree(ctx.transport, ctx.port)) return { name, ok: true, detail: `127.0.0.1:${ctx.port} is free` };
  const taken = ctx.port;
  if (ctx.portExplicit) return { name, ok: false, detail: `127.0.0.1:${taken} is taken by another process`, fix: 'Rerun with a free --port N, or without --port to let the installer choose one' };
  for (let port = SERVER_PORT; port < SERVER_PORT + PORT_CANDIDATES; port++) {
    if (port === taken || !await loopbackPortFree(ctx.transport, port)) continue;
    ctx.port = port;
    return { name, ok: true, detail: `127.0.0.1:${taken} is taken by another process; this installation publishes 127.0.0.1:${port}` };
  }
  return { name, ok: false, detail: `127.0.0.1:${SERVER_PORT}-${SERVER_PORT + PORT_CANDIDATES - 1} are all taken`, fix: 'Free one of those ports, or rerun with a free --port N' };
}

/** True when a checkout's tracked or unignored files differ from its HEAD. */
function sourceTreeDirty(root: string, run: (command: string, args: string[]) => string = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })): boolean {
  try { return run('git', ['-C', root, 'status', '--porcelain', '--untracked-files=normal']).trim() !== ''; }
  catch { return true; }
}

/**
 * The stamp a locally built image carries: the source checkout's release and commit. Without it
 * the Dockerfile's `0.0.0-dev`/`unknown` defaults win and /healthz reports `unreleased unknown`,
 * as the upgrade gate's compose install did after `mainworks upgrade` rebuilt its image (GY-1977).
 * A checkout with changes HEAD does not hold gets no stamp: its bytes are not HEAD's release.
 */
function imageBuildArgs(sourceRoot: string, dirty = sourceTreeDirty) {
  // A deploy that names both stamp values vouches the commit it moved onto (GY-2167): they are the
  // build args verbatim, so the tree's untracked files or a failed git read under load cannot
  // leave the image unstamped and /healthz reporting `unreleased unknown` instead of the commit.
  const named = setting('VERSION')?.trim(), revision = setting('BUILD_REVISION')?.trim();
  if (named && revision) return ['--build-arg', `GRAPHYARD_VERSION=${named}`, '--build-arg', `GRAPHYARD_BUILD_REVISION=${revision}`];
  if (dirty(sourceRoot)) return [];
  const release = checkoutRelease(sourceRoot, revision || 'unknown');
  return ['--build-arg', `GRAPHYARD_VERSION=${release.version}`, '--build-arg', `GRAPHYARD_BUILD_REVISION=${release.revision}`];
}

/**
 * GY-3214: the images Mainworks published for the source checkout's commit, which an install pulls
 * instead of building — the release a deploy vouches (GY-2167), else a clean checkout's HEAD. Null
 * for a checkout with changes HEAD does not hold, whose bytes no published image has, and for a
 * commit released under a date version: the published image is stamped `unreleased <sha>`, and the
 * server must report the release it is deployed as.
 */
export function publishedSourceImages(sourceRoot: string, dirty = sourceTreeDirty) {
  const version = setting('VERSION')?.trim(), revision = setting('BUILD_REVISION')?.trim();
  const release = version && revision ? { version, revision } : dirty(sourceRoot) ? null : checkoutRelease(sourceRoot);
  return release && /^[0-9a-f]{40}$/.test(release.revision) && release.version === `unreleased ${release.revision.slice(0, 12)}` ? publishedImages(release.revision) : null;
}

/** GY-4388: builds or pulls a compose install's server image (and trial image) under the host image lock, logging each sub-step. */
export async function provisionComposeImage(ctx: Pick<AdapterContext, 'image' | 'sourceRoot' | 'transport' | 'log'>, options: { noCache?: boolean; timeoutMs?: number } = {}) {
  const log = ctx.log ?? (() => {});
  log(`Checking image ${ctx.image}`);
  if (/:[0-9a-f]{12}$/.test(ctx.image) && (await ctx.transport.exec('docker', ['image', 'inspect', ctx.image], { allowFailure: true })).code === 0) return;
  const published = publishedSourceImages(ctx.sourceRoot);
  log('Provisioning trial image');
  await provisionTrialImage(ctx, published?.trial ?? null);
  if (published) {
    log(`Pulling image ${published.server}`);
    if (await timedPull(ctx.transport, published.server)) {
      // The install keeps naming, pruning and rolling back its own tag; the registry's name is dropped, the layers stay.
      await ctx.transport.exec('docker', ['tag', published.server, ctx.image]);
      await ctx.transport.exec('docker', ['image', 'rm', published.server], { allowFailure: true });
      return;
    }
  }
  log(`Building image ${ctx.image}`);
  await retryImagePipe(() => ctx.transport.exec('docker', ['build', ...((options.noCache || process.env.MAINWORKS_BUILD_NO_CACHE === '1') ? ['--no-cache'] : []), ...imageBuildArgs(ctx.sourceRoot), '--tag', ctx.image, ctx.sourceRoot], { timeout: options.timeoutMs ?? 600_000 }));
}

export const composeAdapter: ProviderAdapter = {
  provider: 'compose',
  async preflight(ctx) {
    const items = [
      await tool(ctx, ctx.transport, 'docker', ['version', '--format', '{{.Server.Version}}'], 'Docker Engine', 'Install Docker Engine: https://docs.docker.com/engine/install/; run sudo systemctl start docker, then rerun the installer'),
      await tool(ctx, ctx.transport, 'docker', ['compose', 'version', '--short'], 'Docker Compose', 'Install the Docker Compose plugin: https://docs.docker.com/compose/install/linux/; check docker compose version, then rerun the installer'),
    ];
    if (items.every(item => item.ok)) items.push(await composePort(ctx));
    return items;
  },
  async observe(ctx) {
    const observation = emptyObservation();
    const environment = await readRemote(ctx.transport, `${ctx.workdir}/server.env`);
    if (environment === null) return observation;
    observation.installed = true;
    observation.variables = markersFromEnvFile(environment); observation.variablesObserved = true;
    const state = await composeRunning(ctx.transport, ctx);
    observation.database = state.database; observation.app = state.app;
    observation.url = state.app ? `http://127.0.0.1:${ctx.port}` : null;
    return observation;
  },
  plan(ctx, observation) {
    const published = publishedSourceImages(ctx.sourceRoot), build = ['docker build', ...imageBuildArgs(ctx.sourceRoot).map(arg => /\s/.test(arg) ? shellQuote(arg) : arg), '--tag', ctx.image, ctx.sourceRoot].join(' ');
    return [
      trialImagePlan(ctx, published?.trial ?? null),
      ...trialAppArmorPlan(),
      published
        ? { id: 'provider.image', target: 'provider', title: `Pull the Mainworks image ${published.server} as ${ctx.image}, or build it from ${ctx.sourceRoot} when it is not published`, state: 'update', command: `docker image pull ${published.server} && docker tag ${published.server} ${ctx.image} || ${build}` }
        : { id: 'provider.image', target: 'provider', title: `Build the Mainworks image ${ctx.image} from ${ctx.sourceRoot}`, state: 'update', command: build },
      ...composeActions(ctx, observation),
    ];
  },
  // GY-3710/GY-3718/GY-4388: AppArmor and already-built commit images skip the host image lock; builds hold it only for image work and log each sub-step.
  async provision(ctx) {
    const log = ctx.log ?? (() => {});
    log('Provisioning trial AppArmor profile');
    await provisionTrialAppArmor(ctx);
    if (/:[0-9a-f]{12}$/.test(ctx.image) && (await ctx.transport.exec('docker', ['image', 'inspect', ctx.image], { allowFailure: true })).code === 0) {
      log(`Image ${ctx.image} already present`);
      return;
    }
    await withHostLock(imageLock, () => provisionComposeImage(ctx), {
      holder: `${ctx.repository}'s image build`,
      onWait: holder => log(`Waits for ${holder} to finish`),
    });
  },
  async setEnv(ctx, values) {
    for (const file of composeBundle(ctx, values)) await ctx.transport.putFile(file.path, file.content, file.mode, file.owner);
  },
  async deploy(ctx) { await composeUp(ctx, ctx.transport, false); },
  async url(ctx) { return `http://127.0.0.1:${ctx.port}`; },
  health: httpHealth,
  async logs(ctx, lines = 100) {
    const result = await ctx.transport.exec('docker', ['compose', '--project-directory', ctx.workdir, '-f', `${ctx.workdir}/compose.yaml`, 'logs', '--tail', String(lines), 'server'], { allowFailure: true, timeout: 120_000 });
    return ctx.vault.scrub(result.stdout || result.stderr);
  },
};

/**
 * Variables whose values are credentials: never echoed, only compared by fingerprint. `DATABASE_URL`
 * is a connection string with a password, and a password must never reach the plan.
 */
const secretVariableNames = new Set(['GRAPHYARD_PRINCIPALS', 'GITHUB_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET', 'GRAPHYARD_REVERT_APPROVER_PRIVATE_KEY', 'DATABASE_URL']);
export const carriesCredential = (name: string) => secretVariableNames.has(name);
export const variableMarker = (name: string, value: string) => carriesCredential(name) ? `sha:${fingerprint(value)}` : value;

// ---------------------------------------------------------------------------
// The database bound from disk headroom (GY-4491)
// ---------------------------------------------------------------------------

/** GY-4491: the most a database bound is ever sized at, however much the volume has free. */
export const databaseBoundMaxBytes = 100e9;
export interface DatabaseBound { bytes: number; reason: string }

/** Free bytes as `df -Pk` reports them for one path: the Available column (1 KiB blocks) of its line; null when unreadable. */
export function dfFreeBytes(stdout: string): number | null {
  const columns = stdout.trim().split('\n').at(-1)?.trim().split(/\s+/) ?? [];
  const capacity = columns.findIndex((column, index) => index >= 4 && /^(?:\d+%|-)$/.test(column));
  const available = Number(capacity >= 4 ? columns[capacity - 1] : NaN);
  return Number.isFinite(available) && available > 0 ? available * 1024 : null;
}
/** `sh -c` words that leave PATH's first existing ancestor in `$p`. */
const existingAncestor = (path: string) => `p=${shellQuote(path)}; while [ ! -e "$p" ] && [ ! -L "$p" ]; do parent=$(dirname "$p"); [ "$parent" = "$p" ] && break; p=$parent; done; `;

/**
 * GY-4491: the database volume's free space — the filesystem Docker keeps a Compose install's named
 * volume on (its data root), or the one the local provider's cluster directory will live on — as `df`
 * reports it on the path's first existing ancestor. Null when it cannot be read: the default bound stands.
 */
export async function databaseVolumeFreeBytes(ctx: Pick<AdapterContext, 'provider' | 'local' | 'transport'>): Promise<{ path: string; freeBytes: number } | null> {
  const path = ctx.provider === 'compose'
    ? (await ctx.transport.exec('docker', ['info', '--format', '{{.DockerRootDir}}'], { allowFailure: true, timeout: 30_000 })).stdout.trim()
    : ctx.local?.paths.postgres;
  if (!path) return null;
  const result = await ctx.transport.exec('sh', ['-c', `${existingAncestor(path)}df -Pk "$p"`], { allowFailure: true, timeout: 30_000 });
  const freeBytes = result.code === 0 ? dfFreeBytes(result.stdout) : null;
  return freeBytes === null ? null : { path, freeBytes };
}

/**
 * GY-4491: the database bound from the volume's headroom — half of its free space in whole GB, never
 * more than `databaseBoundMaxBytes` — and the one line saying how it was chosen. The free space is
 * rounded down to whole GB so an unchanged disk plans the same bound on every rerun.
 */
export function databaseBoundFromHeadroom(volume: { path: string; freeBytes: number } | null): DatabaseBound | null {
  if (!volume) return null;
  const freeBytes = Math.floor(volume.freeBytes / 1e9) * 1e9;
  if (!freeBytes) return null;
  const gb = (bytes: number) => `${Number((bytes / 1e9).toFixed(1))} GB`;
  const bytes = Math.min(freeBytes / 2, databaseBoundMaxBytes);
  return { bytes, reason: bytes < freeBytes / 2 ? `the ${gb(databaseBoundMaxBytes)} maximum; ${gb(freeBytes)} free on ${volume.path} at install` : `half of the ${gb(freeBytes)} free on ${volume.path} at install` };
}

// Looked up when called: local.ts imports this module, so a record entry would read it before it is defined.
export const adapterFor = (provider: Provider): ProviderAdapter => provider === 'local' ? localAdapter : composeAdapter;
