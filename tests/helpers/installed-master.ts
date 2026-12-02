import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupMaster } from '../../src/master/config.js';
import { gitRepo, git as runGit } from './git-repo.js';
import { temporaryDirectory } from './temp-dirs.js';

export const coordinatorStatus = (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch;

/** Install through the real setup entrypoint; an existing root keeps its prepared files and origin. */
export async function installedMaster(label: string, options: {
  root?: string;
  repository?: Parameters<typeof gitRepo>[0];
  input?: Partial<Parameters<typeof setupMaster>[1]>;
  fetcher?: typeof fetch;
  dependencies?: Parameters<typeof setupMaster>[3];
} = {}) {
  const root = options.root ?? (await gitRepo({ label, ...options.repository })).root;
  const git = (...args: string[]) => runGit(root, ...args);
  if (!options.root) git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const credentialDirectory = options.input?.credentialDirectory ?? await temporaryDirectory(`${label}-credentials`);
  const setup = await setupMaster(root, {
    url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'),
    cliPath: fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url)), credentialDirectory,
    ...options.input,
  }, options.fetcher ?? coordinatorStatus, options.dependencies);
  const token = async (name: string) => { const file = join(credentialDirectory, `${name}.token`); await writeFile(file, `${name}-token-`.padEnd(40, 'x'), { mode: 0o600 }); return file; };
  return { root, git, credentialDirectory, credentials: credentialDirectory, setup, token };
}
