import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { principalSchema } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { authorizedForProof, proofAuthority } from '../src/model/proof.js';
import { principalCommand } from '../src/cli/install.js';
import { applyInstall, buildPlan, prepareInstall } from '../src/install/index.js';
import { fingerprint, importPrincipalToken, plannedPrincipals, reconcileRoster, rosterEntry, tokenFile } from '../src/install/secrets.js';
import { externalRunsImportGrant } from '../src/server/principals.js';
import { catFrom, deployedRoster, harness, REPOSITORY, type Harness, type HarnessOptions } from './install-harness.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { api } from './helpers/api.js';

// GY-1879: an installation keeps its principal roster in install.json as a durable record and every
// apply reconciles with it instead of rewriting it. `mainworks principal add|remove` edits one entry,
// writes GRAPHYARD_PRINCIPALS alone and reads the served roster back; a producer is created only with
// an explicit lane grant or proof seed, and the external-results lane's grant, external-runs:import,
// authorizes nothing else. GY-1998: `--token-file` restores a former credential.

const GRANT = externalRunsImportGrant;
const SERVICE = 'graphyard-owner-project';
/** Every bundle rewrite the fake Compose transport ran, newest last: a roster edit rewrites server.env and restarts the stack once. */
const variableWrites = (fixture: Harness) => fixture.transport.commands.filter(command => command.program === 'docker' && command.args.includes('up') && command.args.includes('--remove-orphans'));
const redeploys = (fixture: Harness) => variableWrites(fixture).length;
const recordOf = async (directory: string) => JSON.parse(await readFile(join(directory, 'install.json'), 'utf8'));
const withoutToken = ({ token: _token, ...principal }: { token: string }) => principal;
const huck = { id: 'huck-engineer', role: 'producer', sessionKind: 'ai', grants: [GRANT] };

/** A Compose install whose `cat` reads back what the installer wrote, as a real machine would. */
async function composeHarness(options: Omit<HarnessOptions, 'provider'> = {}): Promise<Harness> {
  let fixture: Harness | undefined;
  fixture = await harness({ ...options, provider: 'compose', extraResponses: [catFrom(() => fixture!.transport.files), ...(options.extraResponses ?? [])] });
  return fixture;
}
/** The GitHub reads an observation-only install makes for the release wiring: no release refs, no environments. */
const githubReleaseReads = [
  { match: 'git/ref/heads/release', result: { stdout: '', stderr: 'gh: Not Found (HTTP 404)', code: 1 } },
  { match: `repos/${REPOSITORY}/environments`, result: JSON.stringify({ environments: [] }) },
];
const principal = (fixture: Harness, args: string[]) => principalCommand(args, { ...fixture.deps, cwd: fixture.root });

