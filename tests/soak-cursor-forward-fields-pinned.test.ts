import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:soak-cursor-forward-fields-pinned — a pending verification read finishes before the next restart', { timeout: 300_000 }, async () => {
  const fixture = new URL('./soak-cursor-forward-fields.test.ts', import.meta.url);
  let source = await readFile(fixture, 'utf8');
  // The base fixture predates the seam. Extract its existing workload and inject only the
  // read barrier and restart observations; do not add the drain whose absence this pins.
  source = source.replace(/test\('unit:soak-cursor-forward-fields[^\n]+async \(\) => \{/, 'async function soak(seam = {}) {');
  source = source.replace(/\}\);\s*$/, '}');
  source = source.replace('    const release =', '    seam.restarting?.(restart);\n    const release =');
  source = source.replace("    const persist: DaemonEffects['persist']", "    let runWrites = 0;\n    const persist: DaemonEffects['persist']");
  source = source.replace('await writeDaemonState(master, current);', 'const write = ++runWrites;\n      await writeDaemonState(master, current);');
  source = source.replace("JSON.parse(await readFile(file, 'utf8'))", "JSON.parse(await seam.read(file, restart, write))");
  source = source.replace('      reload, delay: async () => { elapsed += cycleMs; } });', '      reload, delay: async () => { elapsed += cycleMs; } });\n    await seam.stopped?.(restart);');
  // Preserve the fixture's own imports when running it from an isolated temporary directory.
  source = source.replace(/from '([^']+)'/g, (match, specifier: string) => specifier.startsWith('.')
    ? `from '${new URL(specifier, fixture).href}'` : match);
  source = source.replace("new URL('../bin/graphyard.mjs', import.meta.url)", `new URL('${new URL('../bin/graphyard.mjs', fixture).href}')`);
  const directory = await temporaryDirectory('soak-cursor-pin');
  await writeFile(join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
  const file = join(directory, 'pin.test.ts');
  await writeFile(file, source + pin);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const result = await new Promise<{ error: Error | null; output: string }>(resolve => {
    execFile(process.execPath, ['--import', 'tsx', '--test', file], { timeout: 300_000, env }, (error, stdout, stderr) => resolve({ error, output: stdout + stderr }));
  });
  assert.equal(result.error, null, result.output);
  assert.match(result.output, /tests 1/, result.output);
});

const pin = String.raw`
test('unit:soak-cursor-forward-fields-pinned — a pending verification read finishes before the next restart', { timeout: 300_000 }, async () => {
  let releaseRead!: () => void;
  const gate = new Promise<void>(resolve => { releaseRead = resolve; });
  let readStarted!: () => void;
  const started = new Promise<void>(resolve => { readStarted = resolve; });
  let checked = false;
  await soak({
    read: async (file, restart, write) => {
      // Startup and reload are awaited; the third write is snapshot progress, fired in the background.
      if (restart !== 0 || write !== 3) return readFile(file, 'utf8');
      readStarted();
      await gate;
      const written = await readFile(file, 'utf8');
      checked = true;
      return written;
    },
    stopped: async restart => {
      if (restart !== 0) return;
      await started;
      // Release on the next event-loop turn, with no clock, timeout or polling dependency.
      setImmediate(releaseRead);
    },
    restarting: restart => {
      if (restart === 1) assert.equal(checked, true, 'finish the old release verification before starting the new release');
    },
  });
});
`;
