import { mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as SignInServer from './sign-in-server.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const entry = fileURLToPath(new URL('./sign-in-server.ts', import.meta.url));
/** A caller that already built the bundle names it here, so the processes it starts (Playwright workers) skip the build. */
export const signInServerBundleVariable = 'SIGN_IN_SERVER_BUNDLE';
let bundled: Promise<string> | null = null;
let loaded: Promise<typeof SignInServer> | null = null;

// Bundle sign-in-server.ts once per process (GY-4173): a Playwright worker would otherwise transform
// ~550 TypeScript modules through Babel. The bundle sits in a node_modules/ directory because
// Playwright's loader transforms every file outside one.
export function signInServerBundle(): Promise<string> {
  const named = process.env[signInServerBundleVariable];
  return bundled ??= named ? Promise.resolve(named) : (async () => {
    const outfile = join(root, '.graphyard', 'test-data', 'node_modules', `sign-in-server-${process.pid}.mjs`);
    mkdirSync(dirname(outfile), { recursive: true });
    const { build } = await import('esbuild');
    await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', logLevel: 'warning', absWorkingDir: root });
    process.once('exit', () => { try { unlinkSync(outfile); } catch { /* already gone */ } });
    return outfile;
  })();
}

/** The bundle's module: the server, the database helper and src/server/auth.ts's sign-in table, loaded without a TypeScript transform. */
export const signInServerModule = (): Promise<typeof SignInServer> => loaded ??= signInServerBundle().then(file => import(pathToFileURL(file).href));

// GY-4251: each start is a new store, engine and server in this process rather than a forked Node
// that loads the whole bundle again, so a restart costs milliseconds. The sign-in table belongs to the
// server instance, so nothing but the database carries over a restart.
export async function signInProcess(database: string) {
  return (await signInServerModule()).startSignInServer(database);
}

/** tests/helpers/sign-in-database.ts from the same bundle, so a Playwright spec loads no Store module tree of its own. */
export async function signInDatabase() {
  return (await signInServerModule()).signInDatabase();
}
