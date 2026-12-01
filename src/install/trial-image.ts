import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishedSourceImages, type AdapterContext } from './adapters.js';
import type { PlanAction } from './types.js';
import { legacyTrialContainerImage, pulledTrialImageFile, trialContainerImage, trialImage } from '../merge-writer/trial-container.js';
import { localTransport, shellQuote, type Transport } from './transport.js';
import { appArmorEnabled, trialAppArmorLoadCommand, trialAppArmorProfile, trialAppArmorProfilePath, trialAppArmorProfileText } from '../merge-writer/trial-apparmor.js';
import { setting } from '../setting.js';
import { timedPull } from './image-pulls.js';
import { retryImagePipe } from './image-build.js';
import { imageLock, withHostLock } from '../host-lock.js';

/** GY-3188: trial images build on Mainworks's own builder, so its cache is pruned without touching another project's. */
export const trialBuilder = 'mainworks-trial';
/** GY-4169: OCI label recording the digest of the trial target and its build-context inputs. */
export const trialInputsLabel = 'mainworks.trial.inputs';
const trialBuilderCreateArgs = ['buildx', 'create', '--name', trialBuilder, '--driver', 'docker-container'];
export const trialImageBuildArgs = (root: string, archive: string, inputsDigest?: string | null) => [
  'buildx', 'build',
  ...(process.env.MAINWORKS_BUILD_NO_CACHE === '1' ? ['--no-cache'] : []),
  '--builder', trialBuilder,
  '--output', `type=docker,dest=${archive}`,
  '--target', 'trial',
  '--tag', trialContainerImage,
  ...(inputsDigest ? ['--label', `${trialInputsLabel}=${inputsDigest}`] : []),
  root,
];

/**
 * GY-4169: digest of the Dockerfile `trial` target, every stage it mounts or copies from, and the
 * build-context files those stages copy. Returns null when `root` has no local Dockerfile `trial`
 * stage or a referenced context file is missing, so provisioning falls back to building.
 */
