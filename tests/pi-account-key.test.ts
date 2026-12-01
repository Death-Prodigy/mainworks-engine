import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, realpath, stat } from 'node:fs/promises';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsSmoke, selectFleetSession, type FleetProbe } from '../src/fleet.js';
import { inspectProfileAccounts } from '../src/master/environments.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { RegistryError, chooseSession, endRegistrySession, fleetView, recordRunOutcome, smokeRetestMs, unjudgedHoldMs, type FleetSession } from '../src/model/registry.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { looksLikeSecret } from '../src/model/registry-keys.js';
import { accountKeyEnvironment } from '../src/runner/roles.js';
import { registryCommand } from '../src/cli/master-registry.js';
import { clearRuns } from '../src/runner/registry.js';
import type { FilesystemProbe } from '../src/install/worktree-root.js';
import { gitRepo } from './helpers/git-repo.js';
import { piHome as createPiHome, piMemoryRegistry, piRegistry, piRegistryApply, writePiStub } from './helpers/pi-fixture.js';
// Time-bomb allowance (GY-1694): the 2026-09-25/26 instants are past and are the explicit `at` handed, with offsets, to recordRunOutcome, chooseSession and needsSmoke; Date.now() stamps and judges only real-clock records.

/**
 * GY-446: a registry Pi account launched the bare `pi` with only its login home, so an account whose
 * provider key lives outside Pi's auth.json had no key, every headless approver on it died unjudged,
 * and the loop relaunched on the same account. An account now names its key by reference — a file in
 * its login home and the variable the runtime reads — which a headless run reads at launch into its
 * own environment only; an account is smoke-tested before its first session and after any change to
 * it; and two consecutive runs of a role that end without a result hold it from that role for an hour.
 */

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const coordinatorToken = 'coordinator-token-'.padEnd(40, 'x');
const coordinatorStatus = (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch;
const durable: FilesystemProbe = async path => ({ probed: path, volatile: null, freeBytes: 200e9 });
const scratch = await realpath(await temporaryDirectory('pi-key'));
// A key in the test's own environment would reach every run it starts, so the keyless case is keyless.
const restoreKey = patchEnv({ ZAI_API_KEY: undefined });
after(() => { clearRuns(); restoreKey(); });

async function installation() {
  const root = join(scratch, `repository-${crypto.randomUUID().slice(0, 8)}`), credentials = join(root, '..', `credentials-${crypto.randomUUID().slice(0, 8)}`);
  await mkdir(credentials, { mode: 0o700 });
  const { git } = await gitRepo({ root, files: { 'README.md': 'pi account key\n' }, message: 'initial' });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await setupMaster(root, { url: 'https://graphyard.example', token: coordinatorToken, cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'workspace', run: { worktreeRoot: join(root, '..', 'worktrees') } }, coordinatorStatus, { probe: durable });
  return { root, credentials, config: await loadMasterConfig(root) };
}

const fakePi = () => writePiStub({ binDir: join(scratch, `bin-${crypto.randomUUID().slice(0, 8)}`), expectedKey: 'any', requireAuthFile: false, model: 'glm-5.3-flash', record: true, emitSession: true, patchPath: true });
const piHome = (name: string, key: string | null, options: { silent?: boolean } = {}) =>
  createPiHome({ dir: join(scratch, `${name}-${crypto.randomUUID().slice(0, 8)}`), authKey: null, keyFile: key, silent: options.silent });
const zaiKey = { file: 'zai.key', variable: 'ZAI_API_KEY' };
const secret = () => `zai-fixture-${crypto.randomUUID()}`;

function piFleet(registry: ReturnType<typeof piMemoryRegistry>, host: string, accounts: { name: string; home: string; key?: typeof zaiKey }[], concurrency = 4) {
  registry.mutate('apply', piRegistryApply({
    host, model: { name: 'glm-flash', id: 'zai/glm-5.3-flash' }, accounts, role: 'producer', concurrency, reason: 'Producers on Pi',
  }));
}

test('unit:pi-account-key-by-reference — a Pi account names its key file and variable; the key is read into a run\'s environment only, and no registry document or ledger event holds the key', async () => {
  const { config } = await installation(), registry = piMemoryRegistry(config.hostId), key = secret();
  const home = await piHome('pi-a', key);
  piFleet(registry, config.hostId, [{ name: 'pi-a', home, key: zaiKey }]);
  assert.deepEqual(registry.current().accounts[0].credential.key, zaiKey, 'the registry stores the reference');
  assert.ok(!JSON.stringify(registry.current()).includes(key), 'the registry document');
  assert.ok(!JSON.stringify(registry.ledger).includes(key), 'the ledger');
  // The key is read only from a private file.
  await chmod(join(home, 'zai.key'), 0o644);
  assert.throws(() => accountKeyEnvironment({ name: 'pi-a', home, key: zaiKey }), /mode 0600/);
  await chmod(join(home, 'zai.key'), 0o600);
  assert.deepEqual(accountKeyEnvironment({ name: 'pi-a', home, key: zaiKey }), { ZAI_API_KEY: key });
  assert.deepEqual(accountKeyEnvironment({ name: 'pi-a', home, key: null }), {}, 'an account that names no key adds nothing');
  assert.throws(() => accountKeyEnvironment({ name: 'pi-a', home: join(home, 'missing'), key: zaiKey }), error => error instanceof Error && !error.message.includes(key) && /key file cannot be read/.test(error.message));
});

test('unit:pi-account-key-by-reference — a registry write that carries a key-like value is refused, in any field; only the reference is stored', () => {
  let registry = piRegistry({ host: 'h', model: { name: 'glm-flash', id: 'zai/glm-5.3-flash' }, reason: 'fixture' }, new Date().toISOString());
  const account = (credential: object, extra: object = {}) => ({ account: { name: 'pi-a', runtime: 'pi', model: 'glm-flash', credential: { host: 'h', home: '/home/pi-a', ...credential }, ...extra }, reason: 'Pi account' });
  const refuses = (input: object, pattern: RegExp | ((error: unknown) => boolean)) => assert.throws(() => applyRegistryMutation(registry, 'account.set', input, { actor: 'operator', at: new Date().toISOString() }), pattern, JSON.stringify(input));
  // The key itself, wherever it is pasted: as the key file, as a note, as the reason.
  refuses(account({ key: { file: 'sk-ant-api03-abcdefghijklmnop', variable: 'ZAI_API_KEY' } }), /never the key/);
  refuses(account({ key: zaiKey }, { note: 'sk-zai-0123456789abcdef' }), error => error instanceof RegistryError && /input\.account\.note looks like a credential/.test(error.message));
  refuses({ ...account({ key: zaiKey }), reason: 'Bearer abcdefghijklmnop' }, /input\.reason looks like a credential/);
  // A key with no prefix (GY-463): a raw z.ai key, or another provider's random token, anywhere in the text.
  refuses(account({ key: zaiKey }, { note: 'the key is 0123456789abcdef0123456789abcdef.AbCdEfGh12345678 for now' }), /input\.account\.note looks like a credential/);
  refuses({ ...account({ key: zaiKey }), reason: 'rotated to Zq8vK2mN4pR7tX1wB5yC9dF3gH6jL0sA' }, /input\.reason looks like a credential/);
  refuses({ ...account({ key: zaiKey }), reason: 'see https://example.invalid/?token=Zq8vK2mN4pR7tX1wB5yC9dF3gH6jL0sA&x=1' }, /input\.reason looks like a credential/);
  refuses({ ...account({ key: zaiKey }), reason: 'https://example.invalid/keys/Zq8vK2mN4pR7tX1wB5yC9dF3gH6jL0sA#v2' }, /input\.reason looks like a credential/);
  // A random key split by key-alphabet punctuation still mixes letters and digits in long parts.
  refuses({ ...account({ key: zaiKey }), reason: 'rotated to Zq8vK2mN4pR7-tX1wB5yC9dF3gH6jL0sA_k9' }, /input\.reason looks like a credential/);
  for (const plain of ['1d8fe666b4dade5e263cddb19c70e7e95b772a68', '7f9551b6-3f4f-48d2-a30d-74aa1e423752', 'claude-haiku-4-5-20251001', '/home/vish/.graphyard/agents/pi-a', 'coordinator-token-'.padEnd(40, 'x'), 'ClaudeQuaternaryReviewerAccountNumber2', 'ZAI_API_KEY', 'https://github.com/cryptob1/graphyard/pull/385#discussion_r4113452046',
    // Provider model ids are words, numbers and short version parts, never keys (GY-463).
    'anthropic.claude-3-5-sonnet-20241022-v2:0', 'us.anthropic.claude-3-7-sonnet-20250219-v1:0', 'meta-llama/Llama-3.3-70B-Instruct-Turbo-Free', 'Qwen/Qwen2.5-Coder-32B-Instruct-AWQ', 'mistralai/Mixtral-8x22B-Instruct-v0.1'])
    assert.equal(looksLikeSecret(plain), false, plain);
  // A model id is stored as written: the registry refuses no legitimate provider id.
  registry = applyRegistryMutation(registry, 'model.set', { model: { name: 'sonnet-bedrock', id: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }, reason: 'Bedrock model' }, { actor: 'operator', at: new Date().toISOString() }).registry;
  // A reference outside the login home, or on a variable the launcher owns, is not a reference.
  refuses(account({ key: { file: '/etc/zai.key', variable: 'ZAI_API_KEY' } }), /inside the account home/);
  refuses(account({ key: { file: '../zai.key', variable: 'ZAI_API_KEY' } }), /inside the account home/);
  refuses(account({ key: { file: 'zai.key', variable: 'GRAPHYARD_TOKEN' } }), /owned by the launcher/);
  registry = applyRegistryMutation(registry, 'account.set', account({ key: zaiKey }), { actor: 'operator', at: new Date().toISOString() }).registry;
  assert.deepEqual(registry.accounts[0].credential, { host: 'h', home: '/home/pi-a', key: zaiKey });
});

test('unit:account-smoke-gate — an account is smoke-tested before it is first chosen and after any change to it; a failure makes it ineligible with the runtime\'s own error and nothing launches on it', async () => {
  const { config } = await installation(), registry = piMemoryRegistry(config.hostId);
  // The incident: the account names no key, so Pi finds none in its empty auth.json.
  const keyless = await piHome('pi-a', secret());
  piFleet(registry, config.hostId, [{ name: 'pi-a', home: keyless }]);
  const pi = await fakePi();
  try {
    await assert.rejects(selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0 }),
      /No healthy agent account for producer.*pi-a is not logged in: No API key found for zai\./s);
    assert.deepEqual((await pi.runs()).map(entry => entry.smoke), [true], 'the smoke test ran, and no session was chosen');
    const account = registry.current().accounts[0];
    assert.equal(account.quota.state, 'broken'); assert.equal(account.quota.reason, 'No API key found for zai. Use /login to log into a provider.', 'Pi\'s own error, on one line');
    assert.equal(registry.current().sessions.length, 0, 'no session was selected on the account');
    assert.match(fleetView(registry.current(), Date.now()).accounts[0].ineligible!, /is not logged in: No API key found for zai/);

    // A failed account is not tested again on every launch: it stays out until it is changed.
    await assert.rejects(selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0 }), /is not logged in/);
    assert.equal((await pi.runs()).length, 1);

    // The fix is a registry change — naming the key — and the change is tested before any session.
    registry.mutate('account.set', { account: { name: 'pi-a', runtime: 'pi', model: 'glm-flash', credential: { host: config.hostId, home: keyless, key: zaiKey } }, reason: 'Name the z.ai key' });
    assert.equal(registry.current().accounts[0].smoke, undefined, 'the change clears the old result');
    const chosen = (await selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0 }))!;
    assert.equal(chosen.account.name, 'pi-a');
    await chosen.release('the run ended', 'result');
    assert.deepEqual((await pi.runs()).map(entry => entry.smoke), [true, true]);
    assert.equal(registry.current().accounts[0].smoke?.result, 'pass');
    // A passed account is not tested again until it changes.
    await (await selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0 }))!.release('the run ended', 'result');
    assert.deepEqual((await pi.runs()).map(entry => entry.smoke), [true, true]);
    // A change to the runtime or model an account runs is a change to it too.
    registry.mutate('model.set', { model: { name: 'glm-flash', id: 'zai/glm-5.3-flash-2' }, reason: 'New model version' });
    assert.equal(registry.current().accounts[0].smoke, undefined);
  } finally { pi.restore(); }

  // The executor side, alone: an injected smoke test is run once per untested account and reported.
  const tested: string[] = [], alone = piMemoryRegistry(config.hostId);
  piFleet(alone, config.hostId, [{ name: 'pi-x', home: await piHome('pi-x', null) }, { name: 'pi-y', home: await piHome('pi-y', null) }]);
  const chosen = await selectFleetSession(config, 'producer', { name: 'producer' }, { registry: alone.client, quota: false, cacheMs: 0, smoke: async account => { tested.push(account.name); return account.name === 'pi-x' ? { ok: false, error: '401 invalid api key' } : { ok: true, error: null }; } });
  assert.deepEqual(tested.sort(), ['pi-x', 'pi-y']);
  assert.equal(chosen?.account.name, 'pi-y', 'the account that failed is passed over for the next');
  assert.match(chosen!.skipped[0].reason, /pi-x is broken.*401 invalid api key/);

  // Concurrent launches that each read the registry before the first result is folded share one
  // smoke test of the untested account and report the same result (GY-463).
  const shared = piMemoryRegistry(config.hostId), prompted: string[] = [];
  piFleet(shared, config.hostId, [{ name: 'pi-z', home: await piHome('pi-z', null) }]);
  const slowSmoke = async (account: { name: string }) => { prompted.push(account.name); await new Promise(resolve => setTimeout(resolve, 50)); return { ok: true, error: null }; };
  const both = await Promise.all([1, 2].map(() => selectFleetSession(config, 'producer', { name: 'producer' }, { registry: shared.client, quota: false, cacheMs: 0, smoke: slowSmoke }).catch(error => error as Error)));
  assert.deepEqual(prompted, ['pi-z'], 'one smoke prompt for two concurrent launches');
  assert.equal(shared.current().accounts[0].smoke?.result, 'pass');
  assert.ok(both.some(entry => !(entry instanceof Error) && entry?.account.name === 'pi-z'));
});

