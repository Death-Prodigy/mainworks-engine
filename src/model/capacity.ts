import type { z } from 'zod';
import type { partialWorkSchema, exhaustionReportSchema, capacityAccountSchema } from '../model-boundary/capacity.js';
// Provider capacity (GY-89/68/182): pre-launch quota checks, mid-session limit notices, fleet-wide
// holds, and per-role spent marks when every account is spent. Neither delays a different role.

/** Roles launched into session slots. */
export const capacityRoles = ['worker', 'reviewer', 'producer'] as const;
/** Every active role can exhaust provider quota. */
export const quotaRoles = [...capacityRoles, 'master', 'caretaker'] as const;
export type CapacityRole = typeof quotaRoles[number];

/** What a session's own output says about its provider quota. */
export interface ExhaustionSignal {
  reason: string;
  /** Reset instant, or null when the notice names no time Mainworks can read. */
  resetsAt: string | null;
}

// Short-line provider banners only — not agent prose about limits.
const exhaustionNotices: readonly RegExp[] = [
  /\b(?:you(?:'|’)?ve|you have) (?:hit|reached) your (?:\w+[- ]){0,3}limit\b/i,
  /\b(?:usage|weekly|daily|monthly|hourly|5[- ]hour|session|spend(?:ing)?|rate|token|request|plan) limit (?:has been |was |is )?(?:reached|exceeded|hit|exhausted)\b/i,
  /\blimit reached\b.*\breset/i,
  /\bout of (?:extra )?(?:usage|credits|quota)\b/i,
  /\b(?:quota|credits?|balance) (?:has been |is |are )?(?:exceeded|exhausted|depleted|used up)\b/i,
  /\binsufficient (?:quota|credits?|balance)\b/i,
  /\bexceeded your (?:current )?(?:quota|usage|plan)\b/i,
  /\bFreeUsageLimitError\b/,
];
export const exhaustionTailLines = 40, exhaustionNoticeMaxLength = 240;
/** Label words before a banner on its line (2 admits runtime labels, not agent sentences). */
export const exhaustionNoticeLabelWords = 2;

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const unitMs: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/** Reset instant from a notice (ISO, unix, wait, or wall clock; zone in parentheses — GY-1566). */
export function parseResetTime(text: string, now: number): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|UTC|[+-]\d{2}:?\d{2})?/i.exec(text);
  if (iso) {
    const zone = !iso[3] ? '' : /^(?:z|utc)$/i.test(iso[3]) ? 'Z' : iso[3];
    // A zone-less timestamp beside a named zone (`2026-10-10 22:00 (America/Los_Angeles)`) is that zone's wall clock.
    const named = zone ? null : namedZone(text);
    const wall = Date.parse(`${iso[1]}T${iso[2]}${named ? 'Z' : zone}`);
    const parsed = named ? wall - wallOffset(wall - wallOffset(wall, named), named) : wall;
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const unix = /(?:\||reset[s_ ]*(?:at)?[=: ]+)\s*(\d{10})\b/i.exec(text);
  if (unix) return new Date(Number(unix[1]) * 1000).toISOString();
  const wait = /\b(?:in|after)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (wait) {
    let total = 0;
    for (const [, amount, unit] of wait[1].matchAll(/(\d+)\s*([dhms])/gi)) total += Number(amount) * unitMs[unit.toLowerCase()];
    if (total > 0) return new Date(now + total).toISOString();
  }
  const clause = /\b(?:resets?|renews?|available again|try again)(?:\s+(?:at|on|by))?[\s:]+(.{1,60})/i.exec(text)?.[1] ?? /\bon\s+((?:\d{1,2}\/\d{1,2}|[A-Za-z]{3,9}\.?\s+\d{1,2}).{0,20})/i.exec(text)?.[1];
  if (!clause) return null;
  const zone = namedZone(clause);
  // The wall clock of `zone` (or the host's) at `now`, and the instant a wall-clock time there names.
  const shift = (instant: number) => zone ? wallOffset(instant, zone) : 0;
  const today = new Date(now + shift(now));
  const at = (year: number, month: number, day: number, hours: number, minutes: number) => {
    if (!zone) return new Date(year, month, day, hours, minutes);
    const wall = Date.UTC(year, month, day, hours, minutes);
    return new Date(wall - shift(wall - shift(wall)));
  };
  const parts = zone ? { year: today.getUTCFullYear(), month: today.getUTCMonth(), date: today.getUTCDate() } : { year: today.getFullYear(), month: today.getMonth(), date: today.getDate() };
  // `Dec 1st, 2026` (GY-4196): an ordinal suffix and a following year are read too.
  const named = /\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s*(\d{4})\b)?/.exec(clause), slashed = /\b(\d{1,2})\/(\d{1,2})\b/.exec(clause);
  const month = named && months.includes(named[1].toLowerCase()) ? months.indexOf(named[1].toLowerCase()) : slashed ? Number(slashed[1]) - 1 : null;
  const day = named && month !== null && !slashed ? Number(named[2]) : slashed ? Number(slashed[2]) : null;
  const clock = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(clause) ?? /\b(\d{1,2}):(\d{2})\b()/.exec(clause);
  let hours = 0, minutes = 0;
  if (clock) {
    hours = Number(clock[1]) % (clock[3] ? 12 : 24) + (clock[3]?.toLowerCase() === 'pm' ? 12 : 0);
    minutes = Number(clock[2] ?? 0);
  }
  if (month !== null && day !== null && month >= 0 && month < 12 && day >= 1 && day <= 31) {
    // A year-less date already behind the notice is next year's: a limit never resets in the past.
    const year = Number(named?.[3] ?? parts.year), candidate = at(year, month, day, hours, minutes);
    return (!named?.[3] && candidate.getTime() <= now ? at(year + 1, month, day, hours, minutes) : candidate).toISOString();
  }
  if (!clock) return null;
  const candidate = at(parts.year, parts.month, parts.date, hours, minutes);
  return (candidate.getTime() <= now ? at(parts.year, parts.month, parts.date + 1, hours, minutes) : candidate).toISOString();
}

