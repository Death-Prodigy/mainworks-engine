// Concern: GY-4125 — print every real path an install uses, each read from where the code uses it,
// whether the install lives under ~/.config/mainworks or ~/.config/graphyard.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setting } from '../setting.js';
import { masterInboxDirectory } from '../master/inbox.js';
import { currentCliPath, installLauncherPath, resolvedLauncher } from './cli-release.js';
import { stateDirectory, type UnitPrefix } from './layout.js';
import { localPaths } from './local-runtime.js';
import { readInstallRecord, tokenFile, type InstallRecord } from './secrets.js';
import { installIdFor } from './types.js';
import { deployUnitOf, installSlug, perInstallUnits, readInstallUnits, unitCheckout, userUnitDirectory } from './units.js';

export interface InstallPaths {
  install: string;
  configDir: string;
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

const real = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };
const isDir = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

/** The config homes checked for installs: CONFIG_HOME when set, else ~/.config/mainworks then ~/.config/graphyard. */
export function installConfigHomes(options: Pick<ResolveInstallPathsOptions, 'home' | 'configHome' | 'env'> = {}): string[] {
  const env = options.env ?? process.env;
  const override = options.configHome ?? setting('CONFIG_HOME', env);
  if (override) return [resolve(override)];
  const home = options.home ?? (env.HOME?.trim() || homedir());
  return [resolve(home, '.config', 'mainworks'), resolve(home, '.config', 'graphyard')];
}

const ignoredConfigEntries = new Set(['machine', 'masters']);

function discoverInstalls(homes: string[]): { name: string; dir: string }[] {
  const found: { name: string; dir: string }[] = [];
  const seen = new Set<string>();
  for (const base of homes) {
    let entries;
    try { entries = readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || ignoredConfigEntries.has(entry.name)) continue;
      const dir = join(base, entry.name);
      const looksLikeInstall = existsSync(join(dir, 'install.json'))
        || existsSync(join(dir, 'tokens'))
        || existsSync(join(dir, 'compose', 'server.env'))
        || existsSync(localPaths(dir).environment);
      if (!looksLikeInstall || seen.has(dir)) continue;
      seen.add(dir);
      found.push({ name: entry.name, dir });
    }
  }
  return found;
}

function checkoutFromCwd(cwd: string): string | null {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (top) return resolve(top);
  } catch { /* not inside a git worktree */ }
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, '.mainworks', 'master.json')) || existsSync(join(current, '.graphyard', 'master.json'))
      || existsSync(join(current, '.mainworks', 'connection.json')) || existsSync(join(current, '.graphyard', 'connection.json'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function repositoryOfCheckout(root: string): string | null {
  const master = readJson(join(stateDirectory(root), 'master.json'));
  if (typeof master?.repository === 'string' && master.repository.trim()) return master.repository.trim();
  try {
    const url = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;
  } catch { return null; }
}

function findConfigDirByName(name: string, homes: string[]): { install: string; configDir: string } | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  if (trimmed.includes('/')) {
    try { candidates.push(installIdFor(trimmed)); } catch { /* ignore invalid repo format */ }
  }
  for (const candidate of candidates) {
    for (const base of homes) {
      const dir = join(base, candidate);
      if (existsSync(join(dir, 'install.json'))) return { install: candidate, configDir: dir };
    }
  }
  for (const candidate of candidates) {
    for (const base of homes) {
      const dir = join(base, candidate);
      if (isDir(dir)) return { install: candidate, configDir: dir };
    }
  }
  return null;
}

function findCheckoutInUnits(install: string, record: InstallRecord | null, unitDirectory: string, home: string): { checkout: string; loopUnit: string } | null {
  let entries: string[];
  try { entries = readdirSync(unitDirectory); } catch { return null; }
  const wantedSlug = record?.repository ? installSlug(record.repository) : install;
  for (const name of entries) {
    if (!/^(?:graphyard|mainworks)-master[A-Za-z0-9@._-]*\.service$/.test(name)) continue;
    let text: string;
    try { text = readFileSync(join(unitDirectory, name), 'utf8'); } catch { continue; }
    const working = unitCheckout(text, home).workingDirectory;
    if (!working || !existsSync(working)) continue;
    const checkout = resolve(working);
    const byName = name === `mainworks-master-${wantedSlug}.service` || name === `graphyard-master-${wantedSlug}.service`;
    const repo = repositoryOfCheckout(checkout);
    const byRepo = repo !== null && (repo === record?.repository || (() => { try { return installIdFor(repo) === install; } catch { return false; } })());
    if (byName || byRepo) return { checkout, loopUnit: name };
  }
  return null;
}

function findCheckoutInCompose(configDir: string): string | null {
  let text: string;
  try { text = readFileSync(join(configDir, 'compose', 'compose.yaml'), 'utf8'); } catch { return null; }
  const match = /"([^"]+):\/repo"/.exec(text);
  return match?.[1] && existsSync(match[1]) ? resolve(match[1]) : null;
}

