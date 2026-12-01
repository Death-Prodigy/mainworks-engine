// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { moveFixture, standInSource, standInTarget, stopRecorder } from './helpers/install-move.js';
import { atomicPrivateWrite } from '../src/master/config.js';
import { moveInstall } from '../src/install/move.js';

const admin = 'move-node-git-admin-'.padEnd(40, 'a');
const token = 'move-node-git-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_checks_node_and_git', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

/** A ready stand-in target with git present or not and node at a chosen version or missing. */
const nodeGitTarget = (dir: string, options: { git: boolean; node: string | false }) => standInTarget(dir, {
  ...options.git ? {} : { git: null },
  node: options.node ? `[ "$1" = "-v" ] && { echo "${options.node}"; exit 0; }\nexit 1` : null,
});

test('integration:install-move-checks-node-and-git — checks git and node at the declared release version before stopping anything', async () => {
  const scratch = await temporaryDirectory('move-checks-node-and-git');
  const configHome = join(scratch, 'config');
  const sshBin = join(scratch, 'ssh-bin');
  const { root, directory, units, accountHost } = await moveFixture(scratch, { url, admin, token, configHome });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sshBin);
  const masterFile = join(root, '.graphyard', 'master.json'), fixtureMaster = JSON.parse(await readFile(masterFile, 'utf8'));
  const writeMaster = (cliPath: string) => atomicPrivateWrite(masterFile, { ...fixtureMaster, cliPath });
  const basePath = process.env.PATH ?? '';

  // 1. Target missing git: --plan and move refuse naming git and its fix, with no unit stopped.
  const noGitBin = join(scratch, 'target-no-git');
  await nodeGitTarget(noGitBin, { git: false, node: 'v24.0.0' });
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
  await nodeGitTarget(noNodeBin, { git: true, node: false });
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
  await nodeGitTarget(oldNodeBin, { git: true, node: 'v20.18.0' });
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
  await nodeGitTarget(missingBothBin, { git: false, node: false });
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
  await nodeGitTarget(readyBin, { git: true, node: 'v24.0.0' });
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
  await nodeGitTarget(node26Bin, { git: true, node: 'v26.1.0' });
  await withEnv({ PATH: `${sshBin}:${basePath}`, FAKE_TARGET_BIN: node26Bin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.deepEqual(plan.refusals, [], 'v26.1.0 satisfies >=26');
  });
});