/** The IANA zone a notice names in parentheses, such as `(America/Los_Angeles)`, when the runtime knows it. */
function namedZone(text: string): string | null {
  const zone = /\(\s*([A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|UTC)\s*\)/.exec(text)?.[1];
  if (!zone) return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return zone; } catch { return null; }
}
/** How far `zone`'s wall clock runs ahead of UTC at `instant`, in milliseconds. */
function wallOffset(instant: number, zone: string): number {
  const fields = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(instant)).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second) - Math.floor(instant / 1000) * 1000;
}

/**
 * Z.AI's 429 rate-limit envelope (`{"code":"1302","message":"Rate limit reached for requests"}`),
 * as the runtimes that speak to it print it behind their own `Error: 429:` label (GY-2943). The bare
 * phrase an agent may write about a rate limit is prose; the envelope is the provider speaking.
 */
export const zaiRateLimitEnvelope = /"code"\s*:\s*"?\d+"?\s*,\s*"message"\s*:\s*"Rate limit reached\b/i;
/** The envelope names no reset: the account it spends is held this long (GY-2943). */
export const zaiRateLimitHoldMs = 15 * 60_000;
/**
 * Claude's own limit banners (GY-2962): `You've hit your session limit · resets 1:30am (America/Los_Angeles)`,
 * `You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.` —
 * the provider speaking, judged by the same lead-of-line rules as every other notice.
 */
const claudeLimitNotice = /\bYou.ve (?:hit|reached) your (session|Fable|usage) limit\b/i;
/** A session or usage limit whose notice names no readable reset holds its account one window past the 5-hour one (GY-2962). */
export const claudeSessionLimitHoldMs = 6 * 3_600_000;
/** The next 08:00 local: when a Fable limit that names no reset is held until (GY-2962). */
const nextEightLocal = (now: number): string => {
  const local = new Date(now);
  const at = (day: number) => new Date(local.getFullYear(), local.getMonth(), day, 8).getTime();
  const today = at(local.getDate());
  return new Date(today > now ? today : at(local.getDate() + 1)).toISOString();
};
/**
 * The reset a limit signal carries: the one its notice names, else the wording's own default —
 * the 429 envelope's 15 minutes (GY-2943), Claude's session and usage wordings' 6 hours and the
 * Fable wording's next 08:00 local (GY-2962). Every other notice that names no reset stays
 * unknown, so its account is held by the bounded unknown-reset window instead of a guess this
 * parser did not read (GY-2943).
 */
export const limitSignalReset = (notice: string, resetsAt: string | null, now: number): string | null => {
  if (resetsAt) return resetsAt;
  if (zaiRateLimitEnvelope.test(notice)) return new Date(now + zaiRateLimitHoldMs).toISOString();
  const claude = claudeLimitNotice.exec(notice);
  return claude ? (claude[1].toLowerCase() === 'fable' ? nextEightLocal(now) : new Date(now + claudeSessionLimitHoldMs).toISOString()) : null;
};

