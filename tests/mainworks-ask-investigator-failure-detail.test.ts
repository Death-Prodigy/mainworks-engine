import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { priorityServer } from './helpers/priority-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

const cli = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));

const failingClaude = `#!/usr/bin/env node
process.getBuiltinModule('node:fs').readFileSync(0, 'utf8');
console.error('starting up');
console.error('Error: settings could not be read');
console.error('Fix the settings file, then start again.');
process.exit(1);
`;

test('integration:mainworks-ask-investigator-failure-detail — investigator.failed carries the last lines of its stderr', async () => {
  const f = await priorityServer();
  try {
    const item = await f.ok('work', { type: 'chore', priority: 3, title: 'Ask me', why: 'w', simplest: 's', criteria: [{ id: 'AC-1', text: 'Asked', proofs: ['e2e:create-work-item'] }] });
    const { root: repo } = await gitRepo({ label: 'ask-failure-detail-repo', files: { 'README.md': 'hello\n' } });
    const bin = await temporaryDirectory('ask-failure-detail-bin');
    writeFileSync(join(bin, 'claude'), failingClaude, { mode: 0o755 });
    symlinkSync(process.execPath, join(bin, 'node')); // the stand-ins' node, without the host's other runtimes beside it
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: [bin, '/usr/bin', '/bin'].join(':'), NODE_COMPILE_CACHE: join(bin, 'compile-cache'),
      GRAPHYARD_URL: f.url, GRAPHYARD_TOKEN: f.tokens.worker, GRAPHYARD_ASK_RUNTIME: 'claude' };
    delete env.GRAPHYARD_TOKEN_FILE; delete env.CLAUDE_CONFIG_DIR;

    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'ask', item.key, 'Where is the readme?'], { cwd: repo, env });
    const printed = JSON.parse(stdout);
    assert.equal(printed.kind, 'investigator.failed');
    assert.match(printed.failure, /exited with code 1/);
    assert.match(printed.failure, /Error: settings could not be read/);
    assert.match(printed.failure, /Fix the settings file, then start again\./);
  } finally { await f.close(); }
});
