import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { ChildRun } from '../src/child-runner.js';
import { hostNotReadyReason, readyHost, shardSshSession, type HostReading } from '../src/merge-writer/remote-shards.js';

// GY-4512: remote-shards.ts had grown to 791 lines with separate host-selection, ControlMaster reopen and e2e-proof
// run paths. Each now has one path; this pins the shrink and drives the merged paths through their real entrypoints.

test('unit:remote-shards-merged-paths — remote-shards.ts stays at least 120 lines under its 791-line size', async () => {
  const lines = (await readFile(new URL('../src/merge-writer/remote-shards.ts', import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(lines <= 671, `remote-shards.ts has ${lines} lines`);
});

test('unit:remote-shards-merged-paths — one host-selection test and one reason for every host it turns away', () => {
  const host = (fields: Partial<HostReading>): HostReading => ({ name: 'box', cores: 8, busy: 1, steal: 0, celsius: 50, limit: 85, away: false, ...fields });
  assert.equal(readyHost(host({})), true);
  assert.equal(readyHost(host({ celsius: null })), true);
  const refused: [Partial<HostReading>, string][] = [
    [{ away: true, reason: 'unreachable' }, 'unreachable'],
    [{ away: true }, 'away'],
    [{ celsius: 90, sensor: 'k10temp' }, 'too hot (k10temp 90°C, limit 85°C)'],
    [{ celsius: 85 }, 'too hot (85°C, limit 85°C)'],
    [{ busy: 9 }, 'overloaded (load 9 on 8 cores)'],
  ];
  for (const [fields, reason] of refused) {
    assert.equal(readyHost(host(fields)), false, JSON.stringify(fields));
    assert.equal(hostNotReadyReason(host(fields)), reason);
  }
});

test('unit:remote-shards-merged-paths — an expired ControlMaster socket is reopened once and the session runs on the fresh one', async () => {
  const masters: string[] = [], exits: string[] = [];
  const run: ChildRun = async (command, args) => {
    if (args.includes('-G')) return 'hostname box\nuser me\n';
    const socket = args[args.indexOf('-S') + 1]!;
    if (args.includes('-fNM')) { masters.push(socket); return ''; }
    if (args.includes('-O')) { exits.push(socket); return ''; }
    return `${command} ${socket}`;
  };
  const transport = shardSshSession(run, '/tmp/gy-4512-known-hosts');
  try {
    let calls = 0;
    const out = await transport.session('me@box', async words => {
      calls++;
      const socket = words[words.indexOf('-S') + 1]!;
      if (calls === 1) throw Object.assign(new Error('ssh exited 255'), { stderr: `Control socket connect(${socket}): No such file or directory` });
      return String(await run('ssh', [...words, 'probe']));
    });
    assert.equal(calls, 2);
    assert.equal(masters.length, 2, 'the dead master is dropped and one fresh master opened');
    assert.equal(out, `ssh ${masters[1]}`, 'the retry runs over the fresh master');
    let refused = 0;
    await assert.rejects(transport.session('me@box', async () => { refused++; throw Object.assign(new Error('ssh exited 255'), { stderr: 'Permission denied (publickey)' }); }), /ssh exited 255/);
    assert.equal(refused, 1, 'any other SSH failure is not retried');
  } finally { await transport.close(); }
  assert.deepEqual(exits, [masters[1]], 'close exits only the live master');
});
