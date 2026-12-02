import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { routineEventKinds } from '../src/events-history.js';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';

// GY-4596: a review's findings could be read only from the attention lines that pass. A
// `review.verdict` row stores its verdict at the top of its payload, so `events --payload details`,
// which reads the `details` every other kind keeps, answered null for it. The details read now
// returns the stored verdict — its event, the reviewed head and its body — and no other kind changes.

const H = 'a'.repeat(40), B = 'b'.repeat(40);
const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const tokenOf = (principal: Principal) => `${principal.id}-token-${'x'.repeat(32)}`;
const hashOf = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const freshToken = () => randomBytes(32).toString('hex');
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
let store: Store, url: string;
useTestStore('review-verdict-details-readable', { credentials: [admin, coordinator].map(principal => ({ ...principal, token: tokenOf(principal) })) }, ctx => { ({ store, url } = ctx); });

/** A submitted head the control plane observed, waiting for its review. */
function item(key: string): Work {
  const candidate = { sha: H, baseSha: B, pr: 7, branch: 'graphyard/gy-7-1', author: 'graphyard-claude-1' }, at = new Date().toISOString();
  return workFixture({ id: randomUUID(), key, title: `Item ${key}`, stage: 'review', revision: 3, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1, candidate, submission: { epoch: 1, pr: 7 },
    workspaces: [{ host: 'h', path: '/w', branch: 'graphyard/gy-7-1', epoch: 1, owner: 'graphyard-claude-1' }], gates: [], implementers: ['graphyard-claude-1'],
    observation: observationFixture(candidate, { source: 'control-plane', protected: false, files: ['src/feature.ts'],
      scopeFiles: [{ path: 'src/feature.ts', status: 'modified', sha: createHash('sha1').update('src/feature.ts').digest('hex'), additions: 1, deletions: 0, binary: false }] }) });
}
const insert = async (work: Work) => { await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]); return work; };

/** The command a person or an agent runs, against this server and with no ambient Mainworks setting. */
async function cli(...args: string[]) {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GRAPHYARD|MAINWORKS)_/.test(name)));
  const { stdout } = await promisify(execFile)(process.execPath, [launcher, 'events', ...args], {
    cwd: await temporaryDirectory('events-cli'), env: { ...environment, GRAPHYARD_URL: url, GRAPHYARD_TOKEN: tokenOf(admin) }, maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout);
}

test('integration:review-verdict-details-readable — events GY-N --kind review.verdict --payload details returns, for each verdict, its event, the reviewed head and the body as recorded through the verdict route; every other kind keeps the details it always returned', async () => {
  const work = await insert(item('GY-4596'));
  const changes = 'AC-1 unmet.\nBLOCKING: src/feature.ts:12 — the flag is never read\nResolved threads: none\nFollow-up threads: none\nOverridden threads: none';
  const approval = `Reviewed head ${H} against merge base ${B}. AC-1 met.\nResolved threads: none\nFollow-up threads: none\nOverridden threads: none`;
  // Two verdicts on the same head through the plane's verdict route: a change request, then an approval after a relaunch.
  for (const verdict of [{ event: 'REQUEST_CHANGES', body: changes }, { event: 'APPROVE', body: approval }]) {
    const token = freshToken();
    await apiOk(url, tokenOf(coordinator), `work/${work.id}/review-launch`, { body: { reviewer: 'review-claude-1', head: H, baseTip: B, tokenHash: hashOf(token), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } });
    assert.equal((await apiOk(url, token, `work/${work.id}/review-verdict`, { body: { ...verdict, sha: H, token } })).recorded, true);
  }

  // The command: every verdict as it was recorded, newest first as the ledger reads.
  const page = await cli(work.key, '--kind', 'review.verdict', '--payload', 'details');
  assert.deepEqual(page.events.map((event: any) => [event.kind, event.actor, event.details]), [
    ['review.verdict', 'review-claude-1', { event: 'APPROVE', sha: H, body: approval }],
    ['review.verdict', 'review-claude-1', { event: 'REQUEST_CHANGES', sha: H, body: changes }],
  ]);
  assert.equal(page.page.returned, 2);

  // Other kinds are unchanged: each row answers with the `details` its own payload holds, null where it keeps none.
  const stored = (await store.pool.query('SELECT seq, kind, payload FROM events WHERE work_id=$1 AND kind <> ALL($2::text[]) ORDER BY seq', [work.id, [...routineEventKinds]])).rows;
  const read = await apiOk(url, tokenOf(admin), `events?work=${work.id}&payload=details&order=asc&limit=1000`);
  assert.deepEqual(read.map((row: any) => [row.seq, row.kind]), stored.map(row => [String(row.seq), row.kind]));
  assert.deepEqual(read.filter((row: any) => row.kind === 'review.verdict').map((row: any) => row.details), [{ event: 'REQUEST_CHANGES', sha: H, body: changes }, { event: 'APPROVE', sha: H, body: approval }]);
  for (const [index, row] of read.entries()) {
    if (row.kind === 'review.verdict') continue;
    assert.deepEqual(row.details, stored[index].payload.details ?? null, `${row.kind} ${row.seq}`);
  }
});
