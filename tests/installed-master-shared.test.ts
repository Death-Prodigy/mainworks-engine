import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

// Original fixtures totaled 12,341 lines; this expanded budget still requires 100 fewer.
const migrated = ["agent-registry.test.ts", "check-ins-are-authored-owner-and-mainworks.test.ts", "code-and-product-review-run-together.test.ts", "committer-and-key-names-say-mainworks.test.ts", "contained-proof-worker-repro.test.ts", "contained-step-repro.test.ts", "credential-mask-probe.test.ts", "environments-drop-removed-account.test.ts", "install-move-host.test.ts", "install-worker-credentials.test.ts", "isolated-trial-runtime-config.test.ts", "masked-session-cli.test.ts", "merger-control-plane-setup.test.ts", "multi-install-isolation.test.ts", "owner-change-keeps-in-flight-work.test.ts", "pi-worker-dispatch.test.ts", "product-review-gates-features.test.ts", "sandbox-probe-parks.test.ts", "sandbox-worktree-admin-layout.test.ts", "submitted-worker-exits-clean.test.ts", "worker-filesystem-isolation.test.ts", "worker-sandbox.test.ts", "answered-review-request.test.ts", "approved-head-gets-its-product-review.test.ts", "consent-prompt.test.ts", "dismissed-review.test.ts", "launch-delivery.test.ts", "launch-prompt-delivery.test.ts", "managed-worktree-root.test.ts", "master-init-keeps-identities.test.ts", "master-json-mode-repair.test.ts", "master-loop-resilience.test.ts", "master-supervision.test.ts", "master.test.ts", "old-review-is-not-starved.test.ts", "one-reviewer-per-request.test.ts", "overlap-scheduler.test.ts", "pi-account-key.test.ts", "pi-narrow-roles.test.ts", "post-merge-review-launch.test.ts", "producer-environment.test.ts", "role-scoped-instructions.test.ts", "session-cwd.test.ts", "session-reconcile.test.ts", "silent-reviewer.test.ts", "soak-post-merge-refusal-probe.test.ts", "unknown-reviewer-profile.test.ts", "worktree-branch-lock.test.ts"];

test('GY-4599: installed-master fixtures share setup and remove at least 100 lines', async () => {
  let lines = 0;
  for (const name of [...migrated, 'helpers/installed-master.ts', 'installed-master-shared.test.ts']) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    lines += source.trimEnd().split('\n').length;
    if (migrated.includes(name)) assert.match(source, /\binstalledMaster\(/, name);
  }
  assert.ok(lines <= 12241, `fixture sources total ${lines} lines; expected at most 12241`);
});

test('GY-4599: every non-FleetClient installed-master fixture uses the shared helper', async () => {
  const missing: string[] = [];
  for (const name of await readdir(new URL('.', import.meta.url), { recursive: true })) {
    if (!name.endsWith('.test.ts')) continue;
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    if (/\bsetupMaster\(/.test(source)
      && /\btemporaryDirectory\(/.test(source) && /new Response\(JSON\.stringify\(\{ actor: \{[^}]*role: ['"]coordinator['"]/.test(source)
      && !/\bFleetClient\b|\bmemoryRegistry\b/.test(source) && !/\binstalledMaster\(/.test(source)) missing.push(name);
  }
  assert.deepEqual(missing, [], 'inline installed-master fixtures must use installedMaster');
});
