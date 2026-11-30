// Concern: GY-4334 — compact 24-hour per-minute history of ready/released-and-unclaimed work
// and free builder slots, and the 6 h / 24 h starved-board share computed from it.
import type { Work } from '../model/work.js';
import type { DaemonState, SupplyReading } from './state.js';

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
export const maxSupplyReadings = 1500;
export const supplyLowWater = 4;

const isRunningBuild = (session: NonNullable<Work['sessions']>[number]) =>
  session.kind === 'implementation' && session.state === 'running';

export const isOpenUnheld = (item: Work) =>
  item.stage !== 'done' && (item.owner ?? null) === null && !item.blocker && !item.hold;

/** Open, unheld item that is ready or released and not currently claimed, submitted, or running a build. */
export const isReadyOrReleasedUnclaimed = (item: Work, now: number) =>
  isOpenUnheld(item) && (item.stage === 'ready' || item.ready)
  && !(item.submission && !item.reworkRequested)
  && !(item.lease && Date.parse(item.lease.expiresAt) > now)
  && !(item.sessions ?? []).some(isRunningBuild);

/** Drop any supply reading older than 24 hours relative to `now`. */
export function pruneSupplyHistory(history: readonly SupplyReading[], now: number): SupplyReading[] {
  const cutoff = now - dayMs;
  return history.filter(entry => {
    const at = Date.parse(entry.at);
    return Number.isFinite(at) && at > cutoff;
  });
}

/**
 * Record one board-supply reading (ready/released-and-unclaimed count and free builder slots) at
 * most once a minute, always dropping entries older than 24 h. Returns true when a new reading was appended.
 */
export function recordSupplyReading(
  state: Pick<DaemonState, 'supplyHistory'>,
  reading: { ready: number; freeSlots: number },
  now: number,
): boolean {
  const kept = pruneSupplyHistory(state.supplyHistory, now);
  const last = kept.at(-1);
  const lastAt = last ? Date.parse(last.at) : Number.NaN;
  if (Number.isFinite(lastAt) && now - lastAt < minuteMs && now >= lastAt) {
    state.supplyHistory = kept;
    return false;
  }
  kept.push({
    at: new Date(now).toISOString(),
    ready: Math.max(0, Math.floor(reading.ready)),
    freeSlots: Math.max(0, Math.floor(reading.freeSlots)),
  });
  state.supplyHistory = kept.slice(-maxSupplyReadings);
  return true;
}

/**
 * Share (0..1) of readings in the last `hours` before `now` where fewer than 4 items were ready or
 * released-and-unclaimed while at least one builder slot was free; null when no reading falls in the window.
 */
export function starvedShare(history: readonly SupplyReading[], hours: number, now: number): number | null {
  const from = now - hours * 3_600_000;
  const inWindow = history.filter(entry => {
    const at = Date.parse(entry.at);
    return Number.isFinite(at) && at > from && at <= now;
  });
  if (!inWindow.length) return null;
  const starved = inWindow.filter(entry => entry.ready < supplyLowWater && entry.freeSlots > 0).length;
  return starved / inWindow.length;
}
