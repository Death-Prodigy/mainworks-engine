// Concern: GY-4086 — one machine as the login home. Factories on other Lead machines ask it over
// the tailnet for an account's login for one session, through the same file handover remote sessions
// use; refreshed tokens go back only to the login home, under one refresh lease per account.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import type { ChildRun } from './child-runner.js';
import { readHosts, shareHostKeySigned, sshEd25519PublicKeyPattern, type ClusterJoinResult } from './hosts.js';
import { loginFiles } from './remote-session.js';

// Only resumable runtime state travels with a work item; login files stay under the account lease.
export const conversationPaths = ['projects', 'sessions', 'archived_sessions', 'session_index.jsonl', 'opencode/storage', 'opencode/opencode.db', 'opencode/opencode.db-wal', 'opencode/opencode.db-shm'];
const standardLoginDirs = ['.coding_agents', '.claude', '.codex', '.config/opencode', '.cursor', '.pi', '.agy', '.muse'];
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const field = (value: unknown) => String(value ?? '').trim();
const trimSlash = (url: string) => url.replace(/\/+$/, '');
const conversationPath = (name: string) => !name.split('/').some(part => part === '..' || part === '.' || !part)
  && conversationPaths.some(root => name === root || name.startsWith(`${root}/`));
const conversationHome = (home: string, conversation: string) => join(home, '.mainworks-conversations', createHash('sha256').update(conversation).digest('hex'));

function readConversationFiles(home: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (name: string) => {
    const path = join(home, name), stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) for (const child of readdirSync(path)) visit(`${name}/${child}`);
    else if (stat?.isFile()) files[name] = readFileSync(path).toString('base64');
  };
  for (const name of conversationPaths) visit(name);
  return files;
}

function writePrivateFile(path: string, base64: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.mainworks-${randomUUID()}`;
  writeFileSync(staged, Buffer.from(base64, 'base64'), { mode: 0o600 });
  renameSync(staged, path);
}

function readLoginFiles(dir: string, keyDir = dir, map?: (data: Buffer, name: string) => Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of loginFiles) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const raw = readFileSync(path);
    files[join(keyDir, name)] = (map ? map(raw, name) : raw).toString('base64');
  }
  return files;
}

function writeConversationFiles(dir: string, files: Record<string, unknown>, prune = false) {
  if (prune) for (const name of Object.keys(readConversationFiles(dir))) if (!(name in files)) rmSync(join(dir, name));
  for (const [name, data] of Object.entries(files)) if (conversationPath(name) && typeof data === 'string') writePrivateFile(join(dir, name), data);
}

/** Default 0600 bearer token file shared between the login home and linked Lead machines. */
export const defaultLoginHomeTokenFile = (home = homedir()) => {
  const preferred = join(home, '.config', 'mainworks', 'login-home.token'), legacy = join(home, '.config', 'graphyard', 'login-home.token');
  return !existsSync(preferred) && existsSync(legacy) ? legacy : preferred;
};

/** Create a 0600 random bearer token file when absent, or read the existing token. */
export function ensureLoginHomeTokenFile(file = defaultLoginHomeTokenFile()): { path: string; token: string; created: boolean } {
  const created = !existsSync(file);
  if (created) { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 }); }
  return { path: file, token: readFileSync(file, 'utf8').trim(), created };
}

/** Standard agent login directories on a host, filtered to those that exist (or ~/.coding_agents). */
export function defaultLoginHomeDirs(home = homedir()): string[] {
  const candidates = standardLoginDirs.map(dir => join(home, dir)), existing = candidates.filter(existsSync);
  return existing.length ? existing : [candidates[0]!];
}

/** Systemd user unit for a persistent login-home service across reboots. */
export function loginHomeUnitContent(options: { execPath: string; cliPath: string; host: string; tokenFile: string; homes: string[]; bind: string; port: number }): string {
  const quote = (word: string) => /[\s"'\\]/.test(word) ? JSON.stringify(word) : word;
  const cmd = [options.execPath, options.cliPath, 'host', 'login-home', 'serve', '--host', options.host, '--token-file', options.tokenFile, ...options.homes.flatMap(dir => ['--home', dir]), '--bind', options.bind, '--port', String(options.port)].map(quote).join(' ');
  return `[Unit]\nDescription=Mainworks login-home service (${options.host})\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=${cmd}\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
}

// Strip refresh tokens from JSON login files handed to sessions without the account's refresh lease.
function stripRefreshTokens(data: Buffer, fileName: string): Buffer {
  if (!fileName.endsWith('.json')) return data;
  let parsed: unknown;
  try { parsed = JSON.parse(data.toString('utf8')); } catch { return data; }
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const hasAccess = ['access', 'accessToken', 'access_token', 'token'].some(key => key in record);
    return Object.fromEntries(Object.entries(record)
      .filter(([key, entry]) => !(/^refresh_?token$/i.test(key) || (key === 'refresh' && typeof entry === 'string' && hasAccess)))
      .map(([key, entry]) => [key, strip(entry)]));
  };
  return Buffer.from(JSON.stringify(strip(parsed)));
}

