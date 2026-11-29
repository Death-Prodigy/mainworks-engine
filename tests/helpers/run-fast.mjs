// GY-4133: run standalone TypeScript test files in one Node process without tsx's per-file
// transpilation and cold TMPDIR cache cost (esbuild bundles their shared module graph once).
import { build } from 'esbuild';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

const files = process.argv.slice(2).map(file => resolve(file));
if (files.length === 0) {
  console.error('usage: node tests/helpers/run-fast.mjs <test-file> [...]');
  process.exit(1);
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const outdir = mkdtempSync(join(tmpdir(), 'gy-fast-test-'));
try {
  symlinkSync(join(repoRoot, 'node_modules'), join(outdir, 'node_modules'));
  const outfile = join(outdir, 'bundle.mjs');
  await build({
    stdin: {
      contents: files.map(file => `import ${JSON.stringify(file)};`).join('\n'),
      resolveDir: repoRoot,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    packages: 'external',
    logLevel: 'warning',
  });
  const stream = run({ files: [outfile], isolation: 'none' });
  let failed = false;
  stream.on('test:fail', () => { failed = true; });
  stream.on('error', () => { failed = true; });
  stream.compose(spec).pipe(process.stdout);
  await new Promise(done => stream.on('end', done));
  if (failed) process.exitCode = 1;
} finally {
  rmSync(outdir, { recursive: true, force: true });
}
