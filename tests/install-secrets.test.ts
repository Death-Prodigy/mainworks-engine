import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { assertOutsideRepository, ensureTokens, fingerprint, generateToken, installDirectory, plannedPrincipals, prepareInstallDirectory, principalsVariable, readInstallRecord, tokenFile, workerPrincipals, writeInstallRecord, Vault } from '../src/install/secrets.js';
import { principalSchema } from '../src/server.js';
import { REDACTED } from '../src/install/types.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { parkRule } from '../src/model/human-request.js';

async function scratch() { return temporaryDirectory('secrets'); }

test('every principal token is crypto-random, role-scoped, and at least 32 characters', async () => {
  const tokens = new Set(Array.from({ length: 200 }, () => generateToken()));
  assert.equal(tokens.size, 200);
  for (const token of tokens) { assert.ok(token.length >= 32); assert.match(token, /^[A-Za-z0-9_-]+$/); }

  const principals = plannedPrincipals('owner-project', { workers: 3, producerProofs: ['integration:claim-safety', 'integration:claim-safety'] });
  assert.deepEqual(principals.map(principal => principal.role), ['admin', 'coordinator', 'worker', 'worker', 'worker', 'reader', 'admin', 'producer']);
  assert.equal(new Set(principals.map(principal => principal.id)).size, principals.length);
  // A producer is lane-scoped: it exists only with an explicit, de-duplicated proof grant.
  assert.deepEqual(principals.at(-1)!.proofs, ['integration:claim-safety']);
  assert.ok(!plannedPrincipals('owner-project').some(principal => principal.role === 'producer'));
  assert.equal(workerPrincipals(principals).length, 3);
});

test('unit:install-declares-operator-human — the install declares the operator principal sessionKind human and every agent principal ai, so the operator can answer human-only requests from first sign-in', async () => {
  const principals = plannedPrincipals('owner-project', { workers: 2, producerProofs: ['unit:install-apply-adapters'] });
  const operator = principals.find(principal => principal.role === 'admin')!;
  assert.equal(operator.sessionKind, 'human');
  for (const principal of principals.filter(entry => entry !== operator)) {
    assert.equal(principal.sessionKind, 'ai', `${principal.id} (${principal.role}) must be declared ai`);
  }

  const tokens = new Map(principals.map(principal => [principal.id, generateToken()]));
  const variable = JSON.parse(principalsVariable(principals, tokens));
  // The value the installer writes still matches the server's principal schema, and carries the
  // declaration the server reads: it needs no manual deployment edit.
  const parsed = principalSchema.parse(variable);
  assert.equal(parsed.find(principal => principal.role === 'admin')!.sessionKind, 'human');
  assert.ok(parsed.filter(principal => principal.role !== 'admin').every(principal => principal.sessionKind === 'ai'));

  // That declaration is exactly what the needs-you surface judges: an undeclared operator is
  // refused every human-only answer, a declared human one is accepted.
  assert.match(parkRule.refuse({ id: operator.id, role: 'admin', sessionKind: 'undeclared' })!, /needs a declared human session/);
  assert.equal(parkRule.refuse({ id: operator.id, role: 'admin', sessionKind: 'human' }), null);
  assert.match(parkRule.refuse({ id: 'an-agent', role: 'worker', sessionKind: 'ai' })!, /Only the human operator/);
});

test('tokens are written once under the installation directory with mode 0600 and never rotate on re-apply', async () => {
  const home = await scratch();
  const directory = installDirectory('owner-project', home);
  await prepareInstallDirectory(directory, null);
  const principals = plannedPrincipals('owner-project', { workers: 2 });
  const vault = new Vault();
  const first = await ensureTokens(directory, principals, vault);
  assert.equal(first.size, principals.length);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const principal of principals) assert.equal((await stat(tokenFile(directory, principal.id))).mode & 0o777, 0o600);
  const second = await ensureTokens(directory, principals, new Vault());
  for (const principal of principals) assert.equal(second.get(principal.id), first.get(principal.id));
  // One credential per principal: no two roles ever share a value.
  assert.equal(new Set(first.values()).size, principals.length);
  assert.deepEqual((await readdir(join(directory, 'tokens'))).sort(), principals.map(principal => `${principal.id}.token`).sort());
});

