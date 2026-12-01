// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { healthCurl, moveFixture, standInSource, standInTarget, trackingSystemctl } from './helpers/install-move.js';
import { moveInstall } from '../src/install/move.js';
import { installIdFor } from '../src/install/types.js';
import { localUnit } from '../src/install/local.js';

const admin = 'move-serve-admin-'.padEnd(40, 'a');
const token = 'move-serve-coordinator-'.padEnd(40, 'x');
let url = '';
useTestStore('move_serves_on_tailnet', {
  credentials: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: admin },
    { id: 'coordinator', role: 'coordinator', token },
  ],
}, ctx => { url = ctx.url; });

const readLines = async (file: string) => (await readFile(file, 'utf8').catch(() => '')).split(/\r?\n/).map(line => line.trim()).filter(Boolean);

// Stand-in tailscale on the target: logs every call; status answers this node's tailnet name.
const tailscale = `echo "tailscale $*" >> "$FAKE_TARGET_LOG"
[ "$1" = "status" ] && { printf '{"Self":{"Online":true,"DNSName":"moved-box.tail-net.ts.net.","TailscaleIPs":["100.64.0.9"]}}\\n'; exit 0; }
exit 0`;

async function moveWithStart(withTailscale: boolean) {
  const scratch = await temporaryDirectory(`move-serve-${withTailscale ? 'tailnet' : 'none'}`);
  const configHome = join(scratch, 'config');
  const sourceBin = join(scratch, 'source-bin');
  const targetBin = join(scratch, 'target-bin');
  const targetLog = join(scratch, 'target-log.txt');
  const { root, directory, units } = await moveFixture(scratch, { url, admin, token, configHome });
  const movedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await writeFile(join(units, localUnit(installIdFor('owner/project'), configHome)), '[Service]\n');
  await standInSource(sourceBin, { rsync: 'exit 0' });
  await standInTarget(targetBin, {
    docker: 'echo "docker $*" >> "$FAKE_TARGET_LOG"\nexit 0', systemctl: trackingSystemctl('TARGET'), curl: healthCurl, tailscale: withTailscale ? tailscale : null,
  }, ['rm', 'cp', 'touch', 'grep', 'sed', 'mktemp', 'mv']);
  const result = await withEnv({
    PATH: `${sourceBin}:${process.env.PATH ?? ''}`,
    FAKE_TARGET_BIN: targetBin,
    FAKE_TARGET_LOG: targetLog,
    FAKE_TARGET_RUNNING: join(scratch, 'running.txt'),
    FAKE_TARGET_ENABLED: join(scratch, 'enabled.txt'),
    FAKE_HEALTH_COUNT: join(scratch, 'count.txt'),
    FAKE_HEALTH_MODE: 'second-try',
    FAKE_EXPECTED_COMMIT: movedCommit,
  }, () => moveInstall(root, { to: 'target-host', start: true }, {
    configHome, unitDirectory: units, stop: async () => {}, start: async () => {}, disable: async () => {}, healthTimeoutMs: 2_000, healthIntervalMs: 100,
  }));
  return { result, log: await readLines(targetLog) };
}

test('integration:install-move-serves-on-tailnet — a --start move serves the moved port on the target tailnet, never a funnel, and a target without Tailscale gets one line', async () => {
  const port = new URL(url).port;
  const served = await moveWithStart(true);
  assert.equal(served.result.started, true);
  assert.ok(served.log.some(line => line.startsWith(`tailscale serve --bg --http=${port} http://127.0.0.1:${port}`)), `the target must serve the moved port on its tailnet: ${JSON.stringify(served.log)}`);
  assert.ok(!served.log.some(line => /funnel/.test(line)), `the move must never open a public funnel: ${JSON.stringify(served.log)}`);
  assert.match(served.result.next, new RegExp(`Open it on your tailnet at http://moved-box\\.tail-net\\.ts\\.net:${port}\\.`));

  const bare = await moveWithStart(false);
  assert.equal(bare.result.applied, true);
  assert.equal(bare.result.started, true);
  assert.ok(!bare.log.some(line => line.startsWith('tailscale ')), 'no stand-in tailscale on this target');
  assert.match(bare.result.next, /Tailscale is not running on target-host/);
});