type LendRequest = { account: string; home: string; sessionId: string; holder: string; conversation?: string; factory?: string; ttlMs?: number };
type LendResponse = { ok: true; account: string; home: string; files: Record<string, string>; conversationFiles?: Record<string, string>; canRefresh: boolean; leaseId: string | null; expiresAt: string | null };
type ReturnRequest = { account: string; home: string; leaseId: string; files: Record<string, string>; conversation?: string; conversationFiles?: Record<string, string> };
type ReturnResponse = { ok: true; accepted: boolean; written: string[]; reason?: string };
type RefreshLease = { leaseId: string; account: string; holder: string; sessionId: string; expiresAt: number };
type LoginHomeServerOptions = { host: string; token: string; allowedHomes: string[]; bind?: string; port?: number; leaseTtlMs?: number; hostsFile?: string; knownHosts?: string; configHome?: string; run?: ChildRun };
type RouteResult = [number, unknown];

export interface LoginHomeReachability { host: string; reachable: boolean; error: string | null; factories?: string[] }
export interface LoginHomeClient {
  host: string;
  probe(): Promise<LoginHomeReachability>;
  lend(request: LendRequest): Promise<LendResponse>;
  renew(request: { account: string; leaseId: string; ttlMs?: number }): Promise<{ ok: boolean; expiresAt?: string }>;
  returnFiles(request: ReturnRequest): Promise<ReturnResponse>;
  release(request: { account: string; leaseId: string }): Promise<{ ok: true; released: boolean }>;
}

const sendJson = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const isAllowedHome = (home: string, roots: readonly string[]) => { const p = resolve(home); return roots.some(r => p === r || p.startsWith(`${r}/`)); };
const bearerMatches = (header: string | undefined, expected: string): boolean => {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7)), target = Buffer.from(expected);
  return given.length === target.length && timingSafeEqual(given, target);
};

