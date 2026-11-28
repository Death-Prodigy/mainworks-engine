import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Stricter than AC-2's 15 s ceiling so the unfixed base tip (~7.5-21 s under 1 busy loop/core) reliably fails while the fix (~1.5-2.5 s) passes.
const boundMs = 6_000;

type SmokeStep = { kind?: string; name?: string; run?: string; timeoutSeconds?: number };

/** Start one CPU busy-loop worker per host core and wait until every worker is running. */
async function startBusyLoops(count: number): Promise<Worker[]> {
  const workers = Array.from({ length: count }, () => new Worker('while (true) {}', { eval: true }));
  await Promise.all(workers.map(worker => new Promise<void>((resolveOnline, reject) => {
    worker.once('online', () => resolveOnline());
    worker.once('error', reject);
  })));
  return workers;
}

/** Run the smoke step's exact shell command and return its exit code, elapsed time and output. */
async function runCommand(command: string, timeoutMs: number): Promise<{ code: number | null; elapsedMs: number; timedOut: boolean; output: string }> {
  const started = performance.now();
  const child = spawn('/bin/sh', ['-c', command], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  child.stdout?.on('data', chunk => { output += chunk; });
  child.stderr?.on('data', chunk => { output += chunk; });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }, timeoutMs);
  const code = await new Promise<number | null>(done => child.on('close', status => done(status)));
  clearTimeout(timer);
  return { code, elapsedMs: Math.round(performance.now() - started), timedOut, output };
}

test('integration:image-lock-step-under-load — the smoke image-lock step finishes under 15 s with one busy loop per core', async () => {
  const smoke = JSON.parse(readFileSync(join(root, 'e2e', 'cases', 'smoke.json'), 'utf8')) as { steps: SmokeStep[] };
  const step = smoke.steps.find(entry => entry.kind === 'command' && entry.run?.includes('tests/image-lock-covers-provision.test.ts') && entry.run?.includes('tests/one-image-build-per-commit.test.ts'));
  assert.ok(step?.run, 'smoke.json contains the image-lock tests command step');
  assert.equal(step.timeoutSeconds, 30, 'smoke step keeps its 30 s bound');

  const cores = availableParallelism();
  const workers = await startBusyLoops(cores);
  try {
    const result = await runCommand(step.run, 30_000);
    assert.equal(result.timedOut, false, `smoke step timed out at ${result.elapsedMs} ms under ${cores} busy loops:\n${result.output}`);
    assert.equal(result.code, 0, `smoke step exited ${result.code} in ${result.elapsedMs} ms under ${cores} busy loops:\n${result.output}`);
    assert.ok(result.elapsedMs < boundMs, `smoke step took ${result.elapsedMs} ms under ${cores} busy loops (bound ${boundMs} ms, under AC-2's 15000 ms ceiling)`);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});
