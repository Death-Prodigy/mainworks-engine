import { after } from 'node:test';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { patchEnv } from './helpers/env.js';
import { spawnHeadless } from '../src/headless-session.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { launchReview, saveReviewerProfile } from '../src/reviewer.js';
import { loggedOutAttention } from '../src/cli/master-status.js';
import { now, productReviewCoordinator, runGit, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3441: a reviewer account whose sessions fail on missing credentials is used once, then skipped,
// though it is on another provider than the implementer. Real child processes: a stub `muse` that
// exits 1 with muse's missing-credentials error, as muse does with no auth.json, and a stub `claude`
// that answers.

const reviewer = 'review-mixed-1';
let working: string, restoreEnv: (() => void) | undefined;

const fx = useProductReviewFixture('review-skips-broken', {
  files: { 'README.md': 'Named spec file.\n' },
  headFiles: { 'feature.ts': 'export const flag = "held";\n' },
  browserTool: false,
  registry: false,
  worktreeRoot: 'graphyard',
  criterionText: 'The flag reads held',
  proof: 'unit:works',
  file: 'feature.ts',
  fileStatus: 'added',
  async afterSetup(fx) {
    working = join(fx.scratch, 'claude-home');
    await mkdir(working); await writeFile(join(working, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'stub' } }));
    const bin = join(fx.scratch, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'muse'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
if (!process.argv.includes('Reply with the single word OK.')) appendFileSync(${JSON.stringify(join(fx.scratch, 'muse-runs'))}, 'run\\n');
console.error('missing meta credentials: run \`muse login\` or set META_API_KEY, or save credentials at ' + process.env.HOME + '/.config/muse/auth.json');
process.exit(1);
`, { mode: 0o755 });
    await writeFile(join(bin, 'claude'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(join(fx.scratch, 'answered'))}, (process.env.CLAUDE_CONFIG_DIR ?? '') + '\\n');
console.log('{"verdict": "APPROVE", "body": "Reviewed head ${fx.head} against base ${fx.base}. AC-1 met: feature.ts sets the flag.", "findings": []}');
`, { mode: 0o755 });
    restoreEnv = patchEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` });
    await fx.registry.mutate(productReviewCoordinator, 'apply', { runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude' || runtime.name === 'muse'),
      models: [{ name: 'opus', id: 'opus' }, { name: 'meta', id: 'meta-default' }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: fx.hostId, home: working } }, { name: 'muse', runtime: 'muse', model: 'meta', credential: { host: fx.hostId, home: null } }],
      roles: [{ name: 'reviewer', accounts: ['claude-a', 'muse'], concurrency: 4, policy: { args: ['--setting-sources', 'user'] } }], reason: 'a claude and a muse reviewer, muse without credentials' }, randomUUID());
    await saveReviewerProfile(fx.root, { name: 'reviewer-mixed', agentName: reviewer, kind: 'claude', agentArgs: ['--setting-sources', 'user'] });
  },
});
after(() => restoreEnv?.());

const insertReviewItem = (key: string) => fx.insert(key, fx.head, { lastAssignment: { runtime: 'claude' } as never });
const answered = async () => (await readFile(join(fx.scratch, 'answered'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
const account = async (name: string) => (await fx.registry.snapshot(fx.hostId)).accounts.find(entry => entry.name === name)!;
const museRuns = async () => (await readFile(join(fx.scratch, 'muse-runs'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;

test('e2e:review-skips-broken-account — a reviewer account whose sessions fail on missing credentials is used once, then skipped, the review completes on another account, and master status names the held account and reason', async () => {
  // The implementer ran on claude, so muse, on another provider, is chosen first; its session fails on missing credentials.
  const first = await insertReviewItem('GY-9401');
  const check = await launchReview(fx.root, first, 'reviewer-mixed', [], now(), { run: runGit, headless: spawnHeadless, requestId: 'broken-request-0' });
  assert.equal((await fx.settledRecord(check.review, 20_000)).verdict?.state, 'APPROVED', 'the review completed on another account');
  assert.equal(await museRuns(), 1, 'muse ran once');
  assert.deepEqual(await answered(), [working], 'claude-a answered');
  const held = await account('muse');
  assert.equal(held.eligible, false);
  assert.match(held.ineligible!, /^muse is not logged in: .*missing meta credentials: run `muse login`/);

  // The next review skips muse entirely.
  const second = await insertReviewItem('GY-9402');
  const next = await launchReview(fx.root, second, 'reviewer-mixed', [], now(), { run: runGit, headless: spawnHeadless, requestId: 'broken-request-1' });
  assert.equal((await fx.settledRecord(next.review, 20_000)).verdict?.state, 'APPROVED');
  assert.equal(await museRuns(), 1, 'muse is not picked again');
  assert.deepEqual(await answered(), [working, working]);

  // master status names the held account and why.
  const attention = loggedOutAttention(await fx.registry.snapshot(fx.hostId));
  assert.equal(attention.length, 1, JSON.stringify(attention));
  assert.equal(attention[0]!.subject, 'account muse');
  assert.match(attention[0]!.text, /muse is not logged in: .*missing meta credentials.* — skipped for reviewer$/);
});
