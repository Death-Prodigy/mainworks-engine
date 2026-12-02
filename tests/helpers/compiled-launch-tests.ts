import { mkdir, readFile, readdir, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The launch tests are declared one file per test in compiled-launch-tests.d/, each holding the test's path as
// a JSON string: a new launch test adds its own file there, so two items adding launch tests never edit the
// same line (GY-4571). The names below were listed before the directory existed and stay listed.
const listedLaunchTestFiles = [
  'tests/upgrade-keeps-old-names.test.ts',
  'tests/managed-worktree-root.test.ts',
  'tests/trial-overload-timeout-retrial.test.ts',
  'tests/merge-executor.test.ts',
  'tests/merge-executor-push-recovery.test.ts',
  'tests/merge-executor-base-advance.test.ts',
  'tests/remote-skips-local-only.test.ts',
  'tests/workers-follow-registry.test.ts',
  'tests/passed-trial-requeued-after-acceptance.test.ts',
  'tests/headless-workers.test.ts',
  'tests/reporter-identity.test.ts',
  'tests/headless-reviewers.test.ts',
  'tests/helper-update-without-env.test.ts',
];

/** Every launch test: the names above, then compiled-launch-tests.d/*.json in name order (the directory arrives with the first entry). */
export async function launchTestFiles(): Promise<string[]> {
  const directory = fileURLToPath(new URL('./compiled-launch-tests.d/', import.meta.url));
  let names: string[];
  try { names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [...listedLaunchTestFiles];
    throw error;
  }
  const declared = await Promise.all(names.map(async name => {
    const entry: unknown = JSON.parse(await readFile(join(directory, name), 'utf8'));
    if (typeof entry !== 'string') throw new Error(`tests/helpers/compiled-launch-tests.d/${name}: a launch test entry is the test file's path as a JSON string`);
    return entry;
  }));
  return [...listedLaunchTestFiles, ...declared];
}

// Compile the tail files in one esbuild call before the shard starts them. Each still
// owns a Node test process and the same deadline; only repeated tsx loading is removed.
// Keep each module's source paths so launchers, fixtures and source checks run unchanged.
export async function buildLaunchTests(directory: string): Promise<Record<string, string>> {
  const files = await launchTestFiles();
  const outdir = join(directory, 'launch-tests');
  await mkdir(outdir, { recursive: true });
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(outdir, 'node_modules'));
  const { build } = await import('esbuild');
  await build({
    entryPoints: Object.fromEntries(files.map(file => [file.split('/').at(-1)!.replace(/\.ts$/, ''), fileURLToPath(new URL(`../../${file}`, import.meta.url))])),
    outdir, outExtension: { '.js': '.mjs' }, minify: true, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external',
    logLevel: 'warning', define: { 'import.meta.url': '__moduleUrl', 'import.meta.dirname': '__moduleDir' },
    plugins: [{ name: 'source-paths', setup(context) {
      context.onLoad({ filter: /\.(ts|mjs|js)$/ }, async ({ path }) => ({
        contents: `const __moduleUrl = ${JSON.stringify(pathToFileURL(path).href)}; const __moduleDir = ${JSON.stringify(dirname(path))};\n${await readFile(path, 'utf8')}`,
        loader: path.endsWith('.ts') ? 'ts' : 'js',
      }));
    } }],
  });
  return Object.fromEntries(files.map(file => [fileURLToPath(new URL(`../../${file}`, import.meta.url)), join(outdir, file.split('/').at(-1)!.replace(/\.ts$/, '.mjs'))]));
}