describe('install-principal-roster', { concurrency: true }, () => {
// Stamp the harness's fixed source release so roster tests do not run 20 synchronous git status / git tag scans
// of the Mainworks checkout, and isolate fake-transport imageLock from sibling shard files (GY-4401).
const previousVersion = process.env.GRAPHYARD_VERSION, previousRevision = process.env.GRAPHYARD_BUILD_REVISION, previousLockRoot = process.env.MAINWORKS_LOCK_ROOT;
before(async () => {
  process.env.GRAPHYARD_VERSION = `unreleased ${'c'.repeat(12)}`;
  process.env.GRAPHYARD_BUILD_REVISION = 'c'.repeat(40);
  process.env.MAINWORKS_LOCK_ROOT = await temporaryDirectory('principal-roster-locks');
});
after(() => {
  if (previousVersion === undefined) delete process.env.GRAPHYARD_VERSION; else process.env.GRAPHYARD_VERSION = previousVersion;
  if (previousRevision === undefined) delete process.env.GRAPHYARD_BUILD_REVISION; else process.env.GRAPHYARD_BUILD_REVISION = previousRevision;
  if (previousLockRoot === undefined) delete process.env.MAINWORKS_LOCK_ROOT; else process.env.MAINWORKS_LOCK_ROOT = previousLockRoot;
});

// Keep the compose-install tests sequential against each other so they never contend on imageLock's
// exponential backoff, while overlapping them with the Postgres and CLI tests (GY-4401).
describe('compose-roster', { concurrency: false }, () => {
test('unit:principal-upsert-remove-single-entry-readback — principal add writes exactly one roster entry to GRAPHYARD_PRINCIPALS and install.json, changes no other variable, entry or token, reads the principal back from the control plane with its role and grant, and is a no-op when repeated; principal remove removes only that entry, with readback, and is a no-op when repeated', async () => {
  const fixture = await composeHarness();
  try {
    const session = await prepareInstall(fixture.root, { repository: REPOSITORY, provider: 'compose' }, fixture.deps);
    await applyInstall(session, await buildPlan(session));
    const directory = session.directory;
    const before = deployedRoster(fixture.transport), recordBefore = await recordOf(directory);
    const writesBefore = variableWrites(fixture).length, redeploysBefore = redeploys(fixture);
    assert.deepEqual(before.map(entry => entry.id), ['owner-project-operator', 'owner-project-master', 'owner-project-worker-1', 'owner-project-dashboard', 'owner-project-e2e']);

    // Add: one entry, one bundle rewrite and restart, and the served roster lists it with its role and grant.
    const added = await principal(fixture, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]);
    assert.equal(added.changed, true);
    assert.deepEqual(added.principal, huck);
    assert.deepEqual(added.deployment, { provider: 'compose', service: SERVICE, variables: ['GRAPHYARD_PRINCIPALS'], rewritten: true });
    assert.deepEqual(added.readback.principal, huck, 'the control plane lists the principal with its role and grant');
    assert.equal(added.readback.principals, before.length + 1);
    const writes = variableWrites(fixture).slice(writesBefore);
    assert.equal(writes.length, 1, `exactly one bundle rewrite: ${writes.map(command => command.args.join(' ')).join('; ')}`);
    assert.equal(redeploys(fixture), redeploysBefore + 1);
    const after = deployedRoster(fixture.transport);
    assert.deepEqual(after.slice(0, before.length), before, 'no other principal\'s entry or token changed');
    assert.equal(after.length, before.length + 1);
    const deployed = after[before.length];
    assert.deepEqual(withoutToken(deployed), huck, 'the entry carries the role, the declared kind and the grant, and nothing else');
    assert.ok(deployed.token.length >= 32);
    principalSchema.parse(after);
    // install.json keeps the roster: the entry, its source and the credential's fingerprint; every other field stands.
    const recordAfter = await recordOf(directory);
    assert.deepEqual(recordAfter.principals, [...recordBefore.principals, { ...huck, source: 'principal', fingerprint: fingerprint(deployed.token) }]);
    assert.deepEqual({ ...recordAfter, principals: null, updatedAt: null }, { ...recordBefore, principals: null, updatedAt: null });
    const file = tokenFile(directory, 'huck-engineer');
    assert.equal(added.tokenFile, file);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await readFile(file, 'utf8')).trim(), deployed.token);
    assert.ok(!JSON.stringify(added).includes(deployed.token), 'the command output never carries the credential');

    // Repeating the add changes nothing: no write, no redeploy, the record byte for byte, and the readback alone.
    const recordText = await readFile(join(directory, 'install.json'), 'utf8');
    const again = await principal(fixture, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]);
    assert.equal(again.changed, false); assert.equal(again.deployment, null);
    assert.deepEqual(again.readback.principal, huck);
    assert.equal(variableWrites(fixture).length, writesBefore + 1); assert.equal(redeploys(fixture), redeploysBefore + 1);
    assert.equal(await readFile(join(directory, 'install.json'), 'utf8'), recordText);
    assert.equal((await readFile(file, 'utf8')).trim(), deployed.token, 'the credential never rotates');
    // An unchanged add whose token file was lost mints nothing: a fresh token would be one the deployment never serves.
    await rm(file);
    await assert.rejects(principal(fixture, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]), /No credential is saved for huck-engineer .* nothing was minted or written/);
    await assert.rejects(stat(file), { code: 'ENOENT' }, 'no replacement credential is written');
    assert.equal(variableWrites(fixture).length, writesBefore + 1); assert.equal(redeploys(fixture), redeploysBefore + 1);
    assert.equal(await readFile(join(directory, 'install.json'), 'utf8'), recordText);
    assert.deepEqual(deployedRoster(fixture.transport), after, 'the deployed credential stands');
    await writeFile(file, `${deployed.token}\n`, { mode: 0o600 });

    // Remove: only that entry goes, the served roster no longer lists it, and its credential leaves this machine.
    const removed = await principal(fixture, ['remove', 'huck-engineer']);
    assert.equal(removed.changed, true);
    assert.deepEqual(removed.principal, { id: 'huck-engineer' });
    assert.equal(removed.readback.principal, null); assert.equal(removed.readback.principals, before.length);
    assert.deepEqual(deployedRoster(fixture.transport), before);
    assert.deepEqual((await recordOf(directory)).principals, recordBefore.principals);
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.equal(variableWrites(fixture).length, writesBefore + 2); assert.equal(redeploys(fixture), redeploysBefore + 2);
    const removedAgain = await principal(fixture, ['remove', 'huck-engineer']);
    assert.equal(removedAgain.changed, false); assert.equal(removedAgain.deployment, null);
    assert.equal(variableWrites(fixture).length, writesBefore + 2);

    // The installer's own principals are planned by install --apply, never edited here; the entry is judged before anything is read.
    await assert.rejects(principal(fixture, ['add', 'owner-project-worker-1', '--role', 'worker']), /installer's own principals/);
    await assert.rejects(principal(fixture, ['remove', 'owner-project-operator']), /installer's own principals/);
    await assert.rejects(principal(fixture, ['add', 'huck-engineer', '--role', 'producer']), /explicit grant/);
    await assert.rejects(principal(fixture, ['add', 'huck-engineer', '--role', 'worker', '--grant', GRANT]), /grant names a producer lane/);
    await assert.rejects(principal(fixture, ['add', 'huck-engineer', '--role', 'producer', '--grant', 'e2e:record']), /Unknown grant e2e:record/);
    await assert.rejects(principal(fixture, ['add', 'bad id', '--role', 'reader']), /principal id is/);
    await assert.rejects(principal(fixture, ['remove', 'huck-engineer', '--role', 'reader']), /takes only ID/);
    assert.equal(variableWrites(fixture).length, writesBefore + 2, 'a refused command writes nothing');
  } finally { await fixture.cleanup(); }
});

test('unit:principal-upsert-remove-single-entry-readback — principal add --token-file restores a former worker credential instead of minting one, and --proof registers a proof producer without a lane grant (GY-1998)', async () => {
  const fixture = await composeHarness();
  try {
    const session = await prepareInstall(fixture.root, { repository: REPOSITORY, provider: 'compose' }, fixture.deps);
    await applyInstall(session, await buildPlan(session));
    const directory = session.directory;
    const former = join(fixture.root, 'former-worker.token');
    const formerToken = `${'a'.repeat(43)}`;
    await writeFile(former, `${formerToken}\n`, { mode: 0o600 });
    const added = await principal(fixture, ['add', 'graphyard-claude-1', '--role', 'worker', '--token-file', former]);
    assert.equal(added.changed, true);
    assert.deepEqual(added.principal, { id: 'graphyard-claude-1', role: 'worker', sessionKind: 'ai', grants: [] });
    const deployed = deployedRoster(fixture.transport).find(entry => entry.id === 'graphyard-claude-1')!;
    assert.equal(deployed.token, formerToken, 'the deployment serves the imported credential');
    assert.equal((await readFile(tokenFile(directory, 'graphyard-claude-1'), 'utf8')).trim(), formerToken);
    assert.deepEqual(await importPrincipalToken(directory, 'graphyard-claude-1', former), { path: tokenFile(directory, 'graphyard-claude-1'), created: false }, 're-import of the same credential is a no-op');
    const other = join(fixture.root, 'other.token');
    await writeFile(other, `${'b'.repeat(43)}\n`, { mode: 0o600 });
    await assert.rejects(importPrincipalToken(directory, 'graphyard-claude-1', other), /already holds a different credential/);
    assert.equal((await principal(fixture, ['add', 'graphyard-claude-1', '--role', 'worker', '--token-file', former])).changed, false, 'repeating the import changes nothing');

    // A lost token file of an unchanged entry is restored only with the credential install.json fingerprints, which the deployment serves.
    await rm(tokenFile(directory, 'graphyard-claude-1'));
    await assert.rejects(principal(fixture, ['add', 'graphyard-claude-1', '--role', 'worker', '--token-file', other]), /not the credential install\.json records/);
    await assert.rejects(stat(tokenFile(directory, 'graphyard-claude-1')), { code: 'ENOENT' }, 'a mismatched credential is never written');
    assert.equal((await principal(fixture, ['add', 'graphyard-claude-1', '--role', 'worker', '--token-file', former])).changed, false);
    assert.equal((await readFile(tokenFile(directory, 'graphyard-claude-1'), 'utf8')).trim(), formerToken, 'the matching credential restores the lost file');

    // A refused edit imports nothing: the credential is placed only once the edit itself is accepted.
    await assert.rejects(principal(fixture, ['add', 'owner-project-worker-1', '--role', 'worker', '--token-file', other]), /installer's own principals/);
    assert.notEqual((await readFile(tokenFile(directory, 'owner-project-worker-1'), 'utf8')).trim(), 'b'.repeat(43), 'an installer-owned credential is never replaced');
    await assert.rejects(principal(fixture, ['add', 'observer', '--role', 'producer', '--grant', 'delivery:observe-sha', '--grant', GRANT, '--token-file', other]), /dedicated observer/);
    await assert.rejects(stat(tokenFile(directory, 'observer')), { code: 'ENOENT' });
    // --proof registers a proof producer, read back from the served roster: proof authority is the roster's (GY-2876).
    const proof = await principal(fixture, ['add', 'restored-producer', '--role', 'producer', '--proof', 'unit:*', '--proof', 'integration:*']);
    assert.equal(proof.changed, true);
    assert.deepEqual(proof.principal, { id: 'restored-producer', role: 'producer', sessionKind: 'ai', grants: [], proofs: ['integration:*', 'unit:*'] });
    assert.deepEqual(withoutToken(deployedRoster(fixture.transport).find(entry => entry.id === 'restored-producer')!), { id: 'restored-producer', role: 'producer', sessionKind: 'ai', proofs: ['integration:*', 'unit:*'] });
    assert.deepEqual(proof.readback.principal, { id: 'restored-producer', role: 'producer', sessionKind: 'ai', grants: [] });
    assert.deepEqual(proof.readback.proofAuthority, ['integration:*', 'unit:*'], 'the served roster carries the --proof patterns');
  } finally { await fixture.cleanup(); }
});

test('unit:installer-roster-keeps-named-external-producer-across-apply — a later full install --apply and a later install --observe-only --apply keep a principal added by principal add with its id, role, grants and token while planning their own principals; --observe-only creates no worker or producer, keeps the ones registered, and is no longer refused because install.json records one', async () => {
  // A full installation: principal add, then a second full apply plans operator, master, worker and dashboard and keeps huck-engineer.
  const first = await composeHarness();
  let rerun: Harness | undefined;
  try {
    const session = await prepareInstall(first.root, { repository: REPOSITORY, provider: 'compose' }, first.deps);
    await applyInstall(session, await buildPlan(session));
    const added = await principal(first, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]);
    assert.equal(added.changed, true);
    const token = (await readFile(tokenFile(session.directory, 'huck-engineer'), 'utf8')).trim();
    rerun = await composeHarness({ installed: true, root: first.root, configHome: first.configHome });
    const again = await prepareInstall(rerun.root, { repository: REPOSITORY, provider: 'compose' }, rerun.deps);
    const plan = await buildPlan(again);
    assert.deepEqual(plan.principals.map(entry => entry.id), ['owner-project-operator', 'owner-project-master', 'owner-project-worker-1', 'owner-project-dashboard', 'owner-project-e2e', 'huck-engineer']);
    await applyInstall(again, plan);
    const roster = deployedRoster(rerun.transport);
    assert.deepEqual(roster.map(entry => entry.id), plan.principals.map(entry => entry.id));
    assert.deepEqual(roster.at(-1), { ...huck, token }, 'the added producer is deployed again with its id, role, grants and token unchanged');
    assert.deepEqual((await recordOf(session.directory)).principals.at(-1), { ...huck, source: 'principal', fingerprint: fingerprint(token) });
    assert.equal(roster.find(entry => entry.id === 'owner-project-worker-1')!.token, deployedRoster(first.transport).find(entry => entry.id === 'owner-project-worker-1')!.token);
  } finally { await first.cleanup(); }

  // An observation-only installation: it plans no worker or producer, keeps the ones principal add registered, and is not refused for recording them.
  const observed = await composeHarness({ extraResponses: githubReleaseReads, statusBody: { actor: { id: 'owner-project-operator', role: 'admin' }, repository: REPOSITORY, github: false, githubAppId: null, githubInstallationId: null } });
  try {
    const prepare = () => prepareInstall(observed.root, { repository: REPOSITORY, provider: 'compose', observeOnly: true }, observed.deps, 'apply');
    const session = await prepare();
    await applyInstall(session, await buildPlan(session));
    assert.deepEqual(deployedRoster(observed.transport).map(entry => entry.id), ['owner-project-operator', 'owner-project-master', 'owner-project-dashboard', 'owner-project-e2e']);
    await principal(observed, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]);
    await principal(observed, ['add', 'huck-runner', '--role', 'worker']);
    const tokens = Object.fromEntries(deployedRoster(observed.transport).map(entry => [entry.id, entry.token]));
    const second = await prepare();
    const plan = await buildPlan(second);
    assert.ok(plan.preflight.every(item => item.ok), `observation-only is refused: ${JSON.stringify(plan.preflight.filter(item => !item.ok))}`);
    assert.ok(!plan.preflight.some(item => item.name === 'Principals'), 'the recorded worker and producer no longer refuse the apply');
    assert.deepEqual(plan.principals.map(entry => [entry.id, entry.role]), [['owner-project-operator', 'admin'], ['owner-project-master', 'coordinator'], ['owner-project-dashboard', 'reader'], ['owner-project-e2e', 'admin'], ['huck-engineer', 'producer'], ['huck-runner', 'worker']], 'the plan keeps the registered worker and producer and creates none of its own');
    assert.ok(plan.actions.find(action => action.id === 'local.workers')!.state === 'held');
    await applyInstall(second, plan);
    const roster = deployedRoster(observed.transport);
    assert.deepEqual(Object.fromEntries(roster.map(entry => [entry.id, entry.token])), tokens, 'every credential, the planned ones and the registered ones, is deployed unchanged');
    assert.deepEqual(roster.filter(entry => entry.id.startsWith('huck-')).map(withoutToken), [huck, { id: 'huck-runner', role: 'worker', sessionKind: 'ai' }]);
    const record = await recordOf(session.directory);
    assert.deepEqual(record.principals.filter((entry: { source?: string }) => entry.source === 'principal').map(({ fingerprint: _f, ...entry }: { fingerprint: string }) => entry), [{ ...huck, source: 'principal' }, { id: 'huck-runner', role: 'worker', sessionKind: 'ai', source: 'principal' }]);
  } finally { await observed.cleanup(); }

  // A worker an earlier full apply registered is kept by observation-only too; a full apply retires only what its own plan drops.
  const planned = plannedPrincipals('owner-project', { workers: 2 });
  const recorded = [...planned.map(entry => ({ ...entry })), { id: 'huck-engineer', role: 'producer' as const, sessionKind: 'ai' as const, grants: [GRANT], source: 'principal' as const }];
  const observeOnlyPlan = plannedPrincipals('owner-project').filter(entry => entry.role !== 'worker' && entry.role !== 'producer');
  assert.deepEqual(reconcileRoster(observeOnlyPlan, recorded, { observeOnly: true }).map(entry => entry.id), ['owner-project-operator', 'owner-project-master', 'owner-project-dashboard', 'owner-project-e2e', 'owner-project-worker-1', 'owner-project-worker-2', 'huck-engineer']);
  assert.deepEqual(reconcileRoster(plannedPrincipals('owner-project', { workers: 1 }), recorded).map(entry => entry.id), ['owner-project-operator', 'owner-project-master', 'owner-project-worker-1', 'owner-project-dashboard', 'owner-project-e2e', 'huck-engineer']);

  // A registered entry the plan would produce under the same id is refused, full or observation-only, never replaced by the planned principal.
  const registeredCi = { id: 'owner-project-ci', role: 'producer' as const, sessionKind: 'ai' as const, grants: [GRANT], source: 'principal' as const };
  assert.throws(() => reconcileRoster(plannedPrincipals('owner-project', { producerProofs: ['unit:*'] }), [registeredCi]), /owner-project-ci is registered by mainworks principal add as producer with grants external-runs:import, and this apply plans its own producer under the same id; nothing was written/);
  const registeredOperator = { id: 'owner-project-operator', role: 'reader' as const, sessionKind: 'ai' as const, source: 'principal' as const };
  assert.throws(() => reconcileRoster(observeOnlyPlan, [registeredOperator], { observeOnly: true }), /owner-project-operator is registered by mainworks principal add as reader/);
});

