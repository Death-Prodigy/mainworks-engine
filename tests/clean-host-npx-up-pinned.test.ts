import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { defaultChildRun } from '../src/child-runner.js';
import { publishVerified } from '../src/publish-verified.js';
import { publishedVersion } from '../src/release.js';
import { upSteps } from '../src/up.js';
import { dependencyMap, repositoryRoot, selectAffected } from '../scripts/ci-tests.mjs';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';

// GY-4142: GY-4123 added 'dependencies' to upSteps before 'accounts', breaking
// tests/clean-host-npx-up.test.ts which hardcoded the pre-GY-4123 6-step list and did not
// import upSteps from src/up.ts (so affected-test selection skipped it when upSteps changed).
test('unit:clean-host-npx-up-pinned — clean-host-npx-up derives its expected completed steps from upSteps and is selected when upSteps changes', () => {
  const source = readFileSync(new URL('./clean-host-npx-up.test.ts', import.meta.url), 'utf8');
  assert.ok(upSteps.includes('dependencies'), 'upSteps includes dependencies before accounts');
  assert.ok(upSteps.indexOf('dependencies') < upSteps.indexOf('accounts'));
  assert.match(source, /import\s*\{[^}]*\bupSteps\b[^}]*\}\s*from\s*['"]\.\.\/src\/up\.js['"]/, 'clean-host-npx-up imports upSteps from src/up.js');
  assert.match(source, /assert\.deepEqual\(result\.completed,\s*upSteps\.slice\(0,\s*upSteps\.indexOf\('accounts'\)\)/, 'clean-host-npx-up asserts all upSteps before accounts');

  const files = ['tests/clean-host-npx-up.test.ts'];
  const selection = selectAffected(['src/up.ts'], dependencyMap(repositoryRoot, files), files, new Map([['src/up.ts', new Set(['upSteps'])]]));
  assert.ok(selection.files.includes('tests/clean-host-npx-up.test.ts'), `changing upSteps selects clean-host-npx-up.test.ts: ${selection.files.join(', ')}`);
});

// GY-4590: clean-host-npx-up failed when its generated commit SHA started with 12 all-digit hex
// characters beginning with 0 (071609999235): SemVer 2.0.0 forbids leading zeros on numeric
// prerelease identifiers, so npm publish normalized 2026.12.2-071609999235 to 2026.12.2-71609999235
// while publishVerified returned the unnormalized string.
test('unit:clean-host-npx-up-pinned — publishVerified emits canonical SemVer when a 12-char commit SHA is all digits with a leading zero', async () => {
  const { root } = await gitRepo({ label: 'clean-host-npx-up-pinned' });
  await mkdir(join(root, 'bin'));
  await writeFile(join(root, 'bin', 'graphyard.mjs'), '#!/usr/bin/env node\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@cryptob1/graphyard', version: '0.1.0', private: true, type: 'module', description: 'd', license: 'Apache-2.0', bin: { mainworks: './bin/graphyard.mjs' } }));
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_COMMITTER_DATE: '2026-12-02T02:34:00Z' };
  execFileSync('git', ['add', '.'], { cwd: root, env: gitEnv });
  execFileSync('git', ['commit', '-q', '-m', 'verified'], { cwd: root, env: gitEnv });

  const packages = new Map<string, any>();
  const { url } = await listen(async (request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.method === 'PUT') {
      const put = JSON.parse(Buffer.concat(chunks).toString());
      packages.set(put.name, put);
      return response.writeHead(201, { 'content-type': 'application/json' }).end('{}');
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  }, { after });

  const injectedCommit = `071609999235${'a'.repeat(28)}`;
  const outcome = await publishVerified(injectedCommit, {
    root,
    env: { ...process.env, NPM_TOKEN: 'stand-in', GITHUB_TOKEN: 'stand-in', npm_config_registry: `${url}/` },
    run: (command, args, options) => {
      if (command === 'sh' || command === 'docker') return '';
      if (command === 'git') return defaultChildRun(command, args.map(arg => arg === injectedCommit ? 'HEAD' : arg), options);
      return defaultChildRun(command, args, options);
    },
  });
  assert.equal(packages.get('@cryptob1/graphyard')['dist-tags'].latest, outcome.version);

  const day = new Date('2026-12-02T02:34:00Z');
  assert.equal(publishedVersion(`071609999235${'a'.repeat(28)}`, day), '2026.12.2-71609999235');
  assert.equal(publishedVersion(`000000000000${'a'.repeat(28)}`, day), '2026.12.2-0');
  assert.equal(publishedVersion(`07160999923a${'0'.repeat(28)}`, day), '2026.12.2-07160999923a', 'alphanumeric prerelease keeps leading zero');
  assert.equal(publishedVersion(`123456789012${'a'.repeat(28)}`, day), '2026.12.2-123456789012', 'numeric prerelease without leading zero is unchanged');
});
