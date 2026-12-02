import { appOnboarding, type AppOnboarding } from './model/onboarding-work.js';
// Continuous deploy: build, restart and check health before publishing the ready CLI.
// Failed builds leave the healthy pairing alone; failed restarts use schema-aware rollback.
// The master loop restarts onto the serving tip recorded here (daemon/run.ts restartCause).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { imageLock, takeLock, withHostLock } from './host-lock.js';
import { withHeavyJob } from './master/verification-slots.js';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { GitRunner } from './merge-writer/local-observation.js';
import { serveRecordPath, readServeRecord, type ServeCheck } from './serve-app.js';
import { servedVerified } from './batch-gate.js';
import { mainworksRepository } from './scenarios.js';
import { servedCommit } from './production-watch.js';
import type { Work } from './model/work.js';
import { formatAge } from './model/duration.js';
import { stateDirectory } from './install/layout.js';

const shaRe = /^[0-9a-f]{40}$/i;
const short = (sha: string) => sha.slice(0, 12);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function readJsonRecord<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; }
}

async function writeJsonRecord(file: string, record: Record<string, unknown>, at = new Date().toISOString()) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify({ ...record, at }, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
}

/** What the deploy last served, any failed tip retried after backoff, and any rollback still in progress. */
export interface DeployRecord { tip: string | null; failed: string | null; reason: string | null; at: string; restore?: string | null; attempts?: number; retries?: number; repository?: string | null; verified?: boolean }
export interface DeployHistoryEntry { commit: string; at: string; repository?: string | null }
export const deployRecordPath = (root: string) => join(stateDirectory(root), 'deploy.json');
const deployHistoryPath = (root: string) => join(stateDirectory(root), 'deploy-history.jsonl');
export const readDeployRecord = (file: string): DeployRecord | null => readJsonRecord<DeployRecord>(file);

async function writeDeployRecord(file: string, record: Omit<DeployRecord, 'at'>) {
  const at = new Date().toISOString();
  const history = join(dirname(file), 'deploy-history.jsonl');
  const appendHistory = (entry: { tip: string | null; failed: string | null; restore?: string | null; at: string; repository?: string | null }) =>
    entry.tip && !entry.failed && !entry.restore
      ? appendFile(history, `${JSON.stringify({ commit: entry.tip, at: entry.at, repository: entry.repository ?? null })}\n`).catch(() => {})
      : undefined;
  // Preserve the last healthy deploy's timestamp before a later write rewrites deploy.json.
  if (!existsSync(history)) {
    const previous = readDeployRecord(file);
    if (previous) await appendHistory(previous);
  }
  await writeJsonRecord(file, { ...record, reason: record.reason?.slice(0, 2000) ?? null }, at);
  await appendHistory({ ...record, at });
}

/** Serving deploy records for `root` (and `repository`, when named), oldest first, deduplicated to earliest serving time. */
export function readDeployHistory(root: string, repository?: string | null): DeployHistoryEntry[] {
  const entries: DeployHistoryEntry[] = [];
  const isTime = (at: unknown): at is string => typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(at) && Number.isFinite(Date.parse(at));
  const matchesRepo = (repo: string | null | undefined) => !repository || repo?.toLowerCase() === repository.toLowerCase();
  const push = (commit: unknown, at: unknown, repo?: string | null, checkRepo = false) => {
    if (typeof commit === 'string' && shaRe.test(commit) && isTime(at) && (!checkRepo || matchesRepo(repo))) {
      entries.push(repo === undefined ? { commit: commit.toLowerCase(), at } : { commit: commit.toLowerCase(), at, repository: repo });
    }
  };
  const readLines = (file: string, checkRepo: boolean) => {
    if (!existsSync(file)) return;
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Partial<DeployHistoryEntry>;
          push(parsed.commit, parsed.at, parsed.repository ?? null, checkRepo);
        } catch { /* skip malformed line */ }
      }
    } catch { /* unreadable */ }
  };
  readLines(deployHistoryPath(root), true);
  readLines(join(stateDirectory(root), 'serve-history.jsonl'), false);
  const current = readDeployRecord(deployRecordPath(root));
  if (current) push(current.tip, current.at, current.repository ?? null, true);
  const serve = readServeRecord(serveRecordPath(root));
  if (serve) push(serve.commit, serve.at);
  entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const seen = new Set<string>();
  return entries.filter(entry => seen.has(entry.commit) ? false : (seen.add(entry.commit), true));
}

