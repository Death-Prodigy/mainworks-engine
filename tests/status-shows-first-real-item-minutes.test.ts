import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { Store } from '../src/store.js';
import { forgetFlow } from '../src/server/flow.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { onboardingBranch, onboardingWorkRequest } from '../src/model/onboarding-work.js';
import type { Principal } from '../src/model.js';
import { apiOk } from './helpers/api.js';
import { FlowLine } from '../web/pages/work.js';

// GY-4484: lead status shows each project's minutes from onboarding finishing to its first merged
// real item (other than the onboarding change), or that none has merged yet, computed from already
// recorded events with no new recording.
const admin: Principal = { id: 'operator', role: 'admin' };
const adminToken = `operator-${'r'.repeat(32)}`;
const coordinatorToken = `coordinator-${'r'.repeat(32)}`;
const repository = 'owner/first-real-project';
let store: Store, url: string, repoRoot: string;

useTestStore('status-shows-first-real-item-minutes', { repository, credentials: [{ ...admin, token: adminToken }, { id: 'master', role: 'coordinator', token: coordinatorToken }] }, async ctx => {
  ({ store, url } = ctx);
  ({ root: repoRoot } = await gitRepo({ label: 'first-real-item-repo', files: { 'base.txt': 'base\n' }, message: 'add base.txt' }));
});

const call = (token: string, path: string, body?: unknown) => apiOk(url, token, path, { body, signal: AbortSignal.timeout(30_000) });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function report() {
  const directory = await temporaryDirectory('first-real-item-cfg');
  const config = masterConfigSchema.parse({ version: 1, url, repository, credentialFile: join(directory, 'coordinator.token'), cliPath: '/bin/graphyard', hostId: 'test-host', baseBranch: 'main',
    githubAppId: 1234, masterAgentName: 'master', workers: [], run: { masterHeartbeatMinutes: 240 } });
  return masterStatusReport(repoRoot, config, (path: string) => call(coordinatorToken, path), async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${git(repoRoot, 'rev-parse', 'HEAD')}\n`);
}

async function markMerged(id: string, mergedAt: string, extra: Record<string, unknown> = {}) {
  await store.pool.query('UPDATE work_items SET document = document || $2::jsonb WHERE id=$1', [id, JSON.stringify({
    stage: 'done', stageEnteredAt: mergedAt, delivery: { mergedAt, mergeSha: 'b'.repeat(40), authorizationRevision: 1 },
    nextAction: null, queue: null, lease: null, actionQueue: { actions: [] }, sessions: [], ...extra })]);
}

test('integration:status-shows-first-real-item-minutes — lead status shows minutes from onboarding to the first merged real item, not the one-line onboarding change', async () => {
  // Project connected 90 minutes ago.
  await store.pool.query('UPDATE graphyard_schema SET applied_at = $1', [ago(90)]);

  // The one-line onboarding change merged 88 minutes ago (2 minutes after connection).
  const onboardingMergedAt = ago(88);
  const onboardingItem = await call(adminToken, 'work', onboardingWorkRequest('a'.repeat(40), ['test'], 'served-head'));
  await markMerged(onboardingItem.id, onboardingMergedAt, {
    workspaces: [{ epoch: 1, host: 'test-host', path: repoRoot, branch: onboardingBranch }],
    candidate: { sha: 'a'.repeat(40), baseSha: '0'.repeat(40), branch: onboardingBranch, epoch: 1, submittedAt: onboardingMergedAt },
  });

  // Before any real item merges, lead status shows the onboarding change time and that no real item has merged yet.
  forgetFlow(store);
  const beforeReal = await report();
  assert.ok(beforeReal.flow, `flow is shown (${beforeReal.flowError})`);
  const [onlyOnboarding] = beforeReal.flow.onboarding;
  assert.equal(onlyOnboarding.repository, repository);
  assert.equal(onlyOnboarding.waiting, false);
  assert.ok(Math.abs(onlyOnboarding.minutes - 2) <= 1, `expected ~2 min onboarding change, got ${onlyOnboarding.minutes}`);
  assert.equal(onlyOnboarding.firstRealMergeAt, null, 'no real item has merged yet');
  assert.equal(onlyOnboarding.firstRealMinutes, null, 'no real-item minutes before a real item merges');

  const waitingRealHtml = renderToStaticMarkup(createElement(FlowLine, { flow: await call(adminToken, 'flow') }));
  assert.match(waitingRealHtml, /owner\/first-real-project: 2 min from connection to first merge · no real item merged yet/);

  // A real item merges 80 minutes ago (8 minutes after onboarding finished at 88 minutes ago).
  // A second real item merges 40 minutes ago and must not replace the first real item's time.
  const firstRealMergedAt = ago(80);
  const firstReal = await call(adminToken, 'work', { title: 'Add real feature', why: 'Users need the feature.', simplest: 'Add the handler.', type: 'feature', criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:fixture'] }] });
  await markMerged(firstReal.id, firstRealMergedAt);

  const secondReal = await call(adminToken, 'work', { title: 'Add second real feature', why: 'More work.', simplest: 'Second handler.', type: 'feature', criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:fixture'] }] });
  await markMerged(secondReal.id, ago(40));

  forgetFlow(store);
  const afterReal = await report();
  assert.ok(afterReal.flow, `flow is shown (${afterReal.flowError})`);
  const [withReal] = afterReal.flow.onboarding;
  assert.equal(withReal.repository, repository);
  assert.ok(Math.abs(withReal.minutes - 2) <= 1, `onboarding time stays ~2 min, got ${withReal.minutes}`);
  assert.equal(withReal.firstRealMergeAt, firstRealMergedAt, 'firstRealMergeAt is the first real item, not the onboarding change or second item');
  assert.ok(withReal.firstRealMinutes !== null && Math.abs(withReal.firstRealMinutes - 8) <= 1,
    `expected ~8 min from onboarding finishing to first real item, got ${withReal.firstRealMinutes}`);

  const flow = await call(adminToken, 'flow');
  assert.deepEqual(afterReal.flow.onboarding, flow.onboarding, 'lead status flow matches /api/flow');
  const html = renderToStaticMarkup(createElement(FlowLine, { flow }));
  assert.match(html, /owner\/first-real-project: 2 min from connection to first merge · 8 min to first real item/);
});
