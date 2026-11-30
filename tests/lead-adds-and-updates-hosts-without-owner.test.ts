import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { addHost, helperSigner, helperSigningKeyFile, hostKnownHostsFile, hostsFile, localPublicKey, probeHost, readHostReadings, readHosts, refreshHostHelper } from '../src/hosts.js';
import { masterCredentialMask } from '../src/master/confinement.js';
import { masterSessionConfinement } from '../src/master/launch.js';
import { ownerAskLines } from '../src/cli/master-status.js';
import { outdatedShimAttention } from '../src/merge-writer/remote-shards.js';
import { fakeHosts, ownerLogin } from './helpers/fake-hosts.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4302 AC-1 (2, 3, 4):
// - host add and machine preparation run from a confined Lead session with no TTY, and reach a
//   machine by its tailnet address when its own name is refused locally.
// - A build machine on any helper version, including one older than GY-3891 (the pre-GY-3891
//   forced launcher that omits MAINWORKS_SIGNERS), takes the current helper with no sudo; only a
//   machine never prepared whose sudo requires a password asks once.
// - Status lists any remaining owner ask in one line with the reason it needs a person.

const proof = 'integration:lead-adds-and-updates-hosts-without-owner';

test(`${proof} — confined Lead session with no TTY adds a stand-in machine via tailnet fallback when local name is refused`, { timeout: 120_000 }, async t => {
  const tailnetIp = '100.64.0.42';
  // The stand-in host answers only at its tailnet IP; its own name 'localbox' is refused locally.
  const hosts = await fakeHosts('lead-adds-tailnet', [{ name: tailnetIp, owner: true }]);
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

  // Verify masterSessionConfinement exposes hosts.json, known_hosts, and helper-signing-key while keeping machine/ masked.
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
  assert.ok(existsSync(signingKey), 'masterSessionConfinement ensures helper-signing-key exists');
  const signingKeyBind = confinement.wrapper.findIndex((w, i) => w === '--ro-bind' && confinement.wrapper[i + 1] === signingKey && confinement.wrapper[i + 2] === signingKey);
  assert.ok(signingKeyBind > 0, 'confined Lead session can read helper-signing-key to sign updates and derive its public key');

  // Stand-in tailscale CLI mapping 'localbox' -> tailnetIp.
  const binDir = join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  const tailscaleStub = join(binDir, 'tailscale');
  await writeFile(tailscaleStub, `#!/bin/sh
if [ "$1" = "status" ] && [ "$2" = "--json" ]; then
  cat <<'JSON'
{"Self":{"HostName":"leadbox","DNSName":"leadbox.tailnet.ts.net.","TailscaleIPs":["100.64.0.1"]},"Peer":{"node1":{"HostName":"localbox","DNSName":"localbox.tailnet.ts.net.","TailscaleIPs":["${tailnetIp}"]}}}
JSON
  exit 0
fi
exit 1
`);
  await chmod(tailscaleStub, 0o755);

  const scratchHome = join(root, 'scratch-home');
  await mkdir(scratchHome, { recursive: true });

  const envPatch = {
    PATH: `${binDir}:${hosts.bin}:${process.env.PATH}`,
    GRAPHYARD_CONFIG_HOME: config,
    GRAPHYARD_CONFINEMENT: 'master',
    HOME: scratchHome,
  };
  patchEnv(envPatch, t);

  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...envPatch, ...options?.env } });

  // Inside the confined Lead session (no ~/.ssh in HOME), localPublicKey falls back to helperSigner without failing.
  assert.equal(await localPublicKey(), helperSigner(config), 'confined Lead derives its public key from helper-signing-key when ~/.ssh is masked');

  // No TTY, confined Lead session: host add falls back to tailnet IP and prepares non-interactively.
  const result = await addHost(`${ownerLogin}@localbox`, {
    file: hostsFile(config),
    knownHosts: hostKnownHostsFile(config),
    run,
    terminal: false,
    publicKey: hosts.publicKey,
  });
  assert.equal(result.added, true, 'machine added from confined Lead session with no TTY');
  assert.equal(result.target, `gy-compute@${tailnetIp}`, 'reached machine by its tailnet address when local name was refused');

  const recorded = await readHosts(hostsFile(config));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.target, `gy-compute@${tailnetIp}`);
  const probe = await probeHost(`gy-compute@${tailnetIp}`, run, hostKnownHostsFile(config));
  assert.equal(probe.ok, true, 'prepared host probes healthy over its tailnet address');
  assert.equal(probe.ok && probe.shim, hostShimDigest, 'prepared host runs the current helper');

  // Adding again with no TTY is a no-op with no second sudo.
  const sudoBefore = (await readFile(join(hosts.host(tailnetIp), 'log'), 'utf8')).split('\n').filter(line => line.startsWith('sudo ')).length;
  const again = await addHost(`${ownerLogin}@localbox`, {
    file: hostsFile(config),
    knownHosts: hostKnownHostsFile(config),
    run,
    terminal: false,
    publicKey: hosts.publicKey,
  });
  assert.equal(again.added, false);
  const sudoAfter = (await readFile(join(hosts.host(tailnetIp), 'log'), 'utf8')).split('\n').filter(line => line.startsWith('sudo ')).length;
  assert.equal(sudoAfter, sudoBefore, 'no second sudo when already prepared');

  // Failure path: a never-prepared host whose sudo requires a password fails naming the sudo password reason, never 'Run this in a terminal'.
  const pwHosts = await fakeHosts('lead-adds-sudo-pw', [{ name: 'locked', owner: true }]);
  await writeFile(join(pwHosts.host('locked'), 'standins', 'sudo'), `#!/bin/sh
echo "sudo: a password is required" >&2
exit 1
`);
  await chmod(join(pwHosts.host('locked'), 'standins', 'sudo'), 0o755);
  const pwRun: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...envPatch, PATH: `${binDir}:${pwHosts.bin}:${process.env.PATH}`, ...options?.env } });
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

