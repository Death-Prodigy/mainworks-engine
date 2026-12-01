import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { CliContext } from '../../src/cli/context.js';
import { git, gitRepo } from './git-repo.js';

const exec = promisify(execFile);
const defaultLauncher = fileURLToPath(new URL('../../bin/mainworks.mjs', import.meta.url));
const legacyLauncher = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));

/** Write relative file paths under `root`, creating parent directories as needed. */
export async function writeFiles(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** Write `files` into `root`, stage all changes, commit with `message`, and return HEAD. */
export async function commitFiles(root: string, files: Record<string, string>, message: string, allowEmpty = false): Promise<string> {
  await writeFiles(root, files);
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', ...(allowEmpty ? ['--allow-empty'] : []), '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

export interface PreflightRepoOptions {
  label: string;
  baseFiles?: Record<string, string>;
  baseMessage?: string;
  branch?: string;
  headFiles?: Record<string, string>;
  headMessage?: string;
  mainAdvance?: Record<string, string>;
  mainAdvanceMessage?: string;
}

/**
 * A scratch Git repository (via `gitRepo` / `temporaryDirectory`) with `refs/remotes/origin/main`
 * set to the base commit, an optional work `branch` (and initial `headFiles` commit), and an
 * optional `mainAdvance` commit moved onto `origin/main`.
 */
export async function preflightRepo(options: PreflightRepoOptions) {
  const { root, head: baseSha } = await gitRepo({
    label: options.label,
    files: { '.gitignore': '.graphyard/\n', ...options.baseFiles },
    message: options.baseMessage,
  });
  git(root, 'update-ref', 'refs/remotes/origin/main', baseSha);
  let head = baseSha;
  if (options.branch) git(root, 'checkout', '--quiet', '-b', options.branch);
  if (options.headFiles) {
    head = await commitFiles(root, options.headFiles, options.headMessage ?? 'worker change', true);
  }
  if (options.mainAdvance) {
    git(root, 'checkout', '--quiet', 'main');
    const moved = await commitFiles(root, options.mainAdvance, options.mainAdvanceMessage ?? 'main moved');
    git(root, 'update-ref', 'refs/remotes/origin/main', moved);
    if (options.branch) git(root, 'checkout', '--quiet', options.branch);
  }
  return { root, baseSha, head };
}

/** Minimal `CliContext` stub for invoking `completeCommand.run` and recording API calls. */
export function stubContext(root: string, head: string, epoch = '1') {
  const calls: { path: string; body: unknown }[] = [];
  const context = {
    args: [epoch, '--head', head],
    repositoryRoot: () => root,
    print: () => {},
    api: async (path: string, body: unknown) => {
      if (path !== 'status') calls.push({ path, body });
      return { submitted: true };
    },
  } as unknown as CliContext;
  return { context, calls };
}

export interface RunCompleteOptions {
  url: string;
  token: string;
  root: string;
  key: string;
  epoch: number;
  head: string;
  timeout: number;
  legacy?: boolean;
}

/** Run `mainworks complete` (or legacy `graphyard complete`) in `root` with a clean control-plane env. */
export async function runComplete(options: RunCompleteOptions) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const prefix of ['MAINWORKS', 'GRAPHYARD']) {
    delete env[`${prefix}_URL`];
    delete env[`${prefix}_TOKEN`];
    delete env[`${prefix}_TOKEN_FILE`];
    delete env[`${prefix}_REQUEST_ID`];
    delete env[`${prefix}_REPOSITORY_ROOT`];
  }
  if (options.legacy) {
    env.GRAPHYARD_URL = options.url;
    env.GRAPHYARD_TOKEN = options.token;
  } else {
    env.MAINWORKS_URL = options.url;
    env.MAINWORKS_TOKEN = options.token;
  }
  const bin = options.legacy ? legacyLauncher : defaultLauncher;
  try {
    const out = await exec(process.execPath, [bin, 'complete', options.key, String(options.epoch), '--head', options.head], {
      cwd: options.root,
      env,
      timeout: options.timeout,
    });
    return { ok: true as const, stdout: out.stdout, stderr: out.stderr };
  } catch (error: any) {
    return { ok: false as const, code: error.code, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}
