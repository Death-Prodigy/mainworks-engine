import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { save, type Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { SessionHandle } from '../src/model/sessions.js';
import type { DispatchRequest } from '../src/model/dispatch.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';

// GY-4353: review p90 is 37 minutes. Lead status splits each review into waiting for a reviewer (request to session
// start) and the reviewer running (start to verdict), with the three slowest reviews, from the recorded review sessions.
const adminToken = `operator-${'a'.repeat(32)}`;
const coordinatorToken = `coordinator-${'c'.repeat(32)}`;
let store: Store, engine: Engine, url: string;
useTestStore('review-time-split', { credentials: [{ id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken }, { id: 'master', role: 'coordinator', token: coordinatorToken }] }, ctx => {
  ({ store, engine, url } = ctx);
  ctx.engine.gitRunner = null;
});

const start = Date.parse('2026-11-29T08:00:00Z');
const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
const request = (id: string, minute: number): DispatchRequest => ({ id, kind: 'review', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: 1, pr: 1, provider: 'github',
  requestedAt: at(minute), reason: 'review the candidate', state: 'satisfied', resolvedAt: at(minute + 1), resolution: 'verdict' });
const handle = (id: string, kind: SessionHandle['kind'], runtime: string, startedAt: string, endedAt: string | null): SessionHandle => ({
  id, kind, principal: 'master', epoch: null, runtime, host: 'test-host', workspace: null, tab: null, pane: null, agentName: null, role: kind, head: 'a'.repeat(40),
  attach: null, transcript: null, subject: `${kind} session`, startedAt, updatedAt: endedAt ?? startedAt, endedAt, state: endedAt ? 'finished' : 'running', outcome: endedAt ? 'verdict posted' : null });

test('integration:review-time-split — lead status deliverySpeed shows review waiting and running medians and p90 and the three slowest reviews from recorded review sessions', { timeout: 120_000 }, async () => {
  const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
  // Four merged items, each reviewed once: waiting 2/4/6/8 minutes, running 10/20/30/40. GY-d still has a running
  // session, so the snapshot serves it whole; the others are settled and served as summaries.
  const reviews = [
    { title: 'a', wait: 2, run: 10, runtime: 'claude' },
    { title: 'b', wait: 4, run: 20, runtime: 'codex' },
    { title: 'c', wait: 6, run: 30, runtime: 'claude' },
    { title: 'd', wait: 8, run: 40, runtime: 'codex' },
  ];
  const keys: string[] = [];
  for (const [index, review] of reviews.entries()) {
    const item = await engine.execute(operator, 'create', null, { title: `Reviewed ${review.title}`, why: 'Measured review.', simplest: 'Review it.', type: 'feature', criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:smoke'] }] }, randomUUID());
    keys.push(item.key);
    const requested = index * 100, started = requested + review.wait, ended = started + review.run, merged = ended + 5;
    const id = `review-${index}`;
    const sessions = [handle(id, 'review', review.runtime, at(started), at(ended))];
    // GY-a also has a post-merge review, started after its merge: not part of the time to merge.
    if (index === 0) sessions.push(handle('post-merge-0', 'review', 'claude', at(merged + 10), at(merged + 200)));
    if (index === 3) sessions.push(handle('worker:1', 'implementation', 'claude', at(requested - 30), null));
    const history = [request(id, requested), ...(index === 0 ? [request('post-merge-0', merged + 1)] : [])];
    const done = { ...item, stage: 'done' as const, delivery: { mergedAt: at(merged), mergeSha: 'd'.repeat(40), authorizationRevision: 1 },
      autoDispatch: { review: null, producers: [], history }, sessions };
    await store.transaction((db, now) => save(db, done as typeof item, operator.id, 'fixture', now));
  }

  const directory = await temporaryDirectory('review-time-split');
  const config = masterConfigSchema.parse({ version: 1, url, repository: 'owner/project', credentialFile: join(directory, 'coordinator.token'), cliPath: '/bin/graphyard', hostId: 'test-host', baseBranch: 'main',
    githubAppId: 1234, masterAgentName: 'master', workers: [], run: { masterHeartbeatMinutes: 240 } });
  const { root } = await gitRepo({ label: 'review-time-split-root' });
  const masterApi = (path: string) => apiOk(url, coordinatorToken, path, { headers: { 'X-Mainworks-Command': 'master status' }, signal: AbortSignal.timeout(60_000) });
  const snapshot = await masterApi('work-snapshot');
  assert.equal(snapshot.work.filter((work: { summary?: boolean }) => work.summary).length, 3, 'three of the merged items are served as summaries');

  const status = await masterStatusReport(root, config, masterApi, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  const review = status.deliverySpeed.stages.review as Record<string, unknown>;
  assert.deepEqual(review.waiting, { median: 4, p90: 8, samples: 4 });
  assert.deepEqual(review.running, { median: 20, p90: 40, samples: 4 });
  assert.deepEqual(review.slowest, [
    { key: keys[3], runtime: 'codex', minutes: 40 },
    { key: keys[2], runtime: 'claude', minutes: 30 },
    { key: keys[1], runtime: 'codex', minutes: 20 },
  ]);
});