export function trialImageInputsDigest(root: string): string | null {
  let dockerfile: string;
  try { dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8'); } catch { return null; }
  const instructions = dockerfile.replace(/\\\r?\n/g, ' ').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const stages: { name: string | null; lines: string[] }[] = [];
  for (const line of instructions) {
    if (/^FROM\s+/i.test(line)) {
      const asMatch = line.match(/\s+AS\s+([^\s]+)$/i);
      stages.push({ name: asMatch ? asMatch[1]!.toLowerCase() : null, lines: [line] });
    } else if (stages.length > 0) {
      stages.at(-1)!.lines.push(line);
    }
  }
  const byName = new Map(stages.filter((stage): stage is { name: string; lines: string[] } => stage.name !== null).map(stage => [stage.name, stage]));
  if (!byName.has('trial')) return null;

  const needed = new Set<string>(['trial']);
  const queue = ['trial'];
  while (queue.length > 0) {
    const stage = byName.get(queue.shift()!)!;
    for (const line of stage.lines) {
      for (const match of line.matchAll(/(?:^FROM\s+|--from=|\bfrom=)([^\s,]+)/gi)) {
        const ref = match[1]!.toLowerCase();
        if (byName.has(ref) && !needed.has(ref)) { needed.add(ref); queue.push(ref); }
      }
    }
  }

  const hash = createHash('sha256');
  const contextSources = new Set<string>();
  for (const stage of stages) {
    if (!stage.name || !needed.has(stage.name)) continue;
    for (const line of stage.lines) {
      hash.update(line).update('\n');
      if (!/^(?:COPY|ADD)\s+/i.test(line) || /\s--from=/i.test(line)) continue;
      const body = line.replace(/^(?:COPY|ADD)\s+/i, '').replace(/^(?:--\S+\s+)+/, '').trim();
      let parts: string[];
      if (body.startsWith('[')) {
        try { parts = JSON.parse(body) as string[]; } catch { return null; }
      } else {
        parts = body.split(/\s+/);
      }
      for (const source of parts.slice(0, -1)) contextSources.add(source);
    }
  }

  const rootReal = resolve(root);
  const hashPath = (relativePath: string): boolean => {
    const full = resolve(rootReal, relativePath);
    let stats;
    try { stats = statSync(full); } catch { return false; }
    if (stats.isDirectory()) {
      hash.update(`dir:${relativePath}\0`);
      for (const entry of readdirSync(full).sort()) {
        if (!hashPath(join(relativePath, entry))) return false;
      }
      return true;
    }
    hash.update(`file:${relativePath}\0`).update(readFileSync(full)).update('\0');
    return true;
  };
  for (const source of [...contextSources].sort()) {
    if (!hashPath(source)) return null;
  }
  return hash.digest('hex');
}
/** `published` (GY-3214) is the trial image Mainworks published for the source checkout's commit, null for a tree no published image holds. */
export const trialImagePlan = (ctx: Pick<AdapterContext, 'sourceRoot'>, published: string | null): PlanAction => ({
  id: 'provider.trial-image', target: 'provider', state: 'update',
  title: published ? `Pull the private-root merge-trial image ${published}, or build it here when it is not published (Docker is required for trials)` : 'Build the private-root merge-trial image (Docker is required for trials)',
  command: (build => published ? `docker image pull ${published} || { ${build}; }` : build)(
    [`docker buildx inspect ${trialBuilder} >/dev/null 2>&1 || docker ${trialBuilderCreateArgs.join(' ')}`, `(archive=$(mktemp -d /tmp/mainworks-image-XXXXXX) && trap 'rm -rf "$archive"' EXIT && ${['docker', ...trialImageBuildArgs(ctx.sourceRoot, 'ARCHIVE/image.tar')].map(shellQuote).join(' ').replace("'type=docker,dest=ARCHIVE/image.tar'", '"type=docker,dest=$archive/image.tar"')} && docker load --input "$archive/image.tar")`].join('; ')),
});
const trialImageProbeArgs = (image: string) => ['run', '--rm', '--network', 'none', '--entrypoint', 'true', image];
/** A stand-in move leaves image creation to the target's first start. Use the local image and
 * clear any copied published-image marker so subsequent trials use the image this command builds. */
export const trialImageStartCommand = (root: string): string =>
  `rm -f ${shellQuote(pulledTrialImageFile(root))} && { docker ${trialImageProbeArgs(trialContainerImage).map(shellQuote).join(' ')} >/dev/null 2>&1 || { docker image rm -f ${shellQuote(trialContainerImage)} >/dev/null 2>&1; ${trialImagePlan({ sourceRoot: root }, null).command}; }; }`;
/**
 * GY-4160: an image is usable only when a container can be created (and removed) from it; `docker image inspect` alone passes
 * for a tag whose content is gone (0 B, platform unknown) while every create fails.
 */
export const trialImageUsable = async (transport: Transport, image: string) =>
  (await transport.exec('docker', trialImageProbeArgs(image), { allowFailure: true, timeout: 60_000 })).code === 0;
/** Pulls the published trial image and names it for the release tree's trials (trial-container.ts `trialImage`); builds it here otherwise. The marker is removed through the transport, so it goes where the image is provisioned — the target of a move, not the machine that ran it. */
export const provisionTrialImage = async (ctx: Pick<AdapterContext, 'transport' | 'sourceRoot'>, published: string | null) => withHostLock(imageLock, async () => {
  const marker = pulledTrialImageFile(ctx.sourceRoot);
  if (published && await timedPull(ctx.transport, published)) return ctx.transport.putFile(marker, `${published}\n`, 0o644);
  await ctx.transport.exec('rm', ['-f', marker], { allowFailure: true });
  const inputsDigest = trialImageInputsDigest(ctx.sourceRoot);
  if (inputsDigest) {
    const existing = await ctx.transport.exec('docker', ['image', 'inspect', '--format', `{{index .Config.Labels "${trialInputsLabel}"}}`, trialContainerImage], { allowFailure: true });
    if (existing.code === 0 && existing.stdout.trim() === inputsDigest) {
      if (await trialImageUsable(ctx.transport, trialContainerImage)) return;
      await ctx.transport.exec('docker', ['image', 'rm', '-f', trialContainerImage], { allowFailure: true });
    }
  }
  if ((await ctx.transport.exec('docker', ['buildx', 'inspect', trialBuilder], { allowFailure: true })).code !== 0) await ctx.transport.exec('docker', trialBuilderCreateArgs);
  // GY-4117: --load streams an OCI export straight into Docker's containerd importer.
  // An importer/ingest failure closes that pipe and hides its diagnostic behind BuildKit's
  // 'io: read/write on closed pipe'. Finish a Docker-format archive first, then load it.
  const directory = (await ctx.transport.exec('mktemp', ['-d', '/tmp/mainworks-image-XXXXXX'])).stdout.trim();
  try {
    const buildAndLoad = async () => {
      await ctx.transport.exec('docker', trialImageBuildArgs(ctx.sourceRoot, `${directory}/image.tar`, inputsDigest), { timeout: 1_800_000 });
      await ctx.transport.exec('docker', ['load', '--input', `${directory}/image.tar`], { timeout: 1_800_000 });
    };
    await retryImagePipe(buildAndLoad);
    // GY-4160: a load that left the tag without its content is untagged and built and loaded once more.
    if (!await trialImageUsable(ctx.transport, trialContainerImage)) {
      await ctx.transport.exec('docker', ['image', 'rm', '-f', trialContainerImage], { allowFailure: true });
      await retryImagePipe(buildAndLoad);
      if (!await trialImageUsable(ctx.transport, trialContainerImage)) throw new Error(`${trialContainerImage} was loaded but no container can be created from it`);
    }
  } finally {
    await ctx.transport.exec('rm', ['-rf', directory], { allowFailure: true });
  }
}, { holder: 'a trial image build' });
/** GY-3339/GY-4521: on an AppArmor host, the profile trial containers run under (merge-writer/trial-apparmor.ts); none elsewhere or when already installed with the same content. */
const installedTrialAppArmor = () => {
  try { return readFileSync(setting('APPARMOR_PROFILE_FILE') || trialAppArmorProfilePath, 'utf8'); } catch { return null; }
};
export const trialAppArmorPlan = (enabled = appArmorEnabled(), installed: () => string | null = installedTrialAppArmor): PlanAction[] =>
  enabled && installed() !== trialAppArmorProfileText ? [{
    id: 'provider.trial-apparmor', target: 'provider', state: 'update', command: trialAppArmorLoadCommand,
    title: `Load the AppArmor profile ${trialAppArmorProfile} (flags=(unconfined) with userns) at ${trialAppArmorProfilePath}, loaded again on boot, so merge-trial tests can start nested sandboxes; other containers keep docker-default`,
  }] : [];
export const provisionTrialAppArmor = async (ctx: AdapterContext, enabled = appArmorEnabled(), installed: () => string | null = installedTrialAppArmor) => {
  if (!enabled) return;
  // Already written (and, with -W, loaded again on every boot) by an earlier install: a non-root
  // install, which has no sudo, finds it in place and has nothing to do.
  if (installed() === trialAppArmorProfileText) return;
  try {
    await ctx.transport.exec('sudo', ['-n', 'tee', trialAppArmorProfilePath], { input: trialAppArmorProfileText });
    await ctx.transport.exec('sudo', ['-n', 'apparmor_parser', '-r', '-W', trialAppArmorProfilePath]);
  } catch (error) {
    throw new Error(`AppArmor is enabled on this host, and merge trials need the ${trialAppArmorProfile} profile loaded, which needs root (${error instanceof Error ? error.message : String(error)}). Run: ${trialAppArmorLoadCommand}; then rerun the installer`);
  }
};

/** GY-3328: the trial image could not be provisioned on this host — the trial host's fault, never a head's: no verdict, no rework. */
const trialImageMissingPrefix = 'Trial-host fault: the trial image ';
export const trialImageMissingFault = (error: unknown): string | null => {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith(trialImageMissingPrefix) ? message : null;
};
let provisioning: Promise<void> | null = null;
/**
 * GY-3328: the image trials run is provisioned here when this host lacks it (a new host, a pruned
 * cache) — pulled, else built, by the install's own code. Concurrent callers wait on one provision.
 */
export function ensureTrialImage(root = fileURLToPath(new URL('../..', import.meta.url)), transport: Transport = localTransport()): Promise<void> {
  if (setting('TRIAL_IMAGE')) return Promise.resolve();
  return provisioning ??= (async () => {
    const image = trialImage(root);
    if (await trialImageUsable(transport, image)) return;
    await withHostLock(imageLock, async () => {
      if (await trialImageUsable(transport, image)) return;
      // GY-4160: a tag that inspects but cannot start a container is untagged, so it is provisioned again.
      await transport.exec('docker', ['image', 'rm', '-f', image], { allowFailure: true });
      // GY-3594: a host from before the rename holds the same image under its old name.
      if (image === trialContainerImage
        && await trialImageUsable(transport, legacyTrialContainerImage)
        && (await transport.exec('docker', ['tag', legacyTrialContainerImage, image], { allowFailure: true })).code === 0) return;
      try { await provisionTrialImage({ sourceRoot: root, transport }, publishedSourceImages(root)?.trial ?? null); }
      catch (error) { throw new Error(`${trialImageMissingPrefix}${image} is missing on this host and could not be provisioned: ${error instanceof Error ? error.message : String(error)}`); }
    }, { holder: 'a trial image build' });
  })().finally(() => { provisioning = null; });
}
