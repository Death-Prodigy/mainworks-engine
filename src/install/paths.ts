// Concern: GY-4125 — print every real path an install uses, each read from where the code uses it,
// whether the install lives under ~/.config/mainworks or ~/.config/graphyard.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setting } from '../setting.js';
import { currentCliPath, installLauncherPath, resolvedLauncher } from './cli-release.js';
import { stateDirectory } from './layout.js';
import { installInboxDirectory, readInstallRecord, tokenFile, type InstallRecord } from './secrets.js';
import { installIdFor } from './types.js';
import { deployUnitOf, installSlug, installUnitsPath, legacyLoopUnit, readInstallUnits, unitCheckout, userUnitDirectory } from './units.js';

export interface InstallPaths {
  install: string;
  configDir: string | null;
  credentialsFile: string | null;
  deployEnvFile: string | null;
  loopUnit: string | null;
  deployUnit: string | null;
  cliRelease: string | null;
  checkout: string | null;
  inbox: string | null;
}

export interface ResolveInstallPathsOptions {
  install?: string;
  cwd?: string;
  home?: string;
  configHome?: string;
  unitDirectory?: string;
  env?: NodeJS.ProcessEnv;
}

type Target = { install: string; configDir: string | null };

const real = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };
const isDir = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
const readDir = (path: string): string[] => { try { return readdirSync(path); } catch { return []; } };
const readText = (path: string): string | null => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
const readJson = (path: string): any => { try { return JSON.parse(readText(path) ?? ''); } catch { return null; } };
const existing = (path: string): string | null => (existsSync(path) ? path : null);
const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const masterOf = (checkout: string): any => readJson(join(stateDirectory(checkout), 'master.json'));
const tryInstallId = (repo: string): string | null => { try { return installIdFor(repo); } catch { return null; } };
const matchesInstall = (repo: string | null, install: string, expectedRepo?: string | null): boolean =>
  repo !== null && (repo === expectedRepo || tryInstallId(repo) === install);
const configDirFromMaster = (master: any): string | null => {
  const cred = nonEmpty(master?.credentialFile);
  return cred ? dirname(dirname(resolve(cred))) : null;
};
const git = (cwd: string, ...args: string[]): string | null => {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
};
const unitNamesFor = (install: string, record: InstallRecord | null): string[] => {
  const slug = record?.repository ? installSlug(record.repository) : install;
  return [`mainworks-master-${slug}.service`, `graphyard-master-${slug}.service`];
};

function throwInstallNotFound(homes: string[], available: string[], confined: boolean, name?: string): never {
  if (!available.length && confined) {
    throw new Error(`The install record${name ? ` for ${name}` : ''} is hidden from this session (checked ${homes.join(' and ')}); read it from an unconfined host process or pass a readable config home`);
  }
  const scope = name ? `named ${name} ` : '';
  throw new Error(`No install ${scope}found under ${homes.join(' or ')}${available.length ? ` (available: ${available.join(', ')})` : '; run mainworks up --repo OWNER/NAME'}`);
}

/** The config homes checked for installs: CONFIG_HOME when set, else ~/.config/mainworks then ~/.config/graphyard. */
export function installConfigHomes(options: Pick<ResolveInstallPathsOptions, 'home' | 'configHome' | 'env'> = {}): string[] {
  const env = options.env ?? process.env;
  const override = options.configHome ?? setting('CONFIG_HOME', env);
  if (override) return [resolve(override)];
  const home = options.home ?? (env.HOME?.trim() || homedir());
  return [resolve(home, '.config', 'mainworks'), resolve(home, '.config', 'graphyard')];
}

function discoverInstalls(homes: string[]): { name: string; dir: string }[] {
  const found: { name: string; dir: string }[] = [];
  const seen = new Set<string>();
  for (const base of homes) {
    for (const name of readDir(base)) {
      const dir = join(base, name);
      if (name === 'machine' || name === 'masters' || seen.has(dir) || !isDir(dir)) continue;
      if (['install.json', 'tokens', 'deploy.env'].some(item => existsSync(join(dir, item)))) {
        seen.add(dir);
        found.push({ name, dir });
      }
    }
  }
  return found;
}