test('unit:account-smoke-gate — two consecutive producer runs on one account that end without a result hold it from the role for an hour, and the loop falls through to the next account', async () => {
  const { config } = await installation(), registry = piMemoryRegistry(config.hostId);
  const silent = await piHome('pi-a', secret(), { silent: true }), judging = await piHome('pi-b', secret());
  piFleet(registry, config.hostId, [{ name: 'pi-a', home: silent, key: zaiKey }, { name: 'pi-b', home: judging, key: zaiKey }]);
  // A run on pi-a ends without a result; one on pi-b judges.
  const launch = async () => {
    const chosen = (await selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0, smoke: async () => ({ ok: true, error: null }) }))!;
    const ok = chosen.account.name === 'pi-b';
    await chosen.release('the run ended', ok ? 'result' : 'no-result');
    return { account: chosen.account.name, run: { result: { ok } } };
  };
  {
    const first = await launch();
    assert.equal(first.account, 'pi-a'); assert.equal(first.run.result?.ok, false);
    assert.deepEqual(registry.current().accounts.find(entry => entry.name === 'pi-a')!.unjudged?.producer?.runs, 1, 'one run without a result is counted, not held');
    const second = await launch();
    assert.equal(second.account, 'pi-a', 'one run without a result does not move the role');
    const held = registry.current().accounts.find(entry => entry.name === 'pi-a')!.unjudged!.producer!;
    assert.ok(held.until && Math.abs(Date.parse(held.until) - Date.now() - unjudgedHoldMs) < 60_000, 'the second in a row holds the account for an hour');
    const third = await launch();
    assert.equal(third.account, 'pi-b', 'the loop falls through to the next account instead of relaunching on pi-a');
    assert.equal(third.run.result?.ok, true);
    const view = fleetView(registry.current(), Date.now(), config.hostId);
    assert.match(view.accounts.find(entry => entry.name === 'pi-a')!.held[0].reason, /pi-a is held from producer until .*2 consecutive producer runs on it ended without a result/);
    assert.equal(view.accounts.find(entry => entry.name === 'pi-a')!.eligible, true, 'the hold is for the role, not the account');
  }

  // The rule itself: a result clears the count, a hold lapses after its hour, and other roles are untouched.
  const at = Date.parse('2026-09-25T20:45:00Z'), iso = (offset: number) => new Date(at + offset).toISOString();
  const model = registry.current();
  const session = { account: 'pi-b', role: 'producer' as const };
  recordRunOutcome(model, session, 'no-result', 'the run ended without a result', iso(0));
  recordRunOutcome(model, session, 'result', 'judged', iso(1));
  recordRunOutcome(model, session, 'no-result', 'the run ended without a result', iso(2));
  assert.equal(chooseSession(model, { role: 'producer', host: config.hostId }, at + 3).account?.name, 'pi-b', 'a result between two unjudged runs resets the count');
  recordRunOutcome(model, session, 'no-result', 'the run ended without a result', iso(3));
  model.accounts.find(entry => entry.name === 'pi-a')!.unjudged = {};
  assert.equal(chooseSession(model, { role: 'producer', host: config.hostId }, at + 4).account?.name, 'pi-a');
  model.accounts.find(entry => entry.name === 'pi-a')!.enabled = false;
  assert.match((chooseSession(model, { role: 'producer', host: config.hostId }, at + 4) as { reason: string }).reason, /pi-b is held from producer/);
  assert.equal(chooseSession(model, { role: 'producer', host: config.hostId }, at + unjudgedHoldMs + 4).account?.name, 'pi-b', 'the hold lapses after its hour');
  // Runs overlap when a role's concurrency is above one: runs started before the hold that end
  // unjudged during it leave the hold standing for its whole hour instead of resetting the count.
  const hold = structuredClone(model.accounts.find(entry => entry.name === 'pi-b')!.unjudged!.producer);
  assert.equal(recordRunOutcome(model, session, 'no-result', 'the run ended without a result', iso(10)), false, 'a run ending during the hold changes nothing');
  recordRunOutcome(model, session, 'no-result', 'the run ended without a result', iso(11));
  assert.deepEqual(model.accounts.find(entry => entry.name === 'pi-b')!.unjudged!.producer, hold, 'the hold stands after overlapping runs end');
  assert.match((chooseSession(model, { role: 'producer', host: config.hostId }, at + 12) as { reason: string }).reason, /pi-b is held from producer/, 'the loop does not relaunch on the held account');
  model.roles.push({ name: 'worker', accounts: ['pi-b'], concurrency: 1 });
  assert.equal(chooseSession(model, { role: 'worker', host: config.hostId }, at + 4).account?.name, 'pi-b', 'a hold from the producer role does not keep the account from building');
  // A run the loop cancelled is not the account's failure, and a session ended first still takes its outcome once.
  const late: FleetSession = { ...registry.current().sessions.at(-1)!, account: 'pi-b', endedAt: iso(0), endReason: 'gone from Herdr', outcome: undefined };
  const copy = structuredClone(model); copy.sessions.push(late);
  assert.equal(endRegistrySession(copy, late, 'the run ended', 'no-result', iso(5)), true);
  assert.equal(endRegistrySession(copy, late, 'the run ended', 'no-result', iso(6)), false, 'recorded once');
  assert.equal(late.endReason, 'gone from Herdr', 'the first end stands');
  assert.ok((await stat(silent)).isDirectory());
});