test('unit:installer-roster-keeps-named-external-producer-across-apply — an apply whose plan produces the id of an entry principal add registered is refused before any write: an import-only producer is never replaced by the planned proof producer while its token stands', async () => {
  const first = await composeHarness();
  try {
    const session = await prepareInstall(first.root, { repository: REPOSITORY, provider: 'compose' }, first.deps);
    await applyInstall(session, await buildPlan(session));
    assert.equal((await principal(first, ['add', 'owner-project-ci', '--role', 'producer', '--grant', GRANT])).changed, true);
    const recordText = await readFile(join(session.directory, 'install.json'), 'utf8'), roster = deployedRoster(first.transport), writes = variableWrites(first).length;
    await assert.rejects(prepareInstall(first.root, { repository: REPOSITORY, provider: 'compose', producerProofs: ['unit:*'] }, first.deps), /owner-project-ci is registered by mainworks principal add as producer with grants external-runs:import.*mainworks principal remove owner-project-ci/);
    assert.equal(await readFile(join(session.directory, 'install.json'), 'utf8'), recordText, 'install.json is unchanged');
    assert.deepEqual(deployedRoster(first.transport), roster, 'the registered entry keeps its role and grant and gains no proofs');
    assert.equal(variableWrites(first).length, writes);
  } finally { await first.cleanup(); }
});
});

