import { join } from 'node:path';
import type { UpDependencies, UpEvent } from '../../src/up.js';

export type UpDependenciesOverrides = Partial<UpDependencies> & { events?: UpEvent[] };

export function upDependenciesFixture(root: string, overrides: UpDependenciesOverrides = {}): UpDependencies {
  const { events, ...rest } = overrides;
  let clock = 0;
  return {
    root, pollMs: 1, emit: events ? event => { events.push(event); } : () => {},
    now: () => clock, sleep: async ms => { clock += ms; await new Promise<void>(accept => setImmediate(accept)); },
    serverUrl: async () => 'http://127.0.0.1:4310', masterToken: async () => 'm'.repeat(40), operatorToken: async () => 'a'.repeat(40),
    status: async () => null, publishOnboarding: async () => null,
    installDirectory: () => join(root, 'install'), ensureDeployKey: async directory => join(directory, 'deploy-key'),
    gh: async () => ({ code: 0, stdout: '{}', stderr: '' }), git: async () => ({ code: 0, stdout: '', stderr: '' }),
    cli: async () => ({ code: 0, stdout: '{}' }),
    ...rest,
  };
}
