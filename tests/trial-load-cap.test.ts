import { test } from 'node:test';
import { freePort } from './helpers/http-server.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { trialDockerHost } from './helpers/merge-writer-cycle.js';
import { trialContainerBoundary } from '../src/merge-writer/trial-container.js';
import { trialContainerCap, trialLoad, trialStartOrder } from '../src/merge-writer/trial-load.js';
import { serveHead } from '../src/merge-writer/serve-head.js';
import { until } from './helpers/until.js';

const proof = 'unit:tests/trial-load-cap.test.ts';
const machine = trialDockerHost;

test(`${proof} — with the cap reached a further start waits until one ends`, async () => {
  const host = await machine('load-cap');
  try {
    const first = host.launch({ cap: 2 });
    host.launch({ cap: 2 });
    await until(async () => await host.started() === 2, 'two starts fit the cap of two', 15_000);
    const third = host.launch({ cap: 2 });
    await until(() => third.said().includes('waiting: the machine-wide cap of 2 trial containers is reached'), 'the third start says what it waits for', 15_000);
    assert.equal(await host.started(), 2, 'the start over the cap never reaches Docker');
    await host.end(first.child);
    await until(async () => await host.started() === 3, 'the waiting start takes the freed slot', 15_000);
    assert.match(third.said(), /starting/);
  } finally { await host.close(); }
});

test(`${proof} — a CPU sensor at 95C holds a start until it cools; a hot non-CPU sensor does not`, async () => {
  const host = await machine('load-hot');
  try {
    await host.sensor('nvme', 99_000);
    await host.sensor('coretemp', 95_000);
    const held = host.launch();
    await until(() => held.said().includes('waiting: a CPU sensor reads 95C, at or over its 95C limit'), 'the start says the CPU is hot', 15_000);
    assert.equal(await host.started(), 0, 'nothing starts while the CPU is at 95C');
    await host.sensor('coretemp', 94_000);
    await until(async () => await host.started() === 1, 'the start goes once the sensor clears', 15_000);
  } finally { await host.close(); }
});

test(`${proof} — a start waits while its volume is under the disk floor and goes once it clears`, async () => {
  const host = await machine('load-disk');
  try {
    await writeFile(host.avail, '29000000000\n');
    const held = host.launch();
    await until(() => held.said().includes('is under the disk floor'), 'the start names the short volume', 15_000);
    assert.equal(await host.started(), 0);
    await writeFile(host.avail, '31000000000\n');
    await until(async () => await host.started() === 1, 'the start goes once the disk clears', 15_000);
  } finally { await host.close(); }
});

test(`${proof} — at normal readings a start proceeds at once, without waiting`, async () => {
  const host = await machine('load-normal');
  try {
    await host.sensor('coretemp', 70_000);
    const at = Date.now(), { said } = host.launch({ pollSeconds: 1 });
    await until(async () => await host.started() === 1, 'the start goes', 15_000);
    assert.ok(Date.now() - at < 900, 'no wait of even one retry');
    assert.equal(said(), '');
  } finally { await host.close(); }
});

test(`${proof} — a freed slot goes to the gate before the merge trial, and the merge trial before worker verification (GY-3444)`, async () => {
  const host = await machine('load-order');
  try {
    const occupant = host.launch({ cap: 1 });
    await until(async () => await host.started() === 1, 'the slot is taken', 15_000);
    const verification = host.launch({ cap: 1, order: trialStartOrder.verification });
    await until(() => verification.said().includes('waiting'), 'verification waits', 15_000);
    const merge = host.launch({ cap: 1, order: trialStartOrder.merge });
    await until(() => merge.said().includes('waiting'), 'the merge trial waits', 15_000);
    const gate = host.launch({ cap: 1, order: trialStartOrder.gate });
    await until(() => gate.said().includes('waiting'), 'the gate waits', 15_000);
    await host.end(occupant.child);
    await until(() => gate.said().includes('starting'), 'the gate goes first', 15_000);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(merge.said().includes('starting') || verification.said().includes('starting'), false);
    await host.end(gate.child);
    await until(() => merge.said().includes('starting'), 'the merge trial goes second', 15_000);
    assert.equal(verification.said().includes('starting'), false);
    await host.end(merge.child);
    await until(() => verification.said().includes('starting'), 'worker verification goes last', 15_000);
  } finally { await host.close(); }
});