function findUnitByName(install: string, record: InstallRecord | null, unitDirectory: string): string | null {
  let entries: string[];
  try { entries = readdirSync(unitDirectory); } catch { return null; }
  const wantedSlug = record?.repository ? installSlug(record.repository) : install;
  for (const prefix of ['mainworks', 'graphyard'] as const) {
    const candidate = `${prefix}-master-${wantedSlug}.service`;
    if (entries.includes(candidate)) return candidate;
  }
  return null;
}

function resolveCliRelease(configDir: string, checkout: string | null, master: any): string | null {
  const published = real(currentCliPath(configDir));
  if (published) return published;
  const launcher = installLauncherPath(configDir);
  if (existsSync(launcher)) return resolvedLauncher(launcher) ?? real(launcher) ?? launcher;
  if (checkout) {
    const active = real(join(stateDirectory(checkout), 'cli-current'));
    if (active) return active;
    if (typeof master?.cliPath === 'string' && master.cliPath.trim()) return master.cliPath.trim();
    const connection = readJson(join(stateDirectory(checkout), 'connection.json'));
    if (typeof connection?.cliPath === 'string' && connection.cliPath.trim()) return connection.cliPath.trim();
  }
  return null;
}

function resolveCredentialsFile(configDir: string, install: string, record: InstallRecord | null, checkout: string | null, master: any): string | null {
  if (typeof master?.credentialFile === 'string' && master.credentialFile.trim()) return resolve(master.credentialFile.trim());
  const coordinator = record?.principals.find(entry => entry.role === 'coordinator');
  if (coordinator) return tokenFile(configDir, coordinator.id);
  const defaultToken = tokenFile(configDir, `${install}-master`);
  if (existsSync(defaultToken)) return defaultToken;
  if (checkout) {
    const connection = join(stateDirectory(checkout), 'connection.json');
    if (existsSync(connection)) return connection;
  }
  return null;
}

function resolveDeployEnvFile(configDir: string, record: InstallRecord | null): string {
  const localEnv = localPaths(configDir).environment;
  const composeEnv = join(configDir, 'compose', 'server.env');
  if (record?.provider === 'local') return localEnv;
  if (record?.provider === 'compose') return composeEnv;
  return !existsSync(composeEnv) && existsSync(localEnv) ? localEnv : composeEnv;
}

