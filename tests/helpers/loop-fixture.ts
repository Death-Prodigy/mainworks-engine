import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod';
import { emptyDaemonState, type DaemonState } from '../../src/daemon/state.js';
import type { DaemonEffects } from '../../src/daemon/effects.js';
import { masterConfigSchema, type MasterConfig } from '../../src/master/profiles.js';

const launcher = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));
export type LoopConfigOverrides = Partial<Omit<z.input<typeof masterConfigSchema>, 'run'>> & { run?: Record<string, unknown> };

export function loopConfig(overrides: LoopConfigOverrides = {}): MasterConfig {
  return masterConfigSchema.parse({
    version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: launcher,
    repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [],
    ...overrides,
  });
}

export function loopEffects(overrides: Partial<DaemonEffects> = {}): DaemonEffects {
  return {
    agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}),
    snapshot: async () => ({ work: [], now: new Date().toISOString() }), closeSession: () => {}, dispatch: async () => {}, persist: async () => {},
    ...overrides,
  };
}

export function loopState(config: MasterConfig = loopConfig()): DaemonState {
  return emptyDaemonState(config);
}

export function loopFixture(options: { config?: LoopConfigOverrides; effects?: Partial<DaemonEffects> } = {}) {
  const config = loopConfig(options.config);
  return { config, state: loopState(config), effects: loopEffects(options.effects) };
}

export async function loopConfigWithToken(label: string, overrides: LoopConfigOverrides = {}, token = 'coordinator-token-'.padEnd(40, 'x')) {
  const { temporaryDirectory } = await import('./temp-dirs.js');
  const directory = await temporaryDirectory(label);
  const credentialFile = join(directory, 'coordinator.token');
  await writeFile(credentialFile, token, { mode: 0o600 });
  return { directory, credentialFile, config: loopConfig({ credentialFile, ...overrides }) };
}
