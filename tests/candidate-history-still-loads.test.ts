import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { daemonStateSchema } from '../src/daemon/state.js';
import type { Store } from '../src/store.js';
import type { Principal } from '../src/model.js';

// GY-1983 removed the release-candidate drive without a migration: a cursor it wrote, and the
// candidate events it recorded, still load. GY-3006 removed the promotion reader: the event is
// history on the ledger, and no environment reads as expected from it any more.

const admin: Principal = { id: 'history-admin', role: 'admin', sessionKind: 'human' };
const credential = { ...admin, token: `history-admin-${'h'.repeat(32)}` };
const sha = 'a'.repeat(40), promoted = 'b'.repeat(40);
let store: Store, url = '';
useTestStore('candidate-history-still-loads', { repository: 'owner/history', credentials: [credential] }, ctx => { ({ store, url } = ctx); });

test('unit:candidate-history-still-loads — a cursor carrying the removed candidate, soak, seal-check, dispatch and run fields still loads; a retired candidate promotion event is history no read acts on', { timeout: 120_000 }, async () => {
  const promotion = {
    checkedAt: '2026-10-18T00:00:00.000Z', mainSha: sha, promotedSha: promoted, promotedAt: '2026-10-17T23:00:00.000Z', behind: 2,
    ledgerReadAt: '2026-10-17T23:59:00.000Z', inFlight: true, runsReadAt: '2026-10-17T23:59:00.000Z', dispatchedAt: '2026-10-17T23:50:00.000Z', lastDispatchAt: '2026-10-17T23:50:00.000Z',
    cutSha: sha, candidateAtDispatch: '20261017T235000Z', nextDueAt: '2026-10-18T00:10:00.000Z', reason: null,
    candidates: [{ id: '20261017T235000Z', sha, cutAt: '2026-10-17T23:50:00.000Z', prs: 2, queued: 0, soak: { result: 'passed', at: '2026-10-18T00:00:00.000Z', run: null },
      sealCheck: { mayseal: true, role: 'operator-agent', needed: [], at: '2026-10-17T23:55:00.000Z', secret: 'GRAPHYARD_RELEASE_TOKEN', environment: 'uat' } }],
    sealChecks: [{ id: '20261017T235000Z' }], sealChecksReadAt: '2026-10-17T23:59:00.000Z',
    soaks: [{ sha, status: 'completed', conclusion: 'success', createdAt: '2026-10-17T23:51:00.000Z', url: null }], soaksReadAt: '2026-10-17T23:59:00.000Z',
  };
  const cursor = daemonStateSchema.parse({ version: 1, url: 'http://127.0.0.1:4310', repository: 'owner/history', promotion,
    mainWatch: { checkedAt: '2026-10-18T00:00:00.000Z', tip: sha, unknown: [], frozen: { sha, since: '2026-10-17T00:00:00.000Z' } } });
  assert.ok(!('promotion' in cursor) && !('mainWatch' in cursor), 'the retired promotion reading and main watch load and are stripped');

  await store.pool.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', ['graphyard-coordinator', 'release.candidate.promotion',
    JSON.stringify({ candidate: '20261017T235000Z', promotion: { environment: 'production', releaseId: 'release-1', sourceSha: sha, artifact: `sha256:${'c'.repeat(64)}`, at: '2026-10-17T23:58:00.000Z', by: 'graphyard-coordinator' } })]);
  const response = await fetch(`${url}/api/delivery`, { headers: { Authorization: `Bearer ${credential.token}` } });
  assert.equal(response.status, 200);
  const { environments } = await response.json() as { environments: { environmentId: string }[] };
  assert.equal(environments.find(entry => entry.environmentId === 'production'), undefined, 'the retired promotion selects no environment');
});
