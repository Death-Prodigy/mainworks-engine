// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { moveFixture, standInSource } from './helpers/install-move.js';
import { proposedRuntimes, type AgentRegistry } from '../src/model/registry.js';
import { moveInstall } from '../src/install/move.js';
import type { CommandResult, Transport } from '../src/install/transport.js';
import { installIdFor } from '../src/install/types.js';
import { deployUnitOf } from '../src/install/units.js';
import { localUnit } from '../src/install/local.js';

const admin = 'move-disable-admin-'.padEnd(40, 'a');
const token = 'move-disable-coordinator-'.padEnd(40, 'x');

const ok = (stdout = ''): CommandResult => ({ stdout, stderr: '', code: 0 });
const fail = (code = 1, stderr = '', stdout = ''): CommandResult => ({ stdout, stderr, code });

function applySystemctl(args: string[], running: Set<string>, enabled: Set<string>): CommandResult {
  const rest = args[0] === '--user' ? args.slice(1) : [...args];
  const cmd = rest.shift();
  if (cmd === 'show-environment' || cmd === 'daemon-reload') return ok();
  if (cmd === 'is-active') {
    const unit = rest[0] ?? '';
    return running.has(unit) ? ok('active\n') : fail(3, '', 'inactive\n');
  }
  if (cmd === 'start') { for (const u of rest) running.add(u); return ok(); }
  if (cmd === 'stop') { for (const u of rest) running.delete(u); return ok(); }
  if (cmd === 'enable' || cmd === 'disable') {
    let now = false;
    for (const u of rest) {
      if (u === '--now') { now = true; continue; }
      if (cmd === 'enable') { enabled.add(u); if (now) running.add(u); }
      else { enabled.delete(u); if (now) running.delete(u); }
    }
    return ok();
  }
  return fail(1, `unexpected systemctl ${args.join(' ')}`);
}

function makeMoveEnv(movedCommit: string, healthMode: 'never' | 'healthy', initialSourceUnits: string[]) {
  const sourceRunning = new Set(initialSourceUnits);
  const sourceEnabled = new Set(initialSourceUnits);
  const targetRunning = new Set<string>();
  const targetEnabled = new Set<string>();

  const run = async (program: string, args: string[]) => {
    if (program === 'systemctl') {
      const res = applySystemctl(args, sourceRunning, sourceEnabled);
      if (res.code !== 0) throw new Error(res.stderr);
      return;
    }
    if (program === 'rsync' || program === 'docker' || program === 'ssh') return;
    throw new Error(`unexpected local command: ${program} ${args.join(' ')}`);
  };

  const transport: Transport = {
    description: 'target-host over stand-in transport',
    putFile: async () => {},
    async exec(program, args) {
      if (program === 'true' || program === 'bwrap' || program === 'rm') return ok();
      if (program === 'test') return args[0] === '-f' ? ok() : fail(1);
      if (program === 'cat' || program === 'tailscale') return fail(1);
      if (program === 'node') return args[0] === '-v' ? ok('v24.0.0\n') : fail(1);
      if (program === 'claude') return ok('claude 1.0.0\n');
      if (program === 'docker') return args[0] === 'volume' && args[1] === 'inspect' ? fail(1) : ok();
      if (program === 'systemctl') return applySystemctl(args, targetRunning, targetEnabled);
      if (program === 'sh' && args[0] === '-c') {
        const script = args[1] ?? '';
        if (script.includes('loginctl show-user')) return ok('Linger=yes\n');
        if (script.includes('df -Pk')) return ok('Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000 1000000 99000000 1% /\n');
        if (script.includes('/healthz')) {
          return healthMode === 'healthy'
            ? ok(`${JSON.stringify({ ok: true, healthy: true, commit: movedCommit })}\n200\n`)
            : fail(7, 'curl: (7) Failed to connect to 127.0.0.1: Connection refused\n');
        }
        return ok();
      }
      return fail(1, `unexpected target command: ${program} ${args.join(' ')}`);
    },
  };

  return { sourceRunning, sourceEnabled, targetRunning, targetEnabled, run, transport };
}

