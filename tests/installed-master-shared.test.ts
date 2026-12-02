import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrated = ["answered-review-request.test.ts", "approved-head-gets-its-product-review.test.ts", "consent-prompt.test.ts", "dismissed-review.test.ts", "launch-delivery.test.ts", "launch-prompt-delivery.test.ts", "managed-worktree-root.test.ts", "master-init-keeps-identities.test.ts", "master-json-mode-repair.test.ts", "master-loop-resilience.test.ts", "master-supervision.test.ts", "master.test.ts", "old-review-is-not-starved.test.ts", "one-reviewer-per-request.test.ts", "overlap-scheduler.test.ts", "pi-account-key.test.ts", "pi-narrow-roles.test.ts", "post-merge-review-launch.test.ts", "producer-environment.test.ts", "role-scoped-instructions.test.ts", "session-cwd.test.ts", "session-reconcile.test.ts", "silent-reviewer.test.ts", "soak-post-merge-refusal-probe.test.ts", "unknown-reviewer-profile.test.ts", "worktree-branch-lock.test.ts"];

test('GY-4599: installed-master fixtures share setup and remove at least 100 lines', async () => {
  let lines = 0;
  for (const name of [...migrated, 'helpers/installed-master.ts', 'installed-master-shared.test.ts']) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    lines += source.trimEnd().split('\n').length;
    if (migrated.includes(name)) assert.match(source, /\binstalledMaster\(/, name);
  }
  assert.ok(lines <= 6805, `fixture sources total ${lines} lines; expected at most 6805`);
});
