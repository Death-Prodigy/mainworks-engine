import { checkAccountLive } from '../../src/fleet.js';
import { hostAccountsVariable } from '../../src/host-accounts.js';
import { applyRegistryMutation } from '../../src/model-boundary/registry.js';
import { emptyRegistry, proposedRuntimes } from '../../src/model/registry.js';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { temporaryDirectory } from './temp-dirs.js';

/** Isolated OpenCode data home, optional login and executable; callers supply the runtime's behavior. */
export async function opencodeFixture(label: string, options: { parent?: string; home?: string; executable?: string; auth?: unknown; taken?: boolean } = {}) {
  const root = await realpath(await temporaryDirectory(label, options.parent));
  const home = options.home ?? root;
  const bin = await temporaryDirectory('bin', root), command = join(bin, options.executable ?? 'opencode');
  const xdg = { XDG_DATA_HOME: home, XDG_STATE_HOME: await temporaryDirectory('state', root), XDG_CACHE_HOME: await temporaryDirectory('cache', root), XDG_CONFIG_HOME: await temporaryDirectory('config', root) };
  await mkdir(home, { recursive: true });
  if (options.auth !== undefined) {
    await mkdir(join(home, 'opencode'), { recursive: true });
    await writeFile(join(home, 'opencode', 'auth.json'), JSON.stringify(options.auth), { mode: 0o600 });
  }
  if (options.taken) await writeFile(join(home, 'opencode', 'taken'), '');
  const stub = async (source: string) => { await writeFile(command, source, { mode: 0o755 }); return command; };
  return { root, home, bin, command, xdg, env: { ...xdg, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` }, stub };
}

/** A Z.AI login file, optionally recognized by the auth-list stub. */
export async function opencodeHome(name: string, parent: string, taken = false) {
  return (await opencodeFixture(name, { parent, auth: { 'zai-coding-plan': { type: 'api', key: `${name}-key` } }, taken })).home;
}

/** Registry-backed probe using the same isolated home and caller-defined OpenCode stub. */
export async function opencodeProbe(label: string, modelId: string, now: number, options: { name?: string; environment?: Record<string, string>; at?: number } = {}) {
  process.env[hostAccountsVariable] = await temporaryDirectory(`${label}-host`);
  const fixture = await opencodeFixture(label, { executable: 'opencode.cjs' }), name = options.name ?? 'opencode-b', model = modelId.split('/')[1]!;
  const runtime = structuredClone(proposedRuntimes.find(entry => entry.name === 'opencode')!);
  if (options.environment) runtime.launch.environment = options.environment;
  const registry = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: [runtime], models: [{ name: model, id: modelId }],
    accounts: [{ name, runtime: 'opencode', model, credential: { host: 'host', home: fixture.home } }],
    roles: [{ name: 'worker', accounts: [name], concurrency: 1 }], reason: `${label} fixture`,
  }, { actor: 'operator', at: new Date(options.at ?? now).toISOString() }).registry;
  const account = registry.accounts[0]!;
  const check = (smoke: Parameters<typeof checkAccountLive>[2] & {}) => checkAccountLive(account, registry.runtimes[0]!, { now: () => now, ...smoke }, modelId);
  return { ...fixture, registry, account, check };
}
