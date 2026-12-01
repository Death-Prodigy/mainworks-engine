import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('GY-4546: lead repair model removes at least 40 of its original 283 lines', async () => {
  const source = await readFile(new URL('../src/model/lead-repair.ts', import.meta.url), 'utf8');
  assert.ok(source.trimEnd().split('\n').length <= 243, 'merge repeated handling inside the model; keep it at most 243 lines');
});

import { parseRepairArgs, parseToolchainDeclarations } from '../src/model/lead-repair.js';

test('shared repair argument path preserves usage, validation order and reason normalization', () => {
  for (const kind of ['docker-builder-prune', 'toolchain', 'loop-env']) {
    const prefix = kind === 'loop-env' ? [kind, 'PATH', 'node'] : [kind];
    const step = kind === 'toolchain' ? 'review:GY-42' : 'trial-image';
    const supported = kind === 'toolchain' ? 'review, proof, worker (or STEP:KEY)' : 'deploy-restart, trial-image';
    assert.throws(() => parseRepairArgs(prefix), { message: `Use mainworks lead repair ${prefix.join(' ')} STEP REASON (steps: ${supported})` });
    assert.throws(() => parseRepairArgs([...prefix, 'invalid']), { message: `Unknown repair step "invalid" for ${kind}. Supported steps: ${supported}` });
    assert.throws(() => parseRepairArgs([...prefix, step, '  ']), { message: 'lead repair needs a REASON; every agent decision is attributable' });
    assert.deepEqual(parseRepairArgs([...prefix, step, '  repair', 'now  ']), {
      kind, step, reason: 'repair now', ...(kind === 'loop-env' ? { envVar: 'PATH', tool: 'node' } : {}),
    });
  }
});

test('declaration paths retain precedence, multiple versions, comments and invalid-value filtering', () => {
  assert.deepEqual(parseToolchainDeclarations({
    miseToml: `[tools]
node = ["v22.1", "24.0"] # comment
python = { version = "3.12" }
invalid = "bad version"
[other]
ruby = "3.0"
`,
    toolVersions: '# comment\nnodejs 20\npython 2.7\nruby 3.2 3.3 # comment\ninvalid 1.0\n',
    nodeVersion: 'v18\nv16',
  }), [
    { tool: 'node', version: '22.1', spec: 'node@22.1', source: 'mise.toml' },
    { tool: 'node', version: '24.0', spec: 'node@24.0', source: 'mise.toml' },
    { tool: 'python', version: '3.12', spec: 'python@3.12', source: 'mise.toml' },
    { tool: 'ruby', version: '3.2', spec: 'ruby@3.2', source: '.tool-versions' },
    { tool: 'ruby', version: '3.3', spec: 'ruby@3.3', source: '.tool-versions' },
    { tool: 'invalid', version: '1.0', spec: 'invalid@1.0', source: '.tool-versions' },
  ]);
  assert.deepEqual(parseToolchainDeclarations({ nodeVersion: '# comment\n\nv22.1 # chosen\nv24' }), [
    { tool: 'node', version: '22.1', spec: 'node@22.1', source: '.node-version' },
  ]);
});