/** The control plane's own update record, beside deploy.json (commit, check/update times, last failure, pass status). */
export interface ControlPlaneRecord {
  commit: string | null;
  checkedAt: string | null;
  updatedAt: string | null;
  verified: string | null;
  verifiedSeenAt: string | null;
  failedStep: string | null;
  failedReason: string | null;
  failedAt: string | null;
  waiting?: { tip: string; reason: string; since: string } | null;
  retried?: string | null;
  lastPassAt?: string | null;
  lastPassOutcome?: string | null;
  at: string;
}
export const controlPlaneRecordPath = (root: string) => join(stateDirectory(root), 'control-plane.json');
export const readControlPlaneRecord = (file: string): ControlPlaneRecord | null => readJsonRecord<ControlPlaneRecord>(file);
export const writeControlPlaneRecord = (file: string, record: Omit<Partial<ControlPlaneRecord>, 'at'>) => writeJsonRecord(file, record);

async function patchControlPlaneRecord(file: string, fallbackCommit: string | null, entry: Partial<Omit<ControlPlaneRecord, 'at'>>) {
  const current = readControlPlaneRecord(file) ?? { commit: fallbackCommit, checkedAt: null, updatedAt: null, verified: null, verifiedSeenAt: null, failedStep: null, failedReason: null, failedAt: null };
  await writeControlPlaneRecord(file, { ...current, commit: current.commit ?? fallbackCommit, ...entry });
}

export const controlPlaneRetryMs = 60 * 60_000;
const deployRetryBackoffMs = [5 * 60_000, 15 * 60_000, 30 * 60_000, controlPlaneRetryMs];
const controlPlaneStaleAfterMs = 24 * 60 * 60_000;
export const deployWatchStaleAfterMs = 10 * 60_000;
export const deployRestartTimeoutMs = 10 * 60_000;