test('unit:account-smoke-gate — a failed smoke test is retested once its delay has passed, so a transient provider outage does not keep a sound account out (GY-515)', async () => {
  const { config } = await installation(), registry = piMemoryRegistry(config.hostId);
  piFleet(registry, config.hostId, [{ name: 'pi-r', home: await piHome('pi-r', null) }]);
  let outage = true;
  const tested: number[] = [], smoke = async () => { tested.push(1); return outage ? { ok: false, error: '503 provider unavailable' } : { ok: true, error: null }; };
  await assert.rejects(selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0, smoke }), /pi-r is broken.*503 provider unavailable/);
  outage = false;
  await assert.rejects(selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0, smoke }), /is broken/, 'within the delay the failure stands untested');
  assert.equal(tested.length, 1);
  const later = Date.now() + smokeRetestMs + 1_000;
  const chosen = await selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0, smoke, now: () => later });
  assert.equal(tested.length, 2, 'the executor tested it again');
  assert.equal(chosen?.account.name, 'pi-r');
  assert.equal(registry.current().accounts[0].smoke?.result, 'pass');

  // The rule itself: only a Pi account's failure is retested, and only after the delay.
  const account = registry.current().accounts[0], pi = registry.current().runtimes[0], at = Date.parse('2026-09-26T12:00:00Z');
  const failed = { ...account, smoke: { result: 'fail' as const, reason: 'down', at: new Date(at).toISOString(), by: 'executor' } };
  assert.equal(needsSmoke(failed, pi, at + smokeRetestMs - 1), false);
  assert.equal(needsSmoke(failed, pi, at + smokeRetestMs), true);
  assert.equal(needsSmoke({ ...failed, smoke: { ...failed.smoke, result: 'pass' } }, pi, at + 10 * smokeRetestMs), false, 'a pass is not retested until the account changes');
  assert.equal(needsSmoke(failed, { ...pi, launch: { ...pi.launch, kind: 'claude' } }, at + smokeRetestMs), false, 'an interactive runtime has no smoke test');
});

