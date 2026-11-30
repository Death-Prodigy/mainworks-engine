import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./owner-asks-only-for-passwords-money-credentials.test.ts', import.meta.url));

// GY-4331: src/install/move.ts's Tailscale install-and-sign-in ask must be allowlisted as
// needs: 'credential' so unit:owner-asks-only-for-passwords-money-credentials passes on main.
test('unit:owner-asks-only-for-passwords-money-credentials-pinned — move.ts Tailscale sign-in ask is allowlisted and the rule passes', async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'));
  const result = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--test', target],
    { cwd: repoRoot, env },
  )
    .then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }))
    .catch((error: any) => ({ ok: false, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

  assert.equal(
    result.ok,
    true,
    `owner-asks-only-for-passwords-money-credentials.test.ts must pass with src/install/move.ts allowlisted:\n${result.stdout}\n${result.stderr}`,
  );
});