const formatBound = (ms: number) =>
  ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000}m`
    : ms >= 1_000 && ms % 1_000 === 0 ? `${ms / 1_000}s`
      : `${ms}ms`;

/** GY-4332: one plain status line for the deploy watch's last pass time and outcome, calling it stale after 10 minutes. */
export function deployWatchStatus(record: ControlPlaneRecord | null, now: number): string {
  const passAt = record?.lastPassAt ?? record?.checkedAt ?? null;
  if (!passAt) return 'No pass recorded yet';
  const passMs = Date.parse(passAt);
  const stale = Number.isFinite(passMs) && now - passMs >= deployWatchStaleAfterMs;
  const age = Number.isFinite(passMs) ? formatAge(passMs, now) : 'unknown';
  const outcome = record?.lastPassOutcome ?? (record?.commit ? `serving ${short(record.commit)}` : 'checked');
  return stale ? `Stale: last pass ${age} ago (${passAt}): ${outcome}` : `Last pass ${age} ago (${passAt}): ${outcome}`;
}

/** Control-plane staleness lines for daily diagnostics (check or unrun verified commit over 24h old). */
export function controlPlaneStaleLines(record: ControlPlaneRecord | null, now: number): string[] {
  if (!record) return [];
  const age = (at: string | null) => {
    if (!at) return null;
    const ms = now - Date.parse(at);
    return Number.isFinite(ms) ? ms : null;
  };
  const checked = age(record.checkedAt), seen = age(record.verifiedSeenAt);
  return [
    ...(checked !== null && checked > controlPlaneStaleAfterMs ? [`the last check for a verified Mainworks commit is ${Math.round(checked / 3_600_000)} hours old (over 24 hours)`] : []),
    ...(record.verified && record.commit !== record.verified && seen !== null && seen > controlPlaneStaleAfterMs
      ? [`the control plane still runs ${record.commit ? short(record.commit) : 'no recorded commit'} while the verified commit ${short(record.verified)} was first seen ${Math.round(seen / 3_600_000)} hours ago (over 24 hours)`]
      : []),
  ];
}

/** Master status summary of the control plane's update record. */
export function controlPlaneSummary(record: ControlPlaneRecord | null, now: number) {
  if (!record) return null;
  const trim = (sha: string | null) => sha ? short(sha) : null;
  return {
    commit: trim(record.commit), checkedAt: record.checkedAt, updatedAt: record.updatedAt,
    verified: trim(record.verified), verifiedSeenAt: record.verifiedSeenAt,
    failedStep: record.failedStep, failedReason: record.failedReason,
    waiting: record.waiting?.reason ?? null, retried: record.retried ?? null,
    stale: controlPlaneStaleLines(record, now),
  };
}

/** One attention line when the control plane's last update failed. */
export function controlPlaneUpdateAttention(record: Pick<ControlPlaneRecord, 'commit' | 'verified' | 'failedStep' | 'failedReason'> | null) {
  if (!record?.failedStep) return [];
  const build = record.verified ? short(record.verified) : 'the new build';
  const running = record.commit ? `, still running ${short(record.commit)}` : '';
  const reason = record.failedReason ? `: ${record.failedReason.split('\n')[0]!.slice(0, 200)}` : '';
  return [{
    subject: 'control plane update',
    text: `Control-plane update to ${build} failed at ${record.failedStep}${running}${reason}`,
    next: 'The deploy watch retries automatically; inspect the deploy unit journal if it repeats',
  }];
}

const quietUpdateMs = 60 * 60_000, forcedUpdateMs = 4 * 60 * 60_000;
export const updateNowPath = (root: string) => join(stateDirectory(root), 'update-now');

/** Why an install following Mainworks's verified builds waits before taking `tip`, or null to take it now. */
export async function updateWait(tip: string, previous: string | null, ports: Pick<DeployWatchPorts, 'busy' | 'hotfix'>, control: ControlPlaneRecord | null, nowFile: string): Promise<ControlPlaneRecord['waiting']> {
  if (existsSync(nowFile)) { await rm(nowFile, { force: true }); return null; }
  if (previous && await ports.hotfix?.(previous, tip).catch(() => false)) return null;
  const now = Date.now(), since = control?.waiting?.since ?? new Date(now).toISOString();
  const last = control?.updatedAt ? Date.parse(control.updatedAt) : null;
  const clock = last !== null && Number.isFinite(last) ? last : Date.parse(since);
  if (now - clock >= forcedUpdateMs) return null;
  const recent = last !== null && now - last < quietUpdateMs;
  const busy = await ports.busy?.().catch(() => null) ?? null;
  if (!busy && !recent) return null;
  const why = [busy, last !== null ? `last update ${Math.floor((now - last) / 60_000)} minutes ago` : null].filter(Boolean).join(', ');
  return { tip, since, reason: `update to ${short(tip)} waits: ${why}` };
}

export interface DeployWatchPorts {
  fetch(): Promise<string>;
  verifiedUpstream?(): Promise<string | null>;
  busy?(): Promise<string | null>;
  hotfix?(from: string, to: string): Promise<boolean>;
  head(): Promise<string>;
  checkout(commit: string): Promise<void>;
  build(commit: string): Promise<void>;
  restart(commit: string, options?: { noCache?: boolean; signal?: AbortSignal; onOutput?: (chunk: string) => void }): Promise<void>;
  /** GY-4388: true when `restart` acquires and releases `imageLock` around image work itself. */
  managesImageLock?: boolean;
  health(commit: string): Promise<void>;
  serves?(commit: string): Promise<boolean>;
  contains?(ancestor: string, commit: string): Promise<boolean>;
  pin(commit: string): Promise<void>;
  prune(keep: string[]): Promise<void>;
  schema(commit: string): Promise<number | null>;
  database(): Promise<number | null>;
  stoppedPlane?: StoppedPlanePorts;
  lockFile?: string;
  waitForLock?: boolean;
  install?: string;
  retryBackoffMs?: readonly number[];
  restartTimeoutMs?: number;
}

export interface StoppedPlanePorts {
  health(): Promise<void>;
  up(): Promise<string>;
  recreate(): Promise<string>;
}

const networkMissing = (text: string) =>
  /\bnetwork\b[^\n]*?\b(?:not found|needs to be (?:recreated|removed)|was found but has incorrect label)\b/i.test(text);

export const stoppedPlaneAttempts = 3;
const stoppedPlaneRetryMs = 5_000;
const stoppedPlaneHealthMs = 30_000;

/** One-shot or polled health probe: returns true when healthy within `timeoutMs`, or throws on timeout when `throwOnFail` is set. */
async function probeHealth(check: () => Promise<unknown>, timeoutMs = 0, throwOnFail = false): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { await check(); return true; } catch (error) {
      if (Date.now() >= deadline) {
        if (throwOnFail) throw error;
        return false;
      }
      await delay(1_000);
    }
  }
}

/** Brings a stopped control plane back without a new commit, recreating on missing Docker network. */
async function recoverStoppedPlane(record: DeployRecord, ports: StoppedPlanePorts, write: (entry: Omit<DeployRecord, 'at' | 'repository'>) => Promise<void>, log: (line: string) => void): Promise<boolean> {
  if (await probeHealth(ports.health)) return false;
  const tip = record.tip!;
  let reason = 'unknown failure';
  for (let attempt = 1; attempt <= stoppedPlaneAttempts; attempt++) {
    try {
      log(`[mainworks-deploy] /healthz fails for the serving ${short(tip)}; bringing the stack up (attempt ${attempt} of ${stoppedPlaneAttempts})`);
      try { await ports.up(); } catch (error) {
        const text = message(error);
        if (!networkMissing(text)) throw error;
        log(`[mainworks-deploy] the stack's Docker network is gone; recreating the containers: ${text}`);
        await ports.recreate();
      }
      await probeHealth(ports.health, stoppedPlaneHealthMs, true);
      await write({ tip, failed: null, reason: null, verified: record.verified });
      log(`[mainworks-deploy] the stack is up again at ${short(tip)}`);
      return true;
    } catch (error) { reason = message(error); }
    if (attempt < stoppedPlaneAttempts) await delay(stoppedPlaneRetryMs * 2 ** (attempt - 1));
  }
  const plain = `the stopped control plane was not brought back up at ${short(tip)} in ${stoppedPlaneAttempts} attempts: ${reason}`;
  await write({ tip, failed: tip, reason: plain, verified: record.verified });
  log(`[mainworks-deploy] ${plain}`);
  return true;
}

