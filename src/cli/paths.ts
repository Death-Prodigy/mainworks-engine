import { parseArgs } from 'node:util';
import { defineCommands } from './registry.js';

export const pathsCommands = defineCommands([{
  name: 'paths',
  help: [
    '  paths [--install NAME] [--json]',
    '                                Print where an install keeps its files and units',
  ],
  readsConnection: () => false,
  async run(context) {
    const { values } = parseArgs({
      args: context.rest,
      options: { install: { type: 'string' }, json: { type: 'boolean' } },
      allowPositionals: false,
    });
    const { renderInstallPaths, resolveInstallPaths } = await import('../install/paths.js');
    const paths = await resolveInstallPaths({ ...(values.install ? { install: values.install } : {}) });
    console.log(values.json ? JSON.stringify(paths, null, 2) : renderInstallPaths(paths));
  },
}]);