function checkoutFromCwd(cwd: string): string | null {
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (top) return resolve(top);
  for (let current = resolve(cwd); ; current = dirname(current)) {
    if (['.mainworks', '.graphyard'].some(dir => existsSync(join(current, dir, 'master.json')) || existsSync(join(current, dir, 'connection.json')))) return current;
    if (dirname(current) === current) return null;
  }
}

function repositoryOfCheckout(root: string): string | null {
  const repo = nonEmpty(masterOf(root)?.repository);
  if (repo) return repo;
  const url = git(root, 'config', '--get', 'remote.origin.url');
  return url ? /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null : null;
}

function findConfigDirByName(name: string, homes: string[]): { install: string; configDir: string } | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const id = tryInstallId(trimmed);
  const candidates = id ? [trimmed, id] : [trimmed];
  for (const match of [(dir: string) => existsSync(join(dir, 'install.json')), isDir]) {
    for (const install of candidates) {
      const configDir = homes.map(base => join(base, install)).find(match);
      if (configDir) return { install, configDir };
    }
  }
  return null;
}

function findCheckoutInUnits(install: string, record: InstallRecord | null, unitDirectory: string, home: string): { checkout: string; loopUnit: string } | null {
  const expected = new Set(unitNamesFor(install, record));
  for (const name of readDir(unitDirectory)) {
    if (!/^(?:graphyard|mainworks)-master[A-Za-z0-9@._-]*\.service$/.test(name)) continue;
    const text = readText(join(unitDirectory, name));
    const working = text ? unitCheckout(text, home).workingDirectory : null;
    if (!working || !existsSync(working)) continue;
    const checkout = resolve(working);
    if (expected.has(name) || matchesInstall(repositoryOfCheckout(checkout), install, record?.repository)) return { checkout, loopUnit: name };
  }
  return null;
}

function findCheckoutInCompose(configDir: string): string | null {
  const match = /"([^"]+):\/repo"/.exec(readText(join(configDir, 'compose', 'compose.yaml')) ?? '');
  return match?.[1] && existsSync(match[1]) ? resolve(match[1]) : null;
}

const findUnitByName = (install: string, record: InstallRecord | null, unitDirectory: string): string | null =>
  unitNamesFor(install, record).find(name => existsSync(join(unitDirectory, name))) ?? null;

function resolveCliRelease(configDir: string | null, checkout: string | null, master: any): string | null {
  if (configDir) {
    const published = real(currentCliPath(configDir));
    if (published) return published;
    const launcher = installLauncherPath(configDir);
    if (existsSync(launcher)) return resolvedLauncher(launcher) ?? real(launcher) ?? launcher;
  }
  if (!checkout) return null;
  const state = stateDirectory(checkout);
  return real(join(state, 'cli-current')) ?? nonEmpty(master?.cliPath) ?? nonEmpty(readJson(join(state, 'connection.json'))?.cliPath);
}

function resolveCredentialsFile(configDir: string | null, install: string, record: InstallRecord | null, checkout: string | null, master: any): string | null {
  const fromMaster = nonEmpty(master?.credentialFile);
  if (fromMaster) return resolve(fromMaster);
  if (configDir) {
    const coordinator = record?.principals.find(entry => entry.role === 'coordinator');
    if (coordinator) return tokenFile(configDir, coordinator.id);
    const defaultToken = existing(tokenFile(configDir, `${install}-master`));
    if (defaultToken) return defaultToken;
  }
  return checkout ? existing(join(stateDirectory(checkout), 'connection.json')) : null;
}

function targetFromCheckout(cwdCheckout: string, installFilter?: string): Target | null {
  const master = masterOf(cwdCheckout);
  if (!master && !existsSync(installUnitsPath(cwdCheckout))) return null;
  const configDir = configDirFromMaster(master);
  const repo = repositoryOfCheckout(cwdCheckout);
  const install = (configDir && basename(configDir)) || (repo && tryInstallId(repo)) || basename(cwdCheckout);
  if (installFilter) {
    const filter = installFilter.trim();
    if (filter !== install && !matchesInstall(filter, install, repo)) return null;
  }
  return { install, configDir };
}

