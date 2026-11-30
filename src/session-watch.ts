import { reservedCpuPrefix, reservedCpuProperties } from './reserved-cpus.js';
// Concern: `mainworks watch`'s worker supervision — the systemd scope a session runs in, process-tree
// signalling, lease renewal through control-plane restarts, the headless run log and surrender.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { maskSecrets } from './redaction.js';
import { sessionScopeProperties } from './session-share.js';
import { setTimeout as delay } from 'node:timers/promises';
import { unknownWorkCode } from './model/refusal.js';
import { setting } from './setting.js';

interface Renewal { lease: { epoch: number; expiresAt: string } | null; updatedAt: string }

export interface Containment {
  command: string;
  args: string[];
  /** The systemd scope unit the session runs in, named in a failure to verify it empty. */
  unit?: string;
  signal: (signal: NodeJS.Signals) => void;
  empty: () => boolean;
}

export function systemdContainment(command: string, args: string[], run: typeof execFileSync = execFileSync, properties = sessionScopeProperties()): Containment {
  run('systemctl', ['--user', 'show-environment'], { stdio: 'ignore' });
  const unit = `graphyard-watch-${process.pid}-${randomUUID()}.scope`;
  return {
    command: 'systemd-run', unit,
    args: ['--user', '--scope', '--quiet', `--unit=${unit}`, ...properties, ...reservedCpuProperties(), '--', ...reservedCpuPrefix(), command, ...args],
    signal: signal => { run('systemctl', ['--user', 'kill', '--kill-whom=all', `--signal=${signal}`, unit], { stdio: 'ignore' }); },
    empty: () => {
      const query = ['--user', 'show', '--property=LoadState', '--property=ActiveState', unit];
      const unloaded = (output: unknown) => String(output ?? '').split(/\r?\n/).some(line => line.trim() === 'LoadState=not-found');
      try {
        const properties = String(run('systemctl', query, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
        if (unloaded(properties)) return true;
        const state = properties.split(/\r?\n/).find(line => line.startsWith('ActiveState='))?.slice('ActiveState='.length);
        return state === 'inactive' || state === 'failed';
      } catch (error) {
        // A transient scope may be unloaded between process exit and verification.
        // Only systemd's structured LoadState can turn a failed query into success;
        // transport, manager and all other query failures remain unverifiable.
        if (unloaded((error as { stdout?: unknown }).stdout)) return true;
        throw error;
      }
    },
  };
}

export type ProcessRecord = { ppid: number; identity: string };

export function captureTrackedRoot(rootPid: number, supervisedPids: Map<number, string>, root: ProcessRecord | null) {
  if (root) supervisedPids.set(rootPid, root.identity);
}

export function linuxProcessRecord(stat: string): ProcessRecord | null {
  const end = stat.lastIndexOf(') ');
  if (end < 0) return null;
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  const ppid = Number(fields[1]), starttime = fields[19];
  return Number.isSafeInteger(ppid) && ppid >= 0 && /^\d+$/.test(starttime ?? '') ? { ppid, identity: starttime } : null;
}

function processTable(): Map<number, ProcessRecord> {
  const records = new Map<number, ProcessRecord>();
  if (process.platform !== 'linux') return records;
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const record = linuxProcessRecord(readFileSync(`/proc/${name}/stat`, 'utf8'));
        if (record) records.set(Number(name), record);
      } catch {}
    }
  } catch {}
  return records;
}

function processRecord(pid: number): ProcessRecord | null {
  try { return linuxProcessRecord(readFileSync(`/proc/${pid}/stat`, 'utf8')); }
  catch { return null; }
}

export function signalTrackedProcesses(rootPid: number, supervisedPids: Map<number, string>, rows: Map<number, ProcessRecord>, signal: NodeJS.Signals, kill: (pid: number, signal: NodeJS.Signals) => void = process.kill) {
  const pending = [...supervisedPids.keys()];
  while (pending.length) {
    const parent = pending.shift()!;
    if (rows.get(parent)?.identity !== supervisedPids.get(parent)) {
      supervisedPids.delete(parent);
      continue;
    }
    for (const [pid, record] of rows) if (record.ppid === parent && !supervisedPids.has(pid)) {
      supervisedPids.set(pid, record.identity); pending.push(pid);
    }
  }
  for (const [pid, identity] of [...supervisedPids].reverse()) {
    if (rows.get(pid)?.identity !== identity) { supervisedPids.delete(pid); continue; }
    try { kill(pid, signal); } catch {}
  }
}