async function readJsonBody(req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    if ((total += (chunk as Buffer).length) > limit) throw new Error('Request body too large');
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

/** Start the login-home HTTP service: lends logins in memory per session with one refresh lease per account. */
export async function startLoginHomeServer(options: LoginHomeServerOptions) {
  const allowedRoots = options.allowedHomes.map(entry => resolve(entry));
  const defaultTtlMs = options.leaseTtlMs ?? 60_000;
  const clampTtl = (value: unknown) => typeof value === 'number' && value > 0 ? Math.min(value, 3_600_000) : defaultTtlMs;
  const leases = new Map<string, RefreshLease>();
  const linkedFactories = new Set<string>();
  const noteFactory = (value: unknown) => {
    const raw = Array.isArray(value) ? value[0] : value, name = typeof raw === 'string' ? raw.trim().slice(0, 120) : '';
    if (name && !/[\u0000-\u001f\u007f]/.test(name)) linkedFactories.add(name);
  };
  const activeLease = (account: string, now = Date.now()): RefreshLease | null => {
    const current = leases.get(account);
    if (!current || current.expiresAt <= now) { if (current) leases.delete(account); return null; }
    return current;
  };
  const matchingLease = (account: string, leaseId: string, now: number) => {
    const current = activeLease(account, now);
    return current && current.leaseId === leaseId ? current : null;
  };
  const forbiddenHome = (home: string): RouteResult | null => isAllowedHome(home, allowedRoots) ? null : [403, { error: `home ${home} is outside allowed login homes` }];

  const postRoutes: Record<string, (body: any, req: IncomingMessage, now: number) => Promise<RouteResult> | RouteResult> = {
    '/hosts/join': async (body, req) => {
      const publicKey = field(body.publicKey);
      if (!sshEd25519PublicKeyPattern.test(publicKey)) return [400, { error: 'publicKey must be one ssh-ed25519 public key line' }];
      noteFactory(body.factory ?? req.headers['x-mainworks-factory']);
      const hosts = await readHosts(options.hostsFile);
      const requested = Array.isArray(body.targets) ? new Set(body.targets.filter((t: unknown): t is string => typeof t === 'string')) : null;
      const knownHosts = options.knownHosts ?? (options.hostsFile ? join(dirname(options.hostsFile), 'known_hosts') : undefined);
      const results: ClusterJoinResult[] = [];
      for (const entry of requested ? hosts.filter(host => requested.has(host.target)) : hosts) {
        try {
          await shareHostKeySigned(entry.target, publicKey, { run: options.run, knownHosts, configHome: options.configHome });
          results.push({ target: entry.target, added: true });
        } catch (error) { results.push({ target: entry.target, added: false, error: errorMessage(error) }); }
      }
      return [200, { ok: true, host: options.host, hosts, results }];
    },
    '/lend': (body, req, now) => {
      const account = field(body.account), home = field(body.home), sessionId = field(body.sessionId), holder = field(body.holder);
      if (!account || !home || !sessionId || !holder) return [400, { error: 'account, home, sessionId and holder are required' }];
      const denied = forbiddenHome(home);
      if (denied) return denied;
      noteFactory(body.factory ?? req.headers['x-mainworks-factory']);
      const existing = activeLease(account, now);
      const grant = !existing || existing.sessionId === sessionId
        ? { leaseId: existing?.leaseId ?? randomUUID(), account, holder, sessionId, expiresAt: now + clampTtl(body.ttlMs) }
        : null;
      if (grant) leases.set(account, grant);
      const files = readLoginFiles(home, home, grant ? undefined : stripRefreshTokens);
      const conversationFiles = typeof body.conversation === 'string' ? readConversationFiles(conversationHome(home, body.conversation)) : undefined;
      return [200, { ok: true, account, home, files, conversationFiles, canRefresh: Boolean(grant), leaseId: grant?.leaseId ?? null, expiresAt: grant ? new Date(grant.expiresAt).toISOString() : null } satisfies LendResponse];
    },
    '/renew': (body, _req, now) => {
      const existing = matchingLease(field(body.account), field(body.leaseId), now);
      if (!existing) return [409, { ok: false, error: 'refresh lease lost or expired' }];
      existing.expiresAt = now + clampTtl(body.ttlMs);
      return [200, { ok: true, expiresAt: new Date(existing.expiresAt).toISOString() }];
    },
    '/return': (body, _req, now) => {
      const account = field(body.account), home = field(body.home);
      if (!account || !home) return [400, { error: 'account and home are required' }];
      const denied = forbiddenHome(home);
      if (denied) return denied;
      // Conversations are per work item, independent of which session can rotate the account login.
      if (typeof body.conversation === 'string' && body.conversationFiles && typeof body.conversationFiles === 'object') {
        writeConversationFiles(conversationHome(home, body.conversation), body.conversationFiles, true);
      }
      if (!matchingLease(account, field(body.leaseId), now)) return [200, { ok: true, accepted: false, written: [], reason: 'another session holds the refresh lease' } satisfies ReturnResponse];
      const allowedPaths = new Set(loginFiles.map(name => join(home, name))), written: string[] = [];
      for (const [path, base64] of Object.entries((body.files && typeof body.files === 'object' ? body.files : {}) as Record<string, string>)) {
        if (allowedPaths.has(path) && typeof base64 === 'string') { writePrivateFile(path, base64); written.push(path); }
      }
      leases.delete(account);
      return [200, { ok: true, accepted: true, written } satisfies ReturnResponse];
    },
    '/release': (body, _req, now) => {
      const account = field(body.account), released = Boolean(matchingLease(account, field(body.leaseId), now));
      if (released) leases.delete(account);
      return [200, { ok: true, released }];
    },
  };

  const srv = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      if (options.token && req.headers.authorization && !bearerMatches(req.headers.authorization, options.token)) return sendJson(res, 401, { error: 'Unauthorized' });
      noteFactory(req.headers['x-mainworks-factory']);
      return sendJson(res, 200, { ok: true, host: options.host, factories: [...linkedFactories].sort() });
    }
    if (!bearerMatches(req.headers.authorization, options.token)) return sendJson(res, 401, { error: 'Unauthorized' });
    try {
      if (req.method === 'GET' && req.url === '/hosts') {
        noteFactory(req.headers['x-mainworks-factory']);
        return sendJson(res, 200, { ok: true, host: options.host, hosts: await readHosts(options.hostsFile) });
      }
      const route = req.method === 'POST' && req.url && Object.hasOwn(postRoutes, req.url) ? postRoutes[req.url] : undefined;
      if (!route) return sendJson(res, 404, { error: 'Not found' });
      const [status, payload] = await route(await readJsonBody(req), req, Date.now());
      return sendJson(res, status, payload);
    } catch (error) { return sendJson(res, 400, { error: errorMessage(error) }); }
  });

  const address = await new Promise<{ port: number; address: string }>((ok, fail) => {
    srv.once('error', fail);
    srv.listen(options.port ?? 0, options.bind ?? '127.0.0.1', () => ok(srv.address() as { port: number; address: string }));
  });
  const hostAddr = address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
  return {
    url: `http://${hostAddr}:${address.port}`,
    activeLease: (account: string) => activeLease(account),
    close: () => new Promise<void>(done => { srv.closeAllConnections?.(); srv.close(() => done()); }),
  };
}

