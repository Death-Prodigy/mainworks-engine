import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { addHost, helperSigner, helperSigningKeyFile, hostKnownHostsFile, hostsFile, localPublicKey, probeHost, readHostReadings, readHosts, refreshHostHelper, refreshTailnetPeers, tailnetPeersFile } from '../src/hosts.js';
import { masterCredentialMask } from '../src/master/confinement.js';
import { masterSessionConfinement } from '../src/master/launch.js';
import { ownerAskLines } from '../src/cli/master-status.js';
import { outdatedShimAttention } from '../src/merge-writer/remote-shards.js';
import { hostsNeedingOwnerAdd } from '../src/model/loop-presence.js';
import { fakeHosts, ownerLogin } from './helpers/fake-hosts.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4302 AC-1 (2, 3, 4):
// - host add and machine preparation run from a confined Lead session with no TTY, offering the
//   helper signing key as its real SSH identity and resolving tailnet addresses from the
//   loop-maintained tailnet-peers.json when /run/tailscale is hidden by confinement.
// - A build machine running a pre-GY-3879 forced launcher (update-shim:1), a GY-3891-or-later
//   helper (update-shim:2 with signer fallback), or an sshd with AcceptEnv MAINWORKS_SIGNERS takes
//   the current helper with no sudo; only a GY-3879..GY-3890 helper behind an sshd without
//   AcceptEnv MAINWORKS_SIGNERS raises exactly one owner ask naming host add.
// - Status lists any remaining owner ask in one line with the reason it needs a person.

const proof = 'integration:lead-adds-and-updates-hosts-without-owner';