test('unit:account-smoke-gate — the producer preflight reads an expired smoke failure as retestable, so its next live check can run (GY-515)', async () => {
  const { config } = await installation(), registry = piMemoryRegistry(config.hostId);
  piFleet(registry, config.hostId, [{ name: 'pi-p', home: await piHome('pi-p', null) }], 1);
  let outage = true;
  const smoke = async () => (outage ? { ok: false, error: '503 provider unavailable' } : { ok: true, error: null });
  // The first launch fails the smoke test, and the failure folds into the registry.
  await assert.rejects(selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0, smoke }),
    /pi-p is broken.*503 provider unavailable/);
  assert.equal(registry.current().accounts[0].quota.state, 'broken');
  // The dispatch's preflight is what kept the role shut: inspectProfileAccounts reads
  // fleetRoleHealth before any launch, so with the failure fresh every profile of the role reads
  // unavailable — no launch, and the retest selectFleetSession runs never fires.
  const health: Record<string, { available: boolean; reason: string | null }> = {};
  const preflight = (now?: () => number): FleetProbe => ({ registry: registry.client, quota: false, cacheMs: 0, smoke, ...(now ? { now } : {}) });
  const fresh = await inspectProfileAccounts(config, 'producer', [{ name: 'producer-profile' }], health, preflight());
  assert.equal(fresh['producer-profile'].available, false);
  assert.match(fresh['producer-profile'].reason!, /pi-p is broken.*503 provider unavailable/);
  assert.match((chooseSession(registry.current(), { role: 'producer', host: config.hostId }, Date.now()) as { reason: string }).reason, /is broken/);
  // Once the failure has aged past the delay the preflight admits a launch again — the launch is
  // what runs the retest — while the choice itself still refuses until a fresh pass is folded.
  const later = Date.now() + smokeRetestMs + 1_000;
  outage = false;
  const due = await inspectProfileAccounts(config, 'producer', [{ name: 'producer-profile' }], health, preflight(() => later));
  assert.equal(due['producer-profile'].available, true, 'the passing live check releases the role');
  assert.equal(due['producer-profile'].accounts?.[0].healthy, true);
  assert.equal(due['producer-profile'].accounts?.[0].reason, null);
  assert.equal(chooseSession(registry.current(), { role: 'producer', host: config.hostId }, later).account?.name, 'pi-p', 'preflight folds the live pass');
  const chosen = await selectFleetSession(config, 'producer', { name: 'producer' }, { registry: registry.client, quota: false, cacheMs: 0, smoke, now: () => later });
  assert.equal(chosen?.account.name, 'pi-p');
  assert.equal(registry.current().accounts[0].smoke?.result, 'pass');
  await registry.client.end(registry.current().sessions.at(-1)!.id, 'the producer run ended', 'result');
  outage = true;
  const refailed = await inspectProfileAccounts(config, 'producer', [{ name: 'producer-profile' }], health, preflight(() => later + smokeRetestMs));
  assert.equal(refailed['producer-profile'].available, false, 'a failed live recheck holds the account again');
  outage = false;
  const dueAgain = await inspectProfileAccounts(config, 'producer', [{ name: 'producer-profile' }], health, preflight(() => later + 2 * smokeRetestMs));
  assert.equal(dueAgain['producer-profile'].available, true, 'the next passing check releases it');
});

