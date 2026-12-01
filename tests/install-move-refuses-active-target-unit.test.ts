// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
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

const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = 'move-active-unit-admin-'.padEnd(40, 'a');
const token = 'move-active-unit-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_refuses_active_target_unit', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

function which(name: string): string {
  return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
}

async function createTargetBin(
  dir: string,
  options: { activeUnits: string[]; rsync?: boolean },
) {
  await mkdir(dir, { recursive: true });
  for (const tool of ['sh', 'true', 'test', '[', 'dirname', 'cat', 'mkdir', 'ln', 'id']) {
    try {
      await symlink(which(tool), join(dir, tool));
    } catch { /* shell builtin or absent */ }
  }
  if (options.rsync !== false) {
    await writeFile(join(dir, 'rsync'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  await writeFile(join(dir, 'docker'), '#!/bin/sh\n[ "$1" = "info" ] && exit 0\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'loginctl'), '#!/bin/sh\n[ "$1" = "show-user" ] && { echo "Linger=yes"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'git'), '#!/bin/sh\necho "git version 2.43.0"\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "claude 1.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  await writeFile(join(dir, 'node'), '#!/bin/sh\n[ "$1" = "-v" ] && { echo "v24.0.0"; exit 0; }\nexit 1\n', { mode: 0o755 });
  const activeChecks = options.activeUnits
    .map(unit => `  "${unit}") echo "active"; exit 0 ;;`)
    .join('\n');
  await writeFile(join(dir, 'systemctl'), `#!/bin/sh
if [ "$1" = "--user" ] && [ "$2" = "show-environment" ]; then
  exit 0
fi
if [ "$1" = "--user" ] && [ "$2" = "is-active" ]; then
  case "$3" in
${activeChecks}
    *) echo "inactive"; exit 3 ;;
  esac
fi
exit 1
`, { mode: 0o755 });
}

async function createSourceBin(binDir: string) {
  await mkdir(binDir, { recursive: true });
  const shPath = which('sh');
  const sshScript = `#!${shPath}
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
  await writeFile(join(binDir, 'ssh'), sshScript, { mode: 0o755 });
  await writeFile(join(binDir, 'systemctl'), `#!${shPath}
if [ -n "$FAKE_STOP_LOG" ]; then echo "systemctl $*" >> "$FAKE_STOP_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(binDir, 'rsync'), `#!${shPath}
if [ -n "$FAKE_COPY_LOG" ]; then echo "rsync $*" >> "$FAKE_COPY_LOG"; fi
exit 0
`, { mode: 0o755 });
  await writeFile(join(binDir, 'tailscale'), `#!${shPath}\nexit 1\n`, { mode: 0o755 });
}

test('integration:install-move-refuses-active-target-unit — refuses before stopping anything when a moved systemd unit is already active on target', async () => {
  const scratch = await temporaryDirectory('move-refuses-active-target-unit');
  const root = join(scratch, 'checkout');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'mainworks');
  const units = join(scratch, 'units');
  const sourceBin = join(scratch, 'source-bin');
  const directory = installDirectory(installIdFor('owner/project'), configHome);

  await gitRepo({ root, files: { 'README.md': 'fixture\n' } });
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await mkdir(units, { recursive: true });
  await createSourceBin(sourceBin);

  const credentialFile = join(configHome, 'coordinator.token');
  await atomicPrivateText(credentialFile, token);
  await atomicPrivateWrite(join(root, '.graphyard', 'master.json'), masterConfigSchema.parse({
    version: 1,
    url,
    credentialFile,
    repository: 'owner/project',
    baseBranch: 'main',
    cliPath: launcher,
    hostId: 'old-host',
    masterAgentName: 'master',
    workers: [],
  }));
  const recorded = await recordInstallUnits(root, proposedInstallUnits(root, 'owner/project', units));
  const loopUnit = recorded.master;
  const deployUnit = deployUnitOf(recorded);
  for (const name of [loopUnit, deployUnit]) {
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
  const recorders = () => {
    const stopped: string[][] = [];
    const executed: string[][] = [];
    return {
      stopped,
      executed,
      stop: async (commands: string[][]) => { stopped.push(...commands); },
      run: async (program: string, args: string[]) => { executed.push([program, ...args]); },
    };
  };

  // 1. Loop unit active on target: --plan, move, move --start, and the CLI entrypoint all refuse
  //    in one line naming the active unit and its fix, stopping and copying nothing.
  const loopActiveBin = join(scratch, 'target-loop-active');
  await createTargetBin(loopActiveBin, { activeUnits: [loopUnit] });
  const stopLog = join(scratch, 'stop.log');
  const copyLog = join(scratch, 'copy.log');
  const recLoop = recorders();
  await withEnv({
    PATH: `${sourceBin}:${basePath}`,
    XDG_CONFIG_HOME: xdgConfig,
    MAINWORKS_CONFIG_HOME: configHome,
    GRAPHYARD_CONFIG_HOME: configHome,
    FAKE_TARGET_BIN: loopActiveBin,
    FAKE_STOP_LOG: stopLog,
    FAKE_COPY_LOG: copyLog,
  }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: recLoop.stop,
      run: recLoop.run,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for active loop unit, got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals[0]!.includes(loopUnit), `refusal must name ${loopUnit}: ${plan.refusals[0]}`);
    assert.ok(plan.refusals[0]!.includes(`systemctl --user stop ${loopUnit}`), `refusal must name stop fix: ${plan.refusals[0]}`);
    assert.ok(!plan.refusals[0]!.includes('\n'), 'active-unit refusal is a single line');
    assert.deepEqual(recLoop.stopped, [], '--plan stops nothing');
    assert.deepEqual(recLoop.executed, [], '--plan copies nothing');

    for (const start of [false, true]) {
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start }, {
          configHome,
          unitDirectory: units,
          stop: recLoop.stop,
          run: recLoop.run,
        }),
        (error: Error) => {
          assert.ok(error.message.includes(loopUnit), `error must name ${loopUnit}: ${error.message}`);
          assert.ok(error.message.includes(`systemctl --user stop ${loopUnit}`), `error must name stop fix: ${error.message}`);
          assert.ok(!error.message.includes('\n'), 'single active-unit refusal is one line');
          return true;
        },
      );
    }
    assert.deepEqual(recLoop.stopped, [], 'no unit stopped when target loop unit is active');
    assert.deepEqual(recLoop.executed, [], 'nothing copied when target loop unit is active');
    assert.equal(await accountHost(), 'old-host', 'no account re-pointed when target loop unit is active');

    // Exercise the real CLI entrypoint for both --plan and move.
    const { stdout: planOut } = await execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--plan'], { cwd: root });
    const cliPlan = JSON.parse(planOut);
    assert.equal(cliPlan.applied, false);
    assert.equal(cliPlan.refusals.length, 1);
    assert.ok(cliPlan.refusals[0]!.includes(loopUnit));
    assert.ok(cliPlan.refusals[0]!.includes(`systemctl --user stop ${loopUnit}`));
    assert.ok(!cliPlan.refusals[0]!.includes('\n'));

    await assert.rejects(
      execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host'], { cwd: root }),
      (error: Error & { stderr?: string }) => {
        const message = (error.stderr || error.message).trim();
        assert.ok(message.includes(loopUnit), `CLI refusal must name ${loopUnit}: ${message}`);
        assert.ok(message.includes(`systemctl --user stop ${loopUnit}`), `CLI refusal must name stop fix: ${message}`);
        assert.ok(!message.includes('\n'), 'CLI refusal is one line');
        return true;
      },
    );
    assert.equal(await readFile(stopLog, 'utf8').catch(() => ''), '', 'CLI move stopped no unit');
    assert.equal(await readFile(copyLog, 'utf8').catch(() => ''), '', 'CLI move copied nothing');
  });

  // 2. Deploy unit active on target: refuses naming the deploy unit and its fix, stopping nothing.
  const deployActiveBin = join(scratch, 'target-deploy-active');
  await createTargetBin(deployActiveBin, { activeUnits: [deployUnit] });
  const recDeploy = recorders();
  await withEnv({ PATH: `${sourceBin}:${basePath}`, FAKE_TARGET_BIN: deployActiveBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: recDeploy.stop,
      run: recDeploy.run,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 1, `expected 1 refusal for active deploy unit, got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals[0]!.includes(deployUnit));
    assert.ok(plan.refusals[0]!.includes(`systemctl --user stop ${deployUnit}`));
    assert.ok(!plan.refusals[0]!.includes('\n'));
    assert.deepEqual(recDeploy.stopped, []);
    assert.deepEqual(recDeploy.executed, []);
  });

  // 3. Both loop and deploy units active alongside missing rsync: existing target checks remain unchanged.
  const bothAndNoRsyncBin = join(scratch, 'target-both-and-no-rsync');
  await createTargetBin(bothAndNoRsyncBin, { activeUnits: [loopUnit, deployUnit], rsync: false });
  await withEnv({ PATH: `${sourceBin}:${basePath}`, FAKE_TARGET_BIN: bothAndNoRsyncBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.refusals.length, 3, `expected rsync + 2 active-unit refusals, got: ${JSON.stringify(plan.refusals)}`);
    assert.ok(plan.refusals.some(line => /rsync/i.test(line)), 'rsync refusal present');
    assert.ok(plan.refusals.some(line => line.includes(loopUnit)), 'loop unit refusal present');
    assert.ok(plan.refusals.some(line => line.includes(deployUnit)), 'deploy unit refusal present');
    for (const line of plan.refusals) assert.ok(!line.includes('\n'), `each refusal is one line: ${line}`);
  });

  // 4. Clean target with all moved units inactive: --plan has no refusals.
  const cleanBin = join(scratch, 'target-clean');
  await createTargetBin(cleanBin, { activeUnits: [] });
  await withEnv({ PATH: `${sourceBin}:${basePath}`, FAKE_TARGET_BIN: cleanBin }, async () => {
    const plan = await moveInstall(root, { to: 'target-host', plan: true }, {
      configHome,
      unitDirectory: units,
      stop: async () => { assert.fail('--plan must not stop anything'); },
    });
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.refusals, [], 'clean target with inactive units has no refusals');
  });
});
