// Concern: the Compose adapter of an item's local preview (GY-1903) — one isolated, bounded Compose project per preview, its pages published, and every container, volume and network removed after it.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { previewSiteByteLimit, previewSiteFileLimit, previewSitePathSchema, type PreviewSiteFile } from './project-previews.js';
import { allowedCpus } from './reserved-cpus.js';
import { processPidNamespace, processStartTicks, tempOwnerGone, tempOwnerJudgeable, tmpReclaimMinAgeMs, type TempOwner } from './tmp-reclaim.js';
import { imageLock, withHostLock } from './host-lock.js';
import { setting } from './setting.js';

// ---------------------------------------------------------------------------
// A declared Compose application (project-applications.ts) is previewed as its own Compose project:
// `graphyard-preview-KEY-ID`, so its containers, network and named volumes — the application's
// state and database — are fresh and unique to the item and the preview, never shared with another
// preview or the host's own stack. The repository's file is resolved by `docker compose config` in
// the preview's credential-free environment (never the checkout's .env), its env files left unread until their paths are checked (`composeMountProblems`), and rewritten
// (`composePreviewConfig`): every host port removed and the HTTP service published on an ephemeral
// loopback port only, CPU, memory and process count bounded, the preview's identity given to every
// service, and each container and network labelled with this process as its owner. `close` removes
// the project with its volumes and networks; `sweepComposePreviews` removes any whose owner is gone.
// ---------------------------------------------------------------------------

/** Every preview's Compose project name starts so; nothing else on the host is ever removed. */
export const composeProjectPrefix = 'graphyard-preview-';
/** The label naming the process that owns a preview's containers and networks (a TempOwner, as JSON). */
export const composeOwnerLabel = 'graphyard.preview.owner';
/**
 * GY-3679: the one label every image a preview builds carries. Its value never changes between
 * runs, so a second build of the same commit finds every layer cached; teardown keeps the images
 * and `sweepComposePreviews` removes those older than `composeImageKeepHours`.
 */
export const composeImageLabel = 'graphyard.preview.image';
export const composeImageKeepHours = 24;
/** The labels a preview's build adds to the file's own: nothing that names the run, its project or its owner. */
export const composeBuildLabels = (declared: Record<string, unknown> = {}): Record<string, unknown> => ({ ...declared, [composeImageLabel]: 'kept' });
/** How a preview's project is taken down: its containers, volumes and networks go; its images stay for the next build's cache. */
export const composeDownArgs = (project: string) => ['compose', '-p', project, 'down', '--volumes', '--remove-orphans', '--timeout', '5'];
/** A preview's Compose project: the item's key and the preview's id, lower-cased as Compose requires. */
export const composeProjectName = (key: string, id: string) => `${composeProjectPrefix}${key.toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${id.slice(0, 8).toLowerCase()}`;

/** How far one Compose preview reaches: per container, and in count and lifetime across the host. */
export interface ComposeBounds { cpus: number; memoryMb: number; pids: number; lifetimeMs: number; concurrent: number; services: number }
const bounded = (value: string | undefined, fallback: number, min: number, max: number) => {
  const parsed = Number(value);
  return value?.trim() && Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};
/**
 * The bounds the loop's environment configures, each clamped to a sane range: GRAPHYARD_PREVIEW_CPUS
 * (default 1), GRAPHYARD_PREVIEW_MEMORY_MB (512) and GRAPHYARD_PREVIEW_PIDS (256) per container,
 * GRAPHYARD_PREVIEW_LIFETIME_MINUTES (720) a running preview lasts, GRAPHYARD_PREVIEW_COMPOSE_LIMIT
 * (4) Compose previews served at once, and GRAPHYARD_PREVIEW_SERVICES (16) services, so containers, one preview declares.
 */
export const composeBounds = (env: NodeJS.ProcessEnv = process.env): ComposeBounds => ({
  cpus: bounded(setting('PREVIEW_CPUS', env), 1, 0.1, 16), memoryMb: Math.round(bounded(setting('PREVIEW_MEMORY_MB', env), 512, 32, 65536)),
  pids: Math.round(bounded(setting('PREVIEW_PIDS', env), 256, 16, 32768)), lifetimeMs: bounded(setting('PREVIEW_LIFETIME_MINUTES', env), 720, 1, 10080) * 60_000,
  concurrent: Math.round(bounded(setting('PREVIEW_COMPOSE_LIMIT', env), 4, 1, 32)), services: Math.round(bounded(setting('PREVIEW_SERVICES', env), 16, 1, 64)),
});

