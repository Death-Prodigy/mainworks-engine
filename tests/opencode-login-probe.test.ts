import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { opencodeFixture, opencodeHome } from './helpers/opencode-fixture.js';
import { patchEnv } from './helpers/env.js';
import { checkAgentEnvironment } from '../src/master/environments.js';
import { opencodeAuthList } from '../src/master/runtimes.js';
const { root: scratch, stub, env } = await opencodeFixture('opencode-login-probe');
const calls = join(scratch, 'calls');
await stub(`#!/bin/sh
[ "$2" = --help ] && { echo '  --standalone  Run with a private server'; exit 0; }
echo "$* XDG_DATA_HOME=$XDG_DATA_HOME" >> ${JSON.stringify(calls)}
if [ -e "$XDG_DATA_HOME/opencode/taken" ]; then echo 'Z.AI Coding Plan  API key  stored'; else echo 'No authenticated integrations'; fi
`);
after(patchEnv({ ...env }));
const probe = { quota: false, cacheMs: 0, opencodeAuth: opencodeAuthList };
test('integration:opencode-login-probe — an auth.json OpenCode lists no provider for reads as not logged in, with a plain reason', async () => {
  const directory = await opencodeHome('opencode-a', scratch, false);
  const health = await checkAgentEnvironment({ name: 'opencode-a', kind: 'opencode', home: directory, plan: 'zai', declaredPlan: 'zai' }, probe);
  assert.equal(health.loggedIn, false);
  assert.equal(health.reason, 'opencode-a is not logged in: opencode auth list shows no authenticated provider');
  assert.match(health.login ?? '', /opencode auth login/);
  assert.match(await readFile(calls, 'utf8'), new RegExp(`^auth list --standalone XDG_DATA_HOME=${directory}$`, 'm'), 'the runtime is asked, standalone, under the account\'s own data home');
});

test('integration:opencode-login-probe — an account OpenCode lists an authenticated provider for is logged in', async () => {
  const directory = await opencodeHome('opencode-b', scratch, true);
  const health = await checkAgentEnvironment({ name: 'opencode-b', kind: 'opencode', home: directory, plan: 'zai', declaredPlan: 'zai' }, probe);
  assert.equal(health.loggedIn, true);
  assert.equal(health.reason, null);
});

test('integration:opencode-login-probe — an OpenCode that cannot answer leaves the account not logged in, naming the failure', async () => {
  const directory = await opencodeHome('opencode-c', scratch, true);
  const health = await checkAgentEnvironment({ name: 'opencode-c', kind: 'opencode', home: directory, plan: 'zai', declaredPlan: 'zai' }, { ...probe, opencodeAuth: async () => { throw new Error('spawn opencode ENOENT'); } });
  assert.equal(health.loggedIn, false);
  assert.equal(health.reason, 'opencode-c is not logged in: opencode auth list failed: spawn opencode ENOENT');
});
