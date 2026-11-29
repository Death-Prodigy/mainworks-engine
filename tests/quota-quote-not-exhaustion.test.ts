import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { headlessWorkers, type HeadlessWorkers } from './helpers/headless-workers.js';

// GY-3457: claude-a was held as exhausted only because its final message quoted claude-c's limit text.
// An exhaustion is read from the runtime's own exit signal, never from text a session printed in its work.
// Four balanced fixtures (bridge off, distinct agent names) run the five dispatches concurrently, and
// the fallback codex stub submits at once instead of holding the 5 s startup observation open.
const claudeLimit = 'Switch to another model, or manage usage credits at https://claude.ai/settings/usage';
const zaiLimit = 'Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-20 12:49:15';
const zaiBody = JSON.stringify({ error: { code: '1310', message: zaiLimit } });
const quotaEvent = JSON.stringify({ type: 'error', sessionID: 'ses_quote', error: { type: 'provider.quota', message: zaiLimit, status: 429, response: { body: zaiBody } } });

const held = async (workers: HeadlessWorkers, account: string) => (await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === account)?.eligible === false;

describe('quota-quote-not-exhaustion', { concurrency: 4 }, () => {
  describe('quoted limit text', { concurrency: 1 }, () => {
    let workers: HeadlessWorkers;
    before(async () => { workers = await headlessWorkers('qq-quoted', 120, 'qq-quoted', false); });
    after(async () => { await workers.stop(); });
    for (const [kind, name, quoted, key] of [
      // The final assistant message quotes another account's limit text, and the run succeeds.
      ['claude', 'claude-a', { result: `claude-c's session ended on this, so I moved its work here:\n${claudeLimit}`, exit: 0 }, 'GY-9680'],
      // The worker's tool printed the Z.AI 1310 text from a fixture, and the run succeeds.
      ['opencode', 'opencode-a', { printed: `| bash  cat tests/fixtures/zai-quota.txt\n${zaiLimit}\n${zaiBody}`, exit: 0 }, 'GY-9681'],
    ] as const) test(`integration:quota-quote-not-exhaustion — a ${kind} session that quotes limit text and exits 0 leaves its account available`, async () => {
      // The account's live check fails too (the stub repeats the quoted text), so only the detection decides the hold.
      await workers.configure([{ name, kind, ...quoted }]);
      const work = await workers.readyItem(key);
      const launched = await workers.dispatch(work);
      assert.equal(launched.runtime, kind, 'the run stays on its own account');
      assert.equal(launched.epoch, 1);
      const item = await workers.stored(work.id);
      assert.equal(item.capacity?.exhaustions?.length ?? 0, 0, 'no exhaustion is recorded');
      assert.equal(await held(workers, name), false, 'the account stays eligible');
    });
  });

  for (const [kind, name, ending, key] of [
    ['claude', 'claude-a', { result: claudeLimit }, 'GY-9682'],
    ['opencode', 'opencode-a', { printed: quotaEvent, exit: 0 }, 'GY-9683'],
    ['pi', 'pi-a', { printed: `Error: 429: ${JSON.stringify({ code: '1310', message: zaiLimit })}\nRetry failed after 3 attempts` }, 'GY-9684'],
  ] as const) test(`integration:quota-quote-not-exhaustion — a ${kind} session that ends on its own limit exit holds its account`, async () => {
    const workers = await headlessWorkers(`qq-limit-${kind}`, 120, `qq-limit-${kind}`, false);
    try {
      const next = `${name}-next`;
      await workers.configure([{ name, kind, ...ending }, { name: next, kind: 'codex' }]);
      const work = await workers.readyItem(key);
      const launched = await workers.dispatch(work);
      assert.equal(launched.runtime, 'codex', 'the work moves to the next account');
      const item = await workers.stored(work.id);
      assert.equal(item.capacity?.exhaustions?.find(entry => entry.epoch === 1)?.account, name, 'the session\'s own account is recorded exhausted');
      assert.equal(await held(workers, name), true, 'the account is held');
      await workers.submitted(work.id, 2);
    } finally { await workers.stop(); }
  });
});
