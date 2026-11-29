import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';

const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
let engine: Engine;

useTestStore('exclusive-resources-kept-when-base-unreadable', { repository: 'owner/project' }, ctx => {
  ({ engine } = ctx);
});

const createInput = (title: string, exclusiveResources: string[]) => ({
  why: 'Keep exclusive resources when the base branch cannot be read.',
  simplest: 'Verify origin/BASE once before filtering path-named resources.',
  title,
  type: 'chore' as const,
  priority: 1,
  criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:exclusive-resources-kept-when-base-unreadable', 'e2e:create-work-item'] }],
  policy: { checks: ['test'], review: true },
  exclusiveResources,
});

async function captureWarnings<T>(fn: () => Promise<T>): Promise<{ value: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

test('integration:exclusive-resources-kept-when-base-unreadable — keeps every path-named exclusive resource and logs one line naming the cause when the base branch cannot be read, and still drops absent paths when it can', async () => {
  // 1. Git runner cannot read the base branch at all (e.g. not a git repository / missing origin ref).
  const calls: string[][] = [];
  engine.gitRunner = async args => {
    calls.push([...args]);
    return { status: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' };
  };
  const unreadable = await captureWarnings(() =>
    engine.execute(operator, 'create', null, createInput('Unreadable base', ['src/engine.ts', 'e2e/timings.md', 'staging']), randomUUID()),
  );
  assert.deepEqual(
    unreadable.value.exclusiveResources,
    ['src/engine.ts', 'e2e/timings.md', 'staging'],
    'both path-named resources and plain names are kept when the base branch cannot be read',
  );
  assert.equal(unreadable.warnings.length, 1, 'logs exactly one line explaining why path-named resources were kept');
  assert.match(unreadable.warnings[0], /refs\/remotes\/origin\/main/, 'warning names the unreadable base ref');
  assert.match(unreadable.warnings[0], /not a git repository/, 'warning names the cause from git');
  assert.equal(calls.length, 1, 'reads the base ref once per call instead of probing every path');
  assert.equal(calls[0][0], 'rev-parse');

  // 2. No git checkout configured (gitRunner is null).
  engine.gitRunner = null;
  const noCheckout = await captureWarnings(() =>
    engine.execute(operator, 'create', null, createInput('No checkout', ['src/engine.ts', 'e2e/timings.md']), randomUUID()),
  );
  assert.deepEqual(
    noCheckout.value.exclusiveResources,
    ['src/engine.ts', 'e2e/timings.md'],
    'both path-named resources are kept when no git runner is available',
  );
  assert.equal(noCheckout.warnings.length, 1, 'logs one line when no git checkout is configured');
  assert.match(noCheckout.warnings[0], /refs\/remotes\/origin\/main/);

  // 3. Base branch can be read: a path present on the base is kept and an absent path is still dropped.
  const baseRef = `refs/remotes/origin/${engine.baseBranch}`;
  engine.gitRunner = async args => {
    if (args[0] === 'rev-parse' && args.at(-1) === baseRef) return { status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
    if (args[0] === 'cat-file' && args.at(-1) === `${baseRef}:src/engine.ts`) return { status: 0, stdout: '', stderr: '' };
    return { status: 128, stdout: '', stderr: 'fatal: Not a valid object name' };
  };
  const readable = await captureWarnings(() =>
    engine.execute(operator, 'create', null, createInput('Readable base', ['src/engine.ts', 'e2e/timings.md', 'staging']), randomUUID()),
  );
  assert.deepEqual(
    readable.value.exclusiveResources,
    ['src/engine.ts', 'staging'],
    'absent path is dropped when the base branch can be read',
  );
  assert.equal(readable.warnings.length, 0, 'no warning is logged when the base branch is readable');
});