const steps = ['build', 'restart', 'health', 'checkout', 'pin'] as const;
const rollbackAttempts = 5;

/** One deploy pass under the deploy lock: fetch, adopt verified commits, and roll back or keep on failure. */
export async function deployOnce(file: string, ports: DeployWatchPorts, log: (line: string) => void = line => console.error(line), owner: string | null = null): Promise<'unchanged' | 'deployed' | 'rolled-back' | 'kept' | 'restoring'> {
  const lock = ports.lockFile ?? join(dirname(file), 'deploy.lock');
  if (ports.waitForLock) { while (!await takeLock(lock)) await delay(1000); }
  else if (!await takeLock(lock)) { log(`[mainworks-deploy] another deploy holds ${lock}; skipping this round`); return 'unchanged'; }
  try { return await deployPass(file, ports, log, owner); } finally { await rm(lock, { force: true }); }
}

async function deployPass(file: string, ports: DeployWatchPorts, log: (line: string) => void, owner: string | null): Promise<'unchanged' | 'deployed' | 'rolled-back' | 'kept' | 'restoring'> {
  const fetched = await ports.fetch();
  const verified = servedVerified(join(dirname(file), 'main-gate.json'), owner);
  const followsUpstream = !verified && !!ports.verifiedUpstream && owner?.toLowerCase() === mainworksRepository;
  const upstream = followsUpstream ? await ports.verifiedUpstream!() : null;
  const gated = verified ?? upstream;
  const tip = verified ?? (followsUpstream ? upstream : fetched) as string | null;
  const controlFile = controlPlaneRecordPath(dirname(dirname(file)));
  let stored = readDeployRecord(file);
  let retries = 0;
  if (stored?.failed === tip && !stored.restore) {
    const backoff = ports.retryBackoffMs ?? deployRetryBackoffMs;
    const failedAt = readControlPlaneRecord(controlFile)?.failedAt ?? stored.at;
    const wait = backoff[Math.min(stored.retries ?? 0, backoff.length - 1)]!;
    if (Date.now() - Date.parse(failedAt) >= wait) { retries = (stored.retries ?? 0) + 1; stored = { ...stored, failed: null }; }
  }
  const record = stored ?? { tip: await ports.head(), failed: null, reason: null, at: '' };
  const previous = record.restore ?? record.tip;
  const write = (entry: Omit<DeployRecord, 'at' | 'repository'>) =>
    writeDeployRecord(file, { ...entry, ...(retries && entry.failed === tip ? { retries } : {}), repository: owner });
  const noteControl = (entry: Partial<Omit<ControlPlaneRecord, 'at'>>) => patchControlPlaneRecord(controlFile, previous, entry);
  const finish = async <R extends 'unchanged' | 'deployed' | 'rolled-back' | 'kept' | 'restoring'>(
    result: R,
    outcome: string,
    opts: { logLine?: string; control?: Partial<Omit<ControlPlaneRecord, 'at'>>; deploy?: Omit<DeployRecord, 'at' | 'repository'>; deployFirst?: boolean } = {},
  ): Promise<R> => {
    const nowIso = new Date().toISOString();
    if (opts.logLine !== undefined) log(`[mainworks-deploy] ${opts.logLine}`);
    if (opts.deploy && opts.deployFirst) await write(opts.deploy);
    await noteControl({ ...opts.control, lastPassAt: nowIso, lastPassOutcome: outcome.slice(0, 500) });
    // GY-4049: update control-plane.json before deploy.json when publishing a served tip.
    if (opts.deploy && !opts.deployFirst) await write(opts.deploy);
    return result;
  };

  let retried: string | null = null;
  const restartStep = async (commit: string) => {
    const timeoutMs = ports.restartTimeoutMs ?? deployRestartTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const controller = new AbortController();
    let lastOutput = '';
    let waitingForLock = false;
    const onOutput = (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        lastOutput = trimmed.slice(0, 200);
        if (ports.managesImageLock) {
          if (/^Waits for .+ to finish$/.test(trimmed)) {
            waitingForLock = true;
            log(`[mainworks-deploy] ${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`);
            void noteControl({ waiting: { tip: commit, reason: trimmed, since: new Date().toISOString() } });
          } else if (waitingForLock) {
            waitingForLock = false;
            void noteControl({ waiting: null });
          }
        }
      }
    };
    const bounded = async (fn: (options: { signal: AbortSignal; onOutput: (chunk: string) => void }) => Promise<void>) => {
      const remaining = Math.max(1, deadline - Date.now());
      const work = Promise.resolve().then(() => fn({ signal: controller.signal, onOutput }));
      // Prevent an unhandled rejection if the timeout wins and the aborted work rejects later.
      work.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(Object.assign(new Error(`timed out after ${formatBound(timeoutMs)}${lastOutput ? `; last output: ${lastOutput}` : '; no output'}`), { timedOut: true }));
            }, remaining);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const withImageLock = (fn: (options: { signal: AbortSignal; onOutput: (chunk: string) => void }) => Promise<void>) => withHostLock(imageLock, async () => {
      await noteControl({ waiting: null });
      return bounded(fn);
    }, {
      holder: `${ports.install ?? owner ?? 'another install'}'s image build`,
      onWait: holder => {
        log(`[mainworks-deploy] waits for ${holder} to finish`);
        return noteControl({ waiting: { tip: commit, reason: `Waits for ${holder} to finish`, since: new Date().toISOString() } });
      },
    }).finally(() => noteControl({ waiting: null }));

    const runWithCacheRetry = async (target: (noCache: boolean) => Promise<void>) => {
      try { await target(false); } catch (error) {
        if ((error as { timedOut?: boolean }).timedOut || !/lease does not exist|failed to ingest/i.test(message(error))) throw error;
        const failure = /lease does not exist/i.test(message(error)) ? 'lease' : 'ingest';
        const blob = message(error).match(/sha256:[a-f0-9]{64}/i)?.[0];
        retried = `The image build of ${short(commit)} was retried once without build cache after a BuildKit ${failure} error${blob ? ` on blob ${blob}` : ''}`;
        log(`[mainworks-deploy] ${retried}; retrying: ${message(error)}`);
        await noteControl({ retried });
        await target(true);
      }
    };

    if (ports.managesImageLock) {
      try {
        await runWithCacheRetry(noCache => bounded(opts => ports.restart(commit, { noCache, ...opts })));
      } finally {
        if (waitingForLock) await noteControl({ waiting: null });
      }
    } else {
      await runWithCacheRetry(noCache => withImageLock(opts => ports.restart(commit, { noCache, ...opts })));
    }
  };

  const run = (commit: string) => withHeavyJob(`deploy ${short(commit)}`, async () => {
    for (const step of steps) {
      log(`[mainworks-deploy] ${step} ${short(commit)}`);
      try { await (step === 'restart' ? restartStep(commit) : ports[step](commit)); } catch (error) {
        if (step === 'restart' && await probeHealth(() => ports.health(commit))) {
          log(`[mainworks-deploy] restart failed but ${short(commit)} already serves healthy: ${message(error)}`);
          continue;
        }
        throw Object.assign(new Error(`${step} failed: ${message(error)}`), { step, ...((error as { timedOut?: boolean })?.timedOut ? { timedOut: true } : {}) });
      }
    }
  }, { reserved: true });

  const restore = async (prev: string, failed: string, reason: string, attempts: number) => {
    try { await run(prev); } catch (error) {
      return finish('restoring' as const, `rollback to ${short(prev)} failed (attempt ${attempts})`, {
        logLine: `the rollback to ${short(prev)} failed (attempt ${attempts}): ${message(error)}`,
        deploy: { tip: null, failed, restore: prev, attempts, reason: `${reason}; the rollback to ${short(prev)} failed (attempt ${attempts} of ${rollbackAttempts}): ${message(error)}` },
        deployFirst: true,
      });
    }
    const outcome = `rolled back to ${short(prev)}`;
    return finish('rolled-back' as const, outcome, { logLine: outcome, deploy: { tip: prev, failed, reason }, deployFirst: true });
  };

  {
    const current = readControlPlaneRecord(controlFile);
    const firstSeen = current?.verified !== gated && gated ? new Date().toISOString() : current?.verifiedSeenAt ?? null;
    await noteControl({ checkedAt: new Date().toISOString(), verified: gated, verifiedSeenAt: firstSeen });
  }
  if (tip === null) {
    const outcome = previous ? `nothing newer than ${short(previous)} is verified` : 'no verified commit yet';
    return finish('unchanged', outcome, { logLine: outcome });
  }
  if (record.restore && tip === record.failed) {
    const attempts = (record.attempts ?? 0) + 1;
    if (attempts > rollbackAttempts) {
      const outcome = `rollback to ${short(record.restore)} exhausted; waiting for a commit newer than ${short(tip)}`;
      return finish('unchanged', outcome, { logLine: outcome });
    }
    return restore(record.restore, tip, record.reason ?? '', attempts);
  }
  const behind = gated && previous && tip !== previous && ports.contains ? !(await ports.contains(previous, tip).catch(() => false)) : false;
  if (behind) {
    const outcome = `nothing newer than ${short(previous!)} is verified`;
    return finish('unchanged', outcome, { logLine: `${outcome} (verified ${short(tip)} is not ahead)` });
  }
  if (tip === previous || tip === record.failed) {
    if (stored && stored.tip === tip && (stored.repository ?? null) !== owner) await write({ tip, failed: stored.failed, reason: stored.reason, restore: stored.restore, attempts: stored.attempts });
    if (ports.stoppedPlane && record.tip && !record.restore) await recoverStoppedPlane(record, ports.stoppedPlane, write, log);
    const outcome = tip === previous ? `nothing newer than ${short(previous)} is verified` : `waiting to retry failed ${short(tip)}`;
    return finish('unchanged', outcome, { logLine: outcome });
  }
  if (followsUpstream) {
    const control = readControlPlaneRecord(controlFile);
    const waiting = await updateWait(tip, previous, ports, control, updateNowPath(dirname(dirname(file))));
    if (waiting) return finish('unchanged', waiting.reason, { logLine: waiting.reason, control: { waiting } });
    if (control?.waiting) await noteControl({ waiting: null });
  }
  if (await ports.serves?.(tip).catch(() => false)) {
    await ports.checkout(tip);
    await ports.pin(tip);
    await finish('unchanged', `already serving ${short(tip)}`, {
      control: { commit: tip, failedStep: null, failedReason: null, failedAt: null },
      deploy: { tip, failed: null, reason: null, verified: gated === tip },
    });
    log(`[mainworks-deploy] ${short(tip)} already serves healthy; recorded as serving`);
    return 'unchanged';
  }
  const before = await ports.database().catch(() => null);
  try {
    await run(tip);
    const nowIso = new Date().toISOString();
    await finish('deployed', `deployed ${short(tip)}`, {
      control: { commit: tip, updatedAt: nowIso, failedStep: null, failedReason: null, failedAt: null, retried },
      deploy: { tip, failed: null, reason: null, verified: gated === tip },
    });
    log(`[mainworks-deploy] serving ${short(tip)}`);
  } catch (error) {
    const reason = message(error), step = (error as { step?: string }).step;
    const failedPatch = { failedStep: step ?? null, failedReason: reason.slice(0, 2000), failedAt: new Date().toISOString() };
    if (!previous) {
      const outcome = `deploy of ${short(tip)} failed: ${reason.slice(0, 200)}`;
      return finish('rolled-back', outcome, { logLine: outcome, control: failedPatch, deploy: { tip: null, failed: tip, reason }, deployFirst: true });
    }
    if (step === 'build') {
      const outcome = `build of ${short(tip)} failed; keeping ${short(previous)}`;
      return finish('rolled-back', outcome, { logLine: `${outcome}: ${reason}`, control: failedPatch, deploy: { tip: previous, failed: tip, reason }, deployFirst: true });
    }
    {
      const [after, supported, migrates] = await Promise.all([ports.database().catch(() => null), ports.schema(previous).catch(() => null), ports.schema(tip).catch(() => null)]);
      const ceiling = supported ?? before, reached = after ?? migrates;
      if (ceiling === null || reached === null || reached > ceiling) {
        const why = after !== null && before !== null && after > before ? `it migrated the database from generation ${before} to ${after}` : `the database may be at generation ${reached ?? 'unknown'}, past the ${ceiling ?? 'unknown'} the previous tip supports`;
        log(`[mainworks-deploy] ${short(tip)} ${reason}; kept: ${why}, which the previous tip would refuse`);
        await ports.pin(tip).catch(failed => log(`[mainworks-deploy] the pin of ${short(tip)} failed: ${message(failed)}`));
        await ports.checkout(tip).catch(failed => log(`[mainworks-deploy] the checkout of ${short(tip)} failed: ${message(failed)}`));
        const nowIso = new Date().toISOString();
        return finish('kept', `kept ${short(tip)} after ${step ?? 'deploy'} failed`, {
          control: { commit: tip, updatedAt: nowIso, failedStep: step ?? null, failedReason: `${reason}; kept because ${why}`.slice(0, 2000), failedAt: nowIso },
          deploy: { tip, failed: null, reason: `${reason}; kept because ${why}` },
        });
      }
    }
    if (step === 'restart' && (error as { timedOut?: boolean }).timedOut && await probeHealth(() => ports.health(previous))) {
      const outcome = `restart of ${short(tip)} failed; keeping ${short(previous)}`;
      return finish('rolled-back', outcome, { logLine: `${outcome}: ${reason}`, control: failedPatch, deploy: { tip: previous, failed: tip, reason }, deployFirst: true });
    }
    log(`[mainworks-deploy] ${short(tip)} ${reason}; rolling back to ${short(previous)}`);
    const outcome = await restore(previous, tip, reason, 1);
    await noteControl(failedPatch);
    return outcome;
  }
  await ports.prune(previous ? [tip, previous] : [tip]).catch(error => log(`[mainworks-deploy] the image prune after ${short(tip)} failed: ${message(error)}`));
  return 'deployed';
}

