import { parseArgs } from 'node:util';
import { defineCommands } from './registry.js';

export const pathsCommands = defineCommands([{
  name: 'paths',
  help: [
    '  paths [--install NAME] [--json]',
    '                                Print the real config directory, credentials file, deploy env file,',
    '                                loop and deploy unit names, pinned CLI release, checkout and inbox',
    '                                for an install, each read from where the code uses it',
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
