import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { api } from './helpers/api.js';
import type { Principal } from '../src/model.js';

// GY-1983: the loop deploys each new main itself (GY-1982), so the release-candidate pipeline —
// candidates, UAT, holds, soaks, seals, promotion and candidate reverts — is gone.

const admin: Principal = { id: 'removal-admin', role: 'admin', sessionKind: 'human' };
const credential = { ...admin, token: `removal-admin-${'r'.repeat(32)}` };
let url = '';
useTestStore('server-release-routes', { repository: 'owner/removed', credentials: [credential] }, ctx => { url = ctx.url; });

test('unit:retired-release-routes — `mainworks release` is no longer a command and /api/candidates answers 404', { timeout: 120_000 }, async () => {
  // No command is named release; giving up a lease is `unclaim GY-N EPOCH`.
  const { commands, renderHelp } = await import('../src/cli/index.js');
  assert.deepEqual(commands.filter(command => command.name === 'release'), []);
  assert.doesNotMatch(renderHelp(), /^ {2}release /m);

  for (const [method, path] of [['GET', 'candidates'], ['POST', 'candidates'], ['GET', 'candidates/20261018T000000Z'], ['POST', 'candidates/20261018T000000Z/promotion']]) {
    const response = await api(url, credential.token, path, { method, key: `removed-${method}-${path}`, ...(method === 'POST' ? { body: {} } : {}) });
    assert.equal(response.status, 404, `${method} /api/${path}`);
    assert.deepEqual(response.body, { error: 'Route not found' });
  }
});