/** Runs `docker ARGS`, answering stdout; rejects naming stderr. */
export type Docker = (args: string[], options: { env: Record<string, string>; cwd?: string; signal?: AbortSignal; timeoutMs: number }) => Promise<string>;
export const defaultDocker: Docker = (args, options) => new Promise((accept, refuse) => {
  execFile('docker', args, { env: options.env, cwd: options.cwd, signal: options.signal, timeout: options.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) refuse(new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${(String(stderr).trim().split('\n').slice(-3).join(' ') || error.message).slice(0, 600)}`));
    else accept(String(stdout));
  });
});
/** What the docker client itself needs beyond the preview's environment: where the daemon is. */
export const dockerEnvironment = (environment: Record<string, string>, host: NodeJS.ProcessEnv = process.env): Record<string, string> =>
  ({ ...environment, ...(host.DOCKER_HOST ? { DOCKER_HOST: host.DOCKER_HOST } : {}) });

type Json = Record<string, any>;
/** `path` with every symbolic link in it followed, as the daemon follows them; a part that does not exist yet is kept as written. */
const followed = (path: string): string => {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try { return join(realpathSync(at), ...rest); } catch { if (dirname(at) === at) return path; rest.unshift(basename(at)); }
  }
};
const insideCheckout = (path: string, checkout: string) => {
  const root = followed(resolve(checkout)), real = followed(path);
  return real === root || real.startsWith(root + sep);
};

/**
 * Why the resolved Compose configuration cannot be previewed, one sentence each: a bind mount, build
 * context, env or secret file outside the change's checkout once its symbolic links are followed (a
 * host credential path such as ~/.ssh or the Docker socket), a privileged or host-namespace service,
 * build or lifecycle hook, build entitlements, an exported or host-read build cache, added
 * capabilities, devices or device rules, the engine's API socket, another container's volumes or
 * links, an external network, volume, secret or config (shared with something outside the preview),
 * or no `service` to serve.
 */
function composeMountProblems(config: Json, checkout: string, service: string): string[] {
  const problems: string[] = [], root = followed(resolve(checkout));
  const inside = (path: unknown) => { if (typeof path !== 'string') return false; const real = followed(resolve(root, path)); return real === root || real.startsWith(`${root}${sep}`); };
  const services: Json = config.services ?? {};
  if (!services[service]) problems.push(`the Compose file declares no service "${service}" to serve`);
  for (const [name, entry] of Object.entries<Json>(services)) {
    for (const volume of entry.volumes ?? []) if (volume?.type === 'bind' && !inside(volume.source)) problems.push(`service ${name} mounts the host path ${volume.source}, outside the change's checkout`);
    for (const volume of entry.volumes ?? []) if (volume?.type !== 'bind' && volume?.type !== 'volume' && volume?.type !== 'tmpfs') problems.push(`service ${name} mounts a ${volume?.type} volume`);
    const context = typeof entry.build === 'string' ? entry.build : entry.build?.context;
    if (context !== undefined && !inside(context)) problems.push(`service ${name} builds from ${context}, outside the change's checkout`);
    for (const extra of Object.values<unknown>(entry.build?.additional_contexts ?? {})) if (typeof extra === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(extra) && !inside(resolve(root, context ?? '.', extra))) problems.push(`service ${name} builds with ${extra}, outside the change's checkout`);
    if (entry.build?.ssh) problems.push(`service ${name} builds with the host's SSH agent`);
    if (entry.build?.privileged) problems.push(`service ${name} builds privileged`);
    if (entry.build?.entitlements?.length) problems.push(`service ${name} builds with the entitlements ${entry.build.entitlements.join(', ')}`);
    if (entry.build?.cache_to?.length) problems.push(`service ${name} exports its build cache`);
    for (const from of entry.build?.cache_from ?? []) if (/(^|,)\s*type=local\b/.test(String(from))) problems.push(`service ${name} reads a build cache from the host (${from})`);
    for (const hook of [...(entry.post_start ?? []), ...(entry.pre_stop ?? [])]) if (hook?.privileged) problems.push(`service ${name} runs a privileged lifecycle hook`);
    for (const file of [entry.env_file ?? []].flat()) if (!inside(typeof file === 'string' ? file : file?.path)) problems.push(`service ${name} reads the env file ${typeof file === 'string' ? file : file?.path}, outside the change's checkout`);
    if (entry.privileged) problems.push(`service ${name} is privileged`);
    for (const key of ['network_mode', 'pid', 'ipc', 'userns_mode', 'uts', 'cgroup']) if (typeof entry[key] === 'string' && /^(host|container:|service:)/.test(entry[key])) problems.push(`service ${name} shares the ${entry[key]} ${key}`);
    if (entry.cap_add?.length) problems.push(`service ${name} adds capabilities ${entry.cap_add.join(', ')}`);
    if (entry.devices?.length) problems.push(`service ${name} maps host devices`);
    if (entry.device_cgroup_rules?.length) problems.push(`service ${name} sets device cgroup rules`);
    if (entry.use_api_socket) problems.push(`service ${name} asks for the Docker engine's API socket`);
    for (const source of entry.volumes_from ?? []) if (typeof source === 'string' && source.startsWith('container:')) problems.push(`service ${name} takes the volumes of the container ${source.slice(10)}, outside the preview`);
    if (entry.external_links?.length) problems.push(`service ${name} links containers outside the preview`);
    for (const option of entry.security_opt ?? []) if (/unconfined|label[:=]disable/i.test(String(option))) problems.push(`service ${name} disables its confinement (${option})`);
  }
  for (const [kind, entries] of [['network', config.networks], ['volume', config.volumes]] as const) {
    for (const [name, entry] of Object.entries<Json>(entries ?? {})) {
      if (entry?.external) problems.push(`the ${kind} ${name} is external, shared with something outside the preview`);
      if (kind === 'volume' && entry?.driver_opts?.device && !inside(entry.driver_opts.device)) problems.push(`the volume ${name} binds the host path ${entry.driver_opts.device}`);
    }
  }
  for (const [kind, entries] of [['secret', config.secrets], ['config', config.configs]] as const) {
    for (const [name, entry] of Object.entries<Json>(entries ?? {})) {
      if (entry?.external) problems.push(`the ${kind} ${name} is external, shared with something outside the preview`);
      if (entry?.environment) problems.push(`the ${kind} ${name} is read from the environment`);
      if (entry?.file && !inside(entry.file)) problems.push(`the ${kind} ${name} reads ${entry.file}, outside the change's checkout`);
    }
  }
  return problems;
}

/**
 * The configuration the preview runs: the resolved one under `project`, with no container name or
 * host port of its own (so two previews never collide), only `service`'s `port` published on an
 * ephemeral loopback port, each service one container (no `scale` or replicas) bounded (`bounds`), unable to gain privileges, not
 * restarted, given the preview's `variables`, and each container and network labelled with `owner`. GY-4006: on a host that
 * reserves CPUs for another project, each container runs on the rest, whatever its file declares.
 */
export function composePreviewConfig(config: Json, options: { project: string; service: string; port: number; bounds: ComposeBounds; variables: Record<string, string>; owner: TempOwner; publish?: boolean }): Json {
  const labels = { [composeOwnerLabel]: JSON.stringify(options.owner) }, cpuset = allowedCpus();
  const services = Object.fromEntries(Object.entries<Json>(config.services ?? {}).map(([name, entry]) => {
    const { container_name: _name, ports: _ports, cpus: _cpus, mem_limit: _memory, memswap_limit: _swap, pids_limit: _pids, restart: _restart, scale: _scale, deploy, ...rest } = entry;
    const { resources: _resources, restart_policy: _policy, replicas: _replicas, ...placement } = deploy ?? {};
    // A built image is the preview's own by name: it never retags a host image.
    const build = typeof entry.build === 'string' ? { context: entry.build } : entry.build;
    const built = build ? { image: `${options.project}-${name}`, build: { ...build, labels: composeBuildLabels(keyed(build.labels)) } } : {};
    return [name, {
      ...rest, ...built, ...(Object.keys(placement).length ? { deploy: placement } : {}), ...(cpuset ? { cpuset } : {}),
      cpus: options.bounds.cpus, mem_limit: `${options.bounds.memoryMb}m`, memswap_limit: `${options.bounds.memoryMb}m`, pids_limit: options.bounds.pids, restart: 'no',
      security_opt: [...new Set([...(entry.security_opt ?? []), 'no-new-privileges:true'])],
      environment: { ...keyed(entry.environment), ...options.variables },
      labels: { ...keyed(entry.labels), ...labels },
      ...(name === options.service && options.publish !== false ? { ports: [{ target: options.port, host_ip: '127.0.0.1', protocol: 'tcp' }] } : {}),
    }];
  }));
  const networks = Object.fromEntries(Object.entries<Json>(config.networks ?? { default: {} }).map(([name, entry]) => [name, { ...entry, name: `${options.project}_${name}`, labels: { ...(entry?.labels ?? {}), ...labels } }]));
  const volumes = Object.fromEntries(Object.entries<Json>(config.volumes ?? {}).map(([name, entry]) => [name, { ...entry, name: `${options.project}_${name}` }]));
  return { ...config, name: options.project, services, networks, volumes };
}

/** A Compose mapping written either as `KEY=VALUE` entries or as an object, as an object. */
const keyed = (value: unknown): Record<string, unknown> => Array.isArray(value)
  ? Object.fromEntries(value.map((pair: string) => [String(pair).split('=')[0], String(pair).split('=').slice(1).join('=')])) : (value as Record<string, unknown>) ?? {};

/**
 * Why the Compose file at `file` cannot be handed to Compose at all: a path outside the checkout, or
 * an `include` or `extends`, which Compose expands from other files — anywhere on the host — before
 * any resolved configuration can be checked. Read as text before Compose reads it, so it fails closed:
 * the words anywhere (or a YAML escape that could spell them) refuse the file.
 */
async function composeSourceProblems(checkout: string, file: string, isolatedTrial = false): Promise<string[]> {
  const root = followed(resolve(checkout)), real = followed(resolve(root, file));
  if (real !== root && !real.startsWith(`${root}${sep}`)) return [`the Compose file ${file} is outside the change's checkout`];
  const text = await readFile(real, 'utf8');
  const problems: string[] = [];
  if (isolatedTrial && /\blabel_file\b/.test(text)) problems.push(`the Compose file ${file} declares label files, which Compose reads before isolation checks`);
  if (/\b(?:include|extends)\b/.test(text)) problems.push(`the Compose file ${file} includes or extends other Compose files, which Compose reads before the preview can check where they are; inline them`);
  if (/\\[xuU]/.test(text)) problems.push(`the Compose file ${file} writes a character by an escape, which could spell a key the preview cannot check`);
  return problems;
}

/** This process, as the owner label records it. */
const currentOwner = (now = Date.now()): TempOwner => ({ pid: process.pid, startedAt: processStartTicks(process.pid), pidNamespace: processPidNamespace(), at: new Date(now).toISOString() });

/** A preview's running Compose project: `start` brings it up and answers its loopback origin; `close` removes it, volumes and networks with it. */
export interface ComposeStack { project: string; url: string | null; start(signal: AbortSignal, timeoutMs: number): Promise<string>; close(): Promise<void> }
export interface ComposeStackOptions {
  checkout: string; file: string; service: string; port: number; project: string;
  /** The preview's environment (merge-writer/preview.ts `previewEnvironment` and its variables): what the file's interpolation reads. */
  environment: Record<string, string>; variables: Record<string, string>; bounds: ComposeBounds;
  /** Where the generated configuration is written: the preview's own directory, outside the checkout. */
  scratch: string;
  docker?: Docker; fetcher?: typeof fetch;
  /** Trial services receive copied checkout content, never host bind mounts. */
  isolatedTrial?: boolean;
  /** GY-3209: a pre-merge check's services by name, each of which must be declared: none is published or asked for HTTP, and `start` answers '' once Compose has them up, for the check reaches them on the project's own network (`tcpAcceptProbe`). */
  checkServices?: readonly string[];
}
export function composeStack(options: ComposeStackOptions): ComposeStack {
  const docker = options.docker ?? defaultDocker, env = options.environment;
  let started = false, closed: Promise<void> | null = null;
  const stack: ComposeStack = {
    project: options.project, url: null,
    async start(signal, timeoutMs) {
      const deadline = Date.now() + timeoutMs, left = () => Math.max(1_000, deadline - Date.now());
      // Interpolation reads only the preview's environment and this empty file, never the checkout's
      // own .env (which may link to a host file); env files stay declared, unread, until composeMountProblems has checked where they are.
      await mkdir(options.scratch, { recursive: true });
      const dotenv = join(options.scratch, 'preview.env');
      await writeFile(dotenv, '');
      const compose = (file: string) => ['compose', '--env-file', dotenv, '-f', file, '-p', options.project];
      const sources = await composeSourceProblems(options.checkout, options.file, options.isolatedTrial);
      if (sources.length) throw new Error(`the Compose application cannot be previewed in isolation: ${sources.join('; ')}`);
      const config = async (...flags: string[]) => JSON.parse(await docker([...compose(options.file), 'config', '--no-env-resolution', ...flags, '--format', 'json'], { env, cwd: options.checkout, signal, timeoutMs: left() })) as Json;
      // Some Compose versions read env files despite --no-env-resolution; only an uninterpolated pass reliably keeps them declared, so they are checked there first.
      const declared = await config('--no-interpolate');
      const envFiles = composeMountProblems({ services: Object.fromEntries(Object.entries<Json>(declared.services ?? {}).map(([name, entry]) => [name, { env_file: entry.env_file }])) }, options.checkout, options.service);
      for (const [name, entry] of Object.entries<Json>(declared.services ?? {})) for (const file of [entry.env_file ?? []].flat()) if (String(typeof file === 'string' ? file : file?.path).includes('$')) envFiles.push(`service ${name} names its env file by a variable`);
      if (envFiles.length) throw new Error(`the Compose application cannot be previewed in isolation: ${envFiles.join('; ')}`);
      const resolved = await config();
      const problems = composeMountProblems(resolved, options.checkout, options.service);
      for (const name of options.checkServices ?? []) if (name !== options.service && !resolved.services?.[name]) problems.push(`the Compose file declares no service "${name}"`);
      if (options.isolatedTrial) {
        for (const [name, entry] of Object.entries<Json>(resolved.services ?? {})) {
          for (const key of ['runtime', 'storage_opt', 'credential_spec', 'provider']) if (entry[key]) problems.push(`service ${name} sets ${key}`);
          if (entry.build?.network === 'host') problems.push(`service ${name} builds in the host network`);
          if ((entry.security_opt ?? []).some((option: string) => !/^no-new-privileges(?::true|=true)?$/.test(option))) problems.push(`service ${name} sets custom security options`);
          for (const context of Object.values<unknown>(entry.build?.additional_contexts ?? {})) {
            if (typeof context !== 'string' || (!/^(?:https?:|git:|docker-image:|service:)/.test(context)
              && !insideCheckout(resolve(entry.build.context, context), options.checkout))) problems.push(`service ${name} reads an additional build context outside the checkout`);
          }
          const build = entry.build;
          if (build?.dockerfile && !insideCheckout(resolve(build.context, build.dockerfile), options.checkout)) problems.push(`service ${name} reads a Dockerfile outside the checkout`);
        }
        for (const [name, volume] of Object.entries<Json>(resolved.volumes ?? {}))
          if (volume?.driver_opts || (volume?.driver && volume.driver !== 'local')) problems.push(`volume ${name} declares host driver options`);
        for (const [name, network] of Object.entries<Json>(resolved.networks ?? {}))
          if (network?.driver_opts || (network?.driver && network.driver !== 'bridge')) problems.push(`network ${name} declares host driver options`);
      }
      const declaredServices = Object.keys(resolved.services ?? {}).length;
      if (declaredServices > options.bounds.services) problems.push(`the Compose file declares ${declaredServices} services, more than the ${options.bounds.services} a preview runs`);
      if (problems.length) throw new Error(`the Compose application cannot be previewed in isolation: ${problems.join('; ')}`);
      const generated = join(options.scratch, 'compose.preview.json');
      const config_ = composePreviewConfig(resolved, { ...options, owner: currentOwner(), publish: !options.checkServices });
      const copies: { service: string; source: string; target: string }[] = [];
      if (options.isolatedTrial) for (const [name, entry] of Object.entries<Json>(config_.services)) {
        // Compose implements file secrets/configs as host binds too. Materialize
        // their declared content before create, just like checkout volume content.
        for (const kind of ['secrets', 'configs']) {
          for (const reference of entry[kind] ?? []) {
            const source = typeof reference === 'string' ? reference : reference.source;
            const definition = config_[kind]?.[source];
            if (!definition) throw new Error(`service ${name} names an unknown ${kind} source ${source}`);
            let file = definition.file;
            if (!file && typeof definition.content === 'string') {
              const directory = await mkdtemp(join(options.scratch, 'inline-'));
              file = join(directory, 'content');
              await writeFile(file, definition.content);
            }
            if (!file) throw new Error(`service ${name} declares ${kind} without file content`);
            copies.push({ service: name, source: file, target: reference.target ?? (kind === 'secrets' ? '/run/secrets/' : '/') + source });
          }
          delete entry[kind];
        }
        entry.volumes = (entry.volumes ?? []).filter((volume: Json) => {
          if (volume.type !== 'bind') return true;
          copies.push({ service: name, source: volume.source, target: volume.target });
          return false;
        });
      }
      await writeFile(generated, JSON.stringify(config_));
      started = true;
      if (options.isolatedTrial) {
        await docker([...compose(generated), '--project-directory', options.checkout, 'create', '--build'], { env, cwd: options.checkout, signal, timeoutMs: left() });
        for (const copy of copies) {
          const id = (await docker([...compose(generated), 'ps', '--all', '--quiet', copy.service], { env, signal, timeoutMs: left() })).trim();
          if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error(`service ${copy.service} has no unique container for checkout content`);
          // Recreate the mount's absolute target in a private staging tree. Copy
          // its contents into the container root so missing parents and existing
          // directories behave like a bind, without giving the engine a host mount.
          const stage = await mkdtemp(join(options.scratch, 'content-'));
          const destination = join(stage, resolve('/', copy.target));
          await mkdir(dirname(destination), { recursive: true });
          await cp(realpathSync(copy.source), destination, { recursive: true, dereference: false });
          await docker(['cp', stage + '/.', `${id}:/`], { env, signal, timeoutMs: left() });
        }
      }
      await docker([...compose(generated), '--project-directory', options.checkout, 'up', '--detach', options.isolatedTrial ? '--no-build' : '--build', '--wait', '--wait-timeout', String(Math.ceil(left() / 1000))], { env, cwd: options.checkout, signal, timeoutMs: left() });
      if (options.checkServices) return '';
      const published = (await docker([...compose(generated), 'port', options.service, String(options.port)], { env, signal, timeoutMs: left() })).trim().split('\n')[0] ?? '';
      const port = /^127\.0\.0\.1:(\d{1,5})$/.exec(published)?.[1];
      if (!port) throw new Error(`service ${options.service} published no loopback port for ${options.port} (${published || 'none'})`);
      const url = `http://127.0.0.1:${port}`;
      // Up is not answering: the service's first HTTP answer, within the budget, is.
      for (let answered = false; !answered;) {
        signal.throwIfAborted();
        try { await (options.fetcher ?? fetch)(`${url}/`, { signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) }); answered = true; }
        catch (error) { if (signal.aborted) throw error; if (Date.now() > deadline) throw new Error(`service ${options.service} did not answer HTTP on ${url} within the budget`); await new Promise(accept => setTimeout(accept, 250)); }
      }
      return stack.url = url;
    },
    // A failed removal rejects, and the next close tries again.
    close: () => closed ??= (async () => {
      stack.url = null;
      if (!started) return;
      await removeComposeProject(options.project, { docker, env });
    })().catch(error => { closed = null; throw error; }),
  };
  return stack;
}

/** The one running container of `service` in `project`, by id. */
export async function composeServiceContainer(project: string, service: string, options: { docker?: Docker; env: Record<string, string>; timeoutMs: number }): Promise<string> {
  const id = (await (options.docker ?? defaultDocker)(['ps', '--quiet', '--filter', 'label=com.docker.compose.project=' + project,
    '--filter', 'label=com.docker.compose.service=' + service], { env: options.env, timeoutMs: options.timeoutMs })).trim();
  if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error(`the Compose service ${service} has no unique running container`);
  return id;
}

/** A pre-merge check's declared Compose service (GY-3209), reached at `service`:`port` on its project's network. */
export interface CheckService { file: string; service: string; port: number }
/** What a check with services runs beside: the network its children join, and the stack's removal. */
export interface CheckServices { network: string; close(): Promise<void> }

/** The variables a check with services receives: GRAPHYARD_SERVICE_<SERVICE>_HOST (the service name) and _PORT (its declared port), uppercased with non-alphanumerics as _. */
export const checkServiceVariables = (services: readonly CheckService[]): Record<string, string> => Object.fromEntries(services.flatMap(({ service, port }) => {
  const name = `GRAPHYARD_SERVICE_${service.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  return [[`${name}_HOST`, service], [`${name}_PORT`, String(port)]];
}));

/**
 * A check's services as one bounded, mount-checked Compose project of the trial (GY-3209), in the
 * isolated-trial mode compose E2E groups use; its children join the network of the first service's
 * container, as a Compose E2E group's do. A start that fails removes what it started.
 */
export async function startCheckServices(input: { checkout: string; services: readonly CheckService[]; scratch: string; env: Record<string, string>; key: string; timeoutMs: number; docker?: Docker }): Promise<CheckServices> {
  const environment = dockerEnvironment(input.env, { DOCKER_HOST: 'unix:///var/run/docker.sock' }), first = input.services[0]!;
  const project = composeProjectName('trial-services-' + input.key, randomUUID());
  const stack = composeStack({ checkout: input.checkout, file: first.file, service: first.service, port: first.port, project, environment, variables: {},
    bounds: composeBounds(), isolatedTrial: true, scratch: await mkdtemp(join(input.scratch, 'services-')), checkServices: input.services.map(entry => entry.service), docker: input.docker });
  try {
    await stack.start(AbortSignal.timeout(input.timeoutMs), input.timeoutMs);
    return { network: 'container:' + await composeServiceContainer(project, first.service, { docker: input.docker, env: environment, timeoutMs: input.timeoutMs }), close: () => stack.close() };
  } catch (error) {
    await stack.close().catch(() => {});
    // GY-3316: a network refused for spent address pools carries how many preview networks the daemon holds.
    if (error instanceof Error && error.message.includes(addressPoolsSpent)) Object.assign(error, { previewNetworks: await previewNetworkCount(environment, input.docker) });
    throw error;
  }
}

/**
 * The TCP-accept readiness wait for a check's services (GY-3209): a node command that connects to
 * each `host:port` until it accepts, or exits non-zero naming the first that did not within
 * `timeoutMs`. Postgres answers no HTTP. It runs where the check does, on the project's network:
 * a loopback port the engine's proxy publishes accepts before the service listens.
 */
export const tcpAcceptProbe = (targets: readonly { host: string; port: number }[], timeoutMs: number): string[] => ['node', '-e', `const net = require('node:net'), end = Date.now() + ${Math.max(1, Math.round(timeoutMs))};
const accepts = (host, port) => new Promise(done => { const socket = net.connect({ host, port, timeout: 2000 }); const finish = value => { socket.destroy(); done(value); };
  socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.once('timeout', () => finish(false)); });
(async () => { for (const target of process.argv.slice(1)) { const at = target.lastIndexOf(':');
  while (!await accepts(target.slice(0, at), Number(target.slice(at + 1)))) {
    if (Date.now() > end) { console.error(target + ' accepted no TCP connection in time'); process.exit(1); }
    await new Promise(next => setTimeout(next, 250)); }
  console.log(target + ' accepts TCP connections'); } })();`, ...targets.map(target => `${target.host}:${target.port}`)];

/**
 * Removes `project`: its containers, its volumes and networks; then anything carrying its labels
 * that `down` missed. The images it built stay (GY-3679). Rejects, naming what is left, unless the daemon then holds nothing of it.
 */
export async function removeComposeProject(project: string, options: { docker?: Docker; env?: Record<string, string> } = {}) {
  if (!project.startsWith(composeProjectPrefix)) throw new Error(`${project} is not a preview's Compose project`);
  const docker = options.docker ?? defaultDocker, env = options.env ?? dockerEnvironment({ PATH: process.env.PATH ?? '' });
  // Run from `/`: by its project name alone, never reading a Compose file or .env where this process happens to be.
  const failures: string[] = [], note = (error: unknown) => { failures.push(error instanceof Error ? error.message : String(error)); return ''; };
  await docker(composeDownArgs(project), { env, cwd: '/', timeoutMs: 120_000 }).catch(note);
  // What `down` left is removed by id; a network still detaching from a removed container is tried again.
  for (let pass = 0; ; pass++) {
    const left = await composeLeftovers(project, { docker, env });
    const named = [...left.containers.map(id => `container ${id}`), ...left.volumes.map(id => `volume ${id}`), ...left.networks.map(id => `network ${id}`)];
    if (!named.length) return;
    if (pass === 3) throw new Error(`${project} was not removed: ${named.join(', ')} remain (${failures.slice(-3).join('; ').slice(0, 600)})`);
    if (left.containers.length) await docker(['rm', '--force', '--volumes', ...left.containers], { env, timeoutMs: 60_000 }).catch(note);
    if (left.volumes.length) await docker(['volume', 'rm', '--force', ...left.volumes], { env, timeoutMs: 60_000 }).catch(note);
    if (left.networks.length) await docker(['network', 'rm', ...left.networks], { env, timeoutMs: 60_000 }).catch(note);
    if (pass) await new Promise(accept => setTimeout(accept, 500 * pass));
  }
}

const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);
/** GY-3316: Docker's refusal of a new network once leaked networks have spent its address pools. */
export const addressPoolsSpent = 'all predefined address pools have been fully subnetted';
/** GY-3316: how many Mainworks preview networks the daemon holds; null when it cannot be read. */
export async function previewNetworkCount(env: Record<string, string>, docker: Docker = defaultDocker): Promise<number | null> {
  try { return lines(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${composeProjectPrefix}`], { env, timeoutMs: 30_000 })).filter(name => name.startsWith(composeProjectPrefix)).length; }
  catch { return null; }
}
/** What of `project` the daemon still holds: container ids, volume and network names. */
export async function composeLeftovers(project: string, options: { docker?: Docker; env?: Record<string, string> } = {}) {
  const docker = options.docker ?? defaultDocker, env = options.env ?? dockerEnvironment({ PATH: process.env.PATH ?? '' });
  const filter = `label=com.docker.compose.project=${project}`;
  const [containers, volumes, networks] = await Promise.all([
    docker(['ps', '--all', '--quiet', '--filter', filter], { env, timeoutMs: 30_000 }),
    docker(['volume', 'ls', '--quiet', '--filter', filter], { env, timeoutMs: 30_000 }),
    docker(['network', 'ls', '--format', '{{.Name}}', '--filter', filter], { env, timeoutMs: 30_000 }),
  ]);
  return { containers: lines(containers), volumes: lines(volumes), networks: lines(networks) };
}

/** GY-4151: prune old preview images under the host image lock so Docker GC never removes content during a deploy or image build. */
export async function pruneComposePreviewImages(options: { docker?: Docker; env?: Record<string, string> } = {}): Promise<void> {
  const docker = options.docker ?? defaultDocker, env = options.env ?? dockerEnvironment({ PATH: process.env.PATH ?? '' });
  await withHostLock(imageLock, () => docker(['image', 'prune', '--all', '--force', '--filter', `label=${composeImageLabel}`, '--filter', `until=${composeImageKeepHours}h`], { env, timeoutMs: 120_000 }), { holder: 'preview image cleanup' }).catch(() => '');
}

/**
 * The restart recovery (GY-1903): every preview Compose project on the daemon whose owner process is
 * gone — or one this reader cannot judge and older than `tmpReclaimMinAgeMs` — removed with its
 * volumes and networks. A project whose owner still runs is left serving, and one naming no owner is
 * not known to be Mainworks's, so it is left alone (GY-3291). Answers the removed projects.
 * GY-3679: it also removes the images previews built more than `composeImageKeepHours` ago that no container uses.
 */
export async function sweepComposePreviews(options: { docker?: Docker; env?: Record<string, string>; procRoot?: string; now?: () => number; pruneImages?: boolean } = {}): Promise<string[]> {
  const docker = options.docker ?? defaultDocker, env = options.env ?? dockerEnvironment({ PATH: process.env.PATH ?? '' }), procRoot = options.procRoot ?? '/proc';
  const format = `{{.Label "com.docker.compose.project"}}\t{{.Label "${composeOwnerLabel}"}}`;
  if (options.pruneImages !== false) await pruneComposePreviewImages({ docker, env });
  const [containers, networks, volumes] = await Promise.all([
    docker(['ps', '--all', '--filter', 'label=com.docker.compose.project', '--format', format], { env, timeoutMs: 30_000 }),
    docker(['network', 'ls', '--filter', 'label=com.docker.compose.project', '--format', format], { env, timeoutMs: 30_000 }),
    docker(['volume', 'ls', '--filter', 'label=com.docker.compose.project', '--format', `{{.Label "com.docker.compose.project"}}\t`], { env, timeoutMs: 30_000 }),
  ]);
  const owners = new Map<string, TempOwner[]>();
  for (const line of lines(`${containers}\n${networks}\n${volumes}`)) {
    const [project, label] = line.split('\t');
    if (!project?.startsWith(composeProjectPrefix)) continue;
    const list = owners.get(project) ?? [];
    try { const owner = JSON.parse(label ?? ''); if (typeof owner?.pid === 'number') list.push(owner); } catch { /* names no owner */ }
    owners.set(project, list);
  }
  const removed: string[] = [], failed: string[] = [], now = (options.now ?? Date.now)();
  for (const [project, list] of [...owners].sort(([a], [b]) => a < b ? -1 : 1)) {
    if (!list.length) continue;
    const live = list.some(owner => !tempOwnerGone(owner, procRoot) && (tempOwnerJudgeable(owner, procRoot) || now - Date.parse(owner.at) < tmpReclaimMinAgeMs));
    if (live) continue;
    try { await removeComposeProject(project, { docker, env }); removed.push(project); } catch (error) { failed.push(error instanceof Error ? error.message : String(error)); }
  }
  if (failed.length) throw new Error(`removed ${removed.join(', ') || 'none'}, but ${failed.join('; ')}`);
  return removed;
}

/** The most pages and assets a Compose preview publishes. */
const composeSnapshotPages = 200;
/** The most requests one publication makes, whatever they answer: a page naming endless unpublishable links ends here. */
const composeSnapshotFetches = 400;
/**
 * The served application's pages as its link publishes them: `/` and every same-origin page and
 * asset its HTML and CSS name by relative path (`href`, `src`, `url(...)`), fetched from the running
 * application, at most `composeSnapshotPages`, `composeSnapshotFetches` requests and the site's byte
 * bound, read no further than it, and given up as soon as `signal` aborts. A path ending in `/`, and
 * an HTML answer to an extensionless path, is published as that directory's index.html; a root-relative
 * link (`/x`) in it is rewritten relative, so it resolves under the link. A same-origin redirect is
 * followed: its target is fetched in turn, and the redirecting page published as a page that forwards
 * to it; one leaving the origin is not followed, and fails the publication when `/` answers it.
 */
export async function snapshotComposeSite(origin: string, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<PreviewSiteFile[]> {
  const files = new Map<string, PreviewSiteFile>(), queue = ['/'], seen = new Set(queue), home = new URL(origin).origin;
  let bytes = 0, fetches = 0;
  const follow = (link: string, from: string) => {
    const target = new URL(link, new URL(from, origin));
    if (target.origin !== home) return null;
    if (!seen.has(target.pathname)) { seen.add(target.pathname); queue.push(target.pathname); }
    return target.pathname;
  };
  const publishedPath = (pathname: string, html: boolean) => { const name = pathname.slice(1); return !name || name.endsWith('/') ? `${name}index.html` : html && !/\.[a-z0-9]+$/i.test(name) ? `${name}/index.html` : name; };
  const relative = (path: string) => '../'.repeat(path.split('/').length - 1) || './';
  while (queue.length && files.size < Math.min(composeSnapshotPages, previewSiteFileLimit)) {
    if (fetches++ >= composeSnapshotFetches) break;
    signal?.throwIfAborted();
    const pathname = queue.shift()!;
    const response = await fetcher(new URL(pathname, origin), { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000), redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get('location'), target = location ? follow(location, pathname) : null;
      if (target === null) { if (pathname === '/') throw new Error(`the application redirected / to ${location ?? 'nowhere'}, off its own origin`); continue; }
      const path = publishedPath(pathname, true);
      if (!previewSitePathSchema.safeParse(path).success) continue;
      const to = `${relative(path)}${target.slice(1)}`.replace(/"/g, '%22');
      files.set(path, { path, mediaType: 'text/html', content: Buffer.from(`<meta http-equiv="refresh" content="0; url=${to}"><a href="${to}">${to}</a>\n`).toString('base64') });
      continue;
    }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); if (pathname === '/') throw new Error(`the application answered ${response.status} for /`); continue; }
    const mediaType = (response.headers.get('content-type') ?? 'application/octet-stream').slice(0, 100), chunks: Uint8Array[] = [];
    // Read as it streams: an answer past the bound is cut off there, never held whole.
    for await (const chunk of response.body ?? []) {
      if ((bytes += chunk.byteLength) > previewSiteByteLimit) { await response.body?.cancel().catch(() => {}); throw new Error(`the application's pages are larger than the ${previewSiteByteLimit} bytes a preview publishes`); }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks), html = /^text\/html/i.test(mediaType), css = /^text\/css/i.test(mediaType);
    const path = publishedPath(pathname, html);
    if (!previewSitePathSchema.safeParse(path).success) continue;
    const text = html || css ? body.toString('utf8') : '', up = relative(path);
    const published = html || css ? Buffer.from(text.replace(/(\b(?:href|src)\s*=\s*["']|url\(\s*["']?)\/(?!\/)/gi, `$1${up}`)) : body;
    files.set(path, { path, mediaType, content: published.toString('base64') });
    if (!html && !css) continue;
    for (const match of text.matchAll(/(?:href|src)\s*=\s*["']([^"'#?]+)|url\(\s*["']?([^"')#?]+)/gi)) {
      const link = (match[1] ?? match[2] ?? '').trim();
      if (!link || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(link)) continue;
      follow(link, pathname);
    }
  }
  return [...files.values()].sort((a, b) => a.path < b.path ? -1 : 1);
}