function resolveTarget(installName: string | undefined, cwdCheckout: string | null, homes: string[], confined: boolean): { target: Target; checkout: string | null } {
  if (installName) {
    const byName = findConfigDirByName(installName, homes);
    if (byName) return { target: byName, checkout: null };
    const fromCheckout = cwdCheckout ? targetFromCheckout(cwdCheckout, installName) : null;
    if (fromCheckout) return { target: fromCheckout, checkout: cwdCheckout };
    throwInstallNotFound(homes, discoverInstalls(homes).map(entry => entry.name), confined, installName);
  }
  if (cwdCheckout) {
    const repo = repositoryOfCheckout(cwdCheckout);
    const byRepo = repo ? findConfigDirByName(repo, homes) : null;
    if (byRepo) return { target: byRepo, checkout: cwdCheckout };
    const inferred = configDirFromMaster(masterOf(cwdCheckout));
    if (inferred && existsSync(join(inferred, 'install.json'))) return { target: { install: basename(inferred), configDir: inferred }, checkout: cwdCheckout };
  }
  const available = discoverInstalls(homes);
  if (available.length === 1) return { target: { install: available[0]!.name, configDir: available[0]!.dir }, checkout: null };
  if (available.length > 1) throw new Error(`Multiple installs found (${available.map(entry => entry.name).join(', ')}); pass --install NAME`);
  const fromCheckout = cwdCheckout ? targetFromCheckout(cwdCheckout) : null;
  if (fromCheckout) return { target: fromCheckout, checkout: cwdCheckout };
  throwInstallNotFound(homes, [], confined);
}

export async function resolveInstallPaths(options: ResolveInstallPathsOptions = {}): Promise<InstallPaths> {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME?.trim() || homedir());
  const cwd = resolve(options.cwd ?? process.cwd());
  const unitDirectory = options.unitDirectory ?? userUnitDirectory(env);
  const homes = installConfigHomes({ home, configHome: options.configHome, env });

  const cwdCheckout = checkoutFromCwd(cwd);
  const confined = Boolean((cwdCheckout && (isDir(join(cwdCheckout, '.mainworks')) || isDir(join(cwdCheckout, '.graphyard')))) || setting('CONFINEMENT', env)?.trim());
  let { target, checkout } = resolveTarget(options.install, cwdCheckout, homes, confined);
  const record = target.configDir ? await readInstallRecord(target.configDir).catch(() => null) : null;

  let unitFromScan: string | null = null;
  if (!checkout && cwdCheckout && matchesInstall(repositoryOfCheckout(cwdCheckout), target.install, record?.repository)) checkout = cwdCheckout;
  if (!checkout) {
    const fromUnits = findCheckoutInUnits(target.install, record, unitDirectory, home);
    if (fromUnits) ({ checkout, loopUnit: unitFromScan } = fromUnits);
  }
  if (!checkout && target.configDir) checkout = findCheckoutInCompose(target.configDir);

  const master = checkout ? masterOf(checkout) : null;
  let loopUnit: string | null = null;
  let deployUnit: string | null = null;
  if (checkout && (existsSync(installUnitsPath(checkout)) || existsSync(join(unitDirectory, legacyLoopUnit)))) {
    try { const units = readInstallUnits(checkout, unitDirectory, home); loopUnit = units.master; deployUnit = deployUnitOf(units); } catch { /* fall through */ }
  }
  if (!loopUnit && (loopUnit = unitFromScan ?? findUnitByName(target.install, record, unitDirectory))) deployUnit = deployUnitOf({ master: loopUnit });

  return {
    install: target.install, configDir: target.configDir,
    credentialsFile: resolveCredentialsFile(target.configDir, target.install, record, checkout, master),
    deployEnvFile: target.configDir ? existing(join(target.configDir, 'deploy.env')) : null,
    loopUnit, deployUnit, cliRelease: resolveCliRelease(target.configDir, checkout, master), checkout,
    inbox: target.configDir ? installInboxDirectory(target.configDir) : null,
  };
}

export function renderInstallPaths(paths: InstallPaths): string {
  const rows: [string, string | null][] = [
    ['install', paths.install], ['config', paths.configDir], ['credentials', paths.credentialsFile],
    ['deploy env', paths.deployEnvFile], ['loop unit', paths.loopUnit], ['deploy unit', paths.deployUnit],
    ['cli release', paths.cliRelease], ['checkout', paths.checkout], ['inbox', paths.inbox],
  ];
  return rows.map(([label, value]) => `${label.padEnd(13)}${value ?? 'none'}`).join('\n');
}