test(`${proof} — a start that waited holds no place in the queue once it runs, so later-order starts use the free slots`, async () => {
  const host = await machine('load-queue');
  try {
    const occupant = host.launch({ cap: 2 }), other = host.launch({ cap: 2 });
    await until(async () => await host.started() === 2, 'both slots are taken', 15_000);
    const merge = host.launch({ cap: 2 });
    await until(() => merge.said().includes('waiting'), 'the merge trial waits', 15_000);
    await host.end(occupant.child);
    await until(() => merge.said().includes('starting'), 'the merge trial runs', 15_000);
    await host.end(other.child);
    const verification = host.launch({ cap: 2, order: trialStartOrder.verification });
    await until(async () => await host.started() === 4, 'the free slot goes to a later-order start beside the running merge trial', 15_000);
    assert.equal(verification.said(), '');
  } finally { await host.close(); }
});

test(`${proof} — the cap is one per trial lane, and every start reads the install's disk floor and one machine-wide directory`, async () => {
  assert.equal(trialContainerCap(24), 12);
  assert.equal(trialContainerCap(4), 6, 'small hosts keep room for every trial\'s serve and session pair');
  const root = await temporaryDirectory('load-config', process.cwd());
  await mkdir(join(root, '.graphyard'));
  await writeFile(join(root, '.graphyard', 'master.json'), JSON.stringify({ run: { diskFloorGb: 50 } }));
  const merge = await trialLoad(root, 'merge'), other = await trialLoad(join(root, 'elsewhere'), 'verification');
  assert.equal(merge.floorBytes, 50e9);
  assert.equal(other.floorBytes, 30e9);
  assert.equal(merge.slots, other.slots);
  assert.ok(merge.order < other.order);
});

test(`${proof} — a serve command's time to answer starts when its container does`, async () => {
  const base = await temporaryDirectory('load-serve', process.cwd());
  const port = await freePort();
  const launcher = join(base, 'launcher');
  await writeFile(launcher, '#!/bin/sh\necho "mainworks trial container: waiting: a CPU sensor reads 95C or more" >&2\nsleep 1.3\necho "mainworks trial container: starting" >&2\nexec "$@"\n');
  await chmod(launcher, 0o755);
  const server = join(base, 'server.cjs');
  await writeFile(server, `require('http').createServer((q, r) => r.end('ok')).listen(${port}, '127.0.0.1');\n`);
  const command = `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)}`;
  const serving = serveHead(base, { kind: 'command', id: 'app', command, url: `http://127.0.0.1:${port}/`, readySeconds: 1 } as never,
    { sha: 'a'.repeat(40), env: { PATH: process.env.PATH ?? '' }, budgetMs: 20_000, wrapper: [launcher], scratch: base });
  try { assert.equal(await serving.ready, `http://127.0.0.1:${port}`); } finally { await serving.close(); }
});

test(`${proof} — a trial's compose-network container counts under the same load as its others`, async () => {
  if (existsSync('/etc/graphyard-trial')) return; // Nested trials start no Docker container.
  const allocation = await temporaryDirectory('load-network', process.cwd());
  const load = await trialLoad(allocation, 'merge');
  const boundary = trialContainerBoundary([allocation], [], Date.now() + 60_000, load);
  const spec = (words: string[]) => JSON.parse(words.at(-1)!) as { network: string; load: unknown };
  assert.deepEqual(spec(boundary()).load, load);
  const network = spec(boundary('container:abc'));
  assert.equal(network.network, 'container:abc');
  assert.deepEqual(network.load, load);
});


test('e2e:trial-overload-timeout-retrial — a reduced cap counts running containers in higher-numbered slots', async () => {
  const host = await machine('load-cap-reduced');
  try {
    const first = host.launch({ cap: 4 });
    await until(async () => await host.started() === 1, 'first started', 15_000);
    const second = host.launch({ cap: 4 });
    await until(async () => await host.started() === 2, 'second started', 15_000);
    const third = host.launch({ cap: 4 });
    await until(async () => await host.started() === 3, 'third started', 15_000);
    host.launch({ cap: 4 });
    await until(async () => await host.started() === 4, 'fourth started', 15_000);
    await host.end(first.child); await host.end(second.child);
    const waiting = host.launch({ cap: 2 });
    await until(() => waiting.said().includes('cap of 2 trial containers'), 'the lower cap counts the two still running', 15_000);
    assert.equal(await host.started(), 4, 'free low slots do not grant extra capacity');
    await host.end(third.child);
    await until(async () => await host.started() === 5, 'a start fits once the running count falls below two', 15_000);
  } finally { await host.close(); }
});
