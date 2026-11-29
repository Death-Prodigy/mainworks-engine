// GY-3711: The layout names are chosen once, at install, from what exists: an
// install that already has the legacy layout keeps it unchanged; a fresh one takes the Mainworks
// names. Every reader asks these helpers, which only look at what the install created.
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setting } from '../setting.js';

/** A checkout's own state directory: `.mainworks` once a fresh install chose it, else `.graphyard`. */
export function stateDirectory(root: string) {
  const fresh = resolve(root, '.mainworks');
  return existsSync(fresh) ? fresh : resolve(root, '.graphyard');
}
/** The default config home: `~/.config/mainworks` once a fresh install chose it, else `~/.config/graphyard`. */
export function defaultConfigHome(home = homedir()) {
  const fresh = resolve(home, '.config', 'mainworks');
  return existsSync(fresh) ? fresh : resolve(home, '.config', 'graphyard');
}
/**
 * If `configDir` is `<home>/.config/mainworks` or `<home>/.config/graphyard`, returns both
 * standard config homes under that `.config`; null for a custom config home outside that pair.
 */
export function standardConfigPair(configDir: string): { mainworks: string; legacy: string } | null {
  const resolved = resolve(configDir), name = basename(resolved), dotConfig = dirname(resolved);
  if ((name !== 'mainworks' && name !== 'graphyard') || basename(dotConfig) !== '.config') return null;
  return { mainworks: join(dotConfig, 'mainworks'), legacy: join(dotConfig, 'graphyard') };
}
/**
 * The one install-directory lookup (GY-4135): under an explicit config home when given (or
 * `MAINWORKS_CONFIG_HOME` / `GRAPHYARD_CONFIG_HOME`), else under `~/.config/mainworks/<installId>`
 * or `~/.config/graphyard/<installId>`, whichever holds the install — preferring the host's
 * `defaultConfigHome(home)` when both or neither exist.
 */
export function resolveInstallDirectory(installId: string, options: { configHome?: string; home?: string } = {}): string {
  const explicit = options.configHome ?? (options.home === undefined ? setting('CONFIG_HOME') : undefined);
  if (explicit) return resolve(explicit, installId);
  const home = options.home ?? homedir();
  const preferred = defaultConfigHome(home);
  const other = basename(preferred) === 'mainworks' ? resolve(home, '.config', 'graphyard') : resolve(home, '.config', 'mainworks');
  if (existsSync(resolve(preferred, installId))) return resolve(preferred, installId);
  if (existsSync(resolve(other, installId))) return resolve(other, installId);
  return resolve(preferred, installId);
}
export type UnitPrefix = 'mainworks' | 'graphyard';
/** The prefix of the units the install at ROOT names: `mainworks-*` for a fresh install, `graphyard-*` otherwise. */
export const unitPrefix = (root: string): UnitPrefix => basename(stateDirectory(root)) === '.mainworks' ? 'mainworks' : 'graphyard';
/** The prefix of host units named by install id alone (the local provider's server), from the config home the install chose. */
export const configUnitPrefix = (home = homedir(), configHome?: string): UnitPrefix => {
  const explicit = configHome ?? setting('CONFIG_HOME');
  if (explicit) return standardConfigPair(explicit) && basename(resolve(explicit)) === 'mainworks' ? 'mainworks' : 'graphyard';
  return basename(defaultConfigHome(home)) === 'mainworks' ? 'mainworks' : 'graphyard';
};

/**
 * The one install-time choice: a checkout with no `.graphyard` gets `.mainworks`, and a home with no
 * `~/.config/graphyard` gets `~/.config/mainworks` (unless a config home is set). Nothing is moved.
 */
export function chooseInstallLayout(root: string | null, home = homedir()) {
  if (root && !existsSync(resolve(root, '.graphyard'))) mkdirSync(resolve(root, '.mainworks'), { recursive: true, mode: 0o700 });
  if (!setting('CONFIG_HOME') && !existsSync(resolve(home, '.config', 'graphyard'))) mkdirSync(resolve(home, '.config', 'mainworks'), { recursive: true, mode: 0o700 });
}
