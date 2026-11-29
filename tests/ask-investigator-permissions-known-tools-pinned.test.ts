import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./ask-investigator-permissions-known-tools.test.ts', import.meta.url));

// GY-4246: after GY-4206 added opencode (homeVariable XDG_DATA_HOME) to ask's fallback runtimes,
// tests/ask-investigator-permissions-known-tools.test.ts still inherited both XDG_DATA_HOME and
// the host's PATH. On any host with XDG_DATA_HOME set and opencode on PATH,
// orderInvestigatorCandidates promoted opencode ahead of the test's stub claude and launched the
// host's real opencode instead of the stub.
test('unit:ask-investigator-permissions-known-tools-pinned — ask-investigator-permissions-known-tools isolates PATH and runtime homes so a host opencode with XDG_DATA_HOME is never launched', async () => {
  const hostBin = await temporaryDirectory('ask-known-tools-pinned-bin');
  const hostData = await temporaryDirectory('ask-known-tools-pinned-xdg');
  writeFileSync(join(hostBin, 'opencode'), `#!${process.execPath}
if (process.argv.includes('--help')) { console.log('opencode run'); process.exit(0); }
console.log(JSON.stringify({ summary: 'host opencode was launched', evidence: ['README.md:1'] }));
`, { mode: 0o755 });

  const { NODE_TEST_CONTEXT: _context, CLAUDE_CONFIG_DIR: _claude, ...rest } = process.env;
  const env: NodeJS.ProcessEnv = { ...rest, PATH: `${hostBin}:${process.env.PATH ?? ''}`, XDG_DATA_HOME: hostData };

  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', target], { cwd: repoRoot, env })
    .then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }))
    .catch((error: any) => ({ ok: false, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

  assert.equal(result.ok, true, `ask-investigator-permissions-known-tools.test.ts must not launch host opencode:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^ok 1 - integration:ask-investigator-permissions-known-tools/m, result.stdout);
});
