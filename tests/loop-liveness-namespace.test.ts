import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { acquireDaemonLock, daemonStateSchema, type DaemonState } from '../src/daemon/state.js';
import { loopLiveness } from '../src/daemon/liveness.js';
import { pidNamespace, initialPidNamespace, liveProcess } from '../src/daemon/state.js';
import { pidProbeable } from '../src/daemon/liveness.js';
import { loopConfig, loopState } from './helpers/loop-fixture.js';
// Time-bomb allowance (GY-1694): the 2026-10-06 instants are the explicit `now` of each loopLiveness call and a legacy lock the schema only parses; Date.now() just stamps the lock acquireDaemonLock writes.

const interval = 20_000;
const config = loopConfig({ url: 'http://127.0.0.1:1', repository: 'owner/repo' });
// A pid that is certainly gone: a child that already exited and was reaped.
const deadPid = () => { const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }); return Number(child.stdout); };
const foreign = 'pid:[4026539999]';
// A reader in the given PID namespace, as loopLiveness probes from it.
const from = (namespace: string | null) => (pid: number, recorded?: string | null) => pidProbeable({ pidNamespace: recorded }, namespace) ? liveProcess(pid) : null;
function cursor(lock: Partial<NonNullable<DaemonState['lock']>>, lastCycleAt: number) {
  const state = loopState(config);
  state.lock = { id: 'lock', pid: deadPid(), host: 'machine-a', startedAt: new Date(lastCycleAt).toISOString(), heartbeatAt: new Date(lastCycleAt).toISOString(), ...lock };
  state.cycle = 12707;
  state.lastCycleAt = new Date(lastCycleAt).toISOString();
  return state;
}

test('unit:loop-liveness-foreign-namespace — a reader outside the lock\'s PID namespace never reads an invisible pid as an absent loop', () => {
  const now = Date.parse('2026-10-06T10:51:00Z');
  const recorded = 'pid:[4026531836]';
  // GY-1369: a sandboxed diagnostician read the host loop's lock and could not see its pid.
  const recent = loopLiveness(cursor({ pidNamespace: recorded }, now - 5_000), now, interval, 'machine-a', from(foreign));
  assert.equal(recent.state, 'running', 'a recent last cycle is a running loop whatever the probe says');
  assert.match(recent.detail, /could not be probed from this PID namespace/);
  assert.match(recent.detail, /the lock was taken in pid:\[4026531836\]/, 'the detail names the lock\'s namespace');

  const lagging = loopLiveness(cursor({ pidNamespace: recorded }, now - 3 * interval), now, interval, 'machine-a', from(foreign));
  assert.equal(lagging.state, 'stalled', 'past two intervals the lag rule judges it stalled, not absent');
  assert.match(lagging.detail, /is stalled; pid \d+ could not be probed from this PID namespace/);

  // The same lock read from its own namespace: a pid that is truly gone is an absent loop.
  const own = loopLiveness(cursor({ pidNamespace: recorded }, now - 5_000), now, interval, 'machine-a', from(recorded));
  assert.equal(own.state, 'absent');
  assert.match(own.detail, /names a process that is gone/);
  // And a live pid in the reader's own namespace is running, with no probe caveat.
  const live = loopLiveness(cursor({ pid: process.pid, pidNamespace: recorded }, now - 5_000), now, interval, 'machine-a', from(recorded));
  assert.equal(live.state, 'running');
  assert.doesNotMatch(live.detail, /could not be probed/);
  // A lock on another host is never probed at all, so it never carries the caveat either.
  assert.doesNotMatch(loopLiveness(cursor({ host: 'machine-b', pidNamespace: recorded }, now - 5_000), now, interval, 'machine-a', from(foreign)).detail, /could not be probed/);
});

