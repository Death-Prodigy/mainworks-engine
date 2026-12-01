// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { fakeTailscale } from './helpers/fake-tailscale.js';
import { healthCurl, launcher, moveFixture, standInSource, standInTarget, trackingSystemctl } from './helpers/install-move.js';
import { moveInstall } from '../src/install/move.js';
import { installIdFor } from '../src/install/types.js';
import { localUnit } from '../src/install/local.js';

const execFileAsync = promisify(execFile);
const admin = 'move-clear-serve-admin-'.padEnd(40, 'a');
const token = 'move-clear-serve-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_clears_source_serve', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const readJson = async (file: string): Promise<Record<string, string>> => JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));

test('integration:install-move-clears-source-serve — successful install move --start turns off the source tailscale serve mapping and names it in the summary; rollback leaves it in place; other ports are untouched', async () => {
  const scratch = await temporaryDirectory('move-clears-source-serve');
  const configHome = join(scratch, 'config');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const sourceTailscaleDir = join(scratch, 'source-tailscale');
  const { root, directory, units } = await moveFixture(scratch, { url, admin, token, configHome });
  const movedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await writeFile(join(units, localUnit(installIdFor('owner/project'), configHome)), '[Service]\n');
  await standInSource(sourceBin, { rsync: 'exit 0', systemctl: 'exit 0' });
  await standInTarget(targetBin, {
    docker: 'echo "docker $*" >> "$FAKE_TARGET_LOG"\nexit 0', systemctl: trackingSystemctl('TARGET'), curl: healthCurl,
    tailscale: `echo "tailscale $*" >> "$FAKE_TARGET_LOG"
[ "$1" = "status" ] && { printf '{"Self":{"Online":true,"DNSName":"moved-box.tail-net.ts.net.","TailscaleIPs":["100.64.0.9"]}}\\n'; exit 0; }
exit 0`,
  }, ['rm', 'cp', 'touch', 'grep', 'sed', 'mktemp', 'mv']);
  const sourceTailscaleBin = await fakeTailscale(sourceTailscaleDir, {
    ID: 'nOLDHOST',
    DNSName: 'old-box.tail-net.ts.net.',
    TailscaleIPs: ['100.64.0.2'],
    Online: true,
  });

  const port = new URL(url).port;
  const otherPort = String(Number(port) + 17);
  const otherHttpsPort = '8447';
  await writeFile(join(sourceTailscaleDir, 'serve.json'), JSON.stringify({
    [port]: `http://127.0.0.1:${port}`,
    [otherPort]: `http://127.0.0.1:${otherPort}`,
  }));
  await writeFile(join(sourceTailscaleDir, 'served-https.json'), JSON.stringify({
    [otherHttpsPort]: `http://127.0.0.1:${otherPort}`,
  }));


  const envPath = `${sourceBin}:${sourceTailscaleBin}:${process.env.PATH ?? ''}`;

  // 1. Rolled-back --start move must leave the source tailscale serve mapping intact.
  await withEnv({
    PATH: envPath,
    FAKE_TARGET_BIN: targetBin,
    FAKE_TARGET_LOG: join(scratch, 'rb-target-log.txt'),
    FAKE_TARGET_RUNNING: join(scratch, 'rb-running.txt'),
    FAKE_TARGET_ENABLED: join(scratch, 'rb-enabled.txt'),
    FAKE_HEALTH_COUNT: join(scratch, 'rb-count.txt'),
    FAKE_HEALTH_MODE: 'never',
    FAKE_EXPECTED_COMMIT: movedCommit,
  }, async () => {
    await assert.rejects(
      moveInstall(root, { to: 'target-host', start: true }, {
        configHome,
        unitDirectory: units,
        stop: async () => {},
        start: async () => {},
        disable: async () => {},
        healthTimeoutMs: 400,
        healthIntervalMs: 100,
        unitSettleMs: 0,
      }),
      /still runs on old-host/i,
    );
  });

  const afterRollbackHttp = await readJson(join(sourceTailscaleDir, 'serve.json'));
  const afterRollbackHttps = await readJson(join(sourceTailscaleDir, 'served-https.json'));
  assert.equal(afterRollbackHttp[port], `http://127.0.0.1:${port}`, 'rolled-back move must keep source tailscale serve mapping for the install');
  assert.equal(afterRollbackHttp[otherPort], `http://127.0.0.1:${otherPort}`, 'rolled-back move must not touch other HTTP serve mappings');
  assert.equal(afterRollbackHttps[otherHttpsPort], `http://127.0.0.1:${otherPort}`, 'rolled-back move must not touch other HTTPS serve mappings');

  // 2. Successful --start move via the real CLI entrypoint turns off the install's source mapping,
  //    names it in the summary, and leaves mappings for other ports untouched.
  const { stdout } = await withEnv({
    PATH: envPath,
    GRAPHYARD_CONFIG_HOME: configHome,
    MAINWORKS_CONFIG_HOME: configHome,
    XDG_CONFIG_HOME: configHome,
    FAKE_TARGET_BIN: targetBin,
    FAKE_TARGET_LOG: join(scratch, 'ok-target-log.txt'),
    FAKE_TARGET_RUNNING: join(scratch, 'ok-running.txt'),
    FAKE_TARGET_ENABLED: join(scratch, 'ok-enabled.txt'),
    FAKE_HEALTH_COUNT: join(scratch, 'ok-count.txt'),
    FAKE_HEALTH_MODE: 'second-try',
    FAKE_EXPECTED_COMMIT: movedCommit,
  }, () => execFileAsync(process.execPath, [launcher, 'install', 'move', '--to', 'target-host', '--start'], { cwd: root }));

  const parsed = JSON.parse(stdout) as { applied: boolean; started: boolean; disabled?: string[]; next: string };
  assert.equal(parsed.applied, true);
  assert.equal(parsed.started, true);

  const afterSuccessHttp = await readJson(join(sourceTailscaleDir, 'serve.json'));
  const afterSuccessHttps = await readJson(join(sourceTailscaleDir, 'served-https.json'));
  assert.equal(afterSuccessHttp[port], undefined, `successful move must remove source tailscale serve mapping for port ${port}: ${JSON.stringify(afterSuccessHttp)}`);
  assert.equal(afterSuccessHttp[otherPort], `http://127.0.0.1:${otherPort}`, 'successful move must never touch other HTTP serve mappings');
  assert.equal(afterSuccessHttps[otherHttpsPort], `http://127.0.0.1:${otherPort}`, 'successful move must never touch other HTTPS serve mappings');

  assert.ok(
    (parsed.disabled ?? []).some(entry => /tailscale/i.test(entry) && entry.includes(port)),
    `disabled list must name the cleared source tailscale serve mapping for port ${port}: ${JSON.stringify(parsed.disabled)}`,
  );
  assert.match(parsed.next, new RegExp(`tailscale serve.*${port}`, 'i'), `move summary must name the turned-off source tailscale serve mapping: ${parsed.next}`);
  assert.match(parsed.next, new RegExp(`Open it on your tailnet at http://moved-box\\.tail-net\\.ts\\.net:${port}\\.`));
});
