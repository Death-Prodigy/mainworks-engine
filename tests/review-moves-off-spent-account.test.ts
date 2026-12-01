import { after } from 'node:test';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { patchEnv } from './helpers/env.js';
import { until } from './helpers/until.js';
import { spawnHeadless } from '../src/headless-session.js';
import { loadMasterConfig } from '../src/master/config.js';
import { type MasterConfig } from '../src/master/profiles.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { apiOk } from './helpers/api.js';
import { now, productReviewCoordinator, productReviewCoordinatorToken, runGit, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3748 AC-2: marks the first reviewer account exhausted after its launch was requested
// and asserts another account posts the verdict within the case.

let homeA: string, homeB: string, restoreEnv: (() => void) | undefined;

const fx = useProductReviewFixture('review-moves-off-spent', {
  files: { 'README.md': 'Spec.\n' },
  headFiles: { 'feature.ts': 'export const moved = true;\n' },
  browserTool: false,
  registry: false,
  worktreeRoot: 'graphyard',
  criterionText: 'feature.ts exports moved',
  proof: 'unit:works',
  file: 'feature.ts',
  fileStatus: 'added',
  async afterSetup(fx) {
    homeA = join(fx.scratch, 'claude-a');
    homeB = join(fx.scratch, 'claude-b');
    await mkdir(homeA); await writeFile(join(homeA, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'stub-a' } }));
    await mkdir(homeB); await writeFile(join(homeB, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'stub-b' } }));
    const bin = join(fx.scratch, 'bin');
    await mkdir(bin);
    // Stub claude: homeA is exhausted (refuses with usage limit); homeB answers with a valid review verdict JSON.
    await writeFile(join(bin, 'claude'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const dir = process.env.CLAUDE_CONFIG_DIR || '';
if (dir === ${JSON.stringify(homeA)}) {
  console.error('Usage limit reached; resets at ' + new Date(Date.now() + 3_600_000).toISOString());
  process.exit(1);
}
if (process.argv.includes('Reply with the single word OK.')) {
  console.log('OK');
  process.exit(0);
}
appendFileSync(${JSON.stringify(join(fx.scratch, 'ran'))}, dir + '\\n');
console.log(JSON.stringify({
  verdict: 'APPROVE',
  body: 'Reviewed head ${fx.head} against base ${fx.base}. AC-1 met: feature.ts exports moved.',
  findings: [],
}));
`, { mode: 0o755 });
    restoreEnv = patchEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` });
    await fx.registry.mutate(productReviewCoordinator, 'apply', {
      runtimes: proposedRuntimes.filter(r => r.name === 'claude'),
      models: [{ name: 'opus', id: 'opus', provider: 'anthropic' }],
      accounts: [
        { name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: fx.hostId, home: homeA } },
        { name: 'claude-b', runtime: 'claude', model: 'opus', credential: { host: fx.hostId, home: homeB } },
      ],
      roles: [{ name: 'reviewer', accounts: ['claude-a', 'claude-b'], concurrency: 4, policy: { args: ['--setting-sources', 'user'] } }],
      reason: 'two claude reviewers',
    }, randomUUID());
    // Profile named after claude-a — launch must still follow the registry's reviewer role and skip exhausted claude-a.
    await saveReviewerProfile(fx.root, { name: 'review-claude-a', agentName: 'review-claude-a', kind: 'claude', agentArgs: ['--setting-sources', 'user'] });
  },
});

after(() => restoreEnv?.());

test('e2e:review-moves-off-spent-account — marks first reviewer exhausted after launch was requested and asserts another account posts the verdict', async () => {
  const at = now();
  const work = await fx.insert('GY-9601', fx.head, {
    type: 'bug',
    autoDispatch: {
      review: { id: 'req-9601', kind: 'review', provider: 'github', pr: 7, sha: fx.head, baseSha: fx.base, policyRevision: 1, state: 'requested', requestedAt: at, reason: 'review required' },
      producers: [], history: [],
    },
  });

  // After the review launch is requested, mark the first reviewer account (claude-a) exhausted until later.
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  await fx.registry.mutate(productReviewCoordinator, 'account.quota', {
    name: 'claude-a', quota: { state: 'exhausted', resetsAt }, reason: 'weekly limit reached',
  }, randomUUID());

  const config = await loadMasterConfig(fx.root) as MasterConfig;
  const mutate = (path: string, body: unknown) => apiOk(fx.url, productReviewCoordinatorToken, path, { body });
  const baseEffects = dispatchEffects(fx.root, () => config, {
    snapshot: async () => ({ work: [await fx.stored(work.id)], now: now() }),
    mutate, run: runGit, headless: spawnHeadless,
  });
  const effects = {
    ...baseEffects,
    inventory: async () => ({ available: true, agents: [], panes: [], sessions: [] }),
    agents: async () => [],
  };
  const cursor = emptyDispatchCursor(config);
  const tick = await runDispatchTick(config, cursor, effects, Date.now);
  assert.equal(tick.launched.length, 1, `expected review to launch: ${JSON.stringify(tick)}`);

  // Wait for the headless reviewer to finish and post its verdict.
  const record = await until(async () => {
    const entry = (await readReviewLedger(fx.root)).reviews.find(r => r.key === 'GY-9601');
    return entry && !liveRun(entry.agentName) && (entry.verdict || entry.state !== 'pending') ? entry : null;
  }, 'review of GY-9601 settles', 20_000, 50);
  assert.equal(record?.verdict?.state, 'APPROVED', 'the review verdict is posted');
  const ran = (await readFile(join(fx.scratch, 'ran'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  assert.deepEqual(ran, [homeB], 'claude-a never ran; claude-b ran and posted the verdict');
  const updated = await fx.stored(work.id);
  assert.equal(updated.reviewLaunch?.verdict?.state, 'APPROVED', 'control plane recorded the verdict');
});