test('unit:registry-account-key — --no-key combined with --key-file or --key-variable is refused rather than silently winning (GY-515)', async () => {
  const writes: unknown[] = [];
  const api = { read: piMemoryRegistry('h').client.document, write: async (_path: string, data: unknown) => { writes.push(data); return data; } };
  await assert.rejects(registryCommand({ hostId: 'h' }, ['account', 'set', 'pi-a', '--runtime', 'pi', '--model', 'glm', '--no-key', '--key-file', 'zai.key', '--key-variable', 'ZAI_API_KEY', '--reason', 'r'], api), /--no-key .*cannot be combined with --key-file or --key-variable/);
  await assert.rejects(registryCommand({ hostId: 'h' }, ['account', 'set', 'pi-a', '--runtime', 'pi', '--model', 'glm', '--no-key', '--key-variable', 'ZAI_API_KEY', '--reason', 'r'], api), /cannot be combined/);
  assert.equal(writes.length, 0);
  await registryCommand({ hostId: 'h' }, ['account', 'set', 'pi-a', '--runtime', 'pi', '--model', 'glm', '--no-key', '--reason', 'r'], api);
  assert.equal(writes.length, 1);
});

test('unit:mac-host-name-not-secret — a Mac host name is not refused as a pasted secret, while a real token still is', () => {
  for (const host of ['Ravis-MacBook-Pro.local', 'INH-CWMYHT4LDV-Gangavarapu.Raviteja', 'INH-CWMYHT4LDV-Gangavarapu.Raviteja.local']) {
    assert.equal(looksLikeSecret(host), false, `host name accepted: ${host}`);
    const registry = piRegistry({ host, model: { name: 'glm-flash', id: 'zai/glm-5.3-flash' }, reason: 'fixture' }, new Date().toISOString());
    const updated = applyRegistryMutation(registry, 'account.set', {
      account: { name: 'pi-a', runtime: 'pi', model: 'glm-flash', credential: { host, home: '/Users/ravi/.mainworks/agents/pi-a' } },
      reason: `Register account on ${host}`,
    }, { actor: 'operator', at: new Date().toISOString() }).registry;
    assert.equal(updated.accounts[0]?.credential.host, host);
  }
  for (const realToken of [
    'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    'Ab3dE9fGh2Xy-Qw7eRt5Yu1Io-Zx8cVb4Nm6Lk-Pz',
    'prefix-Zq8vK2mN4pR7tX1wB5yC9dF3gH6jL0sA-v2',
    'sk-ant-api03-abcdefghijklmnop',
    'ghp_1234567890abcdefghijklmnopqrstuv',
  ]) {
    assert.equal(looksLikeSecret(realToken), true, `token refused: ${realToken}`);
    const registry = piRegistry({ host: 'Ravis-MacBook-Pro.local', model: { name: 'glm-flash', id: 'zai/glm-5.3-flash' }, reason: 'fixture' }, new Date().toISOString());
    assert.throws(() => applyRegistryMutation(registry, 'account.set', {
      account: { name: 'pi-a', runtime: 'pi', model: 'glm-flash', credential: { host: 'Ravis-MacBook-Pro.local', home: '/Users/ravi/.mainworks/agents/pi-a' } },
      reason: realToken,
    }, { actor: 'operator', at: new Date().toISOString() }), /looks like a credential/);
  }
});