test(`${proof} — confined Lead session with no TTY adds a stand-in machine via loop tailnet peer map and real -i signing key`, { timeout: 120_000 }, async t => {
  const tailnetIp = '100.64.0.42';
  const root = await temporaryDirectory('lead-adds-confined');
  const repo = join(root, 'repo');
  await mkdir(join(repo, '.git', 'objects'), { recursive: true });
  await mkdir(join(repo, '.git', 'refs', 'heads'), { recursive: true });
  await writeFile(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const config = join(root, 'config');
  const installDir = join(config, 'own-install');
  await mkdir(join(installDir, 'masters'), { recursive: true });
  const token = join(installDir, 'masters', 'master.token');
  await writeFile(token, 't'.repeat(40), { mode: 0o600 });

  // Unconfined loop refreshes tailnet-peers.json where /run/tailscale is reachable.
  const unconfinedBin = join(root, 'unconfined-bin');
  await mkdir(unconfinedBin, { recursive: true });
  const liveTailscale = join(unconfinedBin, 'tailscale');
  await writeFile(liveTailscale, `#!/bin/sh
if [ "$1" = "status" ] && [ "$2" = "--json" ]; then
  cat <<'JSON'
{"Self":{"HostName":"leadbox","DNSName":"leadbox.tailnet.ts.net.","TailscaleIPs":["100.64.0.1"]},"Peer":{"node1":{"HostName":"localbox","DNSName":"localbox.tailnet.ts.net.","TailscaleIPs":["${tailnetIp}"]}}}
JSON
  exit 0
fi
exit 1
`);
  await chmod(liveTailscale, 0o755);
  patchEnv({ PATH: `${unconfinedBin}:${process.env.PATH}` }, t);

  // Verify masterSessionConfinement exposes helper-signing-key and tailnet-peers.json read-only while keeping machine/ masked.
  const mask = masterCredentialMask({ credentialFile: token }, [], config);
  const confinement = await masterSessionConfinement(
    'claude',
    repo,
    { bwrap: 'bwrap', platform: 'linux', mountNamespaceWorks: true },
    [join(installDir, 'masters')],
    { GRAPHYARD_CONFIG_HOME: config },
    mask,
  );
  const signingKey = helperSigningKeyFile(config);
  const peersFile = tailnetPeersFile(config);
  assert.ok(existsSync(signingKey), 'masterSessionConfinement ensures helper-signing-key exists');
  assert.ok(existsSync(peersFile), 'masterSessionConfinement ensures tailnet-peers.json exists');
  assert.ok(
    confinement.wrapper.findIndex((w, i) => w === '--ro-bind' && confinement.wrapper[i + 1] === signingKey && confinement.wrapper[i + 2] === signingKey) > 0,
    'confined Lead session bind-mounts helper-signing-key read-only',
  );
  assert.ok(
    confinement.wrapper.findIndex((w, i) => w === '--ro-bind' && confinement.wrapper[i + 1] === peersFile && confinement.wrapper[i + 2] === peersFile) > 0,
    'confined Lead session bind-mounts tailnet-peers.json read-only',
  );

  const refreshed = await refreshTailnetPeers({
    configHome: config,
    run: (cmd, args, opts) => defaultChildRun(cmd, args, { ...opts, env: { ...process.env, PATH: `${unconfinedBin}:${process.env.PATH}` } }),
  });
  assert.equal(refreshed.localbox, tailnetIp, 'unconfined loop persists tailnet peer map');

  // Inside the confined Lead session, /run/tailscale is hidden so `tailscale status --json` fails.
  const confinedBin = join(root, 'confined-bin');
  await mkdir(confinedBin, { recursive: true });
  const failingTailscale = join(confinedBin, 'tailscale');
  await writeFile(failingTailscale, `#!/bin/sh
echo "failed to connect to local tailscaled (which appears to be running as tailscaled, but is unreachable in tmpfs /run)" >&2
exit 1
`);
  await chmod(failingTailscale, 0o755);

  const leadPubKey = helperSigner(config);
  // Stand-in host answers only at its tailnet IP and checks the REAL offered -i key (FAKE_CHECK_KEY=1).
  const hosts = await fakeHosts('lead-adds-tailnet', [
    { name: tailnetIp, owner: true, authorizedKey: leadPubKey, hwmon: false },
    { name: 'unauth', owner: true, hwmon: false }, // authorizes fixturePublicKey, NOT leadPubKey
  ]);

  const scratchHome = join(root, 'scratch-home');
  await mkdir(scratchHome, { recursive: true });

  const envPatch = {
    PATH: `${confinedBin}:${hosts.bin}:${process.env.PATH}`,
    GRAPHYARD_CONFIG_HOME: config,
    GRAPHYARD_CONFINEMENT: 'master',
    GRAPHYARD_PROBE_SAMPLE_SECONDS: '0',
    HOME: scratchHome,
    FAKE_CHECK_KEY: '1',
  };
  patchEnv(envPatch, t);

  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...envPatch, ...options?.env } });

  // Inside the confined Lead session (no ~/.ssh in HOME), localPublicKey falls back to helperSigner without failing.
  assert.equal(await localPublicKey(), leadPubKey, 'confined Lead derives its public key from helper-signing-key when ~/.ssh is masked');

  // No TTY, confined Lead session, publicKey LEFT UNSET, tailscale CLI failing:
  // host add derives helperSigner(), offers -i helper-signing-key, resolves tailnet IP from tailnet-peers.json, and prepares non-interactively.
  const result = await addHost(`${ownerLogin}@localbox`, {
    file: hostsFile(config),
    knownHosts: hostKnownHostsFile(config),
    run,
    terminal: false,
  });
  assert.equal(result.added, true, 'machine added from confined Lead session with no TTY and publicKey unset');
  assert.equal(result.target, `gy-compute@${tailnetIp}`, 'reached machine by its tailnet address from loop-maintained tailnet-peers.json');

  const recorded = await readHosts(hostsFile(config));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.target, `gy-compute@${tailnetIp}`);
  const probe = await probeHost(`gy-compute@${tailnetIp}`, run, hostKnownHostsFile(config));
  assert.equal(probe.ok, true, 'prepared host probes healthy using the offered -i helper-signing-key');
  assert.equal(probe.ok && probe.shim, hostShimDigest, 'prepared host runs the current helper');

  // Adding again with no TTY is a no-op with no second sudo.
  const sudoBefore = (await readFile(join(hosts.host(tailnetIp), 'log'), 'utf8')).split('\n').filter(line => line.startsWith('sudo ')).length;
  const again = await addHost(`${ownerLogin}@localbox`, {
    file: hostsFile(config),
    knownHosts: hostKnownHostsFile(config),
    run,
    terminal: false,
  });
  assert.equal(again.added, false);
  const sudoAfter = (await readFile(join(hosts.host(tailnetIp), 'log'), 'utf8')).split('\n').filter(line => line.startsWith('sudo ')).length;
  assert.equal(sudoAfter, sudoBefore, 'no second sudo when already prepared');

  // Failure path 1: host refuses the session's SSH key -> one true Permission denied line (never "unreachable over SSH").
  await assert.rejects(
    addHost(`${ownerLogin}@unauth`, { file: join(root, 'unauth-hosts.json'), knownHosts: join(root, 'unauth-known-hosts'), run, terminal: false }),
    (error: Error) => {
      assert.match(error.message, /refused this session's SSH key \(Permission denied\)/i);
      assert.doesNotMatch(error.message, /unreachable over SSH/i);
      return true;
    },
  );

  // Failure path 2: a never-prepared host whose sudo requires a password fails naming the sudo password reason, never 'Run this in a terminal'.
  const pwHosts = await fakeHosts('lead-adds-sudo-pw', [{ name: 'locked', owner: true, authorizedKey: leadPubKey, hwmon: false }]);
  await writeFile(join(pwHosts.host('locked'), 'standins', 'sudo'), `#!/bin/sh
echo "sudo: a password is required" >&2
exit 1
`);
  await chmod(join(pwHosts.host('locked'), 'standins', 'sudo'), 0o755);
  const pwRun: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...envPatch, PATH: `${confinedBin}:${pwHosts.bin}:${process.env.PATH}`, ...options?.env } });
  await assert.rejects(
    addHost(`${ownerLogin}@locked`, { file: join(root, 'pw-hosts.json'), knownHosts: join(root, 'pw-known-hosts'), run: pwRun, terminal: false }),
    (error: Error) => {
      assert.match(error.message, /needs a sudo password once/i);
      assert.doesNotMatch(error.message, /Run this in a terminal/i);
      return true;
    },
  );
  assert.deepEqual(await readHosts(join(root, 'pw-hosts.json')), [], 'nothing recorded when sudo password is needed');
});

