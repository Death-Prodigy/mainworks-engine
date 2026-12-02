import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { printer } from './helpers/trial-serve-printer.js';

// Pin the order seen when the trial terminates a process group: its sleep dies before
// the waiting shell handles TERM. The fixture must not add a shell diagnostic to its log.
test('unit:trial-serve-signal-pinned — a terminated sleep keeps the serve fixture output exact', async () => {
  await mkdir('.graphyard', { recursive: true });
  const directory = await temporaryDirectory('serve-signal', join(process.cwd(), '.graphyard'));
  const pidFile = join(directory, 'sleep.pid');
  await writeFile(join(directory, 'sleep'), '#!/bin/sh\nprintf "%s" "$$" > "$SLEEP_PID_FILE"\nexec /bin/sleep "$@"\n', { mode: 0o755 });
  const child = spawn('sh', ['-c', printer(false)], {
    env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, SLEEP_PID_FILE: pidFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const closed = new Promise<void>((resolve, reject) => { child.on('error', reject); child.on('close', () => resolve()); });
  let sleepPid = 0;
  try {
    await until(async () => { sleepPid = Number(await readFile(pidFile, 'utf8').catch(() => '')); return sleepPid > 0; }, 'the sleep child starts');
    process.kill(sleepPid, 'SIGTERM');
    await closed;
    assert.equal(stderr, '', 'the fixture must not print a shell termination diagnostic');
    assert.deepEqual(stdout.trimEnd().split('\n'), Array.from({ length: 100 }, (_, index) => `serve line ${index + 1}`));
  } finally {
    child.kill('SIGKILL');
    if (sleepPid) try { process.kill(sleepPid, 'SIGKILL'); } catch { /* already exited */ }
  }
});