// --- The import route: the grant admits a run, its absence is refused by name, and it authorizes nothing else. ---

const operator: Principal = { id: 'operator', role: 'admin' };
const granted: Principal = { id: 'huck-engineer', role: 'producer', sessionKind: 'ai', grants: [GRANT] };
const ungranted: Principal = { id: 'unit-collector', role: 'producer', proofs: ['unit:*'] };
const tokens = new Map([operator, granted, ungranted].map(entry => [entry.id, `${entry.id}-${'t'.repeat(40)}`]));
const sha = 'a'.repeat(40), tagObject = '1'.repeat(40);
const candidate = { id: '20261017T010000Z', sha, cutAt: '2026-10-17T01:00:00.000Z', trigger: 'manual', since: null, items: [] };
/** The GitHub reads the import makes: one `rc/` tag whose annotated record is the candidate cut at `sha`. */
const github = {
  config: { repository: REPOSITORY },
  async request(path: string) {
    if (path.startsWith('/git/matching-refs/tags/rc/')) return /page=1(?:&|$)/.test(path) ? [{ ref: `refs/tags/rc/${candidate.id}`, object: { sha: tagObject, type: 'tag' } }] : [];
    if (path === `/git/tags/${tagObject}`) return { object: { sha, type: 'commit' }, message: JSON.stringify(candidate) };
    throw new Error(`unexpected GitHub read ${path}`);
  },
};
describe('unit:external-import-requires-grant', () => {
let url: string;

useTestStore('install-principal-roster', { repository: REPOSITORY, credentials: [operator, granted, ungranted].map(entry => ({ ...entry, token: tokens.get(entry.id)! })), serverOptions: github as any }, async ctx => {
  ({ url } = ctx);
});

const call = (path: string, actor: Principal, data?: unknown) => api(url, tokens.get(actor.id)!, path, { body: data });

test('unit:external-import-requires-grant — a producer without external-runs:import is refused 403 naming the grant; the grant authorizes nothing else, so a principal holding only it has no proof authority and submits no trusted evidence; and a producer with no grant at all is refused at principal add as secrets.ts refuses it', async () => {
  const run = { format: 'graphyard-external-run-v1', producer: 'huck', sha, runId: 'huck-run-1', cases: [{ id: 'login', verdict: 'passed', required: true }] };
  const refused = await call('validation/import', ungranted, run);
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /requires the external-runs:import grant; producer unit-collector holds no grant/, 'the refusal names the grant');
  assert.equal((await call(`validation/import/${sha}`, operator)).body.runs.length, 0, 'a refused run is never recorded');

  // The granted producer passes the grant check; binding its run to a candidate is the release ledger's (tests/validation-import*.test.ts).
  assert.deepEqual((await call('principals', operator)).body.principals.find((entry: { id: string }) => entry.id === granted.id), { id: granted.id, role: 'producer', sessionKind: 'ai', grants: [GRANT], proofs: [], leases: [] }, 'the served roster lists the grant');

  // The grant is no proof authority: the single question every trusted-evidence path asks answers no for every proof.
  assert.deepEqual(proofAuthority(granted), { principalId: granted.id, role: 'producer', patterns: [] });
  for (const proof of ['unit:anything', 'e2e:login', 'manual:audit', 'external-runs:import']) assert.equal(authorizedForProof(granted, proof), false, `${proof} is not authorized by the import grant`);
  assert.equal(authorizedForProof(ungranted, 'unit:anything'), true, 'proof authority still comes from proofs alone');
  // The server's principal schema admits the grant beside the role and refuses an unknown one.
  principalSchema.parse([{ ...granted, token: tokens.get(granted.id) }]);
  assert.throws(() => principalSchema.parse([{ ...granted, grants: ['proof:*'], token: tokens.get(granted.id) }]));

  // No producer is created without a grant or proof seed: not by the planner, and not by principal add.
  assert.ok(!plannedPrincipals('owner-project', { producerProofs: [] }).some(entry => entry.role === 'producer'));
  assert.throws(() => rosterEntry({ id: 'huck-engineer', role: 'producer' }), /A producer is created only with an explicit grant \(--grant external-runs:import\|delivery:observe-sha\) or proof seed/);
  assert.throws(() => rosterEntry({ id: 'huck-engineer', role: 'producer', grants: [] }), /explicit grant/);
  assert.deepEqual(rosterEntry({ id: 'huck-engineer', role: 'producer', grants: [GRANT, GRANT] }), { ...huck, source: 'principal' });
  assert.deepEqual(rosterEntry({ id: 'restored-producer', role: 'producer', proofs: ['unit:*', 'integration:*'] }), { id: 'restored-producer', role: 'producer', sessionKind: 'ai', proofs: ['integration:*', 'unit:*'], source: 'principal' });
  assert.throws(() => rosterEntry({ id: 'worker-a', role: 'worker', proofs: ['unit:*'] }), /proof seed names proof authority/);
  // A custom coordinator gets the reading authority the loop's readings need from its roster patterns (GY-2876).
  assert.deepEqual(rosterEntry({ id: 'custom-master', role: 'coordinator', proofs: ['manual:*'] }), { id: 'custom-master', role: 'coordinator', sessionKind: 'ai', proofs: ['manual:*'], source: 'principal' });
});
});