test('integration:install-move-disables-source — successful --start disables source loop, deploy and control-plane units and names them; rolled-back move keeps them enabled and running', async t => {
  let registry: Pick<AgentRegistry, 'runtimes' | 'models' | 'accounts' | 'roles'> = { runtimes: [], models: [], accounts: [], roles: [] };
  const readBody = (req: import('node:http').IncomingMessage) => new Promise<any>((resolve, reject) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
  const { url } = await listen(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const reply = (body: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && path === '/healthz') return reply({ ok: true, healthy: true });
    if (req.method === 'GET' && path === '/api/work-snapshot') return reply({ work: [] });
    if (req.method === 'GET' && path === '/api/agent-registry/document') return reply(registry);
    if (req.method === 'POST' && path === '/api/agent-registry/apply') {
      const body = await readBody(req);
      registry = { runtimes: body.runtimes ?? [], models: body.models ?? [], accounts: body.accounts ?? [], roles: body.roles ?? [] };
      return reply({ ok: true, registry });
    }
    if (req.method === 'POST' && path === '/api/agent-registry/accounts') {
      const { account } = await readBody(req);
      registry = { ...registry, accounts: [...registry.accounts.filter(a => a.name !== account.name), account] };
      return reply({ ok: true, account });
    }
    return reply({ error: `unexpected ${req.method} ${path}` }, 404);
  }, t);

  const scratch = await temporaryDirectory('move-disables-source');
  const xdgConfig = join(scratch, 'xdg');
  const configHome = join(xdgConfig, 'graphyard');
  const sourceBin = join(scratch, 'source-bin');
  const installId = installIdFor('owner/project');
  const { root, directory, units, recorded } = await moveFixture(scratch, { url, admin, token, configHome, units: join(xdgConfig, 'systemd', 'user') });
  const movedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  await mkdir(join(directory, 'postgres'), { recursive: true });
  await standInSource(sourceBin, { docker: 'exit 1', tailscale: 'exit 1' });
  const deploySvc = deployUnitOf(recorded);
  const localSvc = localUnit(installId, configHome);
  const localAllUnits = [recorded.master, deploySvc, localSvc];
  await writeFile(join(units, localSvc), '[Service]\n');

  const resetAccount = async () => {
    await apiOk(url, admin, 'agent-registry/apply', {
      body: {
        runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
        models: [{ name: 'default', id: null }],
        accounts: [{ name: 'claude-a', runtime: 'claude', model: 'default', credential: { host: 'old-host', home: null } }],
        roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 1 }],
        reason: 'fixture',
      },
    });
  };

  const basePath = process.env.PATH ?? '';

  await withEnv({ PATH: `${sourceBin}:${basePath}` }, async () => {
    // 1. Local-provider install: rolled-back --start move keeps all source units enabled and running.
    {
      const env = makeMoveEnv(movedCommit, 'never', localAllUnits);
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          run: env.run,
          transport: env.transport,
          healthTimeoutMs: 1,
          healthIntervalMs: 1,
          unitSettleMs: 0,
        }),
        /still runs on old-host/i,
      );

      assert.deepEqual([...env.sourceRunning].sort(), [...localAllUnits].sort(), 'rolled-back move restarts all source units');
      assert.deepEqual([...env.sourceEnabled].sort(), [...localAllUnits].sort(), 'rolled-back move leaves all source units enabled');
      assert.deepEqual([...env.targetRunning], [], 'rolled-back move leaves no target units running');
      assert.deepEqual([...env.targetEnabled], [], 'rolled-back move leaves no target units enabled');
    }

    // 2. Local-provider install: successful --start move disables and stops all source units and names them in output.
    {
      const env = makeMoveEnv(movedCommit, 'healthy', localAllUnits);
      const parsed = await moveInstall(root, { to: 'target-host', start: true }, {
        configHome,
        unitDirectory: units,
        run: env.run,
        transport: env.transport,
        healthTimeoutMs: 2_000,
        healthIntervalMs: 100,
        unitSettleMs: 0,
      });

      assert.equal(parsed.applied, true);
      assert.equal(parsed.started, true);
      assert.deepEqual([...((parsed as { disabled?: string[] }).disabled ?? [])].sort(), [...localAllUnits].sort(), 'move output names all disabled source units');
      assert.deepEqual([...env.sourceRunning], [], 'successful --start stops all source units');
      assert.deepEqual([...env.sourceEnabled], [], 'successful --start disables all source units');
      assert.deepEqual([...env.targetRunning].sort(), [...localAllUnits].sort(), 'all target units are running');
      assert.deepEqual([...env.targetEnabled].sort(), [...localAllUnits].sort(), 'all target units are enabled');
    }

    // 3. Compose-provider install: switch from local postgres to compose/compose.yaml.
    await resetAccount();
    await rm(join(directory, 'postgres'), { recursive: true, force: true });
    const composeDir = join(directory, 'compose');
    const composeFile = join(composeDir, 'compose.yaml');
    await mkdir(composeDir, { recursive: true });
    const initialCompose = `name: graphyard-${installId}
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
  server:
    image: mainworks-local:${installId}
    restart: unless-stopped
`;
    await writeFile(composeFile, initialCompose, 'utf8');
    const composeSystemdUnits = [recorded.master, deploySvc];

    // 3a. Compose-provider install: rolled-back --start move leaves source loop/deploy units enabled and compose restart: unless-stopped.
    {
      const env = makeMoveEnv(movedCommit, 'never', composeSystemdUnits);
      await assert.rejects(
        moveInstall(root, { to: 'target-host', start: true }, {
          configHome,
          unitDirectory: units,
          run: env.run,
          transport: env.transport,
          healthTimeoutMs: 1,
          healthIntervalMs: 1,
          unitSettleMs: 0,
        }),
        /still runs on old-host/i,
      );

      assert.deepEqual([...env.sourceRunning].sort(), [...composeSystemdUnits].sort(), 'rolled-back compose move restarts loop and deploy units');
      assert.deepEqual([...env.sourceEnabled].sort(), [...composeSystemdUnits].sort(), 'rolled-back compose move leaves loop and deploy units enabled');
      const composeAfterRollback = await readFile(composeFile, 'utf8');
      assert.equal(composeAfterRollback, initialCompose, 'rolled-back compose move leaves source compose.yaml restart policy untouched');
    }

    // 3b. Compose-provider install: successful --start move disables loop/deploy units, rewrites source compose.yaml to restart: no, and names all disabled units.
    {
      const env = makeMoveEnv(movedCommit, 'healthy', composeSystemdUnits);
      const result = await moveInstall(root, { to: 'target-host', start: true }, {
        configHome,
        unitDirectory: units,
        run: env.run,
        transport: env.transport,
        healthTimeoutMs: 2_000,
        healthIntervalMs: 100,
        unitSettleMs: 0,
      });

      assert.equal(result.applied, true);
      assert.equal(result.started, true);
      assert.deepEqual([...env.sourceRunning], [], 'successful compose --start stops loop and deploy units');
      assert.deepEqual([...env.sourceEnabled], [], 'successful compose --start disables loop and deploy units');
      const composeAfterSuccess = await readFile(composeFile, 'utf8');
      assert.doesNotMatch(composeAfterSuccess, /restart:\s*unless-stopped/, 'source compose.yaml must not retain restart: unless-stopped');
      assert.equal((composeAfterSuccess.match(/restart:\s*["']?no["']?/g) ?? []).length, 2, `both compose services must have restart: no:\n${composeAfterSuccess}`);
      const disabled = (result as { disabled?: string[] }).disabled ?? [];
      assert.ok(disabled.includes(recorded.master), `disabled output must name loop unit: ${JSON.stringify(disabled)}`);
      assert.ok(disabled.includes(deploySvc), `disabled output must name deploy unit: ${JSON.stringify(disabled)}`);
      assert.ok(disabled.some(entry => entry.includes(`graphyard-${installId}`)), `disabled output must name compose control plane: ${JSON.stringify(disabled)}`);
    }
  });
});
