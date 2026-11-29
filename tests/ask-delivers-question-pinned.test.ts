import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./ask-delivers-question.test.ts', import.meta.url));

// GY-4221: after GY-4206 added opencode (homeVariable XDG_DATA_HOME) to ask's fallback runtimes,
// tests/ask-delivers-question.test.ts inherited both XDG_DATA_HOME and the host's PATH. On any
// host with XDG_DATA_HOME set and opencode on PATH, orderInvestigatorCandidates promoted opencode
// ahead of the test's stub claude and launched the host's real opencode, hanging until the 300 s
// test timeout and leaving the read-only mainworks-ask-* checkout behind.
test('unit:ask-delivers-question-pinned — ask-delivers-question isolates PATH and runtime homes so a host opencode with XDG_DATA_HOME is never launched', async () => {
  const hostBin = await temporaryDirectory('ask-delivers-question-pinned-bin');
  const hostData = await temporaryDirectory('ask-delivers-question-pinned-xdg');
  writeFileSync(join(hostBin, 'opencode'), `#!${process.execPath}
if (process.argv.includes('--help')) { console.log('opencode run'); process.exit(0); }
console.log(JSON.stringify({ summary: 'host opencode was launched', evidence: ['README.md:1'] }));
`, { mode: 0o755 });

  const { NODE_TEST_CONTEXT: _context, CLAUDE_CONFIG_DIR: _claude, ...rest } = process.env;
  const env: NodeJS.ProcessEnv = { ...rest, PATH: `${hostBin}:${process.env.PATH ?? ''}`, XDG_DATA_HOME: hostData };

  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', target], { cwd: repoRoot, env })
    .then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }))
    .catch((error: any) => ({ ok: false, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

  assert.equal(result.ok, true, `ask-delivers-question.test.ts must not launch host opencode:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^ok 1 - integration:ask-delivers-question/m, result.stdout);
});
