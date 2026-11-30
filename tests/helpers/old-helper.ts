// GY-4345: the host helper vish-msi-compute runs, as the machine answers with it.
//
// tests/fixtures/graphyard-host-shim-gy-3879.sh is the helper the GY-3879 release installed (main
// 3cfe6b2216be, hostShimScript byte for byte; probe digest 18ecc67db90c7d5649b04299f2885840f8e23acf0cc85998cf1ac688ea1437c3).
// It is the only released helper whose update-shim indexes os.environ['MAINWORKS_SIGNERS'] directly,
// so it is the only one that answers a signed update with the error the live status carries,
// `KeyError: 'MAINWORKS_SIGNERS'`; and its verbs line is the one vish-msi-compute printed when its
// helper was read on 2026-11-27 (tests/helpers/shard-hosts.ts liveModernVerbs): no run-shard:3,
// so status also reads it perInstallPool and e2eLocal.
//
// That error needs MAINWORKS_SHIM set and MAINWORKS_SIGNERS unset, which happens under one shape only:
// a root helper from before GY-3879, whose launcher exports MAINWORKS_SHIM alone and runs the user's
// copy, with the GY-3879 helper as that copy. The launcher below is that launcher's own lines.
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHosts } from './fake-hosts.js';
import { ownerLogin } from './fake-hosts.js';
import { hostUser } from '../../src/hosts.js';

export const vishMsiHelperDigest = '18ecc67db90c7d5649b04299f2885840f8e23acf0cc85998cf1ac688ea1437c3';
export const vishMsiHelperName = `graphyard-host-shim-${vishMsiHelperDigest}`;

/** The GY-3879 helper exactly as that release wrote it to /usr/local/bin. */
export const vishMsiHelperScript = () => readFile(fileURLToPath(new URL('../fixtures/graphyard-host-shim-gy-3879.sh', import.meta.url)), 'utf8');

/** The launcher of a root helper from before GY-3879 (GY-3780's lines): MAINWORKS_SHIM alone, then the user's copy. */
const preSignersLauncher = (name: string) => `#!/bin/sh
# graphyard-host-shim: the only command Mainworks's SSH key may run here (mainworks host prepare).
refuse() { echo "graphyard-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2; exit 1; }
[ $# -eq 0 ] || { [ $# -eq 2 ] && [ "$1" = --home ]; } || refuse
# GY-3780: run this user's own updated copy when there is one, one per installed helper and coordinator address: another install's update is not this one's.
if [ -z "$MAINWORKS_SHIM" ]; then
  export MAINWORKS_SHIM="\${2:-$HOME}/.graphyard/shims/\${0##*/}-\${SSH_CLIENT%% *}"
  [ ! -f "$MAINWORKS_SHIM" ] || exec sh "$MAINWORKS_SHIM" "$@"
fi
refuse
`;

export interface VishMsiFixture { target: string; login: string }

/**
 * Put a fake host in vish-msi-compute's shape: the GY-3879 helper as gy-compute's copy under a pre-GY-3879 launcher.
 * `sudo` is what the machine's owner login finds: `open` runs the command, `password` refuses without a terminal
 * (sudo -n on a machine that asks the owner for a password), `none` leaves the owner login unauthorized.
 */
export async function installVishMsiHelper(hosts: FakeHosts, name: string, sudo: 'open' | 'password' | 'none' = 'password'): Promise<VishMsiFixture> {
  const script = await vishMsiHelperScript();
  await hosts.prepare(name, { shim: { script, digest: vishMsiHelperDigest } });
  const root = hosts.host(name), installed = join(root, 'usr-local-bin', vishMsiHelperName);
  const copies = join(hosts.home(name), '.graphyard', 'shims');
  await mkdir(copies, { recursive: true });
  await copyFile(installed, join(copies, `${vishMsiHelperName}-`));
  await writeFile(installed, preSignersLauncher(vishMsiHelperName));
  await chmod(installed, 0o755);
  const ownerHome = hosts.home(name, ownerLogin);
  await mkdir(join(ownerHome, '.ssh'), { recursive: true });
  if (sudo !== 'none') await writeFile(join(ownerHome, '.ssh', 'authorized_keys'), `${hosts.publicKey}\n`);
  if (sudo === 'password') {
    await writeFile(join(root, 'standins', 'sudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n');
    await chmod(join(root, 'standins', 'sudo'), 0o755);
  }
  return { target: `gy-compute@${name}`, login: `${ownerLogin}@${name}` };
}

/** gy-compute's authorized_keys on the machine: which helper its key may run. */
export const authorizedKeys = (hosts: FakeHosts, name: string) =>
  readFile(join(hosts.host(name), 'home', hostUser, '.ssh', 'authorized_keys'), 'utf8');