/** `upgrade --watch`: runs passes at `intervalMs`, logging startup release and recording failed passes. */
export async function watchMain(file: string, ports: DeployWatchPorts, options: { intervalMs: number; once?: boolean; signal?: AbortSignal; log?: (line: string) => void; repository?: string | null; handover?: (tip: string) => Promise<void>; release?: string | null }) {
  const log = options.log ?? (line => console.error(line));
  log(`[mainworks-deploy] deploy watch started (release ${options.release ? short(options.release) : 'unknown'})`);
  const controlFile = controlPlaneRecordPath(dirname(dirname(file)));
  for (;;) {
    let served: Awaited<ReturnType<typeof deployOnce>> | undefined;
    try { served = await deployOnce(file, ports, log, options.repository ?? null); } catch (error) {
      const reason = message(error);
      log(`[mainworks-deploy] the pass failed and runs again: ${reason}`);
      await patchControlPlaneRecord(controlFile, readDeployRecord(file)?.tip ?? null, { lastPassAt: new Date().toISOString(), lastPassOutcome: `pass failed: ${reason.slice(0, 200)}` }).catch(() => {});
    }
    if ((served === 'deployed' || served === 'kept') && options.handover) await options.handover(readDeployRecord(file)?.tip ?? '');
    if (options.once || options.signal?.aborted) return;
    try { await delay(options.intervalMs, undefined, { signal: options.signal }); } catch { return; }
  }
}