test('unit:loop-liveness-foreign-namespace — the lock records the namespace it was taken in, and the cursor keeps it', () => {
  const state = loopState(config);
  const lock = acquireDaemonLock(state, { pid: process.pid, host: 'machine-a' }, Date.now(), interval);
  assert.equal(lock.pidNamespace, pidNamespace());
  assert.deepEqual(daemonStateSchema.parse(JSON.parse(JSON.stringify(state))).lock, lock, 'the namespace survives a cursor round trip');
  // A cursor written before GY-1370 still parses.
  const legacy = { ...loopState(config), lock: { id: 'old', pid: 1, host: 'machine-a', startedAt: '2026-10-06T00:00:00Z', heartbeatAt: '2026-10-06T00:00:00Z' } };
  assert.equal(daemonStateSchema.parse(legacy).lock?.pidNamespace, undefined);
});

test('unit:loop-liveness-foreign-namespace — a lock written before the namespace was recorded is probed on the host and unprobeable from a sandbox', () => {
  const now = Date.parse('2026-10-06T10:51:00Z');
  const legacy = () => { const state = cursor({}, now - 5_000); delete state.lock!.pidNamespace; return state; };
  assert.equal(pidProbeable({}, initialPidNamespace), true);
  assert.equal(pidProbeable({}, null), true, 'a reader with no /proc (not Linux) probes as it always did');
  assert.equal(pidProbeable({}, foreign), false);
  assert.equal(pidProbeable({ pidNamespace: foreign }, null), false, 'a reader that cannot name its namespace cannot match a recorded one');

  const host = loopLiveness(legacy(), now, interval, 'machine-a', from(initialPidNamespace));
  assert.equal(host.state, 'absent', 'on the host a gone pid is still an absent loop');
  const sandboxed = loopLiveness(legacy(), now, interval, 'machine-a', from(foreign));
  assert.equal(sandboxed.state, 'running', 'a sandboxed reader files no loop fault from an invisible pid');
  assert.match(sandboxed.detail, /could not be probed from this PID namespace \(the lock was taken in the host's initial one\)/);
  const stalled = loopLiveness(cursor({}, now - 3 * interval), now, interval, 'machine-a', from(foreign));
  assert.equal(stalled.state, 'stalled');
});

// GY-1369: every agent session runs confined to a PID namespace of its own, so the live loop's pid
// is invisible to it. Such a reader read "names a process that is gone" while the loop cycled.
const now = Date.parse('2026-10-06T11:20:00.000Z');
const intervalMs = 300_000;
const unseen = 2 ** 22 - 1;
const state = (lastCycleAt: string) => ({ cycle: 12712, lastCycleAt,
  lock: { id: 'lock', pid: unseen, host: 'vishrog', startedAt: '2026-10-06T11:13:53.515Z', heartbeatAt: lastCycleAt } });

test('unit:loop-liveness-confined-reader — a pid outside the reader\'s own PID namespace is unknown, not gone, so a cycling loop reads running', () => {
  assert.equal(from('pid:[4026535170]')(process.pid), null, 'a pid number names nothing outside the namespace it was taken in (GY-1370)');
  assert.equal(from('pid:[4026535170]')(process.pid, 'pid:[4026535170]'), true, 'a pid it sees in the lock\'s own namespace is alive');
  assert.equal(from('pid:[4026531836]')(unseen), false, 'the host namespace sees every host pid');
  assert.equal(from(null)(unseen), false, 'without PID namespaces the probe is authoritative');
  assert.equal(from('pid:[4026535170]')(unseen), null, 'a confined reader cannot tell');

  const confined = () => null;
  const cycling = loopLiveness(state('2026-10-06T11:14:50.470Z'), now, intervalMs, 'vishrog', confined);
  assert.equal(cycling.state, 'running');

  // A loop that really died still surfaces to that reader, on the two-interval stall bound.
  const dead = loopLiveness(state('2026-10-06T11:05:00.000Z'), now, intervalMs, 'vishrog', confined);
  assert.equal(dead.state, 'stalled');

  // The host's own reading still reports the gone process at once.
  assert.match(loopLiveness(state('2026-10-06T11:14:50.470Z'), now, intervalMs, 'vishrog', () => false).detail, /names a process that is gone/);
});
