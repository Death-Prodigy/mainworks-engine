// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { atomicPrivateText, atomicPrivateWrite } from '../src/master/config.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { moveInstall } from '../src/install/move.js';
import { installDirectory } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';
import { deployUnitOf, proposedInstallUnits, recordInstallUnits } from '../src/install/units.js';

const admin = 'move-node-git-admin-'.padEnd(40, 'a');
const token = 'move-node-git-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_node_and_git', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

/**
 * Stand-in target bin directory containing basic POSIX tools plus the requested
 * target tools (rsync, docker, systemd, git, node at a chosen version).
 */
async function createTargetBin(
  dir: string,
  options: { rsync?: boolean; docker?: boolean; systemd?: boolean; git?: boolean; node?: string | false },
) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  await writeFile(join(dir, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  if (options.rsync) {
    await writeFile(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  if (options.docker) {
    await writeFile(join(dir, 'docker'), '#!/bin/sh\n[ "$1" = "info" ] && exit 0\nexit 1\n', { mode: 0o755 });
  }
  if (options.systemd) {
    await writeFile(join(dir, 'systemctl'), '#!/bin/sh\n[ "$1" = "--user" ] && [ "$2" = "show-environment" ] && exit 0\nexit 1\n', { mode: 0o755 });
    await writeFile(join(dir, 'loginctl'), '#!/bin/sh\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n', { mode: 0o755 });
  }
  if (options.git) {
    await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  }
  if (options.node) {
    await writeFile(join(dir, 'node'), `#!/bin/sh\n[ "$1" = "-v" ] && { echo "${options.node}"; exit 0; }\nexit 1\n`, { mode: 0o755 });
  }
}

async function createStandInSsh(binDir: string) {
  await mkdir(binDir, { recursive: true });
  const shPath = which('sh');
  const script = `#!${shPath}
while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"
shift
cmd="$*"
PATH="$FAKE_TARGET_BIN" exec ${shPath} -c "$cmd"
`;
  await writeFile(join(binDir, 'ssh'), script, { mode: 0o755 });
}

test('integration:install-move-checks-node-and-git — checks git and node at the declared release version before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-node-and-git');
  const root = join(scratch, 'checkout');
  const configHome = join(scratch, 'config');
  const units = join(scratch, 'units');
  const sshBin = join(scratch, 'ssh-bin');
  const directory = installDirectory(installIdFor('owner/project'), configHome);

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createStandInSsh(sshBin);

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  const cliPath = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
  const writeMaster = async (overrideCliPath = cliPath) => {
    await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
      version: 1,
      url,
      credentialFile,
      repository: 'owner/project',
      baseBranch: 'main',
      cliPath: overrideCliPath,
      hostId: 'old-host',
      masterAgentName: 'master',
      workers: [],
    }));
  };
  await writeMaster();

  const recorded = await recordInstallUnits(root, proposedInstallUnits(root, 'owner/project', units));
  for (const name of [recorded.master, deployUnitOf(recorded)]) {
    await writeFile(join(units, name), '[Service]\n');
  }
  await apiOk(url, admin, 'agent-registry/apply', {
    body: {
      runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
      models: [{ name: 'default', id: null }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
      reason: 'fixture',
    },
  });
  const accountHost = async () => (await apiOk(url, token, 'agent-registry/document')).accounts[0].credential.host as string;
  const basePath = process.env.PATH ?? '';

  const stopRecorder = () => {
    const calls: string[][] = [];
    return { calls, stop: async (commands: string[][]) => { calls.push(...commands); } };
  };

  // 1. Target missing git: --plan and move refuse naming git and its fix, with no unit stopped.
  const noGitBin = join(scratch, 'target-no-git');
  await createTargetBin(noGitBin, { rsync: true, docker: true, systemd: true, git: false, node: 'v24.0.0' });
  const stoppedNoGit = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noGitBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedNoGit.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing git, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /git/i);
    assert.match(plan.refusals[0]!, /install/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'git refusal is a single line');
    assert.deepEqual(stoppedNoGit.calls, [], '--plan stops nothing');

    await assert.rejects(
      moveInstall(root, { to: 'target-host' }, {
        configHome,
        unitDirectory: units,
        stop: stoppedNoGit.stop,
      }),
      (error: Error) => {
        assert.match(error.message, /git/i);
        assert.match(error.message, /install/i);
        assert.ok(!error.message.includes('\n'), 'single missing piece refuses in one line');
        return true;
      },
    );
    assert.deepEqual(stoppedNoGit.calls, [], 'no unit was stopped when target lacks git');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
  });

  // 2. Target missing node: --plan and move refuse naming node, declared version, and fix, with no unit stopped.
  const noNodeBin = join(scratch, 'target-no-node');
  await createTargetBin(noNodeBin, { rsync: true, docker: true, systemd: true, git: true, node: false });
  const stoppedNoNode = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: noNodeBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedNoNode.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for missing node, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /node/i);
    assert.match(plan.refusals[0]!, /24/);
    assert.match(plan.refusals[0]!, /install/i);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'missing node refusal is a single line');

    await assert.rejects(
      moveInstall(root, { to: 'target-host' }, {
        configHome,
        unitDirectory: units,
        stop: stoppedNoNode.stop,
      }),
      (error: Error) => {
        assert.match(error.message, /node/i);
        assert.match(error.message, /24/);
        assert.ok(!error.message.includes('\n'), 'single missing piece refuses in one line');
        return true;
      },
    );
    assert.deepEqual(stoppedNoNode.calls, [], 'no unit was stopped when target lacks node');
    assert.equal(await accountHost(), 'old-host', 'no account was re-pointed');
  });

  // 3. Target with too-old node (v20.18.0 < >=24): --plan and move refuse naming found and required versions, with no unit stopped.
  const oldNodeBin = join(scratch, 'target-old-node');
  await createTargetBin(oldNodeBin, { rsync: true, docker: true, systemd: true, git: true, node: 'v20.18.0' });
  const stoppedOldNode = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: oldNodeBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedOldNode.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for too-old node, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /node/i);
    assert.match(plan.refusals[0]!, /20\.18\.0/);
    assert.match(plan.refusals[0]!, /24/);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'too-old node refusal is a single line');

    await assert.rejects(
      moveInstall(root, { to: 'target-host' }, {
        configHome,
        unitDirectory: units,
        stop: stoppedOldNode.stop,
      }),
      (error: Error) => {
        assert.match(error.message, /node/i);
        assert.match(error.message, /20\.18\.0/);
        assert.match(error.message, /24/);
        assert.ok(!error.message.includes('\n'), 'single too-old piece refuses in one line');
        return true;
      },
    );
    assert.deepEqual(stoppedOldNode.calls, [], 'no unit was stopped when target node is too old');
  });

  // 4. Target missing both git and node: one line each, nothing stopped.
  const missingBothBin = join(scratch, 'target-missing-both');
  await createTargetBin(missingBothBin, { rsync: true, docker: true, systemd: true, git: false, node: false });
  const stoppedBoth = stopRecorder();
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: missingBothBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: stoppedBoth.stop,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 2, `expected 2 refusals (git and node), got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /git/i.test(line)), `expected git refusal in ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /node/i.test(line)), `expected node refusal in ${JSON.stringify(plan.refusals)}`);
    for (const line of plan.refusals) assert.ok(!line.includes('\n'), `each refusal is one line: ${line}`);
    assert.deepEqual(stoppedBoth.calls, []);
  });

  // 5. Ready target with git and node v24.0.0: --plan has no refusals.
  const readyBin = join(scratch, 'target-ready');
  await createTargetBin(readyBin, { rsync: true, docker: true, systemd: true, git: true, node: 'v24.0.0' });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'ready target with git and node v24 has no refusals');
  });

  // 6. Declared release version comes from the release's package.json engines.node (e.g. >=26 rejects v24.0.0 and accepts v26.1.0).
  const customRelease = join(scratch, 'custom-release');
  await mkdir(join(customRelease, 'bin'), { recursive: true });
  await writeFile(join(customRelease, 'package.json'), JSON.stringify({ name: 'mainworks', engines: { node: '>=26' } }));
  await writeFile(join(customRelease, 'bin', 'graphyard.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeMaster(join(customRelease, 'bin', 'graphyard.mjs'));
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: readyBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.refusals.length, 1, `expected refusal for v24.0.0 against >=26, got: ${JSON.stringify(plan.refusals)}`);
    assert.match(plan.refusals[0]!, /26/);
    assert.match(plan.refusals[0]!, /24\.0\.0/);
  });
  const node26Bin = join(scratch, 'target-node-26');
  await createTargetBin(node26Bin, { rsync: true, docker: true, systemd: true, git: true, node: 'v26.1.0' });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: node26Bin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.deepEqual(plan.refusals, [], 'v26.1.0 satisfies >=26');
  });
});
