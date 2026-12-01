import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { schemaAt } from '../../src/cli/upgrade.js';
import type { InstallRecord } from '../../src/install/secrets.js';
import { Store } from '../../src/store.js';
import { git as gitIn, gitRepo } from './git-repo.js';
import { until } from './until.js';

// GY-4505: the upgrade tests' shared fixture: an installation's CLI checkout of this repository's
// code, borrowed through its objects and node_modules, and the older schema generation to start from.
export const repositoryRoot = new URL('../..', import.meta.url).pathname;
const lineage = 'src/store/schema-lineage.ts';

export const localRecord = { version: 1, installId: 'acme-app', repository: 'acme/app', provider: 'local', baseBranch: 'main', reviewPolicy: 'agent', principals: [], noGithubApp: true,
  deployment: { local: true, port: 4999, image: null }, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() } as unknown as InstallRecord;

let modules = repositoryRoot;
while (!existsSync(join(modules, 'node_modules'))) modules = dirname(modules);
const objects = join(gitIn(repositoryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'objects');

/** A scratch repository detached at `commit` of this repository, with its node_modules linked in. */
export async function cliCheckout(commit: string, label: string) {
  const { root, git } = await gitRepo({ label });
  await writeFile(join(root, '.git/objects/info/alternates'), `${objects}\n`);
  await promisify(execFile)('git', ['-C', root, 'checkout', '--quiet', '--detach', commit]);
  await symlink(join(modules, 'node_modules'), join(root, 'node_modules'));
  await writeFile(join(root, '.git/info/exclude'), 'node_modules\n');
  return { root, git };
}

/** A revision at least `generationsBehind` schema generations behind `newer` (falling back to any older generation). */
export function olderGenerationRevision(repo: string, newer: string, generationsBehind: number): { revision: string; schema: number } {
  const generation = (revision: string) => { try { return schemaAt(gitIn(repo, 'show', `${revision}:${lineage}`)); } catch { return null; } };
  const newest = generation(newer);
  if (newest === null) throw new Error(`${newer} has no ${lineage}`);
  const target = Math.max(1, newest - generationsBehind);
  let fallback: { revision: string; schema: number } | null = null;
  for (const commit of gitIn(repo, 'log', '--format=%H', newer, '--', lineage).split('\n').filter(Boolean)) {
    const parentSchema = generation(`${commit}^`);
    if (parentSchema === null || parentSchema >= newest) continue;
    const revision = gitIn(repo, 'rev-parse', `${commit}^`);
    if (parentSchema <= target) return { revision, schema: parentSchema };
    if (!fallback || parentSchema < fallback.schema) fallback = { revision, schema: parentSchema };
  }
  if (fallback) return fallback;
  throw new Error(`no revision before ${newer} holds a generation older than ${newest}`);
}

/** Run the checkout's CLI from source against `dbUrl`. */
export const cliRun = (root: string, dbUrl: string, ...args: string[]) =>
  execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64_000_000, env: { ...process.env, DATABASE_URL: dbUrl } });

export const schemaOf = async (dbUrl: string) => { const store = new Store(dbUrl); try { return await store.schema(); } finally { await store.close(); } };

/**
 * The install's server on `port`, as its runtime starts it: a checkout's code on the install's database.
 * `serve` (re)starts it at `commit`, waits until /healthz reports that commit; `stop` ends it.
 */
export function checkoutServer(port: number) {
  let server: ChildProcess | null = null;
  const stop = async () => { const running = server; if (running && running.exitCode === null) await new Promise(resolve => { running.once('exit', resolve); running.kill(); }); };
  const serve = async (root: string, commit: string, dbUrl: string, args = ['--import', 'tsx', 'src/server.ts']): Promise<void> => {
    await stop();
    const { DATABASE_URL: _d, GRAPHYARD_VERSION: _v, GRAPHYARD_BUILD_REVISION: _r, GRAPHYARD_BUILD_SHA: _s, NODE_OPTIONS: _n, ...host } = process.env;
    server = spawn(process.execPath, args, { cwd: root, stdio: 'ignore',
      env: { ...host, DATABASE_URL: dbUrl, HOST: '127.0.0.1', PORT: String(port), GRAPHYARD_VERSION: `unreleased ${commit.slice(0, 12)}`, GRAPHYARD_BUILD_REVISION: commit,
        GRAPHYARD_PRINCIPALS: JSON.stringify([{ id: 'admin', role: 'admin', token: 'a'.repeat(32) }]) } });
    await until(async () => {
      try { const body = await (await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { connection: 'close' } })).json() as { commit?: string }; return body.commit === commit; } catch { return false; }
    }, `the server answers /healthz at ${commit}`, 60_000, 100);
  };
  return { serve, stop, pid: () => server?.pid };
}
