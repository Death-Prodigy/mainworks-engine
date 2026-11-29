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

// GY-4206: in an opencode or cursor worker every Claude and Codex login home is masked, so claude -p
// prints "Not logged in" on standard output, nothing on standard error, and exits 1.
const maskedClaude = `#!/usr/bin/env node
process.getBuiltinModule('node:fs').readFileSync(0, 'utf8');
console.log('Not logged in · Please run /login');
process.exit(1);
`;
// The worker's own runtime, whose login its session keeps: it answers read-only (plan agent).
const ownOpencode = `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes('--help')) { console.log('opencode run [message..]'); process.exit(0); }
const input = process.getBuiltinModule('node:fs').readFileSync(0, 'utf8');
const question = /Question: (.*)/.exec(input)?.[1];
if (argv[0] !== 'run' || argv[argv.indexOf('--agent') + 1] !== 'plan' || !question) { console.error('unexpected call ' + JSON.stringify(argv)); process.exit(2); }
console.log(JSON.stringify({ summary: 'You asked: ' + question, evidence: ['README.md:1'] }));
`;

test('e2e:mainworks-ask-answers — a worker whose Claude login is masked still gets an answer recorded on the item', async () => {
  const f = await priorityServer();
  try {
    const item = await f.ok('work', { type: 'chore', priority: 3, title: 'Ask me', why: 'w', simplest: 's', criteria: [{ id: 'AC-1', text: 'Asked', proofs: ['e2e:create-work-item'] }] });
    const { root: repo } = await gitRepo({ label: 'mainworks-ask-answers-repo', files: { 'README.md': 'hello\n' } });
    const bin = await temporaryDirectory('mainworks-ask-answers-bin');
    writeFileSync(join(bin, 'claude'), maskedClaude, { mode: 0o755 });
    writeFileSync(join(bin, 'opencode'), ownOpencode, { mode: 0o755 });
    symlinkSync(process.execPath, join(bin, 'node')); // the stand-ins' node, without the host's other runtimes beside it
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: [bin, '/usr/bin', '/bin'].join(':'), NODE_COMPILE_CACHE: join(bin, 'compile-cache'),
      GRAPHYARD_URL: f.url, GRAPHYARD_TOKEN: f.tokens.worker, GRAPHYARD_HERDR_AGENT_KIND: 'opencode' };
    delete env.GRAPHYARD_TOKEN_FILE; delete env.GRAPHYARD_ASK_RUNTIME; delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;

    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'ask', item.key, 'Where is the readme?'], { cwd: repo, env });
    const printed = JSON.parse(stdout);
    assert.equal(printed.failure, undefined, printed.failure);
    assert.equal(printed.kind, 'investigator.answered');
    assert.equal(printed.summary, 'You asked: Where is the readme?');
    assert.deepEqual(printed.evidence, ['README.md:1']);
  } finally { await f.close(); }
});
