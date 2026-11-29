import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimScript, hostShimVerbs, missingTrialVerbs } from '../src/host-shim.js';
import { parseHostProbe, readHostReadings } from '../src/hosts.js';
import { encodeLoopHosts, loopHosts } from '../src/model/loop-presence.js';
import { machineLine } from '../src/model/machine-load.js';
import { readShardHosts, rereadHotHosts, remoteShardSummary, underHeatLimit } from '../src/merge-writer/remote-shards.js';
import { trialContainerLaunch } from '../src/merge-writer/trial-container.js';
import { trialHotCelsius, trialStartOrder, type TrialLoad } from '../src/merge-writer/trial-load.js';
import WorkersPage from '../web/pages/workers.js';
import { fixtureShim, shardHosts } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4255 AC-1: per-machine heat limit — 92 °C for AMD k10temp Tctl, 85 °C otherwise,
// overridable per host in the host list; refusals name sensor, reading and limit in one line;
// status shows each machine's limit; older helpers keep the old 85 °C limit.

const proof = 'unit:heat-limit-per-cpu';

async function launchWithSensor(
  label: string,
  sensor: { name: string; tempLabel?: string; celsius: number; crit?: number },
  loadExtra: Partial<TrialLoad> & { hotCelsiusOverride?: number } = {},
) {
  const base = await temporaryDirectory(label, process.cwd());
  const bin = join(base, 'bin'), hwmon = join(base, 'hwmon'), log = join(base, 'docker.log'), dir = join(hwmon, 'hwmon0');
  await mkdir(bin); await mkdir(dir, { recursive: true });
  await writeFile(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexit 0\n`);
  await writeFile(join(bin, 'df'), '#!/bin/sh\necho Avail\necho 100000000000\n');
  await chmod(join(bin, 'docker'), 0o755); await chmod(join(bin, 'df'), 0o755);
  await writeFile(join(dir, 'name'), `${sensor.name}\n`);
  await writeFile(join(dir, 'temp1_input'), `${sensor.celsius * 1000}\n`);
  if (sensor.tempLabel) await writeFile(join(dir, 'temp1_label'), `${sensor.tempLabel}\n`);
  if (sensor.crit) await writeFile(join(dir, 'temp1_crit'), `${sensor.crit * 1000}\n`);
  const load: TrialLoad = {
    slots: join(base, 'slots'),
    cap: 2,
    order: trialStartOrder.merge,
    hotCelsius: trialHotCelsius,
    floorBytes: 30e9,
    hwmon,
    pressureBoundSeconds: 600,
    ...loadExtra,
  };
  const [program, ...words] = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [[base, '/scratch', false]], network: 'none', load });
  const child: ChildProcess = spawn(program!, [...words, 'true'], { cwd: base, env: { PATH: `${bin}:/usr/bin:/bin` }, stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  child.stderr!.on('data', chunk => { said += chunk; });
  const started = async () => (await readFile(log, 'utf8').catch(() => '')).includes(' start ');
  try {
    for (let waited = 0; !(await started()) && !said.includes('waiting'); waited += 50) {
      assert.ok(waited < 15_000, 'the launcher either starts or says it waits');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { started: await started(), said };
  } finally {
    if (child.exitCode === null) { const gone = new Promise(resolve => child.once('close', resolve)); child.kill('SIGTERM'); await gone; }
  }
}

test(`${proof} — k10temp Tctl at 88 °C starts, coretemp at 88 °C waits, and a host override of 80 °C waits at 82 °C naming sensor, reading and limit`, async () => {
  // AMD Ryzen k10temp Tctl at 88 °C (limit 92 °C): trial starts.
  const amdCool = await launchWithSensor('gy-4255-amd-88', { name: 'k10temp', tempLabel: 'Tctl', celsius: 88 });
  assert.equal(amdCool.started, true, `k10temp Tctl at 88C should start: ${amdCool.said}`);

  // AMD Ryzen k10temp Tctl at 92 °C (limit 92 °C): waits naming sensor, reading and limit in one line.
  const amdHot = await launchWithSensor('gy-4255-amd-92', { name: 'k10temp', tempLabel: 'Tctl', celsius: 92 });
  assert.equal(amdHot.started, false);
  assert.match(amdHot.said, /waiting: .*92C.*92C limit.*k10temp Tctl/);

  // Intel coretemp (ROG laptop) at 88 °C (limit 85 °C): waits naming sensor, reading and limit in one line.
  const intelHot = await launchWithSensor('gy-4255-intel-88', { name: 'coretemp', tempLabel: 'Package id 0', celsius: 88, crit: 105 });
  assert.equal(intelHot.started, false);
  assert.match(intelHot.said, /waiting: .*88C.*85C limit.*coretemp Package id 0/);

  // Per-host override of 80 °C on k10temp Tctl at 82 °C: waits naming sensor, reading and limit in one line.
  const overridden = await launchWithSensor('gy-4255-override-80', { name: 'k10temp', tempLabel: 'Tctl', celsius: 82 }, { hotCelsiusOverride: 80 });
  assert.equal(overridden.started, false);
  assert.match(overridden.said, /waiting: .*82C.*80C limit.*k10temp Tctl/);
});

test(`${proof} — shim probe, placement, host list override, status line, and older-helper compatibility`, async () => {
  const fixture = await shardHosts('gy-4255-shim', ['amd', 'intel', 'capped', 'older'], { 'mainworks-trial:local': `sha256:${'4255'.repeat(16)}` });
  const writeSensor = async (host: string, name: string, celsius: number, tempLabel?: string) => {
    const dir = join(fixture.root, 'hwmon', host, 'hwmon0');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'name'), `${name}\n`);
    await writeFile(join(dir, 'temp1_input'), `${celsius * 1000}\n`);
    if (tempLabel) await writeFile(join(dir, 'temp1_label'), `${tempLabel}\n`);
  };
  await writeSensor('amd', 'k10temp', 88, 'Tctl');
  await writeSensor('intel', 'coretemp', 88, 'Package id 0');
  await writeSensor('capped', 'k10temp', 82, 'Tctl');
  await writeSensor('older', 'k10temp', 88, 'Tctl');

  // Give each host its own hwmon path in its shim; older host runs a pre-probe:2 shim without temp-limit.
  const hostShim = async (host: string, older = false) => {
    let script = fixtureShim(hostShimScript, fixture.root).replaceAll(`${fixture.root}/hwmon`, `${fixture.root}/hwmon/${host}`);
    if (older) {
      const olderVerbs = hostShimVerbs.filter(v => v !== 'probe:2').join(' ');
      const legacyTempLine = `    for d in ${fixture.root}/hwmon/${host}/hwmon*; do n=$(cat "$d/name" 2>/dev/null); for t in "$d"/temp*_input; do [ -r "$t" ] && echo "temp $n $(cat "$t")"; done; done`;
      script = script
        .replace(/^    echo "shim [0-9a-f]{64}"$/m, `    echo "shim ${'a'.repeat(64)}"`)
        .replace(/^    echo "verbs .*"$/m, `    echo "verbs ${olderVerbs}"`)
        .replace(/^    .*temp-median.*$/gm, legacyTempLine);
    }
    const path = join(fixture.root, `shim-${host}`);
    await writeFile(path, script);
    await chmod(path, 0o755);
    return path;
  };
  const shims = {
    amd: await hostShim('amd'),
    intel: await hostShim('intel'),
    capped: await hostShim('capped'),
    older: await hostShim('older', true),
  };
  await writeFile(join(fixture.bin, 'ssh'), `#!/bin/sh
if [ "$1" = -G ]; then exec /usr/bin/ssh "$@"; fi
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
for last; do :; done
for arg; do case "$arg" in *@*) target="$arg";; esac; done
host="\${target#*@}"; dir="${fixture.root}/hosts/$host"
if [ ! -d "$dir" ] || [ -e "$dir.down" ]; then echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255; fi
cd "$dir/home" && export HOME="$dir/home" PATH="$dir/bin:/usr/bin:/bin" GRAPHYARD_HOST_FLOOR_GB=0 GRAPHYARD_PROBE_SAMPLE_SECONDS=0.01
case "$host" in
  amd) shim="${shims.amd}" ;;
  intel) shim="${shims.intel}" ;;
  capped) shim="${shims.capped}" ;;
  older) shim="${shims.older}" ;;
  *) shim="${fixture.shim}" ;;