/** Release handover: after serving a new tip, repoint the launcher and exit so restart loads the new code. */
export const releaseHandover = (running: () => string | null, stop: () => void, repoint: () => Promise<string | null> = async () => null, log: (line: string) => void = line => console.error(line)) => {
  let reported: string | null = null;
  return async (tip: string) => {
    if (!tip || running() === tip) return;
    const refused = await repoint();
    if (refused) {
      if (reported !== tip) log(`[mainworks-deploy] the watch stays on ${running()?.slice(0, 12) ?? 'its release'} and does not hand over to ${short(tip)}: ${refused}`);
      reported = tip;
      return;
    }
    stop();
    throw Object.assign(new Error(`[mainworks-deploy] the watch hands itself over to ${short(tip)}: it serves code this process is not running, and the restart loads it`), { releaseHandover: true });
  };
};

export interface ManagedDeploy {
  repository: string;
  configured: boolean;
  tip: string | null;
  at: string | null;
  main: string | null;
  pending: number | null;
}

async function readMainAndPending(baseBranch: string, commit: string | null, read: (args: readonly string[]) => Promise<string | null>, quiet = false) {
  let main: string | null = null, pending: number | null = null;
  const safeRead = async (args: readonly string[]) => { try { return (await read(args))?.trim() ?? null; } catch { return null; } };
  for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`]) {
    const sha = await safeRead(quiet ? ['rev-parse', '--verify', '--quiet', ref] : ['rev-parse', '--verify', ref]);
    if (sha && /^[0-9a-f]{40}$/.test(sha)) { main = sha; break; }
  }
  if (commit && main) {
    const count = await safeRead(['rev-list', '--count', `${commit}..${main}`]);
    pending = count && /^\d+$/.test(count) ? Number(count) : null;
  }
  return { main, pending };
}

export async function managedDeploy(repository: string, baseBranch: string, root: string | null | undefined, git?: GitRunner | null): Promise<ManagedDeploy> {
  const record = root ? readDeployRecord(deployRecordPath(root)) : null;
  const configured = !!record && record.repository?.toLowerCase() === repository.toLowerCase();
  const { main, pending } = root && git
    ? await readMainAndPending(baseBranch, configured ? record!.tip : null, async args => { const out = await git(args); return out.status === 0 ? out.stdout : null; }, true)
    : { main: null, pending: null };
  return { repository, configured, tip: configured ? record!.tip : null, at: configured && record!.tip ? record!.at : null, main, pending };
}

// Every /api/status read asks this of the same directory: it is read once, not on each poll's event loop turn.
const toplevels = new Map<string, string | null>();
export const repositoryToplevel = (directory: string): string | null => {
  if (!toplevels.has(directory)) {
    try { toplevels.set(directory, execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { return null; }
  }
  return toplevels.get(directory)!;
};

// A commit's graphyard.json, or its absence, never changes: main's is read once, not twice on every status poll.
const configs = new Map<string, Promise<string>>();
export const configJsonAt = (git: GitRead, commit: string): Promise<string> => {
  if (configs.size >= 64) configs.clear();
  if (!configs.has(commit)) configs.set(commit, git(['show', `${commit}:graphyard.json`]));
  return configs.get(commit)!;
};

export type GitRead = (args: readonly string[]) => Promise<string>;

export interface ServingReport {
  onboarding: AppOnboarding;
  unconfigured: boolean;
  commit: string | null;
  main: string | null;
  deployedAt: string | null;
  atMain: boolean | null;
  failedDeploy: { tip: string | null; reason: string | null; restoring: string | null } | null;
  pending: number | null;
  serve: { url: string | null; failure: { commit: string; reason: string | null } | null; check: ServeCheck | null } | null;
}

export async function servingReport(root: string | null | undefined, repository: string, baseBranch: string, git?: GitRead | null): Promise<ServingReport> {
  const record = root ? readDeployRecord(deployRecordPath(root)) : null;
  const serve = root ? readServeRecord(serveRecordPath(root)) : null;
  const configured = !!record && record.repository?.toLowerCase() === repository.toLowerCase();
  const commit = serve?.commit ?? (configured ? record!.tip : null);
  const failed = serve?.failed ? { tip: serve.failed, reason: serve.reason }
    : !serve && configured && record!.failed ? { tip: record!.failed, reason: record!.reason } : null;
  const { main, pending } = root && git
    ? await readMainAndPending(baseBranch, commit, git)
    : { main: null, pending: null };
  let onboarding = appOnboarding(null);
  if (main && git) {
    try { onboarding = appOnboarding(JSON.parse(await configJsonAt(git, main))); } catch { /* missing or invalid */ }
  }
  return {
    onboarding,
    unconfigured: !commit && !configured,
    commit, main,
    deployedAt: serve?.commit ? serve.started ?? serve.at : configured && record!.tip ? record!.at : null,
    atMain: commit && main ? commit === main : null,
    failedDeploy: failed ? { tip: failed.tip, reason: failed.reason, restoring: !serve && configured ? record!.restore ?? null : null } : null,
    pending,
    serve: serve ? { url: serve.url ?? null, failure: serve.failed ? { commit: serve.failed, reason: serve.reason } : null, check: serve.check ?? null } : null,
  };
}

function declaredHealthUrl(root: string | null | undefined): string | null {
  if (!root) return null;
  const url = readJsonRecord<{ app?: { healthUrl?: unknown } }>(join(root, 'graphyard.json'))?.app?.healthUrl;
  return typeof url === 'string' && /^https?:\/\//.test(url) ? url : null;
}

let health: { url: string; at: number; commit: string | null } | null = null;
async function healthCommit(url: string, now: number, fetcher: typeof fetch): Promise<string | null> {
  const ask = () => servedCommit(url, fetcher).catch(() => null);
  if (health?.url !== url) {
    const entry = health = { url, at: now, commit: null as string | null };
    return entry.commit = await ask();
  }
  if (now - health.at >= 60_000) {
    const entry = health; entry.at = now;
    void ask().then(commit => { entry.commit = commit; });
  }
  return health.commit;
}

export interface LiveRelease { commit: string; waiting: string[] }

export async function liveRelease(root: string | null | undefined, served: string | null, main: string | null, work: readonly Pick<Work, 'key' | 'stage' | 'delivery'>[], git: GitRead | null | undefined, options: { now?: number; fetcher?: typeof fetch } = {}): Promise<LiveRelease | null> {
  const url = declaredHealthUrl(root);
  const answered = url ? await healthCommit(url, options.now ?? Date.now(), options.fetcher ?? fetch) : null;
  if (!git || !main || !(answered ?? served)) return null;
  try {
    const commit = (await git(['rev-parse', '--verify', `${answered ?? served}^{commit}`])).trim();
    const notLive = new Set((await git(['rev-list', `${commit}..${main}`])).split('\n').map(line => line.trim()).filter(Boolean));
    return { commit, waiting: work.filter(item => item.stage === 'done' && item.delivery?.mergeSha && notLive.has(item.delivery.mergeSha)).map(item => item.key) };
  } catch { return null; }
}
