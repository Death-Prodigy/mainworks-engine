// GY-3838: each merge trial's and release check's per-file test durations, the last 20 kept, so master
// status and the planner name the five slowest trial test files by their median over those trials.
import { rename, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { stateDirectory } from '../install/layout.js';

export interface LastShardTiming {
  /** 1-based shard index that finished last in this trial. */
  shard: number;
  /** Machine that ran that shard (remote host name or local hostname). */
  machine: string;
  /** Wall duration of that shard in milliseconds. */
  durationMs: number;
  /** Milliseconds each test file on that shard ran, by file. */
  files: Record<string, number>;
}

export interface TrialTimings {
  at: string;
  run: 'merge trial' | 'release check';
  commit: string;
  /** Milliseconds each test file ran, by file. */
  files: Record<string, number>;
  /** GY-4285: the shard that finished last in this trial, its machine, duration and per-file durations. */
  lastShard?: LastShardTiming;
}

export interface CriticalPathFile { file: string; trials: number; medianSeconds: number }
export interface CriticalPathTrial {
  at: string;
  run: 'merge trial' | 'release check';
  commit: string;
  shard: number;
  machine: string;
  durationSeconds: number;
  slowestFiles: { file: string; seconds: number }[];
}
export interface TrialCriticalPath { trials: number; files: CriticalPathFile[]; recentTrials: CriticalPathTrial[] }

const path = (root: string) => join(stateDirectory(root), 'trial-timings.json');
const kept = 20;
const roundSeconds = (ms: number) => Math.round(ms / 100) / 10;
const medianSeconds = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return roundSeconds(sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2);
};

export function readTrialTimings(root: string): TrialTimings[] {
  try { const runs = JSON.parse(readFileSync(path(root), 'utf8')); return Array.isArray(runs) ? runs : []; } catch { return []; }
}

/** Kept in the install's state directory; a checkout that has none (a bare fixture repository) keeps nothing, so its tree stays clean. */
export async function recordTrialTimings(root: string, timings: TrialTimings): Promise<void> {
  const file = path(root);
  if (!existsSync(dirname(file))) return;
  const runs = [...readTrialTimings(root), timings].slice(-kept);
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, `${JSON.stringify(runs)}\n`);
  await rename(temporary, file);
}

/** The five slowest test files over the stored trials, by the median of the seconds each ran in the trials that ran it. */
export function slowestTrialFiles(runs: readonly TrialTimings[], count = 5): { file: string; medianSeconds: number }[] {
  const byFile = new Map<string, number[]>();
  for (const run of runs) for (const [file, ms] of Object.entries(run.files)) byFile.set(file, [...byFile.get(file) ?? [], ms]);
  return [...byFile].map(([file, all]) => ({ file, medianSeconds: medianSeconds(all) }))
    .sort((a, b) => b.medianSeconds - a.medianSeconds || a.file.localeCompare(b.file)).slice(0, count);
}

/** GY-4285: over the last 20 trials with last-shard timings, the files most often on the shard that finished last and each trial's last shard. */
export function trialCriticalPath(runs: readonly TrialTimings[], count = 5): TrialCriticalPath | null {
  const withLast = runs.slice(-kept).filter((run): run is TrialTimings & { lastShard: LastShardTiming } => Boolean(run.lastShard));
  if (!withLast.length) return null;
  const byFile = new Map<string, number[]>();
  const recentTrials: CriticalPathTrial[] = withLast.map(run => {
    const entries = Object.entries(run.lastShard.files)
      .filter(([, ms]) => typeof ms === 'number' && Number.isFinite(ms))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [file, ms] of entries) byFile.set(file, [...byFile.get(file) ?? [], ms]);
    return {
      at: run.at,
      run: run.run,
      commit: run.commit,
      shard: run.lastShard.shard,
      machine: run.lastShard.machine,
      durationSeconds: roundSeconds(run.lastShard.durationMs),
      slowestFiles: entries.slice(0, count).map(([file, ms]) => ({ file, seconds: roundSeconds(ms) })),
    };
  });
  const files: CriticalPathFile[] = [...byFile]
    .map(([file, all]) => ({ file, trials: all.length, medianSeconds: medianSeconds(all) }))
    .sort((a, b) => b.trials - a.trials || b.medianSeconds - a.medianSeconds || a.file.localeCompare(b.file))
    .slice(0, count);
  return { trials: withLast.length, files, recentTrials };
}
