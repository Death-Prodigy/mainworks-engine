import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectExhaustion, parseResetTime, providerLimit } from '../src/model/capacity.js';

// GY-4196: Codex's live notice named an ordinal date — "try again at Dec 1st, 2026 4:19 AM" — which the
// month-day match did not read (`1st` is no day), so the reset fell to today's clock time and the loop
// retried a spent account two days early. The plain, slashed and zoned forms read as before.

/** Codex's notice, as the session printed it. */
const codexNotice = "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 1st, 2026 4:19 AM.";
/** The fixed clock the parsers are handed (GY-1694): the 2026-11-29T02:51Z incident, two days before its reset. */
const now = Date.parse('2026-11-29T02:51:00Z');
/** A wall clock in the host's zone, whatever the host runs in. */
const hostTime = (month: number, day: number, hours: number, minutes: number) => new Date(2026, month, day, hours, minutes).toISOString();

test('unit:reset-ordinal-date — a reset naming an ordinal date with its year is that day in host time, and the plain, slashed and zoned forms read as before', () => {
  assert.equal(parseResetTime(codexNotice, now), hostTime(11, 1, 4, 19), 'Dec 1st, 2026 4:19 AM is Dec 1, not Nov 29');
  assert.equal(detectExhaustion(`${codexNotice}\n`, now)?.resetsAt, hostTime(11, 1, 4, 19), 'the stopped-session judge reads the same reset');
  assert.equal(providerLimit(codexNotice, now)?.resetsAt, hostTime(11, 1, 4, 19), 'the headless error path reads the same reset');
  assert.equal(parseResetTime('try again at Dec 1, 4:19 AM', now), hostTime(11, 1, 4, 19), 'a plain month-day');
  assert.equal(parseResetTime('try again at 12/1 4:19 AM', now), hostTime(11, 1, 4, 19), 'a slashed month-day');
  assert.equal(parseResetTime('resets 1:30am (America/Los_Angeles)', now), '2026-11-29T09:30:00.000Z', 'a zoned clock time');
});
