import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildRun } from '../src/child-runner.js';
import {
  addHost,
  helperSigner,
  hostLoginTarget,
  probeHost,
  readHostReadings,
  refreshHostHelper,
  setHostSessions,
  shareHost,
  shareHostKeySigned,
  sshIdentityArgs,
} from '../src/hosts.js';
import { hostShimDigest, trialVerbs } from '../src/host-shim.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repo = fileURLToPath(new URL('..', import.meta.url));

test('unit:hosts-shrink — src/hosts.ts is at least 150 lines shorter than its 955-line base', async () => {
  const source = await readFile(join(repo, 'src/hosts.ts'), 'utf8');
  const lines = source.trimEnd().split('\n').length;
  assert.ok(lines <= 805, `expected src/hosts.ts to be <= 805 lines (at least 150 shorter than 955), got ${lines}`);
});

test('unit:hosts-shrink — SSH commands for probe, helper update fallback, login target and share are exact', async () => {
  const dir = await temporaryDirectory('hosts-ssh-exact');
  const restore = patchEnv({ MAINWORKS_CLUSTER_HOME: dir });
  try {
    helperSigner();
    const knownHosts = join(dir, 'known_hosts');
    const identity = sshIdentityArgs();
    const calls: { cmd: string; args: string[] }[] = [];

    const okVerbs = [...trialVerbs, 'update-shim:2'].join(' ');
    const runProbe: ChildRun = async (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      return `shim ${hostShimDigest}\nverbs ${okVerbs}\ncores 8\nload 0.5\nruns 0\nuser 1001 gy-compute\n`;
    };
    const probed = await probeHost('gy-compute@box:2222', runProbe, knownHosts);
    assert.equal(probed.ok, true);
    assert.deepEqual(calls[0], {
      cmd: 'ssh',
      args: [
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
        ...identity,
        '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new',
        '-p', '2222', 'gy-compute@box', 'probe',
      ],
    });

    // Helper update fallback: update-shim:2 fails with missing signers -> update-shim:1 fails -> login-door sudo -n replace
    calls.length = 0;
    let probeCount = 0;
    const runFallback: ChildRun = async (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      if (cmd === 'ssh' && args.at(-1) === 'probe') {
        probeCount++;
        return probeCount === 1
          ? `shim ${'0'.repeat(64)}\nverbs ${okVerbs} update-shim:1\ncores 8\nload 0.5\nruns 0\nuser 1001 gy-compute\n`
          : `shim ${hostShimDigest}\nverbs ${okVerbs}\ncores 8\nload 0.5\nruns 0\nuser 1001 gy-compute\n`;
      }
      if (cmd === 'sh' && args[0] === '-c' && args[1]?.includes('SetEnv=MAINWORKS_SIGNERS=/etc/ssh/graphyard_helper_signers')) {
        const err: any = new Error('KeyError: MAINWORKS_SIGNERS');
        err.stderr = "KeyError: 'MAINWORKS_SIGNERS'\n";
        err.status = 1;
        throw err;
      }
      if (cmd === 'sh' && args[0] === '-c' && args[1]?.includes('update-shim')) {
        const err: any = new Error('KeyError: MAINWORKS_SIGNERS');
        err.stderr = "KeyError: 'MAINWORKS_SIGNERS'\n";
        err.status = 1;
        throw err;
      }
      if (cmd === 'ssh' && args.includes('-G')) {
        return 'hostname box.tailnet\nport 2222\n';
      }
      if (cmd === 'ssh' && args.at(-1)?.startsWith('sudo -n sh -c ')) {
        return '';
      }
      return '';
    };
    const refreshError = await refreshHostHelper('gy-compute@box:2222', { run: runFallback, knownHosts, login: 'alice@box.tailnet' });
    assert.equal(refreshError, null);
    assert.equal(calls.filter(c => c.cmd === 'sh' && c.args[1]?.includes('update-shim')).length, 2);
    const loginReplace = calls.find(c => c.cmd === 'ssh' && c.args.at(-1)?.startsWith('sudo -n sh -c '));
    assert.ok(loginReplace, 'expected login-door sudo -n replacement');
    assert.deepEqual(loginReplace.args.slice(0, -1), [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
      ...identity,
      '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new',
      'alice@box.tailnet',
    ]);

    // shareHost pipe command
    calls.length = 0;
    await shareHost('gy-compute@box:2222', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI0123456789012345678901234567890123456789012 test@host', {
      run: async (cmd, args) => { calls.push({ cmd, args: [...args] }); return ''; },
      knownHosts,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, 'sh');
    assert.match(calls[0]!.args[1]!, /'ssh' '-o' 'BatchMode=yes' '-o' 'ConnectTimeout=5'.*'-p' '2222' 'gy-compute@box' 'share'$/);

    // hostLoginTarget returns explicit login when provided
    assert.equal(hostLoginTarget('gy-compute@box:2222', 'alice@box'), 'alice@box');

    // addHost non-interactive prepare uses ConnectTimeout=10 and sudo -n
    calls.length = 0;
    let prepared = false;
    const runAdd: ChildRun = async (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      if (cmd === 'ssh' && args.includes('-G')) return 'hostname box\nport 22\nuser alice\n';
      if (cmd === 'ssh' && args.at(-1)?.startsWith('sudo -n sh -c ')) {
        prepared = true;
        return 'Ready. On the Mainworks machine run: mainworks host add gy-compute@box:2222\n';
      }
      if (cmd === 'ssh' && args.at(-1) === 'echo mainworks-plain-shell') {
        const err: any = new Error('refused'); err.status = 1; throw err;
      }
      if (cmd === 'ssh' && args.at(-1) === 'probe') {
        if (!prepared) { const err: any = new Error('unreachable'); err.status = 255; throw err; }
        return `shim ${hostShimDigest}\nverbs ${okVerbs}\ncores 8\nload 0.5\nruns 0\nuser 1001 gy-compute\n`;
      }
      throw new Error(`unexpected: ${cmd} ${args.join(' ')}`);
    };
    const added = await addHost('alice@box', {
      file: join(dir, 'hosts.json'),
      knownHosts,
      run: runAdd,
      terminal: false,
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI0123456789012345678901234567890123456789012 test@host',
    });
    assert.equal(added.target, 'gy-compute@box:2222');
    const prepareCall = calls.find(c => c.cmd === 'ssh' && c.args.at(-1)?.startsWith('sudo -n sh -c '));
    assert.ok(prepareCall);
    assert.deepEqual(prepareCall.args.slice(0, -1), [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
      ...identity,
      '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new',
      'alice@box',
    ]);
  } finally {
    restore();
  }
});

