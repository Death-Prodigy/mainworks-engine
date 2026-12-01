import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtEntry } from '../bin/built-entry.mjs';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const source = fileURLToPath(new URL('..', import.meta.url));
test('unit:verification-wrapper-built — the real wrapper keeps writes and failure exits through fresh, stale and missing builds', async () => {
  assert.ok(builtEntry(source, 'verify'), 'the runner builds the verification wrapper dependency before the files start');
  const root = await temporaryDirectory('verification-wrapper-built');
  await cp(join(source, 'src'), join(root, 'src'), { recursive: true });
  await cp(join(source, 'bin'), join(root, 'bin'), { recursive: true });
  await cp(join(source, 'package.json'), join(root, 'package.json'));
  await symlink(join(source, 'node_modules'), join(root, 'node_modules'));
  await mkdir(join(root, 'dist'));
  const built = join(root, 'dist/verify.mjs');
  await cp(join(source, 'dist/verify.mjs'), built);
  const run = promisify(execFile);
  const hook = join(root, 'trace-loader.mjs'), trace = join(root, 'loader-trace');
  await writeFile(hook, `import { registerHooks } from 'node:module'; import { appendFileSync } from 'node:fs';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'tsx/esm/api') appendFileSync(${JSON.stringify(trace)}, 'tsx\\n');
      return next(specifier, context);
    } });`);
  for (const state of ['fresh', 'stale', 'missing']) {
    if (state === 'stale') await utimes(built, new Date(0), new Date(0));
    if (state === 'missing') await rm(built);
    assert.equal(!!builtEntry(root, 'verify'), state === 'fresh');
    const output = join(root, state);
    await writeFile(trace, '');
    await run(process.execPath, ['--import', hook, join(root, 'bin/graphyard-verify.mjs'), 'node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'written')`], { cwd: root });
    assert.equal(await readFile(output, 'utf8'), 'written');
    assert.equal(await readFile(trace, 'utf8'), state === 'fresh' ? '' : 'tsx\n', 'only stale and missing builds load TypeScript');
    await run(process.execPath, [join(root, 'bin/graphyard-verify.mjs'), 'node', '-e', `require('node:fs').unlinkSync(${JSON.stringify(output)}); process.exit(17)`], { cwd: root }).then(() => assert.fail('failure must propagate'), error => assert.equal(error.code, 17));
    await assert.rejects(readFile(output), { code: 'ENOENT' });
    await run(process.execPath, [join(root, 'bin/graphyard-verify.mjs'), 'mainworks-no-such-command'], { cwd: root }).then(() => assert.fail('missing command must fail'), error => { assert.equal(error.code, 127); assert.match(error.stderr, /is not on PATH/); });
  }
});
