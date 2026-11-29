import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { saveMasterState } from '../browser-tests/master-state.js';
import { terminalSessionReader } from '../src/master/terminal-session.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-3752: e2e:master-page-ux failed one run in 40 at an exact reconnect count. The spec rewrote the
// Lead's daemon state file in place while the terminal stream re-reads it every second; a read that
// landed mid-write found it empty, the reader threw, the stream exited and the page reconnected once
// more than the spec counts. The spec's save replaces the file whole, as the loop's own write does.
test('unit:master-page-ux-state-saved-whole — a session read during the spec\'s save never sees a half-written state file', async () => {
  const site = await temporaryDirectory('gy3752');
  const read = terminalSessionReader(() => ({ credentialFile: join(site, 'master.token') }) as MasterConfig);
  const state = (n: number) => ({ master: { agentName: '', pane: `w1:pane-${n}`, account: 'test-account', runtime: 'codex' }, status: 'idle', gap: 'x'.repeat(200_000) });
  await saveMasterState(join(site, 'master.daemon.json'), state(0));
  const failures: string[] = [];
  for (let n = 1; n <= 200; n++) {
    const saving = saveMasterState(join(site, 'master.daemon.json'), state(n));
    await Promise.all([saving, ...Array.from({ length: 4 }, () => read().catch(error => { failures.push(String(error)); }))]);
  }
  assert.deepEqual(failures.slice(0, 3), [], `${failures.length} session reads failed during a save`);
});

// GY-4264: tests/master-page-ux-stable.test.ts flaked in GY-4255's merge trial (2a4418a5c65a)
// and passed on rerun. GY-4208 had doubled its Playwright workers from 4 to
// Math.min(8, Math.max(4, availableParallelism())) — ignoring PLAYWRIGHT_WORKERS and
// cgroupBrowserWorkers() so 8 Chromium browsers ran in parallel on top of every other file in
// the trial shard — and removed synchronous stream teardown from slot.reset() before switching
// logFile, letting an in-flight refresh from the previous test race with the next test's logFile.
test('unit:master-page-ux-stable-pinned — worker count respects the 4-worker cap, PLAYWRIGHT_WORKERS and cgroup limits', async () => {
  const source = await readFile(new URL('./master-page-ux-stable.test.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(
    source,
    /Math\.min\(8,\s*Math\.max\(4,\s*availableParallelism\(\)\)\)/,
    'must not hardcode an 8-worker fanout that ignores PLAYWRIGHT_WORKERS and cgroupBrowserWorkers()',
  );
  assert.match(source, /playwrightWorkers/, 'keeps playwright identifier in code so opensDashboard prebuilds dist/ before timing');

  const { masterUxPlaywrightWorkers } = await import('./helpers/master-ux-harness.js');
  assert.equal(masterUxPlaywrightWorkers({ env: {}, cgroup: null, cpus: 32 }), 4, 'caps at 4 workers on large trial hosts');
  assert.equal(masterUxPlaywrightWorkers({ env: { PLAYWRIGHT_WORKERS: '2' }, cgroup: null, cpus: 32 }), 2, 'respects PLAYWRIGHT_WORKERS');
  assert.equal(masterUxPlaywrightWorkers({ env: {}, cgroup: 2, cpus: 32 }), 2, 'respects cgroupBrowserWorkers()');
  assert.equal(masterUxPlaywrightWorkers({ env: {}, cgroup: null, cpus: 2 }), 2, 'respects available CPUs');
});

test('unit:master-page-ux-stable-pinned — slot reset stops an in-flight herdr stream before switching logFile', async () => {
  const { createInProcessHerdrStream } = await import('./helpers/master-ux-harness.js');
  const dir = await temporaryDirectory('master-ux-reset-race');
  const stateFile = join(dir, 'master.daemon.json');
  const firstLog = join(dir, 'herdr-1.log');
  const secondLog = join(dir, 'herdr-2.log');
  await writeFile(stateFile, JSON.stringify({
    master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' },
    status: 'idle',
    gap: '',
  }));

  let currentLog = firstLog;
  const harness = createInProcessHerdrStream(stateFile, () => currentLog);
  let releaseSecondPoll!: () => void;
  let polls = 0;
  const lines: string[] = [];
  const stream = harness.open(
    { control: true, pane: 'w1:master', cols: '80', rows: '24', master: true },
    { line: line => lines.push(line), exit: () => {} },
    async () => {
      polls++;
      if (polls === 1) return { pane: 'w1:master', account: 'test-account', runtime: 'codex', state: 'idle', since: null };
      await new Promise<void>(resolve => { releaseSecondPoll = resolve; });
      return { pane: 'w1:replacement', account: 'second-account', runtime: 'codex', state: 'working', since: null };
    },
    undefined,
    10,
  );

  // Wait for the initial attach and for the second refresh() to be paused inside session().
  await until(() => releaseSecondPoll, 'second refresh poll enters the injected session() seam', 2_000, 5);
  assert.ok(releaseSecondPoll, 'second refresh poll entered the injected session() seam');

  const linesBeforeReset = lines.length;
  // Reset ends active streams synchronously before switching logFile, so detach logs to firstLog
  // and the in-flight poll can neither emit nor write into secondLog once it resolves.
  await harness.endAll();
  currentLog = secondLog;
  releaseSecondPoll();
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(lines.length, linesBeforeReset, 'no stale lines emitted after reset');
  const firstEntries = (await readFile(firstLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(firstEntries.some(entry => entry.detached === true), 'detach recorded in the previous test log');
  await assert.rejects(readFile(secondLog, 'utf8'), { code: 'ENOENT' }, 'next test logFile was never written by the ended stream');
  await stream.end();
});