describe('compose-roster-readback', { concurrency: false }, () => {
test('unit:principal-upsert-remove-single-entry-readback — on a bundle provider (Compose) principal add rewrites the bundle with every deployed value as it stands, an unrelated setting kept and a pull-request-era App\'s variables dropped (GY-2010), and changes only GRAPHYARD_PRINCIPALS', async () => {
  let fixture: Harness | undefined;
  // `cat` reads back what the installer wrote, as a real machine would.
  const cat = { match: 'cat /', result: (line: string) => fixture!.transport.files.get(line.slice(4))?.content ?? { stdout: '', stderr: 'No such file', code: 1 } };
  fixture = await harness({ provider: 'compose', extraResponses: [cat] });
  try {
    const session = await prepareInstall(fixture.root, { repository: REPOSITORY, provider: 'compose' }, fixture.deps);
    await applyInstall(session, await buildPlan(session));
    const { workdir } = session.context;
    // The deployment still carries a GitHub App from before GY-2010, and an operator added a setting outside the core variables.
    const env = `${workdir}/server.env`;
    const legacy = ['GITHUB_APP_ID=200001', 'GITHUB_INSTALLATION_ID=500', 'GITHUB_PRIVATE_KEY_FILE=/run/graphyard/github-private-key.pem', 'GITHUB_WEBHOOK_SECRET=legacy-secret', 'GRAPHYARD_REVERT_APPROVER_APP_ID=7'];
    const lines = (text: string) => text.trimEnd().split('\n');
    const before = lines(fixture.transport.files.get(env)!.content);
    fixture.transport.files.set(env, { ...fixture.transport.files.get(env)!, content: `${[...before, ...legacy, 'OPERATOR_SETTING=keep-me'].join('\n')}\n` });

    const added = await principal(fixture, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]);
    assert.equal(added.changed, true);
    assert.deepEqual(added.deployment, { provider: 'compose', service: session.context.service, variables: ['GRAPHYARD_PRINCIPALS'], rewritten: true });
    assert.deepEqual(added.readback.principal, huck);
    const after = lines(fixture.transport.files.get(env)!.content);
    const principalsLine = (all: string[]) => all.find(line => line.startsWith('GRAPHYARD_PRINCIPALS='));
    assert.deepEqual(after.filter(line => line !== principalsLine(after)).sort(), [...before.filter(line => line !== principalsLine(before)), 'OPERATOR_SETTING=keep-me'].sort(), 'every other variable stands as deployed');
    for (const line of legacy) assert.ok(!after.includes(line), `${line} is dropped`);
    assert.doesNotMatch(fixture.transport.files.get(`${workdir}/compose.yaml`)!.content, /github-private-key/, 'no App key is mounted');
    assert.deepEqual(deployedRoster(fixture.transport).map(entry => entry.id).at(-1), 'huck-engineer');
  } finally { await fixture.cleanup(); }
});

test('unit:principal-upsert-remove-single-entry-readback — a re-add that changes an entry reads back only once the served roster carries the new fields: a stale served entry under the same id is not taken for the change', async () => {
  const fixture = await composeHarness();
  try {
    const session = await prepareInstall(fixture.root, { repository: REPOSITORY, provider: 'compose' }, fixture.deps);
    await applyInstall(session, await buildPlan(session));
    await principal(fixture, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]);
    // The served roster lags the redeploy: the first three reads still list huck-engineer as declared before.
    let reads = 0;
    const stale = (async (input: any, init?: any) => {
      if (String(input).endsWith('/api/principals') && reads++ < 3) return new Response(JSON.stringify({ principals: [{ ...huck, leases: [] }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      return fixture.deps.fetch!(input, init);
    }) as typeof fetch;
    const changed = await principalCommand(['add', 'huck-engineer', '--role', 'producer', '--session-kind', 'human', '--grant', GRANT], { ...fixture.deps, fetch: stale, cwd: fixture.root });
    assert.equal(changed.changed, true);
    assert.equal(reads, 4, 'the stale entry was read three times and refused as the change');
    assert.deepEqual(changed.readback.principal, { ...huck, sessionKind: 'human' }, 'the readback is the served entry with the requested fields');
  } finally { await fixture.cleanup(); }
});

test('unit:principal-upsert-remove-single-entry-readback — overlapping roster edits never drop each other\'s entry: an edit holds the installation\'s apply lock from reading install.json until it is persisted and read back, so a second add of another id, or an install --apply planned before it, is refused and writes nothing, and once the first finishes both entries stand', async () => {
  const fixture = await composeHarness();
  try {
    const session = await prepareInstall(fixture.root, { repository: REPOSITORY, provider: 'compose' }, fixture.deps);
    await applyInstall(session, await buildPlan(session));
    const before = deployedRoster(fixture.transport);
    // A full apply planned now, against the roster before either edit.
    const stalePlan = await prepareInstall(fixture.root, { repository: REPOSITORY, provider: 'compose' }, fixture.deps);
    const plan = await buildPlan(stalePlan);
    // The first edit is held at its readback, after it deployed and before it returns.
    let hold!: () => void, reached!: () => void;
    const held = new Promise<void>(resolve => { hold = resolve; }), atReadback = new Promise<void>(resolve => { reached = resolve; });
    const paused = (async (input: any, init?: any) => {
      if (String(input).endsWith('/api/principals')) { reached(); await held; }
      return fixture.deps.fetch!(input, init);
    }) as typeof fetch;
    const first = principalCommand(['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT], { ...fixture.deps, fetch: paused, cwd: fixture.root });
    await atReadback;
    const writes = variableWrites(fixture).length;
    await assert.rejects(principal(fixture, ['add', 'huck-reader', '--role', 'reader']), /Another install --apply .* holds the lock/);
    await assert.rejects(principal(fixture, ['remove', 'huck-engineer']), /holds the lock/);
    await assert.rejects(applyInstall(stalePlan, plan), /holds the lock/);
    assert.equal(variableWrites(fixture).length, writes, 'a refused edit or apply writes nothing while the first edit holds the lock');
    hold();
    assert.equal((await first).changed, true);
    // The apply planned before the edit no longer deploys a roster without it.
    await assert.rejects(applyInstall(stalePlan, plan), /roster in .*install\.json changed after this apply was planned/);
    assert.equal(variableWrites(fixture).length, writes);
    const second = await principal(fixture, ['add', 'huck-reader', '--role', 'reader']);
    assert.equal(second.changed, true);
    const roster = deployedRoster(fixture.transport);
    assert.deepEqual(roster.map(entry => entry.id), [...before.map(entry => entry.id), 'huck-engineer', 'huck-reader']);
    assert.deepEqual(roster.slice(0, before.length), before);
    assert.deepEqual((await recordOf(session.directory)).principals.map((entry: { id: string }) => entry.id), roster.map(entry => entry.id));
  } finally { await fixture.cleanup(); }
});

test('unit:principal-upsert-remove-single-entry-readback — principal add reaches the deployment where install --apply reached it: a Compose bundle on its recorded port, or on the port the bundle publishes when an older record names none', async () => {
  // Compose on a port of its own: the rewritten bundle keeps publishing it, from the record or, for an older record, from the bundle itself.
  let compose: Harness | undefined;
  const cat = { match: 'cat /', result: (line: string) => compose!.transport.files.get(line.slice(4))?.content ?? { stdout: '', stderr: 'No such file', code: 1 } };
  compose = await harness({ provider: 'compose', extraResponses: [cat] });
  try {
    const session = await prepareInstall(compose.root, { repository: REPOSITORY, provider: 'compose', port: 4317 }, compose.deps);
    await applyInstall(session, await buildPlan(session));
    const bundle = () => compose!.transport.files.get(`${session.context.workdir}/compose.yaml`)!.content;
    assert.match(bundle(), /127\.0\.0\.1:4317:/);
    assert.equal((await recordOf(session.directory)).deployment.port, 4317);
    await principal(compose, ['add', 'huck-engineer', '--role', 'producer', '--grant', GRANT]);
    assert.match(bundle(), /127\.0\.0\.1:4317:/, 'the recorded port is kept');
    const record = await recordOf(session.directory);
    await writeFile(join(session.directory, 'install.json'), JSON.stringify({ ...record, deployment: null }));
    await principal(compose, ['remove', 'huck-engineer']);
    assert.match(bundle(), /127\.0\.0\.1:4317:/, 'an older record keeps the port the bundle publishes');
    assert.doesNotMatch(bundle(), /127\.0\.0\.1:4310:/);
  } finally { await compose.cleanup(); }
});
});

test('unit:install-principal-roster — init --scan --apply without an install writes no second roster or credentials', async () => {
  const fixture = await harness({ provider: 'compose' });
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, GRAPHYARD_CONFIG_HOME: fixture.configHome };
    for (const key of Object.keys(env)) if (key.startsWith('GRAPHYARD_') && key !== 'GRAPHYARD_CONFIG_HOME') delete env[key];
    const cli = join(import.meta.dirname, '../bin/graphyard.mjs');
    const run = (args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { cwd: fixture.root, env });
    await run(['init', '--scan', '--url', 'https://graphyard.example']);
    const { stdout } = await run(['init', '--scan', '--apply', '--url', 'https://graphyard.example']);
    const result = JSON.parse(stdout);
    assert.equal(result.principalsFile, null);
    assert.match(result.next, /mainworks install --apply/);
    await assert.rejects(stat(join(fixture.root, '.graphyard/principals.json')), { code: 'ENOENT' });
    const state = JSON.parse(await readFile(join(fixture.root, '.graphyard/repository-setup.json'), 'utf8'));
    assert.equal(state.artifacts.principals, null);
    const proposal = JSON.parse(await readFile(join(fixture.root, '.graphyard/setup-proposal.json'), 'utf8'));
    for (const profile of proposal.profiles.workers) await assert.rejects(stat(profile.credentialFile), { code: 'ENOENT' });
  } finally { await fixture.cleanup(); }
});
});
