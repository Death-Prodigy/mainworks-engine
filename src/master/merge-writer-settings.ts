// Concern: the merge writer's trial timeout and `run.mergeWriter` (GY-1524) settings and the defaults they resolve to.
import { existsSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { resolveInstallDirectory } from '../install/layout.js';

/** How long one merge-writer trial (build plus the affected tests) may run before it is killed; a timeout is no verdict. */
export const trialTimeoutMinutes = 20;

// ---- The merge executor's settings (GY-1524) -------------------------------------------------------

/** How many queued heads the writer trials at once, each alone on the current tip (GY-3120), and the most an install may ask for. */
export const maxMergeWriterParallel = 6;
/** GY-3625: the most heads one merge trial validates together; each takes its own trial slot's batch. */
export const batchLimit = 4;
export const defaultMergeWriterParallel = Math.min(maxMergeWriterParallel, Math.max(1, Math.floor(availableParallelism() / 2)));
/** The install's deploy key by default: `<install directory>/deploy-key`, the one credential the push child sees. */
export const defaultDeployKeyFile = (installId: string, home?: string) => join(resolveInstallDirectory(installId, { home }), 'deploy-key');
/** The install's fine-grained token by default, for organizations that disable deploy keys: `<install directory>/merge-writer.token` (GY-3220). */
export const defaultMergeTokenFile = (installId: string, home?: string) => join(resolveInstallDirectory(installId, { home }), 'merge-writer.token');

/**
 * `run.mergeWriter` in .graphyard/master.json: the control-plane merge executor's credential — the
 * deploy key, the fine-grained token, or the operator's gh login — and how many heads it trials at
 * once. Unset, the key is the install's default and the trials `defaultMergeWriterParallel`.
 */
export const mergeWriterSettingsSchema = z.object({
  deployKeyFile: z.string().trim().min(1).max(1000).optional(),
  tokenFile: z.string().trim().min(1).max(1000).optional(),
  /** GY-3269 (`install --push-auth gh`): the merge writer pushes with the operator's gh login; no credential file exists. */
  pushAuth: z.literal('gh').optional(),
  parallel: z.number().int().min(1).max(maxMergeWriterParallel).optional(),
}).passthrough().transform(({ retrials, ...kept }) => kept).refine(settings => [settings.deployKeyFile, settings.tokenFile, settings.pushAuth].filter(Boolean).length <= 1, { message: 'Set run.mergeWriter.deployKeyFile, tokenFile or pushAuth — one merge-writer credential, not several' });
export type MergeWriterSettings = z.infer<typeof mergeWriterSettingsSchema>;

/** `~/` at the start of a configured path is the home directory, as a shell would read it. */
const expandHome = (path: string, home: string) => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;

/** The settings with their defaults applied, for the install `installId` (install/types.ts `installIdFor`). */
export const mergeWriterSettings = (run: { mergeWriter?: MergeWriterSettings }, installId: string, home?: string): { deployKeyFile?: string; tokenFile?: string; pushAuth?: 'gh'; parallel: number } => {
  const parallel = run.mergeWriter?.parallel ?? defaultMergeWriterParallel, base = home ?? homedir();
  // Exactly one credential: the configured token, else the gh login (GY-3269), else the configured or
  // default deploy key, else a token the install stored beside where the deploy key would be (GY-3220).
  if (run.mergeWriter?.tokenFile) return { tokenFile: expandHome(run.mergeWriter.tokenFile, base), parallel };
  if (run.mergeWriter?.pushAuth) return { pushAuth: 'gh', parallel };
  if (!run.mergeWriter?.deployKeyFile && existsSync(defaultMergeTokenFile(installId, home))) return { tokenFile: defaultMergeTokenFile(installId, home), parallel };
  return { deployKeyFile: expandHome(run.mergeWriter?.deployKeyFile ?? defaultDeployKeyFile(installId, home), base), parallel };
};
