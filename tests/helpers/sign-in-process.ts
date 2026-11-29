import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const entry = fileURLToPath(new URL('./sign-in-server.ts', import.meta.url));
let bundled: Promise<string> | null = null;

// Bundle sign-in-server.ts once per worker process so repeated restarts fork plain Node instead of
// transpiling ~550 TypeScript modules through tsx on every start (GY-4173).
function builtSignInServer(): Promise<string> {
  return bundled ??= (async () => {
    const outfile = join(root, '.graphyard', 'test-data', `sign-in-server-${process.pid}.mjs`);
    mkdirSync(dirname(outfile), { recursive: true });
    const { build } = await import('esbuild');
    await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', logLevel: 'warning', absWorkingDir: root });
    process.once('exit', () => { try { unlinkSync(outfile); } catch { /* already gone */ } });
    return outfile;
  })();
}

export async function signInProcess(database: string) {
  const child = fork(await builtSignInServer(), [database], { execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  return { url, close: async () => { const ended = once(child, 'exit'); child.send('stop'); await ended; } };
}