test(`${proof} — stand-in hosts on pre-GY-3879 launcher and GY-3891+ helper update with no sudo, while GY-3879..GY-3890 without AcceptEnv raises one host add ask`, { timeout: 120_000 }, async t => {
  const config = await temporaryDirectory('pre-3891-config');
  patchEnv({ GRAPHYARD_CONFIG_HOME: config, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' }, t);

  const hosts = await shardHosts('pre-3891-forced', ['oldbox', 'gy3891box', 'brokenbox'], {});
  const oldTarget = 'gy-compute@oldbox';
  const gy3891Target = 'gy-compute@gy3891box';
  const brokenTarget = 'gy-compute@brokenbox';
  const file = join(hosts.root, 'hosts.json');
  const knownHosts = join(hosts.root, 'known_hosts');
  await writeFile(file, JSON.stringify([
    { target: oldTarget, login: 'vish@oldbox', addedAt: '2026-11-20T00:00:00.000Z' },
    { target: gy3891Target, login: 'vish@gy3891box', addedAt: '2026-11-20T00:00:00.000Z' },
    { target: brokenTarget, login: 'vish@brokenbox', addedAt: '2026-11-20T00:00:00.000Z' },
  ]));

  const oldDigest = '3'.repeat(64);
  const signersFile = join(hosts.root, 'mainworks-helper-signers');
  await writeFile(signersFile, `mainworks-helper namespaces="mainworks-helper" ${helperSigner(config)}\n`);

  // 1) Pre-GY-3891 forced launcher (exports MAINWORKS_SHIM only, no MAINWORKS_SIGNERS, speaks update-shim:1)
  //    behind an sshd with NO AcceptEnv MAINWORKS_SIGNERS.
  const pre3891Launcher = `#!/bin/sh
if [ -z "$MAINWORKS_SHIM" ]; then
  export MAINWORKS_SHIM="$HOME/.graphyard/shims/graphyard-host-shim-"
  [ ! -f "$MAINWORKS_SHIM" ] || exec sh "$MAINWORKS_SHIM" "$@"
fi
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${oldDigest}"
    echo "verbs ${hostShimVerbs.map(v => v === 'update-shim:2' ? 'update-shim:1' : v).join(' ')}"
    echo "user 1001 gy-compute"
    echo "compose 2.fixture"
    echo "cores 8"
    echo "load 0.25"
    echo "cpu 100 0 100 800 0 0 0 0 0 0"
    echo "runs 0"
    ;;
  update-shim\\ *)
    exec python3 -I -c "$(cat <<'PY'
import hashlib, os, sys, tempfile
asked = os.environ.get('SSH_ORIGINAL_COMMAND', '')
digest = asked.split(' ')[1]
content = sys.stdin.buffer.read(1 << 20)
if hashlib.sha256(content).hexdigest() != digest:
    sys.exit('graphyard-host-shim refuses the update')
own = os.environ['MAINWORKS_SHIM']
os.makedirs(os.path.dirname(own), exist_ok=True)
with tempfile.NamedTemporaryFile(dir=os.path.dirname(own), delete=False) as f:
    f.write(content.replace(b'/sys/class/hwmon', (own + '.hwmon').encode()))
os.replace(f.name, own)
PY
)" ;;
  *)
    echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2
    exit 1
    ;;
esac
`;

  // 2) GY-3891-or-later helper copy on gy3891box: speaks update-shim:2, falls back to own + '.signers'
  //    when MAINWORKS_SIGNERS is unset (no AcceptEnv MAINWORKS_SIGNERS required).
  const gy3891ShimsDir = join(hosts.home('gy3891box'), '.graphyard', 'shims');
  await mkdir(gy3891ShimsDir, { recursive: true });
  await writeFile(join(gy3891ShimsDir, 'graphyard-host-shim-.signers'), `mainworks-helper namespaces="mainworks-helper" ${helperSigner(config)}\n`);
  await writeFile(join(gy3891ShimsDir, 'graphyard-host-shim-'), `#!/bin/sh
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${oldDigest}"
    echo "verbs ${hostShimVerbs.filter(v => v !== 'run-e2e:1').join(' ')}"
    echo "user 1001 gy-compute"
    echo "compose 2.fixture"
    echo "cores 8"
    echo "load 0.25"
    echo "cpu 100 0 100 800 0 0 0 0 0 0"
    echo "runs 0"
    ;;
  update-shim\\ *)
    exec python3 -I -c "$(cat <<'PY'
import hashlib, os, subprocess, sys, tempfile
asked = os.environ.get('SSH_ORIGINAL_COMMAND', '')
digest = asked.split(' ')[1]
signature, signed, content = sys.stdin.buffer.read(1 << 20).partition(b'-----END SSH SIGNATURE-----\\n')
if not signed or hashlib.sha256(content).hexdigest() != digest:
    sys.exit('graphyard-host-shim refuses the update')
own = os.environ['MAINWORKS_SHIM']
signers = os.environ.get('MAINWORKS_SIGNERS') or (own + '.signers')
with tempfile.NamedTemporaryFile() as sig_file:
    sig_file.write(signature + signed)
    sig_file.flush()
    v = subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', signers, '-I', 'mainworks-helper', '-n', 'mainworks-helper', '-s', sig_file.name], input=content, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
if v.returncode != 0 or b'Good "mainworks-helper" signature' not in v.stdout:
    sys.exit('graphyard-host-shim refuses the update: bad signature')
with tempfile.NamedTemporaryFile(dir=os.path.dirname(own), delete=False) as f:
    f.write(content.replace(b'/sys/class/hwmon', (own + '.hwmon').encode()))
os.replace(f.name, own)
PY
)" ;;
  *)
    echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2
    exit 1
    ;;
esac
`);

  // 3) Broken GY-3879..GY-3890 shim copy on brokenbox: advertises update-shim:2 only and indexes os.environ['MAINWORKS_SIGNERS'].
  const brokenShimsDir = join(hosts.home('brokenbox'), '.graphyard', 'shims');
  await mkdir(brokenShimsDir, { recursive: true });
  await writeFile(join(brokenShimsDir, 'graphyard-host-shim-'), `#!/bin/sh
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${oldDigest}"
    echo "verbs ${hostShimVerbs.filter(v => v !== 'run-e2e:1').join(' ')}"
    echo "user 1001 gy-compute"
    echo "compose 2.fixture"
    echo "cores 8"
    echo "load 0.25"
    echo "cpu 100 0 100 800 0 0 0 0 0 0"
    echo "runs 0"
    ;;
  update-shim\\ *)
    exec python3 -I -c "$(cat <<'PY'
import hashlib, os, subprocess, sys, tempfile
asked = os.environ.get('SSH_ORIGINAL_COMMAND', '')
digest = asked.split(' ')[1]
signature, signed, content = sys.stdin.buffer.read(1 << 20).partition(b'-----END SSH SIGNATURE-----\\n')
if not signed or hashlib.sha256(content).hexdigest() != digest:
    sys.exit('graphyard-host-shim refuses the update')
signers = os.environ['MAINWORKS_SIGNERS']
if signers == '/etc/ssh/graphyard_helper_signers':
    signers = ${JSON.stringify(signersFile)}
with tempfile.NamedTemporaryFile() as sig_file:
    sig_file.write(signature + signed)
    sig_file.flush()
    v = subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', signers, '-I', 'mainworks-helper', '-n', 'mainworks-helper', '-s', sig_file.name], input=content, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
if v.returncode != 0 or b'Good "mainworks-helper" signature' not in v.stdout:
    sys.exit('graphyard-host-shim refuses the update: bad signature')
own = os.environ['MAINWORKS_SHIM']
with tempfile.NamedTemporaryFile(dir=os.path.dirname(own), delete=False) as f:
    f.write(content.replace(b'/sys/class/hwmon', (own + '.hwmon').encode()))
os.replace(f.name, own)
PY
)" ;;
  *)
    echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2
    exit 1
    ;;
esac
`);

  await writeFile(hosts.shim, pre3891Launcher);

  let sudoInvoked = 0;
  const run: ChildRun = (command, args, options) => {
    if (command === 'sudo' || (command === 'ssh' && args.some(arg => /\bsudo\b/.test(arg)))) sudoInvoked++;
    if (command === 'tailscale') return Promise.reject(Object.assign(new Error('tailscale unavailable in fixture'), { status: 1, stderr: '' }));
    const nextArgs = command === 'sh' && args[0] === '-c' && !args[1]?.startsWith('printf ') && args[1]?.includes('/sys/class/hwmon')
      ? ['-c', args[1].replaceAll('/sys/class/hwmon', join(hosts.root, 'hwmon')), ...args.slice(2)]
      : args;
    return defaultChildRun(command, nextArgs, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  // Part A: oldbox (pre-GY-3891 forced launcher, no AcceptEnv MAINWORKS_SIGNERS) updates to current helper with NO sudo.
  const refreshError = await refreshHostHelper(oldTarget, { run, knownHosts, login: 'vish@oldbox' });
  assert.equal(refreshError, null, `pre-GY-3891 forced launcher should update with no sudo, got: ${refreshError}`);
  assert.equal(sudoInvoked, 0, 'no sudo invoked during pre-GY-3891 helper update');

  const afterProbe = await probeHost(oldTarget, run, knownHosts, 'vish@oldbox');
  assert.equal(afterProbe.ok, true);
  assert.equal(afterProbe.ok && afterProbe.shim, hostShimDigest, 'oldbox now runs the current helper');
  assert.equal(afterProbe.ok && afterProbe.migrated, true, 'oldbox migrated without sudo');

  // host add on migrated oldbox with no TTY is a no-op with no sudo.
  const addResult = await addHost('vish@oldbox', { file, knownHosts, run, terminal: false });
  assert.equal(addResult.added, false);
  assert.equal(sudoInvoked, 0, 'host add on migrated current host uses no sudo');

  // Part B: gy3891box (GY-3891-or-later helper, no AcceptEnv MAINWORKS_SIGNERS) updates to current helper with NO sudo.
  const gy3891Error = await refreshHostHelper(gy3891Target, { run, knownHosts, login: 'vish@gy3891box' });
  assert.equal(gy3891Error, null, `GY-3891+ helper should update with no sudo, got: ${gy3891Error}`);
  assert.equal(sudoInvoked, 0, 'no sudo invoked during GY-3891+ helper update');
  const gy3891Probe = await probeHost(gy3891Target, run, knownHosts, 'vish@gy3891box');
  assert.equal(gy3891Probe.ok, true);
  assert.equal(gy3891Probe.ok && gy3891Probe.shim, hostShimDigest, 'gy3891box now runs the current helper');

  // Part C: brokenbox (GY-3879..GY-3890 helper, NO AcceptEnv MAINWORKS_SIGNERS) -> stand-in sshd drops SetEnv,
  // failing honestly with KeyError 'MAINWORKS_SIGNERS' and raising exactly one owner ask naming host add.
  const brokenError = await refreshHostHelper(brokenTarget, { run, knownHosts, login: 'vish@brokenbox' });
  assert.match(brokenError ?? '', /KeyError.*MAINWORKS_SIGNERS/, 'stand-in sshd without AcceptEnv drops SetEnv honestly');
  const readings = await readHostReadings([], { file, knownHosts, run, local: 'here', update: true });
  for (const updated of [oldTarget, gy3891Target]) {
    const reading = readings.find(r => r.host === updated)!;
    assert.equal(reading.away, false);
    assert.equal(reading.older, undefined);
    assert.deepEqual(outdatedShimAttention([reading], new Set([updated.split('@')[1]!])), []);
  }

  const ownerAdds = hostsNeedingOwnerAdd(readings);
  assert.equal(ownerAdds.length, 1);
  assert.equal(ownerAdds[0]!.machine, 'brokenbox');
  const askLines = ownerAskLines({ openHumanRequests: [], loggedOutAccounts: [], missingCommitOwner: false, hostOwnerAdds: ownerAdds });
  assert.equal(askLines.length, 1);
  assert.match(askLines[0]!, /brokenbox.*mainworks host add vish@brokenbox.*sudo password once/i);

  // Part D: once brokenbox's sshd config explicitly has AcceptEnv MAINWORKS_SIGNERS, SetEnv is forwarded and update succeeds with NO sudo.
  await mkdir(join(hosts.root, 'hosts', 'brokenbox', 'etc', 'ssh'), { recursive: true });
  await writeFile(join(hosts.root, 'hosts', 'brokenbox', 'etc', 'ssh', 'sshd_graphyard_config'), 'AcceptEnv MAINWORKS_SIGNERS\n');
  const sudoBeforePartD = sudoInvoked;
  const acceptedError = await refreshHostHelper(brokenTarget, { run, knownHosts, login: 'vish@brokenbox' });
  assert.equal(acceptedError, null, `sshd with AcceptEnv MAINWORKS_SIGNERS updates with no sudo, got: ${acceptedError}`);
  assert.equal(sudoInvoked, sudoBeforePartD, 'no sudo invoked when sshd accepts MAINWORKS_SIGNERS');
});

test(`${proof} — status lists any remaining owner ask in one line with the reason it needs a person`, () => {
  const lines = ownerAskLines({
    openHumanRequests: [
      {
        work: 'GY-99',
        request: {
          kind: 'money-or-accounts',
          needed: 'Approve a $20/mo budget for the new API key',
          ask: 'Approve a $20/mo budget for the new API key',
        },
      },
      {
        work: 'GY-100',
        request: {
          kind: 'credentials-for-people',
          needed: 'Sign in to the Apple Developer account',
          ask: 'Sign in to the Apple Developer account',
        },
      },
    ],
    loggedOutAccounts: [{ name: 'claude-1', roles: [{ role: 'worker' }] }],
    missingCommitOwner: true,
    hostOwnerAdds: [{ host: 'gy-compute@oldbox', machine: 'oldbox', command: 'mainworks host add vish@oldbox' }],
    appArmorNeeded: true,
    tailscaleSignIn: true,
  });

  assert.equal(lines.length, 7);
  for (const line of lines) {
    assert.ok(!line.includes('\n'), `each owner ask must be one line: ${JSON.stringify(line)}`);
    assert.match(line, /needs a person:/i, `each owner ask must state why it needs a person: ${line}`);
  }
  assert.match(lines[0]!, /GY-99.*Approve a \$20\/mo budget.*spending money or opening third-party accounts/i);
  assert.match(lines[1]!, /GY-100.*Sign in to the Apple Developer account.*issuing credentials to people/i);
  assert.match(lines[2]!, /claude-1.*credential/i);
  assert.match(lines[3]!, /Commit author.*owner identity/i);
  assert.match(lines[4]!, /oldbox.*mainworks host add vish@oldbox.*sudo password once/i);
  assert.match(lines[5]!, /AppArmor.*sudo password once/i);
  assert.match(lines[6]!, /Tailscale.*credential/i);

  assert.deepEqual(
    ownerAskLines({ openHumanRequests: [], loggedOutAccounts: [], missingCommitOwner: false }),
    [],
    'no owner asks when nothing needs a person',
  );
});
