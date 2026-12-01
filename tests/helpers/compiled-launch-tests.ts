import { mkdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
export const launchTestFiles = ['tests/upgrade-keeps-old-names.test.ts', 'tests/managed-worktree-root.test.ts'];

// These launch integration tests share a large control-plane module graph. Compile it once
// instead of asking tsx to load and transform each module separately in every test process.
export async function buildLaunchTests(directory: string): Promise<Record<string, string>> {
  const outdir = join(directory, 'launch-tests');
  await mkdir(outdir, { recursive: true });
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(outdir, 'node_modules'));
  const { build } = await import('esbuild');
  await build({
    entryPoints: Object.fromEntries(launchTestFiles.map(file => [file.split('/').at(-1)!.replace(/\.ts$/, ''), fileURLToPath(new URL(`../../${file}`, import.meta.url))])),
    outdir, outExtension: { '.js': '.mjs' }, minify: true, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external',
    logLevel: 'warning', define: { 'import.meta.url': '__moduleUrl', 'import.meta.dirname': '__moduleDir' },
    plugins: [{ name: 'source-paths', setup(context) {
      context.onLoad({ filter: /\.(ts|mjs|js)$/ }, async ({ path }) => ({
        contents: `const __moduleUrl = ${JSON.stringify(pathToFileURL(path).href)}; const __moduleDir = ${JSON.stringify(fileURLToPath(new URL('.', pathToFileURL(path))))};\n${await readFile(path, 'utf8')}`,
        loader: path.endsWith('.ts') ? 'ts' : 'js',
      }));
    } }],
  });
  return Object.fromEntries(launchTestFiles.map(file => [fileURLToPath(new URL(`../../${file}`, import.meta.url)), join(outdir, file.split('/').at(-1)!.replace(/\.ts$/, '.mjs'))]));
}