/** Probe whether a login home's HTTP endpoint answers over the tailnet. */
export async function probeLoginHome(target: string, host: string, options: { token?: string; factory?: string; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<LoginHomeReachability> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.factory) headers['X-Mainworks-Factory'] = options.factory;
  try {
    const response = await (options.fetch ?? fetch)(`${trimSlash(target)}/health`, {
      headers: Object.keys(headers).length ? headers : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (!response.ok) return { host, reachable: false, error: `answered HTTP ${response.status}` };
    const parsed = await response.json().catch(() => null) as { factories?: unknown } | null;
    const factories = Array.isArray(parsed?.factories) ? parsed.factories.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0) : [];
    return { host, reachable: true, error: null, ...(factories.length ? { factories } : {}) };
  } catch (error) { return { host, reachable: false, error: errorMessage(error) }; }
}

/** Client for a Lead machine (host B) to borrow logins from the login home (host A) over the tailnet. */
export function createLoginHomeClient(options: { url: string; token: string; host: string; fetch?: typeof fetch; timeoutMs?: number }): LoginHomeClient {
  const base = trimSlash(options.url), fetcher = options.fetch ?? fetch, timeoutMs = options.timeoutMs ?? 10_000;
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const detail = errorMessage(error);
      throw new Error(`login home unreachable (${options.host})${detail ? `: ${detail}` : ''}`);
    }
    let parsed: any = null;
    try { parsed = JSON.parse(await response.text()); } catch { /* non-json */ }
    if (!response.ok || !parsed) throw new Error(`login home ${options.host} answered ${response.status}${parsed?.error ? `: ${parsed.error}` : ''}`);
    return parsed as T;
  };
  return {
    host: options.host,
    probe: () => probeLoginHome(base, options.host, { token: options.token, fetch: fetcher, timeoutMs }),
    lend: request => post<LendResponse>('/lend', request),
    renew: request => post('/renew', request),
    returnFiles: request => post<ReturnResponse>('/return', request),
    release: request => post('/release', request),
  };
}

/** Borrow an account's login into an ephemeral tmpfs directory, return refreshed files to the login home, and clean up. */
export async function withBorrowedLogin<T>(
  client: LoginHomeClient,
  request: LendRequest,
  fn: (borrowed: { memoryHome: string; files: Record<string, string>; canRefresh: boolean; leaseId: string | null }) => Promise<T>,
  options: { memoryRoot?: string } = {},
): Promise<T> {
  const lent = await client.lend(request);
  const memoryHome = mkdtempSync(join(options.memoryRoot ?? (existsSync('/dev/shm') ? '/dev/shm' : tmpdir()), 'mainworks-login-'));
  let returned = false, prepared = false;
  const timer = lent.canRefresh && lent.leaseId
    ? setInterval(() => { void client.renew({ account: request.account, leaseId: lent.leaseId!, ttlMs: request.ttlMs }).catch(() => {}); }, Math.max(50, Math.floor((request.ttlMs ?? 60_000) / 3)))
    : null;
  timer?.unref();
  try {
    writeConversationFiles(memoryHome, lent.conversationFiles ?? {});
    for (const name of loginFiles) if (lent.files[join(request.home, name)] !== undefined) writePrivateFile(join(memoryHome, name), lent.files[join(request.home, name)]!);
    prepared = true;
    return await fn({ memoryHome, files: lent.files, canRefresh: lent.canRefresh, leaseId: lent.leaseId });
  } finally {
    if (timer) clearInterval(timer);
    try {
      if (prepared) {
        const changed = Object.fromEntries(Object.entries(lent.canRefresh ? readLoginFiles(memoryHome, request.home) : {}).filter(([path, data]) => data !== lent.files[path]));
        const conversationFiles = request.conversation ? readConversationFiles(memoryHome) : undefined;
        if (Object.keys(changed).length || conversationFiles) {
          returned = (await client.returnFiles({ account: request.account, home: request.home, leaseId: lent.leaseId ?? '', files: changed, conversation: request.conversation, conversationFiles })).accepted;
        }
      }
    } finally {
      if (lent.canRefresh && lent.leaseId && !returned) await client.release({ account: request.account, leaseId: lent.leaseId }).catch(() => {});
      try { rmSync(memoryHome, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
  }
}

/** Bind-mount `memoryHome` writable inside a bubblewrap (`bwrap`) command before `--`, updating `homeVar` if given. */
export function injectMemoryHomeIntoBwrap(command: string, args: readonly string[], memoryHome: string, homeVar?: string): string[] {
  const sep = command === 'bwrap' || command.endsWith('/bwrap') ? args.indexOf('--') : -1;
  if (sep < 0) return [...args];
  return [...args.slice(0, sep), '--bind', memoryHome, memoryHome, ...(homeVar ? ['--setenv', homeVar, memoryHome] : []), ...args.slice(sep)];
}