/**
 * How a supervisor ends its attempt when its agent is gone. A supervisor exists to run one agent
 * under one lease; a heartbeat it keeps sending after the agent is gone keeps the item owned by a
 * worker that cannot act, so `surrender` ends the attempt on the record before the supervisor exits.
 */
export interface SupervisedSession {
  /** Records the cause on the assignment and releases the lease. */
  surrender?: (cause: string) => Promise<void>;
}

const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as { code?: string }).code === 'EPERM'; } };

async function postAssignment(url: string, token: string, path: string, body: unknown) {
  const response = await fetch(`${url.replace(/\/+$/, '')}/api/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const text = await response.text();
  // The status rides on the error, so a refusal (a 409 after `complete`) is final and a deploy's 5xx is retried (GY-1506).
  if (!response.ok) throw Object.assign(new Error(`${path} refused: ${text.slice(0, 200)}`), { status: response.status, confirmedRefusal: response.status < 500 && ![408, 429].includes(response.status) });
}

/**
 * The worker protocol a supervisor follows when its session is gone: release the lease with the
 * cause, in one lease-authorised mutation.
 *
 * The cause rides on the release and is kept on its event, so the ledger still says why the
 * attempt ended early, and the attempt ends as released rather than as a silent lapse. It is not
 * a blocked report: a blocked report ends the attempt and stands on the item (GY-1008), which
 * would leave the freed item waiting for somebody to clear a condition that is already over.
 *
 * The assignment comes from this supervisor's own `watch KEY EPOCH --` command line and its
 * credential from its own environment, so no caller has to supply either; a supervisor that can
 * read neither surrenders nothing and simply stops.
 */
export function assignmentSurrender(epoch: number, argv: string[] = process.argv, env: NodeJS.ProcessEnv = process.env, post = postAssignment) {
  const assignment = watchAssignment(argv);
  const url = setting('URL', env), token = setting('TOKEN', env);
  if (!assignment || Number(assignment.epoch) !== epoch || !url || !token) return undefined;
  return async (cause: string) => {
    const body = { epoch, cause: `Watch supervisor ended attempt ${epoch}: ${cause}`.slice(0, 2000) };
    await throughRestart(() => post(url, token, `work/${assignment.key}/release`, body), performance.now() + controlPlaneRestartWindowMs);
  };
}

/** How long a supervised session may show no activity before its attempt ends (GY-3961, GY-4017). */
export const sessionIdleMs = 30 * 60_000;
/** CPU a session's processes must use between two looks to count as working; an idle timer uses far less (GY-4017). */
export const sessionCpuActiveMs = 50;

/** CPU milliseconds used so far by the session rooted at PID: its own systemd scope's cpu.stat less this supervisor's own share, or its process tree's times. */
export function sessionCpuMs(pid: number | undefined): number {
  if (!pid || process.platform !== 'linux') return 0;
  try {
    const group = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find(line => line.startsWith('0::'))?.slice(3);
    if (group && /^graphyard-.*\.scope$/.test(basename(group))) {
      const usage = Number(/^usage_usec (\d+)$/m.exec(readFileSync(`/sys/fs/cgroup${group}/cpu.stat`, 'utf8'))?.[1]);
      const own = readFileSync('/proc/self/cgroup', 'utf8').includes(`0::${group}\n`) ? process.cpuUsage() : { user: 0, system: 0 };
      if (Number.isFinite(usage)) return (usage - own.user - own.system) / 1000;
    }
  } catch { /* no scope to read: count the process tree */ }
  const rows = new Map<number, { ppid: number; ticks: number }>();
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
        rows.set(Number(name), { ppid: Number(fields[1]), ticks: fields.slice(11, 15).reduce((sum, field) => sum + Number(field), 0) });
      } catch {}
    }
  } catch {}
  // utime, stime and the reaped children's cutime, cstime, in USER_HZ (100) ticks.
  let ticks = 0;
  const pending = [pid];
  while (pending.length) {
    const parent = pending.pop()!;
    ticks += rows.get(parent)?.ticks ?? 0;
    for (const [child, row] of rows) if (row.ppid === parent) pending.push(child);
  }
  return ticks * 10;
}

/** The newest change under DIRECTORY: the latest mtime of any file or directory in it, .git and node_modules aside. */
export function newestChange(directory: string): number {
  let newest = 0;
  const walk = (path: string) => {
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); newest = Math.max(newest, statSync(path).mtimeMs); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else try { newest = Math.max(newest, statSync(child).mtimeMs); } catch {}
    }
  };
  walk(directory);
  return newest;
}

/**
 * Whether a session did anything since the last look (GY-4017): its run log grew, its processes
 * used CPU, or a file in its worktree changed. A Claude session prints only its final result, so
 * output alone cannot tell a working session from a hung one.
 */
export function sessionActivity(log: string, worktree: string, pid: () => number | undefined) {
  const size = () => { try { return statSync(log).size; } catch { return 0; } };
  let last = { log: size(), cpu: sessionCpuMs(pid()), tree: newestChange(worktree) };
  return () => {
    const next = { log: size(), cpu: sessionCpuMs(pid()), tree: last.tree };
    const active = next.log !== last.log || next.cpu - last.cpu >= sessionCpuActiveMs || (next.tree = newestChange(worktree)) !== last.tree;
    last = next;
    return active;
  };
}

/** How long before the lease's own expiry a supervisor stops retrying a failed renewal (GY-274). */
export const renewalSafetyMarginMs = 15_000;
/** How long a builder session keeps working and retrying lease renewal when the control plane is unreachable (connection error or 5xx) (GY-3785). */
export const renewalUnreachableRetryMs = 5 * 60_000;
/**
 * Whether a failed lease renewal is a connection error or 5xx (control plane unreachable or restarting):
 * the builder keeps working and retries renewal for up to `renewalUnreachableRetryMs` (5 minutes).
 * Definite refusals (409, unknownWorkCode) and unanswered hung requests are not unreachable errors.
 */
export function unreachableRenewalFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (definiteRenewalRefusal(error)) return false;
  const { status, unanswered, code } = error as { status?: unknown; unanswered?: unknown; code?: unknown };
  if (unanswered === true) return false;
  if (typeof status === 'number') return status >= 500;
  if (typeof code === 'string' && /^ECONN(RESET|REFUSED|ABORTED)|^ETIMEDOUT$|^EPIPE$|^E(HOST|NET)UNREACH$|^EAI_AGAIN$/.test(code)) return true;
  if (error instanceof TypeError || error instanceof SyntaxError) return true;
  if (error instanceof Error && /Control plane unreachable|fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(error.message)) return true;
  return false;
}
/**
 * Whether a failed renewal is the server's definite answer rather than a transient failure: a
 * renewal that came back for another epoch, or the 409 Conflict every epoch, lease and ownership
 * refusal carries. A network error, a timeout, a 5xx, a 408 or 429, or a proxy's page during a
 * deploy is transient, and the lease that is still running is what decides whether the worker
 * stops. So is any other 4xx (GY-392): a 401 or 403 from an expired or rotated token, or a 404
 * from a mis-routed proxy, says nothing about the lease, so the worker keeps it until it lapses.
 * The one 404 that is definite is the server's own refusal of an item it does not have (GY-448),
 * which carries `unknownWorkCode` in its body: that item has no lease left to keep.
 * An error that carries no status falls back to the client's own classification of the refusal.
 */
export function definiteRenewalRefusal(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const { confirmedRefusal, status, definite } = error as { confirmedRefusal?: unknown; status?: unknown; definite?: unknown };
  if (definite === true) return true;
  if (status === 404) return confirmedRefusal === true && refusalCode(error) === unknownWorkCode;
  if (typeof status === 'number') return status === 409;
  return confirmedRefusal === true;
}

/** The `code` a refused response carried, read from the error the client threw with the body as its message. */
function refusalCode(error: object) {
  const body = (error as { body?: unknown }).body;
  if (body && typeof body === 'object') return (body as { code?: unknown }).code;
  if (!(error instanceof Error)) return undefined;
  try { return JSON.parse(error.message)?.code; } catch { return undefined; }
}

/**
 * How long the server keeps a lease after a renewal it failed server-side (GY-558): it recorded the
 * failure and answered 503 with `renewalFault` (`graceUntil`, and its own `now`), so the lease stays
 * valid for that remainder and the supervisor keeps retrying through it. Null for any other failure.
 */
export function renewalGraceMs(error: unknown): number | null {
  let grace = (error as { renewalFault?: { graceUntil?: string; now?: string } } | null)?.renewalFault;
  if (!grace && error instanceof Error) { try { grace = JSON.parse(error.message)?.renewalFault; } catch { return null; } }
  const ms = Date.parse(grace?.graceUntil ?? '') - Date.parse(grace?.now ?? '');
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * How long a supervisor keeps retrying a control-plane call it cannot do without — the item
 * lookup and the first renewal — through a
 * transient failure (GY-1506). A deploy restarts the server for about a minute, answering 502s,
 * dropped connections and "Startup validation has not completed; retry shortly"; three tries
 * 100 ms apart gave up inside it, the worker never launched and its lease lapsed as a loss.
 */
export const controlPlaneRestartWindowMs = 90_000;
/**
 * Whether a failed control-plane call is the restart a retry outlasts (GY-1506): a 5xx, 408 or 429,
 * a 4xx without the server's own error body (a proxy's page), or a call that never got an answer —
 * fetch's TypeError for a refused or dropped connection ("fetch failed", "terminated"), a timeout,
 * or a body that was not the server's JSON. The server's own refusal, the 409 every lease refusal
 * carries, a definite failure, or any other error is final.
 */
export function transientControlPlaneFailure(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const { confirmedRefusal, definite, status } = error as { confirmedRefusal?: unknown; definite?: unknown; status?: unknown };
  if (definite === true || confirmedRefusal === true) return false;
  if (typeof status === 'number') return status !== 409 && status >= 400;
  return error instanceof TypeError || error instanceof SyntaxError || ['TimeoutError', 'AbortError'].includes((error as Error).name);
}
/**
 * Run one control-plane call, retrying a transient failure with backoff until `until` (a
 * `performance.now()` deadline) passes (GY-1506). Any other failure is thrown at once; the last
 * transient one is thrown once the window closes.
 */
export async function throughRestart<T>(call: () => Promise<T>, until: number, options: { retryMs?: number; retryMaxMs?: number } = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await call(); }
    catch (error) {
      const wait = Math.min((options.retryMs ?? 1000) * 2 ** attempt, options.retryMaxMs ?? 10_000, until - performance.now());
      if (!transientControlPlaneFailure(error) || wait <= 0) throw error;
      console.error(`Mainworks control plane is unavailable (${(error instanceof Error ? error.message : String(error)).slice(0, 300)}); retrying in ${Math.round(wait)} ms.`);
      await delay(wait);
    }
  }
}
type ControlPlaneApi = (path: string, data?: unknown, requestId?: string) => Promise<any>;
/**
 * The CLI's `api` with each call retried through a control-plane restart until `until()` (GY-1506).
 * A call keeps one idempotency key across its retries, so a mutation the server applied before the
 * connection dropped is answered from its receipt rather than applied twice.
 */
export function restartTolerantApi(api: ControlPlaneApi, until: () => number, options: { retryMs?: number; retryMaxMs?: number } = {}): ControlPlaneApi {
  return (path, data, requestId = setting('REQUEST_ID') ?? randomUUID()) => throughRestart(() => api(path, data, requestId), until(), options);
}

/**
 * The one line `watch` (src/cli/workspace.ts) prints before its first control-plane call, naming the
 * item and epoch from its argv; the launcher quotes it as the starting detail of a supervisor still
 * setting up (GY-1033). \`supervise\` itself never prints it: it lives here, beside the supervisor the
 * line announces, only so tests can import it without loading the CLI command table.
 */
export const setupLine = (subject: string, epoch: number) => `mainworks: starting supervision of ${subject} epoch ${epoch}`;
// The deadline uses elapsed local time and server-reported duration, not synchronized clocks.
export async function supervise(command: string, args: string[], epoch: number, renew: () => Promise<Renewal>, options: { intervalMs?: number; graceMs?: number; safetyMarginMs?: number; retryMs?: number; retryMaxMs?: number; startupWindowMs?: number; attemptBoundMs?: number; unreachableRetryMs?: number; detached?: boolean; containment?: Containment; platform?: NodeJS.Platform; session?: SupervisedSession;
  /** GY-3259: the headless run log the agent's output is appended to, one redacted JSON line per output line with its time and stream. */ log?: string;
  /** GY-4017: the worktree whose file changes count as the session's activity; the supervisor's own directory by default. */ worktree?: string;
  /** Optional clock seam for deterministic timing tests. */ clock?: { now: () => number; setTimeout: (fn: () => void, ms?: number) => unknown; clearTimeout: (id: unknown) => void; setInterval: (fn: () => void, ms?: number) => unknown; clearInterval: (id: unknown) => void } } = {}) {
  const now = options.clock?.now ?? (() => performance.now());
  const scheduleTimeout = options.clock?.setTimeout ?? ((fn: () => void, ms?: number) => setTimeout(fn, ms));
  const cancelTimeout = options.clock?.clearTimeout ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const scheduleInterval = options.clock?.setInterval ?? ((fn: () => void, ms?: number) => setInterval(fn, ms));
  const cancelInterval = options.clock?.clearInterval ?? ((id: unknown) => clearInterval(id as ReturnType<typeof setInterval>));
  const sleep = (ms: number) => options.clock ? new Promise<void>(resolve => { scheduleTimeout(resolve, ms); }) : delay(ms);
  let deadline = 0, granted = 0, attempts = 0, unreachableUntil = 0;
  /** One renewal attempt, sequenced: a beat the supervisor already gave up on never moves the deadline. */
  const heartbeatAttempt = () => {
    const seq = ++attempts;
    return (async () => {
      const started = now();
      const result = await renew();
      if (seq !== attempts) throw Object.assign(new Error('Superseded lease renewal'), { superseded: true });
      const duration = Date.parse(result.lease?.expiresAt ?? '') - Date.parse(result.updatedAt);
      if (result.lease?.epoch !== epoch || !Number.isFinite(duration) || duration <= 0) throw Object.assign(new Error('Invalid lease renewal'), { definite: true });
      deadline = started + duration; granted = duration; unreachableUntil = 0;
      if (deadline <= now()) throw Object.assign(new Error('Lease expired during renewal'), { definite: true });
    })();
  };
  // The margin never exceeds a quarter of the lease the server granted, so a short lease still
  // gets its renewals; at the production 120 s lease it is the full 15 s.
  const margin = () => Math.min(options.safetyMarginMs ?? renewalSafetyMarginMs, granted / 4);
  const retryMs = options.retryMs ?? 1000, retryMaxMs = options.retryMaxMs ?? 10_000;
  const unreachableRetryMs = options.unreachableRetryMs ?? renewalUnreachableRetryMs;
  const effectiveDeadline = () => Math.max(deadline, unreachableUntil);
  /** A renewal the plane did not answer within the attempt's bound (GY-1791): retried afresh, never an answer. */
  const unanswered = () => Object.assign(new Error('Lease renewal went unanswered past its attempt bound'), { name: 'TimeoutError', unanswered: true });
  /**
   * One renewal, retried with backoff while the lease still has more than the safety margin left
   * (GY-274). A deploy restarts the server for about a minute and its first reconcile used to hold
   * the pool; the lease is 120 s precisely so that a worker survives that. Returns 'renewed', or
   * 'refused' on the server's definite answer, or 'lapsing' when the retry window closed; a
   * lapsing lease is left to the expiry timer, which stops the worker only once it has expired.
   * Between retries the session is checked for orphaning as the interval tick would (GY-392), so
   * a supervisor whose worker is gone during an outage surrenders at once rather than after the
   * whole backoff.
   *
   * Each attempt is bounded (GY-1791): a request the plane never answers — a black-holed deploy, a
   * stalled plane — used to hold this loop for the whole client timeout (two minutes, the lease
   * itself), so one hung request consumed every chance the lease had left and a plane that came
   * back with a minute of lease to spare still lost it. Now an attempt the plane has not answered
   * within `attemptBoundMs` (the safety margin by default: 15 s at the production lease) is given
   * up on — a response landing later is superseded and cannot move the deadline of an attempt that
   * was abandoned — and the retry sends a fresh request, which a recovered plane answers. What never
   * moves is the deadline: an unanswered request authorises nothing, so the worker still stops at
   * the expiry the server last issued, and only a renewal the server actually answered extends it
   * (a worker whose own network path alone is down must not outlive the lease the server expired).
   */
  async function renewWithRetry(stopped: () => boolean, orphaned: () => string | null = () => null, extended: () => void = () => {}): Promise<'renewed' | 'refused' | 'lapsing' | 'stopped' | { orphaned: string }> {
    for (let attempt = 0; ; attempt++) {
      // Do not give up before the lease actually expires: a renewal attempted inside the safety
      // margin can still renew on a live plane or observe ECONNREFUSED/5xx on a restarting plane
      // and enter the unreachable retry window (GY-4177).
      if (attempt === 0 && effectiveDeadline() <= now()) return 'lapsing';
      const started = now();
      // The attempt waits no longer than its bound, and never past the effective deadline; the
      // losing timer is cleared whichever side settles the race, so a renewed lease retains no
      // timer until its expiry. An infinite bound awaits the request however long it hangs.
      const attemptBound = options.attemptBoundMs ?? margin();
      const bound = Math.max(1, Math.min(attemptBound, effectiveDeadline() - started));
      let unansweredTimer: unknown;
      const beat = heartbeatAttempt(); beat.catch(() => { /* the race below answers this attempt; an abandoned one is superseded */ });
      try {
        await (Number.isFinite(attemptBound) ? Promise.race([beat, new Promise<never>((_, reject) => { unansweredTimer = scheduleTimeout(() => reject(unanswered()), bound); })]) : beat);
        return 'renewed';
      }
      catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 300) : String(error);
        if (definiteRenewalRefusal(error)) { console.error(`Mainworks refused the lease renewal: ${reason}`); return 'refused'; }
        // The bound closed on a request that never answered: the in-flight beat is superseded, so a
        // response landing now cannot move the deadline of an attempt that was given up on.
        if ((error as { unanswered?: boolean }).unanswered === true) attempts++;
        // GY-3785: a connection error or 5xx means the control plane is unreachable or restarting;
        // keep working and retry renewal for up to 5 minutes so an update costs a pause, not the attempt.
        if (unreachableRenewalFailure(error) && unreachableUntil === 0 && unreachableRetryMs > 0) {
          unreachableUntil = started + unreachableRetryMs;
          extended();
        }
        // A server-side failure the server recorded keeps the lease for its grace (GY-558): the
        // deadline moves out to it, measured from when this attempt was sent, and retries go on.
        const grace = renewalGraceMs(error);
        if (grace !== null && started + grace > deadline) {
          deadline = started + grace; extended();
          console.error(`Mainworks recorded the failed renewal server-side; the lease is kept for ${Math.round(grace / 1000)}s more while renewal is retried.`);
        }
        const window = Math.max(deadline - margin(), unreachableUntil) - now();
        const wait = Math.min(retryMs * 2 ** attempt, retryMaxMs, window);
        if (wait <= 0) {
          console.error(`Mainworks lease renewal is still failing (${reason}); retries stop and the worker stops if the lease expires.`);
          return 'lapsing';
        }
        console.error(`Mainworks lease renewal failed transiently (${reason}); retrying in ${Math.round(wait)} ms with ${Math.round((effectiveDeadline() - now()) / 1000)}s left.`);
        await sleep(wait);
        if (stopped()) return 'stopped';
        const cause = orphaned();
        if (cause) return { orphaned: cause };
      } finally { cancelTimeout(unansweredTimer); }
    }
  }
  // The first renewal has no lease of its own to measure a retry window by, so it rides out a
  // control-plane restart for the restart window instead (GY-1506); a definite refusal still stops it.
  await throughRestart(heartbeatAttempt, now() + (options.startupWindowMs ?? controlPlaneRestartWindowMs), { retryMs, retryMaxMs });
  const env = { ...process.env };
  for (const key of ['GRAPHYARD_PRINCIPALS', 'MAINWORKS_PRINCIPALS', 'DATABASE_URL', 'GITHUB_PRIVATE_KEY', 'GITHUB_PRIVATE_KEY_FILE', 'GITHUB_WEBHOOK_SECRET']) delete env[key];
  const platform = options.platform ?? process.platform;
  const detached = options.detached ?? platform !== 'win32';
  if (!detached && platform !== 'linux' && !options.containment) throw new Error(`Foreground worker supervision requires durable containment and is not supported on ${platform}`);
  const containment = options.containment ?? (!detached && platform === 'linux' ? systemdContainment(command, args) : undefined);
  const surrender = options.session?.surrender ?? assignmentSurrender(epoch);
  return new Promise<number>((resolve, reject) => {
    let child: ReturnType<typeof spawn> | undefined;
    let stopping = false, pending = false, prelaunchInterrupted = false, finished = false;
    let scopeSeen = false, restarting = false;
    const supervisedPids = new Map<number, string>();
    let expiry: unknown;
    let timer: unknown;
    // The release of an attempt whose agent ended on its own, which the supervisor finishes before it exits.
    let ending: Promise<void> | undefined;
    const finish = (error: unknown, code?: number) => {
      if (finished) return;
      finished = true;
      process.off('SIGTERM', interrupted); process.off('SIGINT', interrupted); process.off('SIGHUP', interrupted);
      void Promise.resolve(ending).then(() => { if (error) reject(error); else resolve(code!); });
    };
    const signalGroup = (signal: NodeJS.Signals) => {
      if (!child?.pid) return;
      if (containment) {
        try { containment.signal(signal); return; }
        catch { /* fall back to the process group */ }
      }
      if (detached && platform !== 'win32') { try { process.kill(-child.pid, signal); } catch {} return; }
      if (platform === 'win32') { try { child.kill(signal); } catch {} return; }
      const rows = processTable();
      signalTrackedProcesses(child.pid, supervisedPids, rows, signal);
    };
    const interrupted = (signal: NodeJS.Signals) => {
      if (!child) { prelaunchInterrupted = true; return; }
      endedOnItsOwn(`the supervisor received ${signal}`);
      stop(1);
    };
    function stop(code: number) {
      if (stopping) return;
      stopping = true; cancelInterval(timer); cancelTimeout(expiry);
      signalGroup('SIGTERM');
      // A detached agent's process group that has emptied needs no grace (GY-3715): the supervisor
      // finishes at once rather than waiting the full grace after an agent that already exited.
      const groupGone = () => { if (!detached || platform === 'win32' || containment || !child?.pid) return false; try { process.kill(-child.pid, 0); return false; } catch { return true; } };
      if (groupGone()) { finish(null, code); return; }
      const poll = scheduleInterval(() => { if (groupGone()) { cancelInterval(poll); cancelTimeout(kill); finish(null, code); } }, 50);
      // Keep this timer referenced even if the group leader exits first.
      const kill = scheduleTimeout(async () => {
        cancelInterval(poll);
        signalGroup('SIGKILL');
        finish(null, code);
      }, options.graceMs ?? 5000);
    }
    const armDeadline = () => { cancelTimeout(expiry); expiry = scheduleTimeout(() => stop(1), Math.max(0, effectiveDeadline() - now())); };
    /**
     * Why there is nothing left to supervise, or null while the agent is still there.
     *
     * The child's own exit event is the ordinary path; this is the check that does not depend on
     * it, because a supervisor that never receives it is exactly the failure this answers. An
     * absence counts only once presence was observed: a scope that has not activated yet must never
     * read as a session that has ended.
     */
    const orphaned = (): string | null => {
      if (!child?.pid || restarting) return null;
      if (!processAlive(child.pid)) return `the agent process (pid ${child.pid}) has exited`;
      if (containment) {
        let empty: boolean | null = null;
        try { empty = containment.empty(); } catch { empty = null; }
        if (empty === false) scopeSeen = true;
        else if (empty === true && scopeSeen) return 'the worker containment scope holds no process, so the agent has exited';
      }
      return null;
    };
    // The lease outlives several of these checks, so an orphaned supervisor is found, surrenders
    // its assignment and stops well inside one lease period.
    const surrenderAssignment = async (cause: string) => {
      if (!surrender) return;
      try { await surrender(cause); }
      catch (error) { console.error(`Mainworks could not release the lease after the worker session ended: ${error instanceof Error ? error.message : String(error)}`); }
    };
    /**
     * An agent that exited, or a supervisor told to stop, before the lease said so (GY-1506): the
     * attempt is over, so its lease is released with the cause rather than left to lapse into a
     * lease loss two minutes later. A supervisor already stopping — on a refused or lapsed lease,
     * or an orphaned session it surrendered — has nothing left to release. After `complete` the
     * release is refused, harmlessly: the lease it would end is already gone.
     */
    function endedOnItsOwn(cause: string) {
      if (stopping || ending) return;
      ending = surrenderAssignment(cause);
    }
    process.on('SIGTERM', interrupted); process.on('SIGINT', interrupted); process.on('SIGHUP', interrupted);
    void (async () => {
      try {
        if (prelaunchInterrupted) { finish(null, 1); return; }
        // GY-4018: a resume the runtime cannot find the conversation for starts the same attempt fresh, under this lease.
        let fresh = options.log ? freshCommand(options.log) : null;
        const launch = (file: string, words: string[]) => {
          // GY-4006: a start with no scope of its own begins under the reserved CPUs' affinity, as every launch does; a scope's own launch already carries it.
          const started = file === containment?.command ? [file, ...words] : [...reservedCpuPrefix(), file, ...words];
          const logStart = options.log ? fileSize(options.log) : 0;
          child = spawn(started[0]!, started.slice(1), { stdio: options.log ? ['inherit', 'pipe', 'pipe'] : 'inherit', detached, env });
          if (options.log) for (const stream of ['stdout', 'stderr'] as const) runLogLines(child[stream]!, stream, options.log);
          child.on('error', error => { console.error(error.message); stop(1); });
          child.on('exit', async (code, signal) => {
            if (code && fresh && options.log && !stopping) {
              const exited = child!;
              restarting = true;
              await new Promise(done => { exited.once('close', done); setTimeout(done, 1000).unref(); });
              restarting = false;
              if (unresumable(stderrSince(options.log, logStart)) && !stopping) {
                const [next, ...rest] = fresh; fresh = null;
                appendRunLogLine(options.log, 'stderr', 'mainworks: the earlier conversation could not be resumed; starting a fresh session with the usual prompt');
                launch(next!, rest);
                return;
              }
            }
            endedOnItsOwn(`the agent process exited (${signal ?? `code ${code}`}) while its lease was live`); stop(code ?? 1);
          });
        };
        launch(containment?.command ?? command, containment?.args ?? args);
        // Never learn the fallback root from a later /proc snapshot: after this
        // child exits its numeric PID can identify an unrelated replacement.
        // Cache the kernel identity immediately after spawn, or leave fallback
        // traversal empty when the short-lived launcher is already gone.
        if (containment && !detached && platform === 'linux' && child?.pid) {
          captureTrackedRoot(child.pid, supervisedPids, processRecord(child.pid));
        }
        // GY-3961, GY-4017: a session with no output, CPU or worktree change for 30 minutes is hung; its attempt ends.
        const active = options.log ? sessionActivity(options.log, options.worktree ?? process.cwd(), () => child?.pid) : undefined;
        let activeAt = now();
        timer = scheduleInterval(async () => {
          if (pending || stopping) return;
          pending = true;
          const surrenderOrphaned = async (cause: string) => {
            cancelInterval(timer);
            console.error(`Mainworks worker supervision is ending the attempt: ${cause}. Releasing the lease and stopping.`);
            await surrenderAssignment(cause);
            stop(1);
          };
          try {
            const cause = orphaned();
            if (cause) { await surrenderOrphaned(cause); return; }
            if (active) {
              if (active()) activeAt = now();
              else if (now() - activeAt >= sessionIdleMs) { await surrenderOrphaned(`the session wrote no output, used no CPU and changed no file for ${Math.round(sessionIdleMs / 60_000)} minutes`); return; }
            }
            const renewal = await renewWithRetry(() => stopping, orphaned, () => { if (!stopping) armDeadline(); });
            if (typeof renewal === 'object') await surrenderOrphaned(renewal.orphaned);
            else if (renewal === 'renewed') { if (!stopping) armDeadline(); }
            else if (renewal === 'refused') { console.error('Mainworks lease cannot be renewed. Stopping worker.'); stop(1); }
          }
          catch { console.error('Mainworks lease cannot be renewed. Stopping worker.'); stop(1); }
          finally { pending = false; }
        // A lease shorter than 75 s is renewed every third of it, so it never lapses between beats (GY-3715).
        }, options.intervalMs ?? Math.min(25_000, granted / 3));
        armDeadline();
      } catch (error) { finish(error); }
    })();
  });
}

/** GY-4018: whether a run's output says its runtime could not find the conversation it was asked to resume. */
const unresumable = (output: string) => /no rollout found for thread id|no conversation found/i.test(output);
/** The fresh command line a resumed run's launcher left beside its run log (`fresh.json`), or null. */
function freshCommand(log: string): string[] | null {
  try { const words = JSON.parse(readFileSync(join(dirname(log), 'fresh.json'), 'utf8')); return Array.isArray(words) && words.length && words.every(word => typeof word === 'string') ? words : null; }
  catch { return null; }
}
/** What a run printed on standard error to its run log from byte `from`: the runtime's own errors, not the agent's work on stdout. */
const stderrSince = (log: string, from: number) => readFileSync(log).subarray(from).toString('utf8').split('\n').flatMap(line => {
  try { const entry = JSON.parse(line); return entry.stream === 'stderr' ? [String(entry.text)] : []; } catch { return []; }
}).join('\n');
const fileSize = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
const appendRunLogLine = (file: string, stream: 'stdout' | 'stderr', text: string) => { try { appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), stream, text: maskSecrets(text) })}\n`, { mode: 0o600 }); } catch { /* a full disk never stops the agent */ } };

/** Appends each line STREAM prints to the run log FILE as `{at, stream, text}`, credentials masked before anything is written. */
export function runLogLines(output: Readable, stream: 'stdout' | 'stderr', file: string) {
  let pending = '';
  const write = (text: string) => appendRunLogLine(file, stream, text);
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => { const lines = (pending + chunk).split('\n'); pending = lines.pop()!; lines.forEach(write); });
  output.on('end', () => { if (pending) write(pending); });
}

/**
 * The assignment a supervisor names in its own command line: `watch KEY EPOCH -- command`.
 *
 * It demands the exact invocation shape rather than a loose match: an ordinary command that
 * happens to carry a `watch` argument is never taken for a supervisor.
 */
export function watchAssignment(argv: string[]): { key: string; epoch: string } | null {
  const index = argv.indexOf('watch');
  if (index < 0) return null;
  const [key, epoch, separator] = argv.slice(index + 1, index + 4);
  return /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(key ?? '') && /^\d+$/.test(epoch ?? '') && separator === '--' ? { key, epoch } : null;
}