test('unit:hosts-shrink — src/hosts.ts is at least 120 lines shorter than its 786-line base (GY-4479)', async () => {
  const source = await readFile(join(repo, 'src/hosts.ts'), 'utf8');
  const lines = source.trimEnd().split('\n').length;
  assert.ok(lines <= 666, `expected src/hosts.ts to be <= 666 lines (at least 120 shorter than 786), got ${lines}`);
});

test('unit:hosts-shrink — SSH commands for readHostReadings, shareHostKeySigned, direct addHost and setHostSessions are exact (GY-4479)', async () => {
  const dir = await temporaryDirectory('hosts-ssh-exact-gy4479');
  const restore = patchEnv({ MAINWORKS_CLUSTER_HOME: dir });
  try {
    helperSigner();
    const knownHosts = join(dir, 'known_hosts');
    const hostsFile = join(dir, 'hosts.json');
    const identity = sshIdentityArgs();
    const baseSsh = [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
      ...identity,
      '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new',
    ];
    const okVerbs = [...trialVerbs, 'update-shim:2', 'run-session:1'].join(' ');
    const calls: { cmd: string; args: string[] }[] = [];

    // Direct gy-compute@ addHost: opensPlainShell -> probe -> operatorLogin (-p 22)
    const runDirectAdd: ChildRun = async (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      if (cmd === 'ssh' && args.includes('-G')) return 'hostname box.tailnet\nport 2222\n';
      if (cmd === 'ssh' && args.at(-1) === 'echo mainworks-plain-shell') {
        const err: any = new Error('refused'); err.status = 1; throw err;
      }
      if (cmd === 'ssh' && args.at(-1) === 'probe') {
        return `shim ${hostShimDigest}\nverbs ${okVerbs}\ncores 8\nload 0.5\nruns 0\nuser 1001 gy-compute\n`;
      }
      if (cmd === 'ssh' && args.at(-1) === 'true') {
        const err: any = new Error('refused'); err.status = 255; throw err;
      }
      return '';
    };
    const added = await addHost('gy-compute@box:2222', { file: hostsFile, knownHosts, run: runDirectAdd });
    assert.equal(added.added, true);
    assert.deepEqual(calls.find(c => c.cmd === 'ssh' && c.args.at(-1) === 'echo mainworks-plain-shell'), {
      cmd: 'ssh',
      args: [...baseSsh, '-p', '2222', 'gy-compute@box', 'echo mainworks-plain-shell'],
    });
    assert.deepEqual(calls.find(c => c.cmd === 'ssh' && c.args.at(-1) === 'probe'), {
      cmd: 'ssh',
      args: [...baseSsh, '-p', '2222', 'gy-compute@box', 'probe'],
    });
    const opCall = calls.find(c => c.cmd === 'ssh' && c.args.at(-1) === 'true');
    assert.ok(opCall, 'expected operatorLogin ssh -p 22 check');
    assert.deepEqual(opCall.args.slice(0, baseSsh.length + 2), [...baseSsh, '-p', '22']);

    // setHostSessions probes host over SSH
    calls.length = 0;
    await setHostSessions('gy-compute@box:2222', 2, { file: hostsFile, run: runDirectAdd });
    assert.deepEqual(calls[0], {
      cmd: 'ssh',
      args: [...baseSsh, '-p', '2222', 'gy-compute@box', 'probe'],
    });

    // shareHostKeySigned pipes signed key over ssh with verb share-key
    calls.length = 0;
    const pubKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI0123456789012345678901234567890123456789012 peer@host';
    const label = await shareHostKeySigned('gy-compute@box:2222', pubKey, {
      run: async (cmd, args) => { calls.push({ cmd, args: [...args] }); return ''; },
      knownHosts,
      configHome: dir,
    });
    assert.equal(label, 'peer@host');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, 'sh');
    assert.match(calls[0]!.args[1]!, /BEGIN SSH SIGNATURE/);
    assert.match(calls[0]!.args[1]!, /'ssh' '-o' 'BatchMode=yes' '-o' 'ConnectTimeout=5'.*'-p' '2222' 'gy-compute@box' 'share-key'$/);

    // readHostReadings probes local host and remote host with identical SSH args
    calls.length = 0;
    const readings = await readHostReadings([], {
      file: hostsFile,
      knownHosts,
      local: 'local-box',
      run: async (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        return `shim ${hostShimDigest}\nverbs ${okVerbs}\ncores 8\nload 0.5\nruns 0\nuser 1001 gy-compute\n`;
      },
    });
    assert.equal(readings.length, 2);
    assert.equal(readings[0]!.local, true);
    assert.equal(readings[1]!.away, false);
    assert.deepEqual(calls.find(c => c.cmd === 'ssh'), {
      cmd: 'ssh',
      args: [...baseSsh, '-p', '2222', 'gy-compute@box', 'probe'],
    });
  } finally {
    restore();
  }
});
