import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { masterCredentialMask, sessionMountNamespaceWorks } from '../src/master/confinement.js';
import { masterSessionConfinement } from '../src/master/launch.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-4248: a Lead whose master.json names its install through a symlinked config folder (or whose
// config home lists the symlink while master.json names the target) had its own install masked as
// another install's, and its CLI dropped: it could not run its own commands.

const ownSecret = 'lead-own-token-'.padEnd(40, 'x'), otherSecret = 'install-b-token-'.padEnd(40, 'x');

/** Install A at a real path under one config root with a symlink to it under a second; install B beside A under each root. */
async function fixture(base: string) {
  const { root } = await gitRepo({ root: join(base, 'coordinator'), files: {} });
  const realRoot = join(base, 'config-real'), linkRoot = join(base, 'config-link');
  const install = join(realRoot, 'install-a');
  const cli = join(install, 'deploy', 'build', 'bin', 'graphyard.mjs'), token = join(install, 'tokens', 'master.token');
  mkdirSync(dirname(cli), { recursive: true });
  // The Lead's CLI: `lead status` reads the Lead's own token, as the real one authenticates with it.
  writeFileSync(cli, 'import { readFileSync } from "node:fs";\nreadFileSync(process.argv[4], "utf8");\nconsole.log(`STATUS-OK ${process.argv.slice(2, 4).join(" ")}`);\n');
  writeFileSync(join(install, 'deploy', 'build', 'package.json'), '{"name":"deploy","private":true,"type":"module"}\n');
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, ownSecret, { mode: 0o600 });
  mkdirSync(linkRoot, { recursive: true });
  symlinkSync(install, join(linkRoot, 'install-a'));
  const others = [realRoot, linkRoot].map(configRoot => join(configRoot, 'install-b', 'tokens', 'b.token'));
  for (const file of others) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, otherSecret, { mode: 0o600 }); }
  return { root, realRoot, linkRoot, install, cli, token, others };
}

test('integration:confinement-resolves-symlinked-install — a confined Lead runs lead status from its own install named through a symlinked config folder, either way round, while install B stays masked', { timeout: 120_000 }, async () => {
  // The fixture lives in this checkout: the sandbox replaces /tmp with its own scratch.
  const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
  mkdirSync(join(checkout, '.graphyard'), { recursive: true });
  const { root, realRoot, linkRoot, install, cli, token, others } = await fixture(await temporaryDirectory('confinement-symlinked-install', join(checkout, '.graphyard')));
  const viaLink = (path: string) => path.replace(install, join(linkRoot, 'install-a'));
  const cases = [
    { label: 'master.json through the symlink, install list the real root', home: realRoot, cliPath: viaLink(cli), credentialFile: viaLink(token), other: others[0]! },
    { label: 'install list the symlink, master.json the target', home: linkRoot, cliPath: cli, credentialFile: token, other: others[1]! },
  ];
  for (const c of cases) {
    const mask = masterCredentialMask({ cliPath: c.cliPath, credentialFile: c.credentialFile }, [], c.home);
    if (c.home === realRoot) assert.equal(mask.cli.length, 1, `${c.label}: the Lead's CLI checkout under the config home is kept`);
    assert.ok(!(mask.hostPaths ?? []).some(path => path.endsWith('install-a') || path === c.credentialFile), `${c.label}: the Lead's own install and token are not masked: ${mask.hostPaths?.join(' ')}`);
    assert.ok(mask.hostPaths?.includes(dirname(dirname(c.other))), `${c.label}: install B stays masked`);
    if (process.platform !== 'linux') continue;
    assert.ok(await sessionMountNamespaceWorks(), 'mount namespaces work on this Linux host');
    const { wrapper } = await masterSessionConfinement('claude', root, { bwrap: 'bwrap', platform: 'linux', mountNamespaceWorks: true }, [], undefined, mask);
    const ran = spawnSync(wrapper[0]!, [...wrapper.slice(1), '/bin/sh', '-c', 'node "$1" lead status "$2" || echo CLI-FAILED; if test -r "$3"; then cat "$3"; echo B-LEAKED; fi', 'sh', c.cliPath, c.credentialFile, c.other],
      { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
    const output = `${ran.stdout}\n${ran.stderr}`;
    assert.equal(ran.status, 0, `${c.label}: the confined Lead ran: ${output.slice(-800)}`);
    assert.ok(ran.stdout.includes('STATUS-OK lead status'), `${c.label}: the confined Lead ran lead status: ${output.slice(-800)}`);
    assert.ok(!output.includes('B-LEAKED') && !output.includes(otherSecret), `${c.label}: install B's credentials stay masked: ${output.slice(-800)}`);
  }
});
