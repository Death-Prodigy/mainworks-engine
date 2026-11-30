import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { helperSigner, helperSigningKeyFile, hostKnownHostsFile, hostsFile, probeHost, readHostReadings, sshIdentityArgs } from '../src/hosts.js';
import { patchEnv } from './helpers/env.js';
import { fakeHosts } from './helpers/fake-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4321 AC-1:
// A host whose authorized_keys holds only the machine's default SSH key (as authorized before
// GY-4302) must still authenticate and read ready when helper-signing-key also exists, because
// sshIdentityArgs offers the helper signing key in addition to — not instead of — the machine's
// default SSH identities. Real OpenSSH drops default ~/.ssh/id_* keys whenever -i is passed
// alone, so this test verifies both real `ssh -G` identity resolution and end-to-end host
// probing + readHostReadings through the stand-in ssh with FAKE_CHECK_KEY=1.

const proof = 'unit:host-probe-keeps-machine-key-with-helper-key-present';

function generateKey(path: string, comment: string) {
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', path], { stdio: 'ignore' });
  return execFileSync('ssh-keygen', ['-y', '-f', path], { encoding: 'utf8' }).trim().split(/\s+/).slice(0, 2).join(' ');
}

test(`${proof} — host authorized only with the machine default SSH key authenticates and reads ready when helper-signing-key exists`, { timeout: 120_000 }, async t => {
  const root = await temporaryDirectory('host-probe-keeps-machine-key');
  const home = join(root, 'home');
  const config = join(root, 'config');
  await mkdir(join(home, '.ssh'), { recursive: true });
  await mkdir(config, { recursive: true });

  // Machine default SSH key (as authorized on compute hosts before GY-4302).
  const machineKeyFile = join(home, '.ssh', 'id_ed25519');
  const machinePubKey = generateKey(machineKeyFile, 'machine-default');

  // An unrelated third key (used to prove unauthorized hosts still fail with Permission denied).
  const otherKeyFile = join(root, 'other-key');
  const otherPubKey = generateKey(otherKeyFile, 'unauthorized-other');

  // Helper signing key also exists in config/machine/helper-signing-key.
  const helperPubKey = helperSigner(config);
  const signingKeyFile = helperSigningKeyFile(config);
  assert.notEqual(machinePubKey, helperPubKey, 'machine default key and helper signing key are distinct');

  patchEnv({ HOME: home, GRAPHYARD_CONFIG_HOME: config }, t);

  // 1. Verify real OpenSSH (`ssh -G`) keeps the machine default identity AND offers the helper signing key.
  const identityArgs = sshIdentityArgs(config);
  const resolved = execFileSync('ssh', ['-F', '/dev/null', ...identityArgs, '-G', 'gy-compute@vish-msi-compute'], { encoding: 'utf8' });
  const resolvedIdentities = resolved
    .split('\n')
    .filter(line => line.startsWith('identityfile '))
    .map(line => line.slice('identityfile '.length).trim());
  assert.ok(
    resolvedIdentities.includes(machineKeyFile),
    `real OpenSSH must still offer the machine default key (${machineKeyFile}) when helper-signing-key exists; got: ${JSON.stringify(resolvedIdentities)}`,
  );
  assert.ok(
    resolvedIdentities.includes(signingKeyFile),
    `real OpenSSH must also offer helper-signing-key (${signingKeyFile}); got: ${JSON.stringify(resolvedIdentities)}`,
  );
  assert.ok(
    resolvedIdentities.indexOf(machineKeyFile) < resolvedIdentities.indexOf(signingKeyFile),
    'machine default key is offered before helper-signing-key',
  );

  // 2. Probe and readHostReadings against three stand-in hosts with FAKE_CHECK_KEY=1:
  //    - pre-GY-4302 host: authorized_keys holds ONLY the machine default key
  //    - confined-Lead host: authorized_keys holds ONLY helper-signing-key
  //    - unauthorized host: authorized_keys holds an unrelated key
  const hosts = await fakeHosts('keep-machine-key', [
    { name: 'vish-msi-compute', authorizedKey: machinePubKey },
    { name: 'lead-prepared-compute', authorizedKey: helperPubKey },
    { name: 'unauthorized-compute', authorizedKey: otherPubKey },
  ]);

  // Confirm the pre-GY-4302 host's authorized_keys contains ONLY the machine default key (never helper-signing-key).
  const preAuthorized = await readFile(join(hosts.home('vish-msi-compute'), '.ssh', 'authorized_keys'), 'utf8');
  assert.ok(preAuthorized.includes(machinePubKey), 'pre-GY-4302 host authorized_keys contains machine default key');
  assert.ok(!preAuthorized.includes(helperPubKey), 'pre-GY-4302 host authorized_keys does not contain helper-signing-key');

  const envPatch = {
    PATH: `${hosts.bin}:${process.env.PATH}`,
    HOME: home,
    GRAPHYARD_CONFIG_HOME: config,
    FAKE_CHECK_KEY: '1',
  };
  patchEnv(envPatch, t);
  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...envPatch, ...options?.env } });

  const file = hostsFile(config);
  const knownHosts = hostKnownHostsFile(config);
  await writeFile(file, JSON.stringify([
    { target: 'gy-compute@vish-msi-compute', addedAt: '2026-11-20T00:00:00.000Z' },
    { target: 'gy-compute@lead-prepared-compute', addedAt: '2026-11-29T04:00:00.000Z' },
    { target: 'gy-compute@unauthorized-compute', addedAt: '2026-11-29T04:00:00.000Z' },
  ], null, 2));

  // Direct probeHost on pre-GY-4302 host succeeds.
  const preProbe = await probeHost('gy-compute@vish-msi-compute', run, knownHosts);
  assert.equal(preProbe.ok, true, `pre-GY-4302 host must authenticate and probe ok; got: ${JSON.stringify(preProbe)}`);

  // Direct probeHost on helper-key host also succeeds.
  const leadProbe = await probeHost('gy-compute@lead-prepared-compute', run, knownHosts);
  assert.equal(leadProbe.ok, true, `helper-key host must also authenticate and probe ok; got: ${JSON.stringify(leadProbe)}`);

  // Direct probeHost on unauthorized host still fails with Permission denied.
  const unauthProbe = await probeHost('gy-compute@unauthorized-compute', run, knownHosts);
  assert.equal(unauthProbe.ok, false, 'unauthorized host must fail authentication');
  assert.match(unauthProbe.reason, /refused this session's SSH key \(Permission denied\)/i);

  // readHostReadings reports both authorized hosts ready (not away) and the unauthorized host away.
  const readings = await readHostReadings([], { file, knownHosts, run, local: 'here' });
  const preReading = readings.find(r => r.host === 'gy-compute@vish-msi-compute');
  const leadReading = readings.find(r => r.host === 'gy-compute@lead-prepared-compute');
  const unauthReading = readings.find(r => r.host === 'gy-compute@unauthorized-compute');
  assert.ok(preReading, 'pre-GY-4302 host appears in readings');
  assert.equal(preReading.away, false, `pre-GY-4302 host must read ready, not away (${preReading.reason ?? 'no reason'})`);
  assert.ok(leadReading, 'helper-key host appears in readings');
  assert.equal(leadReading.away, false, `helper-key host must read ready, not away (${leadReading.reason ?? 'no reason'})`);
  assert.ok(unauthReading, 'unauthorized host appears in readings');
  assert.equal(unauthReading.away, true, 'unauthorized host reads away');
  assert.match(unauthReading.reason ?? '', /refused this session's SSH key \(Permission denied\)/i);

  // 3. Inverse path: confined Lead session (no ~/.ssh keys) still offers helper-signing-key and authenticates.
  const emptyHome = join(root, 'confined-home');
  await mkdir(emptyHome, { recursive: true });
  patchEnv({ HOME: emptyHome }, t);
  assert.deepEqual(sshIdentityArgs(config), ['-i', signingKeyFile], 'confined session with no ~/.ssh keys offers helper-signing-key');
  const confinedRun: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...envPatch, HOME: emptyHome, ...options?.env } });
  const confinedProbe = await probeHost('gy-compute@lead-prepared-compute', confinedRun, knownHosts);
  assert.equal(confinedProbe.ok, true, 'confined session still probes a helper-key host');

  // 4. Inverse path: when helper-signing-key does not exist, sshIdentityArgs returns [] and default machine key still authenticates.
  await rm(signingKeyFile);
  patchEnv({ HOME: home }, t);
  assert.deepEqual(sshIdentityArgs(config), [], 'no -i args when helper-signing-key is absent');
  const noHelperKeyProbe = await probeHost('gy-compute@vish-msi-compute', run, knownHosts);
  assert.equal(noHelperKeyProbe.ok, true, 'default machine key authenticates when helper-signing-key is absent');
});