export async function resolveInstallPaths(options: ResolveInstallPathsOptions = {}): Promise<InstallPaths> {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME?.trim() || homedir());
  const cwd = resolve(options.cwd ?? process.cwd());
  const unitDirectory = options.unitDirectory ?? userUnitDirectory(env);
  const homes = installConfigHomes({ home, configHome: options.configHome, env });

  const cwdCheckout = checkoutFromCwd(cwd);
  let target: { install: string; configDir: string } | null = null;
  let checkout: string | null = null;

  if (options.install) {
    target = findConfigDirByName(options.install, homes);
    if (!target) {
      const available = discoverInstalls(homes).map(entry => entry.name);
      throw new Error(`No install named ${options.install} found under ${homes.join(' or ')}${available.length ? ` (available: ${available.join(', ')})` : ''}`);
    }
  } else {
    if (cwdCheckout) {
      const repo = repositoryOfCheckout(cwdCheckout);
      if (repo) {
        target = findConfigDirByName(repo, homes);
        if (target) checkout = cwdCheckout;
      }
      if (!target) {
        const master = readJson(join(stateDirectory(cwdCheckout), 'master.json'));
        if (typeof master?.credentialFile === 'string') {
          const inferred = dirname(dirname(resolve(master.credentialFile)));
          if (existsSync(join(inferred, 'install.json'))) {
            target = { install: basename(inferred), configDir: inferred };
            checkout = cwdCheckout;
          }
        }
      }
    }
    if (!target) {
      const available = discoverInstalls(homes);
      if (available.length === 1) {
        target = { install: available[0]!.name, configDir: available[0]!.dir };
      } else if (available.length > 1) {
        throw new Error(`Multiple installs found (${available.map(entry => entry.name).join(', ')}); pass --install NAME`);
      } else {
        throw new Error(`No install found under ${homes.join(' or ')}; pass --install NAME`);
      }
    }
  }

  const record = await readInstallRecord(target.configDir).catch(() => null);

  let unitFromScan: string | null = null;
  if (!checkout && cwdCheckout) {
    const repo = repositoryOfCheckout(cwdCheckout);
    if (repo && (repo === record?.repository || (() => { try { return installIdFor(repo) === target.install; } catch { return false; } })())) {
      checkout = cwdCheckout;
    }
  }
  if (!checkout) {
    const fromUnits = findCheckoutInUnits(target.install, record, unitDirectory, home);
    if (fromUnits) {
      checkout = fromUnits.checkout;
      unitFromScan = fromUnits.loopUnit;
    }
  }
  if (!checkout) checkout = findCheckoutInCompose(target.configDir);

  const master = checkout ? readJson(join(stateDirectory(checkout), 'master.json')) : null;

  let loopUnit: string | null = null;
  let deployUnit: string | null = null;
  if (checkout) {
    try {
      const units = readInstallUnits(checkout, unitDirectory, home);
      loopUnit = units.master;
      deployUnit = deployUnitOf(units);
    } catch { /* fall through to unit scan / derivation */ }
  }
  if (!loopUnit) {
    loopUnit = unitFromScan ?? findUnitByName(target.install, record, unitDirectory);
    if (!loopUnit && record?.repository) {
      const prefix: UnitPrefix = basename(dirname(target.configDir)) === 'mainworks' ? 'mainworks' : 'graphyard';
      loopUnit = perInstallUnits(record.repository, prefix).master;
    }
    if (loopUnit) deployUnit = deployUnitOf({ master: loopUnit });
  }

  return {
    install: target.install,
    configDir: target.configDir,
    credentialsFile: resolveCredentialsFile(target.configDir, target.install, record, checkout, master),
    deployEnvFile: resolveDeployEnvFile(target.configDir, record),
    loopUnit,
    deployUnit,
    cliRelease: resolveCliRelease(target.configDir, checkout, master),
    checkout,
    inbox: checkout ? masterInboxDirectory(checkout) : null,
  };
}

export function renderInstallPaths(paths: InstallPaths): string {
  const rows: [string, string | null][] = [
    ['install', paths.install],
    ['config', paths.configDir],
    ['credentials', paths.credentialsFile],
    ['deploy env', paths.deployEnvFile],
    ['loop unit', paths.loopUnit],
    ['deploy unit', paths.deployUnit],
    ['cli release', paths.cliRelease],
    ['checkout', paths.checkout],
    ['inbox', paths.inbox],
  ];
  return rows.map(([label, value]) => `${label.padEnd(13)}${value ?? 'none'}`).join('\n');
}
