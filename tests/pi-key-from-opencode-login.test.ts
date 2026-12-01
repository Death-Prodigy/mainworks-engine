import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { checkAccountLive } from '../src/fleet.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { smokeRegistryAccount } from '../src/runner/roles.js';
import { registryCommand } from '../src/cli/master-registry.js';
import { shellQuote } from '../src/shell-quote.js';
import { piE2eCheckClient, piE2eCredentials, piHome, piRegistry, piRegistryApply, writePiStub } from './helpers/pi-fixture.js';

// GY-3829: a Pi account set up against an OpenCode account reads its Z.AI key from the file
// OpenCode login actually writes, both on live account check and on role set; when the key command
// answers nothing, both report the file path it read.

let e2eUrl = '';
useTestStore('e2e-pi-key-from-opencode-login', { leaseSeconds: 7200, repository: 'owner/e2e-pi-key', credentials: piE2eCredentials }, ctx => { e2eUrl = ctx.url; });

const jqCommand = (file: string) => `!jq -r '.["zai-coding-plan"].key // empty' ${shellQuote(file)}`;

test('integration:pi-key-from-opencode-login — a Pi account reads its Z.AI key from an OpenCode login home and names the file read when empty', async () => {
  const base = await temporaryDirectory('pi-key-opencode');
  process.env[hostAccountsVariable] = join(base, 'host-accounts');
  const bin = join(base, 'bin'), opencodeHome = join(base, 'opencode-b'), opencodeXdgFallback = join(base, 'opencode-c'), opencodeEmpty = join(base, 'opencode-empty');
  for (const dir of [bin, join(opencodeHome, 'opencode'), join(opencodeXdgFallback, '.local', 'share', 'opencode'), opencodeEmpty]) mkdirSync(dir, { recursive: true });

  const keyB = 'zai-key-from-opencode-b', keyC = 'zai-key-from-opencode-c';
  const opencodeBAuth = join(opencodeHome, 'opencode', 'auth.json');
  const opencodeCAuth = join(opencodeXdgFallback, 'opencode', 'auth.json');
  const opencodeEmptyAuth = join(opencodeEmpty, 'opencode', 'auth.json');

  // Seed opencode-b as `XDG_DATA_HOME=<home> opencode auth login` writes it.
  writeFileSync(opencodeBAuth, JSON.stringify({ 'zai-coding-plan': { type: 'api', key: keyB } }), { mode: 0o600 });
  // Seed opencode-c with OpenCode's default ~/.local/share/opencode/auth.json layout and a key command pointing at opencode/auth.json.
  writeFileSync(join(opencodeXdgFallback, '.local', 'share', 'opencode', 'auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key: keyC } }), { mode: 0o600 });

  const piBHome = await piHome({ dir: join(base, 'pi-b'), authKey: jqCommand(opencodeBAuth) });
  const piFallbackHome = await piHome({ dir: join(base, 'pi-c'), authKey: jqCommand(opencodeCAuth) });
  const piEmptyHome = await piHome({ dir: join(base, 'pi-empty'), authKey: jqCommand(opencodeEmptyAuth) });

  const { command: piOkB } = await writePiStub({ binDir: bin, name: 'pi-ok-b.mjs', expectedKey: keyB });
  const { command: piExhaustedB } = await writePiStub({ binDir: bin, name: 'pi-exhausted-b.mjs', expectedKey: keyB, mode: 'exhausted' });
  const { command: piOkC } = await writePiStub({ binDir: bin, name: 'pi-ok-c.mjs', expectedKey: keyC });

  const registry = piRegistry({
    host: 'core', roleAccounts: [], reason: 'GY-3829 fixture',
    accounts: [{ name: 'pi-b', home: piBHome }, { name: 'pi-c', home: piFallbackHome }, { name: 'pi-empty', home: piEmptyHome }],
  });
  const piRuntime = registry.runtimes[0]!;
  const piB = registry.accounts.find(account => account.name === 'pi-b')!;
  const piC = registry.accounts.find(account => account.name === 'pi-c')!;
  const piEmpty = registry.accounts.find(account => account.name === 'pi-empty')!;

  const now = Date.parse('2026-11-25T06:30:00Z');
  // AC-1: live check resolves the Z.AI key from OpenCode's auth.json and returns available or exhausted, never No API key found.
  const avail = await checkAccountLive(piB, piRuntime, { now: () => now, smoke: target => smokeRegistryAccount(target, { command: piOkB, timeoutMs: 10_000 }) }, 'zai/glm-5.4');
  assert.equal(avail.state, 'available', `pi-b should be available, got ${JSON.stringify(avail)}`);
  assert.equal(avail.loggedIn, true);
  assert.doesNotMatch(avail.reason ?? '', /No API key found/i);

  const exh = await checkAccountLive(piB, piRuntime, { now: () => now + 1000, smoke: target => smokeRegistryAccount(target, { command: piExhaustedB, timeoutMs: 10_000 }) }, 'zai/glm-5.4');
  assert.equal(exh.state, 'exhausted', `pi-b should be exhausted, got ${JSON.stringify(exh)}`);
  assert.doesNotMatch(exh.reason ?? '', /No API key found/i);

  // Also resolves when OpenCode wrote under .local/share/opencode/auth.json inside the OpenCode home.
  const fallbackAvail = await checkAccountLive(piC, piRuntime, { now: () => now + 2000, smoke: target => smokeRegistryAccount(target, { command: piOkC, timeoutMs: 10_000 }) }, 'zai/glm-5.4');
  assert.equal(fallbackAvail.state, 'available', `pi-c should resolve fallback OpenCode auth file, got ${JSON.stringify(fallbackAvail)}`);

  // AC-2: when the key command answers nothing, both live check and role set name the file it read.
  const emptyCheck = await checkAccountLive(piEmpty, piRuntime, { now: () => now + 3000, smoke: target => smokeRegistryAccount(target, { command: piOkB, timeoutMs: 10_000 }) }, 'zai/glm-5.4');
  assert.equal(emptyCheck.loggedIn, false, `pi-empty should be not logged in, got ${JSON.stringify(emptyCheck)}`);
  assert.ok(emptyCheck.reason?.includes(opencodeEmptyAuth), `live check reason must name ${opencodeEmptyAuth}, got: ${emptyCheck.reason}`);
  assert.doesNotMatch(emptyCheck.reason ?? '', /No API key found/i);

  const api = { read: async () => registry, write: async (_path: string, data: unknown) => data };
  await assert.rejects(
    registryCommand({ hostId: 'core' }, ['role', 'set', 'worker', 'pi-empty', '--reason', 'build'], api),
    (error: Error) => {
      assert.ok(error.message.includes(opencodeEmptyAuth), `role set error must name ${opencodeEmptyAuth}, got: ${error.message}`);
      return true;
    },
  );
});

test('e2e:pi-key-from-opencode-login — on a running test install a Pi account check finds its key', async () => {
  const base = await temporaryDirectory('e2e-pi-key-opencode');
  process.env[hostAccountsVariable] = join(base, 'host-accounts');
  const bin = join(base, 'bin'), opencodeHome = join(base, 'opencode-b'), opencodeEmpty = join(base, 'opencode-empty');
  for (const dir of [bin, join(opencodeHome, 'opencode'), opencodeEmpty]) mkdirSync(dir, { recursive: true });

  const key = 'e2e-zai-key-from-opencode-b';
  const opencodeAuth = join(opencodeHome, 'opencode', 'auth.json');
  const emptyAuth = join(opencodeEmpty, 'opencode', 'auth.json');
  writeFileSync(opencodeAuth, JSON.stringify({ 'zai-coding-plan': { type: 'api', key } }), { mode: 0o600 });
  const piBHome = await piHome({ dir: join(base, 'pi-b'), authKey: jqCommand(opencodeAuth) });
  const piEmptyHome = await piHome({ dir: join(base, 'pi-empty'), authKey: jqCommand(emptyAuth) });
  const { command: piOk } = await writePiStub({ binDir: bin, name: 'pi-ok-e2e.mjs', expectedKey: key });

  const { cfg, apply, read, checkApi } = await piE2eCheckClient(base, e2eUrl);
  await apply(piRegistryApply({
    host: 'e2e-host', roleAccounts: ['pi-b'], reason: 'e2e pi key from opencode login fixture',
    accounts: [{ name: 'pi-b', home: piBHome }, { name: 'pi-empty', home: piEmptyHome }],
  }));

  const line = await registryCommand(cfg, ['account', 'check', 'pi-b'], checkApi, {
    smoke: target => smokeRegistryAccount(target, { command: piOk, timeoutMs: 10_000 }),
  });
  assert.equal(line, 'pi-b passed its live check', `expected passing check line, got: ${String(line)}`);

  const fleet = await read('agent-registry?host=e2e-host');
  const piView = fleet.accounts.find((entry: any) => entry.name === 'pi-b');
  assert.ok(piView, 'registry view includes pi-b');
  assert.equal(piView.quota, 'available', `pi-b should be available, got: ${JSON.stringify(piView)}`);
  assert.equal(piView.loggedIn, true, 'pi-b is logged in');

  const emptyLine = String(await registryCommand(cfg, ['account', 'check', 'pi-empty'], checkApi, {
    smoke: target => smokeRegistryAccount(target, { command: piOk, timeoutMs: 10_000 }),
  }));
  assert.ok(emptyLine.includes(emptyAuth), `empty key check line must name ${emptyAuth}, got: ${emptyLine}`);
  assert.doesNotMatch(emptyLine, /No API key found/i);
});