test(`${proof} — stand-in host running pre-GY-3891 forced launcher updates to current helper with no sudo`, { timeout: 120_000 }, async t => {
  const config = await temporaryDirectory('pre-3891-config');
  patchEnv({ GRAPHYARD_CONFIG_HOME: config }, t);

  const hosts = await shardHosts('pre-3891-forced', ['oldbox'], {});
  const target = 'gy-compute@oldbox';
  const file = join(hosts.root, 'hosts.json');
  const knownHosts = join(hosts.root, 'known_hosts');
  await writeFile(file, JSON.stringify([{ target, login: 'vish@oldbox', addedAt: '2026-11-20T00:00:00.000Z' }]));

  const shimsDir = join(hosts.home('oldbox'), '.graphyard', 'shims');
  await mkdir(shimsDir, { recursive: true });
  const own = join(shimsDir, 'graphyard-host-shim-');
  const signersFile = join(hosts.root, 'mainworks-helper-signers');
  const oldDigest = '3'.repeat(64);

  // Stand-in pre-GY-3891 forced launcher:
  // 1) Sets MAINWORKS_SHIM, does NOT export MAINWORKS_SIGNERS (pre-GY-3891 behavior).
  // 2) Runs the installed GY-3879..GY-3890 shim copy that advertises update-shim:2 and indexes os.environ['MAINWORKS_SIGNERS'].
  const pre3891Shim = `#!/bin/sh
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${oldDigest}"
    echo "verbs ${hostShimVerbs.join(' ')}"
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
# Pre-GY-3891 bug: indexes os.environ['MAINWORKS_SIGNERS'] directly without fallback!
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
    f.write(content)
os.replace(f.name, own)
PY
)" ;;
  *)
    echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2
    exit 1
    ;;
esac
`;
  await writeFile(own, pre3891Shim);
  // Pre-GY-3891 forced launcher: clears env except HOME/PATH/SSH_ORIGINAL_COMMAND and any SetEnv passed by ssh, never sets MAINWORKS_SIGNERS itself.
  await writeFile(hosts.shim, `#!/bin/sh
export MAINWORKS_SHIM="$HOME/.graphyard/shims/graphyard-host-shim-"
exec /bin/sh "$MAINWORKS_SHIM" "$@"
`);
  // Ensure the fake ssh wrapper forwards -o SetEnv=KEY=VAL to the remote command environment, matching OpenSSH SetEnv.
  const sshWrapper = join(hosts.bin, 'ssh');
  const origSsh = await readFile(sshWrapper, 'utf8');
  if (!origSsh.includes('SetEnv=')) {
    const patched = origSsh.replace(
      /(-o\)\s*shift\s*2\s*;;)/,
      `-o) case "$2" in SetEnv=*=*) kv="\${2#SetEnv=}"; export "\${kv%%=*}"="\${kv#*=}" ;; esac; shift 2 ;;`,
    );
    await writeFile(sshWrapper, patched);
  }

  let sudoInvoked = 0;
  const run: ChildRun = (command, args, options) => {
    if (command === 'sudo' || (command === 'ssh' && args.some(arg => /\bsudo\b/.test(arg)))) sudoInvoked++;
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };

  // Update via refreshHostHelper: succeeds with NO sudo.
  const refreshError = await refreshHostHelper(target, { run, knownHosts, login: 'vish@oldbox' });
  assert.equal(refreshError, null, `pre-GY-3891 forced launcher should update with no sudo, got: ${refreshError}`);
  assert.equal(sudoInvoked, 0, 'no sudo invoked during pre-GY-3891 helper update');

  // Probe now reports current hostShimDigest and update-shim:2.
  const afterProbe = await probeHost(target, run, knownHosts, 'vish@oldbox');
  assert.equal(afterProbe.ok, true);
  assert.equal(afterProbe.ok && afterProbe.shim, hostShimDigest, 'host now runs the current helper');

  // And host add on this migrated host with no TTY is a no-op with no sudo.
  const addResult = await addHost('vish@oldbox', { file, knownHosts, run, terminal: false });
  assert.equal(addResult.added, false);
  assert.equal(sudoInvoked, 0, 'host add on migrated current host uses no sudo');

  // Status attention has no owner asks for this host.
  const readings = await readHostReadings([], { file, knownHosts, run, local: 'here', update: true });
  const remoteReading = readings.find(r => r.host === target)!;
  assert.equal(remoteReading.away, false);
  assert.equal(remoteReading.older, undefined);
  assert.equal(remoteReading.updateError, undefined);
  assert.deepEqual(outdatedShimAttention(readings, new Set(['oldbox'])), []);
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
  });

  assert.equal(lines.length, 4);
  for (const line of lines) {
    assert.ok(!line.includes('\n'), `each owner ask must be one line: ${JSON.stringify(line)}`);
    assert.match(line, /needs a person:/i, `each owner ask must state why it needs a person: ${line}`);
  }
  assert.match(lines[0]!, /GY-99.*Approve a \$20\/mo budget.*spending money or opening third-party accounts/i);
  assert.match(lines[1]!, /GY-100.*Sign in to the Apple Developer account.*issuing credentials to people/i);
  assert.match(lines[2]!, /claude-1.*credential/i);
  assert.match(lines[3]!, /Commit author.*owner identity/i);

  assert.deepEqual(
    ownerAskLines({ openHumanRequests: [], loggedOutAccounts: [], missingCommitOwner: false }),
    [],
    'no owner asks when nothing needs a person',
  );
});