esac
SSH_ORIGINAL_COMMAND="$last" exec "$shim"
`);
  await chmod(join(fixture.bin, 'ssh'), 0o755);

  const hostsJson = join(await temporaryDirectory('gy-4255-hosts'), 'hosts.json');
  await writeFile(hostsJson, JSON.stringify([
    { target: 'gy-compute@amd', addedAt: '2026-11-29T00:00:00.000Z' },
    { target: 'gy-compute@intel', addedAt: '2026-11-29T00:00:00.000Z' },
    { target: 'gy-compute@capped', addedAt: '2026-11-29T00:00:00.000Z', hotCelsius: 80 },
    { target: 'gy-compute@older', addedAt: '2026-11-29T00:00:00.000Z' },
  ]));

  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${fixture.bin}:${process.env.PATH}` },
  });

  // Current shim reports which sensor and limit it used.
  const amdProbeText = String(await run('ssh', ['gy-compute@amd', 'probe']));
  assert.match(amdProbeText, /^temp-limit 92 k10temp Tctl$/m, amdProbeText);
  const amdParsed = parseHostProbe(amdProbeText);
  assert.equal(amdParsed?.celsius, 88);
  assert.equal(amdParsed?.limit, 92);
  assert.equal(amdParsed?.sensor, 'k10temp Tctl');

  // Placement readings via readShardHosts: amd (88 < 92) is under limit; intel (88 >= 85) waits;
  // capped (override 80, 82 >= 80) waits; older helper stays ready and keeps old 85 °C limit (88 >= 85 waits).
  const shardReadings = await readShardHosts(['gy-compute@amd', 'gy-compute@intel', 'gy-compute@capped', 'gy-compute@older'], run, 4, undefined, hostsJson);
  const byName = new Map(shardReadings.map(r => [r.name, r]));
  assert.equal(byName.get('gy-compute@amd')?.limit, 92);
  assert.equal(underHeatLimit(byName.get('gy-compute@amd')!), true);
  assert.equal(byName.get('gy-compute@intel')?.limit, 85);
  assert.equal(underHeatLimit(byName.get('gy-compute@intel')!), false);
  assert.equal(byName.get('gy-compute@capped')?.limit, 80);
  assert.equal(underHeatLimit(byName.get('gy-compute@capped')!), false);
  assert.equal(byName.get('gy-compute@older')?.away, false, 'older helper stays ready');
  assert.equal(byName.get('gy-compute@older')?.limit, 85, 'older helper keeps 85C limit');
  assert.equal(underHeatLimit(byName.get('gy-compute@older')!), false);
  assert.deepEqual(missingTrialVerbs({ shim: 'a'.repeat(64), verbs: hostShimVerbs.filter(v => v !== 'probe:2') }), []);

  // Placement refusal names sensor, reading and limit in one line.
  const [intelRefused] = await rereadHotHosts(
    [byName.get('gy-compute@intel')!],
    async () => [byName.get('gy-compute@intel')!],
    { sleep: async () => {} },
  );
  assert.match(intelRefused!.reason ?? '', /88°C.*limit 85°C.*coretemp Package id 0/);

  // Status shows each machine's limit.
  const loopReadings = await readHostReadings([], { file: hostsJson, run, local: 'vishrog' });
  const amdLoop = loopReadings.find(r => r.host === 'gy-compute@amd')!;
  const cappedLoop = loopReadings.find(r => r.host === 'gy-compute@capped')!;
  assert.equal(amdLoop.limit, 92);
  assert.equal(cappedLoop.limit, 80);
  assert.match(machineLine({ name: amdLoop.host, away: amdLoop.away, cores: amdLoop.cores, busy: amdLoop.busy, celsius: amdLoop.celsius, limit: amdLoop.limit }), /88°C\/92°C/);
  assert.match(machineLine({ name: cappedLoop.host, away: cappedLoop.away, cores: cappedLoop.cores, busy: cappedLoop.busy, celsius: cappedLoop.celsius, limit: cappedLoop.limit }), /82°C\/80°C/);
  const summary = remoteShardSummary([{ at: '2026-11-29T00:00:00.000Z', host: 'vishrog', shards: 2, remote: 2, wallMs: 1000, queuedWhileIdle: 0, celsius: 70, hosts: [] }], loopReadings)!;
  assert.equal(summary.hosts.find(h => h.name === 'gy-compute@amd')?.limit, 92);
  assert.equal(summary.hosts.find(h => h.name === 'gy-compute@capped')?.limit, 80);

  // Workers page shows each machine's heat limit while keeping the Temperature column as a plain reading.
  const page = renderToStaticMarkup(createElement(WorkersPage, {
    work: [], observedAt: new Date().toISOString(), setSelected: () => {}, setView: () => {}, token: 'fixture',
    status: { hosts: loopHosts(encodeLoopHosts([amdLoop, cappedLoop])) },
  } as never));
  assert.match(page, /data-host="gy-compute@amd"[^]*?data-host-limit="true"[^>]*>Heat limit 92°C</);
  assert.match(page, /data-host="gy-compute@amd"[^]*?data-label="Temperature">88°C</);
  assert.match(page, /data-host="gy-compute@capped"[^]*?data-host-limit="true"[^>]*>Heat limit 80°C</);
  assert.match(page, /data-host="gy-compute@capped"[^]*?data-label="Temperature">82°C</);

  // Real shim run-shard entrypoint: amd (k10temp Tctl 88C) starts, capped (override 80C at 82C) waits naming sensor, reading and limit.
  const prepareFakeRun = async (host: string) => {
    const runDir = join(fixture.home(host), '.graphyard', 'runs', 'trial-gy4255');
    await mkdir(join(runDir, 'repo'), { recursive: true });
    await writeFile(join(runDir, 'image'), 'mainworks-trial:local\n');
    await writeFile(join(fixture.root, 'hosts', host, 'docker', 'state.json'), JSON.stringify({ images: { 'mainworks-trial:local': `sha256:${'4255'.repeat(16)}` }, containers: {} }));
    await writeFile(join(fixture.root, 'hosts', host, 'bin', 'df'), '#!/bin/sh\necho Avail\necho 100000000000\n');
    await chmod(join(fixture.root, 'hosts', host, 'bin', 'df'), 0o755);
  };
  await prepareFakeRun('amd');
  await prepareFakeRun('capped');
  const amdReq = JSON.stringify({ files: ['a.test.ts'], argv: ['true'], cpus: 1, deadline: Date.now() + 60_000 });
  const amdRun = await new Promise<{ code: number | null; stderr: string }>(resolve => {
    const child = spawn(shims.amd, [], {
      cwd: fixture.home('amd'),
      env: { ...process.env, HOME: fixture.home('amd'), PATH: `${join(fixture.root, 'hosts', 'amd', 'bin')}:/usr/bin:/bin`, GRAPHYARD_HOST_FLOOR_GB: '0', SSH_ORIGINAL_COMMAND: 'run-shard trial-gy4255 1' },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', chunk => { stderr += chunk; });
    child.stdin!.end(amdReq);
    child.once('close', code => resolve({ code, stderr }));
  });
  assert.equal(amdRun.code, 0, `amd run-shard at 88C should start: ${amdRun.stderr}`);

  const cappedReq = JSON.stringify({ files: ['a.test.ts'], argv: ['true'], cpus: 1, deadline: Date.now() + 60_000, hotCelsius: 80 });
  const cappedStderr = await new Promise<string>((resolve, reject) => {
    const child = spawn(shims.capped, [], {
      cwd: fixture.home('capped'),
      env: { ...process.env, HOME: fixture.home('capped'), PATH: `${join(fixture.root, 'hosts', 'capped', 'bin')}:/usr/bin:/bin`, GRAPHYARD_HOST_FLOOR_GB: '0', SSH_ORIGINAL_COMMAND: 'run-shard trial-gy4255 1' },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`timed out waiting for heat refusal: ${stderr}`)); }, 15_000);
    child.stderr!.on('data', chunk => {
      stderr += chunk;
      if (stderr.includes('waiting:')) { clearTimeout(timer); child.kill('SIGTERM'); resolve(stderr); }
    });
    child.stdin!.end(cappedReq);
  });
  assert.match(cappedStderr, /waiting: .*82C.*80C limit.*k10temp Tctl/);
});