test('GRAPHYARD_PRINCIPALS matches the server principal schema and carries each lane once, the operator and the e2e identity its two admins', async () => {
  const home = await scratch();
  const directory = installDirectory('owner-project', home);
  await prepareInstallDirectory(directory, null);
  const principals = plannedPrincipals('owner-project', { workers: 2, producerProofs: ['integration:install-apply-adapters'] });
  const tokens = await ensureTokens(directory, principals, new Vault());
  const parsed = principalSchema.parse(JSON.parse(principalsVariable(principals, tokens)));
  assert.equal(parsed.length, principals.length);
  assert.deepEqual(parsed.filter(principal => principal.role === 'admin').map(principal => principal.id), ['owner-project-operator', 'owner-project-e2e'], 'the operator and the e2e identity (GY-2167) are the two admins');
  assert.equal(parsed.filter(principal => principal.role === 'coordinator').length, 1);
  assert.deepEqual(parsed.find(principal => principal.role === 'producer')!.proofs, ['integration:install-apply-adapters']);
  // Worker credentials are never any other role's credential.
  const workerTokens = parsed.filter(principal => principal.role === 'worker').map(principal => principal.token);
  const privileged = parsed.filter(principal => ['admin', 'coordinator', 'producer'].includes(principal.role)).map(principal => principal.token);
  for (const token of workerTokens) assert.ok(!privileged.includes(token));
});

test('the vault redacts every generated secret and refuses to emit one', () => {
  const vault = new Vault();
  const token = vault.add(generateToken());
  const key = vault.add('-----BEGIN PRIVATE KEY-----\nabcdefghijklmnop\n-----END PRIVATE KEY-----');
  assert.equal(vault.scrub(`Bearer ${token}`), `Bearer ${REDACTED}`);
  assert.deepEqual(vault.scrub({ nested: [{ value: token }] }), { nested: [{ value: REDACTED }] });
  assert.ok(vault.exposes(`the key is ${key}`));
  assert.throws(() => vault.assertClean(`GRAPHYARD_PRINCIPALS=${token}`, 'the plan'), /Refusing to emit the plan/);
  assert.equal(vault.assertClean('nothing sensitive here', 'the plan'), 'nothing sensitive here');
  // A short value is not treated as a secret, so ordinary text is never over-redacted.
  vault.add('ab'); assert.equal(vault.scrub('ab cd'), 'ab cd');
  assert.equal(fingerprint(token).length, 12);
  assert.notEqual(fingerprint(token), fingerprint(`${token}x`));
});

test('the installation record round-trips without credentials and refuses a directory inside the repository', async () => {
  const home = await scratch();
  const root = await scratch();
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, 'package.json'), '{}');
  assert.throws(() => assertOutsideRepository(resolve(root, '.graphyard/install'), root), /inside the managed repository/);
  assert.throws(() => assertOutsideRepository(resolve(root), root), /inside the managed repository/);
  assertOutsideRepository(installDirectory('owner-project', home), root);

  const directory = installDirectory('owner-project', home);
  await prepareInstallDirectory(directory, root);
  const vault = new Vault();
  const principals = plannedPrincipals('owner-project');
  const tokens = await ensureTokens(directory, principals, vault);
  const now = new Date().toISOString();
  await writeInstallRecord(directory, {
    version: 1, installId: 'owner-project', repository: 'owner/project', provider: 'compose', baseBranch: 'main',
    reviewPolicy: 'github', domain: null, url: 'https://example.test',
    principals: principals.map(principal => ({ id: principal.id, role: principal.role, fingerprint: fingerprint(tokens.get(principal.id)!) })),
    github: null, reviewers: [], profiles: [], createdAt: now, updatedAt: now,
  }, vault);
  const record = await readInstallRecord(directory);
  assert.equal(record?.repository, 'owner/project');
  const raw = await readFile(join(directory, 'install.json'), 'utf8');
  for (const token of tokens.values()) assert.ok(!raw.includes(token));
  assert.equal((await stat(join(directory, 'install.json'))).mode & 0o777, 0o600);
  assert.equal(await readInstallRecord(join(directory, 'missing')), null);
});
