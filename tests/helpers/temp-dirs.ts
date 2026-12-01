import { after } from 'node:test';
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { tempOwnerMarker, writeTempOwner } from '../../src/tmp-reclaim.js';
import { livePostmasters, liveServersUnder, stopServersUnder } from '../../src/postgres-stop.js';

// The one shared helper for a test that needs a temporary directory (GY-421): an embedded-Postgres
// data dir, a worktree, a store, a home. Every test in the suite creates its directories here and
// never with a bare `mkdtemp`, so none is left behind whether its tests pass or fail.
//
// A directory under the host's tmpdir is created as `<tmpdir>/mainworks-<label>-*` and marked — as
// a sibling `<directory>.owner` file, so the directory itself stays empty for initdb — with the
// process that made it. A directory under another parent (`temporaryDirectory('home', scratch)`)
// is `<parent>/<label>-*` and carries no marker: it goes with its parent. Every directory is
// removed by the file's single after hook, which node's runner executes after the file's tests
// whatever their outcome. Directories a killed run leaves behind carry the owner marker, so the
// runner's sweep (tests/helpers/run-tests.ts) and the loop's reclaim pass (src/tmp-reclaim.ts)
// remove them once that process is gone.
//
// Node runs a file's top-level after hooks in the order they were registered, and this one is
// registered on import, before the file's own: a directory an embedded Postgres still runs in or
// under — a live postmaster's `-D` lies inside it — is therefore left to that file's own after hook
// to stop, and removed when the process exits, after every hook has run, stopping (fast shutdown,
// awaited) any server still running there first. Removing a data directory under a running server
// made its checkpointer PANIC on the shutdown checkpoint and dump core (GY-3112).

// GY-3854: a test file run from a Mainworks session or loop (`node --test FILE`) inherits the host's
// real heavy-job slot directory, and its fixture trials registered there as `test merge GY-1`. On
// import, before any test, a test file leaves the host's budget and data home as the suite's runner
// does; a fixture that wants slots names its own directory. A process a test starts keeps what it was handed.
const inTestFile = /\.test\.[cm]?[jt]s$/.test(process.argv[1] ?? '');

if (inTestFile) {
  for (const prefix of ['MAINWORKS', 'GRAPHYARD'])
    for (const name of ['VERIFICATION_SLOTS_DIR', 'HEAVY_JOB_PROJECT', 'VERIFICATION_SLOT_HELD']) delete process.env[`${prefix}_${name}`];
  if (!process.env.MAINWORKS_DATA_HOME && !process.env.GRAPHYARD_DATA_HOME) process.env.GRAPHYARD_DATA_HOME = resolve(import.meta.dirname, '../../.graphyard/test-data');
}

const created = new Set<string>();

/**
 * Create a temporary directory, scheduled for removal in this file's after hook: under the host's
 * tmpdir as `mainworks-<label>-*`, marked with its owner; under `parent` as `<label>-*`.
 */
export async function temporaryDirectory(label: string, parent?: string): Promise<string> {
  const directory = parent ? await mkdtemp(join(parent, `${label}-`)) : await mkdtemp(join(tmpdir(), `graphyard-${label}-`));
  if (!parent) await writeTempOwner(directory);
  created.add(directory);
  return directory;
}

/**
 * Remove every directory still tracked, its marker with it, and return what went. A directory a
 * live server still runs in is kept for the exit pass unless `force` is set.
 */
async function disposeTemporaryDirectories(options: { force?: boolean } = {}): Promise<string[]> {
  const removed: string[] = [], postmasters = options.force ? [] : livePostmasters();
  for (const directory of [...created]) {
    if (liveServersUnder(directory, postmasters).length) continue;
    created.delete(directory);
    try { await rm(directory, { recursive: true, force: true }); await rm(tempOwnerMarker(directory), { force: true }); removed.push(directory); }
    catch { /* a directory another pass already took is no leak */ }
  }
  return removed;
}

// One hook per process, installed when the helper is first imported in a test file and run after
// the file's tests, pass or fail: a test that created a directory never leaves it behind for the
// next run. Non-test child scripts skip the hook so node:test does not emit a summary on stdout.
if (inTestFile) after(async () => { await disposeTemporaryDirectories(); });
// What the hook left to a server's own teardown goes once every hook has run.
process.on('exit', () => {
  for (const directory of created) {
    if (!stopServersUnder(directory)) continue;
    try { rmSync(directory, { recursive: true, force: true }); rmSync(tempOwnerMarker(directory), { force: true }); } catch { /* the runner's sweep takes it */ }
  }
});