/** Runtime retry marker beside a limit notice (GY-973); agent prose never carries this. */
const retryMarker = /\[\s*retrying\b[^\]]*\]|\bretrying in \d+(?:\.\d+)?\s*(?:ms|s|m|h)?\b[^\n]*?\battempt\s*#?\d+/i;

function findExhaustion(output: string, now: number, retrying: boolean): ExhaustionSignal | null {
  // Right-aligned status text is padded out to the terminal width: a run of spaces is one gap.
  const lines = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').map(line => line.replace(/[│┃|]\s*$/, '').trim().replace(/\s{2,}/g, ' ')).filter(Boolean).slice(-exhaustionTailLines);
  for (let index = lines.length - 1; index >= 0; index--) {
    // The banner itself, with whatever the terminal drew in front of it removed.
    const line = lines[index].replace(/^[^A-Za-z0-9]+/, '');
    if (line.length > exhaustionNoticeMaxLength) continue;
    const at = exhaustionNotices.map(notice => notice.exec(line)?.index ?? -1).filter(offset => offset >= 0);
    if (!at.length || (line.slice(0, Math.min(...at)).match(/\S+/g) ?? []).length > exhaustionNoticeLabelWords) continue;
    const context = [line, ...lines.slice(index + 1, index + 3)].join(' ');
    if (retrying && !retryMarker.test(context)) continue;
    // The retry's own wait ("retrying in 4s") is not the provider's reset.
    return { reason: line.slice(0, 300), resetsAt: parseResetTime(context.replace(retryMarker, ' '), now) };
  }
  return null;
}

/** Tail of a stopped session: provider says the account is spent (lead-of-line, last lines only). */
export function detectExhaustion(output: string, now: number): ExhaustionSignal | null {
  return findExhaustion(output, now, false);
}
/** Leading or status-named 429; not a 429 inside an id or echoed body (GY-1245). */
const providerStatus429 = /^(?:(?:\w+\s+)?error:?\s*)?429\b(?![\d.])|\b(?:http(?:\/[\d.]+)?|status(?:\s*code)?|code)["']?\s*[:=]?\s*["']?429\b(?![\d.])/i;
/** Provider quota/rate refusal in a headless error (GY-1092); never agent prose. */
export function providerLimit(error: string, now: number): ExhaustionSignal | null {
  const text = error.replace(/\s+/g, ' ').trim();
  if (!text || !(providerStatus429.test(text) || /\btoo many requests\b/i.test(text) || exhaustionNotices.some(notice => notice.test(text)))) return null;
  return { reason: text.slice(0, 300), resetsAt: limitSignalReset(text, parseResetTime(text, now), now) };
}

/** How an interrupted attempt's uncommitted work was kept, or that there was none to keep. */
export const partialWorkStates = ['committed', 'discarded', 'clean', 'not-applicable'] as const;
export type PartialWork = z.infer<typeof partialWorkSchema>;
/** The marker an attempt ended by its own blocker carries in its capacity record (GY-1008). */
export const blockedAttemptMarker = 'blocked on epoch ';
/** Early end: `quota` (default) or `interrupted` (killed/gone without submit; GY-105). */
export const attemptEndCauses = ['quota', 'interrupted'] as const;
export type ExhaustionReport = z.infer<typeof exhaustionReportSchema>;
export type CapacityAccount = z.infer<typeof capacityAccountSchema>;

export interface ExhaustionRecord extends Omit<ExhaustionReport, 'event'> { at: string; owner: string | null; recordedBy: string }
export interface SpentCapacity { role: CapacityRole; at: string; accounts: CapacityAccount[]; /** The first reset among them: when the role is tried again. Null when none is known. */ retryAt: string | null }
export interface CapacityState {
  /** Sessions of this item that ran out of provider quota mid-work, most recent last. */
  exhaustions: ExhaustionRecord[];
  /** Standing per role: every configured account is spent, and the role is not launched. */
  spent: SpentCapacity[];
}
export const retainedExhaustions = 20;

/** The earliest known reset among the accounts: the moment the role is worth launching again. */
export function capacityRetryAt(accounts: readonly Pick<CapacityAccount, 'resetsAt'>[]): string | null {
  const known = accounts.map(entry => entry.resetsAt ? Date.parse(entry.resetsAt) : Number.NaN).filter(Number.isFinite);
  return known.length ? new Date(Math.min(...known)).toISOString() : null;
}
/** One identity per capacity episode: the role and exactly which accounts are spent until when. */
export const capacitySignature = (role: CapacityRole, accounts: readonly CapacityAccount[]) =>
  `${role}:${[...accounts].map(entry => `${entry.profile}/${entry.account}@${entry.resetsAt ?? 'unknown'}`).sort().join(',')}`;
