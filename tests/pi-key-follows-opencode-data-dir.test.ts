import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { checkAccountLive } from '../src/fleet.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { registryHeadlessLaunch, smokeRegistryAccount } from '../src/runner/roles.js';
import { registryCommand } from '../src/cli/master-registry.js';
import { shellQuote } from '../src/shell-quote.js';
import { piE2eCheckClient, piE2eCredentials, piHome, piRegistry, piRegistryApply, writePiStub } from './helpers/pi-fixture.js';

// GY-3832: a Pi account's key command names <home>/opencode/auth.json, and the OpenCode runtime may
// keep the login elsewhere: under the XDG_DATA_HOME its launch sets, in auth.json or in OpenCode 2.x's opencode.db.

let e2eUrl = '';
useTestStore('e2e-pi-key-follows-opencode-data-dir', { leaseSeconds: 7200, repository: 'owner/e2e-pi-key', credentials: piE2eCredentials }, ctx => { e2eUrl = ctx.url; });

/** The data directory OpenCode uses when launched on an account registered with `home`. */
function opencodeData(home: string) {
  const contract = proposedRuntimes.find(entry => entry.name === 'opencode')!.launch;
  const { environment } = registryHeadlessLaunch({ name: 'opencode-b', kind: 'opencode', home, key: null,
    fleet: { runtime: 'opencode', contract, model: 'glm', modelId: null, session: 'check', reason: 'check', role: 'worker' } });
  const directory = join(environment.XDG_DATA_HOME!, 'opencode');
  mkdirSync(directory, { recursive: true });
  return directory;
}
function seedAuthFile(directory: string, key: string) {
  writeFileSync(join(directory, 'auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key } }), { mode: 0o600 });
}
/** The login as OpenCode 2.x stores it. */
function seedDatabase(directory: string, key: string) {
  const database = new DatabaseSync(join(directory, 'opencode.db'));
  database.exec('CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL, connector_id text, method_id text, active integer, time_created integer NOT NULL, time_updated integer NOT NULL)');
  database.prepare("INSERT INTO credential VALUES ('cred_1', 'zai-coding-plan', 'API key', ?, NULL, NULL, NULL, 1, 1)").run(JSON.stringify({ type: 'key', key }));
  database.close();
}
const keyCommand = (home: string) => `!jq -r '."zai-coding-plan".key' ${shellQuote(join(home, 'opencode', 'auth.json'))}`;

test('integration:pi-key-follows-opencode-data-dir — the Pi key resolves from the data directory the OpenCode launch uses', async () => {
  const base = await temporaryDirectory('pi-key-data-dir');
  process.env[hostAccountsVariable] = join(base, 'host-accounts');
  const cases = [
    { name: 'nested-file', data: (home: string) => opencodeData(join(home, 'opencode')), seed: seedAuthFile },
    { name: 'nested-db', data: (home: string) => opencodeData(join(home, 'opencode')), seed: seedDatabase },
    { name: 'direct-db', data: (home: string) => opencodeData(home), seed: seedDatabase },
    { name: 'direct-db-beside-auth-without-zai', data: (home: string) => opencodeData(home), seed: (directory: string, key: string) => { writeFileSync(join(directory, 'auth.json'), '{}'); seedDatabase(directory, key); } },
  ];
  for (const entry of cases) {
    const home = join(base, entry.name), key = `fixture-${entry.name}`;
    entry.seed(entry.data(home), key);
    const homeDir = await piHome({ dir: join(base, `pi-${entry.name}`), authKey: keyCommand(home) });
    const registry = piRegistry({ host: 'core', accounts: [{ name: 'pi-b', home: homeDir }], roleAccounts: [], reason: 'GY-3832 fixture' });
    const { command: pi } = await writePiStub({ binDir: base, name: `stub-${entry.name}.mjs`, expectedKey: key });
    const quota = await checkAccountLive(registry.accounts[0]!, registry.runtimes[0]!, { now: () => Date.parse('2026-11-25T07:00:00Z'), smoke: target => smokeRegistryAccount(target, { command: pi, timeoutMs: 10_000 }) }, 'zai/glm-5.4');
    assert.equal(quota.state, 'available', `${entry.name}: ${JSON.stringify(quota)}`);
  }
});

test('e2e:pi-key-follows-opencode-data-dir — on a running test install a Pi account check finds its key', async () => {
  const base = await temporaryDirectory('e2e-pi-key-opencode');
  process.env[hostAccountsVariable] = join(base, 'host-accounts');
  const bin = join(base, 'bin'), opencodeHome = join(base, 'opencode-b');
  const key = 'e2e-zai-key-from-opencode-b';
  seedDatabase(opencodeData(join(opencodeHome, 'opencode')), key);
  const homeDir = await piHome({ dir: join(base, 'pi-b'), authKey: keyCommand(opencodeHome) });
  const { command: piOk } = await writePiStub({ binDir: bin, name: 'pi-ok-e2e.mjs', expectedKey: key });

  const { cfg, apply, read, checkApi } = await piE2eCheckClient(base, e2eUrl);
  await apply(piRegistryApply({ host: 'e2e-host', accounts: [{ name: 'pi-b', home: homeDir }], reason: 'e2e pi key from opencode login fixture' }));

  const line = await registryCommand(cfg, ['account', 'check', 'pi-b'], checkApi, {
    smoke: target => smokeRegistryAccount(target, { command: piOk, timeoutMs: 10_000 }),
  });
  assert.equal(line, 'pi-b passed its live check', `expected passing check line, got: ${String(line)}`);

  const fleet = await read('agent-registry?host=e2e-host');
  const piView = fleet.accounts.find((entry: any) => entry.name === 'pi-b');
  assert.ok(piView, 'registry view includes pi-b');
  assert.equal(piView.quota, 'available', `pi-b should be available, got: ${JSON.stringify(piView)}`);
  assert.equal(piView.loggedIn, true, 'pi-b is logged in');
});
