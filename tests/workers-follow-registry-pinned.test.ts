import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4180: tests/workers-follow-registry.test.ts retries a launch that loses a race for the shared
// Git store on the next cycle, which claims the retried item on epoch 2; line 150 still asserted
// `item.submission?.epoch === 1` for every item. Inject the one race condition — one `git worktree
// add` failing on a lock file — so the retried item reliably lands on epoch 2.
test('unit:workers-follow-registry-pinned — a worker launch retried after a shared Git store race still passes submission verification', { timeout: 120_000 }, async () => {
  const shimDir = await temporaryDirectory('workers-follow-registry-pinned');
  const marker = join(shimDir, 'failed-once');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const gitShim = join(shimDir, 'git');
  await writeFile(gitShim, `#!/bin/sh
case " $* " in
  *" worktree add "*)
    if mkdir ${JSON.stringify(marker)} 2>/dev/null; then
      echo "fatal: Unable to create '.git/packed-refs.lock': File exists." >&2
      exit 128
    fi
    ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });

  const finished = await runTests({
    args: ['tests/workers-follow-registry.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? ''}` },
  });
  assert.equal(finished.code, 0, `tests/workers-follow-registry.test.ts failed when one git worktree add lost the Git store race:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
});
